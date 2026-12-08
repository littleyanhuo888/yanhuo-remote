package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// TestHelperProcess is not a test: it is the fake agent binary the real
// ExecCommandFactory spawns in TestExecFactoryRealProcess. The standard
// library pattern: re-run the test binary with an env flag, speak ACP on
// stdin/stdout, exit when stdin closes.
func TestHelperProcess(t *testing.T) {
	if os.Getenv("YANHUO_ACP_TEST_HELPER") != "1" {
		return
	}
	runHelperAgent()
	os.Exit(0)
}

func runHelperAgent() {
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 1024*1024), 1024*1024)
	write := func(frame map[string]any) {
		encoded, _ := json.Marshal(frame)
		encoded = append(encoded, '\n')
		_, _ = os.Stdout.Write(encoded)
	}
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var frame struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if err := json.Unmarshal([]byte(line), &frame); err != nil || frame.Method == "" {
			continue
		}
		if len(frame.ID) == 0 {
			continue // a notification: session/cancel — nothing to answer
		}
		var id any
		_ = json.Unmarshal(frame.ID, &id)
		switch frame.Method {
		case MethodInitialize:
			write(map[string]any{
				"jsonrpc": "2.0",
				"id":      id,
				"result": map[string]any{
					"protocolVersion": 1,
					"agentInfo":       map[string]any{"name": "helper-agent", "version": "0.0.1"},
				},
			})
		case MethodSessionNew:
			write(map[string]any{
				"jsonrpc": "2.0",
				"id":      id,
				"result":  map[string]any{"sessionId": "helper-sess"},
			})
		case MethodSessionPrompt:
			var params struct {
				SessionID string `json:"sessionId"`
			}
			_ = json.Unmarshal(frame.Params, &params)
			update, _ := json.Marshal(map[string]any{
				"sessionUpdate": "agent_message_chunk",
				"content":       map[string]any{"type": "text", "text": "real pipes work"},
			})
			notification, _ := json.Marshal(map[string]any{
				"sessionId": params.SessionID,
				"update":    json.RawMessage(update),
			})
			write(map[string]any{
				"jsonrpc": "2.0",
				"method":  MethodSessionUpdate,
				"params":  json.RawMessage(notification),
			})
			write(map[string]any{
				"jsonrpc": "2.0",
				"id":      id,
				"result":  map[string]any{"stopReason": "end_turn"},
			})
		default:
			errorBody, _ := json.Marshal(map[string]any{"code": ErrCodeMethodNotFound, "message": "helper: unhandled"})
			write(map[string]any{
				"jsonrpc": "2.0",
				"id":      id,
				"error":   json.RawMessage(errorBody),
			})
		}
	}
	// stdin closed: exit like a well-behaved agent.
}

func copyHelperExecutable(t *testing.T, destination string) {
	t.Helper()
	contents, err := os.ReadFile(os.Args[0])
	if err != nil {
		t.Fatalf("read helper binary: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(destination), 0o755); err != nil {
		t.Fatalf("mkdir helper destination: %v", err)
	}
	if err := os.WriteFile(destination, contents, 0o755); err != nil {
		t.Fatalf("write helper binary: %v", err)
	}
}

// TestExecFactoryRealProcess runs the whole client against a real child
// process over real OS pipes — the path hostd uses — rather than the
// in-memory transport.
func TestExecFactoryRealProcess(t *testing.T) {
	helperEnv := append(os.Environ(), "YANHUO_ACP_TEST_HELPER=1")
	client, err := Start(context.Background(), Options{
		Factory: ExecCommandFactory{},
		Spec: CommandSpec{
			Path: os.Args[0],
			Args: []string{"-test.run", "^TestHelperProcess$"},
			Env:  helperEnv,
		},
		CloseGraceMs: 2000,
	})
	if err != nil {
		t.Fatalf("start real process: %v", err)
	}
	defer func() { _ = client.Close() }()

	if client.PID() == 0 {
		t.Error("PID should be non-zero for a real process")
	}

	initResult, err := client.Initialize(context.Background())
	if err != nil {
		t.Fatalf("initialize: %v", err)
	}
	if initResult.AgentName() != "helper-agent" {
		t.Errorf("agent name = %q", initResult.AgentName())
	}

	session, err := client.NewSession(context.Background(), "D:/work")
	if err != nil {
		t.Fatalf("session/new: %v", err)
	}
	if session.SessionID != "helper-sess" {
		t.Fatalf("sessionId = %q", session.SessionID)
	}

	promptDone := make(chan *PromptResult, 1)
	promptErr := make(chan error, 1)
	go func() {
		result, err := client.Prompt(context.Background(), "helper-sess", []ContentBlock{TextBlock("hello")})
		if err != nil {
			promptErr <- err
			return
		}
		promptDone <- result
	}()

	events := readEvents(t, client, 1)
	if events[0].Kind != EventAgentMessageChunk || events[0].Text != "real pipes work" {
		t.Errorf("event = %+v", events[0])
	}

	select {
	case err := <-promptErr:
		t.Fatalf("prompt: %v", err)
	case result := <-promptDone:
		if result.StopReason != "end_turn" {
			t.Errorf("stopReason = %q", result.StopReason)
		}
	case <-time.After(testTimeout):
		t.Fatal("prompt over real pipes never completed")
	}

	if err := client.Cancel("helper-sess"); err != nil {
		t.Fatalf("cancel: %v", err)
	}

	// Close: stdin EOF makes the helper exit inside the grace window, so
	// Close returns without needing the kill path.
	if err := client.Close(); err != nil {
		t.Logf("close: %v (exit errors are acceptable)", err)
	}
}

// TestWindowsCmdShim end-to-end: an npm-installed agent on Windows is a
// .cmd batch file. The factory resolves the shim statically and starts its
// real executable through the supervisor's Windows Job Object path.
func TestWindowsCmdShim(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("cmd shims are a Windows artifact")
	}
	dir := t.TempDir()
	shim := filepath.Join(dir, "fakeagent.cmd")
	tool := filepath.Join(dir, "node_modules", "pkg", "tool.exe")
	copyHelperExecutable(t, tool)
	content := "@\"%~dp0\\node_modules\\pkg\\tool.exe\" %*\r\n"
	if err := os.WriteFile(shim, []byte(content), 0o755); err != nil {
		t.Fatalf("write shim: %v", err)
	}

	client, err := Start(context.Background(), Options{
		Factory: ExecCommandFactory{},
		Spec: CommandSpec{
			Path: shim,
			Args: []string{"-test.run", "^TestHelperProcess$"},
			Env:  append(os.Environ(), "YANHUO_ACP_TEST_HELPER=1"),
		},
	})
	if err != nil {
		t.Fatalf("start shimmed process: %v", err)
	}
	defer func() { _ = client.Close() }()

	initResult, err := client.Initialize(context.Background())
	if err != nil {
		t.Fatalf("initialize through cmd shim: %v", err)
	}
	if initResult.AgentName() != "helper-agent" {
		t.Errorf("agent name = %q, want helper-agent", initResult.AgentName())
	}
}

// TestWindowsBareNameResolution: a bare command name resolves through PATH
// to a .cmd shim before the shim check, which is the npm-global-install
// layout.
func TestWindowsBareNameResolution(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("cmd shims are a Windows artifact")
	}
	dir := t.TempDir()
	shim := filepath.Join(dir, "fakeagent-acp.cmd")
	tool := filepath.Join(dir, "node_modules", "pkg", "tool.exe")
	copyHelperExecutable(t, tool)
	content := "@\"%~dp0\\node_modules\\pkg\\tool.exe\" %*\r\n"
	if err := os.WriteFile(shim, []byte(content), 0o755); err != nil {
		t.Fatalf("write shim: %v", err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))

	client, err := Start(context.Background(), Options{
		Factory: ExecCommandFactory{},
		Spec: CommandSpec{
			Path: "fakeagent-acp",
			Args: []string{"-test.run", "^TestHelperProcess$"},
			Env:  append(os.Environ(), "YANHUO_ACP_TEST_HELPER=1"),
		},
	})
	if err != nil {
		t.Fatalf("start bare-name process: %v", err)
	}
	defer func() { _ = client.Close() }()

	if _, err := client.Initialize(context.Background()); err != nil {
		t.Fatalf("initialize through bare-name shim: %v", err)
	}
}
