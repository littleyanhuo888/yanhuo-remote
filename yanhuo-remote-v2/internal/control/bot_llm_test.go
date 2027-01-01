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
	"testing"
)

func writeBotTestProvidersWithProtocol(t *testing.T, protocol, baseURL string) string {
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
		"providers": []map[string]any{{"id": "test-provider", "name": "Test", "protocol": protocol, "baseUrl": baseURL, "apiKey": "test-key", "enabled": true, "defaultModel": "test-model"}},
	}
	data, _ := json.Marshal(providers)
	if err := os.WriteFile(filepath.Join(dir, "providers.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	return home
}

func newBotTestServer(t *testing.T) (*Server, string, string) {
	t.Helper()
	ctx := context.Background()
	store, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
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
	return server, user.ID, agents[0]["id"].(string)
}

func TestAnthropicBotToolLoopExecutesAndSendsToolResult(t *testing.T) {
	requestCount := 0
	modelServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/messages" {
			t.Errorf("path=%s", r.URL.Path)
		}
		body, _ := io.ReadAll(r.Body)
		requestCount++
		w.Header().Set("content-type", "application/json")
		if requestCount == 1 {
			if !strings.Contains(string(body), `"tools"`) || !strings.Contains(string(body), `"read_file"`) {
				t.Errorf("first anthropic request missing tools: %s", body)
			}
			fmt.Fprint(w, `{"content":[{"type":"tool_use","id":"toolu_1","name":"read_file","input":{"path":"marker.txt"}}],"usage":{"input_tokens":10,"output_tokens":4}}`)
			return
		}
		if !strings.Contains(string(body), `"type":"tool_result"`) || !strings.Contains(string(body), "anthropic-marker-417") {
			t.Errorf("second anthropic request missing tool result: %s", body)
		}
		fmt.Fprint(w, `{"content":[{"type":"text","text":"读取完成，标记一致。"}],"usage":{"input_tokens":20,"output_tokens":6}}`)
	}))
	defer modelServer.Close()
	home := writeBotTestProvidersWithProtocol(t, "anthropic", modelServer.URL)
	workdir := t.TempDir()
	if err := os.WriteFile(filepath.Join(workdir, "marker.txt"), []byte("anthropic-marker-417\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	server, _, agentID := newBotTestServer(t)
	botConfig := map[string]any{"bots": map[string]any{agentID: map[string]any{"workdir": workdir, "enableTools": true, "runtimeMode": "local"}}}
	data, _ := json.Marshal(botConfig)
	if err := os.WriteFile(filepath.Join(home, ".yanhuo", "bot-configs.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}

	generation, err := server.generateBotReplyWithTools(context.Background(), agentID, "", "请读取 marker.txt", nil, "message-test", nil)
	if err != nil {
		t.Fatal(err)
	}
	answer := generation.Answer
	if requestCount != 2 {
		t.Fatalf("requestCount=%d", requestCount)
	}
	if !strings.Contains(answer, "read_file") || !strings.Contains(answer, "读取完成，标记一致。") {
		t.Fatalf("answer=%q", answer)
	}
}

func TestBotExecutionTargetProbeReportsLocalTargetWithoutSecrets(t *testing.T) {
	home := writeBotTestProvidersWithProtocol(t, "openai", "http://model.invalid")
	server, userID, agentID := newBotTestServer(t)
	workdir := t.TempDir()
	botConfig := map[string]any{"bots": map[string]any{agentID: map[string]any{"workdir": workdir, "enableTools": true, "runtimeMode": "local"}}}
	data, _ := json.Marshal(botConfig)
	if err := os.WriteFile(filepath.Join(home, ".yanhuo", "bot-configs.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	result, err := server.testBotExecutionTarget(context.Background(), userID, map[string]any{"agentId": agentID})
	if err != nil {
		t.Fatal(err)
	}
	if result["ok"] != true || result["stage"] != "validated" || result["mode"] != "local" {
		t.Fatalf("result=%v", result)
	}
	execution, _ := result["execution"].(*botExecutionProbe)
	if execution == nil || execution.Channel != "local" || execution.ActualWorkdir == "" {
		t.Fatalf("execution=%v", result["execution"])
	}
	encoded, _ := json.Marshal(result)
	if strings.Contains(string(encoded), "test-key") {
		t.Fatalf("probe result leaked provider credential: %s", encoded)
	}
}

func TestBotExecutionTargetProbeReportsMissingSSH(t *testing.T) {
	home := writeBotTestProvidersWithProtocol(t, "openai", "http://model.invalid")
	server, userID, agentID := newBotTestServer(t)
	botConfig := map[string]any{"bots": map[string]any{agentID: map[string]any{"workdir": "/srv/app", "enableTools": true, "runtimeMode": "ssh", "sshHostId": "deleted-host"}}}
	data, _ := json.Marshal(botConfig)
	if err := os.WriteFile(filepath.Join(home, ".yanhuo", "bot-configs.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".yanhuo", "ssh-hosts.json"), []byte(`{"activeSshHostId":null,"hosts":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	result, err := server.testBotExecutionTarget(context.Background(), userID, map[string]any{"agentId": agentID})
	if err != nil {
		t.Fatal(err)
	}
	if result["ok"] != false || result["stage"] != "target_resolution" || !strings.Contains(result["error"].(string), "does not exist") {
		t.Fatalf("result=%v", result)
	}
}

func TestAgentTurnRowsIncludeExecutionMetadata(t *testing.T) {
	server, userID, agentID := newBotTestServer(t)
	var orgID string
	if err := server.auth.db.QueryRowContext(context.Background(), `SELECT organization_id FROM agents WHERE id=?`, agentID).Scan(&orgID); err != nil {
		t.Fatal(err)
	}
	now := nowMillis()
	sessionID := "session-execution-metadata"
	turnID := "turn-execution-metadata"
	if _, err := server.auth.db.ExecContext(context.Background(), `INSERT INTO agent_sessions(id,organization_id,agent_id,kind,user_id,created_at,last_activity_at) VALUES(?,?,?,?,?,?,?)`, sessionID, orgID, agentID, "dm", userID, now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := server.auth.db.ExecContext(context.Background(), `INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,status,input_text,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`, turnID, orgID, agentID, sessionID, "prompt-execution-metadata", "completed", "inspect", now, now); err != nil {
		t.Fatal(err)
	}
	server.recordBotTurnExecution(context.Background(), turnID, &botGenerationResult{
		Environment: botEnvironment{
			Mode:    "ssh",
			Workdir: "/srv/app",
			Target: botExecutionTarget{
				Kind:        "remote",
				SSHHostID:   "ssh-host-1",
				ProjectID:   "project-1",
				WorkspaceID: "workspace-1",
			},
		},
		Probe:        &botExecutionProbe{ActualWorkdir: "/srv/app", Channel: "ssh"},
		ExecutorKind: "go-bot-tools",
		ModelID:      "test-model",
	})
	rows, err := server.agentTurnRows(context.Background(), userID, agentID, 10, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows=%v", rows)
	}
	execution, _ := rows[0]["execution"].(map[string]any)
	if execution == nil {
		t.Fatalf("execution metadata missing: %v", rows[0])
	}
	for key, want := range map[string]string{
		"kind": "remote", "mode": "ssh", "machineId": "ssh:ssh-host-1", "sshHostId": "ssh-host-1",
		"projectId": "project-1", "workspaceId": "workspace-1", "workdir": "/srv/app",
		"actualWorkdir": "/srv/app", "channel": "ssh", "executorKind": "go-bot-tools", "modelId": "test-model",
	} {
		if execution[key] != want {
			t.Errorf("execution[%s]=%v want %q (all=%v)", key, execution[key], want, execution)
		}
	}
}

func TestMissingSSHStopsBeforeAnyModelRequest(t *testing.T) {
	requestCount := 0
	modelServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requestCount++
		w.Header().Set("content-type", "text/event-stream")
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer modelServer.Close()
	home := writeBotTestProvidersWithProtocol(t, "openai", modelServer.URL)
	server, _, agentID := newBotTestServer(t)
	botConfig := map[string]any{"bots": map[string]any{agentID: map[string]any{"enableTools": true, "runtimeMode": "ssh", "sshHostId": "deleted-host", "workdir": "/srv/app"}}}
	data, _ := json.Marshal(botConfig)
	if err := os.WriteFile(filepath.Join(home, ".yanhuo", "bot-configs.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".yanhuo", "ssh-hosts.json"), []byte(`{"activeSshHostId":null,"hosts":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}

	_, err := server.generateBotReplyWithTools(context.Background(), agentID, "", "do not run", nil, "message-test", nil)
	if err == nil || !strings.Contains(err.Error(), "does not exist") {
		t.Fatalf("err=%v", err)
	}
	if requestCount != 0 {
		t.Fatalf("model must not be called when the explicit target is invalid: %d", requestCount)
	}
}
