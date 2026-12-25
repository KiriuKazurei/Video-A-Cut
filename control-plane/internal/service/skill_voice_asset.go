package service

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/model"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/project"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/skill"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/tts"
)

// VoiceSynthesizeRequest asks the open project to render one narration asset.
// The Agent places it afterwards with timeline.edit clip.insert. scripts.propose
// still clears flat-plan voice settings; this tool does not write those fields.
type VoiceSynthesizeRequest struct {
	Text     string       `json:"text"`
	Settings tts.Settings `json:"settings"`
	Name     string       `json:"name,omitempty"`
}

func narrationAssetName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "旁白", nil
	}
	if len([]rune(name)) > 80 || strings.ContainsAny(name, `/\`+string(os.PathSeparator)+"\x00") {
		return "", fmt.Errorf("旁白名称无效: %w", model.ErrArgument)
	}
	return name, nil
}

// projectGeneratedFile creates vac-generated next to the open AVP and rejects
// symlink escapes. Callers never supply the directory.
func (s *Service) projectGeneratedFile(name string) (string, error) {
	w := s.workspace
	if w == nil {
		return "", model.ErrInvalidState
	}
	w.mu.Lock()
	projectPath := w.path
	w.mu.Unlock()
	if !filepath.IsAbs(projectPath) {
		return "", model.ErrInvalidState
	}
	if name == "" || name != filepath.Base(name) || strings.ContainsAny(name, `/\`) {
		return "", model.ErrArgument
	}
	projectDir := filepath.Dir(projectPath)
	dir := filepath.Join(projectDir, "vac-generated")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return "", model.ErrForbidden
	}
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return "", model.ErrForbidden
	}
	realProject, err := filepath.EvalSymlinks(projectDir)
	if err != nil {
		return "", model.ErrForbidden
	}
	if !strings.EqualFold(filepath.Clean(realDir), filepath.Clean(dir)) {
		return "", model.ErrForbidden
	}
	rel, err := filepath.Rel(realProject, realDir)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", model.ErrForbidden
	}
	return filepath.Join(dir, name), nil
}

func (s *Service) synthesizeSkillVoice(ctx context.Context, r *skill.Run, args json.RawMessage) (json.RawMessage, error) {
	var req VoiceSynthesizeRequest
	if err := decodeSkillArgs(args, &req); err != nil {
		return nil, err
	}
	if !s.WorkspaceEnabled() || r.ProjectID == "" || r.ProjectID != s.CurrentProjectID() {
		return nil, fmt.Errorf("配音只能写入当前打开的工程: %w", model.ErrForbidden)
	}
	name, err := narrationAssetName(req.Name)
	if err != nil {
		return nil, err
	}
	text := strings.TrimSpace(req.Text)
	if !tts.ValidText(text, 1000, true) {
		return nil, fmt.Errorf("旁白为 1～1000 字符: %w", model.ErrArgument)
	}
	if err = req.Settings.Validate(); err != nil {
		return nil, fmt.Errorf("%v: %w", err, model.ErrArgument)
	}
	if req.Settings.External() && !s.ProviderPolicy().ExternalTTS {
		return nil, fmt.Errorf("请在服务商设置中启用云端配音: %w", model.ErrForbidden)
	}
	runtime := s.ttsRuntime
	if runtime == nil || !runtime.ready {
		return nil, fmt.Errorf("TTS 运行环境未配置: %w", model.ErrInvalidState)
	}
	output, err := s.projectGeneratedFile(newID("voice") + ".wav")
	if err != nil {
		return nil, err
	}
	remove := true
	defer func() {
		if remove {
			_ = os.Remove(output)
		}
	}()
	jobCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	stop := context.AfterFunc(runtime.ctx, cancel)
	defer stop()
	runtime.mu.Lock()
	if runtime.closed {
		runtime.mu.Unlock()
		return nil, model.ErrInvalidState
	}
	runtime.wg.Add(1)
	runtime.mu.Unlock()
	defer runtime.wg.Done()
	select {
	case runtime.gate <- struct{}{}:
		defer func() { <-runtime.gate }()
	case <-jobCtx.Done():
		return nil, jobCtx.Err()
	}
	result, err := s.runTTSProcess(jobCtx, map[string]any{"text": text, "settings": req.Settings, "output": output})
	if err != nil {
		return nil, fmt.Errorf("%s: %w", ttsErrorMessage(err), model.ErrInvalidState)
	}
	if r.ProjectID != s.CurrentProjectID() {
		return nil, fmt.Errorf("工程已切换，旁白未导入: %w", model.ErrConflict)
	}
	resource, err := s.commitGeneratedNarration(ctx, r, output, name, result.Duration)
	if err != nil {
		return nil, err
	}
	remove = false
	out := map[string]any{
		"asset_id":    resource.ID,
		"resource_id": resource.ID,
		"duration":    resource.Out,
		"name":        resource.Name,
	}
	if segs := estimateNarrationSegments(text, resource.Out); len(segs) > 0 {
		out["segments"] = segs
	}
	return json.Marshal(out)
}

func narrationDurationOK(probed project.Resource, reported float64) error {
	if probed.Kind != "audio" || !finiteScriptTime(probed.Out) || probed.Out <= 0 || probed.Out > 600 {
		return fmt.Errorf("旁白时长无效: %w", model.ErrInvalidState)
	}
	if reported > 0 && (reported > probed.Out+0.5 || probed.Out > reported+0.5) {
		return fmt.Errorf("旁白时长与文件不一致: %w", model.ErrInvalidState)
	}
	return nil
}

func (s *Service) commitGeneratedNarration(ctx context.Context, run *skill.Run, path, name string, reported float64) (project.Resource, error) {
	var resource project.Resource
	w := s.workspace
	if w == nil {
		return resource, model.ErrInvalidState
	}
	if err := w.lockMutation(ctx); err != nil {
		return resource, err
	}
	defer w.op.Unlock()
	if run.ProjectID != s.CurrentProjectID() {
		return resource, model.ErrNotFound
	}
	// Probe before any project, asset, or snapshot write.
	resource, err := s.inspectResource(ctx, path)
	if err != nil {
		return resource, err
	}
	if err = narrationDurationOK(resource, reported); err != nil {
		return resource, err
	}
	resource.Name = name
	resource.AssetID = resource.ID
	if resource.Metadata == nil {
		resource.Metadata = map[string]any{}
	}
	resource.Metadata["agent_generated"] = true
	if err = s.materializeResourceApproved(ctx, resource, run.ProjectID, false); err != nil {
		return resource, err
	}
	w.mu.Lock()
	previousDirty := w.dirty
	w.document.Resources = append(w.document.Resources, resource)
	w.dirty = true
	w.mu.Unlock()
	if err = s.attachGeneratedNarration(ctx, run, resource); err != nil {
		w.mu.Lock()
		if n := len(w.document.Resources); n > 0 && w.document.Resources[n-1].ID == resource.ID {
			w.document.Resources = w.document.Resources[:n-1]
		}
		w.dirty = previousDirty
		w.mu.Unlock()
		s.removeGeneratedAsset(ctx, run.ProjectID, resource.ID)
		return resource, err
	}
	s.rememberResourceEdit(nil, resource)
	s.publish("resource.changed", map[string]any{"project_id": run.ProjectID, "resource_id": resource.ID})
	return resource, nil
}

func (s *Service) attachGeneratedNarration(ctx context.Context, run *skill.Run, resource project.Resource) error {
	var snap harnessSnapshot
	if err := s.st.SkillSnapshot(ctx, run.ID, &snap); err != nil {
		return err
	}
	snap.Generated = append(snap.Generated, skill.Media{
		Kind: "audio", ID: resource.ID, AssetID: resource.ID, Name: resource.Name,
		In: 0, Out: resource.Out, SHA: resource.Source.SHA256,
	})
	return s.st.ReplaceSkillSnapshot(ctx, run.ID, snap)
}

func (s *Service) removeGeneratedAsset(ctx context.Context, projectID, id string) {
	_, _ = s.st.DB().ExecContext(ctx, "DELETE FROM assets WHERE asset_id=?", id)
	dir, err := s.harnessDirectory(filepath.Join("projects", projectID, "references", id))
	if err == nil {
		_ = os.RemoveAll(dir)
	}
}

func (s *Service) generatedMediaIntact(ctx context.Context, projectID string, m skill.Media) error {
	r, err := s.ProjectResource(projectID, m.ID)
	if err != nil || r.Removed || r.Missing || r.Kind != m.Kind {
		return fmt.Errorf("本任务生成的素材已变化: %w", model.ErrConflict)
	}
	sum, err := s.cachedFileSHA256(ctx, r.Source.OriginalPath)
	if err != nil || sum != m.SHA || !finiteScriptTime(r.Out) || r.Out+1e-3 < m.Out || m.Out+1e-3 < r.Out {
		return fmt.Errorf("本任务生成的素材已变化: %w", model.ErrConflict)
	}
	return nil
}

// snapshotAllowedMedia returns all resource and asset IDs authorized for this
// run: frozen visible project media plus media generated within this run.
func snapshotAllowedMedia(snap harnessSnapshot) map[string]bool {
	allowed := make(map[string]bool, (len(snap.Media)+len(snap.Generated))*2)
	for _, m := range snap.Media {
		if m.ID != "" {
			allowed[m.ID] = true
		}
		if m.AssetID != "" {
			allowed[m.AssetID] = true
		}
	}
	for _, m := range snap.Generated {
		if m.ID != "" {
			allowed[m.ID] = true
		}
		if m.AssetID != "" {
			allowed[m.AssetID] = true
		}
	}
	return allowed
}

func skillEditStaysInSnapshot(snap harnessSnapshot, cmd project.Command) error {
	allowed := snapshotAllowedMedia(snap)
	for _, op := range cmd.Operations {
		ids := []string{}
		if op.ResourceID != "" {
			ids = append(ids, op.ResourceID)
		}
		for _, clip := range op.Clips {
			if clip.ResourceID != "" {
				ids = append(ids, clip.ResourceID)
			}
		}
		for _, id := range ids {
			if !allowed[id] {
				return fmt.Errorf("素材不在本任务冻结范围内: %w", model.ErrForbidden)
			}
		}
	}
	return nil
}
