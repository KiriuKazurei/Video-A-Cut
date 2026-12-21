package service

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/model"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/project"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/skill"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/store"
)

func locateRepoRootForTest(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for cur := wd; cur != "" && cur != filepath.Dir(cur); cur = filepath.Dir(cur) {
		if _, err := os.Stat(filepath.Join(cur, "workers", "python", "vac_worker", "script_workbench.py")); err == nil {
			return cur
		}
	}
	t.Fatal("failed to locate repository root")
	return ""
}

func TestPhase1ReviewRequiresActualArtifactReadAndMultiTimestampCoverage(t *testing.T) {
	for _, bin := range []string{"ffmpeg", "ffprobe", "node"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skip(bin + " not installed")
		}
	}
	py := findPythonBinary()
	if py == "" {
		t.Skip("python not installed")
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
	repoRoot := locateRepoRootForTest(t)
	if err := svc.ConfigureTTS(py, filepath.Join(repoRoot, "workers", "python")); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.CloseTTS)

	if err := svc.ConfigureSkillHarness(ctx); err != nil {
		t.Fatal(err)
	}

	avpPath := filepath.Join(root, "user-project.avp")
	sess, err := svc.ProjectFileCommand(ctx, "new", ProjectCommand{Name: "Phase1 Delivery", Path: avpPath})
	if err != nil {
		t.Fatal(err)
	}
	projectID := sess.Document.Project.ID
	seqID := sess.Document.Sequences[0].ID

	// Create a 3.0s real video clip (90 frames at 30fps, > 2.0s threshold).
	videoPath := filepath.Join(root, "clip3s.mp4")
	cmd := exec.Command("ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=160x90:r=30:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-threads", "1", videoPath)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg: %v %s", err, out)
	}
	imported, err := svc.ImportProjectResource(ctx, projectID, videoPath)
	if err != nil {
		t.Fatal(err)
	}
	videoRes := imported.Document.Resources[0]

	// Save the user's original AVP before the run starts so we can prove run.finish
	// writes only a delivery copy and never overwrites the user's disk .avp.
	if _, err := svc.ProjectFileCommand(ctx, "save", ProjectCommand{}); err != nil {
		t.Fatal(err)
	}
	origAVPBytes, err := os.ReadFile(avpPath)
	if err != nil {
		t.Fatal(err)
	}

	visible, err := svc.ProjectVisibleSet(ctx, projectID)
	if err != nil {
		t.Fatal(err)
	}
	run, err := svc.CreateSkillRun(ctx, "agent:phase1", skill.RunRequest{
		ProjectID:      projectID,
		SequenceID:     seqID,
		SkillID:        "video-use",
		Mode:           "external_mcp",
		Flow:           "lightweight",
		Strategy:       "edit",
		VisibleSHA:     visible.SHA,
		Goal:           "Edit 3s clip, inspect frames, deliver editable AVP copy",
		IdempotencyKey: "phase1-delivery-run",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Insert the 3s clip onto V1 (marks workspace dirty).
	tv, err := svc.Timeline(ctx, projectID, seqID)
	if err != nil {
		t.Fatal(err)
	}
	editArgs, _ := json.Marshal(map[string]any{
		"sequence_id": seqID,
		"command": project.Command{
			Session:          tv.Session,
			ExpectedRevision: tv.Sequence.Revision,
			IdempotencyKey:   "p1-insert-v1",
			Label:            "insert 3s clip",
			Operations: []project.Operation{{
				Type:       "clip.insert",
				TrackID:    tv.Sequence.Tracks[0].ID,
				ResourceID: videoRes.ID,
				At:         0,
			}},
		},
	})
	run, _, err = svc.ExecuteSkillTool(ctx, "agent:phase1", run.ID, skill.ToolRequest{
		Name:            "timeline.edit",
		Arguments:       editArgs,
		ExpectedVersion: run.Version,
		IdempotencyKey:  "p1-edit-1",
	})
	if err != nil {
		t.Fatalf("timeline.edit failed: %v", err)
	}

	tv, err = svc.Timeline(ctx, projectID, seqID)
	if err != nil {
		t.Fatal(err)
	}

	// Extract 2 frames (frame 5 and frame 75) via sequence.frames.
	frameArgs, _ := json.Marshal(map[string]any{
		"sequence_id":       seqID,
		"sequence_revision": tv.Sequence.Revision,
		"content_version":   tv.ContentVersion,
		"frames":            []int64{5, 75},
	})
	run, frameRaw, err := svc.ExecuteSkillTool(ctx, "agent:phase1", run.ID, skill.ToolRequest{
		Name:            "sequence.frames",
		Arguments:       frameArgs,
		ExpectedVersion: run.Version,
		IdempotencyKey:  "p1-frames-1",
	})
	if err != nil {
		t.Fatalf("sequence.frames failed: %v", err)
	}
	var frameResp struct {
		Frames []skill.Frame `json:"frames"`
	}
	if err := json.Unmarshal(frameRaw, &frameResp); err != nil || len(frameResp.Frames) != 2 {
		t.Fatalf("expected 2 frames, got %s (%v)", string(frameRaw), err)
	}

	finishArgs, _ := json.Marshal(map[string]any{
		"sequence_revision": tv.Sequence.Revision,
		"content_version":   tv.ContentVersion,
		"review":            true,
	})

	// Check 1: review:true MUST FAIL before artifacts.get reads any frame.
	run, _, err = svc.ExecuteSkillTool(ctx, "agent:phase1", run.ID, skill.ToolRequest{
		Name:            "run.finish",
		Arguments:       finishArgs,
		ExpectedVersion: run.Version,
		IdempotencyKey:  "p1-finish-unread",
	})
	if !errors.Is(err, model.ErrArgument) || run.State != "queued" || run.Reason != "invalid_tool_arguments" || run.RecoveryHint == "" {
		t.Fatalf("expected ErrArgument + queued + recovery_hint before artifacts.get, got err=%v state=%s reason=%s hint=%q", err, run.State, run.Reason, run.RecoveryHint)
	}

	// Read only the first frame (frame 5) via artifacts.get.
	get1Args, _ := json.Marshal(map[string]any{"id": frameResp.Frames[0].ID})
	run, _, err = svc.ExecuteSkillTool(ctx, "agent:phase1", run.ID, skill.ToolRequest{
		Name:            "artifacts.get",
		Arguments:       get1Args,
		ExpectedVersion: run.Version,
		IdempotencyKey:  "p1-get-frame-0",
	})
	if err != nil {
		t.Fatalf("artifacts.get frame 0 failed: %v", err)
	}
	if run.RecoveryHint != "" {
		t.Fatalf("expected recovery_hint cleared after successful tool call, got %q", run.RecoveryHint)
	}

	// Check 2: Extracting and reading frame 5 a SECOND time (duplicate timestamp) must NOT satisfy >2s multi-timestamp coverage.
	dupFrameArgs, _ := json.Marshal(map[string]any{
		"sequence_id":       seqID,
		"sequence_revision": tv.Sequence.Revision,
		"content_version":   tv.ContentVersion,
		"frames":            []int64{5},
	})
	run, dupRaw, err := svc.ExecuteSkillTool(ctx, "agent:phase1", run.ID, skill.ToolRequest{
		Name:            "sequence.frames",
		Arguments:       dupFrameArgs,
		ExpectedVersion: run.Version,
		IdempotencyKey:  "p1-frames-dup5",
	})
	if err != nil {
		t.Fatalf("duplicate sequence.frames failed: %v", err)
	}
	var dupResp struct {
		Frames []skill.Frame `json:"frames"`
	}
	if err := json.Unmarshal(dupRaw, &dupResp); err != nil || len(dupResp.Frames) != 1 {
		t.Fatalf("expected 1 dup frame, got %s", dupRaw)
	}
	getDupArgs, _ := json.Marshal(map[string]any{"id": dupResp.Frames[0].ID})
	run, _, err = svc.ExecuteSkillTool(ctx, "agent:phase1", run.ID, skill.ToolRequest{
		Name:            "artifacts.get",
		Arguments:       getDupArgs,
		ExpectedVersion: run.Version,
		IdempotencyKey:  "p1-get-frame-dup5",
	})
	if err != nil {
		t.Fatalf("artifacts.get dup frame 5 failed: %v", err)
	}
	run, _, err = svc.ExecuteSkillTool(ctx, "agent:phase1", run.ID, skill.ToolRequest{
		Name:            "run.finish",
		Arguments:       finishArgs,
		ExpectedVersion: run.Version,
		IdempotencyKey:  "p1-finish-one-ts",
	})
	if !errors.Is(err, model.ErrArgument) || run.State != "queued" {
		t.Fatalf("expected ErrArgument for >2s sequence with duplicate single timestamp, got err=%v state=%s", err, run.State)
	}

	// Read the second distinct frame (frame 75) via artifacts.get.
	get2Args, _ := json.Marshal(map[string]any{"id": frameResp.Frames[1].ID})
	run, _, err = svc.ExecuteSkillTool(ctx, "agent:phase1", run.ID, skill.ToolRequest{
		Name:            "artifacts.get",
		Arguments:       get2Args,
		ExpectedVersion: run.Version,
		IdempotencyKey:  "p1-get-frame-1",
	})
	if err != nil {
		t.Fatalf("artifacts.get frame 1 failed: %v", err)
	}

	// Check 3: Editing the sequence to a new content_version invalidates V1's review frames.
	trimEnd := int64(75)
	trimArgs, _ := json.Marshal(map[string]any{
		"sequence_id": seqID,
		"command": project.Command{
			Session:          tv.Session,
			ExpectedRevision: tv.Sequence.Revision,
			IdempotencyKey:   "p1-trim-v2",
			Label:            "trim to 2.5s",
			Operations: []project.Operation{{
				Type:    "clip.trim",
				ClipIDs: []string{tv.Sequence.Tracks[0].Clips[0].ID},
				At:      0,
				End:     &trimEnd,
			}},
		},
	})
	run, _, err = svc.ExecuteSkillTool(ctx, "agent:phase1", run.ID, skill.ToolRequest{
		Name:            "timeline.edit",
		Arguments:       trimArgs,
		ExpectedVersion: run.Version,
		IdempotencyKey:  "p1-edit-v2",
	})
	if err != nil {
		t.Fatalf("timeline.edit v2 failed: %v", err)
	}
	tv2, err := svc.Timeline(ctx, projectID, seqID)
	if err != nil {
		t.Fatal(err)
	}
	if tv2.ContentVersion == tv.ContentVersion {
		t.Fatalf("expected trim to advance content_version, stayed %q", tv2.ContentVersion)
	}
	finishV2Args, _ := json.Marshal(map[string]any{
		"sequence_revision": tv2.Sequence.Revision,
		"content_version":   tv2.ContentVersion,
		"review":            true,
	})
	run, _, err = svc.ExecuteSkillTool(ctx, "agent:phase1", run.ID, skill.ToolRequest{
		Name:            "run.finish",
		Arguments:       finishV2Args,
		ExpectedVersion: run.Version,
		IdempotencyKey:  "p1-finish-v2-stale-review",
	})
	if !errors.Is(err, model.ErrArgument) || run.State != "queued" {
		t.Fatalf("expected ErrArgument when reusing V1 frames for V2 review finish, got err=%v state=%s", err, run.State)
	}

	// Now extract and read 2 distinct frames for V2 (frame 5 and frame 65).
	frameV2Args, _ := json.Marshal(map[string]any{
		"sequence_id":       seqID,
		"sequence_revision": tv2.Sequence.Revision,
		"content_version":   tv2.ContentVersion,
		"frames":            []int64{5, 65},
	})
	run, frameV2Raw, err := svc.ExecuteSkillTool(ctx, "agent:phase1", run.ID, skill.ToolRequest{
		Name:            "sequence.frames",
		Arguments:       frameV2Args,
		ExpectedVersion: run.Version,
		IdempotencyKey:  "p1-frames-v2",
	})
	if err != nil {
		t.Fatalf("sequence.frames v2 failed: %v", err)
	}
	var frameV2Resp struct {
		Frames []skill.Frame `json:"frames"`
	}
	if err := json.Unmarshal(frameV2Raw, &frameV2Resp); err != nil || len(frameV2Resp.Frames) != 2 {
		t.Fatalf("expected 2 v2 frames, got %s", frameV2Raw)
	}
	// Read both timestamps in a single zero-step call, in reverse extraction order.
	ids := []string{frameV2Resp.Frames[1].ID, frameV2Resp.Frames[0].ID}
	getArgs, _ := json.Marshal(map[string]any{"ids": ids})
	beforeSteps := run.Steps
	run, batchRaw, err := svc.ExecuteSkillTool(ctx, "agent:phase1", run.ID, skill.ToolRequest{
		Name: "artifacts.get", Arguments: getArgs, ExpectedVersion: run.Version, IdempotencyKey: "p1-get-v2",
	})
	var batch struct {
		Items []struct {
			Artifact skill.Artifact `json:"artifact"`
			Data     []byte         `json:"base64"`
		} `json:"items"`
	}
	if err != nil || run.Steps != beforeSteps || json.Unmarshal(batchRaw, &batch) != nil || len(batch.Items) != len(ids) {
		t.Fatalf("batch read: steps=%d items=%d err=%v", run.Steps, len(batch.Items), err)
	}
	for i, item := range batch.Items {
		if item.Artifact.ID != ids[i] || item.Artifact.Kind != "frame" || len(item.Data) == 0 || int64(len(item.Data)) != item.Artifact.Size {
			t.Fatalf("unexpected frame %d: %+v", i, item.Artifact)
		}
	}

	// Check 4: review:true now SUCCEEDS, writes editable delivery-project.avp copy, leaves original AVP & dirty untouched, and leaks no host paths.
	run, finishRaw, err := svc.ExecuteSkillTool(ctx, "agent:phase1", run.ID, skill.ToolRequest{
		Name:            "run.finish",
		Arguments:       finishV2Args,
		ExpectedVersion: run.Version,
		IdempotencyKey:  "p1-finish-ok",
	})
	if err != nil || run.State != "succeeded" || run.RecoveryHint != "" {
		t.Fatalf("expected reviewed finish to succeed, got state=%s reason=%s hint=%q err=%v", run.State, run.Reason, run.RecoveryHint, err)
	}
	if strings.Contains(strings.ReplaceAll(string(finishRaw), `\\`, "/"), filepath.ToSlash(root)) {
		t.Fatalf("finish response leaked host path %q: %s", root, string(finishRaw))
	}

	var finishBody map[string]any
	if err := json.Unmarshal(finishRaw, &finishBody); err != nil {
		t.Fatal(err)
	}
	if finishBody["reviewed"] != true || finishBody["human_acceptance"] != "not_checked" {
		t.Fatalf("unexpected finish body: %+v", finishBody)
	}
	summary, ok := finishBody["delivery_summary"].(map[string]any)
	if !ok {
		t.Fatalf("missing delivery_summary in finish response: %+v", finishBody)
	}
	structure, ok := summary["structure"].(map[string]any)
	if !ok || structure["video_clips"] != float64(1) {
		t.Fatalf("expected video_clips=1 in structure summary, got %+v", summary["structure"])
	}
	reviewEv, ok := summary["review_evidence"].(map[string]any)
	if !ok {
		t.Fatalf("missing review_evidence: %+v", summary)
	}
	inspectedIDs, ok := reviewEv["inspected_frame_ids"].([]any)
	if !ok || reviewEv["reviewed"] != true || len(inspectedIDs) != 2 {
		t.Fatalf("unexpected review_evidence: %+v", reviewEv)
	}
	projState, ok := summary["project_state"].(map[string]any)
	if !ok || projState["dirty"] != true || projState["has_path"] != true || projState["delivery_copy_saved"] != true {
		t.Fatalf("unexpected project_state: %+v", summary["project_state"])
	}

	// Verify original user .avp on disk was NOT modified and workspace remains dirty.
	afterAVPBytes, err := os.ReadFile(avpPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(origAVPBytes, afterAVPBytes) {
		t.Fatalf("run.finish overwrote the user's original AVP file on disk!")
	}
	svc.workspace.mu.Lock()
	stillDirty := svc.workspace.dirty
	svc.workspace.mu.Unlock()
	if !stillDirty {
		t.Fatalf("run.finish cleared workspace dirty state; expected user dirty state preserved")
	}

	// Verify delivery_project_artifact is a real, valid, re-openable AVP with the edited clip.
	projArtMap, ok := finishBody["delivery_project_artifact"].(map[string]any)
	if !ok || projArtMap["kind"] != "project" || projArtMap["name"] != "delivery-project.avp" {
		t.Fatalf("unexpected delivery_project_artifact: %+v", finishBody["delivery_project_artifact"])
	}
	projArtID, _ := projArtMap["id"].(string)
	artPath, _, err := svc.SkillArtifactPath(ctx, "agent:phase1", run.ID, projArtID)
	if err != nil {
		t.Fatalf("SkillArtifactPath for delivery project failed: %v", err)
	}
	var reopenedDoc project.AvpDocument
	if err := project.Read(artPath, "avp", &reopenedDoc); err != nil {
		t.Fatalf("delivery-project.avp failed project.Read: %v", err)
	}
	if err := reopenedDoc.Validate(); err != nil {
		t.Fatalf("reopened delivery-project.avp failed Validate: %v", err)
	}
	if reopenedDoc.Project.ID != projectID || len(reopenedDoc.Sequences) == 0 || len(reopenedDoc.Sequences[0].Tracks[0].Clips) != 1 || reopenedDoc.Sequences[0].Tracks[0].Clips[0].Duration != 75 {
		t.Fatalf("reopened delivery-project.avp missing trimmed clip structure: %+v", reopenedDoc.Sequences)
	}
}

func TestPhase1RollbackDoesNotPoisonInspectedFlagAndGuardsDeliveryCopy(t *testing.T) {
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

	sess, err := svc.ProjectFileCommand(ctx, "new", ProjectCommand{Name: "Rollback Guard", Path: filepath.Join(root, "rb.avp")})
	if err != nil {
		t.Fatal(err)
	}
	projectID := sess.Document.Project.ID
	seqID := sess.Document.Sequences[0].ID

	wavPath := filepath.Join(root, "audio.wav")
	writeMinimalWAV(t, wavPath)
	if _, err := svc.ImportProjectResource(ctx, projectID, wavPath); err != nil {
		t.Fatal(err)
	}
	visible, err := svc.ProjectVisibleSet(ctx, projectID)
	if err != nil {
		t.Fatal(err)
	}
	run, err := svc.CreateSkillRun(ctx, "agent:rb", skill.RunRequest{
		ProjectID:      projectID,
		SequenceID:     seqID,
		SkillID:        "video-use",
		Mode:           "external_mcp",
		Flow:           "lightweight",
		Strategy:       "edit",
		VisibleSHA:     visible.SHA,
		Goal:           "Verify rollback isolation and delivery copy conflict guard",
		IdempotencyKey: "rb-run-1",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Register a fake PNG frame artifact on the run, then verify:
	// 1) saveDeliveryProjectCopy rejects mismatched expectedRevision / contentVersion with ErrConflict;
	// 2) artifacts.get rejects kind:"project" artifacts with ErrArgument;
	// 3) the pre-dispatch frame slice stays unchanged for rollback.
	pngPath := filepath.Join(root, "tiny.png")
	if err := os.WriteFile(pngPath, []byte("\x89PNG\r\n\x1a\n12345678"), 0o600); err != nil {
		t.Fatal(err)
	}
	frameArt, err := svc.registerSkillArtifact(&run, pngPath, "frame.png", "frame", 0)
	if err != nil {
		t.Fatal(err)
	}
	run.Frames = append(run.Frames, skill.Frame{ID: frameArt.ID, MediaID: seqID, PTS: 0.1, Strategy: "sequence:v1", SHA: frameArt.SHA})
	tv, err := svc.Timeline(ctx, projectID, seqID)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := svc.saveDeliveryProjectCopy(ctx, &run, tv.Sequence.Revision+99, tv.ContentVersion); !errors.Is(err, model.ErrConflict) {
		t.Fatalf("expected ErrConflict on stale revision in saveDeliveryProjectCopy, got %v", err)
	}
	projArt, _, err := svc.saveDeliveryProjectCopy(ctx, &run, tv.Sequence.Revision, tv.ContentVersion)
	if err != nil || projArt == nil {
		t.Fatalf("expected saveDeliveryProjectCopy to succeed on matching revision, got %v", err)
	}
	prior := run.Version
	run.Version++
	if err := st.SkillPut(ctx, "run", run.ID, prior, run); err != nil {
		t.Fatal(err)
	}

	// Calling artifacts.get on kind:"project" must be rejected with ErrArgument.
	getProjArgs, _ := json.Marshal(map[string]any{"id": projArt.ID})
	run, _, err = svc.ExecuteSkillTool(ctx, "agent:rb", run.ID, skill.ToolRequest{
		Name: "artifacts.get", Arguments: getProjArgs, ExpectedVersion: run.Version, IdempotencyKey: "rb-get-proj",
	})
	if !errors.Is(err, model.ErrArgument) {
		t.Fatalf("expected ErrArgument when calling artifacts.get on project artifact, got %v", err)
	}

	// Keep a shallow copy to detect writes through the original frame slice.
	before := run
	getFrameArgs, _ := json.Marshal(map[string]any{"id": frameArt.ID})
	snap := harnessSnapshot{}
	if _, err := svc.dispatchSkillTool(ctx, &run, snap, "artifacts.get", getFrameArgs); err != nil {
		t.Fatalf("dispatchSkillTool artifacts.get failed: %v", err)
	}
	if !run.Frames[0].Inspected {
		t.Fatalf("expected run.Frames[0].Inspected=true after dispatchSkillTool")
	}
	if before.Frames[0].Inspected {
		t.Fatalf("shallow-copy regression: dispatchSkillTool mutated before.Frames backing array!")
	}
}

func TestArtifactsGetBatchValidationAndAtomicity(t *testing.T) {
	svc := &Service{}
	if err := svc.ConfigureDeliveryRoot(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	run := skill.Run{ID: "run-test", ProjectID: "project-test"}
	source := filepath.Join(t.TempDir(), "source")
	register := func(kind string, data []byte) string {
		t.Helper()
		if err := os.WriteFile(source, data, 0600); err != nil {
			t.Fatal(err)
		}
		art, err := svc.registerSkillArtifact(&run, source, "test.bin", kind, 0)
		if err != nil {
			t.Fatal(err)
		}
		if kind == "frame" {
			run.Frames = append(run.Frames, skill.Frame{ID: art.ID})
		}
		return art.ID
	}
	first := register("frame", []byte{1})
	large := register("frame", make([]byte, 16<<20))
	halfA := register("frame", make([]byte, 8<<20))
	halfB := register("frame", make([]byte, 8<<20))
	eightFrames := []string{first}
	for i := 1; i < 8; i++ {
		eightFrames = append(eightFrames, register("frame", []byte{byte(i + 10)}))
	}
	transcript := register("transcript", []byte("{}"))
	projectArt := register("project", []byte("avp"))
	tampered := register("frame", []byte{2})
	path, _, err := svc.skillArtifactPath(t.Context(), run, tampered)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte{3}, 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		raw  string
		want error
	}{
		{"neither", `{}`, model.ErrArgument},
		{"both", fmt.Sprintf(`{"id":%q,"ids":[%q]}`, first, first), model.ErrArgument},
		{"both-empty-ids", fmt.Sprintf(`{"id":%q,"ids":[]}`, first), model.ErrArgument},
		{"both-null-ids", fmt.Sprintf(`{"id":%q,"ids":null}`, first), model.ErrArgument},
		{"both-empty-id", fmt.Sprintf(`{"id":"","ids":[%q]}`, first), model.ErrArgument},
		{"null-id", `{"id":null}`, model.ErrArgument},
		{"null-ids", `{"ids":null}`, model.ErrArgument},
		{"whitespace-single-id", `{"id":"   "}`, model.ErrArgument},
		{"whitespace-batch-id", fmt.Sprintf(`{"ids":[%q,"   "]}`, first), model.ErrArgument},
		{"empty-list", `{"ids":[]}`, model.ErrArgument},
		{"empty-id", fmt.Sprintf(`{"ids":[%q,""]}`, first), model.ErrArgument},
		{"nine", fmt.Sprintf(`{"ids":[%q,"2","3","4","5","6","7","8","9"]}`, first), model.ErrArgument},
		{"duplicate", fmt.Sprintf(`{"ids":[%q,%q]}`, first, first), model.ErrArgument},
		{"transcript", fmt.Sprintf(`{"ids":[%q,%q]}`, first, transcript), model.ErrArgument},
		{"project", fmt.Sprintf(`{"ids":[%q,%q]}`, first, projectArt), model.ErrArgument},
		{"total-over-limit", fmt.Sprintf(`{"ids":[%q,%q]}`, first, large), model.ErrArgument},
		{"missing", fmt.Sprintf(`{"ids":[%q,"missing"]}`, first), model.ErrNotFound},
		{"bad-sha", fmt.Sprintf(`{"ids":[%q,%q]}`, first, tampered), model.ErrConflict},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Check dispatch directly so the outer transaction cannot mask partial writes.
			candidate := run
			result, err := svc.dispatchSkillTool(t.Context(), &candidate, harnessSnapshot{}, "artifacts.get", []byte(tc.raw))
			if !errors.Is(err, tc.want) || len(result) != 0 {
				t.Fatalf("got %v and %d bytes, want %v with no payload", err, len(result), tc.want)
			}
			for i, frame := range candidate.Frames {
				if frame.Inspected || run.Frames[i].Inspected {
					t.Fatalf("failed batch marked frame %d inspected", i)
				}
			}
		})
	}
	t.Run("max-eight-frames-ok", func(t *testing.T) {
		candidate := run
		raw, _ := json.Marshal(map[string]any{"ids": eightFrames})
		result, err := svc.dispatchSkillTool(t.Context(), &candidate, harnessSnapshot{}, "artifacts.get", raw)
		if err != nil {
			t.Fatalf("8-frame batch failed: %v", err)
		}
		var out struct {
			Items []struct {
				Artifact skill.Artifact `json:"artifact"`
			} `json:"items"`
		}
		if err := json.Unmarshal(result, &out); err != nil || len(out.Items) != 8 {
			t.Fatalf("unexpected 8-frame payload: %v count=%d", err, len(out.Items))
		}
		inspected := 0
		for i, frame := range candidate.Frames {
			if frame.Inspected {
				inspected++
			}
			if run.Frames[i].Inspected {
				t.Fatalf("shallow copy mutated original run.Frames[%d]", i)
			}
		}
		if inspected != 8 {
			t.Fatalf("expected 8 inspected frames, got %d", inspected)
		}
	})
	t.Run("exact-16mib-limit-ok", func(t *testing.T) {
		candidate := run
		raw, _ := json.Marshal(map[string]any{"ids": []string{halfA, halfB}})
		result, err := svc.dispatchSkillTool(t.Context(), &candidate, harnessSnapshot{}, "artifacts.get", raw)
		if err != nil || !bytes.Contains(result, []byte(halfA)) || !bytes.Contains(result, []byte(halfB)) {
			t.Fatalf("exact 16 MiB batch failed: %v", err)
		}
	})
	raw, _ := json.Marshal(map[string]string{"id": transcript})
	result, err := svc.dispatchSkillTool(t.Context(), &run, harnessSnapshot{}, "artifacts.get", raw)
	if err != nil || !bytes.Contains(result, []byte(`"base64":"e30="`)) || bytes.Contains(result, []byte(`"items"`)) {
		t.Fatalf("single transcript: %s %v", result, err)
	}
}
