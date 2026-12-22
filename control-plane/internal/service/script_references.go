package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/model"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/project"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/scriptsyntax"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/skill"
)

func (s *Service) resolveScriptDocument(w ScriptWorkbench) (scriptsyntax.Document, error) {
	doc := scriptsyntax.Parse(w.Script.Body)
	if !s.WorkspaceEnabled() {
		return doc, nil
	}
	ws := s.workspace
	ws.mu.Lock()
	defer ws.mu.Unlock()
	if ws.document == nil {
		return doc, model.ErrInvalidState
	}
	refs, err := project.BindReferences(ws.document, w.Script.Body, w.References, "", true)
	if err != nil {
		return doc, fmt.Errorf("%v: %w", err, model.ErrConflict)
	}
	cursor := 0
	for i := range doc.Paragraphs {
		p := &doc.Paragraphs[i]
		p.Video = ""
		for range p.References {
			if cursor >= len(refs) {
				return doc, model.ErrArgument
			}
			ref := refs[cursor]
			cursor++
			resolved, e := project.ResolveReference(ws.document, ref)
			if e != nil {
				return doc, fmt.Errorf("%v: %w", e, model.ErrConflict)
			}
			resolved.ID = ref.ID
			p.ResolvedReferences = append(p.ResolvedReferences, resolved)
			if ref.Kind == "video" {
				if p.VideoID != "" && p.VideoID != ref.ResourceID {
					return doc, fmt.Errorf("同段多个画面素材，请拆成段落: %w", model.ErrArgument)
				}
				p.VideoID = ref.ResourceID
			}
		}
		if p.VideoID == "" {
			for _, ref := range p.ResolvedReferences {
				if ref.MediaID != "" {
					for _, r := range ws.document.Resources {
						if r.ID == ref.MediaID && r.Kind == "video" {
							p.VideoID = r.ID
							break
						}
					}
				}
				if p.VideoID != "" {
					break
				}
			}
		}
	}
	return doc, nil
}

func (s *Service) bindHarnessReferences(plan *skill.Plan) error {
	if !s.WorkspaceEnabled() {
		return nil
	}
	ws := s.workspace
	ws.mu.Lock()
	refs, err := project.BindReferences(ws.document, plan.Body, plan.References, "", true)
	ws.mu.Unlock()
	if err != nil {
		return fmt.Errorf("%v: %w", err, model.ErrArgument)
	}
	plan.References = refs
	w := ScriptWorkbench{Script: model.Script{Body: plan.Body}, References: refs}
	doc, err := s.resolveScriptDocument(w)
	if err != nil {
		return err
	}
	for i, paragraph := range doc.Paragraphs {
		if i >= len(plan.Segments) {
			break
		}
		segment := plan.Segments[i]
		if paragraph.VideoID != "" && segment.MediaID != paragraph.VideoID {
			return fmt.Errorf("计划没有使用绑定的素材: %w", model.ErrArgument)
		}
		for _, ref := range paragraph.ResolvedReferences {
			if ref.AnchorTime != nil && ref.MediaID == segment.MediaID {
				at := project.Seconds(*ref.AnchorTime)
				if at < segment.Start || at >= segment.End {
					return fmt.Errorf("计划选段不包含引用帧: %w", model.ErrArgument)
				}
			}
		}
	}
	return nil
}

// saveDeliveryProjectCopy writes a read-only editable .avp snapshot of the exact
// reviewed/rendered sequence into the run's delivery directory without mutating
// the user's disk .avp or workspace dirty state. Because it runs before the final
// succeeded run transaction commits, the copy's purpose is preserving the full
// editable timeline/resource structure rather than terminal run history.
func (s *Service) saveDeliveryProjectCopy(ctx context.Context, run *skill.Run, expectedRevision uint64, expectedContentVersion string) (*skill.Artifact, map[string]any, error) {
	if !s.WorkspaceEnabled() || s.workspace == nil || run.ProjectID == "" || run.ProjectID != s.CurrentProjectID() {
		return nil, map[string]any{"dirty": false, "has_path": false, "delivery_copy_saved": false}, nil
	}
	w := s.workspace
	if err := w.lockMutation(ctx); err != nil {
		return nil, nil, err
	}
	doc, _, err := s.captureProject(ctx)
	var dirty, hasPath bool
	if err == nil {
		w.mu.Lock()
		dirty = w.dirty
		hasPath = w.path != ""
		w.mu.Unlock()
	}
	w.op.Unlock()
	if err != nil {
		return nil, nil, err
	}
	if doc.Project.ID != run.ProjectID {
		return nil, nil, model.ErrConflict
	}
	idx := sequenceIndex(doc, run.SequenceID)
	if idx < 0 || doc.Sequences[idx].Revision != expectedRevision || sequenceContentVersion(doc, doc.Sequences[idx]) != expectedContentVersion {
		return nil, nil, model.ErrConflict
	}
	dir, err := s.skillRunDir(*run)
	if err != nil {
		return nil, nil, err
	}
	filesDir := filepath.Join(dir, "files")
	for i := range doc.Resources {
		r := &doc.Resources[i]
		if r.Source.OriginalPath != "" {
			if rel, e := filepath.Rel(filesDir, r.Source.OriginalPath); e == nil {
				r.Source.RelativePath = filepath.ToSlash(rel)
			}
		}
	}
	stage := filepath.Join(dir, newID("delivery-project")+".avp")
	defer func() { _ = os.Remove(stage) }()
	if err := project.WriteAtomic(stage, doc); err != nil {
		return nil, nil, err
	}
	artifact, err := s.registerSkillArtifact(run, stage, "delivery-project.avp", "project", 0)
	if err != nil {
		return nil, nil, err
	}
	state := map[string]any{
		"dirty":                     dirty,
		"has_path":                  hasPath,
		"delivery_copy_saved":       true,
		"delivery_project_artifact": artifact,
	}
	return &artifact, state, nil
}

func sequenceStructureSummary(seq project.Sequence) map[string]any {
	videoClips, codeClips, audioClips, subtitleCues := 0, 0, 0, 0
	for _, track := range sequenceTracks(seq) {
		switch track.Kind {
		case "video":
			videoClips += len(track.Clips)
		case "code":
			codeClips += len(track.Clips)
		case "audio":
			audioClips += len(track.Clips)
		case "subtitle":
			subtitleCues += len(track.Clips)
		}
		for _, clip := range track.Clips {
			subtitleCues += len(clip.Effects.Subtitles)
		}
	}
	return map[string]any{
		"tracks":        len(sequenceTracks(seq)),
		"video_clips":   videoClips,
		"code_clips":    codeClips,
		"audio_clips":   audioClips,
		"subtitle_cues": subtitleCues,
	}
}

func generatedMediaIDSet(snap harnessSnapshot) map[string]bool {
	ids := make(map[string]bool, len(snap.Generated)*2)
	for _, m := range snap.Generated {
		if m.ID != "" {
			ids[m.ID] = true
		}
		if m.AssetID != "" {
			ids[m.AssetID] = true
		}
	}
	return ids
}

// Worker diagnostics and filesystem errors can contain local paths. Keep the
// error category for run recovery without forwarding those details to Agents.
func sequenceDeliveryError(err error) error {
	for _, kind := range []error{model.ErrArgument, model.ErrConflict, model.ErrForbidden, model.ErrNotFound, context.Canceled, context.DeadlineExceeded} {
		if errors.Is(err, kind) {
			return kind
		}
	}
	return fmt.Errorf("sequence delivery failed: %w", model.ErrInvalidState)
}

func (s *Service) finishSequenceEdit(ctx context.Context, run *skill.Run, snap harnessSnapshot, args json.RawMessage) (map[string]any, error) {
	var req struct {
		Revision       uint64                 `json:"sequence_revision"`
		ContentVersion string                 `json:"content_version"`
		Export         *SequenceExportOptions `json:"export,omitempty"`
		// Review asks the Agent to inspect composed frames before this delivery.
		// Omitted, the structured finish still renders and completes immediately.
		Review bool `json:"review"`
		// SaveDeliveryCopy writes a read-only editable .avp copy into the run's
		// delivery directory without touching the user's disk .avp or dirty state.
		// Defaults to true in workspace mode.
		SaveDeliveryCopy *bool `json:"save_delivery_copy,omitempty"`
	}
	if err := decodeSkillArgs(args, &req); err != nil {
		return nil, err
	}
	spec, err := normalizeSequenceExport(req.Export)
	if err != nil {
		return nil, fmt.Errorf("%v: %w", err, model.ErrArgument)
	}
	view, err := s.Timeline(ctx, run.ProjectID, run.SequenceID)
	if err != nil {
		return nil, sequenceDeliveryError(err)
	}
	if req.Revision != view.Sequence.Revision || req.ContentVersion != view.ContentVersion || run.SequenceContentVersion != view.ContentVersion {
		return nil, model.ErrConflict
	}
	programFrames := sequenceProgramFrameIDs(run, view.ContentVersion)
	inspected := sequenceInspectedProgramFrames(run, view.ContentVersion)
	inspectedIDs := inspectedProgramFrameIDs(inspected)
	durationSec := view.Sequence.FPS.Seconds(sequenceEndFrame(view.Sequence))
	if req.Review {
		if len(programFrames) == 0 {
			return nil, fmt.Errorf("sequence.frames must inspect this content version before a review finish: %w", model.ErrArgument)
		}
		if len(inspected) == 0 {
			return nil, fmt.Errorf("artifacts.get must read the composed program frames before a review finish: %w", model.ErrArgument)
		}
		if durationSec > 2.0 && countDistinctFrameTimestamps(inspected) < 2 {
			return nil, fmt.Errorf("review finish for sequences longer than 2s requires reading at least 2 distinct program frame timestamps via sequence.frames and artifacts.get: %w", model.ErrArgument)
		}
	}

	var (
		artifact      skill.Artifact
		basicQuality  json.RawMessage
		subtitleArt   *skill.Artifact
		presetID      string
		budgetWarning string
	)
	if !spec.Native {
		minSec := estimateExportMinimumSeconds(durationSec, spec, view.Sequence)
		elapsed := run.ElapsedMilliseconds - run.BudgetElapsedBase
		if elapsed < 0 {
			elapsed = 0
		}
		remainingSec := int64(run.Budget.MaxSeconds) - elapsed/1000
		if remainingSec < 0 {
			remainingSec = 0
		}
		if minSec > 0 && remainingSec < minSec*3 {
			cacheReady, cacheErr := s.sequenceExportCacheReady(ctx, run.ProjectID, run.SequenceID, view, spec)
			if cacheErr != nil {
				return nil, cacheErr
			}
			if !cacheReady {
				if remainingSec < minSec {
					if minSec > int64(skillSecondCap) {
						return nil, fmt.Errorf("剩余任务时间预算不足以完成该规格显式导出（剩余 %ds，保守估算超过单任务 %ds 上限）；请降低导出分辨率、改用 H.264 或使用当前节目预设: %w", remainingSec, skillSecondCap, errExportBudget)
					}
					return nil, fmt.Errorf("剩余任务时间预算不足以完成显式导出（剩余 %ds，保守估算至少需要 %ds）；请降低导出分辨率、改用 H.264、使用当前节目预设，或在建任务时提高 max_seconds: %w", remainingSec, minSec, errExportBudget)
				}
				budgetWarning = fmt.Sprintf("显式导出剩余时间预算偏紧（剩余 %ds，保守估算 %ds）", remainingSec, minSec)
			}
		}
		report, path, err := s.renderSequenceExport(ctx, run.ProjectID, run.SequenceID, view, spec)
		if err != nil {
			return nil, sequenceDeliveryError(err)
		}
		artifact, err = s.registerSkillArtifact(run, path, "sequence-"+spec.ID+".mp4", "mp4", 0)
		if err != nil {
			return nil, sequenceDeliveryError(err)
		}
		if artifact.SHA != report.SHA256 {
			return nil, model.ErrConflict
		}
		artifact.BasicQuality = report.BasicQuality
		run.Artifacts[len(run.Artifacts)-1].BasicQuality = report.BasicQuality
		basicQuality = report.BasicQuality
		presetID = spec.ID
		if report.SubtitleSidecar != "" {
			sub, err := s.registerSkillArtifact(run, report.SubtitleSidecar, "sequence-"+spec.ID+".srt", "srt", 0)
			if err != nil {
				return nil, sequenceDeliveryError(err)
			}
			subtitleArt = &sub
		}
	} else {
		report, err := s.CreateSequencePreview(ctx, run.ProjectID, run.SequenceID, SequencePreviewRequest{Session: view.Session, ExpectedRevision: view.Sequence.Revision, ContentVersion: view.ContentVersion})
		if err != nil {
			return nil, sequenceDeliveryError(err)
		}
		path, err := s.SequencePreviewPath(ctx, run.ProjectID, run.SequenceID, view.ContentVersion)
		if err != nil {
			return nil, sequenceDeliveryError(err)
		}
		artifact, err = s.registerSkillArtifact(run, path, "sequence-program.mp4", "mp4", 0)
		if err != nil {
			return nil, sequenceDeliveryError(err)
		}
		if artifact.SHA != report.SHA256 {
			return nil, model.ErrConflict
		}
		artifact.BasicQuality = report.BasicQuality
		run.Artifacts[len(run.Artifacts)-1].BasicQuality = report.BasicQuality
		basicQuality = report.BasicQuality
	}

	wantDeliveryCopy := s.WorkspaceEnabled()
	if req.SaveDeliveryCopy != nil {
		wantDeliveryCopy = *req.SaveDeliveryCopy
	}
	var (
		deliveryProj *skill.Artifact
		projectState map[string]any
	)
	if wantDeliveryCopy {
		deliveryProj, projectState, err = s.saveDeliveryProjectCopy(ctx, run, view.Sequence.Revision, view.ContentVersion)
		if err != nil {
			return nil, sequenceDeliveryError(err)
		}
	} else if s.WorkspaceEnabled() && s.workspace != nil {
		s.workspace.mu.Lock()
		dirty, hasPath := s.workspace.dirty, s.workspace.path != ""
		s.workspace.mu.Unlock()
		projectState = map[string]any{"dirty": dirty, "has_path": hasPath, "delivery_copy_saved": false}
	} else {
		projectState = map[string]any{"dirty": false, "has_path": false, "delivery_copy_saved": false}
	}

	run.State = "succeeded"
	reviewEvidence := map[string]any{
		"reviewed":            req.Review,
		"program_frame_ids":   programFrames,
		"inspected_frame_ids": inspectedIDs,
	}
	advisoryIssues := analyzeSequenceEditorialQuality(view.Sequence, generatedMediaIDSet(snap))
	deliverySummary := map[string]any{
		"sequence_id":       run.SequenceID,
		"sequence_revision": view.Sequence.Revision,
		"content_version":   view.ContentVersion,
		"duration_seconds":  durationSec,
		"structure":         sequenceStructureSummary(view.Sequence),
		"project_state":     projectState,
		"review_evidence":   reviewEvidence,
		"artifact":          artifact,
		"basic_quality":     basicQuality,
		"advisory_issues":   advisoryIssues,
		"human_acceptance":  "not_checked",
	}
	if budgetWarning != "" {
		deliverySummary["budget_warning"] = budgetWarning
	}
	out := map[string]any{
		"completed":         true,
		"structured_edit":   true,
		"reviewed":          req.Review,
		"program_frame_ids": programFrames,
		"sequence_revision": view.Sequence.Revision,
		"content_version":   view.ContentVersion,
		"artifact":          artifact,
		"basic_quality":     basicQuality,
		"human_acceptance":  "not_checked",
		"delivery_summary":  deliverySummary,
	}
	if deliveryProj != nil {
		out["delivery_project_artifact"] = *deliveryProj
	}
	if presetID != "" {
		out["preset_id"] = presetID
	}
	if subtitleArt != nil {
		deliverySummary["subtitle_artifact"] = *subtitleArt
		out["subtitle_artifact"] = *subtitleArt
		out["subtitle_sidecar"] = subtitleArt.ID
	}
	return out, nil
}
