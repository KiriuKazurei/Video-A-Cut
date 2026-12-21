package service

import (
	"bytes"
	"encoding/json"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/project"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/skill"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/store"
)

func writeSilentWAVSeconds(t *testing.T, path string, seconds float64) {
	t.Helper()
	samples := int(math.Round(8000 * seconds))
	if samples < 800 {
		samples = 800
	}
	dataLen := uint32(samples * 2)
	buf := bytes.NewBuffer(make([]byte, 0, 44+int(dataLen)))
	buf.WriteString("RIFF")
	buf.Write([]byte{byte(36 + dataLen), byte((36 + dataLen) >> 8), byte((36 + dataLen) >> 16), byte((36 + dataLen) >> 24)})
	buf.WriteString("WAVEfmt ")
	buf.Write([]byte{16, 0, 0, 0, 1, 0, 1, 0})
	buf.Write([]byte{0x40, 0x1F, 0, 0, 0x80, 0x3E, 0, 0})
	buf.Write([]byte{2, 0, 16, 0})
	buf.WriteString("data")
	buf.Write([]byte{byte(dataLen), byte(dataLen >> 8), byte(dataLen >> 16), byte(dataLen >> 24)})
	buf.Write(make([]byte, dataLen))
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestPhase3EstimateNarrationSegmentsMonotonicAndWeighted(t *testing.T) {
	segs := estimateNarrationSegments("欢迎使用 VAC 自动剪辑。接下来我们展示多轨编排与实时预览！", 6.0)
	if len(segs) != 2 {
		t.Fatalf("expected 2 sentence segments, got %+v", segs)
	}
	if segs[0].Start != 0 || segs[0].End <= 0 || segs[0].End != segs[1].Start || segs[1].End != 6.0 {
		t.Fatalf("segments not contiguous across [0, 6.0]: %+v", segs)
	}
	if (segs[1].End - segs[1].Start) <= (segs[0].End - segs[0].Start) {
		t.Fatalf("expected longer clause to get more duration: %+v", segs)
	}

	// Single long sentence (>30 runes) splits on commas.
	longText := "这是一个很长的单句介绍，主要用来测试在没有句号的情况下，系统是否会按逗号自动拆分时间段"
	longSegs := estimateNarrationSegments(longText, 9.0)
	if len(longSegs) != 3 || longSegs[0].Start != 0 || longSegs[len(longSegs)-1].End != 9.0 {
		t.Fatalf("expected 3 comma-split segments across [0, 9.0], got %+v", longSegs)
	}

	// English multi-sentence with decimals / version numbers must split on sentence dots, NOT 0.6.1 or 3.5!
	enSegs := estimateNarrationSegments("VAC 0.6.1 takes 3.5 seconds. It works cleanly! Ready?", 5.0)
	if len(enSegs) != 3 || enSegs[0].Text != "VAC 0.6.1 takes 3.5 seconds." || enSegs[1].Text != "It works cleanly!" || enSegs[2].Text != "Ready?" {
		t.Fatalf("unexpected English sentence splitting: %+v", enSegs)
	}

	// Consecutive terminal punctuation and closing quotes stay attached to their clause (no punctuation-only garbage segments).
	punctSegs := estimateNarrationSegments("太棒了！！！他说：“你好！”然后走了。", 6.0)
	if len(punctSegs) != 3 || punctSegs[0].Text != "太棒了！！！" || punctSegs[1].Text != "他说：“你好！”" || punctSegs[2].Text != "然后走了。" {
		t.Fatalf("unexpected punctuation/quote handling: %+v", punctSegs)
	}

	// Final segment End must strictly satisfy End <= duration (never overshoot due to rounding).
	exactDur := 3.0006
	floorSegs := estimateNarrationSegments("第一句。第二句。", exactDur)
	if len(floorSegs) != 2 || floorSegs[1].End > exactDur {
		t.Fatalf("final End %v exceeded actual duration %v: %+v", floorSegs[1].End, exactDur, floorSegs)
	}

	// Invalid / empty inputs return nil safely.
	if got := estimateNarrationSegments("   ", 5.0); got != nil {
		t.Fatalf("expected nil for empty text, got %+v", got)
	}
	if got := estimateNarrationSegments("测试", math.NaN()); got != nil {
		t.Fatalf("expected nil for NaN duration, got %+v", got)
	}
}

func TestPhase3EditorialQualityDiagnosticsCoversSubtitlesNestedOverlapAndUnDuckedBGM(t *testing.T) {
	seq := project.Sequence{
		ID: "seq_q1",
		SequenceState: project.SequenceState{
			FPS: project.Rate{Num: 30, Den: 1},
			Tracks: []project.Track{
				{
					ID:   "sub1",
					Kind: "subtitle",
					Name: "S1",
					Clips: []project.Clip{
						{ID: "c_short", At: 0, Duration: 9, Text: "太短"},
						{ID: "c_fast", At: 30, Duration: 30, Text: "这一秒钟里面塞进了超过十几个字的极快字幕内容"},
						// Nested 3-subtitle overlap: [90, 390] spans both [120, 150] and [180, 210]
						{ID: "c_outer", At: 90, Duration: 300, Text: "一条持续十秒的外层长字幕"},
						{ID: "c_inner1", At: 120, Duration: 30, Text: "内层一"},
						{ID: "c_inner2", At: 180, Duration: 30, Text: "内层二"},
					},
				},
				{
					ID:   "a_voice",
					Kind: "audio",
					Name: "旁白轨",
					Clips: []project.Clip{
						{ID: "v1", ResourceID: "res_voice", Name: "narration-1", At: 30, Duration: 120, Effects: project.Effects{Scale: 1, GainDB: 0}},
					},
				},
				{
					ID:   "a_bgm",
					Kind: "audio",
					Name: "BGM",
					Clips: []project.Clip{
						// "no-vocal-bgm.mp3" must NOT be misclassified as a voice track!
						{ID: "m1", ResourceID: "res_bgm", Name: "no-vocal-bgm.mp3", At: 0, Duration: 240, Effects: project.Effects{Scale: 1, GainDB: -2}},
					},
				},
			},
		},
	}

	issues := analyzeSequenceEditorialQuality(seq, nil)
	found := map[string]int{}
	for _, iss := range issues {
		found[iss.Kind]++
	}
	for _, want := range []string{"subtitle_too_short", "subtitle_fast_reading", "subtitle_overlap", "subtitle_too_long", "bgm_masking_voice"} {
		if found[want] == 0 {
			t.Fatalf("missing expected diagnostic %q in %+v", want, issues)
		}
	}
	if found["subtitle_overlap"] < 2 {
		t.Fatalf("expected nested 3-subtitle overlap to report both inner clips (>=2), got %d (%+v)", found["subtitle_overlap"], issues)
	}
}

func TestEditorialQualitySubtitleTypographyAndShotPacing(t *testing.T) {
	if got := subtitleLineDisplayUnits("中あア한ー，。ｶﾅA\u0301 \r"); got != 18 {
		t.Fatalf("mixed subtitle display units = %d, want 18", got)
	}
	// Pixel budget must monotonically tighten for oversized fonts on real canvases and ignore tiny fixtures.
	if subtitleLineLimit(640, 360, false, 0) != 31 || subtitleLineLimit(640, 360, false, 110) != 10 ||
		subtitleLineLimit(640, 360, false, 120) != 9 || subtitleLineLimit(1080, 1920, true, 190) != 9 ||
		subtitleLineLimit(640, 360, false, math.NaN()) != 31 || subtitleLineLimit(320, 180, false, 36) != 36 {
		t.Fatal("incorrect default font size or pixel budget behavior")
	}
	const fourteen = "一二三四五六七八九十甲乙丙丁"
	seq := project.Sequence{SequenceState: project.SequenceState{
		FPS: project.Rate{Num: 30, Den: 1},
		Tracks: []project.Track{
			{ID: "sub", Kind: "subtitle", Clips: []project.Clip{
				{ID: "width", Duration: 90, Text: fourteen},
				{ID: "three", At: 90, Duration: 90, Text: "第一行\n第二行\n第三行"},
				{ID: "two", At: 180, Duration: 90, Text: "第一行\r\n第二行\n"},
				{ID: "big", At: 270, Duration: 120, Text: fourteen + "\n" + fourteen, FontSize: 144},
			}},
			{ID: "v", Kind: "video", Clips: []project.Clip{
				{ID: "long", At: 30, Duration: 330, Effects: project.Effects{Scale: 1, Subtitles: []project.SubtitleCue{
					{Frame: 30, Duration: 90, Text: fourteen, SizePX: 144},
				}}},
				{ID: "brief", Duration: 11},
				{ID: "boundary", At: 11, Duration: 12},
				{ID: "ten", At: 360, Duration: 300},
				{ID: "zoom", At: 660, Duration: 330, Effects: project.Effects{Scale: 1, ParameterKeyframes: []project.ParameterKeyframe{
					{Kind: "缩放", Duration: 330, Value: 1.04},
				}}},
				{ID: "default", At: 990, Duration: 330},
				{ID: "offset", At: 1320, Duration: 330, Effects: project.Effects{X: 5}},
				{ID: "empty", At: 1650},
			}},
			{ID: "c", Kind: "code", Clips: []project.Clip{
				{ID: "animation", Duration: 330, Effects: project.Effects{Subtitles: []project.SubtitleCue{
					{Duration: 90, Text: "甲\n乙\n丙"},
				}}},
				{ID: "flash", At: 330, Duration: 6},
			}},
			{ID: "hidden", Kind: "code", Hidden: true, Clips: []project.Clip{{ID: "invisible", Duration: 1}}},
		},
	}}
	for _, portrait := range []bool{false, true} {
		seq.Width, seq.Height = 1920, 1080
		want := map[string]string{
			"big/subtitle_line_too_long": "warning", "long/subtitle_line_too_long": "warning",
			"three/subtitle_too_many_lines": "info", "animation/subtitle_too_many_lines": "info",
			"brief/shot_too_brief": "info", "flash/shot_too_brief": "info",
			"long/static_shot_too_long": "info", "default/static_shot_too_long": "info",
		}
		if portrait {
			seq.Width, seq.Height = 1080, 1920
			want["width/subtitle_line_too_long"] = "warning"
		}
		issues := analyzeSequenceEditorialQuality(seq, nil)
		if len(issues) == 0 || issues[0].ClipID != "brief" || seq.Tracks[1].Clips[0].ID != "long" {
			t.Fatalf("shots must be analyzed in time order without mutating the sequence: %+v", issues)
		}
		for _, issue := range issues {
			key := issue.ClipID + "/" + issue.Kind
			if severity, ok := want[key]; !ok || severity != issue.Severity {
				t.Errorf("portrait=%t: unexpected or duplicate issue %+v", portrait, issue)
			}
			if key == "long/subtitle_line_too_long" && (issue.Start != 2 || issue.End != 5) {
				t.Errorf("embedded cue lost its clip offset: %+v", issue)
			}
			delete(want, key)
		}
		if len(want) != 0 {
			t.Errorf("portrait=%t: missing %v", portrait, want)
		}
	}
}

func TestPhase3DuckingEnvelopeMonotoneAcrossCloseVoiceGapsAndLockedTrackSkipped(t *testing.T) {
	// Directly test close-gap voice intervals [2.0, 4.0] and [4.41, 6.5] (0.41s gap < fadeOut+fadeIn=0.8s)
	// even if passed unmerged into buildDuckingGainKeyframes: gain inside BOTH voice intervals MUST stay <= -12 dB!
	keys := buildDuckingGainKeyframes(0, 10, []timeInterval{
		{Start: 2.0, End: 4.0},
		{Start: 4.41, End: 6.5},
	}, 0, -12, 0.3, 0.5)
	if len(keys) < 4 {
		t.Fatalf("expected valid ducking keyframes, got %+v", keys)
	}
	clip := project.Clip{Effects: project.Effects{Scale: 1, GainDB: keys[0].DB, GainKeyframes: keys}}
	tr := project.Track{}
	// Check every 0.05s inside Voice 1 [2.0, 4.0] and Voice 2 [4.41, 6.5]: zero rebound spikes allowed!
	for _, iv := range []timeInterval{{2.0, 4.0}, {4.41, 6.5}} {
		for sec := iv.Start; sec <= iv.End; sec += 0.05 {
			got := effectiveClipGainAt(tr, clip, sec/10.0)
			if got > -11.99 {
				t.Fatalf("ducking rebound spike at %.2fs: got %.2f dB, want <= -12 dB (keys=%+v)", sec, got, keys)
			}
		}
	}
	// Keyframes must be strictly non-decreasing in T and within [0,1].
	for i, k := range keys {
		if k.T < 0 || k.T > 1 || (i > 0 && k.T < keys[i-1].T) {
			t.Fatalf("invalid keyframe ordering at %d: %+v", i, keys)
		}
	}

	// Locked audio track must NOT emit a ducking hint.
	seqLocked := project.Sequence{
		ID: "seq_locked",
		SequenceState: project.SequenceState{
			FPS: project.Rate{Num: 30, Den: 1},
			Tracks: []project.Track{
				{ID: "a_voice", Kind: "audio", Name: "旁白轨", Clips: []project.Clip{{ID: "v1", At: 0, Duration: 90, Effects: project.Effects{Scale: 1}}}},
				{ID: "a_bgm", Kind: "audio", Name: "BGM", Locked: true, Clips: []project.Clip{{ID: "m1", At: 0, Duration: 180, Effects: project.Effects{Scale: 1}}}},
			},
		},
	}
	if hints := buildAudioDuckingHints(seqLocked, nil); len(hints) != 0 {
		t.Fatalf("expected locked BGM track to be skipped, got %+v", hints)
	}
}

func TestPhase3TimelineReadDuckingHintPreservesLinkedVideoAndIsIdempotent(t *testing.T) {
	if _, err := exec.LookPath("ffprobe"); err != nil {
		t.Skip("ffprobe not installed")
	}
	root := t.TempDir()
	st, err := store.Open(filepath.Join(root, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	svc := New(st)
	delivery := filepath.Join(root, "delivery")
	if err := os.MkdirAll(delivery, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := svc.ConfigureDeliveryRoot(delivery); err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	if err := svc.ConfigureProjectWorkspace(ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.CloseProjectWorkspace)
	if err := svc.ConfigureSkillHarness(ctx); err != nil {
		t.Fatal(err)
	}

	sess, err := svc.ProjectFileCommand(ctx, "new", ProjectCommand{Name: "Phase3 Mix", Path: filepath.Join(root, "mix.avp")})
	if err != nil {
		t.Fatal(err)
	}
	projectID := sess.Document.Project.ID
	seqID := sess.Document.Sequences[0].ID

	bgmPath := filepath.Join(root, "bgm-music.wav")
	voicePath := filepath.Join(root, "voice-narration.wav")
	writeSilentWAVSeconds(t, bgmPath, 6.0)
	writeSilentWAVSeconds(t, voicePath, 3.0)

	if _, err := svc.ImportProjectResource(ctx, projectID, bgmPath); err != nil {
		t.Fatal(err)
	}
	imported, err := svc.ImportProjectResource(ctx, projectID, voicePath)
	if err != nil {
		t.Fatal(err)
	}
	bgmRes := imported.Document.Resources[0]
	voiceRes := imported.Document.Resources[1]

	// Also test linked A/V protection if ffmpeg is available: create a 6s video+audio MP4 and give its video clip custom Effects.
	hasLinkedVideo := false
	if _, err := exec.LookPath("ffmpeg"); err == nil {
		avPath := filepath.Join(root, "linked-av.mp4")
		cmd := exec.Command("ffmpeg", "-v", "error", "-y",
			"-f", "lavfi", "-i", "color=c=green:s=160x90:r=30:d=6",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=6",
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-c:a", "aac", "-shortest", avPath)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("ffmpeg av: %v %s", err, out)
		}
		impAV, err := svc.ImportProjectResource(ctx, projectID, avPath)
		if err != nil {
			t.Fatal(err)
		}
		bgmRes = impAV.Document.Resources[len(impAV.Document.Resources)-1]
		hasLinkedVideo = true
	}

	visible, err := svc.ProjectVisibleSet(ctx, projectID)
	if err != nil {
		t.Fatal(err)
	}
	run, err := svc.CreateSkillRun(ctx, "agent:phase3", skill.RunRequest{
		ProjectID:      projectID,
		SequenceID:     seqID,
		SkillID:        "video-use",
		Mode:           "external_mcp",
		Flow:           "lightweight",
		Strategy:       "edit",
		VisibleSHA:     visible.SHA,
		Goal:           "Verify timeline.read audio_mix_hints linked safety and idempotency",
		IdempotencyKey: "phase3-mix-run",
	})
	if err != nil {
		t.Fatal(err)
	}

	tv, err := svc.Timeline(ctx, projectID, seqID)
	if err != nil {
		t.Fatal(err)
	}
	v1ID, a1ID := "", ""
	for _, tr := range tv.Sequence.Tracks {
		if tr.Kind == "video" && v1ID == "" {
			v1ID = tr.ID
		}
		if tr.Kind == "audio" && a1ID == "" {
			a1ID = tr.ID
		}
	}
	addTrackArgs, _ := json.Marshal(map[string]any{
		"sequence_id": seqID,
		"command": project.Command{
			Session:          tv.Session,
			ExpectedRevision: tv.Sequence.Revision,
			IdempotencyKey:   "p3-add-a2",
			Label:            "add narration audio track",
			Operations:       []project.Operation{{Type: "track.add", Kind: "audio", Name: "旁白轨"}},
		},
	})
	run, _, err = svc.ExecuteSkillTool(ctx, "agent:phase3", run.ID, skill.ToolRequest{
		Name: "timeline.edit", Arguments: addTrackArgs, ExpectedVersion: run.Version, IdempotencyKey: "p3-tool-add-a2",
	})
	if err != nil {
		t.Fatalf("track.add failed: %v", err)
	}

	tv, err = svc.Timeline(ctx, projectID, seqID)
	if err != nil {
		t.Fatal(err)
	}
	a2ID := ""
	for _, tr := range tv.Sequence.Tracks {
		if tr.Kind == "audio" && tr.ID != a1ID {
			a2ID = tr.ID
			break
		}
	}

	// Place voice at At: 0 (edge-case: voice aligned with BGM start, testing idempotency & no double-ducking!).
	insertOps := []project.Operation{}
	if hasLinkedVideo {
		insertOps = append(insertOps, project.Operation{Type: "clip.insert", TrackID: v1ID, ResourceID: bgmRes.ID, At: 0})
	} else {
		insertOps = append(insertOps, project.Operation{Type: "clip.insert", TrackID: a1ID, ResourceID: bgmRes.ID, At: 0})
	}
	insertOps = append(insertOps, project.Operation{Type: "clip.insert", TrackID: a2ID, ResourceID: voiceRes.ID, At: 0})
	insertArgs, _ := json.Marshal(map[string]any{
		"sequence_id": seqID,
		"command": project.Command{
			Session:          tv.Session,
			ExpectedRevision: tv.Sequence.Revision,
			IdempotencyKey:   "p3-insert-audio",
			Label:            "insert bgm/av and voice at 0",
			Operations:       insertOps,
		},
	})
	run, _, err = svc.ExecuteSkillTool(ctx, "agent:phase3", run.ID, skill.ToolRequest{
		Name: "timeline.edit", Arguments: insertArgs, ExpectedVersion: run.Version, IdempotencyKey: "p3-tool-insert",
	})
	if err != nil {
		t.Fatalf("clip.insert failed: %v", err)
	}

	// If linked video was inserted, give the video clip custom Effects (Scale: 1.5, X: 25) to prove ducking does NOT clobber linked video!
	if hasLinkedVideo {
		tv, err = svc.Timeline(ctx, projectID, seqID)
		if err != nil {
			t.Fatal(err)
		}
		vClipID := tv.Sequence.Tracks[0].Clips[0].ID
		customVFx := project.Effects{Scale: 1.5, X: 25, Y: -10}
		vEditArgs, _ := json.Marshal(map[string]any{
			"sequence_id": seqID,
			"command": project.Command{
				Session:          tv.Session,
				ExpectedRevision: tv.Sequence.Revision,
				IdempotencyKey:   "p3-custom-vfx",
				Label:            "set custom video effects",
				Operations:       []project.Operation{{Type: "clip.update", ClipIDs: []string{vClipID}, Unlinked: true, Effects: &customVFx}},
			},
		})
		run, _, err = svc.ExecuteSkillTool(ctx, "agent:phase3", run.ID, skill.ToolRequest{
			Name: "timeline.edit", Arguments: vEditArgs, ExpectedVersion: run.Version, IdempotencyKey: "p3-tool-vfx",
		})
		if err != nil {
			t.Fatalf("custom video clip.update failed: %v", err)
		}
	}

	// Default timeline.read (flags omitted) must NOT include hints.
	readDefaultArgs, _ := json.Marshal(map[string]any{"sequence_id": seqID})
	run, rawDefault, err := svc.ExecuteSkillTool(ctx, "agent:phase3", run.ID, skill.ToolRequest{
		Name: "timeline.read", Arguments: readDefaultArgs, ExpectedVersion: run.Version, IdempotencyKey: "p3-read-default",
	})
	if err != nil {
		t.Fatalf("timeline.read default failed: %v", err)
	}
	var defaultView TimelineView
	if err := json.Unmarshal(rawDefault, &defaultView); err != nil {
		t.Fatal(err)
	}
	if len(defaultView.AdvisoryIssues) != 0 || len(defaultView.AudioMixHints) != 0 {
		t.Fatalf("default timeline.read should omit hints, got issues=%d mix=%d", len(defaultView.AdvisoryIssues), len(defaultView.AudioMixHints))
	}

	// timeline.read with both flags enabled returns bgm_masking_voice + ready-to-apply ducking operation (Unlinked: true).
	readHintsArgs, _ := json.Marshal(map[string]any{
		"sequence_id":             seqID,
		"include_quality_hints":   true,
		"include_audio_mix_hints": true,
	})
	run, rawHints, err := svc.ExecuteSkillTool(ctx, "agent:phase3", run.ID, skill.ToolRequest{
		Name: "timeline.read", Arguments: readHintsArgs, ExpectedVersion: run.Version, IdempotencyKey: "p3-read-hints",
	})
	if err != nil {
		t.Fatalf("timeline.read hints failed: %v", err)
	}
	var hintView TimelineView
	if err := json.Unmarshal(rawHints, &hintView); err != nil {
		t.Fatal(err)
	}
	hasMasking := false
	for _, iss := range hintView.AdvisoryIssues {
		if iss.Kind == "bgm_masking_voice" {
			hasMasking = true
		}
	}
	if !hasMasking {
		t.Fatalf("expected bgm_masking_voice warning before ducking, got %+v", hintView.AdvisoryIssues)
	}
	if len(hintView.AudioMixHints) != 1 || !hintView.AudioMixHints[0].SuggestedOperation.Unlinked {
		t.Fatalf("expected 1 audio ducking hint with Unlinked=true, got %+v", hintView.AudioMixHints)
	}

	// Apply the suggested_operation VERBATIM through timeline.edit (clip.update)!
	applyArgs, _ := json.Marshal(map[string]any{
		"sequence_id": seqID,
		"command": project.Command{
			Session:          hintView.Session,
			ExpectedRevision: hintView.Sequence.Revision,
			IdempotencyKey:   "p3-apply-ducking",
			Label:            "apply BGM ducking keyframes",
			Operations:       []project.Operation{hintView.AudioMixHints[0].SuggestedOperation},
		},
	})
	run, _, err = svc.ExecuteSkillTool(ctx, "agent:phase3", run.ID, skill.ToolRequest{
		Name: "timeline.edit", Arguments: applyArgs, ExpectedVersion: run.Version, IdempotencyKey: "p3-tool-apply-duck",
	})
	if err != nil {
		t.Fatalf("applying suggested_operation verbatim failed: %v", err)
	}

	// Re-read quality & audio mix hints:
	// 1) bgm_masking_voice must be RESOLVED;
	// 2) audio_mix_hints MUST be empty (idempotent even when voice is at At:0!);
	// 3) Linked video clip's custom Effects (Scale: 1.5, X: 25) MUST be 100% preserved!
	run, rawAfter, err := svc.ExecuteSkillTool(ctx, "agent:phase3", run.ID, skill.ToolRequest{
		Name: "timeline.read", Arguments: readHintsArgs, ExpectedVersion: run.Version, IdempotencyKey: "p3-read-after-duck",
	})
	if err != nil {
		t.Fatalf("timeline.read after ducking failed: %v", err)
	}
	var afterView TimelineView
	if err := json.Unmarshal(rawAfter, &afterView); err != nil {
		t.Fatal(err)
	}
	for _, iss := range afterView.AdvisoryIssues {
		if iss.Kind == "bgm_masking_voice" {
			t.Fatalf("expected bgm_masking_voice resolved after applying ducking hint, still got: %+v", iss)
		}
	}
	if len(afterView.AudioMixHints) != 0 {
		t.Fatalf("expected ducking hints to be idempotent (0 hints after apply at At=0), got %+v", afterView.AudioMixHints)
	}
	if hasLinkedVideo {
		vFx := afterView.Sequence.Tracks[0].Clips[0].Effects
		if vFx.Scale != 1.5 || vFx.X != 25 || vFx.Y != -10 {
			t.Fatalf("ducking linked audio clip clobbered linked video Effects! got %+v", vFx)
		}
	}
}
