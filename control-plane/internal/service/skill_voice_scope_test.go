package service_test

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/model"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/project"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/service"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/skill"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/tts"
)

func TestGeneratedNarrationStaysOutsideConfirmedSetAndInsideTheRun(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg not installed")
	}
	py := ""
	for _, candidate := range []string{"python", "python3"} {
		if path, err := exec.LookPath(candidate); err == nil {
			if exec.Command(path, "--version").Run() == nil {
				py = path
				break
			}
		}
	}
	if py == "" {
		t.Skip("python not installed")
	}
	svc, root := avpWorkspaceFixture(t)
	ctx := t.Context()
	fake := writeFakeTTS(t, root, 0.4, 0.4)
	if err := svc.ConfigureTTS(py, fake); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.CloseTTS)
	if err := svc.ConfigureSkillHarness(ctx); err != nil {
		t.Fatal(err)
	}
	view, err := svc.ProjectFileCommand(ctx, "new", service.ProjectCommand{Name: "Narration scope", Path: filepath.Join(root, "voice-scope.avp")})
	if err != nil {
		t.Fatal(err)
	}
	projectID := view.Document.Project.ID
	before, err := svc.GetProject(ctx, projectID)
	if err != nil {
		t.Fatal(err)
	}
	visible, err := svc.ProjectVisibleSet(ctx, projectID)
	if err != nil {
		t.Fatal(err)
	}
	run, err := svc.CreateSkillRun(ctx, "agent:test", skill.RunRequest{ProjectID: projectID, SequenceID: view.Document.Sequences[0].ID, SkillID: "vac-draw-pipeline", Mode: "external_mcp", Strategy: "draw", VisibleSHA: visible.SHA, Goal: "narrate", IdempotencyKey: "scope-voice"})
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(map[string]any{"text": "这是旁白", "name": "旁白", "settings": sapiSettings()})
	run, raw, err := svc.ExecuteSkillTool(ctx, "agent:test", run.ID, skill.ToolRequest{Name: "voice.synthesize", Arguments: body, ExpectedVersion: run.Version, IdempotencyKey: "synth-ok"})
	if err != nil || run.State != "queued" {
		t.Fatalf("synthesize: %s %v %+v", raw, err, run)
	}
	var produced struct {
		AssetID    string  `json:"asset_id"`
		ResourceID string  `json:"resource_id"`
		Duration   float64 `json:"duration"`
	}
	if json.Unmarshal(raw, &produced) != nil || produced.AssetID == "" || produced.AssetID != produced.ResourceID || produced.Duration <= 0 {
		t.Fatalf("result: %s", raw)
	}
	asset, err := getTestStore(svc).GetAsset(ctx, produced.AssetID)
	if err != nil || asset.HumanApproved || !asset.AgentVisible {
		t.Fatalf("asset approval: %+v %v", asset, err)
	}
	after, err := svc.GetProject(ctx, projectID)
	if err != nil || after.ConfirmedSHA != before.ConfirmedSHA || containsID(after.Visible, produced.AssetID) || containsID(after.Assets, produced.AssetID) {
		t.Fatalf("confirmed set changed: before %s after %+v", before.ConfirmedSHA, after)
	}
	if run.VisibleSHA != before.ConfirmedSHA {
		t.Fatalf("run visible sha changed: %s", run.VisibleSHA)
	}
	var snap struct {
		Generated []skill.Media `json:"generated"`
	}
	if err = getTestStore(svc).SkillSnapshot(ctx, run.ID, &snap); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, item := range snap.Generated {
		if item.ID == produced.ResourceID && item.AssetID == produced.AssetID && item.Kind == "audio" && item.SHA != "" {
			found = true
		}
	}
	if !found {
		t.Fatalf("generated snapshot: %+v", snap.Generated)
	}
	timeline, err := svc.Timeline(ctx, projectID, run.SequenceID)
	if err != nil {
		t.Fatal(err)
	}
	audioTrack := ""
	for _, track := range timeline.Sequence.Tracks {
		if track.Kind == "audio" {
			audioTrack = track.ID
			break
		}
	}
	command := func(id, key, resourceID string) json.RawMessage {
		raw, _ := json.Marshal(map[string]any{"sequence_id": run.SequenceID, "command": project.Command{Session: timeline.Session, ExpectedRevision: timeline.Sequence.Revision, IdempotencyKey: key, Label: "place", Operations: []project.Operation{{Type: "clip.insert", TrackID: audioTrack, ResourceID: resourceID}}}})
		return raw
	}
	run, _, err = svc.ExecuteSkillTool(ctx, "agent:test", run.ID, skill.ToolRequest{Name: "timeline.edit", Arguments: command("place", "place-voice", produced.ResourceID), ExpectedVersion: run.Version, IdempotencyKey: "place-voice"})
	if err != nil || run.State != "queued" {
		t.Fatalf("frozen insert rejected: %+v %v", run, err)
	}
	timeline, err = svc.Timeline(ctx, projectID, run.SequenceID)
	if err != nil || len(timeline.Sequence.Tracks) == 0 {
		t.Fatal(err)
	}
	_, _, err = svc.ExecuteSkillTool(ctx, "agent:test", run.ID, skill.ToolRequest{Name: "timeline.edit", Arguments: command("reject", "place-foreign", "outside-resource"), ExpectedVersion: run.Version, IdempotencyKey: "place-foreign"})
	if !errors.Is(err, model.ErrForbidden) {
		t.Fatalf("outside snapshot: %v", err)
	}

	writeFakeMode(t, fake, 0.4, 10)
	visibleBad, err := svc.ProjectVisibleSet(ctx, projectID)
	if err != nil {
		t.Fatal(err)
	}
	badRun, err := svc.CreateSkillRun(ctx, "agent:test", skill.RunRequest{ProjectID: projectID, SequenceID: view.Document.Sequences[0].ID, SkillID: "vac-draw-pipeline", Mode: "external_mcp", Strategy: "draw", VisibleSHA: visibleBad.SHA, Goal: "bad narration", IdempotencyKey: "scope-bad"})
	if err != nil {
		t.Fatal(err)
	}
	resourcesBefore, _ := svc.ProjectResources(projectID)
	assetsBefore, err := getTestStore(svc).ListAssets(ctx)
	if err != nil {
		t.Fatal(err)
	}
	refsBefore := referenceDirs(t, root, projectID)
	failed, _, err := svc.ExecuteSkillTool(ctx, "agent:test", badRun.ID, skill.ToolRequest{Name: "voice.synthesize", Arguments: body, ExpectedVersion: badRun.Version, IdempotencyKey: "synth-bad-duration"})
	if err == nil {
		t.Fatal("mismatched duration was committed")
	}
	resourcesAfter, _ := svc.ProjectResources(projectID)
	assetsAfter, err := getTestStore(svc).ListAssets(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(resourcesAfter) != len(resourcesBefore) || len(assetsAfter) != len(assetsBefore) || len(referenceDirs(t, root, projectID)) != len(refsBefore) {
		t.Fatalf("rollback left project=%d/%d assets=%d/%d refs=%d/%d run=%+v", len(resourcesBefore), len(resourcesAfter), len(assetsBefore), len(assetsAfter), len(refsBefore), len(referenceDirs(t, root, projectID)), failed)
	}
	still, err := svc.GetProject(ctx, projectID)
	if err != nil || still.ConfirmedSHA != before.ConfirmedSHA {
		t.Fatalf("sha after rollback: %s %v", still.ConfirmedSHA, err)
	}
}

func sapiSettings() tts.Settings {
	return tts.Settings{Engine: "sapi", Voice: "fixture", Language: "zh", Speed: 1, Volume: 1}
}

func containsID(ids []string, id string) bool {
	for _, item := range ids {
		if item == id {
			return true
		}
	}
	return false
}

func writeFakeTTS(t *testing.T, root string, fileSeconds, reported float64) string {
	t.Helper()
	dir := filepath.Join(root, "fake-tts")
	if err := os.MkdirAll(filepath.Join(dir, "vac_worker"), 0o700); err != nil {
		t.Fatal(err)
	}
	script := `import json, sys
from pathlib import Path
import wave
req = json.loads(sys.stdin.read())
mode = json.loads(Path(__file__).with_name("mode.json").read_text())
out = Path(req["output"])
frames = max(1, int(48000 * float(mode["file_seconds"])))
with wave.open(str(out), "w") as handle:
    handle.setnchannels(1)
    handle.setsampwidth(2)
    handle.setframerate(48000)
    handle.writeframes(b"\x00\x00" * frames)
print(json.dumps({"ok": True, "duration_seconds": float(mode["reported_seconds"]), "size_bytes": out.stat().st_size}))
`
	if err := os.WriteFile(filepath.Join(dir, "vac_worker", "__init__.py"), []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "vac_worker", "tts_console.py"), []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	writeFakeMode(t, dir, fileSeconds, reported)
	return dir
}

func writeFakeMode(t *testing.T, dir string, fileSeconds, reported float64) {
	t.Helper()
	raw, _ := json.Marshal(map[string]float64{"file_seconds": fileSeconds, "reported_seconds": reported})
	if err := os.WriteFile(filepath.Join(dir, "vac_worker", "mode.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

func referenceDirs(t *testing.T, root, projectID string) []string {
	t.Helper()
	matches, err := filepath.Glob(filepath.Join(root, "delivery", "projects", projectID, "references", "*"))
	if err != nil {
		t.Fatal(err)
	}
	return matches
}
