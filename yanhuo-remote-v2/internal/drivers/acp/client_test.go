package acp

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// scriptDefaultAgent installs the baseline ACP behavior: initialize
// negotiates v1, session/new returns one session with two modes,
// session/prompt streams two message chunks and a tool call before
// answering end_turn.
func scriptDefaultAgent(server *fakeServer) {
	server.handleMethod = func(s *fakeServer, id json.RawMessage, method string, params json.RawMessage) {
		switch method {
		case MethodInitialize:
			s.respond(id, map[string]any{
				"protocolVersion": 1,
				"agentInfo":       map[string]any{"name": "fake-agent", "version": "1.2.3"},
				"agentCapabilities": map[string]any{
					"promptCapabilities": map[string]any{"image": true},
				},
				// An unknown field the client must tolerate.
				"futureCapability": map[string]any{"nested": true},
			})
		case MethodSessionNew:
			s.respond(id, map[string]any{
				"sessionId": "sess-1",
				"modes": map[string]any{
					"currentModeId": "ask",
					"availableModes": []map[string]any{
						{"id": "ask", "name": "Ask for approval"},
						{"id": "bypassPermissions", "name": "Full access"},
					},
				},
			})
		case MethodSessionLoad:
			// A null result after replaying history is the v1 shape
			// (acpAdapter.ts:1194).
			s.respond(id, nil)
		case MethodSessionPrompt:
			var body PromptParams
			if err := json.Unmarshal(params, &body); err != nil {
				_ = s.rpc.respondError(id, ErrCodeInvalidParams, "bad prompt")
				return
			}
			s.notify(MethodSessionUpdate, sessionUpdateParams(body.SessionID, map[string]any{
				"sessionUpdate": "agent_message_chunk",
				"content":       map[string]any{"type": "text", "text": "Hello"},
				"messageId":     "msg-1",
			}))
			s.notify(MethodSessionUpdate, sessionUpdateParams(body.SessionID, map[string]any{
				"sessionUpdate": "agent_message_chunk",
				"content":       map[string]any{"type": "text", "text": ", world"},
				"messageId":     "msg-1",
			}))
			s.notify(MethodSessionUpdate, sessionUpdateParams(body.SessionID, map[string]any{
				"sessionUpdate": "tool_call",
				"toolCallId":    "tc-1",
				"title":         "Read README.md",
				"kind":          "read",
				"status":        "completed",
			}))
			s.respond(id, map[string]any{
				"stopReason": "end_turn",
				"usage":      map[string]any{"inputTokens": 11, "outputTokens": 7},
			})
		default:
			_ = s.rpc.respondError(id, ErrCodeMethodNotFound, "fake: unhandled "+method)
		}
	}
}

func TestLifecycleInitializeNewPromptCancel(t *testing.T) {
	transport, server := newFakeAgent(t)
	scriptDefaultAgent(server)
	client := startFakeClient(t, transport, nil)

	// --- initialize ---
	initResult, err := client.Initialize(context.Background())
	if err != nil {
		t.Fatalf("initialize: %v", err)
	}
	if initResult.ProtocolVersion != 1 {
		t.Errorf("protocolVersion = %d, want 1", initResult.ProtocolVersion)
	}
	if got := initResult.AgentName(); got != "fake-agent" {
		t.Errorf("agent name = %q, want fake-agent", got)
	}
	if initResult.AgentCapabilities["promptCapabilities"] == nil {
		t.Errorf("capabilities not parsed")
	}

	// The initialize request went out as the v1/v2 union
	// (acpAdapter.ts:1095-1113): protocolVersion, info, capabilities,
	// clientCapabilities with fs/terminal disabled.
	requests := server.requests()
	if len(requests) != 1 || requests[0].method != MethodInitialize {
		t.Fatalf("server saw %+v, want one initialize", requests)
	}
	var initParams map[string]any
	if err := json.Unmarshal(requests[0].params, &initParams); err != nil {
		t.Fatalf("initialize params not an object: %v", err)
	}
	if initParams["protocolVersion"] != float64(1) {
		t.Errorf("params.protocolVersion = %v", initParams["protocolVersion"])
	}
	for _, key := range []string{"info", "capabilities", "clientCapabilities"} {
		if initParams[key] == nil {
			t.Errorf("initialize params missing %q", key)
		}
	}
	caps, _ := initParams["clientCapabilities"].(map[string]any)
	fs, _ := caps["fs"].(map[string]any)
	if fs["readTextFile"] != false || fs["writeTextFile"] != false {
		t.Errorf("fs capabilities should be false, got %v", fs)
	}
	if caps["terminal"] != false {
		t.Errorf("terminal capability should be false, got %v", caps["terminal"])
	}

	// --- session/new ---
	session, err := client.NewSession(context.Background(), "D:/work")
	if err != nil {
		t.Fatalf("session/new: %v", err)
	}
	if session.SessionID != "sess-1" {
		t.Fatalf("sessionId = %q", session.SessionID)
	}
	if session.Modes == nil || session.Modes.CurrentModeID != "ask" || len(session.Modes.AvailableModes) != 2 {
		t.Errorf("modes parsed wrong: %+v", session.Modes)
	}

	// Params shape: {cwd, mcpServers: []} — acpAdapter.ts:573-577.
	requests = server.requests()
	if len(requests) != 2 || requests[1].method != MethodSessionNew {
		t.Fatalf("server saw %+v", requests)
	}
	var newParams map[string]any
	_ = json.Unmarshal(requests[1].params, &newParams)
	if newParams["cwd"] != "D:/work" {
		t.Errorf("cwd = %v", newParams["cwd"])
	}
	servers, ok := newParams["mcpServers"].([]any)
	if !ok || len(servers) != 0 {
		t.Errorf("mcpServers = %v, want empty array", newParams["mcpServers"])
	}

	// --- session/prompt with streamed events ---
	type promptOutcome struct {
		result *PromptResult
		err    error
	}
	promptDone := make(chan promptOutcome, 1)
	go func() {
		result, err := client.Prompt(context.Background(), "sess-1", []ContentBlock{TextBlock("hi")})
		promptDone <- promptOutcome{result, err}
	}()

	events := readEvents(t, client, 3)
	if events[0].Kind != EventAgentMessageChunk || events[0].Text != "Hello" {
		t.Errorf("event[0] = %+v", events[0])
	}
	if events[0].SessionID != "sess-1" || events[0].MessageID != "msg-1" {
		t.Errorf("event[0] addressing wrong: %+v", events[0])
	}
	if events[1].Text != ", world" {
		t.Errorf("event[1] = %+v", events[1])
	}
	if events[2].Kind != EventToolCall {
		t.Errorf("event[2].Kind = %v", events[2].Kind)
	}
	if events[2].ToolCall == nil || events[2].ToolCall.ToolCallID != "tc-1" || events[2].ToolCall.Status != "completed" {
		t.Errorf("event[2].ToolCall = %+v", events[2].ToolCall)
	}
	// Raw payload preserved for downstream mining.
	if len(events[2].Raw) == 0 || !strings.Contains(string(events[2].Raw), "tool_call") {
		t.Errorf("event[2].Raw missing or wrong: %s", events[2].Raw)
	}

	outcome := <-promptDone
	if outcome.err != nil {
		t.Fatalf("prompt: %v", outcome.err)
	}
	if outcome.result.StopReason != "end_turn" {
		t.Errorf("stopReason = %q", outcome.result.StopReason)
	}
	if outcome.result.Usage == nil || outcome.result.Usage.InputTokens != 11 || outcome.result.Usage.OutputTokens != 7 {
		t.Errorf("usage = %+v", outcome.result.Usage)
	}

	// The prompt request carried the session id and the content blocks
	// (acpAdapter.ts:1291-1294).
	requests = server.requests()
	promptReq := requests[len(requests)-1]
	if promptReq.method != MethodSessionPrompt {
		t.Fatalf("last request = %v", promptReq.method)
	}
	var promptParams map[string]any
	_ = json.Unmarshal(promptReq.params, &promptParams)
	if promptParams["sessionId"] != "sess-1" {
		t.Errorf("prompt sessionId = %v", promptParams["sessionId"])
	}
	blocks, _ := promptParams["prompt"].([]any)
	if len(blocks) != 1 {
		t.Fatalf("prompt blocks = %v", promptParams["prompt"])
	}
	block, _ := blocks[0].(map[string]any)
	if block["type"] != "text" || block["text"] != "hi" {
		t.Errorf("block = %v", block)
	}

	// --- session/cancel: a bare notification, no id, {sessionId} params ---
	if err := client.Cancel("sess-1"); err != nil {
		t.Fatalf("cancel: %v", err)
	}
	deadline := time.Now().Add(testTimeout)
	var cancelSeen *recordedNotification
	for time.Now().Before(deadline) {
		for _, n := range server.notifications() {
			if n.method == MethodSessionCancel {
				copy := n
				cancelSeen = &copy
				break
			}
		}
		if cancelSeen != nil {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if cancelSeen == nil {
		t.Fatalf("server never saw session/cancel")
	}
	var cancelParams map[string]any
	_ = json.Unmarshal(cancelSeen.params, &cancelParams)
	if cancelParams["sessionId"] != "sess-1" {
		t.Errorf("cancel params = %v", cancelParams)
	}
}

// TestWireFraming verifies at the byte level that frames are
// newline-delimited single-line JSON: no Content-Length headers anywhere.
// Reference: rpcClient.ts:103-114, 124-126.
func TestWireFraming(t *testing.T) {
	transport, server := newFakeAgent(t)
	server.writeChunkSize = 7 // split every server frame into 7-byte writes
	scriptDefaultAgent(server)
	client := startFakeClient(t, transport, nil)

	if _, err := client.Initialize(context.Background()); err != nil {
		t.Fatalf("initialize over chunked frames: %v", err)
	}
	session, err := client.NewSession(context.Background(), "D:/work")
	if err != nil {
		t.Fatalf("session/new over chunked frames: %v", err)
	}

	promptDone := make(chan error, 1)
	go func() {
		_, err := client.Prompt(context.Background(), session.SessionID, []ContentBlock{TextBlock("hi")})
		promptDone <- err
	}()
	readEvents(t, client, 3)
	if err := <-promptDone; err != nil {
		t.Fatalf("prompt over chunked frames: %v", err)
	}

	// Client frames: the raw bytes the fake server received must be one
	// JSON object per line. The server parses them line by line by
	// construction — its own read pump would fail otherwise — and every
	// frame it saw carried jsonrpc 2.0.
	for _, req := range server.requests() {
		var probe map[string]any
		if err := json.Unmarshal(req.params, &probe); err != nil {
			t.Errorf("params of %s not parseable: %v", req.method, err)
		}
	}
}

// rawFrameShape inspects what exact bytes the client writes: capture them
// with a recording writer around the transport stdin.
func TestRequestFrameShape(t *testing.T) {
	transport, server := newFakeAgent(t)
	scriptDefaultAgent(server)

	recording := &recordWriter{w: transport.stdin}
	transport.stdin = recording

	client := startFakeClient(t, transport, nil)
	if _, err := client.Initialize(context.Background()); err != nil {
		t.Fatalf("initialize: %v", err)
	}
	if err := client.Cancel("sess-1"); err != nil {
		t.Fatalf("cancel: %v", err)
	}
	time.Sleep(50 * time.Millisecond)

	lines := recording.lines()
	if len(lines) < 2 {
		t.Fatalf("recorded %d frames, want at least 2", len(lines))
	}

	var request map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &request); err != nil {
		t.Fatalf("frame is not one line of JSON: %v", err)
	}
	if request["jsonrpc"] != "2.0" {
		t.Errorf("jsonrpc = %v", request["jsonrpc"])
	}
	if request["method"] != MethodInitialize {
		t.Errorf("method = %v", request["method"])
	}
	id, ok := request["id"].(float64)
	if !ok || id != 1 {
		t.Errorf("first id = %v, want numeric 1", request["id"])
	}

	var notification map[string]any
	if err := json.Unmarshal([]byte(lines[1]), &notification); err != nil {
		t.Fatalf("notification frame: %v", err)
	}
	if notification["method"] != MethodSessionCancel {
		t.Errorf("notification method = %v", notification["method"])
	}
	if _, hasID := notification["id"]; hasID {
		t.Errorf("a notification must not carry an id: %v", notification)
	}
}

// recordWriter captures everything written so tests can inspect frames.
type recordWriter struct {
	mu  sync.Mutex
	w   interface{ Write([]byte) (int, error) }
	buf []byte
}

func (rw *recordWriter) Write(p []byte) (int, error) {
	rw.mu.Lock()
	rw.buf = append(rw.buf, p...)
	rw.mu.Unlock()
	return rw.w.Write(p)
}

func (rw *recordWriter) Close() error {
	if closer, ok := rw.w.(interface{ Close() error }); ok {
		return closer.Close()
	}
	return nil
}

func (rw *recordWriter) lines() []string {
	rw.mu.Lock()
	defer rw.mu.Unlock()
	var out []string
	for _, line := range strings.Split(string(rw.buf), "\n") {
		if strings.TrimSpace(line) != "" {
			out = append(out, line)
		}
	}
	return out
}

func TestPermissionFlow(t *testing.T) {
	transport, server := newFakeAgent(t)
	outcomeSeen := make(chan string, 1)

	server.handleMethod = func(s *fakeServer, id json.RawMessage, method string, params json.RawMessage) {
		switch method {
		case MethodInitialize:
			s.respond(id, map[string]any{"protocolVersion": 1, "agentInfo": map[string]any{"name": "fake"}})
		case MethodSessionNew:
			s.respond(id, map[string]any{"sessionId": "sess-1"})
		case MethodSessionPrompt:
			// Ask for permission mid-turn, then answer the prompt only
			// after the approval arrives. The waiting happens off the read
			// goroutine: the response to the permission request is itself
			// a frame this pump must stay free to read.
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
				defer cancel()
				outcome, err := s.askClient(ctx, MethodSessionRequestPermission, map[string]any{
					"sessionId": "sess-1",
					"title":     "Allow: read file",
					"toolCall":  map[string]any{"toolCallId": "tc-1", "title": "Read README.md"},
					"options": []map[string]any{
						{"optionId": "allow-1", "name": "Allow once", "kind": "allow_once"},
						{"optionId": "deny-1", "name": "Reject", "kind": "reject_once"},
					},
				})
				if err != nil {
					s.recordError(err)
					_ = s.rpc.respondError(id, ErrCodeInternal, "no answer")
					return
				}
				outcomeSeen <- string(outcome)
				s.respond(id, map[string]any{"stopReason": "end_turn"})
			}()
		default:
			_ = s.rpc.respondError(id, ErrCodeMethodNotFound, "unhandled")
		}
	}

	client := startFakeClient(t, transport, nil)
	if _, err := client.Initialize(context.Background()); err != nil {
		t.Fatalf("initialize: %v", err)
	}
	if _, err := client.NewSession(context.Background(), "D:/work"); err != nil {
		t.Fatalf("session/new: %v", err)
	}

	promptDone := make(chan error, 1)
	go func() {
		_, err := client.Prompt(context.Background(), "sess-1", []ContentBlock{TextBlock("read the readme")})
		promptDone <- err
	}()

	events := readEvents(t, client, 1)
	event := events[0]
	if event.Kind != EventPermissionRequest {
		t.Fatalf("event kind = %v, want permission_request", event.Kind)
	}
	perm := event.Permission
	if perm == nil {
		t.Fatalf("no permission payload: %+v", event)
	}
	if perm.SessionID != "sess-1" || perm.Title != "Allow: read file" {
		t.Errorf("permission = %+v", perm)
	}
	if len(perm.Options) != 2 || perm.Options[0].OptionID != "allow-1" || perm.Options[0].Kind != "allow_once" {
		t.Errorf("options = %+v", perm.Options)
	}
	if len(perm.RequestID) == 0 {
		t.Fatalf("empty request id")
	}

	if err := client.RespondPermission(perm.RequestID, "allow-1"); err != nil {
		t.Fatalf("respond permission: %v", err)
	}

	// The client must answer `{outcome: {outcome: "selected", optionId}}`
	// — acpAdapter.ts:2606-2610.
	select {
	case raw := <-outcomeSeen:
		var parsed struct {
			Outcome struct {
				Outcome  string `json:"outcome"`
				OptionID string `json:"optionId"`
			} `json:"outcome"`
		}
		if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
			t.Fatalf("permission outcome unreadable: %v (%s)", err, raw)
		}
		if parsed.Outcome.Outcome != "selected" || parsed.Outcome.OptionID != "allow-1" {
			t.Errorf("outcome = %+v, want selected/allow-1", parsed.Outcome)
		}
	case <-time.After(testTimeout):
		t.Fatal("server never saw the permission outcome")
	}

	select {
	case err := <-promptDone:
		if err != nil {
			t.Fatalf("prompt: %v", err)
		}
	case <-time.After(testTimeout):
		t.Fatal("prompt never completed after permission granted")
	}
}

func TestCancelPermissionOutcome(t *testing.T) {
	transport, server := newFakeAgent(t)
	outcomeSeen := make(chan string, 1)

	server.handleMethod = func(s *fakeServer, id json.RawMessage, method string, params json.RawMessage) {
		switch method {
		case MethodInitialize:
			s.respond(id, map[string]any{"protocolVersion": 1})
		case MethodSessionNew:
			s.respond(id, map[string]any{"sessionId": "sess-1"})
		case MethodSessionPrompt:
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
				defer cancel()
				outcome, err := s.askClient(ctx, MethodSessionRequestPermission, map[string]any{
					"sessionId": "sess-1",
					"options":   []map[string]any{{"optionId": "allow-1", "name": "Allow"}},
				})
				if err != nil {
					s.recordError(err)
					return
				}
				outcomeSeen <- string(outcome)
				s.respond(id, map[string]any{"stopReason": "cancelled"})
			}()
		default:
			_ = s.rpc.respondError(id, ErrCodeMethodNotFound, "unhandled")
		}
	}

	client := startFakeClient(t, transport, nil)
	if _, err := client.Initialize(context.Background()); err != nil {
		t.Fatalf("initialize: %v", err)
	}
	if _, err := client.NewSession(context.Background(), "D:/work"); err != nil {
		t.Fatalf("session/new: %v", err)
	}
	promptDone := make(chan error, 1)
	go func() {
		_, err := client.Prompt(context.Background(), "sess-1", []ContentBlock{TextBlock("go")})
		promptDone <- err
	}()

	events := readEvents(t, client, 1)
	if err := client.CancelPermission(events[0].Permission.RequestID); err != nil {
		t.Fatalf("cancel permission: %v", err)
	}

	select {
	case raw := <-outcomeSeen:
		// `{outcome: {outcome: "cancelled"}}` — acpAdapter.ts:2622-2624.
		var parsed struct {
			Outcome struct {
				Outcome string `json:"outcome"`
			} `json:"outcome"`
		}
		if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
			t.Fatalf("outcome unreadable: %v (%s)", err, raw)
		}
		if parsed.Outcome.Outcome != "cancelled" {
			t.Errorf("outcome = %q, want cancelled", parsed.Outcome.Outcome)
		}
	case <-time.After(testTimeout):
		t.Fatal("server never saw the cancelled outcome")
	}

	// Drain the prompt so no server goroutine outlives the test.
	select {
	case <-promptDone:
	case <-time.After(testTimeout):
		t.Fatal("prompt never completed")
	}
}

func TestLoadSessionNullResult(t *testing.T) {
	transport, server := newFakeAgent(t)
	scriptDefaultAgent(server)
	client := startFakeClient(t, transport, nil)
	if _, err := client.Initialize(context.Background()); err != nil {
		t.Fatalf("initialize: %v", err)
	}

	result, err := client.LoadSession(context.Background(), "sess-old", "D:/work")
	if err != nil {
		t.Fatalf("session/load: %v", err)
	}
	if result.SessionID != "sess-old" {
		t.Errorf("sessionId = %q, want fallback to requested id", result.SessionID)
	}

	// Params shape: {sessionId, cwd, mcpServers: []} — acpAdapter.ts:1145-1156.
	var found bool
	for _, req := range server.requests() {
		if req.method != MethodSessionLoad {
			continue
		}
		found = true
		var params map[string]any
		_ = json.Unmarshal(req.params, &params)
		if params["sessionId"] != "sess-old" || params["cwd"] != "D:/work" {
			t.Errorf("load params = %v", params)
		}
		if servers, ok := params["mcpServers"].([]any); !ok || len(servers) != 0 {
			t.Errorf("mcpServers = %v", params["mcpServers"])
		}
	}
	if !found {
		t.Fatal("server never saw session/load")
	}
}

func TestLoadSessionMissingError(t *testing.T) {
	transport, server := newFakeAgent(t)
	server.handleMethod = func(s *fakeServer, id json.RawMessage, method string, params json.RawMessage) {
		switch method {
		case MethodInitialize:
			s.respond(id, map[string]any{"protocolVersion": 1})
		case MethodSessionLoad:
			// -32002 is the session-missing code (acpAdapter.ts:240-248).
			_ = s.rpc.respondError(id, ErrCodeSessionMissing, "session not found")
		case MethodSessionNew:
			s.respond(id, map[string]any{"sessionId": "sess-fresh"})
		default:
			_ = s.rpc.respondError(id, ErrCodeMethodNotFound, "unhandled")
		}
	}
	client := startFakeClient(t, transport, nil)
	if _, err := client.Initialize(context.Background()); err != nil {
		t.Fatalf("initialize: %v", err)
	}

	_, err := client.LoadSession(context.Background(), "sess-gone", "D:/work")
	if err == nil {
		t.Fatal("session/load should have failed")
	}
	if !SessionMissing(err) {
		t.Fatalf("SessionMissing(%v) = false, want true", err)
	}

	// The documented fallback: a missing session opens a new one
	// (acpAdapter.ts:1158-1176).
	session, err := client.NewSession(context.Background(), "D:/work")
	if err != nil {
		t.Fatalf("fallback session/new: %v", err)
	}
	if session.SessionID != "sess-fresh" {
		t.Errorf("sessionId = %q", session.SessionID)
	}
}

func TestSetConfigOptionSerialized(t *testing.T) {
	transport, server := newFakeAgent(t)

	var inFlight atomic.Int32
	var maxInFlight atomic.Int32
	var completed atomic.Int32
	optionParams := make(chan map[string]any, 16)

	server.handleMethod = func(s *fakeServer, id json.RawMessage, method string, params json.RawMessage) {
		switch method {
		case MethodInitialize:
			s.respond(id, map[string]any{"protocolVersion": 1})
		case MethodSessionNew:
			s.respond(id, map[string]any{"sessionId": "sess-1"})
		case MethodSessionSetConfigOpt:
			now := inFlight.Add(1)
			for {
				max := maxInFlight.Load()
				if now <= max || maxInFlight.CompareAndSwap(max, now) {
					break
				}
			}
			var parsed map[string]any
			_ = json.Unmarshal(params, &parsed)
			optionParams <- parsed
			go func() {
				// Hold the round trip open so overlap is impossible to
				// miss if the client fails to serialize.
				time.Sleep(25 * time.Millisecond)
				inFlight.Add(-1)
				completed.Add(1)
				s.respond(id, map[string]any{})
			}()
		case MethodSessionSetMode:
			// Mode switches share the same serialized control plane
			// (acpAdapter.ts:763-765).
			now := inFlight.Add(1)
			for {
				max := maxInFlight.Load()
				if now <= max || maxInFlight.CompareAndSwap(max, now) {
					break
				}
			}
			go func() {
				time.Sleep(25 * time.Millisecond)
				inFlight.Add(-1)
				completed.Add(1)
				s.respond(id, map[string]any{})
			}()
		default:
			_ = s.rpc.respondError(id, ErrCodeMethodNotFound, "unhandled")
		}
	}

	client := startFakeClient(t, transport, nil)
	if _, err := client.Initialize(context.Background()); err != nil {
		t.Fatalf("initialize: %v", err)
	}
	if _, err := client.NewSession(context.Background(), "D:/work"); err != nil {
		t.Fatalf("session/new: %v", err)
	}

	const callers = 8
	var wg sync.WaitGroup
	errs := make(chan error, callers+1)
	for i := 0; i < callers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if i%2 == 0 {
				errs <- client.SetConfigOption(context.Background(), "sess-1", "model", "opus-4")
			} else {
				errs <- client.SetMode(context.Background(), "sess-1", "bypassPermissions")
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Errorf("control-plane call: %v", err)
		}
	}

	if got := maxInFlight.Load(); got != 1 {
		t.Errorf("max in-flight control-plane RPCs = %d, want 1 (serialized)", got)
	}
	if got := completed.Load(); got != callers {
		t.Errorf("completed = %d, want %d", got, callers)
	}

	// Params shape: {sessionId, configId, value} — acpAdapter.ts:837-850.
	close(optionParams)
	var sawConfig bool
	for parsed := range optionParams {
		if parsed["sessionId"] != "sess-1" {
			t.Errorf("sessionId = %v", parsed["sessionId"])
		}
		if parsed["configId"] == "model" {
			sawConfig = true
			if parsed["value"] != "opus-4" {
				t.Errorf("value = %v", parsed["value"])
			}
		}
	}
	if !sawConfig {
		t.Error("no set_config_option params recorded")
	}
}

func TestUnknownServerRequestAnsweredMethodNotFound(t *testing.T) {
	transport, server := newFakeAgent(t)
	errorSeen := make(chan int, 1)

	server.handleMethod = func(s *fakeServer, id json.RawMessage, method string, params json.RawMessage) {
		switch method {
		case MethodInitialize:
			s.respond(id, map[string]any{"protocolVersion": 1})
		case MethodSessionNew:
			s.respond(id, map[string]any{"sessionId": "sess-1"})
		case MethodSessionPrompt:
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
				defer cancel()
				// fs/read_text_file is an agent-to-client method this
				// client never advertised; the answer must be -32601
				// (acpAdapter.ts:2404-2413).
				_, err := s.askClient(ctx, "fs/read_text_file", map[string]any{
					"sessionId": "sess-1",
					"path":      "/etc/passwd",
				})
				if rpcErr, ok := err.(*Error); ok {
					errorSeen <- rpcErr.Code
				} else if err == nil {
					errorSeen <- 0
				} else {
					errorSeen <- 99999
				}
				s.respond(id, map[string]any{"stopReason": "end_turn"})
			}()
		default:
			_ = s.rpc.respondError(id, ErrCodeMethodNotFound, "unhandled")
		}
	}

	client := startFakeClient(t, transport, nil)
	if _, err := client.Initialize(context.Background()); err != nil {
		t.Fatalf("initialize: %v", err)
	}
	if _, err := client.NewSession(context.Background(), "D:/work"); err != nil {
		t.Fatalf("session/new: %v", err)
	}
	promptDone := make(chan error, 1)
	go func() {
		_, err := client.Prompt(context.Background(), "sess-1", []ContentBlock{TextBlock("go")})
		promptDone <- err
	}()

	select {
	case code := <-errorSeen:
		if code != ErrCodeMethodNotFound {
			t.Errorf("error code = %d, want %d", code, ErrCodeMethodNotFound)
		}
	case <-time.After(testTimeout):
		t.Fatal("server never got the method-not-found answer")
	}

	// Drain the prompt so no server goroutine outlives the test.
	select {
	case <-promptDone:
	case <-time.After(testTimeout):
		t.Fatal("prompt never completed")
	}
}

func TestUnknownUpdateVariantAndFieldsTolerated(t *testing.T) {
	transport, server := newFakeAgent(t)
	server.handleMethod = func(s *fakeServer, id json.RawMessage, method string, params json.RawMessage) {
		switch method {
		case MethodInitialize:
			// Unknown fields everywhere: the client must not choke.
			s.respond(id, map[string]any{
				"protocolVersion": 1,
				"agentInfo":       map[string]any{"name": "future-agent", "futureField": 42},
				"brandNewCap":     []any{1, 2, 3},
			})
		case MethodSessionNew:
			s.respond(id, map[string]any{"sessionId": "sess-1", "futureSessionField": true})
		case MethodSessionPrompt:
			s.notify(MethodSessionUpdate, sessionUpdateParams("sess-1", map[string]any{
				"sessionUpdate": "hologram_chunk",
				"hologram":      map[string]any{"depth": 3},
			}))
			s.notify(MethodSessionUpdate, sessionUpdateParams("sess-1", map[string]any{
				"sessionUpdate": "agent_message_chunk",
				"content":       map[string]any{"type": "text", "text": "still works", "extra": "yes"},
				"unknownExtra":  "tolerated",
			}))
			s.respond(id, map[string]any{"stopReason": "end_turn", "futureUsage": "shiny"})
		default:
			_ = s.rpc.respondError(id, ErrCodeMethodNotFound, "unhandled")
		}
	}
	client := startFakeClient(t, transport, nil)
	if _, err := client.Initialize(context.Background()); err != nil {
		t.Fatalf("initialize: %v", err)
	}
	if _, err := client.NewSession(context.Background(), "D:/work"); err != nil {
		t.Fatalf("session/new: %v", err)
	}

	promptDone := make(chan error, 1)
	go func() {
		_, err := client.Prompt(context.Background(), "sess-1", []ContentBlock{TextBlock("hi")})
		promptDone <- err
	}()

	events := readEvents(t, client, 2)
	if events[0].Kind != EventUnknownUpdate {
		t.Errorf("event[0].Kind = %v, want unknown_update", events[0].Kind)
	}
	if !strings.Contains(string(events[0].Raw), "hologram") {
		t.Errorf("raw payload lost: %s", events[0].Raw)
	}
	if events[1].Kind != EventAgentMessageChunk || events[1].Text != "still works" {
		t.Errorf("event[1] = %+v", events[1])
	}
	if err := <-promptDone; err != nil {
		t.Fatalf("prompt: %v", err)
	}
}

func TestCancelRequestNotification(t *testing.T) {
	transport, server := newFakeAgent(t)
	server.handleMethod = func(s *fakeServer, id json.RawMessage, method string, params json.RawMessage) {
		switch method {
		case MethodInitialize:
			s.respond(id, map[string]any{"protocolVersion": 1})
		case MethodSessionNew:
			s.respond(id, map[string]any{"sessionId": "sess-1"})
		case MethodSessionPrompt:
			// The agent withdraws an earlier request of its own:
			// `$/cancel_request` carries the requestId
			// (acpAdapter.ts dropCancelledRequest).
			s.notify(MethodCancelRequest, map[string]any{"requestId": 77})
			s.respond(id, map[string]any{"stopReason": "end_turn"})
		default:
			_ = s.rpc.respondError(id, ErrCodeMethodNotFound, "unhandled")
		}
	}
	client := startFakeClient(t, transport, nil)
	if _, err := client.Initialize(context.Background()); err != nil {
		t.Fatalf("initialize: %v", err)
	}
	if _, err := client.NewSession(context.Background(), "D:/work"); err != nil {
		t.Fatalf("session/new: %v", err)
	}
	go func() {
		_, _ = client.Prompt(context.Background(), "sess-1", []ContentBlock{TextBlock("go")})
	}()

	events := readEvents(t, client, 1)
	if events[0].Kind != EventServerRequestCancelled {
		t.Fatalf("kind = %v, want server_request_cancelled", events[0].Kind)
	}
	if strings.TrimSpace(string(events[0].CancelledRequestID)) != "77" {
		t.Errorf("cancelled id = %s", events[0].CancelledRequestID)
	}
}

func TestAgentExitFailsPendingAndClosesEvents(t *testing.T) {
	transport, server := newFakeAgent(t)
	server.handleMethod = func(s *fakeServer, id json.RawMessage, method string, params json.RawMessage) {
		switch method {
		case MethodInitialize:
			s.respond(id, map[string]any{"protocolVersion": 1})
		case MethodSessionNew:
			s.respond(id, map[string]any{"sessionId": "sess-1"})
		case MethodSessionPrompt:
			// Never answers: the agent crashes mid-turn below.
		default:
			_ = s.rpc.respondError(id, ErrCodeMethodNotFound, "unhandled")
		}
	}
	client := startFakeClient(t, transport, nil)
	if _, err := client.Initialize(context.Background()); err != nil {
		t.Fatalf("initialize: %v", err)
	}
	if _, err := client.NewSession(context.Background(), "D:/work"); err != nil {
		t.Fatalf("session/new: %v", err)
	}

	promptDone := make(chan error, 1)
	go func() {
		_, err := client.Prompt(context.Background(), "sess-1", []ContentBlock{TextBlock("go")})
		promptDone <- err
	}()
	time.Sleep(20 * time.Millisecond)

	// Simulate the agent dying: stdout closes without another word.
	_ = server.stdoutW.Close()

	select {
	case err := <-promptDone:
		if err == nil {
			t.Fatal("prompt should fail when the agent dies mid-turn")
		}
	case <-time.After(testTimeout):
		t.Fatal("pending prompt never failed after agent exit")
	}

	// The events channel closes with the stdout stream.
	select {
	case _, ok := <-client.Events():
		if ok {
			t.Fatal("events channel should be closed after agent exit")
		}
	case <-time.After(testTimeout):
		t.Fatal("events channel never closed")
	}
}

func TestCloseKillsAfterGrace(t *testing.T) {
	transport, server := newFakeAgent(t)
	server.stayAliveOnEOF = true
	scriptDefaultAgent(server)
	client := startFakeClient(t, transport, func(opts *Options) {
		opts.CloseGraceMs = 150
	})

	if _, err := client.Initialize(context.Background()); err != nil {
		t.Fatalf("initialize: %v", err)
	}

	start := time.Now()
	// Close is also the cleanup hook; closeOnce makes the second call a
	// no-op, so the timing measured here is the real one.
	if err := client.Close(); err != nil {
		t.Logf("close: %v", err)
	}
	elapsed := time.Since(start)

	// The agent ignored the stdin close, so Close must have waited out
	// the grace window and then killed (rpcClient.ts:127-142).
	if elapsed < 150*time.Millisecond {
		t.Errorf("Close returned after %v, before the 150ms grace", elapsed)
	}
	if !transport.killed.isSet() {
		t.Error("Kill was never invoked after the grace window")
	}
}

func TestEventQueueOverflowKeepsNewestAndBarrier(t *testing.T) {
	// Construct the queue without its forwarder so the overflow behavior is
	// deterministic; Client.InjectEventBarrier itself only needs q.events.
	q := &eventQueue{capacity: 4, out: make(chan NormalizedEvent, 16)}
	q.cond = sync.NewCond(&q.mu)
	client := &Client{events: q}
	push := func(i int) {
		q.push(NormalizedEvent{Kind: EventAgentMessageChunk, MessageID: "m", Text: string(rune('a' + i))})
	}
	for i := 0; i < 10; i++ {
		push(i)
	}

	barrierDone, barrierEnqueued := client.InjectEventBarrier()
	if !barrierEnqueued {
		t.Fatal("barrier was not enqueued into an open event queue")
	}
	// Additional ordinary events must not displace the barrier, even when the
	// overflow marker is already at the head and the barrier sits next to it.
	for i := 10; i < 13; i++ {
		push(i)
	}

	if len(q.queue) != 4 {
		t.Fatalf("queue length = %d, want capacity 4: %#v", len(q.queue), q.queue)
	}
	if q.queue[0].Kind != eventKindQueueOverflow {
		t.Fatalf("queue head kind = %q, want queue_overflow", q.queue[0].Kind)
	}
	overflows := 0
	barrierIndex := -1
	for i, event := range q.queue {
		if event.Kind == eventKindQueueOverflow {
			overflows++
		}
		if IsEventBarrier(event) {
			barrierIndex = i
		}
	}
	if overflows != 1 {
		t.Fatalf("overflow marker count = %d, want exactly one", overflows)
	}
	if barrierIndex != 1 {
		t.Fatalf("barrier index = %d, want 1; queue = %#v", barrierIndex, q.queue)
	}
	if got := []string{q.queue[2].Text, q.queue[3].Text}; got[0] != "l" || got[1] != "m" {
		t.Fatalf("newest ordinary events = %v, want [l m]; queue = %#v", got, q.queue)
	}

	CompleteEventBarrier(q.queue[barrierIndex])
	select {
	case <-barrierDone:
	default:
		t.Fatal("barrier completion channel was not closed")
	}
}
