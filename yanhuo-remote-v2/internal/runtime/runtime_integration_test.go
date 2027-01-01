package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"yanhuo-remote-v2/internal/drivers/acp"
	"yanhuo-remote-v2/internal/protocol"
	"yanhuo-remote-v2/internal/store"
	"yanhuo-remote-v2/internal/supervisor"
)

type fakeACPCommand struct {
	stdin              *io.PipeWriter
	stdout             *io.PipeReader
	stderr             *io.PipeReader
	done               chan struct{}
	permissionResolved chan struct{}
	mu                 sync.Mutex
	prompts            int
	mcpServers         []any
}

func newFakeACPCommand() *fakeACPCommand {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	errR, errW := io.Pipe()
	_ = errW
	f := &fakeACPCommand{stdin: inW, stdout: outR, stderr: errR, done: make(chan struct{}), permissionResolved: make(chan struct{})}
	go f.serve(inR, outW)
	return f
}
func (f *fakeACPCommand) Stdin() io.WriteCloser { return f.stdin }
func (f *fakeACPCommand) Stdout() io.ReadCloser { return f.stdout }
func (f *fakeACPCommand) Stderr() io.ReadCloser { return f.stderr }
func (f *fakeACPCommand) PID() int              { return 4321 }
func (f *fakeACPCommand) Wait() error           { <-f.done; return nil }
func (f *fakeACPCommand) Kill() error {
	select {
	case <-f.done:
	default:
		close(f.done)
	}
	_ = f.stdin.Close()
	return nil
}

type rpcFrame struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
}

func writeFrame(w io.Writer, v any) { b, _ := json.Marshal(v); _, _ = w.Write(append(b, '\n')) }
func (f *fakeACPCommand) respond(w io.Writer, id json.RawMessage, result any) {
	writeFrame(w, map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
}
func (f *fakeACPCommand) serve(r io.Reader, w io.WriteCloser) {
	defer close(f.done)
	defer w.Close()
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 4096), 1024*1024)
	for scanner.Scan() {
		var frame rpcFrame
		if json.Unmarshal(scanner.Bytes(), &frame) != nil || len(frame.ID) == 0 {
			continue
		}
		if frame.Method == "" {
			if string(frame.ID) == "77" {
				select {
				case <-f.permissionResolved:
				default:
					close(f.permissionResolved)
				}
			}
			continue
		}
		switch frame.Method {
		case acp.MethodInitialize:
			f.respond(w, frame.ID, map[string]any{"protocolVersion": 1, "agentInfo": map[string]any{"name": "fake-agent", "version": "test"}})
		case acp.MethodSessionNew, acp.MethodSessionLoad:
			var params struct {
				MCPServers []any `json:"mcpServers"`
			}
			_ = json.Unmarshal(frame.Params, &params)
			f.mu.Lock()
			f.mcpServers = params.MCPServers
			f.mu.Unlock()
			f.respond(w, frame.ID, map[string]any{"sessionId": "native-1"})
		case acp.MethodSessionPrompt:
			go func() {
				f.mu.Lock()
				f.prompts++
				f.mu.Unlock()
				writeFrame(w, map[string]any{"jsonrpc": "2.0", "method": acp.MethodSessionUpdate, "params": map[string]any{"sessionId": "native-1", "update": map[string]any{"sessionUpdate": "agent_message_chunk", "messageId": "m1", "content": map[string]any{"type": "text", "text": "hello"}}}})
				writeFrame(w, map[string]any{"jsonrpc": "2.0", "id": 77, "method": acp.MethodSessionRequestPermission, "params": map[string]any{"sessionId": "native-1", "title": "allow test", "options": []map[string]any{{"id": "allow", "label": "Allow"}}}})
				select {
				case <-f.permissionResolved:
				case <-time.After(2 * time.Second):
				}
				// Emit a trailing stream chunk immediately before the prompt
				// response. The runtime must drain it into the journal before
				// writing turn_completed.
				writeFrame(w, map[string]any{"jsonrpc": "2.0", "method": acp.MethodSessionUpdate, "params": map[string]any{"sessionId": "native-1", "update": map[string]any{"sessionUpdate": "agent_message_chunk", "messageId": "m1", "content": map[string]any{"type": "text", "text": " tail"}}}})
				f.respond(w, frame.ID, map[string]any{"stopReason": "end_turn", "usage": map[string]any{"inputTokens": 3, "outputTokens": 4}})
			}()
		case acp.MethodSessionSetMode, acp.MethodSessionSetConfigOpt:
			f.respond(w, frame.ID, map[string]any{})
		default:
			f.respond(w, frame.ID, map[string]any{})
		}
	}
}

func TestRuntimePromptApprovalConfigAndIdempotency(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "state.db")
	st, err := store.Open(ctx, dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	factory := acp.CommandFactoryFunc(func(ctx context.Context, spec acp.CommandSpec) (acp.Command, error) {
		if spec.Dir == "" {
			t.Error("missing cwd")
		}
		return newFakeACPCommand(), nil
	})
	lister := func(context.Context) []supervisor.AgentStatus {
		return []supervisor.AgentStatus{{ID: "fake", Installed: true, Launchable: true, ACPCommand: []string{"fake"}}}
	}
	svc := NewServiceWithOptions(st, "test", ServiceOptions{BlobDir: filepath.Join(t.TempDir(), "blobs"), Factory: factory, AgentLister: lister})
	defer svc.Shutdown()
	cwd := t.TempDir()
	created := svc.HandleRPC(ctx, protocol.RPCRequest{ID: "c", Method: "sessions.create", Params: json.RawMessage(`{"profileId":"fake","cwd":` + strconvQuote(cwd) + `}`)})
	if created.Error != nil {
		t.Fatalf("create: %+v", created.Error)
	}
	var sess store.Session
	if json.Unmarshal(created.Result, &sess) != nil {
		t.Fatal("bad session")
	}
	if sess.Cwd == "" || sess.WorkspaceID == "default" {
		t.Fatalf("cwd/workspace not persisted: %+v", sess)
	}
	call := func(method string, params string) protocol.RPCResponse {
		return svc.HandleRPC(ctx, protocol.RPCRequest{ID: method, Method: method, Params: json.RawMessage(params)})
	}
	p1 := call("sessions.prompt", `{"sessionId":"`+sess.ID+`","prompt":"hi","commandId":"cmd-1"}`)
	if p1.Error != nil {
		t.Fatalf("prompt: %+v", p1.Error)
	}
	p2 := call("sessions.prompt", `{"sessionId":"`+sess.ID+`","prompt":"hi","commandId":"cmd-1"}`)
	if string(p1.Result) != string(p2.Result) {
		t.Fatalf("dedupe mismatch %s vs %s", p1.Result, p2.Result)
	}
	deadline := time.Now().Add(2 * time.Second)
	var events []store.JournalEvent
	for time.Now().Before(deadline) {
		resp := call("journal.since", `{"sessionId":"`+sess.ID+`","sinceSeq":0,"limit":200}`)
		_ = json.Unmarshal(resp.Result, &events)
		seen := map[string]bool{}
		for _, ev := range events {
			seen[ev.EventType] = true
		}
		if seen["permission_request"] {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	seen := map[string]bool{}
	var permission struct {
		ApprovalID string
		Permission struct {
			RequestID json.RawMessage `json:"requestId"`
		} `json:"permission"`
	}
	for _, ev := range events {
		seen[ev.EventType] = true
		if ev.EventType == "permission_request" {
			_ = json.Unmarshal([]byte(ev.PayloadJSON), &permission)
		}
	}
	for _, kind := range []string{"session_started", "user_prompt", "agent_message_chunk", "permission_request"} {
		if !seen[kind] {
			t.Fatalf("missing %s in %#v", kind, events)
		}
	}
	if permission.ApprovalID == "77" || permission.ApprovalID == "" {
		t.Error("approval reused RPC id")
	}
	stale, _ := json.Marshal(map[string]any{"sessionId": sess.ID, "approvalId": "77", "optionId": "allow"})
	if resp := call("approvals.respond", string(stale)); resp.Error == nil || resp.Error.Code != "approval_not_found" {
		t.Fatal("legacy approval accepted")
	}
	t.Run("crash snapshot", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "state.db")
		for _, ext := range []string{"", "-wal", "-shm"} {
			data, err := os.ReadFile(dbPath + ext)
			if ext != "" && os.IsNotExist(err) {
				continue
			}
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path+ext, data, 0600); err != nil {
				t.Fatal(err)
			}
		}
		restarted, err := store.Open(ctx, path)
		if err != nil {
			t.Fatal(err)
		}
		defer restarted.Close()
		for range 2 {
			if _, err := restarted.MarkInterruptedTurns(ctx); err != nil {
				t.Fatal(err)
			}
		}
		log, err := restarted.JournalSince(ctx, sess.ID, 0, 200)
		if err != nil {
			t.Fatal(err)
		}
		cancelled, failed := 0, 0
		for _, e := range log {
			if e.EventType == "permission_cancelled" && strings.Contains(e.PayloadJSON, permission.ApprovalID) && strings.Contains(e.PayloadJSON, "host_restart") {
				cancelled++
			}
			if e.EventType == "turn_failed" {
				failed++
			}
		}
		if cancelled != 1 || failed != 1 {
			t.Fatalf("restart events: %+v", log)
		}
		next := NewServiceWithOptions(restarted, "test", ServiceOptions{BlobDir: t.TempDir(), Factory: factory, AgentLister: lister})
		defer next.Shutdown()
		rpc := func(method string, params map[string]any) protocol.RPCResponse {
			params["sessionId"] = sess.ID
			data, _ := json.Marshal(params)
			return next.HandleRPC(ctx, protocol.RPCRequest{ID: method, Method: method, Params: data})
		}
		if res := rpc("sessions.prompt", map[string]any{"prompt": "next"}); res.Error != nil {
			t.Fatal(res.Error)
		}
		var id string
		mobileWaitFor(t, 2*time.Second, func() bool {
			dbg, err := next.rt.DebugSession(ctx, protocol.SessionsDebugParams{SessionID: sess.ID})
			if err != nil || len(dbg.PendingApprovals) != 1 {
				return false
			}
			id = dbg.PendingApprovals[0].ApprovalID
			return id != "" && string(dbg.PendingApprovals[0].RequestID) == "77"
		}, "new approval")
		if id == permission.ApprovalID {
			t.Fatal("approval id reused")
		}
		for _, old := range []string{"77", permission.ApprovalID} {
			res := rpc("approvals.respond", map[string]any{"approvalId": old, "optionId": "allow"})
			if res.Error == nil || res.Error.Code != "approval_not_found" {
				t.Fatalf("stale approval: %+v", res)
			}
		}
		if res := rpc("approvals.respond", map[string]any{"approvalId": id, "optionId": "allow"}); res.Error != nil {
			t.Fatal(res.Error)
		}
	})
	req, _ := json.Marshal(map[string]any{"sessionId": sess.ID, "approvalId": permission.ApprovalID, "optionId": "allow"})
	if resp := call("approvals.respond", string(req)); resp.Error != nil {
		t.Fatalf("approval: %+v", resp.Error)
	}
	time.Sleep(100 * time.Millisecond)
	refreshed := call("journal.since", `{"sessionId":"`+sess.ID+`","sinceSeq":0,"limit":200}`)
	_ = json.Unmarshal(refreshed.Result, &events)
	completed := false
	for _, ev := range events {
		if ev.EventType == "turn_completed" {
			completed = true
		}
	}
	if !completed {
		t.Fatalf("missing turn_completed after approval in %#v", events)
	}
	lastChunkSeq := int64(0)
	lastChunkTurn := ""
	completedSeq := int64(0)
	for _, ev := range events {
		if ev.EventType == "agent_message_chunk" && ev.Seq > lastChunkSeq {
			lastChunkSeq = ev.Seq
			lastChunkTurn = ev.TurnID
		}
		if ev.EventType == "turn_completed" {
			completedSeq = ev.Seq
		}
	}
	if lastChunkSeq == 0 || completedSeq <= lastChunkSeq {
		t.Fatalf("turn_completed seq %d did not follow final chunk seq %d in %#v", completedSeq, lastChunkSeq, events)
	}
	if lastChunkTurn == "" {
		t.Fatalf("final agent chunk lost its turn id in %#v", events)
	}
	if resp := call("sessions.mode", `{"sessionId":"`+sess.ID+`","modeId":"plan"}`); resp.Error != nil {
		t.Fatalf("mode: %+v", resp.Error)
	}
	if resp := call("sessions.config", `{"sessionId":"`+sess.ID+`","optionId":"model","valueId":"m"}`); resp.Error != nil {
		t.Fatalf("config: %+v", resp.Error)
	}
	if resp := call("turns.cancel", `{"sessionId":"`+sess.ID+`"}`); resp.Error != nil {
		t.Fatalf("cancel: %+v", resp.Error)
	}

	// Oversized journal payloads are spilled to config blobs but replayed inline,
	// so the web parseJournalPayload path never sees an empty payloadJson.
	largeText := strings.Repeat("x", store.InlinePayloadLimit+128)
	svc.rt.appendEvent(sess.ID, "", "notice", map[string]any{"kind": "notice", "text": largeText})
	all := call("journal.since", `{"sessionId":"`+sess.ID+`","sinceSeq":0,"limit":500}`)
	var replayed []store.JournalEvent
	_ = json.Unmarshal(all.Result, &replayed)
	foundLarge := false
	for _, ev := range replayed {
		if ev.EventType == "notice" && len(ev.PayloadJSON) > store.InlinePayloadLimit {
			foundLarge = true
		}
	}
	if !foundLarge {
		t.Fatalf("large blob payload was not transparently replayed")
	}
}

func TestRuntimeLoadSessionMissingFallbackStreamsFirstTurn(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	factory := acp.CommandFactoryFunc(func(ctx context.Context, spec acp.CommandSpec) (acp.Command, error) {
		inR, inW := io.Pipe()
		outR, outW := io.Pipe()
		errR, _ := io.Pipe()
		done := make(chan struct{})
		go func() {
			defer close(done)
			defer outW.Close()
			scanner := bufio.NewScanner(inR)
			for scanner.Scan() {
				var frame rpcFrame
				if json.Unmarshal(scanner.Bytes(), &frame) != nil || frame.Method == "" {
					continue
				}
				switch frame.Method {
				case acp.MethodInitialize:
					writeFrame(outW, map[string]any{"jsonrpc": "2.0", "id": frame.ID, "result": map[string]any{"protocolVersion": 1, "agentInfo": map[string]any{"name": "fake-agent", "version": "test"}}})
				case acp.MethodSessionLoad:
					writeFrame(outW, map[string]any{"jsonrpc": "2.0", "id": frame.ID, "error": map[string]any{"code": acp.ErrCodeSessionMissing, "message": "gone"}})
				case acp.MethodSessionNew:
					writeFrame(outW, map[string]any{"jsonrpc": "2.0", "id": frame.ID, "result": map[string]any{"sessionId": "native-fresh"}})
				case acp.MethodSessionPrompt:
					writeFrame(outW, map[string]any{"jsonrpc": "2.0", "method": acp.MethodSessionUpdate, "params": map[string]any{"sessionId": "native-fresh", "update": map[string]any{"sessionUpdate": "agent_message_chunk", "messageId": "m-fallback", "content": map[string]any{"type": "text", "text": "first-turn-ok"}}}})
					writeFrame(outW, map[string]any{"jsonrpc": "2.0", "id": frame.ID, "result": map[string]any{"stopReason": "end_turn"}})
				}
			}
		}()
		return &fakeACPCommand{stdin: inW, stdout: outR, stderr: errR, done: done}, nil
	})
	lister := func(context.Context) []supervisor.AgentStatus {
		return []supervisor.AgentStatus{{ID: "fake", Installed: true, Launchable: true, ACPCommand: []string{"fake"}}}
	}
	svc := NewServiceWithOptions(st, "test", ServiceOptions{Factory: factory, AgentLister: lister})
	defer svc.Shutdown()

	cwd := t.TempDir()
	wsID, err := st.EnsureWorkspace(ctx, cwd)
	if err != nil {
		t.Fatal(err)
	}
	sess, err := st.CreateSession(ctx, store.CreateSessionInput{
		WorkspaceID:     wsID,
		ProfileID:       "fake",
		NativeSessionID: "stale-native-id",
	})
	if err != nil {
		t.Fatal(err)
	}

	resp := svc.HandleRPC(ctx, protocol.RPCRequest{
		ID:     "p1",
		Method: "sessions.prompt",
		Params: json.RawMessage(`{"sessionId":"` + sess.ID + `","prompt":"hello"}`),
	})
	if resp.Error != nil {
		t.Fatalf("prompt failed: %+v", resp.Error)
	}

	deadline := time.Now().Add(2 * time.Second)
	var sawChunk, sawCompleted bool
	for time.Now().Before(deadline) {
		r := svc.HandleRPC(ctx, protocol.RPCRequest{
			ID:     "j",
			Method: "journal.since",
			Params: json.RawMessage(`{"sessionId":"` + sess.ID + `","sinceSeq":0,"limit":100}`),
		})
		var events []store.JournalEvent
		_ = json.Unmarshal(r.Result, &events)
		for _, ev := range events {
			if ev.EventType == "agent_message_chunk" && strings.Contains(ev.PayloadJSON, "first-turn-ok") {
				sawChunk = true
			}
			if ev.EventType == "turn_completed" {
				sawCompleted = true
			}
		}
		if sawChunk && sawCompleted {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !sawChunk || !sawCompleted {
		t.Fatalf("fallback session missed first-turn events: sawChunk=%v sawCompleted=%v", sawChunk, sawCompleted)
	}
}

func strconvQuote(v string) string { b, _ := json.Marshal(v); return string(b) }

// TestProcessSurvivesRPCContextCancellation is the P0-1 regression test: the
// ACP process must be bound to the runtime lifecycle, never to the single-RPC
// context. Cancelling the RPC context right after spawn/prompt returns must
// leave the process alive and fully functional for later turns.
func TestProcessSurvivesRPCContextCancellation(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	var mu sync.Mutex
	var launchCtx context.Context
	factory := acp.CommandFactoryFunc(func(ctx context.Context, spec acp.CommandSpec) (acp.Command, error) {
		mu.Lock()
		launchCtx = ctx
		mu.Unlock()
		return newFakeACPCommand(), nil
	})
	lister := func(context.Context) []supervisor.AgentStatus {
		return []supervisor.AgentStatus{{ID: "fake", Installed: true, Launchable: true, ACPCommand: []string{"fake"}}}
	}
	svc := NewServiceWithOptions(st, "test", ServiceOptions{BlobDir: filepath.Join(t.TempDir(), "blobs"), Factory: factory, AgentLister: lister})
	defer svc.Shutdown()

	cwd := t.TempDir()
	spawnCtx, cancelSpawn := context.WithCancel(ctx)
	spawned := svc.HandleRPC(spawnCtx, protocol.RPCRequest{ID: "s", Method: "sessions.spawn", Params: json.RawMessage(`{"agentId":"fake","cwd":` + strconvQuote(cwd) + `}`)})
	if spawned.Error != nil {
		t.Fatalf("spawn: %+v", spawned.Error)
	}
	var spawnResult struct {
		Session store.Session `json:"session"`
	}
	if err := json.Unmarshal(spawned.Result, &spawnResult); err != nil {
		t.Fatal(err)
	}
	sessID := spawnResult.Session.ID
	// The RPC returns; the tunnel/http layer immediately cancels the request
	// context. In the buggy version this killed the process within ~32 ms.
	cancelSpawn()
	time.Sleep(120 * time.Millisecond)

	mu.Lock()
	captured := launchCtx
	mu.Unlock()
	if captured == nil {
		t.Fatal("factory never launched a process")
	}
	select {
	case <-captured.Done():
		t.Fatal("process launch context was cancelled with the RPC context — P0-1 regression")
	default:
	}

	// A follow-up prompt on a fresh short-lived RPC context must still reach a
	// live process and complete a turn.
	promptCtx, cancelPrompt := context.WithCancel(ctx)
	p1 := svc.HandleRPC(promptCtx, protocol.RPCRequest{ID: "p1", Method: "sessions.prompt", Params: json.RawMessage(`{"sessionId":"` + sessID + `","prompt":"hi","commandId":"lc-1"}`)})
	cancelPrompt()
	if p1.Error != nil {
		t.Fatalf("prompt after rpc cancel: %+v", p1.Error)
	}

	// Approve the pending permission with yet another cancellable context so
	// the turn can finish; then verify turn_completed lands in the journal.
	deadline := time.Now().Add(3 * time.Second)
	var events []store.JournalEvent
	var approvalID string
	var permissionRaw json.RawMessage
	for time.Now().Before(deadline) {
		resp := svc.HandleRPC(ctx, protocol.RPCRequest{ID: "j", Method: "journal.since", Params: json.RawMessage(`{"sessionId":"` + sessID + `","sinceSeq":0,"limit":200}`)})
		_ = json.Unmarshal(resp.Result, &events)
		for _, ev := range events {
			if ev.EventType == "permission_request" {
				var payload struct {
					ApprovalID string
					Permission struct {
						RequestID json.RawMessage `json:"requestId"`
					} `json:"permission"`
				}
				if json.Unmarshal([]byte(ev.PayloadJSON), &payload) == nil {
					approvalID = payload.ApprovalID
					permissionRaw = payload.Permission.RequestID
				}
			}
		}
		if permissionRaw != nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if permissionRaw == nil {
		t.Fatal("process died or never emitted permission_request after rpc cancel")
	}
	var rawID any
	_ = json.Unmarshal(permissionRaw, &rawID)
	answer, _ := json.Marshal(map[string]any{"sessionId": sessID, "requestId": rawID, "optionId": "allow"})
	if resp := svc.HandleRPC(ctx, protocol.RPCRequest{ID: "raw", Method: "approvals.respond", Params: answer}); resp.Error == nil || resp.Error.Code != "approval_not_found" {
		t.Fatalf("raw approval must fail: %+v", resp.Error)
	}
	answer, _ = json.Marshal(map[string]any{"sessionId": sessID, "approvalId": approvalID, "optionId": "allow"})
	if resp := svc.HandleRPC(ctx, protocol.RPCRequest{ID: "a", Method: "approvals.respond", Params: answer}); resp.Error != nil {
		t.Fatalf("approval after cancel: %+v", resp.Error)
	}
	deadline = time.Now().Add(3 * time.Second)
	completed := false
	for time.Now().Before(deadline) {
		resp := svc.HandleRPC(ctx, protocol.RPCRequest{ID: "j2", Method: "journal.since", Params: json.RawMessage(`{"sessionId":"` + sessID + `","sinceSeq":0,"limit":300}`)})
		_ = json.Unmarshal(resp.Result, &events)
		for _, ev := range events {
			if ev.EventType == "turn_completed" {
				completed = true
			}
		}
		if completed {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !completed {
		t.Fatal("turn never completed — process did not survive RPC cancellation")
	}

	// SetMode / CancelTurn keep working on the surviving process.
	if resp := svc.HandleRPC(ctx, protocol.RPCRequest{ID: "m", Method: "sessions.mode", Params: json.RawMessage(`{"sessionId":"` + sessID + `","modeId":"plan"}`)}); resp.Error != nil {
		t.Fatalf("set mode after cancel: %+v", resp.Error)
	}
	if resp := svc.HandleRPC(ctx, protocol.RPCRequest{ID: "c", Method: "turns.cancel", Params: json.RawMessage(`{"sessionId":"` + sessID + `"}`)}); resp.Error != nil {
		t.Fatalf("cancel after cancel: %+v", resp.Error)
	}
	// Process exit must not have been journaled.
	for _, ev := range events {
		if ev.EventType == "process_exit" {
			t.Fatal("process_exit was journaled even though the process must still be alive")
		}
	}
}

// TestSpawnFailureLeavesNoZombieSession is the P1-3 regression test: a spawn
// whose process or handshake fails must roll back the empty session row.
func TestSpawnFailureLeavesNoZombieSession(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	factory := acp.CommandFactoryFunc(func(ctx context.Context, spec acp.CommandSpec) (acp.Command, error) {
		// A command whose stdio closes immediately: initialize can never
		// succeed, so the handshake fails.
		inR, inW := io.Pipe()
		outR, outW := io.Pipe()
		errR, _ := io.Pipe()
		done := make(chan struct{})
		close(done)
		_ = inW.Close()
		_ = outW.Close()
		_ = inR.Close()
		return &fakeACPCommand{stdin: inW, stdout: outR, stderr: errR, done: done}, nil
	})
	lister := func(context.Context) []supervisor.AgentStatus {
		return []supervisor.AgentStatus{{ID: "fake", Installed: true, Launchable: true, ACPCommand: []string{"fake"}}}
	}
	svc := NewServiceWithOptions(st, "test", ServiceOptions{Factory: factory, AgentLister: lister})
	defer svc.Shutdown()

	spawned := svc.HandleRPC(ctx, protocol.RPCRequest{ID: "s", Method: "sessions.spawn", Params: json.RawMessage(`{"agentId":"fake","cwd":` + strconvQuote(t.TempDir()) + `}`)})
	if spawned.Error == nil {
		t.Fatal("spawn with a dead process must fail")
	}
	sessions, err := st.ListSessions(ctx, store.ListSessionsFilter{Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	for _, sess := range sessions {
		if sess.ProfileID == "fake" {
			t.Fatalf("zombie session survived failed spawn: %+v", sess)
		}
	}

	// Spawning an agent that is not launchable must fail before persisting.
	spawned2 := svc.HandleRPC(ctx, protocol.RPCRequest{ID: "s2", Method: "sessions.spawn", Params: json.RawMessage(`{"agentId":"ghost","cwd":` + strconvQuote(t.TempDir()) + `}`)})
	if spawned2.Error == nil || spawned2.Error.Code != "agent_not_installed" {
		t.Fatalf("unknown agent spawn must be agent_not_installed, got %+v", spawned2.Error)
	}
	sessions, _ = st.ListSessions(ctx, store.ListSessionsFilter{Limit: 50})
	for _, sess := range sessions {
		if sess.ProfileID == "ghost" {
			t.Fatalf("zombie session for unknown agent: %+v", sess)
		}
	}
}

// TestSubagentModeRejectedAndConfigValidated covers P1-7 backend rules.
func TestSubagentModeRejectedAndConfigValidated(t *testing.T) {
	ctx := context.Background()
	_, service, engine := subagentFixture(t)
	sess, err := engine.CreateSession(ctx, "explore", t.TempDir(), "child", "", "")
	if err != nil {
		t.Fatal(err)
	}
	call := func(method, params string) protocol.RPCResponse {
		return service.HandleRPC(ctx, protocol.RPCRequest{ID: method, Method: method, Params: json.RawMessage(params)})
	}
	if resp := call("sessions.mode", `{"sessionId":"`+sess.ID+`","modeId":"plan"}`); resp.Error == nil || resp.Error.Code != "bad_params" {
		t.Fatalf("subagent mode must be rejected with bad_params, got %+v", resp.Error)
	}
	if resp := call("sessions.config", `{"sessionId":"`+sess.ID+`","optionId":"model","valueId":"garbage-model"}`); resp.Error == nil {
		t.Fatal("garbage model must be rejected")
	}
	if resp := call("sessions.config", `{"sessionId":"`+sess.ID+`","optionId":"model","valueId":"mock::m"}`); resp.Error != nil {
		t.Fatalf("valid model rejected: %+v", resp.Error)
	}
	if resp := call("sessions.config", `{"sessionId":"`+sess.ID+`","optionId":"effort","valueId":"extreme"}`); resp.Error == nil {
		t.Fatal("invalid effort must be rejected")
	}
	if resp := call("sessions.config", `{"sessionId":"`+sess.ID+`","optionId":"effort","valueId":"high"}`); resp.Error != nil {
		t.Fatalf("valid effort rejected: %+v", resp.Error)
	}
}

// TestLocalHandlerMapsRPCErrorCodes covers the P2-4 HTTP status mapping.
func TestLocalHandlerMapsRPCErrorCodes(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	svc := NewServiceWithOptions(st, "test", ServiceOptions{})
	defer svc.Shutdown()
	handler := svc.LocalHandler("tok")

	post := func(method string, params string) int {
		req := httptest.NewRequest(http.MethodPost, "/api/rpc", strings.NewReader(`{"method":"`+method+`","params":`+params+`}`))
		req.Header.Set("Authorization", "Bearer tok")
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, req)
		return recorder.Code
	}
	if got := post("sessions.mode", `{"sessionId":"x","modeId":"y"}`); got != http.StatusBadRequest && got != http.StatusNotFound {
		// session "x" does not exist: session_not_found → 404
		t.Fatalf("missing session status=%d", got)
	}
	if got := post("no.such.method", `{}`); got != http.StatusNotFound {
		t.Fatalf("unknown method status=%d, want 404", got)
	}
	if got := post("approvals.respond", `{"sessionId":"missing","requestId":"r","optionId":"allow"}`); got != http.StatusNotFound && got != http.StatusConflict {
		t.Fatalf("missing approval status=%d", got)
	}
}
