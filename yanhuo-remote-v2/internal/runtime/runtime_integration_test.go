package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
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
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "state.db"))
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
		return []supervisor.AgentStatus{{ID: "fake", Installed: true, ACPCommand: []string{"fake"}}}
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
	var rawID any
	_ = json.Unmarshal(permission.Permission.RequestID, &rawID)
	req, _ := json.Marshal(map[string]any{"sessionId": sess.ID, "requestId": rawID, "optionId": "allow"})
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
		return []supervisor.AgentStatus{{ID: "fake", Installed: true, ACPCommand: []string{"fake"}}}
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
