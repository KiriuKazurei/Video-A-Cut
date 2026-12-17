package service

import (
	"encoding/json"
	"errors"
	"math"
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

func TestEstimateExportMinimumSecondsScalesWithResolutionAndCodec(t *testing.T) {
	seq720 := project.Sequence{SequenceState: project.SequenceState{Width: 1280, Height: 720}}
	nativeSpec, _ := presetEncode("program-native")
	if got := estimateExportMinimumSeconds(600, nativeSpec, seq720); got != 0 {
		t.Fatalf("native preset must have 0 min seconds, got %d", got)
	}
	spec720, _ := presetEncode("mp4-720p-v1")
	if got := estimateExportMinimumSeconds(0, spec720, seq720); got != 0 {
		t.Fatalf("zero duration must return 0, got %d", got)
	}
	if got := estimateExportMinimumSeconds(math.NaN(), spec720, seq720); got != 0 {
		t.Fatalf("NaN duration must return 0, got %d", got)
	}
	if got := estimateExportMinimumSeconds(math.Inf(1), spec720, seq720); got != 0 {
		t.Fatalf("+Inf duration must return 0, got %d", got)
	}
	est720 := estimateExportMinimumSeconds(60, spec720, seq720)
	if est720 < 5 || est720 > 20 {
		t.Fatalf("unexpected 60s 720p H.264 conservative estimate: %d", est720)
	}
	// Small custom resolution scales below 720p (clamped at 0.25 floor) instead of charging full 720p.
	smallSpec := sequenceEncodeSpec{ID: "custom", Width: 320, Height: 180, Codec: "h264"}
	estSmall := estimateExportMinimumSeconds(60, smallSpec, seq720)
	if estSmall >= est720 {
		t.Fatalf("expected 320x180 estimate (%d) < 720p (%d)", estSmall, est720)
	}
	// Zero-dimension sequence falls back to 1280x720 cleanly.
	seqZero := project.Sequence{}
	if got := estimateExportMinimumSeconds(60, spec720, seqZero); got != est720 {
		t.Fatalf("expected zero-dim fallback to equal 720p (%d), got %d", est720, got)
	}
	spec4k, _ := presetEncode("2160p-4k")
	est4kH264 := estimateExportMinimumSeconds(60, spec4k, seq720)
	if est4kH264 <= est720*4 {
		t.Fatalf("expected 4K estimate (%d) to scale well above 720p (%d)", est4kH264, est720)
	}
	spec4kHEVC := spec4k
	spec4kHEVC.Codec = "hevc"
	est4kHEVC := estimateExportMinimumSeconds(60, spec4kHEVC, seq720)
	if est4kHEVC != est4kH264*2 {
		t.Fatalf("expected HEVC estimate (%d) = 2x H.264 (%d)", est4kHEVC, est4kH264)
	}
}

func TestPhase2FinishSequenceEditFailsFastWhenExplicitExportExceedsRemainingBudget(t *testing.T) {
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

	sess, err := svc.ProjectFileCommand(ctx, "new", ProjectCommand{Name: "Budget Preflight", Path: filepath.Join(root, "budget.avp")})
	if err != nil {
		t.Fatal(err)
	}
	projectID := sess.Document.Project.ID
	seqID := sess.Document.Sequences[0].ID

	wavPath := filepath.Join(root, "voice.wav")
	writeMinimalWAV(t, wavPath)
	imported, err := svc.ImportProjectResource(ctx, projectID, wavPath)
	if err != nil {
		t.Fatal(err)
	}
	res := imported.Document.Resources[0]
	visible, err := svc.ProjectVisibleSet(ctx, projectID)
	if err != nil {
		t.Fatal(err)
	}

	// Create a run with only 2 seconds of time budget, insert a 10s-like clip (or 300-frame clip at 30fps = 10s)
	// and request a 4K HEVC explicit export (conservative min ~ 45s >> 2s remaining).
	run, err := svc.CreateSkillRun(ctx, "agent:budget", skill.RunRequest{
		ProjectID:      projectID,
		SequenceID:     seqID,
		SkillID:        "video-use",
		Mode:           "external_mcp",
		Flow:           "lightweight",
		Strategy:       "edit",
		VisibleSHA:     visible.SHA,
		Budget:         skill.Budget{MaxSteps: 20, MaxSeconds: 2, MaxFrames: 10},
		Goal:           "Test explicit export budget pre-flight",
		IdempotencyKey: "budget-preflight-run",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Insert the imported audio clip at frame 300 (10s at 30fps) on A1 so sequence duration >= 10s
	// without generating a large video file, then request an uncached 4K HEVC explicit export
	// whose conservative minimum (~46s) clearly exceeds the 2s remaining run budget.
	tv, err := svc.Timeline(ctx, projectID, seqID)
	if err != nil {
		t.Fatal(err)
	}
	audioTrackID := ""
	for _, tr := range tv.Sequence.Tracks {
		if tr.Kind == "audio" {
			audioTrackID = tr.ID
			break
		}
	}
	if audioTrackID == "" {
		t.Fatal("missing default audio track")
	}
	insertArgs, _ := json.Marshal(map[string]any{
		"sequence_id": seqID,
		"command": project.Command{
			Session:          tv.Session,
			ExpectedRevision: tv.Sequence.Revision,
			IdempotencyKey:   "insert-10s-audio",
			Label:            "place audio at 10s",
			Operations: []project.Operation{{
				Type:       "clip.insert",
				TrackID:    audioTrackID,
				ResourceID: res.ID,
				At:         300,
			}},
		},
	})
	run, _, err = svc.ExecuteSkillTool(ctx, "agent:budget", run.ID, skill.ToolRequest{
		Name: "timeline.edit", Arguments: insertArgs, ExpectedVersion: run.Version, IdempotencyKey: "tool-insert-audio",
	})
	if err != nil {
		t.Fatalf("clip.insert audio failed: %v", err)
	}
	tv, err = svc.Timeline(ctx, projectID, seqID)
	if err != nil {
		t.Fatal(err)
	}

	finishArgs, _ := json.Marshal(map[string]any{
		"sequence_revision": tv.Sequence.Revision,
		"content_version":   tv.ContentVersion,
		"export": map[string]any{
			"preset_id": "2160p-4k",
			"codec":     "hevc",
		},
	})
	run, _, err = svc.ExecuteSkillTool(ctx, "agent:budget", run.ID, skill.ToolRequest{
		Name: "run.finish", Arguments: finishArgs, ExpectedVersion: run.Version, IdempotencyKey: "tool-finish-4k-hevc",
	})
	if !errors.Is(err, model.ErrArgument) || run.State != "queued" || run.Reason != "export_budget_tight" || !strings.Contains(run.RecoveryHint, "program-native") {
		t.Fatalf("expected queued export_budget_tight preflight failure with matching hint, got err=%v state=%s reason=%s hint=%q", err, run.State, run.Reason, run.RecoveryHint)
	}
}
