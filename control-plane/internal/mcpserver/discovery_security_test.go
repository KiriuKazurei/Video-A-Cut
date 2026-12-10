package mcpserver

import (
	"crypto/sha256"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/service"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/skill"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestMCPDiscoveryToolsAndResourcePathSanitization(t *testing.T) {
	f := newLoopFixture(t, time.Minute,
		Agent{ID: "agent-a", Role: "narrator"},
		Agent{ID: "agent-b", Role: "narrator"},
	)
	dir := t.TempDir()
	avp := filepath.Join(dir, "demo.avp")
	ctx := t.Context()
	delivery := filepath.Join(t.TempDir(), "delivery")
	if err := os.MkdirAll(delivery, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.ConfigureDeliveryRoot(delivery); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.ConfigureProjectWorkspace(ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(f.svc.CloseProjectWorkspace)
	if err := f.svc.ConfigureSkillHarness(ctx); err != nil {
		t.Fatal(err)
	}
	view, err := f.svc.ProjectFileCommand(ctx, "new", service.ProjectCommand{Path: avp, Name: "Demo"})
	if err != nil {
		t.Fatal(err)
	}
	pid := view.Document.Project.ID
	seqID := view.Document.Sequences[0].ID

	// Import a text document, then remove it from disk to verify resources.read never leaks host paths.
	secretDir := filepath.Join(dir, "secret-host-folder")
	if err := os.MkdirAll(secretDir, 0o755); err != nil {
		t.Fatal(err)
	}
	docPath := filepath.Join(secretDir, "notes.txt")
	if err := os.WriteFile(docPath, []byte("hello vac"), 0o644); err != nil {
		t.Fatal(err)
	}
	view, err = f.svc.ImportProjectResource(ctx, pid, docPath)
	if err != nil {
		t.Fatal(err)
	}
	docResID := view.Document.Resources[0].ID
	if err := os.Remove(docPath); err != nil {
		t.Fatal(err)
	}

	_, isErr, raw := f.call("agent-a", "resources.read", map[string]any{
		"project_id":  pid,
		"resource_id": docResID,
	})
	if !isErr {
		t.Fatalf("expected error reading missing file, got: %s", raw)
	}
	if strings.Contains(raw, "secret-host-folder") || strings.Contains(raw, "notes.txt") {
		t.Fatalf("resources.read leaked host filesystem path: %s", raw)
	}

	// Verify sequences.create creates a new sequence via MCP.
	seqList, isErr, raw := f.call("agent-a", "sequences.list", map[string]any{"project_id": pid})
	if isErr {
		t.Fatalf("sequences.list failed: %s", raw)
	}
	created, isErr, raw := f.call("agent-a", "sequences.create", map[string]any{
		"project_id":        pid,
		"session":           seqList["session"],
		"expected_revision": seqList["project_revision"],
		"idempotency_key":   "mcp-seq-create-1",
		"name":              "Agent Cut B",
	})
	if isErr {
		t.Fatalf("sequences.create failed: %s", raw)
	}
	seqs, ok := created["sequences"].([]any)
	if !ok || len(seqs) < 2 {
		t.Fatalf("expected >=2 sequences after sequences.create, got %v", created["sequences"])
	}

	// Verify tts.capabilities and tts.templates are callable via MCP.
	caps, isErr, raw := f.call("agent-a", "tts.capabilities", map[string]any{})
	if isErr || caps["stepfun_voices"] == nil {
		t.Fatalf("tts.capabilities failed: %v %s", isErr, raw)
	}
	tpls, isErr, raw := f.call("agent-a", "tts.templates", map[string]any{})
	if isErr || tpls["templates"] == nil {
		t.Fatalf("tts.templates failed: %v %s", isErr, raw)
	}

	// Verify skill_runs.list returns human-created claimable runs & own runs, but hides another agent's active run.
	vis, err := f.svc.ProjectAgentView(ctx, pid, "narrator")
	if err != nil {
		t.Fatal(err)
	}
	humanRun, err := f.svc.CreateSkillRun(ctx, "human:window", skill.RunRequest{
		ProjectID:      pid,
		SequenceID:     seqID,
		Flow:           "custom",
		SkillID:        "vac-draw-pipeline",
		Mode:           "external_mcp",
		Strategy:       "draw",
		VisibleSHA:     vis.SHA,
		Goal:           "Human queued draw run",
		IdempotencyKey: "human-queued-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	agentBRun, err := f.svc.CreateSkillRun(ctx, "agent:agent-b", skill.RunRequest{
		ProjectID:      pid,
		SequenceID:     seqID,
		Flow:           "custom",
		SkillID:        "vac-draw-pipeline",
		Mode:           "external_mcp",
		Strategy:       "draw",
		AgentRole:      "narrator",
		VisibleSHA:     vis.SHA,
		Goal:           "Agent B private active run",
		IdempotencyKey: "agent-b-run-1",
	})
	if err != nil {
		t.Fatal(err)
	}

	listed, isErr, raw := f.call("agent-a", "skill_runs.list", map[string]any{"project_id": pid})
	if isErr {
		t.Fatalf("skill_runs.list failed: %s", raw)
	}
	if !strings.Contains(raw, humanRun.ID) {
		t.Fatalf("expected human queued run %s in skill_runs.list, got: %s", humanRun.ID, raw)
	}
	if strings.Contains(raw, agentBRun.ID) {
		t.Fatalf("skill_runs.list leaked another agent's active run %s: %s", agentBRun.ID, raw)
	}
	if listed["runs"] == nil {
		t.Fatalf("missing runs field: %v", listed)
	}

	// Verify scripts.save writes back to a project script resource with CAS protection.
	withScript, err := f.svc.CreateProjectScript(ctx, pid)
	if err != nil {
		t.Fatal(err)
	}
	scriptRes := withScript.Document.Resources[len(withScript.Document.Resources)-1]
	readScript, isErr, raw := f.call("agent-a", "resources.read", map[string]any{
		"project_id":  pid,
		"resource_id": scriptRes.ID,
	})
	if isErr || readScript["script"] == nil {
		t.Fatalf("resources.read script failed: %v %s", isErr, raw)
	}
	visForScript, err := f.svc.ProjectAgentView(ctx, pid, "narrator")
	if err != nil {
		t.Fatal(err)
	}
	savedScript, isErr, raw := f.call("agent-a", "scripts.save", map[string]any{
		"project_id":       pid,
		"resource_id":      scriptRes.ID,
		"expected_version": readScript["script"].(map[string]any)["version"],
		"visible_set_sha":  visForScript.SHA,
		"title":            "Agent Script Draft",
		"body":             "第一段开场说明",
	})
	if isErr || !strings.Contains(raw, "第一段开场说明") {
		t.Fatalf("scripts.save failed: %v %s", isErr, raw)
	}
	if savedScript["script"] == nil {
		t.Fatalf("scripts.save missing script payload: %v", savedScript)
	}
	// Stale expected_version must fail with conflict.
	_, isErr, raw = f.call("agent-a", "scripts.save", map[string]any{
		"project_id":       pid,
		"resource_id":      scriptRes.ID,
		"expected_version": 0,
		"visible_set_sha":  visForScript.SHA,
		"title":            "Stale",
		"body":             "stale body",
	})
	if !isErr || !strings.Contains(raw, "conflict") {
		t.Fatalf("expected conflict on stale scripts.save, got isErr=%v raw=%s", isErr, raw)
	}

	// Verify LocalAccess Allow header advertises POST, DELETE.
	localHandler := New(nil, f.svc, time.Minute, Options{LocalAccess: true})
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mcp", nil)
	localHandler.ServeHTTP(rec, req)
	if rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Allow") != "POST, DELETE" {
		t.Fatalf("expected 405 Allow: POST, DELETE, got %d %q", rec.Code, rec.Header().Get("Allow"))
	}
}

func TestJournalLargeResponseDoesNotFalsePositiveOnTextProse(t *testing.T) {
	rec := httptest.NewRecorder()
	jr := &journalResponse{ResponseWriter: rec, digest: sha256.New()}
	// Simulate a >64KiB successful JSON-RPC response whose text body mentions "isError":true in prose.
	largeText := `{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"docs mention \"isError\":true ` + strings.Repeat("a", 70000) + `"}]}}`
	if _, err := jr.Write([]byte(largeText)); err != nil {
		t.Fatal(err)
	}
	if mcpResponseFailed(jr) {
		t.Fatal("large successful response containing prose isError was misclassified as failed")
	}

	// Simulate a >64KiB error response ending with ,"isError":true}}.
	recErr := httptest.NewRecorder()
	jrErr := &journalResponse{ResponseWriter: recErr, digest: sha256.New()}
	largeErr := `{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"` + strings.Repeat("e", 70000) + `"}],"isError":true}}`
	if _, err := jrErr.Write([]byte(largeErr)); err != nil {
		t.Fatal(err)
	}
	if !mcpResponseFailed(jrErr) {
		t.Fatal("large error response ending with isError:true was missed")
	}

	// Ensure unused import guard stays satisfied.
	var _ *mcp.CallToolResult
}
