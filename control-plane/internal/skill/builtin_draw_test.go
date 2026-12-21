package skill

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestDrawBuiltinsAreExecutableLocalStrategies(t *testing.T) {
	byID := map[string]Package{}
	for _, p := range Builtins() {
		byID[p.ID] = p
	}
	video := byID["video-use"]
	if video.Version != "0.1.0-vac.8" || video.Runtime != "harness" || !slices.Contains(video.Tools, "draw.render") {
		t.Fatal("video-use cannot execute drawing")
	}
	for _, id := range []string{"video-use", "vac-visual-summary"} {
		for _, tool := range []string{"draw.shot", "draw.import", "timeline.edit", "run.finish"} {
			if !slices.Contains(byID[id].Tools, tool) {
				t.Fatalf("%s cannot combine Shotcraft with source editing: missing %s", id, tool)
			}
		}
	}
	for _, id := range []string{"vac-draw-hyperframes", "vac-draw-remotion", "vac-draw-pipeline"} {
		p := byID[id]
		if p.Runtime != "harness" || !p.Enabled || !p.Builtin || p.Version != "0.3.1" {
			t.Fatalf("inactive drawing Skill: %#v", p)
		}
		for _, tool := range []string{"draw.list", "draw.save", "draw.check", "draw.render", "draw.get_frame", "draw.import", "draw.shot", "timeline.edit", "run.finish", "run.steps"} {
			if !slices.Contains(p.Tools, tool) {
				t.Fatalf("%s missing %s", id, tool)
			}
		}
		if !strings.Contains(p.Content, "strategy=draw") || p.Resources["vac/tool-contracts.md"] == "" {
			t.Fatal("missing strategy or readable contracts")
		}
		body, e := os.ReadFile(filepath.Join("..", "..", "..", "skills", id, "SKILL.md"))
		if e != nil {
			t.Fatal(e)
		}
		if !strings.HasPrefix(p.Content, strings.TrimRight(strings.ReplaceAll(string(body), "\r\n", "\n"), "\r\n")) {
			t.Fatalf("%s builtin documentation drift", id)
		}
		var meta Package
		raw, e := os.ReadFile(filepath.Join("..", "..", "..", "skills", id, "skill.json"))
		if e != nil {
			t.Fatal(e)
		}
		if e = json.Unmarshal(raw, &meta); e != nil {
			t.Fatal(e)
		}
		if meta.ID != p.ID || meta.Version != p.Version || meta.Runtime != p.Runtime || !slices.Equal(meta.Tools, p.Tools) {
			t.Fatalf("%s metadata mismatch", id)
		}
		assertNoShell(t, id, p.Content)
	}
	assertNoShell(t, "video-use", video.Content)
	assertNoShell(t, "vac-visual-summary", byID["vac-visual-summary"].Content)
	assertNoShell(t, "vac/tool-contracts.md", ToolContracts)

	// Verify disk distribution symmetry for non-draw builtin packages and tool contracts.
	for _, id := range []string{"video-use", "vac-visual-summary", "vac-script-syntax"} {
		p := byID[id]
		var meta Package
		raw, e := os.ReadFile(filepath.Join("..", "..", "..", "skills", id, "skill.json"))
		if e != nil {
			t.Fatalf("%s missing skill.json: %v", id, e)
		}
		if e = json.Unmarshal(raw, &meta); e != nil {
			t.Fatalf("%s invalid skill.json: %v", id, e)
		}
		if meta.ID != p.ID || meta.Version != p.Version || meta.Runtime != p.Runtime || !slices.Equal(meta.Tools, p.Tools) || !slices.Equal(meta.Flows, p.Flows) {
			t.Fatalf("%s disk skill.json mismatch with builtin", id)
		}
		if id != "vac-script-syntax" {
			body, e := os.ReadFile(filepath.Join("..", "..", "..", "skills", id, "SKILL.md"))
			if e != nil {
				t.Fatalf("%s missing SKILL.md: %v", id, e)
			}
			if !strings.HasPrefix(p.Content, strings.TrimRight(strings.ReplaceAll(string(body), "\r\n", "\n"), "\r\n")) {
				t.Fatalf("%s disk SKILL.md drifted from builtin", id)
			}
		}
	}
	diskContracts, e := os.ReadFile(filepath.Join("..", "..", "..", "skills", "video-use", "vac", "tool-contracts.md"))
	if e != nil {
		t.Fatalf("missing disk tool-contracts.md: %v", e)
	}
	if strings.ReplaceAll(string(diskContracts), "\r\n", "\n") != strings.ReplaceAll(ToolContracts, "\r\n", "\n") {
		t.Fatal("disk skills/video-use/vac/tool-contracts.md drifted from builtin/vac-tool-contracts.md")
	}
}

func TestMotionDesignGuideMatchesAllDistributions(t *testing.T) {
	disk, err := os.ReadFile(filepath.Join("..", "..", "..", "skills", "vac-video-edit", "references", "motion-design.md"))
	if err != nil {
		t.Fatal(err)
	}
	norm := func(s string) string { return strings.ReplaceAll(s, "\r\n", "\n") }
	if strings.TrimSpace(MotionDesignGuide) == "" || norm(MotionDesignGuide) != norm(string(disk)) ||
		norm(MotionDesignGuide) != norm(operatorSkill().Resources["references/motion-design.md"]) {
		t.Fatal("motion design guide missing or differs between builtin and operator distributions")
	}
	assertNoShell(t, "vac/motion-design.md", MotionDesignGuide)
	packages := map[string]Package{}
	for _, p := range Builtins() {
		packages[p.ID] = p
	}
	ids := []string{"video-use", "vac-visual-summary"}
	for _, p := range drawSkills() {
		ids = append(ids, p.ID)
	}
	for _, id := range ids {
		p := packages[id]
		if p.Resources["vac/motion-design.md"] != MotionDesignGuide || !strings.Contains(p.Content, "vac/motion-design.md") {
			t.Errorf("%s missing motion design resource or prompt reference", id)
		}
	}
}

func TestOperatorSkillMatchesClientDistribution(t *testing.T) {
	guide := operatorSkill()
	if len(guide.Flows) != 0 || len(guide.Tools) != 0 || guide.Runtime != "instructions_only" {
		t.Fatal("operator guide must not run as an execution package")
	}
	files := map[string]string{"SKILL.md": guide.Content}
	for name, content := range guide.Resources {
		files[name] = content
	}
	root := filepath.Join("..", "..", "..", "skills", guide.ID)
	refs, err := os.ReadDir(filepath.Join(root, "references"))
	if err != nil || len(refs) != len(guide.Resources) {
		t.Fatalf("operator reference index differs from distribution: %v", err)
	}
	for name, content := range files {
		raw, err := os.ReadFile(filepath.Join(root, name))
		assertNoShell(t, name, content)
		if err != nil || strings.ReplaceAll(string(raw), "\r\n", "\n") != strings.ReplaceAll(content, "\r\n", "\n") {
			t.Fatalf("embedded guide differs from %s: %v", name, err)
		}
	}
}
func assertNoShell(t *testing.T, id, content string) {
	t.Helper()
	for _, marker := range []string{"npx ", "exec.Command", "child_process", "os/exec", "bash -c", "/bin/sh"} {
		if strings.Contains(content, marker) {
			t.Fatalf("%s exposes shell marker %q", id, marker)
		}
	}
}
