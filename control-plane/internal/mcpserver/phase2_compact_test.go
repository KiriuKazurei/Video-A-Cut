package mcpserver

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/model"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/service"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/skill"
)

func TestCompactRunForToolResponseReducesPayloadAndPreservesDeliveryState(t *testing.T) {
	frames := make([]skill.Frame, 0, 64)
	artifacts := make([]skill.Artifact, 0, 68)
	for i := 0; i < 64; i++ {
		id := fmt.Sprintf("art_frame_%03d.png", i)
		sha := strings.Repeat("a", 64)
		frames = append(frames, skill.Frame{
			ID: id, MediaID: "seq_1", PTS: float64(i) * 0.5, Score: 1, Strategy: "sequence:v1", SHA: sha, Inspected: i%2 == 0,
		})
		artifacts = append(artifacts, skill.Artifact{
			ID: id, Name: fmt.Sprintf("sequence-%d.png", i), Kind: "frame", Size: 20480, SHA: sha,
		})
	}
	artifacts = append(artifacts,
		skill.Artifact{ID: "art_mp4.mp4", Name: "sequence-program.mp4", Kind: "mp4", Size: 500000, SHA: strings.Repeat("b", 64)},
		skill.Artifact{ID: "art_proj.avp", Name: "delivery-project.avp", Kind: "project", Size: 12000, SHA: strings.Repeat("c", 64)},
	)

	fullRun := skill.Run{
		ID:                     "skr_compact_test",
		ProjectID:              "prj_1",
		Version:                42,
		State:                  "queued",
		Steps:                  25,
		FramesSpent:            64,
		Budget:                 skill.Budget{MaxSteps: 96, MaxSeconds: 2400, MaxFrames: 64},
		Remaining:              skill.BudgetRemaining{Steps: 71, Seconds: 2300, Frames: 0},
		SequenceID:             "seq_1",
		SequenceContentVersion: "cv_123",
		Plan:                   &skill.Plan{Version: 1, Body: "keep plan", FinalizedBy: "agent:test"},
		Inspection:             &skill.Inspection{PlanVersion: 1, FrameIDs: []string{"art_frame_000.png"}, Verdict: "passed"},
		Summary:                json.RawMessage(`{"narrative":"` + strings.Repeat("summary-text-", 600) + `"}`),
		CodeCandidates:         map[string]json.RawMessage{"clip_1": json.RawMessage(`{"source":"` + strings.Repeat("x", 4000) + `"}`)},
		Frames:                 frames,
		Artifacts:              artifacts,
	}

	fullBytes, err := json.Marshal(fullRun)
	if err != nil {
		t.Fatal(err)
	}
	compact, counts := compactRunForToolResponse(fullRun)
	compactBytes, err := json.Marshal(compact)
	if err != nil {
		t.Fatal(err)
	}

	// Compact run must drop >85% of bytes for a 64-frame + summary run.
	if len(compactBytes)*7 > len(fullBytes) {
		t.Fatalf("expected >85%% payload reduction: full=%d bytes, compact=%d bytes", len(fullBytes), len(compactBytes))
	}
	if len(compact.Frames) != 0 || compact.Frames == nil {
		t.Fatalf("expected non-nil empty Frames slice, got %#v", compact.Frames)
	}
	if len(compact.Artifacts) != 2 || compact.Artifacts[0].Kind != "mp4" || compact.Artifacts[1].Kind != "project" {
		t.Fatalf("expected non-frame artifacts preserved, got %+v", compact.Artifacts)
	}
	if compact.Summary != nil || compact.CodeCandidates != nil {
		t.Fatalf("expected Summary and CodeCandidates omitted")
	}
	if compact.Plan == nil || compact.Plan.FinalizedBy != "agent:test" || compact.Inspection == nil || compact.Inspection.Verdict != "passed" {
		t.Fatalf("expected Plan and Inspection preserved, got plan=%+v inspection=%+v", compact.Plan, compact.Inspection)
	}
	if counts["frames"] != 64 || counts["artifacts"] != 66 || counts["frame_artifacts_omitted"] != 64 {
		t.Fatalf("unexpected run_counts: %+v", counts)
	}
	// Original fullRun must not be mutated.
	if len(fullRun.Frames) != 64 || len(fullRun.Artifacts) != 66 || fullRun.Summary == nil {
		t.Fatalf("compactRunForToolResponse mutated caller's Run!")
	}
}

func TestPhase2MCPSkillToolReturnsRunCountsAndScopedRecoveryHint(t *testing.T) {
	f := newLoopFixture(t, time.Minute, Agent{ID: "editor", Role: "narrator"}, Agent{ID: "other", Role: "narrator"})
	ctx := t.Context()
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "a.mp4"), []byte("media metadata fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "edl.json"), []byte(`{"video":[{"src":"a.mp4","in":0,"out":1}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.ConfigureDeliveryRoot(root); err != nil {
		t.Fatal(err)
	}
	f.seed([]model.Asset{{AssetID: "clip", Status: model.AssetStatusIngested, AgentVisible: true, AllowedAgents: []string{"narrator"}, Artifacts: map[string]string{"edl": "edl.json"}}}, nil)
	if err := f.svc.ConfigureSkillHarness(ctx); err != nil {
		t.Fatal(err)
	}
	p, err := f.svc.SaveProject(ctx, "human:test", "", service.ProjectRequest{Name: "MCP Phase2", Flow: "lightweight", Assets: []string{"clip"}, Visible: []string{"clip"}, AcceptExternal: true})
	if err != nil {
		t.Fatal(err)
	}
	view, err := f.svc.ProjectVisibleSet(ctx, p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.svc.ConfirmProjectVisible(ctx, "human:test", p.ID, view.SHA, p.Version); err != nil {
		t.Fatal(err)
	}
	created, bad, raw := f.call("editor", "skill_runs.create", map[string]any{
		"project_id": p.ID, "skill_id": "video-use", "execution_mode": "external_mcp",
		"visible_set_sha": view.SHA, "goal": "Verify run_counts and recovery_hint scoping", "idempotency_key": "p2-mcp-create",
	})
	if bad {
		t.Fatalf("skill_runs.create failed: %s", raw)
	}
	runID := created["id"].(string)
	ver := created["version"]

	// 1. Successful tool call returns run_counts.
	out, bad, raw := f.call("editor", "skill_runs.tool", map[string]any{
		"run_id": runID,
		"request": map[string]any{
			"name": "media.list", "arguments": map[string]any{}, "expected_version": ver, "idempotency_key": "p2-list",
		},
	})
	if bad {
		t.Fatalf("media.list failed: %s", raw)
	}
	if _, ok := out["run_counts"].(map[string]any); !ok {
		t.Fatalf("missing run_counts in skill_runs.tool response: %+v", out)
	}
	nextVer := out["run"].(map[string]any)["version"]

	// 2. Dispatched invalid_tool_arguments failure includes fresh recovery_hint in MCP error text.
	_, bad, errRaw := f.call("editor", "skill_runs.tool", map[string]any{
		"run_id": runID,
		"request": map[string]any{
			"name": "scripts.propose", "arguments": map[string]any{"body": "", "segments": []any{}}, "expected_version": nextVer, "idempotency_key": "p2-bad-args",
		},
	})
	if !bad || !strings.Contains(errRaw, "recovery_hint:") || !strings.Contains(errRaw, "scripts.propose") {
		t.Fatalf("expected recovery_hint for dispatched scripts.propose error, got bad=%v raw=%s", bad, errRaw)
	}

	// 3. Subsequent pre-dispatch version conflict must NOT leak the previous scripts.propose recovery_hint!
	_, bad, staleRaw := f.call("editor", "skill_runs.tool", map[string]any{
		"run_id": runID,
		"request": map[string]any{
			"name": "media.list", "arguments": map[string]any{}, "expected_version": nextVer, "idempotency_key": "p2-stale-ver",
		},
	})
	if !bad || strings.Contains(staleRaw, "recovery_hint:") || strings.Contains(staleRaw, "scripts.propose") {
		t.Fatalf("pre-dispatch conflict leaked stale recovery_hint: bad=%v raw=%s", bad, staleRaw)
	}
}
