package control

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func writeTestProviders(t *testing.T, baseURL string) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	dir := filepath.Join(home, ".yanhuo")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	providers := map[string]any{
		"active":    map[string]any{"providerId": "test-provider", "model": "test-model", "reasoningEffort": "medium"},
		"providers": []map[string]any{{"id": "test-provider", "name": "Test", "protocol": "openai", "baseUrl": baseURL, "apiKey": "test-key", "enabled": true, "defaultModel": "test-model"}},
	}
	data, _ := json.Marshal(providers)
	if err := os.WriteFile(filepath.Join(dir, "providers.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func waitTurnStatus(t *testing.T, server *Server, turnID, want string) {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		var status string
		if err := server.auth.db.QueryRow(`SELECT status FROM agent_turns WHERE id=?`, turnID).Scan(&status); err == nil && status == want {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	var status, errText string
	_ = server.auth.db.QueryRow(`SELECT status,COALESCE(error,'') FROM agent_turns WHERE id=?`, turnID).Scan(&status, &errText)
	t.Fatalf("turn status=%q error=%q, want %q", status, errText, want)
}

func TestAgentDirectMessageOpenAndList(t *testing.T) {
	ctx := context.Background()
	store, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	server := NewServerWithRelayURL(store, nil, "test", "http://control.test", "")
	user, err := store.DefaultUser(ctx)
	if err != nil {
		t.Fatal(err)
	}
	orgID, err := store.FirstOrganization(ctx, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	agents, err := store.ListAgents(ctx, user.ID, orgID)
	if err != nil {
		t.Fatal(err)
	}
	if len(agents) != 1 || agents[0]["name"] != "烟火 Bot" {
		t.Fatalf("agents=%v", agents)
	}
	avatar, _ := agents[0]["avatar"].(map[string]any)
	if avatar["shape"] == nil || avatar["eyes"] == nil || avatar["color"] == nil {
		t.Fatalf("bad avatar=%v", avatar)
	}
	opened, err := store.ensureDirectMessage(ctx, user.ID, agents[0]["id"].(string))
	if err != nil {
		t.Fatal(err)
	}
	again, err := store.ensureDirectMessage(ctx, user.ID, agents[0]["id"].(string))
	if err != nil {
		t.Fatal(err)
	}
	if opened["sessionId"] != again["sessionId"] || opened["channelId"] != again["channelId"] {
		t.Fatalf("dm not reused: %v %v", opened, again)
	}
	sessions, err := store.listAgentSessions(ctx, user.ID, orgID)
	if err != nil {
		t.Fatal(err)
	}
	if len(sessions) != 1 {
		t.Fatalf("sessions=%v", sessions)
	}
	_ = server
}

func TestBotStreamingTurnCompletesWithThinking(t *testing.T) {
	modelServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/chat/completions") {
			t.Errorf("path=%s", r.URL.Path)
		}
		w.Header().Set("content-type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"先理解问题\"}}]}\n\n")
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		time.Sleep(180 * time.Millisecond)
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\n\n")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"，本地流式正常\"}}]}\n\n")
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer modelServer.Close()
	writeTestProviders(t, modelServer.URL)
	ctx := context.Background()
	store, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	server := NewServerWithRelayURL(store, nil, "test", "http://control.test", "")
	user, _ := store.DefaultUser(ctx)
	orgID, _ := store.FirstOrganization(ctx, user.ID)
	agents, err := store.ListAgents(ctx, user.ID, orgID)
	if err != nil {
		t.Fatal(err)
	}
	opened, err := store.ensureDirectMessage(ctx, user.ID, agents[0]["id"].(string))
	if err != nil {
		t.Fatal(err)
	}
	result, err := server.promptAgentSession(ctx, user.ID, opened["sessionId"].(string), "prompt-test", "hello bot")
	if err != nil {
		t.Fatal(err)
	}
	turnID := result["turnId"].(string)
	waitTurnStatus(t, server, turnID, "completed")
	var body string
	if err := store.db.QueryRow(`SELECT body FROM channel_messages WHERE id=?`, result["messageId"]).Scan(&body); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(body, "> **Thinking (medium)**") || !strings.Contains(body, "先理解问题") || !strings.Contains(body, "你好，本地流式正常") {
		t.Fatalf("body=%q", body)
	}
	if stripBotThinking(body) != "你好，本地流式正常" {
		t.Fatalf("strip=%q", stripBotThinking(body))
	}
}

func TestBotInterruptTurn(t *testing.T) {
	flushed := make(chan struct{})
	var flushOnce sync.Once
	modelServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"long\"}}]}\n\n")
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		flushOnce.Do(func() { close(flushed) })
		<-r.Context().Done()
	}))
	defer modelServer.Close()
	writeTestProviders(t, modelServer.URL)
	ctx := context.Background()
	store, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	server := NewServerWithRelayURL(store, nil, "test", "http://control.test", "")
	user, _ := store.DefaultUser(ctx)
	orgID, _ := store.FirstOrganization(ctx, user.ID)
	agents, _ := store.ListAgents(ctx, user.ID, orgID)
	opened, _ := store.ensureDirectMessage(ctx, user.ID, agents[0]["id"].(string))
	result, err := server.promptAgentSession(ctx, user.ID, opened["sessionId"].(string), "prompt-interrupt", "long running")
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-flushed:
	case <-time.After(2 * time.Second):
		t.Fatal("model server never received request")
	}
	waitBody := time.Now().Add(2 * time.Second)
	for time.Now().Before(waitBody) {
		var partial string
		if store.db.QueryRow(`SELECT body FROM channel_messages WHERE id=?`, result["messageId"]).Scan(&partial) == nil && strings.Contains(partial, "long") {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if server.botTurns.interrupt(opened["sessionId"].(string)) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	waitTurnStatus(t, server, result["turnId"].(string), "interrupted")
	var body string
	if err := store.db.QueryRow(`SELECT body FROM channel_messages WHERE id=?`, result["messageId"]).Scan(&body); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(body, "long") {
		t.Fatalf("interrupted turn lost partial thinking: %q", body)
	}
}

func TestBotToolLoopRunsCommandThroughSupervisorAndSendsResultBack(t *testing.T) {
	requestCount := 0
	modelServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requestCount++
		w.Header().Set("content-type", "text/event-stream")
		if requestCount == 1 {
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"run_command\",\"arguments\":\"{\\\"command\\\":\\\"echo tool-loop-ok\\\"}\"}}]}}]}\n\n")
			fmt.Fprint(w, "data: [DONE]\n\n")
			return
		}
		body, _ := io.ReadAll(r.Body)
		if !strings.Contains(string(body), "tool-loop-ok") || !strings.Contains(string(body), "\"role\":\"tool\"") {
			t.Errorf("second request missing tool result: %s", body)
		}
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"工具结果已收到\"}}]}\n\n")
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer modelServer.Close()
	writeTestProviders(t, modelServer.URL)
	home := os.Getenv("USERPROFILE")
	if err := os.MkdirAll(filepath.Join(home, ".yanhuo"), 0o755); err != nil {
		t.Fatal(err)
	}
	workdir := t.TempDir()
	ctx := context.Background()
	store, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	server := NewServerWithRelayURL(store, nil, "test", "http://control.test", "")
	user, _ := store.DefaultUser(ctx)
	orgID, _ := store.FirstOrganization(ctx, user.ID)
	agents, _ := store.ListAgents(ctx, user.ID, orgID)
	agentID := agents[0]["id"].(string)
	botConfig := map[string]any{"bots": map[string]any{agentID: map[string]any{"workdir": workdir, "enableTools": true, "runtimeMode": "local", "allowUnsafeExec": true}}}
	data, _ := json.Marshal(botConfig)
	if err := os.WriteFile(filepath.Join(home, ".yanhuo", "bot-configs.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	opened, _ := store.ensureDirectMessage(ctx, user.ID, agentID)
	result, err := server.promptAgentSession(ctx, user.ID, opened["sessionId"].(string), "prompt-tools", "please inspect")
	if err != nil {
		t.Fatal(err)
	}
	waitTurnStatus(t, server, result["turnId"].(string), "completed")
	var response string
	if err := store.db.QueryRow(`SELECT response_text FROM agent_turns WHERE id=?`, result["turnId"]).Scan(&response); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "run_command") || !strings.Contains(response, "工具结果已收到") {
		t.Fatalf("response=%q", response)
	}
	if requestCount < 2 {
		t.Fatalf("requestCount=%d", requestCount)
	}
}

func TestQueuedBotTurnUsesFrozenExecutionTarget(t *testing.T) {
	firstRequestSeen := make(chan struct{})
	releaseFirstRequest := make(chan struct{})
	var requestCount atomic.Int32
	modelServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requestNumber := requestCount.Add(1)
		w.Header().Set("content-type", "text/event-stream")
		if requestNumber == 1 {
			close(firstRequestSeen)
			<-releaseFirstRequest
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"first turn done\"}}]}\n\n")
			fmt.Fprint(w, "data: [DONE]\n\n")
			return
		}
		body, _ := io.ReadAll(r.Body)
		if requestNumber == 2 {
			toolArgs, _ := json.Marshal(map[string]string{"path": "marker.txt"})
			encodedToolArgs, _ := json.Marshal(string(toolArgs))
			fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_read\",\"function\":{\"name\":\"read_file\",\"arguments\":%s}}]}}]}\n\n", encodedToolArgs)
			fmt.Fprint(w, "data: [DONE]\n\n")
			return
		}
		if !strings.Contains(string(body), "frozen-marker") || strings.Contains(string(body), "mutated-marker") {
			t.Errorf("queued turn read the mutated runtime target: %s", body)
		}
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"frozen target verified\"}}]}\n\n")
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer modelServer.Close()
	writeTestProviders(t, modelServer.URL)
	home := os.Getenv("USERPROFILE")
	frozenWorkdir := t.TempDir()
	mutatedWorkdir := t.TempDir()
	if err := os.WriteFile(filepath.Join(frozenWorkdir, "marker.txt"), []byte("frozen-marker\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(mutatedWorkdir, "marker.txt"), []byte("mutated-marker\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	store, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	server := NewServerWithRelayURL(store, nil, "test", "http://control.test", "")
	user, _ := store.DefaultUser(ctx)
	orgID, _ := store.FirstOrganization(ctx, user.ID)
	agents, _ := store.ListAgents(ctx, user.ID, orgID)
	agentID := agents[0]["id"].(string)
	writeConfig := func(workdir string, enableTools bool) {
		t.Helper()
		botConfig := map[string]any{"bots": map[string]any{agentID: map[string]any{"workdir": workdir, "enableTools": enableTools, "runtimeMode": "local"}}}
		data, _ := json.Marshal(botConfig)
		if err := os.WriteFile(filepath.Join(home, ".yanhuo", "bot-configs.json"), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeConfig(frozenWorkdir, true)
	opened, _ := store.ensureDirectMessage(ctx, user.ID, agentID)
	sessionID := opened["sessionId"].(string)
	first, err := server.promptAgentSession(ctx, user.ID, sessionID, "prompt-frozen-first", "hold the session")
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-firstRequestSeen:
	case <-time.After(2 * time.Second):
		t.Fatal("first turn did not reach the model server")
	}
	second, err := server.promptAgentSession(ctx, user.ID, sessionID, "prompt-frozen-second", "read the frozen workspace")
	if err != nil {
		t.Fatal(err)
	}
	writeConfig(mutatedWorkdir, false)
	close(releaseFirstRequest)
	waitTurnStatus(t, server, first["turnId"].(string), "completed")
	waitTurnStatus(t, server, second["turnId"].(string), "completed")
	var executionWorkdir string
	if err := store.db.QueryRow(`SELECT COALESCE(execution_workdir,'') FROM agent_turns WHERE id=?`, second["turnId"]).Scan(&executionWorkdir); err != nil {
		t.Fatal(err)
	}
	if executionWorkdir != frozenWorkdir {
		t.Fatalf("execution_workdir=%q, want frozen %q", executionWorkdir, frozenWorkdir)
	}
	if got := requestCount.Load(); got != 3 {
		t.Fatalf("requestCount=%d", got)
	}
}

func TestChannelMentionTriggersBotWithoutRecursiveSelfTrigger(t *testing.T) {
	requestSeen := make(chan string, 1)
	modelServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		select {
		case requestSeen <- string(body):
		default:
		}
		w.Header().Set("content-type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"mention reply\"}}]}\n\n")
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer modelServer.Close()
	writeTestProviders(t, modelServer.URL)
	ctx := context.Background()
	store, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	server := NewServerWithRelayURL(store, nil, "test", "http://control.test", "")
	user, _ := store.DefaultUser(ctx)
	orgID, _ := store.FirstOrganization(ctx, user.ID)
	channelID, err := store.CreateChannel(ctx, user.ID, orgID, "mention-test", nil, "public", nil)
	if err != nil {
		t.Fatal(err)
	}
	agents, _ := store.ListAgents(ctx, user.ID, orgID)
	agentID := agents[0]["id"].(string)
	if _, err := store.AddChannelMembers(ctx, user.ID, channelID, []string{agentID}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.SendChannelMessage(ctx, user.ID, channelID, "outside-thread-context", nil, "", nil, nil); err != nil {
		t.Fatal(err)
	}
	root, err := store.SendChannelMessage(ctx, user.ID, channelID, "thread-root-context", nil, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	rootID := root["id"].(string)
	message, err := store.SendChannelMessage(ctx, user.ID, channelID, "@bot hello", &rootID, "", []string{agentID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	server.triggerBotsForChannelMessage(user.ID, channelID, []string{agentID}, message)
	deadline := time.Now().Add(4 * time.Second)
	turnCount := 0
	for time.Now().Before(deadline) {
		_ = store.db.QueryRow(`SELECT COUNT(*) FROM agent_turns`).Scan(&turnCount)
		if turnCount == 1 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if turnCount != 1 {
		t.Fatalf("turnCount=%d", turnCount)
	}
	var turnID string
	if err := store.db.QueryRow(`SELECT id FROM agent_turns`).Scan(&turnID); err != nil {
		t.Fatal(err)
	}
	waitTurnStatus(t, server, turnID, "completed")
	select {
	case body := <-requestSeen:
		if !strings.Contains(body, "thread-root-context") || !strings.Contains(body, "@bot hello") || strings.Contains(body, "outside-thread-context") {
			t.Fatalf("thread context request=%s", body)
		}
	case <-time.After(time.Second):
		t.Fatal("model request was not captured")
	}
	time.Sleep(100 * time.Millisecond)
	_ = store.db.QueryRow(`SELECT COUNT(*) FROM agent_turns`).Scan(&turnCount)
	if turnCount != 1 {
		t.Fatalf("recursive turns=%d", turnCount)
	}
	var botThreadRoot string
	if err := store.db.QueryRow(`SELECT COALESCE(thread_root_id,'') FROM channel_messages WHERE author_id=? AND body LIKE '%mention reply%'`, agentID).Scan(&botThreadRoot); err != nil {
		t.Fatal(err)
	}
	if botThreadRoot != rootID {
		t.Fatalf("bot thread root=%q want %q", botThreadRoot, rootID)
	}
	activity, err := server.agentActivityAPI(ctx, user.ID, agentID)
	if err != nil {
		t.Fatal(err)
	}
	turns := activity["turns"].([]map[string]any)
	if len(turns) == 0 || turns[0]["reason"] != "mention" || turns[0]["channelKind"] != "channel" || turns[0]["threadRootId"] != rootID || turns[0]["channelId"] != channelID {
		t.Fatalf("activity=%v", turns)
	}
}
