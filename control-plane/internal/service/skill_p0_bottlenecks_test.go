package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/model"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/project"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/skill"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/store"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/tts"
)

func findPythonBinary() string {
	for _, name := range []string{"python", "python3"} {
		if path, err := exec.LookPath(name); err == nil {
			if exec.Command(path, "--version").Run() == nil {
				return path
			}
		}
	}
	return ""
}

func writeMinimalWAV(t *testing.T, path string) {
	t.Helper()
	// 0.1s silent PCM 16-bit mono 8000Hz WAV (800 samples = 1600 bytes)
	dataLen := uint32(1600)
	buf := bytes.NewBuffer(make([]byte, 0, 44+int(dataLen)))
	buf.WriteString("RIFF")
	buf.Write([]byte{byte(36 + dataLen), byte((36 + dataLen) >> 8), byte((36 + dataLen) >> 16), byte((36 + dataLen) >> 24)})
	buf.WriteString("WAVEfmt ")
	buf.Write([]byte{16, 0, 0, 0, 1, 0, 1, 0})             // PCM, 1 ch
	buf.Write([]byte{0x40, 0x1F, 0, 0, 0x80, 0x3E, 0, 0}) // 8000 Hz, 16000 byte rate
	buf.Write([]byte{2, 0, 16, 0})                        // block align 2, 16-bit
	buf.WriteString("data")
	buf.Write([]byte{byte(dataLen), byte(dataLen >> 8), byte(dataLen >> 16), byte(dataLen >> 24)})
	buf.Write(make([]byte, dataLen))
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestSequenceMediaAllowedIncludesGeneratedAndRejectsOutside(t *testing.T) {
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
	view, err := svc.ProjectFileCommand(ctx, "new", ProjectCommand{Name: "Scope check", Path: filepath.Join(root, "scope.avp")})
	if err != nil {
		t.Fatal(err)
	}
	pid := view.Document.Project.ID

	wavFrozen := filepath.Join(root, "frozen.wav")
	wavGen := filepath.Join(root, "generated.wav")
	wavOutside := filepath.Join(root, "outside.wav")
	writeMinimalWAV(t, wavFrozen)
	writeMinimalWAV(t, wavGen)
	writeMinimalWAV(t, wavOutside)

	view, err = svc.ImportProjectResource(ctx, pid, wavFrozen)
	if err != nil {
		t.Fatal(err)
	}
	frozenRes := view.Document.Resources[len(view.Document.Resources)-1]
	view, err = svc.ImportProjectResource(ctx, pid, wavGen)
	if err != nil {
		t.Fatal(err)
	}
	genRes := view.Document.Resources[len(view.Document.Resources)-1]
	view, err = svc.ImportProjectResource(ctx, pid, wavOutside)
	if err != nil {
		t.Fatal(err)
	}
	outsideRes := view.Document.Resources[len(view.Document.Resources)-1]

	snap := harnessSnapshot{
		Media:     []skill.Media{{Kind: "audio", ID: frozenRes.ID, AssetID: frozenRes.AssetID}},
		Generated: []skill.Media{{Kind: "audio", ID: genRes.ID, AssetID: genRes.AssetID}},
	}
	seqOK := project.Sequence{
		ID: "seq_1",
		SequenceState: project.SequenceState{
			Tracks: []project.Track{
				{ID: "a1", Kind: "audio", Clips: []project.Clip{
					{ID: "c1", ResourceID: frozenRes.ID, At: 0, Duration: 10},
					{ID: "c2", ResourceID: genRes.ID, At: 10, Duration: 10},
				}},
			},
		},
	}
	if err := svc.sequenceMediaAllowed(pid, seqOK, snap); err != nil {
		t.Fatalf("expected frozen + generated media to be allowed in sequence.frames, got: %v", err)
	}

	seqBad := project.Sequence{
		ID: "seq_1",
		SequenceState: project.SequenceState{
			Tracks: []project.Track{
				{ID: "a1", Kind: "audio", Clips: []project.Clip{
					{ID: "c1", ResourceID: genRes.ID, At: 0, Duration: 10},
					{ID: "c2", ResourceID: outsideRes.ID, At: 10, Duration: 10},
				}},
			},
		},
	}
	if err := svc.sequenceMediaAllowed(pid, seqBad, snap); !errors.Is(err, model.ErrForbidden) {
		t.Fatalf("expected outside media to be forbidden, got: %v", err)
	}
}

func TestGeneratedVoiceToSequenceFramesAndReviewFinish(t *testing.T) {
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

	// Build a minimal fake TTS python bridge that emits a valid 0.5s WAV via Python wave.
	fakePyDir := filepath.Join(root, "fake-py")
	pkgDir := filepath.Join(fakePyDir, "vac_worker")
	if err := os.MkdirAll(pkgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	bridgeScript := `import json, os, sys, wave
req = json.loads(sys.stdin.read())
if req.get("operation") == "capabilities":
    print(json.dumps({"ok": True, "sapi_voices": ["MockVoice"], "pitch_available": True, "media_ready": True}))
    sys.exit(0)
out = req["output"]
os.makedirs(os.path.dirname(out), exist_ok=True)
with wave.open(out, "w") as handle:
    handle.setnchannels(1)
    handle.setsampwidth(2)
    handle.setframerate(48000)
    handle.writeframes(b"\x00\x00" * 24000)
print(json.dumps({"ok": True, "duration_seconds": 0.5, "size_bytes": os.path.getsize(out)}))
`
	if err := os.WriteFile(filepath.Join(pkgDir, "__init__.py"), []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "tts_console.py"), []byte(bridgeScript), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := svc.ConfigureTTS(py, fakePyDir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.CloseTTS)

	ctx := t.Context()
	if err := svc.ConfigureProjectWorkspace(ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.CloseProjectWorkspace)
	if err := svc.ConfigureSkillHarness(ctx); err != nil {
		t.Fatal(err)
	}

	view, err := svc.ProjectFileCommand(ctx, "new", ProjectCommand{Name: "Voice+Frames", Path: filepath.Join(root, "vf.avp")})
	if err != nil {
		t.Fatal(err)
	}
	pid := view.Document.Project.ID
	seqID := view.Document.Sequences[0].ID

	// Create a 1s color video clip and import it so the sequence has visual content.
	videoPath := filepath.Join(root, "clip.mp4")
	cmd := exec.CommandContext(ctx, "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x224488:s=320x180:r=30:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", videoPath)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("generate video fixture: %v %s", err, out)
	}
	view, err = svc.ImportProjectResource(ctx, pid, videoPath)
	if err != nil {
		t.Fatal(err)
	}
	videoRes := view.Document.Resources[len(view.Document.Resources)-1]

	vis, err := svc.ProjectVisibleSet(ctx, pid)
	if err != nil {
		t.Fatal(err)
	}
	run, err := svc.CreateSkillRun(ctx, "agent:combo", skill.RunRequest{
		ProjectID:      pid,
		SequenceID:     seqID,
		Flow:           "custom",
		SkillID:        "vac-draw-pipeline",
		Mode:           "external_mcp",
		Strategy:       "draw",
		VisibleSHA:     vis.SHA,
		Goal:           "Synthesize voice, insert onto timeline, inspect program frames, review finish",
		IdempotencyKey: "combo-create-1",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Step 1: voice.synthesize in Run A
	voiceArgs, _ := json.Marshal(map[string]any{
		"text": "测试自动旁白与节目帧协同审查",
		"name": "开场旁白",
		"settings": tts.Settings{
			Engine:   "sapi",
			Voice:    "MockVoice",
			Language: "zh",
			Speed:    1,
			Volume:   1,
		},
	})
	run, raw, err := svc.ExecuteSkillTool(ctx, "agent:combo", run.ID, skill.ToolRequest{
		Name: "voice.synthesize", Arguments: voiceArgs, ExpectedVersion: run.Version, IdempotencyKey: "combo-voice-1",
	})
	if err != nil || run.State != "queued" {
		t.Fatalf("voice.synthesize failed: %v %+v %s", err, run, raw)
	}
	var synth struct {
		ResourceID string `json:"resource_id"`
	}
	if err := json.Unmarshal(raw, &synth); err != nil || synth.ResourceID == "" {
		t.Fatalf("unexpected voice.synthesize output: %s", raw)
	}

	// Step 2: timeline.edit inserting frozen video + generated voice
	tv, err := svc.Timeline(ctx, pid, seqID)
	if err != nil {
		t.Fatal(err)
	}
	var videoTrack, audioTrack string
	for _, tr := range tv.Sequence.Tracks {
		if tr.Kind == "video" && videoTrack == "" {
			videoTrack = tr.ID
		}
		if tr.Kind == "audio" && audioTrack == "" {
			audioTrack = tr.ID
		}
	}
	editArgs, _ := json.Marshal(map[string]any{
		"sequence_id": seqID,
		"command": project.Command{
			Session:          tv.Session,
			ExpectedRevision: tv.Sequence.Revision,
			IdempotencyKey:   "combo-insert-1",
			Label:            "insert video and generated voice",
			Operations: []project.Operation{
				{Type: "clip.insert", TrackID: videoTrack, ResourceID: videoRes.ID, At: 0},
				{Type: "clip.insert", TrackID: audioTrack, ResourceID: synth.ResourceID, At: 0},
			},
		},
	})
	run, raw, err = svc.ExecuteSkillTool(ctx, "agent:combo", run.ID, skill.ToolRequest{
		Name: "timeline.edit", Arguments: editArgs, ExpectedVersion: run.Version, IdempotencyKey: "combo-edit-1",
	})
	if err != nil || run.State != "queued" {
		t.Fatalf("timeline.edit failed: %v %+v %s", err, run, raw)
	}

	// Switch scriptRoot to the real repository workers/python so timeline-cli can render real program frames & MP4.
	wd, _ := os.Getwd()
	repoRoot := ""
	for cur := wd; cur != "" && cur != filepath.Dir(cur); cur = filepath.Dir(cur) {
		if _, err := os.Stat(filepath.Join(cur, "workers", "python", "vac_worker", "script_workbench.py")); err == nil {
			repoRoot = cur
			break
		}
	}
	if repoRoot == "" {
		t.Fatal("failed to locate repository root for timeline-cli")
	}
	svc.CloseTTS()
	if err := svc.ConfigureTTS(py, filepath.Join(repoRoot, "workers", "python")); err != nil {
		t.Fatal(err)
	}

	// Step 3: sequence.frames MUST SUCCEED for Run A (which generated the narration).
	tv, err = svc.Timeline(ctx, pid, seqID)
	if err != nil {
		t.Fatal(err)
	}
	frameArgs, _ := json.Marshal(map[string]any{
		"sequence_id":       seqID,
		"sequence_revision": tv.Sequence.Revision,
		"content_version":   tv.ContentVersion,
		"frames":            []int64{6},
	})
	run, raw, err = svc.ExecuteSkillTool(ctx, "agent:combo", run.ID, skill.ToolRequest{
		Name: "sequence.frames", Arguments: frameArgs, ExpectedVersion: run.Version, IdempotencyKey: "combo-frames-1",
	})
	if err != nil || run.State != "queued" {
		t.Fatalf("sequence.frames failed with generated narration: %v %+v %s", err, run, raw)
	}

	// Cross-run isolation check: a separate Run B must NOT be allowed to inspect a sequence containing Run A's generated audio.
	runB, err := svc.CreateSkillRun(ctx, "agent:other", skill.RunRequest{
		ProjectID:      pid,
		SequenceID:     seqID,
		Flow:           "custom",
		SkillID:        "vac-draw-pipeline",
		Mode:           "external_mcp",
		Strategy:       "draw",
		VisibleSHA:     vis.SHA,
		Goal:           "Other run attempting to read Run A generated audio",
		IdempotencyKey: "combo-create-b",
	})
	if err != nil {
		t.Fatal(err)
	}
	_, _, errB := svc.ExecuteSkillTool(ctx, "agent:other", runB.ID, skill.ToolRequest{
		Name: "sequence.frames", Arguments: frameArgs, ExpectedVersion: runB.Version, IdempotencyKey: "combo-frames-b",
	})
	if !errors.Is(errB, model.ErrForbidden) {
		t.Fatalf("expected Run B sequence.frames to be forbidden for Run A's generated audio, got: %v", errB)
	}

	// Step 3.5: read the extracted program frame via artifacts.get before review finish.
	var frameOut struct {
		Frames []skill.Frame `json:"frames"`
	}
	if err := json.Unmarshal(raw, &frameOut); err != nil || len(frameOut.Frames) != 1 {
		t.Fatalf("expected 1 frame from sequence.frames, got %s (%v)", raw, err)
	}
	getFrameArgs, _ := json.Marshal(map[string]any{"id": frameOut.Frames[0].ID})
	run, _, err = svc.ExecuteSkillTool(ctx, "agent:combo", run.ID, skill.ToolRequest{
		Name: "artifacts.get", Arguments: getFrameArgs, ExpectedVersion: run.Version, IdempotencyKey: "combo-get-frame-1",
	})
	if err != nil {
		t.Fatalf("artifacts.get failed: %v", err)
	}

	// Step 4: run.finish with review:true and assert reviewed metadata.
	finishArgs, _ := json.Marshal(map[string]any{
		"sequence_revision": tv.Sequence.Revision,
		"content_version":   tv.ContentVersion,
		"review":            true,
	})
	run, raw, err = svc.ExecuteSkillTool(ctx, "agent:combo", run.ID, skill.ToolRequest{
		Name: "run.finish", Arguments: finishArgs, ExpectedVersion: run.Version, IdempotencyKey: "combo-finish-1",
	})
	if err != nil || run.State != "succeeded" {
		t.Fatalf("run.finish review:true failed: %v %+v %s", err, run, raw)
	}
	var finishOut struct {
		Reviewed        bool     `json:"reviewed"`
		ProgramFrameIDs []string `json:"program_frame_ids"`
	}
	if err := json.Unmarshal(raw, &finishOut); err != nil || !finishOut.Reviewed || len(finishOut.ProgramFrameIDs) != 1 {
		t.Fatalf("expected reviewed=true and 1 program_frame_id, got: %s (err=%v)", raw, err)
	}
}

func TestCachedFileSHA256Hardening(t *testing.T) {
	root := t.TempDir()
	st, err := store.Open(filepath.Join(root, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	svc := New(st)
	ctx := t.Context()

	// 1. Settled file: repeated calls must hit cache (1 total disk read) including under concurrency.
	settledPath := filepath.Join(root, "settled.bin")
	payloadA := bytes.Repeat([]byte("VAC-MEDIA-DATA!!"), 4096)
	if err := os.WriteFile(settledPath, payloadA, 0o600); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-5 * time.Second).Truncate(time.Second)
	if err := os.Chtimes(settledPath, past, past); err != nil {
		t.Fatal(err)
	}
	first, err := svc.cachedFileSHA256(ctx, settledPath)
	if err != nil || first == "" {
		t.Fatalf("first hash failed: %v", err)
	}
	if got := svc.fileHashReads.Load(); got != 1 {
		t.Fatalf("expected 1 disk read, got %d", got)
	}
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 10; i++ {
				h, e := svc.cachedFileSHA256(ctx, settledPath)
				if e != nil || h != first {
					t.Errorf("concurrent hash mismatch: %q vs %q (%v)", h, first, e)
				}
			}
		}()
	}
	wg.Wait()
	if got := svc.fileHashReads.Load(); got != 1 {
		t.Fatalf("expected cache hit across 80 concurrent calls (1 disk read), got %d", got)
	}

	// 2. Same-size + same-mtime atomic os.Rename replacement MUST miss cache via os.SameFile.
	replacementPath := filepath.Join(root, "replacement.bin")
	payloadB := append([]byte(nil), payloadA...)
	payloadB[0] = 'Z'
	if err := os.WriteFile(replacementPath, payloadB, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(replacementPath, past, past); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(replacementPath, settledPath); err != nil {
		t.Fatal(err)
	}
	afterRename, err := svc.cachedFileSHA256(ctx, settledPath)
	if err != nil || afterRename == first {
		t.Fatalf("same-size same-mtime os.Rename replacement was NOT detected: %q == %q (err=%v)", afterRename, first, err)
	}

	// 3. Racy-clean protection: fresh file hashed within settle window must NOT poison cache if overwritten same-tick.
	racyPath := filepath.Join(root, "racy.bin")
	if err := os.WriteFile(racyPath, []byte("AAAA1234"), 0o600); err != nil {
		t.Fatal(err)
	}
	shaA, err := svc.cachedFileSHA256(ctx, racyPath)
	if err != nil {
		t.Fatal(err)
	}
	// Overwrite immediately with identical size (potentially same OS mtime tick on Windows).
	if err := os.WriteFile(racyPath, []byte("BBBB1234"), 0o600); err != nil {
		t.Fatal(err)
	}
	time.Sleep(150 * time.Millisecond)
	shaB, err := svc.cachedFileSHA256(ctx, racyPath)
	if err != nil || shaB == shaA {
		t.Fatalf("racy-clean cache poisoned! returned stale shaA=%q after same-tick overwrite (err=%v)", shaB, err)
	}

	// 4. Future mtime must NEVER be cached.
	futurePath := filepath.Join(root, "future.bin")
	if err := os.WriteFile(futurePath, []byte("future-1"), 0o600); err != nil {
		t.Fatal(err)
	}
	futureTime := time.Now().Add(10 * time.Second)
	if err := os.Chtimes(futurePath, futureTime, futureTime); err != nil {
		t.Fatal(err)
	}
	readsBefore := svc.fileHashReads.Load()
	if _, err := svc.cachedFileSHA256(ctx, futurePath); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.cachedFileSHA256(ctx, futurePath); err != nil {
		t.Fatal(err)
	}
	if got := svc.fileHashReads.Load() - readsBefore; got != 2 {
		t.Fatalf("expected future-mtime file not to be cached (2 reads), got %d", got)
	}

	// 5. File deletion & replacement by directory must fail cleanly and clear cache.
	if err := os.Remove(settledPath); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.cachedFileSHA256(ctx, settledPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected ErrNotExist after delete, got %v", err)
	}
	if err := os.Mkdir(settledPath, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.cachedFileSHA256(ctx, settledPath); !errors.Is(err, model.ErrConflict) {
		t.Fatalf("expected ErrConflict for directory path, got %v", err)
	}

	// 6. Canceled context stops hashing immediately and contextReader aborts mid-stream.
	cancelCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := svc.cachedFileSHA256(cancelCtx, futurePath); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled for pre-canceled ctx, got %v", err)
	}
	midCtx, midCancel := context.WithCancel(ctx)
	reads := 0
	cr := contextReader{
		ctx: midCtx,
		r: readerFunc(func(p []byte) (int, error) {
			reads++
			if reads == 1 {
				midCancel()
				p[0] = 'x'
				return 1, nil
			}
			return 1, nil
		}),
	}
	if _, err := io.Copy(io.Discard, cr); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled mid-stream, got %v", err)
	}
	if reads != 1 {
		t.Fatalf("expected contextReader to abort after cancel on 1st chunk, got %d reads", reads)
	}
}

type readerFunc func([]byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }

func TestTTSCapabilitiesAdvertisesAllSupportedEngines(t *testing.T) {
	root := t.TempDir()
	st, err := store.Open(filepath.Join(root, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	svc := New(st)
	caps, err := svc.TTSCapabilities(t.Context(), "")
	if err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(caps.Engines) != "[sapi stepfun openai http-get]" {
		t.Fatalf("unexpected TTS engines: %v", caps.Engines)
	}
}
