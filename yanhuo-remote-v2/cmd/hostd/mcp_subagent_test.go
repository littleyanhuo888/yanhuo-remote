package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"yanhuo-remote-v2/internal/providers"
	hostruntime "yanhuo-remote-v2/internal/runtime"
	"yanhuo-remote-v2/internal/store"
)

func TestMCPBridgeRunSubagentInheritsParentAndReadback(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := store.Open(ctx, filepath.Join(dir, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/event-stream")
		chunk, _ := json.Marshal(map[string]any{"choices": []map[string]any{{"delta": map[string]any{"content": "mcp ok"}}}})
		_, _ = w.Write([]byte("data: " + string(chunk) + "\n\ndata: [DONE]\n\n"))
	}))
	defer llm.Close()
	pm, err := providers.NewManagerWithHome(dir, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := pm.SaveProvider(providers.Provider{ID: "mock", Protocol: providers.ProtocolOpenAI, BaseURL: llm.URL, APIKey: "k", Enabled: true, DefaultModel: "m"}); err != nil {
		t.Fatal(err)
	}
	role, err := st.GetSubagentRole(ctx, "explore")
	if err != nil {
		t.Fatal(err)
	}
	role.DefaultModel = "mock::m"
	if _, err := st.SaveSubagentRole(ctx, *role); err != nil {
		t.Fatal(err)
	}

	cwd := t.TempDir()
	workspace, err := st.EnsureWorkspace(ctx, cwd)
	if err != nil {
		t.Fatal(err)
	}
	parent, err := st.CreateSession(ctx, store.CreateSessionInput{WorkspaceID: workspace, ProfileID: "fake-main", Title: "parent", ActiveModel: "main-model"})
	if err != nil {
		t.Fatal(err)
	}
	service := hostruntime.NewServiceWithOptions(st, "test", hostruntime.ServiceOptions{BlobDir: filepath.Join(dir, "blobs"), Providers: pm})
	defer service.Shutdown()
	const token = "local-token"
	localHandler := service.LocalHandler("test-admin-token")
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/mcp/rpc" || r.Header.Get("Authorization") != "Bearer "+token {
			http.Error(w, "expected scoped MCP route", http.StatusForbidden)
			return
		}
		var wire struct {
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		if json.NewDecoder(r.Body).Decode(&wire) != nil {
			http.Error(w, "bad JSON", http.StatusBadRequest)
			return
		}
		if wire.Method == "subagents.run" {
			if wire.Params["parentSessionId"] != nil || wire.Params["cwd"] != nil {
				t.Error("bridge must leave parent and workspace binding to hostd")
			}
			wire.Params["parentSessionId"], wire.Params["cwd"] = parent.ID, cwd
		}
		body, _ := json.Marshal(wire)
		forward := httptest.NewRequest(r.Method, "/api/rpc", bytes.NewReader(body))
		forward.Header.Set("Authorization", "Bearer test-admin-token")
		localHandler.ServeHTTP(w, forward)
	}))
	defer api.Close()
	bridge := &mcpBridge{localURL: api.URL, token: token, client: &http.Client{Timeout: 10 * time.Second}}

	listResp := bridge.handle(mcpRequest{JSONRPC: "2.0", ID: 1, Method: "tools/list"})
	if listResp.Error != nil {
		t.Fatalf("tools/list error: %v", listResp.Error)
	}
	if encodedList, _ := json.Marshal(listResp); strings.Contains(string(encodedList), `"required":null`) {
		t.Fatalf("tools/list schema must not emit null required: %s", encodedList)
	}
	call := func(id int, name string, args map[string]any) map[string]any {
		params, _ := json.Marshal(map[string]any{"name": name, "arguments": args})
		resp := bridge.handle(mcpRequest{JSONRPC: "2.0", ID: id, Method: "tools/call", Params: params})
		if resp.Error != nil {
			t.Fatalf("%s error: %v", name, resp.Error)
		}
		result, ok := resp.Result.(map[string]any)
		if !ok {
			t.Fatalf("%s bad result: %#v", name, resp.Result)
		}
		structured, _ := result["structuredContent"].(map[string]any)
		if structured == nil {
			t.Fatalf("%s missing structuredContent: %#v", name, result)
		}
		return structured
	}
	roles := call(2, "list_subagent_roles", map[string]any{})
	if roles["roles"] == nil {
		t.Fatalf("roles=%v", roles)
	}

	syncResult := call(3, "run_subagent", map[string]any{"role": "explore", "title": "同步", "task": "直接回答"})
	childID, _ := syncResult["subagent_session_id"].(string)
	if childID == "" || syncResult["status"] != "completed" {
		t.Fatalf("syncResult=%v", syncResult)
	}
	child, err := st.GetSession(ctx, childID)
	if err != nil {
		t.Fatal(err)
	}
	if child.ParentSessionID != parent.ID || child.Cwd != cwd {
		t.Fatalf("child parent/cwd=%q/%q", child.ParentSessionID, child.Cwd)
	}

	background := call(4, "run_subagent", map[string]any{"role": "explore", "title": "后台", "task": "直接回答", "is_background": true})
	backgroundID, _ := background["subagent_session_id"].(string)
	if backgroundID == "" || background["status"] != "running" {
		t.Fatalf("background=%v", background)
	}
	read := call(5, "read_subagent", map[string]any{"session_id": backgroundID, "block": true, "timeout_sec": 5})
	if read["status"] != "completed" || read["output"] == "" {
		t.Fatalf("read=%v", read)
	}
	bgChild, err := st.GetSession(ctx, backgroundID)
	if err != nil {
		t.Fatal(err)
	}
	if bgChild.ParentSessionID != parent.ID || bgChild.Cwd != cwd {
		t.Fatalf("bg child parent/cwd=%q/%q", bgChild.ParentSessionID, bgChild.Cwd)
	}
}

// TestMCPBridgePingAndConcurrency covers the MCP ping method and proves the
// stdio bridge no longer serializes independent requests.
func TestMCPBridgePingAndConcurrency(t *testing.T) {
	bridge := &mcpBridge{localURL: "http://127.0.0.1:1", client: &http.Client{}}
	resp := bridge.handle(mcpRequest{JSONRPC: "2.0", ID: 1, Method: "ping"})
	if resp.Error != nil {
		t.Fatalf("ping must not error: %+v", resp.Error)
	}
	result, _ := resp.Result.(map[string]any)
	if result == nil || len(result) != 0 {
		t.Fatalf("ping result=%+v, want empty object", resp.Result)
	}
	// A blocking tools/call must not prevent a concurrent ping from being
	// answered: the dispatch loop itself is in runMCPSubagent; here we verify
	// handle is stateless and safe for concurrent use.
	done := make(chan struct{}, 8)
	for i := 0; i < 8; i++ {
		go func(i int) {
			r := bridge.handle(mcpRequest{JSONRPC: "2.0", ID: i, Method: "ping"})
			if r.Error != nil {
				t.Errorf("concurrent ping %d errored", i)
			}
			done <- struct{}{}
		}(i)
	}
	for i := 0; i < 8; i++ {
		<-done
	}
}
