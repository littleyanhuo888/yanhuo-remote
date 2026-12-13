package runtime

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"sync"
	"yanhuo-remote-v2/internal/drivers/acp"
	"yanhuo-remote-v2/internal/protocol"
	"yanhuo-remote-v2/internal/providers"
	"yanhuo-remote-v2/internal/store"
	"yanhuo-remote-v2/internal/subagent"
	"yanhuo-remote-v2/internal/supervisor"
)

// subagentFixture wires a store, a providers manager with one keyed mock
// gateway, and a service, the same way hostd does in production.
func subagentFixture(t *testing.T) (*store.Store, *Service, *subagent.Engine) {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()
	st, err := store.Open(ctx, filepath.Join(dir, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	pm, err := providers.NewManagerWithHome(dir, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := pm.SaveProvider(providers.Provider{
		ID:           "mock",
		Protocol:     providers.ProtocolOpenAI,
		BaseURL:      "http://127.0.0.1:1",
		APIKey:       "k",
		Enabled:      true,
		DefaultModel: "m",
		Models:       []providers.Model{{ID: "m"}},
	}); err != nil {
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
	service := NewServiceWithOptions(st, "test", ServiceOptions{BlobDir: filepath.Join(dir, "blobs"), Providers: pm})
	t.Cleanup(service.Shutdown)
	return st, service, service.rt.Subagents()
}

func runParams(kv map[string]any) json.RawMessage {
	raw, _ := json.Marshal(kv)
	return raw
}

func TestSubagentResumeRoleChangeRejected(t *testing.T) {
	ctx := context.Background()
	st, service, engine := subagentFixture(t)

	cwd := t.TempDir()
	sess, err := engine.CreateSession(ctx, "explore", cwd, "child", "", "")
	if err != nil {
		t.Fatal(err)
	}
	_ = st

	// Resuming with the same role (or none) passes validation and reaches the
	// run path; a different role must be rejected explicitly.
	_, _, rpcErr := service.dispatchSubagentRPC(ctx, "subagents.run", runParams(map[string]any{
		"task":              "continue",
		"role":              "coder",
		"resume_session_id": sess.ID,
	}))
	if rpcErr == nil || !strings.Contains(rpcErr.Message, "role") {
		t.Fatalf("resume with a different role must be rejected, got %v", rpcErr)
	}
}

func TestSubagentExplicitModelValidated(t *testing.T) {
	ctx := context.Background()
	_, service, engine := subagentFixture(t)
	cwd := t.TempDir()

	// New sessions: models outside the provider catalog, unknown providers,
	// and malformed refs are all rejected before anything is persisted.
	for _, model := range []string{"mock::other", "ghost::m", "no-scope"} {
		if _, err := engine.CreateSession(ctx, "explore", cwd, "child", "", model); err == nil {
			t.Errorf("model %q must be rejected for new sessions", model)
		}
	}
	if _, err := engine.CreateSession(ctx, "explore", cwd, "child", "", "mock::m"); err != nil {
		t.Errorf("catalogued model must pass validation: %v", err)
	}

	// Resume path: the same validation applies before the config is written.
	sess, err := engine.CreateSession(ctx, "explore", cwd, "child", "", "")
	if err != nil {
		t.Fatal(err)
	}
	_, _, rpcErr := service.dispatchSubagentRPC(ctx, "subagents.run", runParams(map[string]any{
		"task":              "continue",
		"model":             "ghost::m",
		"resume_session_id": sess.ID,
	}))
	if rpcErr == nil || !strings.Contains(rpcErr.Message, "provider") {
		t.Fatalf("resume with an unavailable model must be rejected, got %v", rpcErr)
	}
}

// hangingLLM serves SSE headers and one partial chunk, then stalls until the
// client goes away — the shape of a stream that never finishes on its own.
func hangingLLM(t *testing.T) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		<-r.Context().Done()
	}))
	t.Cleanup(server.Close)
	return server
}

func TestSubagentForegroundWaitDoesNotBlockCancel(t *testing.T) {
	ctx := context.Background()
	st, service, engine := subagentFixture(t)
	llm := hangingLLM(t)
	pm := service.rt.Providers()
	provider, _ := pm.Provider("mock")
	provider.BaseURL = llm.URL
	if err := pm.SaveProvider(provider); err != nil {
		t.Fatal(err)
	}
	cwd := t.TempDir()

	// Foreground run through the real dispatch path, blocking in engine.Wait.
	runDone := make(chan *protocol.RPCError, 1)
	go func() {
		_, _, rpcErr := service.dispatchSubagentRPC(ctx, "subagents.run", runParams(map[string]any{
			"task":      "work",
			"role":      "explore",
			"cwd":       cwd,
			"commandId": "run-1",
		}))
		runDone <- rpcErr
	}()

	// Discover the child session once startSubagent persists it.
	var childID string
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		sessions, _ := st.ListSessions(ctx, store.ListSessionsFilter{Limit: 50})
		for _, sess := range sessions {
			if strings.HasPrefix(sess.ProfileID, subagent.ProfilePrefix) && sess.Cwd == cwd {
				childID = sess.ID
			}
		}
		if childID != "" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if childID == "" {
		t.Fatal("subagent session never appeared")
	}

	// Unrelated dedupe commands must not block behind the foreground wait.
	call := func(method, params string) protocol.RPCResponse {
		return service.HandleRPC(ctx, protocol.RPCRequest{ID: method, Method: method, Params: json.RawMessage(params)})
	}
	start := time.Now()
	cancelResp := call("turns.cancel", `{"sessionId":"`+childID+`","commandId":"cancel-1"}`)
	approvalResp := call("approvals.respond", `{"sessionId":"`+childID+`","requestId":"nope","optionId":"allow","commandId":"appr-1"}`)
	elapsed := time.Since(start)
	if elapsed > time.Second {
		t.Fatalf("cancel/approval blocked behind the foreground run for %v", elapsed)
	}
	if cancelResp.Error != nil {
		t.Logf("turns.cancel returned %v (acceptable: run may already be gone)", cancelResp.Error)
	}
	if approvalResp.Error != nil {
		t.Logf("approvals.respond returned %v (acceptable: no pending approval)", approvalResp.Error)
	}

	// The cancel above should end the run; fall back to the engine if it raced.
	_ = engine.Cancel(childID)
	select {
	case <-runDone:
	case <-time.After(3 * time.Second):
		t.Fatal("foreground run did not finish after cancellation")
	}
}

func TestSubagentPromptRejectsRichContent(t *testing.T) {
	ctx := context.Background()
	_, service, engine := subagentFixture(t)
	sess, err := engine.CreateSession(ctx, "explore", t.TempDir(), "rich-content-child", "", "")
	if err != nil {
		t.Fatal(err)
	}
	_, rpcErr := service.dispatch(ctx, "sessions.prompt", runParams(map[string]any{
		"sessionId": sess.ID,
		"prompt":    "look at this",
		"content": []map[string]any{{
			"type":     "image",
			"mimeType": "image/png",
			"data":     "aGVsbG8",
		}},
	}))
	if rpcErr == nil || rpcErr.Code != "bad_params" || !strings.Contains(rpcErr.Message, "text prompts only") {
		t.Fatalf("rich content for a text-only subagent must be rejected explicitly, got %v", rpcErr)
	}
}

func TestSubagentRunTimeoutMarksTurnFailed(t *testing.T) {
	t.Setenv("YH_SUBAGENT_RUN_TIMEOUT", "200ms")
	ctx := context.Background()
	_, service, engine := subagentFixture(t)
	llm := hangingLLM(t)
	pm := service.rt.Providers()
	provider, _ := pm.Provider("mock")
	provider.BaseURL = llm.URL
	if err := pm.SaveProvider(provider); err != nil {
		t.Fatal(err)
	}
	sess, err := engine.CreateSession(ctx, "explore", t.TempDir(), "timeout-child", "", "")
	if err != nil {
		t.Fatal(err)
	}
	waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	result, err := engine.PromptAndWait(waitCtx, sess.ID, "work")
	if err != nil {
		t.Fatal(err)
	}
	if result.Status != store.TurnStatusFailed || result.Error != "timeout" {
		t.Fatalf("timeout must surface as failed/timeout, got %s/%q", result.Status, result.Error)
	}

	// A manual cancel on a second session must stay a cancellation.
	sess2, err := engine.CreateSession(ctx, "explore", t.TempDir(), "cancel-child", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if err := engine.Prompt(ctx, sess2.ID, "work"); err != nil {
		t.Fatal(err)
	}
	// Grab the wait reference before cancelling so the finished-run cleanup
	// cannot race us into ErrNotRunning.
	type waitOutcome struct {
		result *subagent.RunResult
		err    error
	}
	outcome := make(chan waitOutcome, 1)
	go func() {
		result, err := engine.Wait(waitCtx, sess2.ID)
		outcome <- waitOutcome{result, err}
	}()
	deadline2 := time.Now().Add(time.Second)
	for time.Now().Before(deadline2) {
		if err := engine.Cancel(sess2.ID); err == nil {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	select {
	case out := <-outcome:
		if out.err != nil {
			t.Fatal(out.err)
		}
		if out.result.Status != store.TurnStatusCancelled || out.result.Error != "cancelled" {
			t.Fatalf("manual cancel must surface as cancelled/cancelled, got %s/%q", out.result.Status, out.result.Error)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("cancelled run never finished")
	}
}

func TestSubagentMCPReadRejectsCrossParentSession(t *testing.T) {
	ctx := context.Background()
	_, service, engine := subagentFixture(t)
	cwd := t.TempDir()

	// Two parents in the same workspace, each with one child subagent.
	childA, err := engine.CreateSession(ctx, "explore", cwd, "child-of-a", "parent-a", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := engine.CreateSession(ctx, "explore", cwd, "child-of-b", "parent-b", ""); err != nil {
		t.Fatal(err)
	}

	// Parent B's lease may not read parent A's child session.
	procB := &sessionProc{sessionID: "parent-b", cwd: cwd}
	const tokenB = "lease-token-b"
	service.rt.mcpLeases.Store(tokenB, procB)
	defer service.rt.mcpLeases.Delete(tokenB)

	body, _ := json.Marshal(map[string]any{
		"method": "subagents.read",
		"params": map[string]any{"session_id": childA.ID},
	})
	req := httptest.NewRequest(http.MethodPost, "/api/mcp/rpc", strings.NewReader(string(body)))
	req.RemoteAddr = "127.0.0.1:4321"
	req.Header.Set("Authorization", "Bearer "+tokenB)
	recorder := httptest.NewRecorder()
	service.handleSubagentMCP(recorder, req)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("cross-parent read must be rejected with 404, got %d (%s)", recorder.Code, recorder.Body.String())
	}

	// The genuine parent lease reads its own child.
	procA := &sessionProc{sessionID: "parent-a", cwd: cwd}
	const tokenA = "lease-token-a"
	service.rt.mcpLeases.Store(tokenA, procA)
	defer service.rt.mcpLeases.Delete(tokenA)
	req2 := httptest.NewRequest(http.MethodPost, "/api/mcp/rpc", strings.NewReader(string(body)))
	req2.RemoteAddr = "127.0.0.1:4321"
	req2.Header.Set("Authorization", "Bearer "+tokenA)
	recorder2 := httptest.NewRecorder()
	service.handleSubagentMCP(recorder2, req2)
	if recorder2.Code == http.StatusNotFound {
		t.Error("the owning parent must read its own subagent session")
	}

	// No lease at all is unauthorized.
	req3 := httptest.NewRequest(http.MethodPost, "/api/mcp/rpc", strings.NewReader(string(body)))
	req3.RemoteAddr = "127.0.0.1:4321"
	req3.Header.Set("Authorization", "Bearer wrong-token")
	recorder3 := httptest.NewRecorder()
	service.handleSubagentMCP(recorder3, req3)
	if recorder3.Code != http.StatusUnauthorized {
		t.Fatalf("unknown lease must be 401, got %d", recorder3.Code)
	}
}

func TestSubagentRPCUsesIndependentModelAndParentChildJournal(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := store.Open(ctx, filepath.Join(dir, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// The mock gateway answers one SSE chunk and finishes.
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/event-stream")
		chunk, _ := json.Marshal(map[string]any{"choices": []map[string]any{{"delta": map[string]any{"content": "subagent reply"}}}})
		_, _ = w.Write([]byte("data: " + string(chunk) + "\n\ndata: [DONE]\n\n"))
	}))
	defer llm.Close()
	pm, err := providers.NewManagerWithHome(dir, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := pm.SaveProvider(providers.Provider{ID: "mock", Protocol: providers.ProtocolOpenAI, BaseURL: llm.URL, APIKey: "k", Enabled: true, DefaultModel: "m", Models: []providers.Model{{ID: "m"}}}); err != nil {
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

	var mu sync.Mutex
	var fake *fakeACPCommand
	factory := acp.CommandFactoryFunc(func(ctx context.Context, spec acp.CommandSpec) (acp.Command, error) {
		command := newFakeACPCommand()
		mu.Lock()
		fake = command
		mu.Unlock()
		return command, nil
	})
	lister := func(context.Context) []supervisor.AgentStatus {
		return []supervisor.AgentStatus{{ID: "fake", Installed: true, Launchable: true, ACPCommand: []string{"fake"}}}
	}
	svc := NewServiceWithOptions(st, "test", ServiceOptions{
		BlobDir:     filepath.Join(dir, "blobs"),
		Factory:     factory,
		AgentLister: lister,
		Providers:   pm,
		MCPBridge:   &MCPBridgeOptions{Command: "yh-mcp", LocalURL: "http://127.0.0.1:9"},
	})
	defer svc.Shutdown()

	cwd := t.TempDir()
	created := svc.HandleRPC(ctx, protocol.RPCRequest{ID: "c", Method: "sessions.create", Params: json.RawMessage(`{"profileId":"fake","cwd":` + strconvQuote(cwd) + `}`)})
	if created.Error != nil {
		t.Fatalf("create: %+v", created.Error)
	}
	var parent store.Session
	if err := json.Unmarshal(created.Result, &parent); err != nil {
		t.Fatal(err)
	}

	// Trigger the ACP process so session/new carries the injected MCP servers.
	go svc.HandleRPC(ctx, protocol.RPCRequest{ID: "p", Method: "sessions.prompt", Params: json.RawMessage(`{"sessionId":"` + parent.ID + `","prompt":"hi","commandId":"p-1"}`)})

	// The injected yanhuo-subagent server must carry a YH_SUBAGENT_TOKEN lease.
	var token string
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && token == "" {
		mu.Lock()
		current := fake
		mu.Unlock()
		if current != nil {
			current.mu.Lock()
			servers := append([]any(nil), current.mcpServers...)
			current.mu.Unlock()
			for _, entry := range servers {
				server, _ := entry.(map[string]any)
				if server["name"] != "yanhuo-subagent" {
					continue
				}
				envList, _ := server["env"].([]any)
				for _, envEntry := range envList {
					kv, _ := envEntry.(map[string]any)
					if kv["name"] == "YH_SUBAGENT_TOKEN" {
						token, _ = kv["value"].(string)
					}
				}
			}
		}
		if token == "" {
			time.Sleep(15 * time.Millisecond)
		}
	}
	if token == "" {
		t.Fatal("yanhuo-subagent MCP server with YH_SUBAGENT_TOKEN was never injected")
	}

	mcpCall := func(bearer, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/api/mcp/rpc", strings.NewReader(body))
		req.RemoteAddr = "127.0.0.1:4321"
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		recorder := httptest.NewRecorder()
		svc.handleSubagentMCP(recorder, req)
		return recorder
	}

	// Permission boundary: no token and foreign tokens are rejected.
	if rec := mcpCall("", `{"method":"subagents.run","params":{"task":"x","role":"explore"}}`); rec.Code != http.StatusUnauthorized {
		t.Fatalf("missing lease must be 401, got %d", rec.Code)
	}
	if rec := mcpCall("foreign-token", `{"method":"subagents.run","params":{"task":"x","role":"explore"}}`); rec.Code != http.StatusUnauthorized {
		t.Fatalf("foreign lease must be 401, got %d", rec.Code)
	}
	if rec := mcpCall(token, `{"method":"sessions.delete","params":{}}`); rec.Code != http.StatusForbidden {
		t.Fatalf("out-of-scope method must be 403, got %d", rec.Code)
	}

	// A run through the lease inherits the parent and resolves its own model.
	rec := mcpCall(token, `{"method":"subagents.run","params":{"task":"inspect the repo","role":"explore"}}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("scoped run failed: %d %s", rec.Code, rec.Body.String())
	}
	var runResult map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &runResult); err != nil {
		t.Fatal(err)
	}
	childID, _ := runResult["subagent_session_id"].(string)
	if childID == "" {
		t.Fatalf("run result misses subagent_session_id: %v", runResult)
	}
	if model, _ := runResult["model"].(string); model != "mock::m" {
		t.Fatalf("subagent must resolve its own role model mock::m, got %q", model)
	}
	if output, _ := runResult["output"].(string); !strings.Contains(output, "subagent reply") {
		t.Fatalf("run output missing gateway reply: %q", output)
	}

	child, err := st.GetSession(ctx, childID)
	if err != nil {
		t.Fatal(err)
	}
	if child.ParentSessionID != parent.ID {
		t.Fatalf("child parent = %q, want %q", child.ParentSessionID, parent.ID)
	}

	// Parent-child journal: the child records its turn, the parent the notice.
	childEvents, err := st.JournalSince(ctx, childID, 0, 200)
	if err != nil {
		t.Fatal(err)
	}
	childSeen := map[string]bool{}
	for _, ev := range childEvents {
		childSeen[ev.EventType] = true
	}
	for _, kind := range []string{"user_prompt", "turn_completed"} {
		if !childSeen[kind] {
			t.Errorf("child journal missing %s", kind)
		}
	}
	parentDeadline := time.Now().Add(2 * time.Second)
	noticed := false
	for time.Now().Before(parentDeadline) && !noticed {
		parentEvents, _ := st.JournalSince(ctx, parent.ID, 0, 200)
		for _, ev := range parentEvents {
			if ev.EventType == "notice" && strings.Contains(ev.PayloadJSON, childID) {
				noticed = true
			}
		}
		if !noticed {
			time.Sleep(15 * time.Millisecond)
		}
	}
	if !noticed {
		t.Error("parent journal never recorded the subagent notice")
	}
}
