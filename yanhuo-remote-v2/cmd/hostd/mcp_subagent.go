package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

type mcpRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type mcpResponse struct {
	JSONRPC string `json:"jsonrpc"`
	ID      any    `json:"id,omitempty"`
	Result  any    `json:"result,omitempty"`
	Error   any    `json:"error,omitempty"`
}

func runMCPSubagent(args []string) {
	fs := flag.NewFlagSet("mcp-subagent", flag.ExitOnError)
	localURL := fs.String("local", "http://127.0.0.1:4880", "hostd local URL")
	_ = fs.Parse(args)
	bridge := &mcpBridge{localURL: strings.TrimRight(*localURL, "/"), token: os.Getenv("YH_SUBAGENT_TOKEN"), client: &http.Client{Timeout: 10 * time.Minute}}
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	// Requests are dispatched concurrently: a foreground run_subagent or a
	// blocking read_subagent must not starve parallel MCP requests behind it.
	// stdout writes are serialized through writeMu because MCP responses may
	// complete in any order but each frame must stay intact.
	var writeMu sync.Mutex
	writeResponse := func(resp mcpResponse) {
		data, _ := json.Marshal(resp)
		writeMu.Lock()
		defer writeMu.Unlock()
		_, _ = os.Stdout.Write(data)
		_, _ = os.Stdout.Write([]byte("\n"))
	}
	var wg sync.WaitGroup
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req mcpRequest
		if json.Unmarshal([]byte(line), &req) != nil {
			continue
		}
		if req.ID == nil {
			continue
		}
		wg.Add(1)
		go func(req mcpRequest) {
			defer wg.Done()
			writeResponse(bridge.handle(req))
		}(req)
	}
	wg.Wait()
}

type mcpBridge struct {
	localURL string
	token    string
	client   *http.Client
}

func (b *mcpBridge) handle(req mcpRequest) mcpResponse {
	switch req.Method {
	case "initialize":
		return mcpResponse{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{"protocolVersion": "2024-11-05", "capabilities": map[string]any{"tools": map[string]any{}}, "serverInfo": map[string]any{"name": "yanhuo-subagent", "version": "0.1.0"}}}
	case "ping":
		return mcpResponse{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{}}
	case "tools/list":
		return mcpResponse{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{"tools": mcpToolList()}}
	case "tools/call":
		var params struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		}
		if json.Unmarshal(req.Params, &params) != nil {
			return mcpError(req.ID, -32602, "invalid tools/call params")
		}
		result, err := b.callTool(params.Name, params.Arguments)
		if err != nil {
			text, _ := json.Marshal(map[string]any{"error": err.Error()})
			return mcpResponse{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{"content": []map[string]any{{"type": "text", "text": string(text)}}, "isError": true}}
		}
		text, _ := json.Marshal(result)
		return mcpResponse{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{"content": []map[string]any{{"type": "text", "text": string(text)}}, "structuredContent": result}}
	default:
		return mcpError(req.ID, -32601, "method not found")
	}
}

func mcpError(id any, code int, message string) mcpResponse {
	return mcpResponse{JSONRPC: "2.0", ID: id, Error: map[string]any{"code": code, "message": message}}
}

func schema(properties map[string]any, required ...string) map[string]any {
	if required == nil {
		required = []string{}
	}
	return map[string]any{"type": "object", "properties": properties, "required": required}
}
func strSchema(description string) map[string]any {
	return map[string]any{"type": "string", "description": description}
}
func boolSchema(description string) map[string]any {
	return map[string]any{"type": "boolean", "description": description}
}
func intSchema(description string) map[string]any {
	return map[string]any{"type": "integer", "description": description}
}

func mcpToolList() []map[string]any {
	return []map[string]any{
		{"name": "list_subagent_roles", "description": "List enabled subagent roles and their independent default models.", "inputSchema": schema(map[string]any{})},
		{"name": "run_subagent", "description": "Run a task in an independent subagent role. Use is_background=true for parallel background work.", "inputSchema": schema(map[string]any{"role": strSchema("role id such as explore, coder, reviewer"), "title": strSchema("short task title"), "task": strSchema("complete task instructions"), "model": strSchema("optional <providerId>::<modelId>"), "is_background": boolSchema("start without waiting"), "resume_session_id": strSchema("existing subagent session to continue")}, "role", "title", "task")},
		{"name": "read_subagent", "description": "Read or wait for a background subagent result.", "inputSchema": schema(map[string]any{"session_id": strSchema("subagent session id"), "block": boolSchema("wait for completion"), "timeout_sec": intSchema("maximum wait seconds")}, "session_id")},
	}
}

func (b *mcpBridge) rpc(method string, params any) (map[string]any, error) {
	payload, _ := json.Marshal(map[string]any{"method": method, "params": params})
	req, err := http.NewRequest(http.MethodPost, b.localURL+"/api/mcp/rpc", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("content-type", "application/json")
	if b.token != "" {
		req.Header.Set("authorization", "Bearer "+b.token)
	}
	resp, err := b.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("hostd %s failed: %s", method, strings.TrimSpace(string(body)))
	}
	var out map[string]any
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (b *mcpBridge) callTool(name string, args map[string]any) (any, error) {
	switch name {
	case "list_subagent_roles":
		result, err := b.rpc("subagents.roles.list", map[string]any{})
		if err != nil {
			return nil, err
		}
		roles, _ := result["roles"].([]any)
		compact := []map[string]any{}
		for _, item := range roles {
			role, _ := item.(map[string]any)
			if enabled, _ := role["enabled"].(bool); !enabled {
				continue
			}
			compact = append(compact, map[string]any{"id": role["id"], "name": role["name"], "description": role["description"], "toolPolicy": role["toolPolicy"], "defaultModel": role["defaultModel"]})
		}
		return map[string]any{"roles": compact, "fallbackDefaultModel": result["fallbackDefaultModel"], "availableModels": result["availableModels"]}, nil
	case "run_subagent":
		params := map[string]any{
			"role":              args["role"],
			"title":             args["title"],
			"task":              args["task"],
			"model":             args["model"],
			"is_background":     args["is_background"],
			"resume_session_id": args["resume_session_id"],
		}
		return b.rpc("subagents.run", params)
	case "read_subagent":
		return b.rpc("subagents.read", map[string]any{"session_id": args["session_id"], "block": args["block"], "timeout_sec": args["timeout_sec"]})
	default:
		return nil, fmt.Errorf("unknown tool %q", name)
	}
}
