package mcpserver

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"

	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/model"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/project"
	"github.com/KiriuKazurei/Video-A-Cut/control-plane/internal/service"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type projectResourceArgs struct {
	ProjectID  string `json:"project_id"`
	ResourceID string `json:"resource_id"`
}
type scriptSaveArgs struct {
	ProjectID        string                  `json:"project_id"`
	ResourceID       string                  `json:"resource_id"`
	ExpectedVersion  int                     `json:"expected_version"`
	VisibleSetSHA    string                  `json:"visible_set_sha"`
	Title            string                  `json:"title,omitempty"`
	Body             string                  `json:"body"`
	SequenceID       string                  `json:"sequence_id,omitempty"`
	References       []project.Reference     `json:"references,omitempty"`
	Segments         []service.ScriptSegment `json:"segments,omitempty"`
	TTSEnabled       bool                    `json:"tts_enabled,omitempty"`
	SubtitlesEnabled bool                    `json:"subtitles_enabled,omitempty"`
}

func addProjectResources(server *mcp.Server, svc *service.Service) {
	mcp.AddTool(server, &mcp.Tool{Name: "resources.list", Description: "List all imported resources of the currently open AVP project. No visibility confirmation is required. Includes video, audio, images, subtitles, documents and scripts."}, func(ctx context.Context, _ *mcp.CallToolRequest, a struct {
		ProjectID string `json:"project_id"`
	}) (*mcp.CallToolResult, map[string]any, error) {
		resources, err := svc.ProjectResources(a.ProjectID)
		if err != nil {
			return nil, nil, toolError(err)
		}
		out := []project.Resource{}
		for _, r := range resources {
			if r.Removed {
				continue
			}
			r.Source.OriginalPath, r.Source.RelativePath = "", ""
			if format, ok := r.Metadata["format"].(map[string]any); ok {
				delete(format, "filename")
			}
			out = append(out, r)
		}
		return nil, map[string]any{"project_id": a.ProjectID, "resources": out}, nil
	})
	mcp.AddTool(server, &mcp.Tool{Name: "resources.read", Description: "Read a current-project text, subtitle or script resource, or receive an imported image as native image content. For video/audio use the media tools in a Skill run. Never accepts filesystem paths."}, func(ctx context.Context, _ *mcp.CallToolRequest, a projectResourceArgs) (*mcp.CallToolResult, map[string]any, error) {
		r, err := svc.ProjectResource(a.ProjectID, a.ResourceID)
		if err != nil {
			return nil, nil, toolError(err)
		}
		if r.Removed {
			return nil, nil, toolError(model.ErrNotFound)
		}
		out := map[string]any{"project_id": a.ProjectID, "resource_id": r.ID, "kind": r.Kind, "name": r.Name}
		if r.Kind == "script" {
			view, err := svc.GetScriptWorkbench(ctx, r.ScriptID)
			if err != nil {
				return nil, nil, toolError(err)
			}
			out["script"] = view
			return nil, out, nil
		}
		if r.Kind != "document" && r.Kind != "subtitle" && r.Kind != "image" {
			return nil, nil, toolError(model.ErrArgument)
		}
		path, err := svc.ProjectResourcePath(a.ProjectID, a.ResourceID, false)
		if err != nil {
			return nil, nil, toolError(err)
		}
		f, err := os.Open(path)
		if err != nil {
			if os.IsNotExist(err) {
				return nil, nil, toolError(model.ErrNotFound)
			}
			return nil, nil, toolError(err)
		}
		defer f.Close()
		raw, err := io.ReadAll(io.LimitReader(f, 8<<20+1))
		if err != nil {
			return nil, nil, toolError(err)
		}
		if len(raw) > 8<<20 {
			return nil, nil, toolError(model.ErrArgument)
		}
		if r.Kind == "image" {
			mime := http.DetectContentType(raw)
			if mime != "image/png" && mime != "image/jpeg" && mime != "image/webp" && mime != "image/gif" {
				proxy, e := svc.CreateResourcePreview(ctx, a.ProjectID, a.ResourceID)
				if e != nil {
					return nil, nil, toolError(e)
				}
				raw, e = os.ReadFile(proxy)
				if e != nil {
					if os.IsNotExist(e) {
						return nil, nil, toolError(model.ErrNotFound)
					}
					return nil, nil, toolError(e)
				}
				if len(raw) > 8<<20 {
					return nil, nil, toolError(model.ErrArgument)
				}
				mime = "image/png"
			}
			metadata, _ := json.Marshal(out)
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: string(metadata)}, &mcp.ImageContent{Data: raw, MIMEType: mime}}}, out, nil
		}
		out["text"] = string(raw)
		return nil, out, nil
	})
	mcp.AddTool(server, &mcp.Tool{Name: "scripts.save", Description: "Save updated draft content to an existing script resource of the currently open AVP project. Requires expected_version (from resources.read) and visible_set_sha. Never accepts filesystem paths or arbitrary script IDs."}, func(ctx context.Context, _ *mcp.CallToolRequest, a scriptSaveArgs) (*mcp.CallToolResult, map[string]any, error) {
		r, err := svc.ProjectResource(a.ProjectID, a.ResourceID)
		if err != nil {
			return nil, nil, toolError(err)
		}
		if r.Removed || r.Kind != "script" || r.ScriptID == "" {
			return nil, nil, toolError(model.ErrArgument)
		}
		view, err := svc.SaveScriptWorkbench(ctx, mcpSkillActor(ctx), r.ScriptID, service.SaveScriptRequest{
			ExpectedVersion:  a.ExpectedVersion,
			VisibleSetSHA:    a.VisibleSetSHA,
			Title:            a.Title,
			Body:             a.Body,
			SequenceID:       a.SequenceID,
			References:       a.References,
			Segments:         a.Segments,
			TTSEnabled:       a.TTSEnabled,
			SubtitlesEnabled: a.SubtitlesEnabled,
			AllowWebResearch: false,
		})
		if err != nil {
			return nil, nil, toolError(err)
		}
		return nil, map[string]any{"project_id": a.ProjectID, "resource_id": r.ID, "script": view}, nil
	})
}
