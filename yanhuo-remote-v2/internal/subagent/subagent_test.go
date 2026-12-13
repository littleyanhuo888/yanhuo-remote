package subagent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"yanhuo-remote-v2/internal/providers"
	"yanhuo-remote-v2/internal/store"
)

func testStack(t *testing.T, handler http.Handler) (*store.Store, *providers.Manager, *Engine, string) {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	configDir := t.TempDir()
	st, err := store.Open(context.Background(), filepath.Join(configDir, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	pm, err := providers.NewManagerWithHome(configDir, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := pm.SaveProvider(providers.Provider{ID: "mock", Name: "Mock", Protocol: providers.ProtocolOpenAI, BaseURL: server.URL, APIKey: "key", Enabled: true, DefaultModel: "model"}); err != nil {
		t.Fatal(err)
	}
	engine := NewEngine(st, pm, filepath.Join(configDir, "blobs"))
	return st, pm, engine, server.URL
}

func openAIFrames(lines ...string) string {
	var out strings.Builder
	for _, line := range lines {
		out.WriteString(line)
		out.WriteString("\n\n")
	}
	return out.String()
}

func chunk(delta string) string {
	return "data: " + delta
}

func TestEngineRunsToolLoopAndWritesJournal(t *testing.T) {
	cwd := t.TempDir()
	if err := os.WriteFile(filepath.Join(cwd, "hello.txt"), []byte("hello world\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var calls int64
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		count := atomic.AddInt64(&calls, 1)
		w.Header().Set("content-type", "text/event-stream")
		if count == 1 {
			tool := `{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","function":{"name":"read_file","arguments":"{\"path\":\"hello.txt\"}"}}]}}]}`
			usage := `{"choices":[{"delta":{}}],"usage":{"prompt_tokens":10,"completion_tokens":4}}`
			_, _ = w.Write([]byte(openAIFrames(chunk(tool), chunk(usage), "data: [DONE]")))
			return
		}
		body, _ := json.Marshal(map[string]any{"choices": []map[string]any{{"delta": map[string]any{"content": "文件内容是 hello world"}}}})
		usage := `{"choices":[{"delta":{}}],"usage":{"prompt_tokens":20,"completion_tokens":8}}`
		_, _ = w.Write([]byte(openAIFrames("data: "+string(body), chunk(usage), "data: [DONE]")))
	})
	st, _, engine, _ := testStack(t, handler)
	role, err := st.GetSubagentRole(context.Background(), "explore")
	if err != nil {
		t.Fatal(err)
	}
	role.DefaultModel = "mock::model"
	if _, err := st.SaveSubagentRole(context.Background(), *role); err != nil {
		t.Fatal(err)
	}
	sess, err := engine.CreateSession(context.Background(), "explore", cwd, "测试", "", "")
	if err != nil {
		t.Fatal(err)
	}
	result, err := engine.PromptAndWait(context.Background(), sess.ID, "读取 hello.txt")
	if err != nil {
		t.Fatal(err)
	}
	if result.Status != store.TurnStatusCompleted || !strings.Contains(result.Output, "hello world") {
		t.Fatalf("result=%+v", result)
	}
	events, err := st.JournalSince(context.Background(), sess.ID, 0, 200)
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, ev := range events {
		seen[ev.EventType] = true
	}
	for _, want := range []string{"session_started", "user_prompt", "tool_call", "tool_call_update", "usage_update", "agent_message_chunk", "turn_completed"} {
		if !seen[want] {
			t.Fatalf("missing journal event %s; got %#v", want, seen)
		}
	}
	turns, _ := st.ListTurnsForSession(context.Background(), sess.ID, 1)
	if len(turns) != 1 || turns[0].InputTokens == nil || *turns[0].InputTokens != 30 || turns[0].OutputTokens == nil || *turns[0].OutputTokens != 12 {
		t.Fatalf("turns=%+v", turns)
	}
}

func TestSandboxAndToolPolicy(t *testing.T) {
	cwd := t.TempDir()
	box, err := newToolbox(cwd, store.ToolPolicyReadOnly, []string{"read_file", "write_file", "run_command"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := box.call(context.Background(), providers.ToolCall{ID: "1", Name: "write_file", ArgumentsJSON: `{"path":"x","content":"x"}`}); err == nil || !strings.Contains(err.Error(), "workspace_write") {
		t.Fatalf("write policy error=%v", err)
	}
	if _, err := box.resolvePath("../outside"); err == nil {
		t.Fatal("parent traversal accepted")
	}
	outside := t.TempDir()
	target := filepath.Join(outside, "secret.txt")
	if err := os.WriteFile(target, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(cwd, "link")
	if err := os.Symlink(outside, link); err == nil {
		if _, err := box.resolvePath(filepath.Join("link", "secret.txt")); err == nil {
			t.Fatal("symlink escape accepted")
		}
	} else {
		t.Logf("symlink unavailable on this platform: %v", err)
	}
	writeBox, err := newToolbox(cwd, store.ToolPolicyWorkspaceWrite, []string{"write_file", "edit_file", "read_file"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writeBox.call(context.Background(), providers.ToolCall{ID: "1", Name: "write_file", ArgumentsJSON: `{"path":"dir/a.txt","content":"abc abc"}`}); err != nil {
		t.Fatal(err)
	}
	if _, err := writeBox.call(context.Background(), providers.ToolCall{ID: "2", Name: "edit_file", ArgumentsJSON: `{"path":"dir/a.txt","old_string":"abc","new_string":"x"}`}); err == nil || !strings.Contains(err.Error(), "2 times") {
		t.Fatalf("ambiguous edit error=%v", err)
	}
}

func TestDangerousCommandApprovalFlow(t *testing.T) {
	var calls int64
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		count := atomic.AddInt64(&calls, 1)
		w.Header().Set("content-type", "text/event-stream")
		if count == 1 {
			tool := `{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"danger","function":{"name":"run_command","arguments":"{\"command\":\"rm -rf build\"}"}}]}}]}`
			_, _ = w.Write([]byte(openAIFrames(chunk(tool), "data: [DONE]")))
			return
		}
		body, _ := json.Marshal(map[string]any{"choices": []map[string]any{{"delta": map[string]any{"content": "命令已按审批结果处理"}}}})
		_, _ = w.Write([]byte(openAIFrames("data: "+string(body), "data: [DONE]")))
	})
	st, _, engine, _ := testStack(t, handler)
	role, _ := st.GetSubagentRole(context.Background(), "coder")
	role.DefaultModel = "mock::model"
	role.MaxSteps = 2
	_, _ = st.SaveSubagentRole(context.Background(), *role)
	sess, err := engine.CreateSession(context.Background(), "coder", t.TempDir(), "危险命令", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if err := engine.Prompt(context.Background(), sess.ID, "执行危险命令"); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	var requestID string
	for time.Now().Before(deadline) {
		engine.mu.Lock()
		for key, pending := range engine.approvals {
			if pending.sessionID == sess.ID {
				requestID = strings.TrimPrefix(key, sess.ID+"\x00")
			}
		}
		engine.mu.Unlock()
		if requestID != "" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if requestID == "" {
		t.Fatal("no approval request registered")
	}
	if err := engine.RespondApproval(sess.ID, requestID, "deny"); err != nil {
		t.Fatal(err)
	}
	result, err := engine.Wait(context.Background(), sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if result.Status != store.TurnStatusCompleted {
		t.Fatalf("result=%+v", result)
	}
	events, _ := st.JournalSince(context.Background(), sess.ID, 0, 200)
	var sawRequest, sawResolved bool
	for _, ev := range events {
		sawRequest = sawRequest || ev.EventType == "permission_request"
		sawResolved = sawResolved || ev.EventType == "permission_resolved"
	}
	if !sawRequest || !sawResolved {
		t.Fatalf("approval events missing request=%v resolved=%v", sawRequest, sawResolved)
	}
}

func TestEngineSecondTurnReceivesHistoryAndUsesTurnScopedMessageIDs(t *testing.T) {
	var calls int64
	var secondMessages []map[string]any
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Messages []map[string]any `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&payload)
		count := atomic.AddInt64(&calls, 1)
		if count == 2 {
			secondMessages = payload.Messages
		}
		w.Header().Set("content-type", "text/event-stream")
		text := "第一轮回答"
		if count == 2 {
			text = "第二轮回答"
		}
		body, _ := json.Marshal(map[string]any{"choices": []map[string]any{{"delta": map[string]any{"content": text}}}})
		_, _ = w.Write([]byte(openAIFrames("data: "+string(body), "data: [DONE]")))
	})
	st, _, engine, _ := testStack(t, handler)
	role, _ := st.GetSubagentRole(context.Background(), "explore")
	role.DefaultModel = "mock::model"
	_, _ = st.SaveSubagentRole(context.Background(), *role)
	sess, err := engine.CreateSession(context.Background(), "explore", t.TempDir(), "记忆", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := engine.PromptAndWait(context.Background(), sess.ID, "第一个问题"); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.PromptAndWait(context.Background(), sess.ID, "第二个问题"); err != nil {
		t.Fatal(err)
	}
	if len(secondMessages) < 4 {
		t.Fatalf("second messages=%v", secondMessages)
	}
	roles := []string{}
	contents := []string{}
	for _, message := range secondMessages {
		roles = append(roles, fmt.Sprint(message["role"]))
		contents = append(contents, fmt.Sprint(message["content"]))
	}
	joinedRoles := strings.Join(roles, ",")
	joinedContents := strings.Join(contents, "\n")
	if !strings.Contains(joinedRoles, "user,assistant,user") || !strings.Contains(joinedContents, "第一个问题") || !strings.Contains(joinedContents, "第一轮回答") || !strings.Contains(joinedContents, "第二个问题") {
		t.Fatalf("history roles=%s contents=%s", joinedRoles, joinedContents)
	}
	events, err := st.JournalSince(context.Background(), sess.ID, 0, 500)
	if err != nil {
		t.Fatal(err)
	}
	turns, _ := st.ListTurnsForSession(context.Background(), sess.ID, 10)
	if len(turns) != 2 {
		t.Fatalf("turns=%v", turns)
	}
	seenByTurn := map[string]map[string]bool{}
	for _, ev := range events {
		if ev.EventType != "agent_message_chunk" {
			continue
		}
		var payload struct {
			MessageID string `json:"messageId"`
		}
		_ = json.Unmarshal([]byte(ev.PayloadJSON), &payload)
		if seenByTurn[ev.TurnID] == nil {
			seenByTurn[ev.TurnID] = map[string]bool{}
		}
		seenByTurn[ev.TurnID][payload.MessageID] = true
		if !strings.HasPrefix(payload.MessageID, ev.TurnID+"-") {
			t.Fatalf("message id %q not scoped to turn %q", payload.MessageID, ev.TurnID)
		}
	}
	firstID, secondID := turns[1].ID, turns[0].ID
	for id := range seenByTurn[firstID] {
		if seenByTurn[secondID][id] {
			t.Fatalf("message id %q shared across turns", id)
		}
	}
}

func TestGrepContextShellAndUTF8Truncation(t *testing.T) {
	cwd := t.TempDir()
	content := "零\n一\n匹配目标\n二\n三\n中文中文中文中文\n"
	if err := os.WriteFile(filepath.Join(cwd, "a.txt"), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	box, err := newToolbox(cwd, store.ToolPolicyWorkspaceWrite, []string{"grep_files", "run_command"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	out, err := box.grepFiles("匹配目标", ".", "", false, 1)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "a.txt-2- 一") || !strings.Contains(out, "a.txt:3: 匹配目标") || !strings.Contains(out, "a.txt-4- 二") {
		t.Fatalf("grep context output=%q", out)
	}
	cmdOut, err := box.runCommand(context.Background(), "echo alpha && echo beta")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(cmdOut, "alpha") || !strings.Contains(cmdOut, "beta") {
		t.Fatalf("shell output=%q err=%v", cmdOut, err)
	}
	truncated := truncateUTF8("中文abc", 4)
	if !utf8.ValidString(truncated) || strings.ContainsRune(truncated, utf8.RuneError) {
		t.Fatalf("invalid truncation %q", truncated)
	}
	if summary := summarizePrompt(strings.Repeat("中", 100)); !utf8.ValidString(summary) {
		t.Fatalf("invalid summary %q", summary)
	}
	schemasJSON, _ := json.Marshal(toolSchemas([]string{"read_file", "list_dir", "glob_files", "grep_files", "edit_file", "write_file", "git_inspect", "run_command"}))
	if strings.Contains(string(schemasJSON), `"required":null`) {
		t.Fatalf("toolSchemas must not emit null required: %s", schemasJSON)
	}
}

// TestApprovalResponseBoundToSession is the P1-4 regression test: an approval
// response must never cross sessions, must resolve atomically, and must write
// permission_resolved with the owning turn id.
func TestApprovalResponseBoundToSession(t *testing.T) {
	var calls int64
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		count := atomic.AddInt64(&calls, 1)
		w.Header().Set("content-type", "text/event-stream")
		if count <= 2 {
			tool := `{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"danger","function":{"name":"run_command","arguments":"{\"command\":\"rm -rf build\"}"}}]}}]}`
			_, _ = w.Write([]byte(openAIFrames(chunk(tool), "data: [DONE]")))
			return
		}
		body, _ := json.Marshal(map[string]any{"choices": []map[string]any{{"delta": map[string]any{"content": "done"}}}})
		_, _ = w.Write([]byte(openAIFrames("data: "+string(body), "data: [DONE]")))
	})
	st, _, engine, _ := testStack(t, handler)
	role, _ := st.GetSubagentRole(context.Background(), "coder")
	role.DefaultModel = "mock::model"
	role.MaxSteps = 2
	_, _ = st.SaveSubagentRole(context.Background(), *role)

	sessA, err := engine.CreateSession(context.Background(), "coder", t.TempDir(), "session-a", "", "")
	if err != nil {
		t.Fatal(err)
	}
	sessB, err := engine.CreateSession(context.Background(), "coder", t.TempDir(), "session-b", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if err := engine.Prompt(context.Background(), sessB.ID, "run danger"); err != nil {
		t.Fatal(err)
	}

	// Wait for session B's approval to register.
	deadline := time.Now().Add(5 * time.Second)
	var requestID, turnID string
	for time.Now().Before(deadline) {
		engine.mu.Lock()
		for key, pending := range engine.approvals {
			if pending.sessionID == sessB.ID {
				requestID = strings.TrimPrefix(key, sessB.ID+"\x00")
				turnID = pending.turnID
			}
		}
		engine.mu.Unlock()
		if requestID != "" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if requestID == "" {
		t.Fatal("session B never registered an approval")
	}
	if turnID == "" {
		t.Fatal("approval must carry its owning turn id")
	}

	// Cross-session response: session A answering B's request must fail and
	// must NOT resolve B's approval or write into A's journal.
	if err := engine.RespondApproval(sessA.ID, requestID, "deny"); err == nil || err.Error() != "approval_not_found" {
		t.Fatalf("cross-session respond must be approval_not_found, got %v", err)
	}
	engine.mu.Lock()
	_, stillPending := engine.approvals[sessB.ID+"\x00"+requestID]
	engine.mu.Unlock()
	if !stillPending {
		t.Fatal("cross-session response consumed B's approval")
	}
	eventsA, _ := st.JournalSince(context.Background(), sessA.ID, 0, 200)
	for _, ev := range eventsA {
		if ev.EventType == "permission_resolved" {
			t.Fatal("cross-session response wrote permission_resolved into session A")
		}
	}

	// Correct response resolves exactly once; a duplicate is not found.
	if err := engine.RespondApproval(sessB.ID, requestID, "deny"); err != nil {
		t.Fatal(err)
	}
	if err := engine.RespondApproval(sessB.ID, requestID, "deny"); err == nil || err.Error() != "approval_not_found" {
		t.Fatalf("duplicate respond must be approval_not_found, got %v", err)
	}

	// permission_resolved carries the owning turn id.
	deadline = time.Now().Add(3 * time.Second)
	foundTurnTagged := false
	for time.Now().Before(deadline) {
		eventsB, _ := st.JournalSince(context.Background(), sessB.ID, 0, 200)
		for _, ev := range eventsB {
			if ev.EventType == "permission_resolved" && ev.TurnID == turnID {
				foundTurnTagged = true
			}
		}
		if foundTurnTagged {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !foundTurnTagged {
		t.Fatalf("permission_resolved missing turn id %q", turnID)
	}
	_ = engine.Cancel(sessB.ID)
}

// TestGitInspectRejectsDangerousFlagVariants covers the P2-4 git hardening.
func TestGitInspectRejectsDangerousFlagVariants(t *testing.T) {
	box, err := newToolbox(t.TempDir(), store.ToolPolicyWorkspaceWrite, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"--output=/tmp/x"},
		{"-o=/tmp/x"},
		{"-c", "core.editor=rm"},
		{"-ccore.editor=vim"},
		{"--config"},
		{"--ext-diff"},
		{"--force"},
		{"-f"},
	} {
		if _, err := box.gitInspect(context.Background(), "log", args); err == nil {
			t.Errorf("git args %v must be rejected", args)
		}
	}
	if _, err := box.gitInspect(context.Background(), "push", nil); err == nil {
		t.Error("push must remain rejected")
	}
}

// TestDangerousCommandPatternVariants covers the expanded destructive-command
// detection matrix.
func TestDangerousCommandPatternVariants(t *testing.T) {
	for _, command := range []string{
		"rm -rf build",
		"rm -r -f build",
		"rm -f -r build",
		"git clean -fdx",
		"git clean -f",
		"del /f secret.txt",
		"del /s build",
		"rmdir /s /q build",
		"rd /s build",
		"git push --force",
		"git reset --hard HEAD~1",
		"Remove-Item -Recurse dir",
	} {
		if dangerousReason(command) == "" {
			t.Errorf("%q must be flagged dangerous", command)
		}
	}
	for _, command := range []string{
		"rm build/output.txt",
		"ls -la",
		"git status",
		"git log --oneline",
		"echo hello",
		"git clean -n",
	} {
		if dangerousReason(command) != "" {
			t.Errorf("%q must not be flagged dangerous", command)
		}
	}
}
