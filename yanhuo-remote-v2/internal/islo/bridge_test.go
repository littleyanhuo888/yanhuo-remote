package islo

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

var testCfg = Config{Factory: "fac", Harness: "codex", Model: "openai/gpt-6.2-astra", ModelProvider: "islo_inference"}

// testBridge drives one Bridge over real pipes, the way hostd does.
type testBridge struct {
	t                  *testing.T
	store              *MappingStore
	bridge             *Bridge
	stdin              io.WriteCloser
	writeMu            sync.Mutex
	responsesMu        sync.Mutex
	responses          map[string]chan json.RawMessage
	notes              chan map[string]any
	permissionRequests chan map[string]any
	permissionMu       sync.Mutex
	permissionOption   string
	stderr             *bytes.Buffer
	done               chan struct{}
	closeOnce          sync.Once
}

var authFailure = &APIError{Kind: ErrKindAuth, Message: "Islo 未登录或登录已过期,请在主机上运行 islo login"}
var networkFailure = &APIError{Kind: ErrKindNetwork, Message: "无法连接 Islo API(网络错误或超时)"}

func startBridge(t *testing.T, fake *fakeIslo, dir string) *testBridge {
	t.Helper()
	inRead, inWrite, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	outRead, outWrite, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	tb := &testBridge{t: t, store: NewMappingStore(dir), stdin: inWrite, responses: map[string]chan json.RawMessage{}, notes: make(chan map[string]any, 256), permissionRequests: make(chan map[string]any, 16), permissionOption: "authorize-workspace", done: make(chan struct{})}
	var stderr bytes.Buffer
	logger := log.New(&stderr, "islo-acp: ", 0)
	bridge := NewBridge(fake, tb.store, testCfg, outWrite, logger)
	bridge.ShareFactory = fake
	bridge.PollMin, bridge.PollMax = 5*time.Millisecond, 15*time.Millisecond
	bridge.ReconcileWait = 250 * time.Millisecond
	bridge.EmptyAfter = 80 * time.Millisecond
	bridge.TurnTimeout = 5 * time.Second
	tb.bridge = bridge
	go func() {
		defer close(tb.done)
		defer outWrite.Close()
		_ = bridge.Serve(context.Background(), inRead)
	}()
	go func() {
		reader := bufio.NewReader(outRead)
		for {
			line, err := reader.ReadBytes('\n')
			if len(bytes.TrimSpace(line)) > 0 {
				var frame struct {
					ID     json.RawMessage `json:"id"`
					Method string          `json:"method"`
					Params map[string]any  `json:"params"`
				}
				if err := json.Unmarshal(line, &frame); err != nil {
					t.Errorf("stdout line is not a JSON-RPC frame: %q", line)
					continue
				}
				if frame.Method == "" {
					id := strings.Trim(string(frame.ID), `"`)
					tb.responsesMu.Lock()
					ch := tb.responses[id]
					tb.responsesMu.Unlock()
					if ch != nil {
						ch <- append(json.RawMessage(nil), line...)
					}
					continue
				}
				if frame.Method == "session/request_permission" {
					tb.permissionRequests <- frame.Params
					go tb.answerPermission(frame.ID)
					continue
				}
				tb.notes <- frame.Params
			}
			if err != nil {
				return
			}
		}
	}()
	return tb
}

func (tb *testBridge) writeFrame(frame []byte) {
	tb.writeMu.Lock()
	defer tb.writeMu.Unlock()
	if _, err := tb.stdin.Write(append(frame, byte('\n'))); err != nil {
		tb.t.Fatalf("write bridge frame: %v", err)
	}
}

func (tb *testBridge) answerPermission(id json.RawMessage) {
	tb.permissionMu.Lock()
	option := tb.permissionOption
	tb.permissionMu.Unlock()
	if option == "" {
		option = "authorize-workspace"
	}
	frame := []byte(`{"jsonrpc":"2.0","id":` + string(id) + `,"result":{"outcome":{"outcome":"selected","optionId":"` + option + `"}}}`)
	tb.writeFrame(frame)
}

func (tb *testBridge) setPermissionOption(option string) {
	tb.permissionMu.Lock()
	tb.permissionOption = option
	tb.permissionMu.Unlock()
}

type wireResponse struct {
	ID     json.RawMessage `json:"id"`
	Result json.RawMessage `json:"result"`
	Error  *rpcError       `json:"error"`
}

func (tb *testBridge) send(id string, method string, params any, expectReply bool) *wireResponse {
	tb.t.Helper()
	tb.responsesMu.Lock()
	ch := tb.responses[id]
	if ch == nil {
		ch = make(chan json.RawMessage, 1)
		tb.responses[id] = ch
	}
	tb.responsesMu.Unlock()
	frame := map[string]any{"jsonrpc": "2.0", "method": method}
	if expectReply {
		frame["id"] = id
	}
	if params != nil {
		frame["params"] = params
	}
	encoded, _ := json.Marshal(frame)
	if _, err := tb.stdin.Write(append(encoded, '\n')); err != nil {
		tb.t.Fatalf("write %s: %v", method, err)
	}
	if !expectReply {
		return nil
	}
	select {
	case raw := <-ch:
		var resp wireResponse
		if err := json.Unmarshal(raw, &resp); err != nil {
			tb.t.Fatalf("response to %s: %v", method, err)
		}
		return &resp
	case <-time.After(8 * time.Second):
		tb.t.Fatalf("no response to %s (id %s)", method, id)
		return nil
	}
}

// sendAsync issues a request on a goroutine and returns its response later,
// for requests that block while a reply is generated.
func (tb *testBridge) sendAsync(id string, method string, params any) <-chan *wireResponse {
	out := make(chan *wireResponse, 1)
	go func() { out <- tb.send(id, method, params, true) }()
	return out
}

// waitUntil polls cond until it holds.
func waitUntil(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func (tb *testBridge) newSession() string {
	tb.t.Helper()
	resp := tb.send("new", "session/new", map[string]any{"cwd": tb.t.TempDir(), "mcpServers": []any{map[string]any{"name": "local", "env": []any{map[string]any{"name": "SECRET", "value": "leak-me"}}}}}, true)
	if resp.Error != nil {
		tb.t.Fatalf("session/new: %v", resp.Error.Message)
	}
	var result struct {
		SessionID string `json:"sessionId"`
	}
	_ = json.Unmarshal(resp.Result, &result)
	if result.SessionID == "" {
		tb.t.Fatal("session/new returned no sessionId")
	}
	return result.SessionID
}

func textBlocks(text string) []map[string]any {
	return []map[string]any{{"type": "text", "text": text}}
}

func (tb *testBridge) prompt(id, sessionID, text string) *wireResponse {
	return tb.send(id, "session/prompt", map[string]any{"sessionId": sessionID, "prompt": textBlocks(text)}, true)
}

// promptAsync issues a prompt on a goroutine, for turns that are still
// generating when the test wants to act.
func (tb *testBridge) promptAsync(id, sessionID, text string) <-chan *wireResponse {
	out := make(chan *wireResponse, 1)
	go func() { out <- tb.prompt(id, sessionID, text) }()
	return out
}

func stopReason(t *testing.T, resp *wireResponse) string {
	t.Helper()
	var result struct {
		StopReason string `json:"stopReason"`
	}
	if err := json.Unmarshal(resp.Result, &result); err != nil {
		t.Fatalf("prompt result: %v (error: %+v)", err, resp.Error)
	}
	return result.StopReason
}

// agentText collects the text of every agent_message_chunk notification.
func agentText(notes []map[string]any) string {
	var out strings.Builder
	for _, n := range notes {
		update, _ := n["update"].(map[string]any)
		if update["sessionUpdate"] != "agent_message_chunk" {
			continue
		}
		content, _ := update["content"].(map[string]any)
		out.WriteString(content["text"].(string))
	}
	return out.String()
}

func (tb *testBridge) drainNotes() []map[string]any {
	var out []map[string]any
	for {
		select {
		case n := <-tb.notes:
			out = append(out, n)
			continue
		default:
			return out
		}
	}
}

func (tb *testBridge) close() {
	tb.closeOnce.Do(func() {
		_ = tb.stdin.Close()
		select {
		case <-tb.done:
		case <-time.After(5 * time.Second):
			tb.t.Error("bridge did not exit after stdin closed")
		}
	})
}

func TestInitializeAndSessionNewDoNotTouchTheRemoteConversation(t *testing.T) {
	fake := newFakeIslo()
	tb := startBridge(t, fake, t.TempDir())
	defer tb.close()

	resp := tb.send("1", "initialize", map[string]any{"protocolVersion": 1}, true)
	if resp.Error != nil || !strings.Contains(string(resp.Result), `"loadSession":true`) {
		t.Fatalf("initialize: %+v", resp)
	}
	sessionID := tb.newSession()
	if !sessionIDRe.MatchString(sessionID) {
		t.Fatalf("session id %q is not a UUID", sessionID)
	}
	// The id is stable: it is on disk before any prompt.
	m, err := tb.store.Load(sessionID)
	if err != nil || m.RunID != "" || m.CreateKey == "" {
		t.Fatalf("mapping after session/new: %+v %v", m, err)
	}
	if len(fake.runIDs()) != 0 {
		t.Fatalf("session/new created a remote conversation: %v", fake.runIDs())
	}
	// Neither the cwd nor the local MCP credentials leave the host.
	for _, c := range fake.calls {
		if b, _ := json.Marshal(c.Body); strings.Contains(string(b), "leak-me") || strings.Contains(string(b), "private-repo") {
			t.Fatalf("host data was forwarded: %s", b)
		}
		if strings.Contains(c.Path, "private-repo") {
			t.Fatalf("cwd leaked into a request path: %s", c.Path)
		}
	}
}

func TestFirstTurnCreatesRunAndFollowUpsStayOnIt(t *testing.T) {
	fake := newFakeIslo()
	dir := t.TempDir()
	tb := startBridge(t, fake, dir)
	sessionID := tb.newSession()

	fake.reply = "收到"
	resp := tb.prompt("p1", sessionID, "记住 K7Q2")
	if resp.Error != nil {
		t.Fatalf("prompt 1: %v", resp.Error.Message)
	}
	if got := stopReason(t, resp); got != "end_turn" {
		t.Fatalf("stopReason = %q", got)
	}
	m, _ := tb.store.Load(sessionID)
	if len(fake.runIDs()) != 1 || m.RunID != fake.runIDs()[0] {
		t.Fatalf("run id not persisted: mapping %+v runs %v", m, fake.runIDs())
	}
	if got := agentText(tb.drainNotes()); got != "收到" {
		t.Fatalf("turn 1 text = %q", got)
	}
	// The first turn creates the conversation with the text as its title
	// seed — creating starts no turn — and then sends the text as a normal
	// message.
	body := fake.bodyOf("POST", "/agent-chats", 0)
	if body["message"] != "记住 K7Q2" || body["idempotency_key"] != m.CreateKey || body["harness"] != "codex" || body["model"] != testCfg.Model || body["model_provider"] != "islo_inference" {
		t.Fatalf("create body = %v", body)
	}
	first := fake.bodyOf("POST", "/messages", 0)
	firstText, _ := first["text"].(string)
	if !strings.HasSuffix(firstText, "\n\n记住 K7Q2") || first["idempotency_key"] != StableKey(sessionID, "turn/1") {
		t.Fatalf("first message body = %v", first)
	}
	mcp, _ := first["mcp"].([]any)
	if len(mcp) != 1 {
		t.Fatalf("workspace MCP entry missing from first message: %v", first)
	}

	// The second turn goes to /messages on the same run with its own stable
	// key, and only the new answer comes back.
	fake.reply = "K7Q2"
	resp = tb.prompt("p2", sessionID, "刚才的字符串是什么？")
	if resp.Error != nil {
		t.Fatalf("prompt 2: %v", resp.Error.Message)
	}
	notes := tb.drainNotes()
	if got := agentText(notes); got != "K7Q2" {
		t.Fatalf("turn 2 text = %q, notes %+v", got, notes)
	}
	if len(fake.runIDs()) != 1 || fake.callCount("POST", "/agent-chats") != 1 {
		t.Fatalf("follow-up created another conversation: runs %v", fake.runIDs())
	}
	key := fake.bodyOf("POST", "/messages", 1)["idempotency_key"]
	if key != StableKey(sessionID, "turn/2") {
		t.Fatalf("turn 2 key = %v", key)
	}
	if all := fake.pathsOf("/messages"); len(all) != 2 || !strings.HasPrefix(all[0], "/factories/fac/line-runs/"+m.RunID+"/messages") || !strings.HasPrefix(all[1], "/factories/fac/line-runs/"+m.RunID+"/messages") {
		t.Fatalf("messages paths = %v", all)
	}
	tb.close()
}

func TestOlderAnswerAndUserEchoAreNeverThisTurnsOutput(t *testing.T) {
	fake := newFakeIslo()
	tb := startBridge(t, fake, t.TempDir())
	defer tb.close()
	sessionID := tb.newSession()
	fake.reply = "旧回答"
	if resp := tb.prompt("p1", sessionID, "第一问"); resp.Error != nil {
		t.Fatal(resp.Error.Message)
	}
	tb.drainNotes()
	// A turn whose reply is textless: nothing older may be replayed as it.
	fake.reply, fake.replyStatus, fake.userError = "", "succeeded", ""
	resp := tb.prompt("p2", sessionID, "第二问")
	if resp.Error != nil {
		t.Fatal(resp.Error.Message)
	}
	notes := tb.drainNotes()
	if got := agentText(notes); strings.Contains(got, "旧回答") || strings.Contains(got, "第二问") {
		t.Fatalf("stale text replayed: %q", got)
	}
}

func TestJudgeBoundary(t *testing.T) {
	item := func(kind, id, status, text string) convItem {
		it := convItem{Kind: kind, ID: id, Status: status}
		if text != "" {
			it.DisplayText = &text
			it.Text = text
		}
		return it
	}
	c := &conversation{Items: []convItem{
		item("user_message", "u1", "", "第一问"),
		item("manager_message", "m1", "succeeded", "旧回答"),
		item("user_message", "u2", "", "第二问"),
		item("manager_message", "m2", "succeeded", "新回答"),
	}}
	v := judge(c, "u2")
	if !v.settled || v.text != "新回答" || v.boundary != 2 {
		t.Fatalf("judge = %+v", v)
	}
	if v := judge(c, "missing-id"); v.settled || v.text != "" {
		t.Fatalf("unknown boundary must not settle: %+v", v)
	}
	c.ManagerRunning = true
	c.Composer = &struct {
		State  string `json:"state"`
		ItemID string `json:"item_id"`
	}{State: "working"}
	if v := judge(c, "u2"); v.settled {
		t.Fatalf("a working conversation is not settled: %+v", v)
	}
	c.ManagerRunning, c.Composer = false, nil
	c.Items = append(c.Items, item("manager_message", "m3", "cancelled", ""))
	if v := judge(c, "u2"); !v.cancelled {
		t.Fatalf("cancel not detected: %+v", v)
	}
	c.Items[4].Status = "failed"
	c.Items[4].UserError = ptr("额度不足")
	if v := judge(c, "u2"); !v.failed || v.errMsg != "额度不足" {
		t.Fatalf("failure not detected: %+v", v)
	}
}

func ptr(s string) *string { return &s }

func TestRestartRestoresTheSameRemoteConversation(t *testing.T) {
	fake := newFakeIslo()
	dir := t.TempDir()
	first := startBridge(t, fake, dir)
	sessionID := first.newSession()
	fake.reply = "收到"
	if resp := first.prompt("p1", sessionID, "记住 R4T9"); resp.Error != nil {
		t.Fatal(resp.Error.Message)
	}
	runID := fake.runIDs()[0]
	first.close()

	// A new process, same state directory.
	second := startBridge(t, fake, dir)
	resp := second.send("load", "session/load", map[string]any{"sessionId": sessionID}, true)
	if resp.Error != nil {
		t.Fatalf("session/load: %v", resp.Error.Message)
	}
	fake.reply = "R4T9"
	resp = second.prompt("p2", sessionID, "刚才让你记住的字符串是什么？")
	if resp.Error != nil {
		t.Fatal(resp.Error.Message)
	}
	if got := agentText(second.drainNotes()); got != "R4T9" {
		t.Fatalf("text after restart = %q", got)
	}
	m, _ := second.store.Load(sessionID)
	if m.RunID != runID || fake.callCount("POST", "/agent-chats") != 1 || fake.callCount("POST", "/messages") != 2 {
		t.Fatalf("restart did not continue run %s: mapping %+v, create calls %d", runID, m, fake.callCount("POST", "/agent-chats"))
	}
	second.close()

	// The first-turn key is stable across processes, so a retried create is
	// idempotent.
	if m.CreateKey != StableKey(sessionID, "create") {
		t.Fatal("create key is not stable")
	}
}

func TestLoadNeverFallsBackToANewSession(t *testing.T) {
	fake := newFakeIslo()
	dir := t.TempDir()
	first := startBridge(t, fake, dir)
	sessionID := first.newSession()
	fake.reply = "收到"
	if resp := first.prompt("p1", sessionID, "你好"); resp.Error != nil {
		t.Fatal(resp.Error.Message)
	}
	first.close()

	second := startBridge(t, fake, dir)
	defer second.close()

	// Unknown session: an Islo error, never the ACP session-missing code the
	// host treats as "go ahead and create a new one".
	resp := second.send("l1", "session/load", map[string]any{"sessionId": NewSessionID()}, true)
	if resp.Error == nil || resp.Error.Code != codeIslo {
		t.Fatalf("unknown session: %+v", resp)
	}
	if !strings.Contains(resp.Error.Message, "islo_session_lost") {
		t.Fatalf("unexpected message: %s", resp.Error.Message)
	}

	// Auth failure while re-reading.
	fake.fail["/conversation"] = authFailure
	resp = second.send("l2", "session/load", map[string]any{"sessionId": sessionID}, true)
	if resp.Error == nil || resp.Error.Code == -32002 || !strings.Contains(resp.Error.Message, "islo_not_authenticated") {
		t.Fatalf("auth failure on load: %+v", resp)
	}
	// Network failure while re-reading.
	fake.fail["/conversation"] = networkFailure
	if resp = second.send("l3", "session/load", map[string]any{"sessionId": sessionID}, true); resp.Error == nil || !strings.Contains(resp.Error.Message, "islo_network") {
		t.Fatalf("network failure on load: %+v", resp)
	}
	// Conversation deleted remotely.
	fake.fail["/conversation"] = &APIError{Kind: ErrKindNotFound, Status: 404}
	if resp = second.send("l4", "session/load", map[string]any{"sessionId": sessionID}, true); resp.Error == nil || !strings.Contains(resp.Error.Message, "islo_not_found") {
		t.Fatalf("deleted conversation on load: %+v", resp)
	}
	if n := fake.callCount("POST", "/agent-chats"); n != 1 {
		t.Fatalf("a failed load created %d new conversations", n-1)
	}
}

func TestAuthFailureIsReportedWhereItHappens(t *testing.T) {
	fake := newFakeIslo()
	fake.fail["/factories"] = authFailure
	tb := startBridge(t, fake, t.TempDir())
	defer tb.close()
	resp := tb.send("n", "session/new", map[string]any{}, true)
	if resp.Error == nil || !strings.Contains(resp.Error.Message, "islo_not_authenticated") || !strings.Contains(resp.Error.Message, "islo login") {
		t.Fatalf("session/new: %+v", resp)
	}

	fake.fail = map[string]error{"/agent-chats": authFailure}
	tb2 := startBridge(t, fake, t.TempDir())
	defer tb2.close()
	sessionID := tb2.newSession()
	resp = tb2.prompt("p", sessionID, "你好")
	if resp.Error == nil || resp.Error.Code != codeIslo || !strings.Contains(resp.Error.Message, "islo_not_authenticated") {
		t.Fatalf("prompt: %+v", resp)
	}
	m, _ := tb2.store.Load(sessionID)
	// No run was created; the turn stays inflight so the next prompt
	// reconciles instead of assuming nothing was sent.
	if m.RunID != "" || m.InflightSeq != 1 {
		t.Fatalf("a failed create must leave no run: %+v", m)
	}
}

func TestCancelStopsTheRemoteTurnAndTheConversationContinues(t *testing.T) {
	fake := newFakeIslo()
	fake.workingPolls = 1_000_000
	tb := startBridge(t, fake, t.TempDir())
	defer tb.close()
	sessionID := tb.newSession()
	prompt := tb.promptAsync("p1", sessionID, "写一篇长文")
	waitUntil(t, "the message to be sent", func() bool { return fake.callCount("POST", "/messages") == 1 })
	waitUntil(t, "the first conversation read", func() bool { return fake.callCount("GET", "/conversation") >= 1 })

	tb.send("", "session/cancel", map[string]any{"sessionId": sessionID}, false)
	resp := <-prompt
	if resp.Error != nil {
		t.Fatalf("cancelled prompt: %v", resp.Error.Message)
	}
	if got := stopReason(t, resp); got != "cancelled" {
		t.Fatalf("stopReason = %q", got)
	}
	if fake.callCount("POST", "/manager-turn/stop") != 1 {
		t.Fatalf("stop calls = %d", fake.callCount("POST", "/manager-turn/stop"))
	}
	m, _ := tb.store.Load(sessionID)
	if m.InflightSeq != 0 {
		t.Fatalf("confirmed stop must clear the inflight turn: %+v", m)
	}
	if !strings.Contains(string(resp.Result), `"cloudStopConfirmed":true`) {
		t.Fatalf("result = %s", resp.Result)
	}

	// The same conversation keeps working afterwards.
	fake.mu.Lock()
	fake.workingPolls, fake.reply = 1, "继续"
	fake.mu.Unlock()
	resp = tb.prompt("p2", sessionID, "继续")
	if resp.Error != nil || stopReason(t, resp) != "end_turn" {
		t.Fatalf("prompt after cancel: %+v %s", resp.Error, resp.Result)
	}
	if got := agentText(tb.drainNotes()); got != "继续" {
		t.Fatalf("text after cancel = %q", got)
	}
}

func TestCancelDistinguishesLocalStopFromCloudConfirmation(t *testing.T) {
	fake := newFakeIslo()
	fake.workingPolls, fake.stopErr = 1_000_000, networkFailure
	tb := startBridge(t, fake, t.TempDir())
	defer tb.close()
	sessionID := tb.newSession()
	prompt := tb.promptAsync("p1", sessionID, "写一篇长文")
	waitUntil(t, "the message to be sent", func() bool { return fake.callCount("POST", "/messages") == 1 })
	waitUntil(t, "the first conversation read", func() bool { return fake.callCount("GET", "/conversation") >= 1 })
	tb.send("", "session/cancel", map[string]any{"sessionId": sessionID}, false)
	resp := <-prompt
	if resp.Error != nil || stopReason(t, resp) != "cancelled" {
		t.Fatalf("unconfirmed cancel: %+v %s", resp.Error, resp.Result)
	}
	if strings.Contains(string(resp.Result), `"cloudStopConfirmed":true`) {
		t.Fatalf("an unconfirmed stop reported as confirmed: %s", resp.Result)
	}
	notes := tb.drainNotes()
	if n := agentText(notes); !strings.Contains(n, "云端尚未确认停止") {
		t.Fatalf("the user was not told the cloud stop is unconfirmed: %q", n)
	}
	m, _ := tb.store.Load(sessionID)
	if m.InflightSeq != 1 {
		t.Fatalf("unconfirmed stop must keep the inflight turn: %+v", m)
	}

	// The next message reconciles first instead of stacking onto the running
	// turn: it stops the remote turn, waits for idle, then sends once.
	fake.mu.Lock()
	fake.stopErr, fake.reply, fake.workingPolls = nil, "之后", 1
	fake.mu.Unlock()
	resp = tb.prompt("p2", sessionID, "再问")
	if resp.Error != nil {
		t.Fatalf("prompt after unconfirmed stop: %v", resp.Error.Message)
	}
	if fake.callCount("POST", "/messages") != 2 || fake.callCount("POST", "/manager-turn/stop") != 2 {
		t.Fatalf("messages=%d stop=%d", fake.callCount("POST", "/messages"), fake.callCount("POST", "/manager-turn/stop"))
	}
}

func TestBusyTurnIsNeverStacked(t *testing.T) {
	fake := newFakeIslo()
	fake.workingPolls, fake.stopErr = 1_000_000, networkFailure
	tb := startBridge(t, fake, t.TempDir())
	defer tb.close()
	sessionID := tb.newSession()
	prompt := tb.promptAsync("p1", sessionID, "写一篇长文")
	waitUntil(t, "the message to be sent", func() bool { return fake.callCount("POST", "/messages") == 1 })
	tb.send("", "session/cancel", map[string]any{"sessionId": sessionID}, false)
	<-prompt
	// The remote turn is still running and cannot be stopped.
	resp := tb.prompt("p2", sessionID, "追加")
	if resp.Error == nil || !strings.Contains(resp.Error.Message, "islo_busy") {
		t.Fatalf("expected islo_busy, got %+v", resp)
	}
	if fake.callCount("POST", "/messages") != 1 {
		t.Fatalf("a second message was sent onto a running turn")
	}
	m, _ := tb.store.Load(sessionID)
	// The rejected prompt consumed no sequence number.
	if m.InflightSeq != 1 || m.NextSeq != 2 {
		t.Fatalf("mapping after a rejected prompt: %+v", m)
	}
}

func TestTurnTimeoutKeepsTheTurnInflight(t *testing.T) {
	fake := newFakeIslo()
	fake.workingPolls = 1_000_000
	tb := startBridge(t, fake, t.TempDir())
	defer tb.close()
	tb.bridge.TurnTimeout = 60 * time.Millisecond
	sessionID := tb.newSession()
	start := time.Now()
	resp := tb.prompt("p1", sessionID, "写一篇长文")
	if resp.Error == nil || !strings.Contains(resp.Error.Message, "islo_timeout") {
		t.Fatalf("expected islo_timeout, got %+v", resp)
	}
	if time.Since(start) > 3*time.Second {
		t.Fatal("timeout did not bound the wait")
	}
	m, _ := tb.store.Load(sessionID)
	if m.InflightSeq != 1 {
		t.Fatalf("a timed-out turn must stay inflight: %+v", m)
	}
	if fake.callCount("POST", "/manager-turn/stop") != 0 {
		t.Fatal("a timeout must not silently stop the remote turn")
	}
}

func TestRestartWithRunningTurnWaitsAndRefusesToContinueBlindly(t *testing.T) {
	fake := newFakeIslo()
	fake.workingPolls, fake.stopErr = 1_000_000, networkFailure
	dir := t.TempDir()
	first := startBridge(t, fake, dir)
	sessionID := first.newSession()
	prompt := first.promptAsync("p1", sessionID, "写一篇长文")
	waitUntil(t, "the message to be sent", func() bool { return fake.callCount("POST", "/messages") == 1 })
	fake.mu.Lock()
	fake.stopErr = networkFailure
	fake.mu.Unlock()
	first.send("", "session/cancel", map[string]any{"sessionId": sessionID}, false)
	<-prompt
	runID := fake.runIDs()[0]
	first.close()

	second := startBridge(t, fake, dir)
	defer second.close()
	start := time.Now()
	resp := second.send("load", "session/load", map[string]any{"sessionId": sessionID}, true)
	if resp.Error == nil || !strings.Contains(resp.Error.Message, "islo_busy") {
		t.Fatalf("load with a remote turn still running: %+v", resp)
	}
	if time.Since(start) < 200*time.Millisecond {
		t.Fatal("load did not wait for the remote turn before refusing")
	}
	m, _ := second.store.Load(sessionID)
	if m.RunID != runID || m.InflightSeq != 1 {
		t.Fatalf("inflight record lost: %+v", m)
	}
}

func TestReplyOutcomes(t *testing.T) {
	cases := []struct {
		name       string
		reply      string
		status     string
		userError  string
		needsInput bool
		wantErr    string
		wantStop   string
		wantText   string
		wantNotIn  string
	}{
		{name: "empty reply", reply: "", status: "succeeded", wantStop: "end_turn", wantNotIn: "x"},
		{name: "failed reply", status: "failed", userError: "额度不足", wantErr: "额度不足"},
		{name: "cancelled elsewhere", status: "cancelled", wantStop: "cancelled", wantNotIn: "x"},
		{name: "needs user input", reply: "请选择方案", status: "succeeded", needsInput: true, wantStop: "end_turn", wantText: "请选择方案"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeIslo()
			fake.reply, fake.replyStatus, fake.userError, fake.needsInput = tc.reply, tc.status, tc.userError, tc.needsInput
			tb := startBridge(t, fake, t.TempDir())
			defer tb.close()
			resp := tb.prompt("p", tb.newSession(), "你好")
			if tc.wantErr != "" {
				if resp.Error == nil || !strings.Contains(resp.Error.Message, tc.wantErr) {
					t.Fatalf("want error containing %q, got %+v", tc.wantErr, resp)
				}
				return
			}
			if resp.Error != nil {
				t.Fatalf("prompt: %v", resp.Error.Message)
			}
			notes := tb.drainNotes()
			if got := stopReason(t, resp); got != tc.wantStop {
				t.Fatalf("stopReason = %q", got)
			}
			// The reply is the first chunk; a closing remark may follow it.
			if tc.wantText != "" && !strings.HasPrefix(agentText(notes), tc.wantText) {
				t.Fatalf("text = %q", agentText(notes))
			}
			if tc.name == "needs user input" {
				joined := fmt.Sprint(notes)
				if !strings.Contains(joined, "Islo 应用") {
					t.Fatalf("the user was not told to answer in Islo: %s", joined)
				}
			}
		})
	}
}

func TestUnsupportedCapabilitiesAreStated(t *testing.T) {
	fake := newFakeIslo()
	tb := startBridge(t, fake, t.TempDir())
	defer tb.close()
	sessionID := tb.newSession()
	resp := tb.send("img", "session/prompt", map[string]any{"sessionId": sessionID, "prompt": []any{map[string]any{"type": "image", "data": "AAAA", "mimeType": "image/png"}}}, true)
	if resp.Error == nil || resp.Error.Code != -32601 || !strings.Contains(resp.Error.Message, "只支持文本") {
		t.Fatalf("image prompt: %+v", resp)
	}
	if resp = tb.send("mode", "session/set_mode", map[string]any{"sessionId": sessionID, "modeId": "code"}, true); resp.Error == nil || resp.Error.Code != -32601 {
		t.Fatalf("set_mode: %+v", resp)
	}
	long := strings.Repeat("长", MaxMessageChars+1)
	if resp = tb.prompt("long", sessionID, long); resp.Error == nil || resp.Error.Code != codeInvalidParams {
		t.Fatalf("oversized prompt: %+v", resp)
	}
	if resp = tb.send("bad", "session/prompt", map[string]any{"prompt": textBlocks("x")}, true); resp.Error == nil || resp.Error.Code != codeInvalidParams {
		t.Fatalf("missing sessionId: %+v", resp)
	}
	if len(fake.calls) != 1 { // only the session/new auth check
		t.Fatalf("rejected prompts reached the API: %+v", fake.calls)
	}
}

func TestStdinEOFCancelsInFlightWorkWithoutLeaking(t *testing.T) {
	fake := newFakeIslo()
	fake.workingPolls = 1_000_000
	tb := startBridge(t, fake, t.TempDir())
	sessionID := tb.newSession()
	tb.promptAsync("p1", sessionID, "写一篇长文")
	waitUntil(t, "the message to be sent", func() bool { return fake.callCount("POST", "/messages") == 1 })
	closed := make(chan struct{})
	go func() { tb.close(); close(closed) }()
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("bridge kept running after its client went away")
	}
	reads := fake.callCount("GET", "/conversation")
	time.Sleep(100 * time.Millisecond)
	if fake.callCount("GET", "/conversation") != reads {
		t.Fatal("conversation was still polled after stdin closed")
	}
}

func TestMappingStoreRejectsPathLikeIDsAndSurvivesReopen(t *testing.T) {
	dir := t.TempDir()
	store := NewMappingStore(dir)
	if _, err := store.Load("../../etc/passwd"); !errors.Is(err, ErrMappingNotFound) {
		t.Fatalf("path-like session id: %v", err)
	}
	m := &Mapping{SessionID: NewSessionID(), Factory: "fac", CreateKey: "k", NextSeq: 1}
	if err := store.Save(m); err != nil {
		t.Fatal(err)
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 || filepath.Ext(entries[0].Name()) != ".json" {
		t.Fatalf("unexpected state files: %v", entries)
	}
	reopened := NewMappingStore(dir)
	got, err := reopened.Load(m.SessionID)
	if err != nil || got.CreateKey != "k" || got.SessionID != m.SessionID {
		t.Fatalf("reopened mapping: %+v %v", got, err)
	}
	mem := NewMappingStore("")
	if _, err := mem.Load(m.SessionID); !errors.Is(err, ErrMappingNotFound) {
		t.Fatalf("in-memory store: %v", err)
	}
}

func TestStableKeysAreDeterministicAndDistinct(t *testing.T) {
	id := NewSessionID()
	if StableKey(id, "turn/1") != StableKey(id, "turn/1") || StableKey(id, "turn/1") == StableKey(id, "turn/2") || StableKey(id, "create") == StableKey(NewSessionID(), "create") {
		t.Fatal("stable keys collide or are not reproducible")
	}
	if !sessionIDRe.MatchString(StableKey(id, "turn/1")) {
		t.Fatalf("key is not a UUID: %s", StableKey(id, "turn/1"))
	}
}

func TestAcceptedMessageThatNeverStartsATurnIsReportedNotHungOn(t *testing.T) {
	fake := newFakeIslo()
	fake.neverStarts = true
	tb := startBridge(t, fake, t.TempDir())
	defer tb.close()
	sessionID := tb.newSession()
	start := time.Now()
	resp := tb.prompt("p", sessionID, "你好")
	if resp.Error == nil || resp.Error.Code != codeIslo || !strings.Contains(resp.Error.Message, "islo_empty") {
		t.Fatalf("want islo_empty, got %+v", resp)
	}
	if time.Since(start) > 3*time.Second {
		t.Fatal("a reply-less accepted message was not reported in time")
	}
	// It is safe to send again afterwards.
	fake.mu.Lock()
	fake.neverStarts, fake.reply = false, "晚了"
	fake.mu.Unlock()
	if resp = tb.prompt("p2", sessionID, "再问"); resp.Error != nil || agentText(tb.drainNotes()) != "晚了" {
		t.Fatalf("prompt after an empty turn: %+v %s", resp.Error, resp.Result)
	}
}

func TestReplyNeverCrossesTheNextUserMessage(t *testing.T) {
	mine, theirs := "my own reply", "reply to a later user message"
	c := &conversation{Items: []convItem{
		{Kind: "user_message", ID: "U1"},
		{Kind: "manager_message", ID: "A1", Status: "succeeded", DisplayText: &mine},
		{Kind: "user_message", ID: "U2"},
		{Kind: "manager_message", ID: "A2", Status: "succeeded", DisplayText: &theirs},
	}}
	if v := judge(c, "U1"); v.text != mine {
		t.Fatalf("reply to U1 = %q", v.text)
	}
	if v := judge(c, "U2"); v.text != theirs {
		t.Fatalf("reply to U2 = %q", v.text)
	}
	// A turn whose echo is present but has no reply yet is not settled.
	c.Items = c.Items[:3]
	if v := judge(c, "U2"); v.settled || v.text != "" {
		t.Fatalf("U2 must wait for its own reply: %+v", v)
	}
}

func TestSessionNewRejectsAFactoryTheAccountCannotSee(t *testing.T) {
	for _, tc := range []struct {
		name    string
		body    string
		wantErr string
	}{
		{name: "not in list", body: `[{"id":"other-id","key":"other"}]`, wantErr: "islo_factory_denied"},
		{name: "unreadable list is left to create", body: `{"unexpected":true}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeIslo()
			fake.factories = tc.body
			tb := startBridge(t, fake, t.TempDir())
			defer tb.close()
			resp := tb.send("n", "session/new", map[string]any{}, true)
			if tc.wantErr == "" {
				if resp.Error != nil {
					t.Fatalf("session/new: %v", resp.Error.Message)
				}
				return
			}
			if resp.Error == nil || resp.Error.Code != codeIslo || !strings.Contains(resp.Error.Message, tc.wantErr) || !strings.Contains(resp.Error.Message, "fac") {
				t.Fatalf("session/new: %+v", resp)
			}
			// Nothing was persisted, so no session row can survive it.
			if entries, _ := os.ReadDir(filepath.Join(tb.store.dir)); len(entries) != 0 {
				t.Fatalf("a rejected session left state behind: %v", entries)
			}
		})
	}
}

// TestSessionNewTellsAuthFromFactoryAccess checks the two failures read
// differently to the user.
func TestSessionNewTellsAuthFromFactoryAccess(t *testing.T) {
	auth := newFakeIslo()
	auth.fail["/factories"] = authFailure
	tb := startBridge(t, auth, t.TempDir())
	defer tb.close()
	resp := tb.send("n", "session/new", map[string]any{}, true)
	if resp.Error == nil || !strings.Contains(resp.Error.Message, "islo_not_authenticated") || strings.Contains(resp.Error.Message, "islo_factory_denied") {
		t.Fatalf("auth failure: %+v", resp)
	}
}

// TestCancelIsOnlyConfirmedByThisTurnsCancelledReply covers the ways a
// conversation can look idle after a stop without proving it.
func TestCancelIsOnlyConfirmedByThisTurnsCancelledReply(t *testing.T) {
	t.Run("stale idle snapshot without this turn", func(t *testing.T) {
		m := &Mapping{SessionID: NewSessionID(), RunID: NewSessionID(), Factory: "factory", InflightSeq: 3, NextSeq: 4}
		b := NewBridge(staleIdle{}, NewMappingStore(""), Config{}, io.Discard, nil)
		b.PollMin = time.Millisecond
		b.ReconcileWait = 15 * time.Millisecond
		result, err := b.cancelledResult(context.Background(), m, 0)
		if err != nil {
			t.Fatal(err)
		}
		if result.cloudStopConfirmed || m.InflightSeq == 0 || result.stopReason != "cancelled" {
			t.Fatalf("unconfirmed cancel reported as confirmed: %+v inflight=%d", result, m.InflightSeq)
		}
	})
	t.Run("turn completed on its own before the stop", func(t *testing.T) {
		done := "写完了"
		m := &Mapping{SessionID: NewSessionID(), RunID: NewSessionID(), Factory: "factory", InflightSeq: 3, NextSeq: 4, InflightUserItem: "U3"}
		b := NewBridge(fixedConversation(`{"items":[{"kind":"user_message","id":"U3"},{"kind":"manager_message","id":"A3","status":"succeeded","display_text":`+strconv.Quote(done)+`},{"kind":"user_message","id":"U4"},{"kind":"manager_message","id":"A4","status":"cancelled"}],"composer":{"state":"idle"},"manager_running":false}`), NewMappingStore(""), Config{}, io.Discard, nil)
		b.PollMin = time.Millisecond
		result, err := b.cancelledResult(context.Background(), m, 0)
		if err != nil {
			t.Fatal(err)
		}
		if result.cloudStopConfirmed || result.stopReason != "end_turn" || result.text != done || m.InflightSeq != 0 {
			t.Fatalf("a natural completion must not pass as a confirmed stop: %+v inflight=%d", result, m.InflightSeq)
		}
	})
	t.Run("this turn's cancelled reply confirms", func(t *testing.T) {
		m := &Mapping{SessionID: NewSessionID(), RunID: NewSessionID(), Factory: "factory", InflightSeq: 3, NextSeq: 4, InflightUserItem: "U3"}
		b := NewBridge(fixedConversation(`{"items":[{"kind":"user_message","id":"U2"},{"kind":"manager_message","id":"A2","status":"cancelled","display_text":null},{"kind":"user_message","id":"U3"},{"kind":"manager_message","id":"A3","status":"cancelled","display_text":null}],"composer":{"state":"idle"},"manager_running":false}`), NewMappingStore(""), Config{}, io.Discard, nil)
		b.PollMin = time.Millisecond
		result, err := b.cancelledResult(context.Background(), m, 0)
		if err != nil {
			t.Fatal(err)
		}
		if !result.cloudStopConfirmed || result.stopReason != "cancelled" || m.InflightSeq != 0 || m.InflightUserItem != "" {
			t.Fatalf("a cancelled reply for this turn must confirm: %+v inflight=%d", result, m.InflightSeq)
		}
	})
}

// staleIdle answers every read with an idle conversation that holds nothing
// of the turn being stopped.
type staleIdle struct{}

func (staleIdle) Call(context.Context, string, string, []byte) (int, []byte, error) {
	return 200, []byte(`{"items":[],"composer":{"state":"idle"},"manager_running":false}`), nil
}

// fixedConversation answers every read with the same snapshot and accepts
// every write.
type fixedConversation string

func (f fixedConversation) Call(_ context.Context, method, _ string, _ []byte) (int, []byte, error) {
	if method != "GET" {
		return 200, []byte("{}"), nil
	}
	return 200, []byte(f), nil
}
