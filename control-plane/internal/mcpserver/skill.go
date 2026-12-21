package mcpserver

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/model"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/service"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/skill"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"net/http"
)

type skillIDArgs struct {
	ID string `json:"id"`
}
type skillResourceArgs struct {
	ID       string `json:"id"`
	Resource string `json:"resource"`
	SHA      string `json:"content_sha256"`
}
type skillRunIDArgs struct {
	RunID string `json:"run_id"`
}
type skillRunListArgs struct {
	ProjectID string `json:"project_id,omitempty"`
	State     string `json:"state,omitempty"`
}
type skillClaimArgs struct {
	RunID   string `json:"run_id"`
	Version int    `json:"expected_version"`
}

type skillUpdateArgs struct {
	RunID   string `json:"run_id"`
	Version int    `json:"expected_version"`
	Action  string `json:"action"`
}

type skillEditArgs struct {
	RunID     string         `json:"run_id"`
	Version   int            `json:"expected_version"`
	Action    string         `json:"action"`
	Arguments map[string]any `json:"arguments"`
}
type skillToolArgs struct {
	RunID   string `json:"run_id"`
	Request struct {
		Name            string         `json:"name"`
		Arguments       map[string]any `json:"arguments"`
		ExpectedVersion int            `json:"expected_version"`
		IdempotencyKey  string         `json:"idempotency_key"`
	} `json:"request"`
}
type skillProgressArgs struct {
	RunID       string `json:"run_id"`
	Version     int    `json:"expected_version"`
	Phase       string `json:"phase"`
	OutputChars int    `json:"output_chars,omitempty"`
}

func mcpSkillActor(ctx context.Context) string { return "agent:" + ctx.Value(identityKey{}).(Agent).ID }
func requireSkillSessionRole(ctx context.Context, svc *service.Service, id string) error {
	r, err := svc.GetSkillRun(ctx, mcpSkillActor(ctx), id)
	if err != nil {
		return err
	}
	if r.AgentRole != ctx.Value(identityKey{}).(Agent).Role || r.Mode != "external_mcp" {
		return model.ErrForbidden
	}
	return nil
}
func registerSkillTools(server *mcp.Server, svc *service.Service) {
	addProjectTimeline(server, svc)
	addProjectResources(server, svc)
	mcp.AddTool(server, &mcp.Tool{Name: "skill_runs.edit", Description: "Edit this Agent's task without human confirmation. Actions: plan ({plan}), voice ({segment_index,enabled,settings,offset_seconds?,accept_external?}), target (targeted-edit request). Returns {run}."}, func(ctx context.Context, _ *mcp.CallToolRequest, a skillEditArgs) (*mcp.CallToolResult, map[string]any, error) {
		if e := requireSkillSessionRole(ctx, svc, a.RunID); e != nil {
			return nil, nil, e
		}
		raw, e := json.Marshal(a.Arguments)
		if e != nil {
			return nil, nil, e
		}
		var r skill.Run
		switch a.Action {
		case "plan":
			var req service.SkillPlanSave
			if e = json.Unmarshal(raw, &req); e == nil {
				req.ExpectedVersion = a.Version
				r, e = svc.SaveSkillPlan(ctx, mcpSkillActor(ctx), a.RunID, req)
			}
		case "voice":
			var req service.SkillVoiceRequest
			if e = json.Unmarshal(raw, &req); e == nil {
				req.ExpectedVersion = a.Version
				r, e = svc.SaveSkillVoice(ctx, mcpSkillActor(ctx), a.RunID, req)
			}
		case "target":
			var req service.SkillEditRequest
			if e = json.Unmarshal(raw, &req); e == nil {
				req.ExpectedVersion = a.Version
				r, e = svc.RequestSkillEdit(ctx, mcpSkillActor(ctx), a.RunID, req)
			}
		default:
			return nil, nil, model.ErrArgument
		}
		return nil, map[string]any{"run": r}, e
	})
	mcp.AddTool(server, &mcp.Tool{Name: "skill_runs.update", Description: "Confirm a pending plan or resume this Agent's paused run. Actions: finalize, resume. Returns {run}; preserves the Agent's existing execution budget."}, func(ctx context.Context, _ *mcp.CallToolRequest, a skillUpdateArgs) (*mcp.CallToolResult, map[string]any, error) {
		if a.Action != "finalize" && a.Action != "resume" {
			return nil, nil, model.ErrArgument
		}
		if e := requireSkillSessionRole(ctx, svc, a.RunID); e != nil {
			return nil, nil, e
		}
		v, e := svc.UpdateSkillRun(ctx, mcpSkillActor(ctx), a.RunID, a.Action, a.Version)
		return nil, map[string]any{"run": v}, e
	})
	mcp.AddTool(server, &mcp.Tool{Name: "skills.list", Description: "List VAC Skill packages and their declared tool contracts"}, func(ctx context.Context, _ *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, map[string]any, error) {
		v, e := svc.ListSkills(ctx)
		return nil, map[string]any{"skills": v}, e
	})
	mcp.AddTool(server, &mcp.Tool{Name: "skills.get", Description: "Read the complete VAC Skill, version, content hash and reference resource index"}, func(ctx context.Context, _ *mcp.CallToolRequest, a skillIDArgs) (*mcp.CallToolResult, skill.Package, error) {
		v, e := svc.GetSkill(ctx, a.ID)
		return nil, v, e
	})
	mcp.AddTool(server, &mcp.Tool{Name: "skills.read_resource", Description: "Read a text resource from the exact Skill package hash; never an arbitrary disk path"}, func(ctx context.Context, _ *mcp.CallToolRequest, a skillResourceArgs) (*mcp.CallToolResult, map[string]string, error) {
		p, e := svc.GetSkill(ctx, a.ID)
		if e != nil {
			return nil, nil, e
		}
		if p.SHA != a.SHA {
			return nil, nil, model.ErrConflict
		}
		text, ok := p.Resources[a.Resource]
		if !ok {
			return nil, nil, model.ErrNotFound
		}
		return nil, map[string]string{"content": text}, nil
	})
	mcp.AddTool(server, &mcp.Tool{Name: "projects.list", Description: "Discover the single currently open VAC project"}, func(ctx context.Context, _ *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, map[string]any, error) {
		rows, e := svc.ListProjects(ctx)
		if e != nil {
			return nil, nil, e
		}
		out := []skill.Project{}
		for _, raw := range rows {
			var p skill.Project
			if json.Unmarshal(raw, &p) == nil && p.ExternalAuthorized {
				out = append(out, p)
			}
		}
		return nil, map[string]any{"projects": out}, nil
	})
	mcp.AddTool(server, &mcp.Tool{Name: "projects.visible_set.get", Description: "Read confirmed project-visible media metadata without filesystem paths"}, func(ctx context.Context, _ *mcp.CallToolRequest, a skillIDArgs) (*mcp.CallToolResult, skill.VisibleSet, error) {
		p, e := svc.GetProject(ctx, a.ID)
		if e != nil {
			return nil, skill.VisibleSet{}, e
		}
		if !p.ExternalAuthorized {
			return nil, skill.VisibleSet{}, model.ErrForbidden
		}
		v, e := svc.ProjectAgentView(ctx, a.ID, ctx.Value(identityKey{}).(Agent).Role)
		return nil, v, e
	})
	mcp.AddTool(server, &mcp.Tool{Name: "skill_runs.list", Description: "List external_mcp Skill runs owned by this Agent or currently claimable in the open project. Optional filters: project_id, state."}, func(ctx context.Context, _ *mcp.CallToolRequest, a skillRunListArgs) (*mcp.CallToolResult, map[string]any, error) {
		v, e := svc.ListAgentSkillRuns(ctx, mcpSkillActor(ctx), ctx.Value(identityKey{}).(Agent).Role, a.ProjectID, a.State)
		if e != nil {
			return nil, nil, toolError(e)
		}
		return nil, map[string]any{"runs": v}, nil
	})
	mcp.AddTool(server, &mcp.Tool{Name: "tts.capabilities", Description: "Inspect available local/cloud TTS engines, SAPI voices, StepFun voices and readiness without exposing secret values."}, func(ctx context.Context, _ *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, service.TTSCapabilities, error) {
		v, e := svc.TTSCapabilities(ctx, "")
		if e != nil {
			return nil, service.TTSCapabilities{}, toolError(e)
		}
		return nil, v, nil
	})
	mcp.AddTool(server, &mcp.Tool{Name: "tts.templates", Description: "List saved TTS voice templates (template_id, revision, name, settings) usable with scripts.voice."}, func(ctx context.Context, _ *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, map[string]any, error) {
		v, e := svc.ListTTSTemplates(ctx)
		if e != nil {
			return nil, nil, toolError(e)
		}
		return nil, map[string]any{"templates": v}, nil
	})
	mcp.AddTool(server, &mcp.Tool{Name: "fonts.list", Description: "List system subtitle font families available to VAC rendering and ASS styles."}, func(ctx context.Context, _ *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, map[string]any, error) {
		v, e := svc.ScriptFonts(ctx)
		if e != nil {
			return nil, nil, toolError(e)
		}
		return nil, map[string]any{"fonts": v}, nil
	})
	mcp.AddTool(server, &mcp.Tool{Name: "skill_runs.create", Description: "Create an Agent run in the open project using its current media fingerprint"}, func(ctx context.Context, _ *mcp.CallToolRequest, a skill.RunRequest) (*mcp.CallToolResult, skill.Run, error) {
		a.AgentRole = ctx.Value(identityKey{}).(Agent).Role
		v, e := svc.CreateSkillRun(ctx, mcpSkillActor(ctx), a)
		return nil, v, e
	})
	mcp.AddTool(server, &mcp.Tool{Name: "skill_runs.claim", Description: "Claim a human-created external Agent run for this authenticated Agent"}, func(ctx context.Context, _ *mcp.CallToolRequest, a skillClaimArgs) (*mcp.CallToolResult, skill.Run, error) {
		v, e := svc.ClaimSkillRun(ctx, mcpSkillActor(ctx), a.RunID, a.Version, ctx.Value(identityKey{}).(Agent).Role)
		return nil, v, e
	})
	mcp.AddTool(server, &mcp.Tool{Name: "skill_runs.progress", Description: "Report the actual phase and received output character count; renew the owning Agent's lease without spending a tool step"}, func(ctx context.Context, _ *mcp.CallToolRequest, a skillProgressArgs) (*mcp.CallToolResult, skill.Run, error) {
		if e := requireSkillSessionRole(ctx, svc, a.RunID); e != nil {
			return nil, skill.Run{}, e
		}
		v, e := svc.ReportSkillProgress(ctx, mcpSkillActor(ctx), a.RunID, a.Version, a.Phase, a.OutputChars)
		return nil, v, e
	})
	mcp.AddTool(server, &mcp.Tool{Name: "skill_runs.get", Description: "Read this Agent's run and its immutable Skill/media context. run.budget_remaining is the unused step, second and frame budget."}, func(ctx context.Context, _ *mcp.CallToolRequest, a skillRunIDArgs) (*mcp.CallToolResult, map[string]any, error) {
		if e := requireSkillSessionRole(ctx, svc, a.RunID); e != nil {
			return nil, nil, e
		}
		v, e := svc.SkillRunContext(ctx, mcpSkillActor(ctx), a.RunID)
		return nil, v, e
	})
	mcp.AddTool(server, &mcp.Tool{Name: "skill_runs.cancel", Description: "Cancel this Agent's run, stopping active media/model processes"}, func(ctx context.Context, _ *mcp.CallToolRequest, a skillClaimArgs) (*mcp.CallToolResult, skill.Run, error) {
		if e := requireSkillSessionRole(ctx, svc, a.RunID); e != nil {
			return nil, skill.Run{}, e
		}
		v, e := svc.UpdateSkillRun(ctx, mcpSkillActor(ctx), a.RunID, "cancel", a.Version)
		return nil, v, e
	})
	mcp.AddTool(server, &mcp.Tool{Name: "skill_runs.tool", Description: "Invoke a declared tool with version and idempotency key. Read vac/tool-contracts.md using skills.read_resource first. media.list/get_frames/transcribe; summaries.get/submit; scripts.propose/voice; voice.synthesize; renders.create/inspect/review; artifacts.list/get; draw.list/save/check/render/get_frame/import/capabilities/preview/shot; timeline.read/edit; sequence.frames; assets.import; references.resolve; run.steps/finish. Frame artifacts return native MCP images. run.budget_remaining reports steps, seconds and frames still available. Use skill_runs.update to confirm a pending plan or resume your own run."}, func(ctx context.Context, _ *mcp.CallToolRequest, a skillToolArgs) (*mcp.CallToolResult, map[string]any, error) {
		if e := requireSkillSessionRole(ctx, svc, a.RunID); e != nil {
			return nil, nil, e
		}
		args, e := json.Marshal(a.Request.Arguments)
		if e != nil {
			return nil, nil, model.ErrArgument
		}
		r, result, e := svc.ExecuteSkillTool(ctx, mcpSkillActor(ctx), a.RunID, skill.ToolRequest{
			Name: a.Request.Name, Arguments: args, ExpectedVersion: a.Request.ExpectedVersion, IdempotencyKey: a.Request.IdempotencyKey,
		})
		if e != nil {
			if errors.Is(e, model.ErrForbidden) || errors.Is(e, model.ErrNotFound) {
				return nil, nil, e
			}
			compactRun, runCounts := compactRunForToolResponse(r)
			out := map[string]any{"run": compactRun, "run_counts": runCounts, "result": result}
			if r.RecoveryHint != "" {
				return nil, out, fmt.Errorf("%w | recovery_hint: %s", e, r.RecoveryHint)
			}
			return nil, out, e
		}
		compactRun, runCounts := compactRunForToolResponse(r)
		out := map[string]any{"run": compactRun, "run_counts": runCounts, "result": result}
		if a.Request.Name == "artifacts.get" {
			type artifactItem struct {
				Artifact skill.Artifact `json:"artifact"`
				Base64   string         `json:"base64"`
			}
			var payload struct {
				artifactItem
				Items []artifactItem `json:"items"`
			}
			if json.Unmarshal(result, &payload) != nil {
				return nil, nil, model.ErrInvalidState
			}
			single := payload.Artifact.ID != ""
			if single {
				if payload.Artifact.Kind != "frame" {
					return nil, out, nil // Transcript JSON stays base64 encoded.
				}
				payload.Items = []artifactItem{payload.artifactItem}
			}
			if len(payload.Items) == 0 {
				return nil, nil, model.ErrInvalidState
			}
			// Reserve the first block for metadata. Image bytes only travel in native blocks.
			content := make([]mcp.Content, 1, 1+len(payload.Items))
			metaItems := make([]map[string]any, 0, len(payload.Items))
			for _, item := range payload.Items {
				if item.Artifact.ID == "" || item.Artifact.Kind != "frame" {
					return nil, nil, model.ErrInvalidState
				}
				data, err := base64.StdEncoding.DecodeString(item.Base64)
				mime := http.DetectContentType(data)
				if err != nil || (mime != "image/jpeg" && mime != "image/png") {
					return nil, nil, model.ErrInvalidState
				}
				metaItems = append(metaItems, map[string]any{"artifact": item.Artifact, "mime_type": mime})
				content = append(content, &mcp.ImageContent{Data: data, MIMEType: mime})
			}
			if single {
				out["result"] = metaItems[0]
			} else {
				out["result"] = map[string]any{"items": metaItems}
			}
			text, err := json.Marshal(out)
			if err != nil {
				return nil, nil, err
			}
			content[0] = &mcp.TextContent{Text: string(text)}
			return &mcp.CallToolResult{Content: content}, out, nil
		}
		return nil, out, nil
	})
}

// compactRunForToolResponse strips unbounded per-step growth fields (historical
// frames, frame PNG artifact entries, summary body, and raw code candidates)
// from skill_runs.tool responses so long Agent runs stay constant-size per step.
// Core state, budget, plan, inspection, and non-frame delivery artifacts remain
// intact; full history is always available via skill_runs.get / artifacts.list.
func compactRunForToolResponse(r skill.Run) (skill.Run, map[string]int) {
	totalFrames := len(r.Frames)
	totalArtifacts := len(r.Artifacts)
	keptArtifacts := make([]skill.Artifact, 0, min(len(r.Artifacts), 8))
	omittedFrames := 0
	for _, a := range r.Artifacts {
		if a.Kind == "frame" {
			omittedFrames++
			continue
		}
		keptArtifacts = append(keptArtifacts, a)
	}
	r.Frames = []skill.Frame{}
	r.Artifacts = keptArtifacts
	r.Summary = nil
	r.CodeCandidates = nil
	counts := map[string]int{
		"frames":                  totalFrames,
		"artifacts":               totalArtifacts,
		"frame_artifacts_omitted": omittedFrames,
	}
	return r, counts
}
