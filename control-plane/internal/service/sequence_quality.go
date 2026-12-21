package service

import (
	"fmt"
	"math"
	"sort"
	"strings"
	"unicode"

	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/project"
)

// NarrationSegment is an approximate sentence/clause timestamp window derived
// from the synthesized narration's probed duration and speech-weight heuristics.
type NarrationSegment struct {
	Index int     `json:"index"`
	Text  string  `json:"text"`
	Start float64 `json:"start"`
	End   float64 `json:"end"`
}

// AdvisoryQualityIssue is a deterministic, non-blocking editorial quality hint
// (subtitle readability/overlap, shot pacing or un-ducked BGM masking voice).
type AdvisoryQualityIssue struct {
	Kind       string  `json:"kind"`
	Severity   string  `json:"severity"`
	Start      float64 `json:"start"`
	End        float64 `json:"end"`
	TrackID    string  `json:"track_id,omitempty"`
	ClipID     string  `json:"clip_id,omitempty"`
	Suggestion string  `json:"suggestion"`
}

type timeInterval struct {
	Start float64 `json:"start"`
	End   float64 `json:"end"`
}

// AudioDuckingHint proposes standard clip-local GainKeyframes that can be passed
// directly into timeline.edit (clip.update, unlinked:true) to duck a background
// music clip under overlapping voice/narration intervals while keeping it human-editable.
type AudioDuckingHint struct {
	TrackID            string            `json:"track_id"`
	ClipID             string            `json:"clip_id"`
	ClipName           string            `json:"clip_name,omitempty"`
	BaseGainDB         float64           `json:"base_gain_db"`
	DuckGainDB         float64           `json:"duck_gain_db"`
	VoiceIntervals     []timeInterval    `json:"voice_intervals"`
	SuggestedOperation project.Operation `json:"suggested_operation"`
}

func roundMillis(v float64) float64 {
	if !finiteScriptTime(v) {
		return 0
	}
	return math.Round(v*1000) / 1000
}

func floorMillis(v float64) float64 {
	if !finiteScriptTime(v) || v <= 0 {
		return 0
	}
	floored := math.Floor(v*1000+1e-9) / 1000
	if floored <= 0 {
		return v
	}
	return floored
}

// estimateNarrationSegments splits narration text into natural clauses and
// distributes the actual probed audio duration proportionally by spoken weight.
// Every segment strictly satisfies 0 <= Start <= End <= duration.
func estimateNarrationSegments(text string, duration float64) []NarrationSegment {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" || !finiteScriptTime(duration) || duration <= 0 {
		return nil
	}
	parts := splitNarrationClauses(trimmed)
	if len(parts) == 0 {
		return nil
	}
	finalEnd := floorMillis(duration)
	if len(parts) == 1 {
		return []NarrationSegment{{Index: 0, Text: parts[0], Start: 0, End: finalEnd}}
	}
	weights := make([]float64, len(parts))
	total := 0.0
	for i, part := range parts {
		w := narrationClauseWeight(part)
		weights[i] = w
		total += w
	}
	if total <= 0 {
		return []NarrationSegment{{Index: 0, Text: trimmed, Start: 0, End: finalEnd}}
	}
	out := make([]NarrationSegment, 0, len(parts))
	acc := 0.0
	prevEnd := 0.0
	for i, part := range parts {
		acc += weights[i]
		end := roundMillis(finalEnd * (acc / total))
		if i == len(parts)-1 || end > finalEnd {
			end = finalEnd
		}
		if end < prevEnd {
			end = prevEnd
		}
		out = append(out, NarrationSegment{
			Index: i,
			Text:  part,
			Start: prevEnd,
			End:   end,
		})
		prevEnd = end
	}
	return out
}

func hasSpokenContent(s string) bool {
	for _, r := range s {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			return true
		}
	}
	return false
}

func isClosingQuoteOrBracket(r rune) bool {
	return strings.ContainsRune(`”’"')）》】」』]`, r)
}

func isStrongTerminalPunct(runes []rune, idx int) bool {
	r := runes[idx]
	if strings.ContainsRune("。！？!?;；\n", r) {
		return true
	}
	if r == '.' {
		// Avoid splitting decimals / version numbers (e.g. 3.5, 0.6.1) or ellipses (...).
		prevIsDot := idx > 0 && runes[idx-1] == '.'
		nextIsDot := idx+1 < len(runes) && runes[idx+1] == '.'
		if prevIsDot || nextIsDot {
			return false
		}
		prevIsDigit := idx > 0 && unicode.IsDigit(runes[idx-1])
		nextIsDigit := idx+1 < len(runes) && unicode.IsDigit(runes[idx+1])
		if prevIsDigit && nextIsDigit {
			return false
		}
		// Treat ASCII '.' as sentence break at end of text or before whitespace/closing quote.
		if idx+1 == len(runes) || unicode.IsSpace(runes[idx+1]) || isClosingQuoteOrBracket(runes[idx+1]) {
			return true
		}
	}
	return false
}

func splitNarrationClauses(text string) []string {
	splitStrong := func(src string) []string {
		runes := []rune(src)
		var out []string
		var buf strings.Builder
		for i := 0; i < len(runes); i++ {
			buf.WriteRune(runes[i])
			if isStrongTerminalPunct(runes, i) {
				// Absorb consecutive terminal punctuation and trailing closing quotes/brackets.
				for i+1 < len(runes) && (isStrongTerminalPunct(runes, i+1) || isClosingQuoteOrBracket(runes[i+1])) {
					i++
					buf.WriteRune(runes[i])
				}
				if s := strings.TrimSpace(buf.String()); s != "" && hasSpokenContent(s) {
					out = append(out, s)
				}
				buf.Reset()
			}
		}
		if s := strings.TrimSpace(buf.String()); s != "" && hasSpokenContent(s) {
			out = append(out, s)
		}
		return out
	}

	splitWeak := func(src string) []string {
		runes := []rune(src)
		var out []string
		var buf strings.Builder
		for i := 0; i < len(runes); i++ {
			buf.WriteRune(runes[i])
			if strings.ContainsRune("，,、", runes[i]) {
				for i+1 < len(runes) && (strings.ContainsRune("，,、", runes[i+1]) || isClosingQuoteOrBracket(runes[i+1])) {
					i++
					buf.WriteRune(runes[i])
				}
				if s := strings.TrimSpace(buf.String()); s != "" && hasSpokenContent(s) {
					out = append(out, s)
				}
				buf.Reset()
			}
		}
		if s := strings.TrimSpace(buf.String()); s != "" && hasSpokenContent(s) {
			out = append(out, s)
		}
		return out
	}

	strong := splitStrong(text)
	if len(strong) == 0 {
		if trimmed := strings.TrimSpace(text); trimmed != "" {
			return []string{trimmed}
		}
		return nil
	}
	out := make([]string, 0, len(strong))
	for _, sentence := range strong {
		if len([]rune(sentence)) > 30 {
			if weak := splitWeak(sentence); len(weak) > 1 {
				out = append(out, weak...)
				continue
			}
		}
		out = append(out, sentence)
	}
	return out
}

func narrationClauseWeight(clause string) float64 {
	weight := 0.0
	runes := []rune(clause)
	strongPunctCount := 0
	for i, r := range runes {
		switch {
		case unicode.IsSpace(r):
			continue
		case isCJKScript(r):
			weight += 1.0
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			weight += 0.45
		case isStrongTerminalPunct(runes, i):
			// Cap consecutive terminal punctuation pause contribution to one natural beat.
			if strongPunctCount == 0 {
				weight += 2.2
			}
			strongPunctCount++
		case strings.ContainsRune("，,、：:", r):
			weight += 1.0
		default:
			weight += 0.1
		}
	}
	if weight < 1.0 {
		weight = 1.0
	}
	return weight
}

func sequenceFPSFloat(seq project.Sequence) float64 {
	if seq.FPS.Num <= 0 || seq.FPS.Den <= 0 {
		return 30.0
	}
	return float64(seq.FPS.Num) / float64(seq.FPS.Den)
}

func activeAudioTracks(seq project.Sequence) []project.Track {
	tracks := sequenceTracks(seq)
	anySolo := false
	for _, t := range tracks {
		if t.Kind == "audio" && t.Solo && !t.Muted {
			anySolo = true
			break
		}
	}
	out := []project.Track{}
	for _, t := range tracks {
		if t.Kind != "audio" || t.Muted {
			continue
		}
		if anySolo && !t.Solo {
			continue
		}
		out = append(out, t)
	}
	return out
}

func isVoiceAudioClip(track project.Track, clip project.Clip, generatedIDs map[string]bool) bool {
	if generatedIDs[clip.ResourceID] {
		return true
	}
	resLower := strings.ToLower(clip.ResourceID)
	if strings.HasPrefix(resLower, "voice") {
		return true
	}
	combined := strings.ToLower(track.Name + " " + clip.Name)
	for _, neg := range []string{"no-vocal", "no_vocal", "no vocal", "instrumental", "伴奏", "纯音乐"} {
		if strings.Contains(combined, neg) {
			return false
		}
	}
	for _, kw := range []string{"旁白", "配音", "人声", "口播", "voice", "narration", "narrator", "dialog", "dialogue", "vocal", "speech"} {
		if strings.Contains(combined, kw) {
			return true
		}
	}
	return false
}

func effectiveClipGainAt(track project.Track, clip project.Clip, localT float64) float64 {
	keys := clip.Effects.GainKeyframes
	gain := clip.Effects.GainDB
	if len(keys) > 0 {
		if localT <= keys[0].T {
			gain = keys[0].DB
		} else if localT >= keys[len(keys)-1].T {
			gain = keys[len(keys)-1].DB
		} else {
			for i := 0; i < len(keys)-1; i++ {
				a, b := keys[i], keys[i+1]
				if localT >= a.T && localT <= b.T {
					if b.T-a.T <= 1e-12 {
						gain = b.DB
					} else {
						gain = a.DB + (b.DB-a.DB)*((localT-a.T)/(b.T-a.T))
					}
					break
				}
			}
		}
	}
	return gain + track.GainDB
}

func clipBaseGainDB(clip project.Clip) float64 {
	if len(clip.Effects.GainKeyframes) == 0 {
		return clip.Effects.GainDB
	}
	maxDB := clip.Effects.GainKeyframes[0].DB
	for _, k := range clip.Effects.GainKeyframes[1:] {
		if k.DB > maxDB {
			maxDB = k.DB
		}
	}
	return maxDB
}

func mergeIntervals(items []timeInterval, gapBridge float64) []timeInterval {
	valid := make([]timeInterval, 0, len(items))
	for _, it := range items {
		if finiteScriptTime(it.Start) && finiteScriptTime(it.End) && it.End > it.Start {
			valid = append(valid, it)
		}
	}
	if len(valid) == 0 {
		return nil
	}
	sort.Slice(valid, func(i, j int) bool {
		if valid[i].Start != valid[j].Start {
			return valid[i].Start < valid[j].Start
		}
		return valid[i].End < valid[j].End
	})
	out := []timeInterval{valid[0]}
	for _, it := range valid[1:] {
		last := &out[len(out)-1]
		if it.Start <= last.End+gapBridge {
			if it.End > last.End {
				last.End = it.End
			}
		} else {
			out = append(out, it)
		}
	}
	return out
}

func subtitleReadingUnits(text string) float64 {
	cjk := 0
	var latinBuf strings.Builder
	latinWords := 0
	flushWord := func() {
		if latinBuf.Len() > 0 {
			latinWords++
			latinBuf.Reset()
		}
	}
	for _, r := range text {
		switch {
		case isCJKScript(r):
			flushWord()
			cjk++
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			latinBuf.WriteRune(r)
		default:
			flushWord()
		}
	}
	flushWord()
	return float64(cjk) + float64(latinWords)*0.5
}

func isCJKScript(r rune) bool {
	return unicode.Is(unicode.Han, r) || unicode.Is(unicode.Hiragana, r) ||
		unicode.Is(unicode.Katakana, r) || unicode.Is(unicode.Hangul, r)
}

func subtitleLineDisplayUnits(line string) int {
	units := 0
	for _, r := range line {
		switch {
		case r == '\r' || r == '\u200D' || r == '\uFE0F' || unicode.Is(unicode.Mn, r) || unicode.Is(unicode.Me, r) || unicode.Is(unicode.Mc, r):
			continue
		case (r >= 0xFF61 && r <= 0xFFDC) || (r >= 0xFFE8 && r <= 0xFFEE):
			units++
		case isCJKScript(r) || r == 0x30FC || (r >= 0x3000 && r <= 0x303F) || (r >= 0xFF01 && r <= 0xFF60) || (r >= 0xFFE0 && r <= 0xFFE6):
			units += 2
		default:
			units++
		}
	}
	return units
}

func subtitleLineLimit(width, height int, portrait bool, fontSize float64) int {
	limit, fraction := 36, 0.88
	if portrait {
		limit, fraction = 22, 0.84
	}
	if !finiteScriptTime(fontSize) || fontSize <= 0 {
		fontSize = 36
	}
	if width > 0 && max(width, height) >= 640 {
		usablePx := float64(width) * fraction
		pxUnits := max(2, int(math.Floor(usablePx/fontSize*2)))
		if pxUnits < limit {
			limit = pxUnits
		}
	}
	return limit
}

// analyzeSequenceEditorialQuality checks subtitle readability, shot pacing and
// voice/BGM balance using only the sequence metadata.
func analyzeSequenceEditorialQuality(seq project.Sequence, generatedIDs map[string]bool) []AdvisoryQualityIssue {
	fps := sequenceFPSFloat(seq)
	issues := []AdvisoryQualityIssue{}

	type subEntry struct {
		trackID  string
		clipID   string
		text     string
		fontSize float64
		start    float64
		end      float64
	}
	subsByTrack := map[string][]subEntry{}

	for _, track := range sequenceTracks(seq) {
		if track.Hidden {
			continue
		}
		if track.Kind == "subtitle" {
			for _, clip := range track.Clips {
				if clip.Duration <= 0 {
					continue
				}
				if strings.TrimSpace(clip.Text) == "" {
					continue
				}
				start := float64(clip.At) / fps
				end := float64(clip.At+clip.Duration) / fps
				subsByTrack[track.ID] = append(subsByTrack[track.ID], subEntry{
					trackID: track.ID, clipID: clip.ID, text: clip.Text, fontSize: float64(clip.FontSize), start: start, end: end,
				})
			}
		}
		if track.Kind == "video" || track.Kind == "code" {
			// Sort indices only. The sequence snapshot shares its clip slices with the caller.
			order := make([]int, 0, len(track.Clips))
			for i := range track.Clips {
				if track.Clips[i].Duration > 0 {
					order = append(order, i)
				}
			}
			sort.Slice(order, func(i, j int) bool {
				a, b := order[i], order[j]
				if track.Clips[a].At == track.Clips[b].At {
					return a < b
				}
				return track.Clips[a].At < track.Clips[b].At
			})
			for _, index := range order {
				clip := &track.Clips[index]
				dur := float64(clip.Duration) / fps
				fx := &clip.Effects
				kind, suggestion := "", ""
				switch {
				case dur < 0.4:
					kind = "shot_too_brief"
					suggestion = "镜头短于 0.4 秒，请核对是刻意快切还是修剪残留的碎片。"
				case track.Kind == "video" && dur > 10 && len(fx.ParameterKeyframes) == 0 &&
					(fx.Scale == 0 || math.Abs(fx.Scale-1) < 1e-6) && fx.X == 0 && fx.Y == 0 && fx.Rotation == 0:
					kind = "static_shot_too_long"
					suggestion = "镜头超过 10 秒且未设置运镜参数。若原画面变化较少，建议切镜、叠加动效层或加入轻微推拉。"
				}
				if kind != "" {
					issues = append(issues, AdvisoryQualityIssue{
						Kind: kind, Severity: "info", TrackID: track.ID, ClipID: clip.ID,
						Start: roundMillis(float64(clip.At) / fps), End: roundMillis(float64(clip.At+clip.Duration) / fps),
						Suggestion: suggestion,
					})
				}
				for _, cue := range clip.Effects.Subtitles {
					if cue.Duration <= 0 {
						continue
					}
					if strings.TrimSpace(cue.Text) == "" {
						continue
					}
					start := float64(clip.At+cue.Frame) / fps
					end := float64(clip.At+cue.Frame+cue.Duration) / fps
					key := track.ID + ":" + clip.ID
					subsByTrack[key] = append(subsByTrack[key], subEntry{
						trackID: track.ID, clipID: clip.ID, text: cue.Text, fontSize: cue.SizePX, start: start, end: end,
					})
				}
			}
		}
	}

	trackKeys := make([]string, 0, len(subsByTrack))
	for k := range subsByTrack {
		trackKeys = append(trackKeys, k)
	}
	sort.Strings(trackKeys)

	portrait := seq.Width > 0 && seq.Height > seq.Width
	orientation := "横屏"
	if portrait {
		orientation = "竖屏"
	}
	for _, key := range trackKeys {
		entries := subsByTrack[key]
		sort.Slice(entries, func(i, j int) bool {
			if entries[i].start != entries[j].start {
				return entries[i].start < entries[j].start
			}
			return entries[i].end < entries[j].end
		})
		prevMaxEnd := -1.0
		for i, sub := range entries {
			limit := subtitleLineLimit(seq.Width, seq.Height, portrait, sub.fontSize)
			normalized := strings.ReplaceAll(strings.ReplaceAll(sub.text, "\r\n", "\n"), "\r", "\n")
			normalized = strings.TrimRight(normalized, "\n")
			lines := strings.Split(normalized, "\n")
			for _, line := range lines {
				if subtitleLineDisplayUnits(line) > limit {
					issues = append(issues, AdvisoryQualityIssue{
						Kind: "subtitle_line_too_long", Severity: "warning", TrackID: sub.trackID, ClipID: sub.clipID,
						Start: roundMillis(sub.start), End: roundMillis(sub.end),
						Suggestion: fmt.Sprintf("字幕单行超过%s安全区建议宽度（%d 单位），建议按语义断行或精简文字。", orientation, limit),
					})
					break
				}
			}
			if len(lines) > 2 {
				issues = append(issues, AdvisoryQualityIssue{
					Kind: "subtitle_too_many_lines", Severity: "info", TrackID: sub.trackID, ClipID: sub.clipID,
					Start: roundMillis(sub.start), End: roundMillis(sub.end),
					Suggestion: "字幕超过 2 行，容易遮挡主体或挤压底部安全区，建议拆分显示。",
				})
			}
			dur := sub.end - sub.start
			if dur > 0 && dur < 0.5 {
				issues = append(issues, AdvisoryQualityIssue{
					Kind:       "subtitle_too_short",
					Severity:   "warning",
					Start:      roundMillis(sub.start),
					End:        roundMillis(sub.end),
					TrackID:    sub.trackID,
					ClipID:     sub.clipID,
					Suggestion: "单条字幕持续时间不足 0.5 秒，建议延长停留时间或与邻近字幕合并。",
				})
			} else if dur > 8.0 {
				issues = append(issues, AdvisoryQualityIssue{
					Kind:       "subtitle_too_long",
					Severity:   "info",
					Start:      roundMillis(sub.start),
					End:        roundMillis(sub.end),
					TrackID:    sub.trackID,
					ClipID:     sub.clipID,
					Suggestion: "单条字幕持续超过 8 秒，建议按语句拆分为多条字幕以提升观看节奏。",
				})
			}
			if dur > 0 {
				rate := subtitleReadingUnits(sub.text) / dur
				if rate > 9.0 {
					issues = append(issues, AdvisoryQualityIssue{
						Kind:       "subtitle_fast_reading",
						Severity:   "warning",
						Start:      roundMillis(sub.start),
						End:        roundMillis(sub.end),
						TrackID:    sub.trackID,
						ClipID:     sub.clipID,
						Suggestion: fmt.Sprintf("字幕阅读速率偏快（约 %.1f 单位/秒），建议精简字数或拉长显示时间。", rate),
					})
				}
			}
			if i > 0 && prevMaxEnd > sub.start+1e-3 {
				issues = append(issues, AdvisoryQualityIssue{
					Kind:       "subtitle_overlap",
					Severity:   "warning",
					Start:      roundMillis(sub.start),
					End:        roundMillis(math.Min(prevMaxEnd, sub.end)),
					TrackID:    sub.trackID,
					ClipID:     sub.clipID,
					Suggestion: "同轨相邻字幕时间重叠，建议修剪前一条字幕的结束时间或错开位置。",
				})
			}
			if sub.end > prevMaxEnd {
				prevMaxEnd = sub.end
			}
		}
	}

	// Audio balance check: detect un-ducked BGM overlapping active voice/narration clips.
	audioTracks := activeAudioTracks(seq)
	type audioSpan struct {
		track project.Track
		clip  project.Clip
		start float64
		end   float64
		voice bool
	}
	var voices, bgms []audioSpan
	for _, tr := range audioTracks {
		for _, clip := range tr.Clips {
			if clip.Duration <= 0 {
				continue
			}
			span := audioSpan{
				track: tr,
				clip:  clip,
				start: float64(clip.At) / fps,
				end:   float64(clip.At+clip.Duration) / fps,
				voice: isVoiceAudioClip(tr, clip, generatedIDs),
			}
			if span.voice {
				voices = append(voices, span)
			} else {
				bgms = append(bgms, span)
			}
		}
	}

	for _, bgm := range bgms {
		bgmDur := bgm.end - bgm.start
		if bgmDur <= 0 {
			continue
		}
		for _, v := range voices {
			if v.track.ID == bgm.track.ID {
				continue
			}
			ovStart := math.Max(bgm.start, v.start)
			ovEnd := math.Min(bgm.end, v.end)
			if ovEnd-ovStart < 1.0 {
				continue
			}
			maxBgmDB := math.Inf(-1)
			minVoiceDB := math.Inf(1)
			for _, frac := range []float64{0.25, 0.5, 0.75} {
				ts := ovStart + (ovEnd-ovStart)*frac
				bt := (ts - bgm.start) / bgmDur
				vt := (ts - v.start) / (v.end - v.start)
				if db := effectiveClipGainAt(bgm.track, bgm.clip, bt); db > maxBgmDB {
					maxBgmDB = db
				}
				if db := effectiveClipGainAt(v.track, v.clip, vt); db < minVoiceDB {
					minVoiceDB = db
				}
			}
			if maxBgmDB > -10.0 && maxBgmDB > minVoiceDB-8.0 {
				issues = append(issues, AdvisoryQualityIssue{
					Kind:       "bgm_masking_voice",
					Severity:   "warning",
					Start:      roundMillis(ovStart),
					End:        roundMillis(ovEnd),
					TrackID:    bgm.track.ID,
					ClipID:     bgm.clip.ID,
					Suggestion: fmt.Sprintf("背景音轨在人声区间增益偏高（约 %.1f dB vs 人声 %.1f dB），建议调用 timeline.read {include_audio_mix_hints: true} 获取标准 gain_keyframes 避让建议并通过 timeline.edit 写入。", maxBgmDB, minVoiceDB),
				})
				break
			}
		}
	}

	return issues
}

// buildAudioDuckingHints computes ready-to-apply clip.update (unlinked:true)
// operations using standard GainKeyframes so background music clips smoothly
// duck under overlapping voice intervals. It is idempotent: clips already
// ducked across all overlapping voice intervals are skipped.
func buildAudioDuckingHints(seq project.Sequence, generatedIDs map[string]bool) []AudioDuckingHint {
	fps := sequenceFPSFloat(seq)
	audioTracks := activeAudioTracks(seq)

	type voiceTrackSpan struct {
		track project.Track
		clip  project.Clip
		start float64
		end   float64
	}
	var voiceSpans []voiceTrackSpan
	for _, tr := range audioTracks {
		for _, clip := range tr.Clips {
			if clip.Duration <= 0 || !isVoiceAudioClip(tr, clip, generatedIDs) {
				continue
			}
			voiceSpans = append(voiceSpans, voiceTrackSpan{
				track: tr,
				clip:  clip,
				start: float64(clip.At) / fps,
				end:   float64(clip.At+clip.Duration) / fps,
			})
		}
	}
	if len(voiceSpans) == 0 {
		return nil
	}

	hints := []AudioDuckingHint{}
	const (
		fadeOutSec   = 0.3
		fadeInSec    = 0.5
		gapBridgeSec = fadeOutSec + fadeInSec // >= fadeOut + fadeIn prevents pumping between close clauses
		duckDropDB   = 12.0
		duckFloorDB  = -24.0
	)

	for _, tr := range audioTracks {
		if tr.Locked {
			continue
		}
		for _, clip := range tr.Clips {
			if clip.Duration <= 0 || isVoiceAudioClip(tr, clip, generatedIDs) {
				continue
			}
			clipStart := float64(clip.At) / fps
			clipEnd := float64(clip.At+clip.Duration) / fps
			clipDur := clipEnd - clipStart
			if clipDur <= 0 {
				continue
			}
			baseDB := clipBaseGainDB(clip)
			if baseDB+tr.GainDB <= -10.0 {
				continue
			}
			var rawOverlaps []timeInterval
			needsDucking := false
			for _, vs := range voiceSpans {
				if vs.track.ID == tr.ID {
					continue
				}
				lo := math.Max(clipStart, vs.start)
				hi := math.Min(clipEnd, vs.end)
				if hi-lo < 0.2 {
					continue
				}
				rawOverlaps = append(rawOverlaps, timeInterval{Start: lo, End: hi})
				// Check whether this overlap is still too loud relative to voice (idempotency guard).
				for _, frac := range []float64{0.25, 0.5, 0.75} {
					ts := lo + (hi-lo)*frac
					bt := (ts - clipStart) / clipDur
					vt := (ts - vs.start) / (vs.end - vs.start)
					bgmEff := effectiveClipGainAt(tr, clip, bt)
					voiceEff := effectiveClipGainAt(vs.track, vs.clip, vt)
					if bgmEff > -10.0 && bgmEff > voiceEff-8.0 {
						needsDucking = true
					}
				}
			}
			if !needsDucking {
				continue
			}
			merged := mergeIntervals(rawOverlaps, gapBridgeSec)
			if len(merged) == 0 {
				continue
			}
			// Keep effective duck gain clamped sensibly while respecting track gain.
			duckDB := math.Max(duckFloorDB-tr.GainDB, baseDB-duckDropDB)
			if duckDB >= baseDB-1.0 {
				continue
			}
			keys := buildDuckingGainKeyframes(clipStart, clipEnd, merged, baseDB, duckDB, fadeOutSec, fadeInSec)
			if len(keys) == 0 {
				continue
			}
			effects := clip.Effects
			if effects.Scale <= 0 {
				effects.Scale = 1
			}
			effects.GainKeyframes = keys
			effects.GainDB = keys[0].DB

			roundedIntervals := make([]timeInterval, len(merged))
			for i, iv := range merged {
				roundedIntervals[i] = timeInterval{Start: roundMillis(iv.Start), End: roundMillis(iv.End)}
			}
			hints = append(hints, AudioDuckingHint{
				TrackID:        tr.ID,
				ClipID:         clip.ID,
				ClipName:       clip.Name,
				BaseGainDB:     roundMillis(baseDB),
				DuckGainDB:     roundMillis(duckDB),
				VoiceIntervals: roundedIntervals,
				SuggestedOperation: project.Operation{
					Type:     "clip.update",
					ClipIDs:  []string{clip.ID},
					Unlinked: true,
					Effects:  &effects,
				},
			})
		}
	}
	return hints
}

func intervalDuckGainAt(iv timeInterval, sec, baseDB, duckDB, fadeOutSec, fadeInSec float64) float64 {
	if sec >= iv.Start && sec <= iv.End {
		return duckDB
	}
	if sec < iv.Start {
		if fadeOutSec <= 0 {
			return baseDB
		}
		lead := iv.Start - fadeOutSec
		if sec <= lead {
			return baseDB
		}
		frac := (sec - lead) / fadeOutSec
		return baseDB + (duckDB-baseDB)*frac
	}
	if fadeInSec <= 0 {
		return baseDB
	}
	tail := iv.End + fadeInSec
	if sec >= tail {
		return baseDB
	}
	frac := (sec - iv.End) / fadeInSec
	return duckDB + (baseDB-duckDB)*frac
}

func buildDuckingGainKeyframes(clipStart, clipEnd float64, voiceIntervals []timeInterval, baseDB, duckDB, fadeOutSec, fadeInSec float64) []project.GainKeyframe {
	dur := clipEnd - clipStart
	if dur <= 0 || len(voiceIntervals) == 0 {
		return nil
	}
	clampSec := func(sec float64) float64 {
		if sec < clipStart {
			return clipStart
		}
		if sec > clipEnd {
			return clipEnd
		}
		return sec
	}
	toT := func(sec float64) float64 {
		t := (sec - clipStart) / dur
		if t < 0 {
			return 0
		}
		if t > 1 {
			return 1
		}
		return math.Round(t*100000) / 100000
	}

	// Collect all inflection times: clip boundaries, each interval's trapezoid
	// corners, plus exact intersections of adjacent fade-in / fade-out ramps so
	// taking min_i(intervalDuckGainAt) produces the exact piecewise-linear lower envelope.
	sortedIVs := append([]timeInterval(nil), voiceIntervals...)
	sort.Slice(sortedIVs, func(i, j int) bool {
		if sortedIVs[i].Start != sortedIVs[j].Start {
			return sortedIVs[i].Start < sortedIVs[j].Start
		}
		return sortedIVs[i].End < sortedIVs[j].End
	})

	times := make([]float64, 0, len(sortedIVs)*5+2)
	times = append(times, clipStart, clipEnd)
	for i, iv := range sortedIVs {
		times = append(times,
			clampSec(iv.Start-fadeOutSec),
			clampSec(iv.Start),
			clampSec(iv.End),
			clampSec(iv.End+fadeInSec),
		)
		if i > 0 && fadeInSec+fadeOutSec > 0 {
			prev := sortedIVs[i-1]
			if iv.Start > prev.End && (iv.Start-fadeOutSec) < (prev.End+fadeInSec) {
				// Intersection of rising ramp from prev.End (slope (base-duck)/fadeIn)
				// and falling ramp into iv.Start (slope -(base-duck)/fadeOut).
				tCross := (prev.End*fadeOutSec + iv.Start*fadeInSec) / (fadeInSec + fadeOutSec)
				times = append(times, clampSec(tCross))
			}
		}
	}
	sort.Float64s(times)

	envelopeAt := func(sec float64) float64 {
		db := baseDB
		for _, iv := range sortedIVs {
			if v := intervalDuckGainAt(iv, sec, baseDB, duckDB, fadeOutSec, fadeInSec); v < db {
				db = v
			}
		}
		return roundMillis(db)
	}

	dedup := make([]project.GainKeyframe, 0, len(times))
	for _, sec := range times {
		t := toT(sec)
		db := envelopeAt(sec)
		if len(dedup) > 0 && math.Abs(dedup[len(dedup)-1].T-t) < 1e-4 {
			if db < dedup[len(dedup)-1].DB {
				dedup[len(dedup)-1].DB = db
			}
			continue
		}
		dedup = append(dedup, project.GainKeyframe{T: t, DB: db})
	}
	if len(dedup) == 0 {
		return nil
	}
	// Remove redundant collinear middle points with identical DB.
	compact := make([]project.GainKeyframe, 0, len(dedup))
	for i, k := range dedup {
		if i > 0 && i < len(dedup)-1 && math.Abs(dedup[i-1].DB-k.DB) < 1e-4 && math.Abs(dedup[i+1].DB-k.DB) < 1e-4 {
			continue
		}
		compact = append(compact, k)
	}
	return compact
}
