package control

// Level 5 real Linux host harness.
//
// Skipped unless the shared Linux integration environment from the
// infrastructure workstream is reachable. It exercises the real bot backend
// against the real Linux Host Service (the one the desktop connects to):
//
//	bot (controld agent.* in-process, real code) → controld relay
//	  → test-side relay bridge (host side of the /v2/control protocol, the
//	     same framing the Host Service TunnelClient and the desktop SSH bridge
//	     use) → SSH tunnel → Linux Host Service 127.0.0.1:14879 (PSK)
//	  → chat-v3 → Chat Runtime → ACP → Yanhuo engine on Linux → Linux files
//
// The bridge is transport only: every request and stream frame is forwarded
// verbatim to the real host and every response comes back from it. The
// "desktop actor" talks to the same host directly through the tunnel with the
// host PSK, which is exactly the transport the Electron chat pane uses; it is
// not the Electron UI (that is the desktop workstream's acceptance). Ground
// truth for files and processes is read independently over SSH.
//
// Isolation: the control machine's ~/.yanhuo is redirected to a temp HOME that
// contains only a host-workspace runtime target and no model providers, so a
// bot turn can only execute on the Linux host and the local Go tool loop
// cannot reach any real model. Before dispatching, the harness asserts the
// seeded execution target is the Linux workspace and fails fast otherwise.
//
// Required environment:
//
//	YH_LEVEL5_REAL_MACHINE_ID   machine id (linux-l4-dev-01)
//	YH_LEVEL5_REAL_SSH_ALIAS    ssh alias for the test machine (yanhuo001.boxd);
//	                             used to fetch the host PSK at runtime and for
//	                             independent ground-truth checks
//
// Optional:
//
//	YH_LEVEL5_REAL_HOST_URL     http://127.0.0.1:14879 (SSH tunnel must be up)
//	YH_LEVEL5_REAL_EVIDENCE     JSON evidence file path (scratch, overwritten at end of each phase)
//
// The host must use the loopback mock model (MOCK_WRITE / MOCK_CMD). The mock
// re-issues the same tool call after every tool result, so tool-call turns are
// ended by the bot cancelling the follow-up approval. No paid model is called
// and nothing is sent to a real messaging platform.

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
)

const level5RealRelayedHeader = "x-superset-relayed"

type level5RealEnv struct {
	machineID string
	sshAlias  string
	hostURL   string
	psk       string
}

func level5RealEnvironment(t *testing.T) *level5RealEnv {
	t.Helper()
	machineID := os.Getenv("YH_LEVEL5_REAL_MACHINE_ID")
	sshAlias := os.Getenv("YH_LEVEL5_REAL_SSH_ALIAS")
	if machineID == "" || sshAlias == "" {
		t.Skip("YH_LEVEL5_REAL_MACHINE_ID / YH_LEVEL5_REAL_SSH_ALIAS are not set; the shared Linux integration environment is not available")
	}
	hostURL := os.Getenv("YH_LEVEL5_REAL_HOST_URL")
	if hostURL == "" {
		hostURL = "http://127.0.0.1:14879"
	}
	envFile := os.Getenv("YH_LEVEL5_REAL_ENV_FILE")
	if envFile == "" {
		envFile = "/tmp/yanhuo-level3-linux/state/host.env"
	}
	out, err := exec.Command("ssh", "-4", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20", sshAlias, "grep '^HOST_SERVICE_SECRET=' "+envFile+" | cut -d= -f2").Output()
	if err != nil || len(strings.TrimSpace(string(out))) < 16 {
		t.Fatalf("fetch host PSK over ssh: %v", err)
	}
	// The PSK only lives in memory for this test run; it is never logged.
	return &level5RealEnv{machineID: machineID, sshAlias: sshAlias, hostURL: strings.TrimRight(hostURL, "/"), psk: strings.TrimSpace(string(out))}
}

func (e *level5RealEnv) ssh(t *testing.T, command string) (string, int) {
	t.Helper()
	cmd := exec.Command("ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20", e.sshAlias, command)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	code := 0
	if exit, ok := err.(*exec.ExitError); ok {
		code = exit.ExitCode()
	} else if err != nil {
		t.Fatalf("ssh %q: %v %s", command, err, stderr.String())
	}
	return stdout.String(), code
}

// ---------------------------------------------------------------------------
// Isolation configuration and fail-fast guard.
// ---------------------------------------------------------------------------

// level5WriteIsolatedRuntimeConfig replaces the control machine's ~/.yanhuo
// with an isolated HOME that only knows the host-workspace target and has no
// model providers at all.
func level5WriteIsolatedRuntimeConfig(t *testing.T, home, machineID, workspaceID, projectID string) {
	t.Helper()
	dir := filepath.Join(home, ".yanhuo")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	target := map[string]any{"kind": botExecutionTargetHostWorkspace, "machineId": machineID}
	if workspaceID != "" {
		target["workspaceId"] = workspaceID
	}
	if projectID != "" {
		target["projectId"] = projectID
	}
	data, err := json.Marshal(map[string]any{
		"defaultRuntime": map[string]any{"runtimeMode": botExecutionModeHost, "target": target},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "providers.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

// level5VerifyHostSeed is the harness's fail-fast guard: a bot turn may only
// be dispatched when its frozen execution seed targets the expected Linux
// machine and workspace. A local or other-machine seed is a test bug that
// could reach real providers or the wrong machine, so it aborts the run.
func level5VerifyHostSeed(seed botTurnExecutionSeed, machineID, workspaceID string) error {
	if seed.Kind != botExecutionTargetHostWorkspace || seed.Mode != botExecutionModeHost {
		return fmt.Errorf("fail-fast: bot turn would execute with kind=%q mode=%q instead of the Linux host-workspace target", seed.Kind, seed.Mode)
	}
	if seed.MachineID != machineID {
		return fmt.Errorf("fail-fast: bot turn targets machine %q instead of %q", seed.MachineID, machineID)
	}
	if seed.WorkspaceID != workspaceID {
		return fmt.Errorf("fail-fast: bot turn targets workspace %q instead of %q", seed.WorkspaceID, workspaceID)
	}
	return nil
}

// TestLevel5RealIsolationGuard proves the isolation configuration and the
// fail-fast guard without needing the Linux host: with the isolated HOME the
// bot runtime resolves to the host target, no model provider is reachable
// locally, and any non-host seed is rejected before dispatch.
func TestLevel5RealIsolationGuard(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	level5WriteIsolatedRuntimeConfig(t, home, "linux-l4-dev-01", "ws-1", "proj-1")
	cfg := loadBotRuntimeConfig("any-bot")
	env, err := resolveBotEnvironment(cfg)
	if err != nil {
		t.Fatalf("resolveBotEnvironment: %v", err)
	}
	if env.Mode != botExecutionModeHost || env.Target.MachineID != "linux-l4-dev-01" || env.Target.WorkspaceID != "ws-1" {
		t.Fatalf("isolated runtime env=%+v", env)
	}
	if _, err := loadBotModelSelection(); err == nil {
		t.Fatal("isolated HOME must not contain any model provider")
	}
	good := botTurnExecutionSeed{Kind: botExecutionTargetHostWorkspace, Mode: botExecutionModeHost, MachineID: "linux-l4-dev-01", WorkspaceID: "ws-1"}
	if err := level5VerifyHostSeed(good, "linux-l4-dev-01", "ws-1"); err != nil {
		t.Fatalf("valid host seed rejected: %v", err)
	}
	for name, seed := range map[string]botTurnExecutionSeed{
		"local":   {Kind: "local", Mode: "local", MachineID: "local"},
		"ssh":     {Kind: "remote", Mode: "ssh", MachineID: "ssh:host"},
		"machine": {Kind: botExecutionTargetHostWorkspace, Mode: botExecutionModeHost, MachineID: "other-machine", WorkspaceID: "ws-1"},
		"space":   {Kind: botExecutionTargetHostWorkspace, Mode: botExecutionModeHost, MachineID: "linux-l4-dev-01", WorkspaceID: "ws-2"},
	} {
		if err := level5VerifyHostSeed(seed, "linux-l4-dev-01", "ws-1"); err == nil {
			t.Fatalf("%s seed was accepted by the fail-fast guard", name)
		}
	}
}

// ---------------------------------------------------------------------------
// Test-side relay bridge: host end of controld's /v2/control protocol.
// ---------------------------------------------------------------------------

type level5RealBridge struct {
	server    *Server
	serverURL string
	hostID    string
	jwt       string
	env       *level5RealEnv
	http      *http.Client
	mu        sync.Mutex
	requests  []string
}

func (b *level5RealBridge) record(path string) {
	b.mu.Lock()
	b.requests = append(b.requests, path)
	b.mu.Unlock()
}

func (b *level5RealBridge) requestCount(fragment string) int {
	b.mu.Lock()
	defer b.mu.Unlock()
	count := 0
	for _, path := range b.requests {
		if strings.Contains(path, fragment) {
			count++
		}
	}
	return count
}

func startLevel5RealBridge(ctx context.Context, t *testing.T, server *Server, serverURL, hostID, jwt string, env *level5RealEnv) *level5RealBridge {
	t.Helper()
	bridge := &level5RealBridge{server: server, serverURL: serverURL, hostID: hostID, jwt: jwt, env: env, http: &http.Client{Timeout: 120 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}}
	wsURL := "ws" + strings.TrimPrefix(serverURL, "http") + "/v2/control?hostId=" + url.QueryEscape(hostID) + "&token=" + url.QueryEscape(jwt)
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("bridge control dial: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close(websocket.StatusNormalClosure, "test done") })
	go func() {
		<-ctx.Done()
		_ = conn.Close(websocket.StatusNormalClosure, "ctx done")
	}()
	go func() {
		ticker := time.NewTicker(25 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				_ = conn.Write(ctx, websocket.MessageText, []byte(`{"type":"ping"}`))
			}
		}
	}()
	go func() {
		for {
			_, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			var message struct {
				Type   string `json:"type"`
				Ticket string `json:"ticket"`
				Kind   string `json:"kind"`
				Path   string `json:"path"`
				Query  string `json:"query"`
			}
			if json.Unmarshal(data, &message) != nil {
				continue
			}
			switch message.Type {
			case "ping":
				_ = conn.Write(ctx, websocket.MessageText, []byte(`{"type":"pong"}`))
			case "stream:dial":
				go bridge.handleDial(ctx, message.Ticket, message.Kind, message.Path, message.Query)
			}
		}
	}()
	deadline := time.Now().Add(10 * time.Second)
	parts := strings.SplitN(hostID, ":", 2)
	for !server.IsRelayHostOnline(parts[0], parts[1]) {
		if time.Now().After(deadline) {
			t.Fatal("bridge never registered as the Linux host")
		}
		time.Sleep(20 * time.Millisecond)
	}
	return bridge
}

func (b *level5RealBridge) handleDial(ctx context.Context, ticket, kind, path, query string) {
	dialURL := "ws" + strings.TrimPrefix(b.serverURL, "http") + "/v2/dial?ticket=" + url.QueryEscape(ticket) + "&hostId=" + url.QueryEscape(b.hostID) + "&token=" + url.QueryEscape(b.jwt)
	dial, _, err := websocket.Dial(ctx, dialURL, nil)
	if err != nil {
		return
	}
	defer dial.Close(websocket.StatusNormalClosure, "done")
	switch kind {
	case "http":
		b.serveHTTP(ctx, dial)
	case "ws":
		b.serveWS(ctx, dial, path, query)
	}
}

func (b *level5RealBridge) serveHTTP(ctx context.Context, dial *websocket.Conn) {
	var request struct {
		Method  string            `json:"method"`
		Path    string            `json:"path"`
		Headers map[string]string `json:"headers"`
	}
	body := []byte{}
	for {
		messageType, data, err := dial.Read(ctx)
		if err != nil {
			return
		}
		if messageType == websocket.MessageBinary {
			body = append(body, data...)
			continue
		}
		var frame struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(data, &frame) != nil {
			continue
		}
		if frame.Type == "http:request" {
			_ = json.Unmarshal(data, &request)
		} else if frame.Type == "http:end" {
			break
		}
	}
	if request.Method == "" {
		return
	}
	b.record(request.Path)
	target := b.env.hostURL + request.Path
	req, err := http.NewRequestWithContext(ctx, request.Method, target, bytes.NewReader(body))
	if err != nil {
		b.writeHTTPError(ctx, dial)
		return
	}
	for key, value := range request.Headers {
		switch strings.ToLower(key) {
		case "authorization", "host", "connection", "content-length":
			continue
		case "accept", "content-type", "trpc-accept", "x-superset-user-id", "x-forwarded-proto", "x-forwarded-host":
			req.Header.Set(key, value)
		}
	}
	// The shared host authenticates with its own PSK; the relay's control JWT
	// is meaningful to controld, not to this host.
	req.Header.Set("Authorization", "Bearer "+b.env.psk)
	req.Header.Set(level5RealRelayedHeader, "1")
	resp, err := b.http.Do(req)
	if err != nil {
		b.writeHTTPError(ctx, dial)
		return
	}
	defer resp.Body.Close()
	respBody, err := io.ReadAll(io.LimitReader(resp.Body, relayBufferedHTTPBodyBytes))
	if err != nil {
		b.writeHTTPError(ctx, dial)
		return
	}
	headers := map[string]string{}
	for key, values := range resp.Header {
		switch strings.ToLower(key) {
		case "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive":
			continue
		}
		if len(values) > 0 {
			headers[key] = values[0]
		}
	}
	writeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	headerFrame, _ := json.Marshal(map[string]any{"type": "http:response", "status": resp.StatusCode, "headers": headers})
	if err := dial.Write(writeCtx, websocket.MessageText, headerFrame); err != nil {
		return
	}
	for offset := 0; offset < len(respBody); offset += relayBodyChunkBytes {
		end := min(offset+relayBodyChunkBytes, len(respBody))
		if err := dial.Write(writeCtx, websocket.MessageBinary, respBody[offset:end]); err != nil {
			return
		}
	}
	_ = dial.Write(writeCtx, websocket.MessageText, []byte(`{"type":"http:end"}`))
}

func (b *level5RealBridge) writeHTTPError(ctx context.Context, dial *websocket.Conn) {
	writeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	_ = dial.Write(writeCtx, websocket.MessageText, []byte(`{"type":"http:response","status":502,"headers":{}}`))
	_ = dial.Write(writeCtx, websocket.MessageText, []byte(`{"type":"http:end"}`))
}

func (b *level5RealBridge) serveWS(ctx context.Context, dial *websocket.Conn, path, query string) {
	parsed, err := url.ParseQuery(query)
	if err != nil {
		return
	}
	parsed.Set("token", b.env.psk)
	b.record(path + "?" + parsed.Get("since"))
	upstreamURL := "ws" + strings.TrimPrefix(b.env.hostURL, "http") + path + "?" + parsed.Encode()
	upstream, _, err := websocket.Dial(ctx, upstreamURL, nil)
	if err != nil {
		return
	}
	defer upstream.Close(websocket.StatusNormalClosure, "done")
	done := make(chan struct{}, 2)
	pipe := func(dst, src *websocket.Conn) {
		defer func() { done <- struct{}{} }()
		for {
			messageType, data, err := src.Read(ctx)
			if err != nil {
				return
			}
			writeCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
			err = dst.Write(writeCtx, messageType, data)
			cancel()
			if err != nil {
				return
			}
		}
	}
	go pipe(dial, upstream)
	go pipe(upstream, dial)
	<-done
}

// ---------------------------------------------------------------------------
// Desktop actor: direct chat-v3 calls through the tunnel with the host PSK.
// ---------------------------------------------------------------------------

type level5Desktop struct {
	env  *level5RealEnv
	http *http.Client
}

// call performs a chat-v3 call. Queries are retried once on a transport
// error (they are read-only); mutations are never retried blindly.
func (d *level5Desktop) call(ctx context.Context, procedure string, input map[string]any, out any) error {
	err := d.callOnce(ctx, procedure, input, out)
	if err == nil || !level5DesktopQuery(procedure) {
		return err
	}
	time.Sleep(300 * time.Millisecond)
	return d.callOnce(ctx, procedure, input, out)
}

func level5DesktopQuery(procedure string) bool {
	switch procedure {
	case "getItems", "getSession", "listSessions", "getQueue", "getOutline", "getItemBodies", "discoverSessions", "getTurnChanges":
		return true
	}
	return false
}

func (d *level5Desktop) callOnce(ctx context.Context, procedure string, input map[string]any, out any) error {
	// No keep-alive: each call gets a fresh TCP connection through the SSH
	// tunnel, so a stale forwarded channel can never wedge a later call.
	callCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	body, _ := json.Marshal(map[string]any{"0": input})
	method := http.MethodPost
	if level5DesktopQuery(procedure) {
		method = http.MethodGet
	}
	endpoint := d.env.hostURL + "/chat-v3/trpc/" + procedure + "?batch=1"
	var reqBody io.Reader = bytes.NewReader(body)
	if method == http.MethodGet {
		endpoint += "&input=" + url.QueryEscape(string(body))
		reqBody = bytes.NewReader(nil)
	}
	req, err := http.NewRequestWithContext(callCtx, method, endpoint, reqBody)
	if err != nil {
		return err
	}
	if method == http.MethodPost {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Authorization", "Bearer "+d.env.psk)
	res, err := d.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	var rows []map[string]any
	if err := json.Unmarshal(raw, &rows); err != nil || len(rows) == 0 {
		return fmt.Errorf("%s: unexpected response %d %s", procedure, res.StatusCode, string(raw[:min(len(raw), 200)]))
	}
	if errObj, ok := rows[0]["error"].(map[string]any); ok {
		encoded, _ := json.Marshal(errObj)
		return fmt.Errorf("%s: host error %s", procedure, encoded)
	}
	if out == nil {
		return nil
	}
	result, _ := rows[0]["result"].(map[string]any)
	data, _ := result["data"].(any)
	encoded, _ := json.Marshal(data)
	return json.Unmarshal(encoded, out)
}

func (d *level5Desktop) createSession(ctx context.Context, workspaceID, harness string) (string, error) {
	var created hostChatCreateSessionResult
	if err := d.call(ctx, "createSession", map[string]any{"commandId": uuid.NewString(), "workspaceId": workspaceID, "harness": harness, "modeId": hostChatAgentDefaultMode}, &created); err != nil {
		return "", err
	}
	return created.SessionID, nil
}

func (d *level5Desktop) prompt(ctx context.Context, sessionID, text string) error {
	var result hostChatPromptResult
	return d.call(ctx, "prompt", map[string]any{
		"commandId": uuid.NewString(), "sessionId": sessionID, "clientId": "electron-desktop-ui",
		"content": []map[string]any{{"type": "text", "text": text}},
	}, &result)
}

func (d *level5Desktop) respond(ctx context.Context, sessionID, approvalID string, decision map[string]any) error {
	return d.call(ctx, "respondToApproval", map[string]any{"commandId": uuid.NewString(), "sessionId": sessionID, "approvalId": approvalID, "decision": decision}, nil)
}

func (d *level5Desktop) journal(ctx context.Context, sessionID string) ([]hostChatEnvelope, error) {
	var page hostJournalPage
	if err := d.call(ctx, "getItems", map[string]any{"sessionId": sessionID, "limit": 500, "nestedSubagents": true}, &page); err != nil {
		return nil, err
	}
	return page.Envelopes, nil
}

func (d *level5Desktop) session(ctx context.Context, sessionID string) (*hostChatGetSessionResult, error) {
	var state hostChatGetSessionResult
	if err := d.call(ctx, "getSession", map[string]any{"sessionId": sessionID}, &state); err != nil {
		return nil, err
	}
	return &state, nil
}

type level5Stream struct {
	conn   *websocket.Conn
	reader *hostStreamReader
}

func (s *level5Stream) Close() {
	if s != nil && s.conn != nil {
		_ = s.conn.Close(websocket.StatusNormalClosure, "test done")
	}
}

// stream opens a live chat-v3 stream like the desktop's SessionClient socket.
func (d *level5Desktop) stream(t *testing.T, ctx context.Context, sessionID string) *level5Stream {
	t.Helper()
	query := url.Values{}
	query.Set("deltas", "text")
	query.Set("nestedSubagents", "1")
	query.Set("token", d.env.psk)
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(d.env.hostURL, "http")+"/chat-v3/sessions/"+url.PathEscape(sessionID)+"/stream?"+query.Encode(), nil)
	if err != nil {
		t.Fatalf("desktop stream %s: %v", sessionID, err)
	}
	reader := &hostStreamReader{}
	go func() {
		for {
			_, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			var envelope hostChatEnvelope
			if json.Unmarshal(data, &envelope) != nil {
				continue
			}
			reader.mu.Lock()
			reader.envelopes = append(reader.envelopes, envelope)
			reader.mu.Unlock()
		}
	}()
	return &level5Stream{conn: conn, reader: reader}
}

// ---------------------------------------------------------------------------
// Journal and database helpers
// ---------------------------------------------------------------------------

func level5WaitFor(t *testing.T, timeout time.Duration, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(250 * time.Millisecond)
	}
	// Dump every goroutine so a stall in the real chain can be located from
	// the test log alone.
	stack := make([]byte, 1<<20)
	stack = stack[:runtime.Stack(stack, true)]
	t.Logf("goroutines at timeout:\n%s", stack)
	t.Fatalf("timed out waiting for %s", what)
}

// level5PendingApproval returns the newest approval_request in a host journal
// when it is still pending.
func level5PendingApproval(journal []hostChatEnvelope) (approvalID, turnID string) {
	status := ""
	for index := range journal {
		envelope := &journal[index]
		if len(envelope.Event) == 0 {
			continue
		}
		var event hostChatDurableEvent
		if json.Unmarshal(envelope.Event, &event) != nil || event.Type != "item" || len(event.Item) == 0 {
			continue
		}
		var item hostChatItem
		if json.Unmarshal(event.Item, &item) != nil || item.Kind != "approval_request" {
			continue
		}
		approvalID, turnID, status = item.ID, event.TurnID, item.Status
	}
	if status != "pending" {
		return "", ""
	}
	return approvalID, turnID
}

func level5ApprovalDecisionType(item hostChatItem) string {
	var decision map[string]any
	if len(item.Decision) > 0 {
		_ = json.Unmarshal(item.Decision, &decision)
	}
	value, _ := decision["type"].(string)
	return value
}

func level5ToolCallStatus(journal []hostChatEnvelope, itemID string) string {
	status := ""
	for index := range journal {
		envelope := &journal[index]
		if len(envelope.Event) == 0 {
			continue
		}
		var event hostChatDurableEvent
		if json.Unmarshal(envelope.Event, &event) != nil || event.Type != "item" || len(event.Item) == 0 {
			continue
		}
		var item hostChatItem
		if json.Unmarshal(event.Item, &item) != nil || item.Kind != "tool_call" || item.ID != itemID {
			continue
		}
		status = item.Status
	}
	return status
}

// level5TurnStatus returns the latest status of a turn in a host journal.
func level5TurnStatus(journal []hostChatEnvelope, turnID string) string {
	status := ""
	for index := range journal {
		envelope := &journal[index]
		if len(envelope.Event) == 0 {
			continue
		}
		var event hostChatDurableEvent
		if json.Unmarshal(envelope.Event, &event) != nil || event.Type != "turn" || event.Turn == nil || event.Turn.ID != turnID {
			continue
		}
		status = event.Turn.Status
	}
	return status
}

// dbQueryStrings runs a query and returns the first column of every row.
func dbQueryStrings(db *sql.DB, query string, args ...any) []string {
	rows, err := db.Query(query, args...)
	if err != nil {
		return nil
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var value string
		if rows.Scan(&value) == nil {
			out = append(out, value)
		}
	}
	return out
}

// level5BotApprovalState reads the latest mirrored state of one approval from
// the bot session journal.
func level5BotApprovalState(db *sql.DB, sessionID, approvalID string) (status, decisionType string, found bool) {
	payloads := dbQueryStrings(db, `SELECT payload FROM agent_session_events WHERE session_id=? AND epoch=? ORDER BY seq ASC`, sessionID, agentSessionEpoch)
	for _, payload := range payloads {
		var envelope struct {
			Type string `json:"type"`
			Item struct {
				ID       string          `json:"id"`
				Kind     string          `json:"kind"`
				Status   string          `json:"status"`
				Decision json.RawMessage `json:"decision"`
			} `json:"item"`
		}
		if json.Unmarshal([]byte(payload), &envelope) != nil || envelope.Type != "item" || envelope.Item.Kind != "approval_request" || envelope.Item.ID != approvalID {
			continue
		}
		found = true
		status = envelope.Item.Status
		decisionType = ""
		if len(envelope.Item.Decision) > 0 {
			var decision map[string]any
			if json.Unmarshal(envelope.Item.Decision, &decision) == nil {
				decisionType, _ = decision["type"].(string)
			}
		}
	}
	return
}

func level5BotJournalContains(db *sql.DB, sessionID, fragment string) bool {
	for _, payload := range dbQueryStrings(db, `SELECT payload FROM agent_session_events WHERE session_id=? AND epoch=? ORDER BY seq ASC`, sessionID, agentSessionEpoch) {
		if strings.Contains(payload, fragment) {
			return true
		}
	}
	return false
}

func level5EnsureWorkspace(t *testing.T, ctx context.Context, env *level5RealEnv, client *hostAgentClient) (projectID, workspaceID string) {
	t.Helper()
	if os.Getenv("YH_LEVEL5_REAL_SKIP_SETUP") == "1" {
		return os.Getenv("YH_LEVEL5_REAL_PROJECT_ID"), os.Getenv("YH_LEVEL5_REAL_WORKSPACE_ID")
	}
	repoPath := "/tmp/yanhuo-level5-bot/project-b"
	if out, code := env.ssh(t, "mkdir -p "+repoPath+" && cd "+repoPath+" && (git rev-parse --git-dir >/dev/null 2>&1 || git init -q) && (git log -1 >/dev/null 2>&1 || git -c user.email=level5@local -c user.name=level5 commit -q --allow-empty -m init) && echo ready"); code != 0 || !strings.Contains(out, "ready") {
		t.Fatalf("prepare remote repo: rc=%d out=%s", code, out)
	}
	var created struct {
		ProjectID string `json:"projectId"`
		RepoPath  string `json:"repoPath"`
	}
	if err := client.callTRPC(ctx, "", "project.create", map[string]any{
		"name": "level5-bot-project", "mode": map[string]any{"kind": "importLocal", "repoPath": repoPath, "initIfNeeded": true},
	}, &created); err != nil {
		t.Fatalf("project.create on the Linux host: %v", err)
	}
	type workspaceRow struct {
		ID             string `json:"id"`
		ProjectID      string `json:"projectId"`
		Name           string `json:"name"`
		WorktreePath   string `json:"worktreePath"`
		WorktreeExists bool   `json:"worktreeExists"`
	}
	findWorkspace := func(name string) (workspaceRow, bool) {
		var rows []workspaceRow
		if err := client.callTRPC(ctx, "", "workspace.list", map[string]any{}, &rows); err != nil {
			return workspaceRow{}, false
		}
		for _, row := range rows {
			if row.ProjectID == created.ProjectID && row.Name == name && row.ID != "" && row.WorktreeExists {
				return row, true
			}
		}
		return workspaceRow{}, false
	}
	if row, ok := findWorkspace("level5-bot-ws"); ok {
		return created.ProjectID, row.ID
	}
	var wsCreated struct {
		Workspace struct {
			ID           string `json:"id"`
			WorktreePath string `json:"worktreePath"`
		} `json:"workspace"`
	}
	if err := client.callTRPC(ctx, "", "workspaces.create", map[string]any{"projectId": created.ProjectID, "checkout": "local", "name": "level5-bot-ws"}, &wsCreated); err != nil {
		t.Fatalf("workspaces.create on the Linux host: %v", err)
	}
	if wsCreated.Workspace.ID == "" {
		t.Fatalf("workspace=%+v", wsCreated)
	}
	// The host's workspace row must report the same worktree the bot path
	// validates before every turn.
	workspace, err := client.workspace(ctx, wsCreated.Workspace.ID)
	if err != nil || !workspace.WorktreeExists {
		t.Fatalf("workspace.get on the Linux host: %+v %v", workspace, err)
	}
	return created.ProjectID, wsCreated.Workspace.ID
}

// level5EnsureOtherWorkspace returns a second local workspace in the same
// project, used to prove cross-workspace refusals against the real host.
func level5EnsureOtherWorkspace(t *testing.T, ctx context.Context, client *hostAgentClient, projectID string) string {
	t.Helper()
	type workspaceRow struct {
		ID             string `json:"id"`
		ProjectID      string `json:"projectId"`
		Name           string `json:"name"`
		WorktreeExists bool   `json:"worktreeExists"`
	}
	var rows []workspaceRow
	if err := client.callTRPC(ctx, "", "workspace.list", map[string]any{}, &rows); err == nil {
		for _, row := range rows {
			if row.ProjectID == projectID && row.Name == "level5-other-ws" && row.ID != "" && row.WorktreeExists {
				return row.ID
			}
		}
	}
	var wsCreated struct {
		Workspace struct {
			ID string `json:"id"`
		} `json:"workspace"`
	}
	if err := client.callTRPC(ctx, "", "workspaces.create", map[string]any{"projectId": projectID, "checkout": "local", "name": "level5-other-ws"}, &wsCreated); err != nil {
		t.Fatalf("workspaces.create (other) on the Linux host: %v", err)
	}
	if wsCreated.Workspace.ID == "" {
		t.Fatalf("other workspace=%+v", wsCreated)
	}
	return wsCreated.Workspace.ID
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type level5BotTurn struct {
	status   string
	response string
	errText  string
	metadata *hostWorkspaceTurnMetadata
	raw      string
}

type level5RealHarness struct {
	t            *testing.T
	ctx          context.Context
	env          *level5RealEnv
	control      *Server
	auth         *AuthStore
	bridge       *level5RealBridge
	userID       string
	orgID        string
	agentID      string
	botSession   string
	projectID    string
	workspaceID  string
	desktop      *level5Desktop
	client       *hostAgentClient
	sessions     map[string]bool
	nonce        string
	evidence     map[string]any
	evidencePath string
}

// track remembers a chat session created by this harness so it can be closed
// when the test ends (no CLI process is left running for our own sessions).
func (h *level5RealHarness) track(chatSessionID string) {
	if chatSessionID == "" {
		return
	}
	if h.sessions == nil {
		h.sessions = map[string]bool{}
	}
	h.sessions[chatSessionID] = true
}

// createDesktopSession creates a chat session through the desktop actor and
// tracks it for cleanup.
func (h *level5RealHarness) createDesktopSession(workspaceID string) string {
	h.t.Helper()
	sessionID, err := h.desktop.createSession(h.ctx, workspaceID, defaultHostWorkspaceHarness)
	if err != nil {
		h.t.Fatalf("desktop createSession: %v", err)
	}
	h.track(sessionID)
	return sessionID
}

func (h *level5RealHarness) record(key string, value any) {
	h.evidence[key] = value
	if h.evidencePath != "" {
		data, _ := json.MarshalIndent(h.evidence, "", "  ")
		_ = os.WriteFile(h.evidencePath, data, 0o644)
	}
}

func (h *level5RealHarness) target() map[string]any {
	return map[string]any{
		"kind": "host-workspace", "machineId": h.env.machineID, "workspaceId": h.workspaceID, "projectId": h.projectID, "harness": defaultHostWorkspaceHarness,
	}
}

func (h *level5RealHarness) targetFor(workspaceID string) map[string]any {
	target := h.target()
	target["workspaceId"] = workspaceID
	return target
}

func (h *level5RealHarness) botTurn(turnID string) level5BotTurn {
	var turn level5BotTurn
	_ = h.auth.db.QueryRow(`SELECT status,COALESCE(response_text,''),COALESCE(error,''),COALESCE(executor_metadata,'') FROM agent_turns WHERE id=?`, turnID).Scan(&turn.status, &turn.response, &turn.errText, &turn.raw)
	if metadata, ok := decodeHostWorkspaceTurnMetadata(turn.raw); ok {
		turn.metadata = metadata
	}
	return turn
}

func (h *level5RealHarness) waitBotTurnSettled(turnID string, timeout time.Duration) level5BotTurn {
	h.t.Helper()
	var turn level5BotTurn
	level5WaitFor(h.t, timeout, "bot turn "+turnID+" to settle", func() bool {
		turn = h.botTurn(turnID)
		return turn.status == "completed" || turn.status == "failed" || turn.status == "interrupted"
	})
	return turn
}

func (h *level5RealHarness) promptBot(promptID, text string) string {
	h.t.Helper()
	result, err := h.control.promptAgentSessionOnHostSession(h.ctx, h.userID, h.botSession, promptID, text, "", nil)
	if err != nil {
		h.t.Fatalf("promptAgentSessionOnHostSession(%s): %v", promptID, err)
	}
	turnID, _ := result["turnId"].(string)
	if turnID == "" {
		h.t.Fatalf("prompt %s returned no turnId: %v", promptID, result)
	}
	return turnID
}

func (h *level5RealHarness) attach(chatSessionID, promptID string) string {
	h.t.Helper()
	result, err := h.control.attachHostSessionAPI(h.ctx, h.userID, map[string]any{
		"sessionId": h.botSession, "chatSessionId": chatSessionID, "promptId": promptID, "executionTarget": h.target(),
	})
	if err != nil {
		h.t.Fatalf("attachHostSessionAPI(%s): %v", chatSessionID, err)
	}
	turnID, _ := result["turnId"].(string)
	if turnID == "" {
		h.t.Fatalf("attach %s returned no turnId: %v", chatSessionID, result)
	}
	return turnID
}

// waitBotApprovalMirrored waits until the bot journal has the named approval.
func (h *level5RealHarness) waitBotApprovalMirrored(approvalID string, timeout time.Duration) {
	h.t.Helper()
	level5WaitFor(h.t, timeout, "approval "+approvalID+" mirrored into the bot journal", func() bool {
		_, _, found := level5BotApprovalState(h.auth.db, h.botSession, approvalID)
		return found
	})
}

// waitHostNextPendingApproval waits for a pending approval in the host
// journal that is not the excluded one.
func (h *level5RealHarness) waitHostNextPendingApproval(chatSessionID, exclude string, timeout time.Duration) string {
	h.t.Helper()
	var approvalID string
	level5WaitFor(h.t, timeout, "the next pending approval in host session "+chatSessionID, func() bool {
		pending, _ := level5PendingApproval(h.hostJournal(chatSessionID))
		if pending != "" && pending != exclude {
			approvalID = pending
			return true
		}
		return false
	})
	return approvalID
}

func (h *level5RealHarness) waitBotApproval(approvalID, wantStatus, wantDecision string, timeout time.Duration) {
	h.t.Helper()
	level5WaitFor(h.t, timeout, fmt.Sprintf("bot journal approval %s -> %s/%s", approvalID, wantStatus, wantDecision), func() bool {
		status, decision, found := level5BotApprovalState(h.auth.db, h.botSession, approvalID)
		if !found || status != wantStatus {
			return false
		}
		return wantDecision == "" || decision == wantDecision
	})
}

func (h *level5RealHarness) waitLinuxFile(path, want string, timeout time.Duration) {
	h.t.Helper()
	level5WaitFor(h.t, timeout, "Linux file "+path, func() bool {
		out, code := h.env.ssh(h.t, "cat "+path+" 2>/dev/null")
		return code == 0 && strings.Contains(out, want)
	})
}

func (h *level5RealHarness) linuxFileDigest(path string) map[string]any {
	h.t.Helper()
	out, code := h.env.ssh(h.t, "cat "+path+" 2>/dev/null")
	if code != 0 {
		return map[string]any{"path": path, "exists": false}
	}
	sum, _ := h.env.ssh(h.t, "sha256sum "+path+" 2>/dev/null")
	fields := strings.Fields(sum)
	digest := ""
	if len(fields) > 0 {
		digest = fields[0]
	}
	return map[string]any{"path": path, "exists": true, "content": strings.TrimSpace(out), "sha256": digest, "verifiedVia": "ssh cat + sha256sum"}
}

// waitHostTurnSettled waits for a host turn to reach a terminal status and
// returns it. The bot turn can settle in the control plane slightly before
// the host finishes cancelling, so tests that check the desktop view must
// wait for the host side as well.
func (h *level5RealHarness) waitHostTurnSettled(chatSessionID, turnID string, timeout time.Duration) string {
	h.t.Helper()
	var status string
	level5WaitFor(h.t, timeout, "host turn "+turnID+" to settle", func() bool {
		status = level5TurnStatus(h.hostJournal(chatSessionID), turnID)
		return status == "completed" || status == "interrupted" || status == "failed"
	})
	return status
}

func (h *level5RealHarness) hostJournal(chatSessionID string) []hostChatEnvelope {
	h.t.Helper()
	journal, err := h.desktop.journal(h.ctx, chatSessionID)
	if err != nil {
		h.t.Fatalf("host journal %s: %v", chatSessionID, err)
	}
	return journal
}

func (h *level5RealHarness) waitHostPendingApproval(chatSessionID string, timeout time.Duration) (approvalID, turnID string) {
	h.t.Helper()
	level5WaitFor(h.t, timeout, "host approval in session "+chatSessionID, func() bool {
		approvalID, turnID = level5PendingApproval(h.hostJournal(chatSessionID))
		return approvalID != ""
	})
	return approvalID, turnID
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

// scenarioB: bot creates the task (real write via approval on Linux) → the
// desktop replays and continues the same session → the bot attaches and
// continues the same session. Also proves the desktop history lists the bot's
// session and that all three turns keep one identity chain.
func (h *level5RealHarness) scenarioB() {
	t := h.t
	record := map[string]any{}
	marker := "/tmp/yanhuo-level5-bot/project-b/level5-b-" + h.nonce + ".txt"
	text := "LEVEL5-B-" + h.nonce
	botTurn := h.promptBot("level5-real-b-"+h.nonce, "MOCK_WRITE:"+marker+"|"+text)

	var chatSessionID, harnessSessionID, approvalID, hostTurnID string
	level5WaitFor(t, 120*time.Second, "the bot-created turn to reach a real approval on the Linux host", func() bool {
		turn := h.botTurn(botTurn)
		if turn.status == "failed" || turn.status == "interrupted" {
			t.Fatalf("bot-created turn ended early: status=%s error=%q response=%q", turn.status, turn.errText, turn.response)
		}
		if turn.metadata != nil {
			chatSessionID, harnessSessionID = turn.metadata.ChatSessionID, turn.metadata.HarnessSessionID
		}
		if chatSessionID == "" {
			return false
		}
		approvalID, hostTurnID = level5PendingApproval(h.hostJournal(chatSessionID))
		return approvalID != ""
	})
	h.waitBotApprovalMirrored(approvalID, 60*time.Second)
	h.track(chatSessionID)
	record["createdSession"] = map[string]any{"chatSessionId": chatSessionID, "harnessSessionId": harnessSessionID, "hostTurnId": hostTurnID, "approvalId": approvalID, "botTurnId": botTurn, "botJournalMirrored": true}

	// Bot approves; the real host executes the write once on Linux.
	if _, err := h.control.respondAgentSessionApproval(h.ctx, h.userID, h.botSession, approvalID, map[string]any{"type": "accept"}); err != nil {
		t.Fatalf("bot approval: %v", err)
	}
	h.waitBotApproval(approvalID, "answered", "accept", 30*time.Second)
	h.waitLinuxFile(marker, text, 60*time.Second)
	item, _, _ := approvalItem(h.hostJournal(chatSessionID), approvalID)
	if item.Status != "answered" || level5ApprovalDecisionType(item) != "accept" {
		t.Fatalf("host approval state=%+v", item)
	}
	record["approvedWrite"] = h.linuxFileDigest(marker)

	// The loopback mock re-issues the same write after the tool result; the
	// bot cancels that follow-up (real cancelTurn on the host).
	followUp := h.waitHostNextPendingApproval(chatSessionID, approvalID, 60*time.Second)
	if _, err := h.control.interruptAgentTurnAPI(h.ctx, h.userID, "", h.botSession, botTurn); err != nil {
		t.Fatalf("bot cancel of the follow-up: %v", err)
	}
	settled := h.waitBotTurnSettled(botTurn, 60*time.Second)
	if settled.status != "interrupted" && settled.status != "completed" {
		t.Fatalf("bot-created turn settled as %s: %s", settled.status, settled.errText)
	}
	hostSettled := h.waitHostTurnSettled(chatSessionID, hostTurnID, 60*time.Second)
	record["followUpApprovalCancelled"] = map[string]any{"approvalId": followUp, "botTurnStatus": settled.status, "hostTurnStatus": hostSettled}

	// Desktop history: the bot's session is listed with the same identity.
	listed, err := h.control.listHostSessionsAPI(h.ctx, h.userID, map[string]any{"executionTarget": h.target()})
	if err != nil {
		t.Fatalf("listHostSessionsAPI: %v", err)
	}
	desktopRow := map[string]any{}
	for _, row := range listed["sessions"].([]map[string]any) {
		if row["chatSessionId"] == chatSessionID {
			desktopRow = row
		}
	}
	if len(desktopRow) == 0 || desktopRow["harnessSessionId"] != harnessSessionID || desktopRow["live"] != true {
		t.Fatalf("desktop history row for the bot session=%v", desktopRow)
	}
	record["desktopHistoryRow"] = desktopRow

	// Desktop resumes: replay the journal, then continue the same CLI session.
	replayed := h.hostJournal(chatSessionID)
	if status := level5TurnStatus(replayed, hostTurnID); status != hostSettled {
		t.Fatalf("desktop replay of the bot turn=%s want %s", status, hostSettled)
	}
	if !strings.Contains(level5JournalUserTexts(replayed), "MOCK_WRITE:"+marker) {
		t.Fatal("desktop replay lost the bot's prompt")
	}
	if err := h.desktop.prompt(h.ctx, chatSessionID, "MOCK_REPLY: desktop continues "+h.nonce); err != nil {
		t.Fatalf("desktop prompt: %v", err)
	}
	var desktopTurnID, desktopReply string
	level5WaitFor(t, 90*time.Second, "the desktop's follow-up turn to complete", func() bool {
		journal := h.hostJournal(chatSessionID)
		for index := range journal {
			envelope := &journal[index]
			if len(envelope.Event) == 0 {
				continue
			}
			var event hostChatDurableEvent
			if json.Unmarshal(envelope.Event, &event) != nil || event.Type != "turn" || event.Turn == nil || event.Turn.ID == hostTurnID || event.Turn.Status != "completed" {
				continue
			}
			desktopTurnID = event.Turn.ID
		}
		if desktopTurnID == "" {
			return false
		}
		texts := agentTexts(journal, desktopTurnID)
		if len(texts) == 0 {
			return false
		}
		desktopReply = texts[len(texts)-1]
		return strings.Contains(desktopReply, "MOCK_REPLY: desktop continues "+h.nonce)
	})
	stateAfter, err := h.desktop.session(h.ctx, chatSessionID)
	if err != nil || stateAfter.Session == nil || stateAfter.Session.HarnessSessionID != harnessSessionID {
		t.Fatalf("desktop continuation changed the harness session: %+v %v", stateAfter, err)
	}
	record["desktopContinued"] = map[string]any{"hostTurnId": desktopTurnID, "reply": desktopReply, "harnessSessionIdUnchanged": true}

	// Bot attaches to the desktop's session (snapshot: turn already settled).
	attachTurn := h.attach(chatSessionID, "level5-real-b-attach-"+h.nonce)
	attachSettled := h.waitBotTurnSettled(attachTurn, 60*time.Second)
	if attachSettled.status != "completed" {
		t.Fatalf("attach to the desktop session failed: status=%s error=%s", attachSettled.status, attachSettled.errText)
	}
	identity, err := h.control.hostSessionTurnStateAPI(h.ctx, h.userID, attachTurn)
	if err != nil {
		t.Fatalf("hostSessionTurnStateAPI: %v", err)
	}
	for key, want := range map[string]string{
		"machineId": h.env.machineID, "workspaceId": h.workspaceID, "chatSessionId": chatSessionID,
		"harnessSessionId": harnessSessionID, "engine": defaultHostWorkspaceHarness, "operation": hostTurnOperationAttach,
	} {
		if got, _ := identity[key].(string); got != want {
			t.Fatalf("identity %s=%q want %q (state=%v)", key, got, want, identity)
		}
	}
	record["botAttachIdentity"] = identity
	record["botAttachAnswer"] = attachSettled.response

	// Bot continues the same conversation by naming the host session.
	continuedTurn := h.promptBotID("level5-real-b-continue-"+h.nonce, "MOCK_REPLY: bot continues "+h.nonce, chatSessionID)
	continued := h.waitBotTurnSettled(continuedTurn, 90*time.Second)
	if continued.status != "completed" || continued.metadata == nil || continued.metadata.ChatSessionID != chatSessionID || continued.metadata.HarnessSessionID != harnessSessionID {
		t.Fatalf("bot continuation did not stay on the same session: %+v", continued)
	}
	level5WaitFor(t, 30*time.Second, "bot continuation reply in the host journal", func() bool {
		journal := h.hostJournal(chatSessionID)
		for index := range journal {
			envelope := &journal[index]
			if len(envelope.Event) == 0 {
				continue
			}
			var event hostChatDurableEvent
			if json.Unmarshal(envelope.Event, &event) != nil || event.Type != "item" || len(event.Item) == 0 {
				continue
			}
			var item hostChatItem
			if json.Unmarshal(event.Item, &item) == nil && item.Kind == "agent_message" && strings.Contains(item.Text, "MOCK_REPLY: bot continues "+h.nonce) {
				return true
			}
		}
		return false
	})
	record["botContinuation"] = map[string]any{"turnId": continuedTurn, "chatSessionId": continued.metadata.ChatSessionID, "harnessSessionId": continued.metadata.HarnessSessionID, "response": continued.response}
	h.record("scenarioB", map[string]any{"result": "PASS", "details": record})
}

func level5JournalUserTexts(journal []hostChatEnvelope) string {
	parts := []string{}
	for index := range journal {
		envelope := &journal[index]
		if len(envelope.Event) == 0 {
			continue
		}
		var event hostChatDurableEvent
		if json.Unmarshal(envelope.Event, &event) != nil || event.Type != "item" || len(event.Item) == 0 {
			continue
		}
		var item struct {
			Kind    string `json:"kind"`
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		}
		if json.Unmarshal(event.Item, &item) == nil && item.Kind == "user_message" {
			for _, part := range item.Content {
				parts = append(parts, part.Text)
			}
		}
	}
	return strings.Join(parts, "\n")
}

// scenarioA: desktop creates a task needing approval → bot queries progress →
// bot attaches → bot approves → desktop sees the decision and the completed
// tool on Linux.
func (h *level5RealHarness) scenarioA() {
	t := h.t
	record := map[string]any{}
	marker := "/tmp/yanhuo-level5-bot/project-b/level5-a-" + h.nonce + ".txt"
	text := "LEVEL5-A-" + h.nonce
	sessionID := h.createDesktopSession(h.workspaceID)
	stream := h.desktop.stream(t, h.ctx, sessionID)
	defer stream.Close()
	if err := h.desktop.prompt(h.ctx, sessionID, "MOCK_WRITE:"+marker+"|"+text); err != nil {
		t.Fatalf("desktop prompt: %v", err)
	}
	approvalID, hostTurnID := h.waitHostPendingApproval(sessionID, 90*time.Second)

	// Bot queries progress before attaching.
	progress, err := h.control.hostSessionStateAPI(h.ctx, h.userID, map[string]any{"chatSessionId": sessionID, "executionTarget": h.target()})
	if err != nil {
		t.Fatalf("hostSessionStateAPI: %v", err)
	}
	summary, _ := progress["session"].(*hostSessionSummary)
	if summary == nil || summary.ActiveTurn == nil || summary.ActiveTurn.ID != hostTurnID || len(summary.PendingApprovals) != 1 || summary.PendingApprovals[0]["id"] != approvalID {
		t.Fatalf("bot progress query before attach=%+v", summary)
	}
	if len(summary.ToolSummary) == 0 || summary.ToolSummary[0]["title"] != "write_file" {
		t.Fatalf("bot tool summary=%v", summary.ToolSummary)
	}
	if summary.WorkspaceID != h.workspaceID || summary.Engine != defaultHostWorkspaceHarness || summary.HarnessSessionID == "" {
		t.Fatalf("bot progress identity=%+v", summary)
	}
	record["botProgressQuery"] = map[string]any{"activeTurnId": summary.ActiveTurn.ID, "pendingApprovals": summary.PendingApprovals, "toolSummary": summary.ToolSummary, "harnessSessionId": summary.HarnessSessionID, "workspaceId": summary.WorkspaceID, "engine": summary.Engine}

	// Bot attaches and approves.
	attachTurn := h.attach(sessionID, "level5-real-a-attach-"+h.nonce)
	h.waitBotApprovalMirrored(approvalID, 60*time.Second)
	if !level5BotJournalContains(h.auth.db, h.botSession, "MOCK_WRITE:"+marker) {
		t.Fatal("bot transcript did not mirror the desktop's prompt")
	}
	if _, err := h.control.respondAgentSessionApproval(h.ctx, h.userID, h.botSession, approvalID, map[string]any{"type": "accept"}); err != nil {
		t.Fatalf("bot approval of the desktop task: %v", err)
	}
	h.waitBotApproval(approvalID, "answered", "accept", 30*time.Second)
	h.waitLinuxFile(marker, text, 60*time.Second)
	stream.reader.waitFor(t, 30*time.Second, "desktop stream showing the bot's approval", func(envelopes []hostChatEnvelope) bool {
		item, _, found := approvalItem(envelopes, approvalID)
		return found && item.Status == "answered" && level5ApprovalDecisionType(item) == "accept"
	})
	// Desktop view of the result: its own journal shows the answered approval
	// and the completed write tool.
	journal := h.hostJournal(sessionID)
	approved, _, found := approvalItem(journal, approvalID)
	if !found || approved.Status != "answered" || level5ApprovalDecisionType(approved) != "accept" {
		t.Fatalf("desktop journal approval=%+v", approved)
	}
	if status := level5ToolCallStatus(journal, approved.TargetItemID); status != "completed" {
		t.Fatalf("desktop journal tool %q status=%q", approved.TargetItemID, status)
	}
	record["desktopSawResult"] = map[string]any{"approvalStatus": approved.Status, "decision": level5ApprovalDecisionType(approved), "toolItemId": approved.TargetItemID, "toolStatus": "completed", "linuxFile": h.linuxFileDigest(marker)}

	// Cancel the mock's follow-up approval to settle the bot attach turn.
	followUp := h.waitHostNextPendingApproval(sessionID, approvalID, 60*time.Second)
	if _, err := h.control.interruptAgentTurnAPI(h.ctx, h.userID, "", h.botSession, attachTurn); err != nil {
		t.Fatalf("cancel follow-up: %v", err)
	}
	settled := h.waitBotTurnSettled(attachTurn, 60*time.Second)
	if settled.status != "interrupted" && settled.status != "completed" {
		t.Fatalf("attach turn settled as %s: %s", settled.status, settled.errText)
	}
	hostStatus := h.waitHostTurnSettled(sessionID, hostTurnID, 60*time.Second)
	stream.reader.waitFor(t, 30*time.Second, "desktop stream showing the cancelled follow-up", func(envelopes []hostChatEnvelope) bool {
		turn, found := latestTurn(envelopes, hostTurnID)
		return found && turn.Status == hostStatus
	})
	record["attachTurn"] = map[string]any{"turnId": attachTurn, "status": settled.status, "hostTurnStatus": hostStatus, "followUpApprovalId": followUp}
	h.record("scenarioA", map[string]any{"result": "PASS", "details": record})
}

// scenarioC: desktop creates a task and goes away before answering → bot
// takes control, approves and drives it on Linux → desktop reconnects and
// sees the bot's decision and can keep using the session.
func (h *level5RealHarness) scenarioC() {
	t := h.t
	record := map[string]any{}
	marker := "/tmp/yanhuo-level5-bot/project-b/level5-c-" + h.nonce + ".txt"
	text := "LEVEL5-C-" + h.nonce
	sessionID := h.createDesktopSession(h.workspaceID)
	if err := h.desktop.prompt(h.ctx, sessionID, "MOCK_WRITE:"+marker+"|"+text); err != nil {
		t.Fatalf("desktop prompt: %v", err)
	}
	// "Desktop closed": no desktop stream is opened and the desktop never
	// answers. Only the bot operates from here.
	approvalID, hostTurnID := h.waitHostPendingApproval(sessionID, 90*time.Second)

	progress, err := h.control.hostSessionStateAPI(h.ctx, h.userID, map[string]any{"chatSessionId": sessionID, "executionTarget": h.target()})
	if err != nil {
		t.Fatalf("hostSessionStateAPI with desktop away: %v", err)
	}
	summary, _ := progress["session"].(*hostSessionSummary)
	if summary == nil || summary.ActiveTurn == nil || summary.ActiveTurn.ID != hostTurnID || len(summary.PendingApprovals) != 1 {
		t.Fatalf("state with desktop away=%+v", summary)
	}
	record["stateWhileDesktopAway"] = map[string]any{"activeTurnId": summary.ActiveTurn.ID, "pendingApprovals": summary.PendingApprovals, "live": summary.Live}

	attachTurn := h.attach(sessionID, "level5-real-c-attach-"+h.nonce)
	h.waitBotApprovalMirrored(approvalID, 60*time.Second)
	if _, err := h.control.respondAgentSessionApproval(h.ctx, h.userID, h.botSession, approvalID, map[string]any{"type": "accept"}); err != nil {
		t.Fatalf("bot approval while desktop away: %v", err)
	}
	h.waitBotApproval(approvalID, "answered", "accept", 30*time.Second)
	h.waitLinuxFile(marker, text, 60*time.Second)
	record["botDroveTaskWhileDesktopAway"] = h.linuxFileDigest(marker)

	// The mock loops; cancel the follow-up so the turn settles.
	followUp := h.waitHostNextPendingApproval(sessionID, approvalID, 60*time.Second)
	if _, err := h.control.interruptAgentTurnAPI(h.ctx, h.userID, "", h.botSession, attachTurn); err != nil {
		t.Fatalf("cancel follow-up: %v", err)
	}
	settled := h.waitBotTurnSettled(attachTurn, 60*time.Second)
	if settled.status != "interrupted" && settled.status != "completed" {
		t.Fatalf("attach turn settled as %s: %s", settled.status, settled.errText)
	}
	hostStatus := h.waitHostTurnSettled(sessionID, hostTurnID, 60*time.Second)
	record["botAttachTurn"] = map[string]any{"turnId": attachTurn, "status": settled.status, "hostTurnStatus": hostStatus}

	// Desktop reconnects: fresh stream (replay) + journal.
	reconnect := h.desktop.stream(t, h.ctx, sessionID)
	defer reconnect.Close()
	journal := h.hostJournal(sessionID)
	approved, _, found := approvalItem(journal, approvalID)
	if !found || approved.Status != "answered" || level5ApprovalDecisionType(approved) != "accept" {
		t.Fatalf("reconnected desktop journal approval=%+v", approved)
	}
	if status := level5ToolCallStatus(journal, approved.TargetItemID); status != "completed" {
		t.Fatalf("reconnected desktop journal tool status=%q", status)
	}
	reconnect.reader.waitFor(t, 30*time.Second, "reconnected desktop stream replaying the bot's decision", func(envelopes []hostChatEnvelope) bool {
		item, _, found := approvalItem(envelopes, approvalID)
		return found && item.Status == "answered" && level5ApprovalDecisionType(item) == "accept"
	})
	state, err := h.desktop.session(h.ctx, sessionID)
	if err != nil || state.Session == nil || !state.Live {
		t.Fatalf("reconnected desktop session=%+v %v", state, err)
	}
	// Desktop continues the session after reconnecting.
	if err := h.desktop.prompt(h.ctx, sessionID, "MOCK_REPLY: desktop back "+h.nonce); err != nil {
		t.Fatalf("desktop prompt after reconnect: %v", err)
	}
	var backReply string
	level5WaitFor(t, 90*time.Second, "desktop turn after reconnect to complete", func() bool {
		journal := h.hostJournal(sessionID)
		for index := range journal {
			envelope := &journal[index]
			if len(envelope.Event) == 0 {
				continue
			}
			var event hostChatDurableEvent
			if json.Unmarshal(envelope.Event, &event) != nil || event.Type != "item" || len(event.Item) == 0 {
				continue
			}
			var item hostChatItem
			if json.Unmarshal(event.Item, &item) == nil && item.Kind == "agent_message" && strings.Contains(item.Text, "MOCK_REPLY: desktop back "+h.nonce) {
				backReply = item.Text
				return true
			}
		}
		return false
	})
	record["desktopReconnected"] = map[string]any{"approvalStatus": approved.Status, "decision": level5ApprovalDecisionType(approved), "toolStatus": "completed", "sessionLive": state.Live, "continuedReply": backReply, "followUpApprovalId": followUp, "botAttachTurnStatus": settled.status}
	h.record("scenarioC", map[string]any{"result": "PASS", "details": record})
}

// scenarioD: both online. D1: bot answers, desktop's live stream syncs.
// D2: desktop answers, the bot's late answer is refused and the bot journal
// records the desktop's decision.
func (h *level5RealHarness) scenarioD() {
	t := h.t
	record := map[string]any{}

	// D1: bot answers first; desktop stream sees the decision.
	marker1 := "/tmp/yanhuo-level5-bot/project-b/level5-d1-" + h.nonce + ".txt"
	text1 := "LEVEL5-D1-" + h.nonce
	session1 := h.createDesktopSession(h.workspaceID)
	stream1 := h.desktop.stream(t, h.ctx, session1)
	defer stream1.Close()
	if err := h.desktop.prompt(h.ctx, session1, "MOCK_WRITE:"+marker1+"|"+text1); err != nil {
		t.Fatalf("desktop prompt D1: %v", err)
	}
	approval1, hostTurn1 := h.waitHostPendingApproval(session1, 90*time.Second)
	attach1 := h.attach(session1, "level5-real-d1-attach-"+h.nonce)
	h.waitBotApprovalMirrored(approval1, 60*time.Second)
	if _, err := h.control.respondAgentSessionApproval(h.ctx, h.userID, h.botSession, approval1, map[string]any{"type": "accept"}); err != nil {
		t.Fatalf("D1 bot approval: %v", err)
	}
	stream1.reader.waitFor(t, 30*time.Second, "D1 desktop stream showing the bot's decision", func(envelopes []hostChatEnvelope) bool {
		item, _, found := approvalItem(envelopes, approval1)
		return found && item.Status == "answered" && level5ApprovalDecisionType(item) == "accept"
	})
	h.waitLinuxFile(marker1, text1, 60*time.Second)
	h.waitBotApproval(approval1, "answered", "accept", 30*time.Second)
	if _, err := h.control.interruptAgentTurnAPI(h.ctx, h.userID, "", h.botSession, attach1); err != nil {
		t.Fatalf("D1 cancel follow-up: %v", err)
	}
	settled1 := h.waitBotTurnSettled(attach1, 60*time.Second)
	if settled1.status != "interrupted" && settled1.status != "completed" {
		t.Fatalf("D1 attach turn settled as %s: %s", settled1.status, settled1.errText)
	}
	hostStatus1 := h.waitHostTurnSettled(session1, hostTurn1, 60*time.Second)
	record["d1BotAnsweredDesktopSynced"] = map[string]any{"approvalId": approval1, "linuxFile": h.linuxFileDigest(marker1), "attachTurnStatus": settled1.status, "hostTurnStatus": hostStatus1}

	// D2: desktop answers first; the bot's late answer is refused.
	marker2 := "/tmp/yanhuo-level5-bot/project-b/level5-d2-" + h.nonce + ".txt"
	text2 := "LEVEL5-D2-" + h.nonce
	session2 := h.createDesktopSession(h.workspaceID)
	stream2 := h.desktop.stream(t, h.ctx, session2)
	defer stream2.Close()
	if err := h.desktop.prompt(h.ctx, session2, "MOCK_WRITE:"+marker2+"|"+text2); err != nil {
		t.Fatalf("desktop prompt D2: %v", err)
	}
	approval2, hostTurn2 := h.waitHostPendingApproval(session2, 90*time.Second)
	attach2 := h.attach(session2, "level5-real-d2-attach-"+h.nonce)
	h.waitBotApprovalMirrored(approval2, 60*time.Second)
	if err := h.desktop.respond(h.ctx, session2, approval2, map[string]any{"type": "accept"}); err != nil {
		t.Fatalf("D2 desktop approval: %v", err)
	}
	stream2.reader.waitFor(t, 30*time.Second, "D2 desktop stream showing its own decision", func(envelopes []hostChatEnvelope) bool {
		item, _, found := approvalItem(envelopes, approval2)
		return found && item.Status == "answered" && level5ApprovalDecisionType(item) == "accept"
	})
	h.waitLinuxFile(marker2, text2, 60*time.Second)
	// The bot journal must mirror the desktop's decision.
	h.waitBotApproval(approval2, "answered", "accept", 30*time.Second)
	_, lateErr := h.control.respondAgentSessionApproval(h.ctx, h.userID, h.botSession, approval2, map[string]any{"type": "decline"})
	if lateErr == nil {
		t.Fatal("D2: the bot's late answer must be refused")
	}
	if !strings.Contains(lateErr.Error(), "already been answered") && !strings.Contains(lateErr.Error(), "CONFLICT") {
		t.Fatalf("D2 late answer error=%v", lateErr)
	}
	// The host still holds the desktop's decision (the only one applied).
	journal2 := h.hostJournal(session2)
	item2, _, found := approvalItem(journal2, approval2)
	if !found || item2.Status != "answered" || level5ApprovalDecisionType(item2) != "accept" {
		t.Fatalf("D2 host approval after late bot answer=%+v", item2)
	}
	// The late refusal was recorded in the bot journal as answered/accept, not declined.
	botStatus, botDecision, _ := level5BotApprovalState(h.auth.db, h.botSession, approval2)
	if botStatus != "answered" || botDecision != "accept" {
		t.Fatalf("D2 bot journal approval=%s/%s", botStatus, botDecision)
	}
	if _, err := h.control.interruptAgentTurnAPI(h.ctx, h.userID, "", h.botSession, attach2); err != nil {
		t.Fatalf("D2 cancel follow-up: %v", err)
	}
	settled2 := h.waitBotTurnSettled(attach2, 60*time.Second)
	if settled2.status != "interrupted" && settled2.status != "completed" {
		t.Fatalf("D2 attach turn settled as %s: %s", settled2.status, settled2.errText)
	}
	hostStatus2 := h.waitHostTurnSettled(session2, hostTurn2, 60*time.Second)
	record["d2DesktopAnsweredBotRefused"] = map[string]any{"approvalId": approval2, "lateBotAnswerRefusal": lateErr.Error(), "hostDecision": level5ApprovalDecisionType(item2), "botJournalState": botStatus + "/" + botDecision, "linuxFile": h.linuxFileDigest(marker2), "attachTurnStatus": settled2.status, "hostTurnStatus": hostStatus2}
	h.record("scenarioD", map[string]any{"result": "PASS", "details": record})
}

// scenarioE: desktop runs a long tool under approval → bot approves and then
// cancels the running turn → the Linux tool process exits → the desktop
// stream and journal show the interrupted turn.
func (h *level5RealHarness) scenarioE() {
	t := h.t
	record := map[string]any{}
	sleepSeconds := "9317"
	sessionID := h.createDesktopSession(h.workspaceID)
	stream := h.desktop.stream(t, h.ctx, sessionID)
	defer stream.Close()
	if err := h.desktop.prompt(h.ctx, sessionID, "MOCK_CMD:sleep "+sleepSeconds+"; echo LEVEL5-E-DONE-"+h.nonce); err != nil {
		t.Fatalf("desktop prompt E: %v", err)
	}
	approvalID, hostTurnID := h.waitHostPendingApproval(sessionID, 90*time.Second)
	attachTurn := h.attach(sessionID, "level5-real-e-attach-"+h.nonce)
	h.waitBotApprovalMirrored(approvalID, 60*time.Second)
	if _, err := h.control.respondAgentSessionApproval(h.ctx, h.userID, h.botSession, approvalID, map[string]any{"type": "accept"}); err != nil {
		t.Fatalf("E bot approval: %v", err)
	}
	h.waitBotApproval(approvalID, "answered", "accept", 30*time.Second)
	stream.reader.waitFor(t, 30*time.Second, "E desktop stream showing the bot's approval", func(envelopes []hostChatEnvelope) bool {
		item, _, found := approvalItem(envelopes, approvalID)
		return found && item.Status == "answered" && level5ApprovalDecisionType(item) == "accept"
	})
	// Wait until the sleep tool process is actually running on Linux. The
	// bracket in the pattern keeps pgrep from matching the remote shell that
	// runs the pgrep command itself.
	sleepPattern := "[s]leep " + sleepSeconds
	var pidsBefore string
	level5WaitFor(t, 60*time.Second, "the sleep tool process on Linux", func() bool {
		out, code := h.env.ssh(t, "pgrep -f '"+sleepPattern+"' | tr '\\n' ' '")
		pidsBefore = strings.TrimSpace(out)
		return code == 0 && pidsBefore != ""
	})
	record["linuxToolProcessBeforeCancel"] = pidsBefore

	// Bot cancels the running turn.
	if _, err := h.control.interruptAgentTurnAPI(h.ctx, h.userID, "", h.botSession, attachTurn); err != nil {
		t.Fatalf("E bot cancel: %v", err)
	}
	settled := h.waitBotTurnSettled(attachTurn, 60*time.Second)
	if settled.status != "interrupted" {
		t.Fatalf("E attach turn status=%s, want interrupted (%s)", settled.status, settled.errText)
	}
	level5WaitFor(t, 60*time.Second, "the Linux tool process to exit after the bot's cancel", func() bool {
		out, code := h.env.ssh(t, "pgrep -f '"+sleepPattern+"' | wc -l")
		return strings.TrimSpace(out) == "0" || code != 0
	})
	record["linuxToolProcessAfterCancel"] = "0"
	// Desktop status update: its stream and journal show the interrupted turn.
	stream.reader.waitFor(t, 30*time.Second, "E desktop stream showing the interrupted turn", func(envelopes []hostChatEnvelope) bool {
		turn, found := latestTurn(envelopes, hostTurnID)
		return found && turn.Status == "interrupted"
	})
	journal := h.hostJournal(sessionID)
	if status := level5TurnStatus(journal, hostTurnID); status != "interrupted" {
		t.Fatalf("E desktop journal turn status=%q", status)
	}
	record["desktopSaw"] = map[string]any{"hostTurnId": hostTurnID, "streamStatus": "interrupted", "journalStatus": "interrupted"}
	record["botAttachTurn"] = map[string]any{"turnId": attachTurn, "status": settled.status}
	h.record("scenarioE", map[string]any{"result": "PASS", "details": record})
}

// scenarioF: wrong machine, wrong workspace, unknown session and a user
// without host access are all refused explicitly; nothing is queued and no
// replacement session is created on the host.
func (h *level5RealHarness) scenarioF(existingSession string) {
	t := h.t
	client := h.control.newHostAgentClient(h.orgID, h.env.machineID, h.userID)
	otherWorkspaceID := level5EnsureOtherWorkspace(t, h.ctx, client, h.projectID)
	otherSession := h.createDesktopSession(otherWorkspaceID)
	countSessions := func(workspaceID string) int {
		rows, err := client.listSessions(h.ctx, workspaceID, 200)
		if err != nil {
			t.Fatalf("listSessions(%s): %v", workspaceID, err)
		}
		return len(rows)
	}
	sessionsBefore := map[string]int{h.workspaceID: countSessions(h.workspaceID), otherWorkspaceID: countSessions(otherWorkspaceID)}

	refusals := map[string]string{}
	expectRefusal := func(name string, userID, sessionID, chatSessionID string, target map[string]any, want []string) {
		t.Helper()
		input := map[string]any{"sessionId": sessionID, "chatSessionId": chatSessionID, "executionTarget": target, "promptId": "level5-real-f-" + name + "-" + h.nonce}
		_, err := h.control.attachHostSessionAPI(h.ctx, userID, input)
		if err == nil {
			t.Fatalf("F/%s: attach was not refused", name)
		}
		for _, fragment := range want {
			if !strings.Contains(err.Error(), fragment) {
				t.Fatalf("F/%s: err=%q want substring %q", name, err, fragment)
			}
		}
		refusals[name] = err.Error()
	}
	expectRefusal("unknown-machine", h.userID, h.botSession, existingSession,
		map[string]any{"machineId": "level5-unknown-machine", "workspaceId": h.workspaceID}, []string{"not registered"})
	expectRefusal("other-workspace-session", h.userID, h.botSession, existingSession,
		h.targetFor(otherWorkspaceID), []string{"belongs to workspace", otherWorkspaceID})
	expectRefusal("unknown-session", h.userID, h.botSession, "level5-no-such-session",
		h.target(), []string{"does not exist"})

	// A member of the organization without a host grant.
	member, err := h.auth.CreateUser(h.ctx, "level5-outsider-"+h.nonce+"@example.com", "password-1", "Outsider")
	if err != nil {
		t.Fatalf("create outsider user: %v", err)
	}
	now := time.Now().UnixMilli()
	if _, err := h.auth.db.ExecContext(h.ctx, `INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`, h.orgID, member.ID, "member", now); err != nil {
		t.Fatalf("add outsider to org: %v", err)
	}
	opened, err := h.auth.ensureDirectMessage(h.ctx, member.ID, h.agentID)
	if err != nil {
		t.Fatalf("open outsider DM: %v", err)
	}
	expectRefusal("no-host-access", member.ID, opened["sessionId"].(string), existingSession, h.target(), []string{"does not have access"})

	// A bot turn told to continue a session from another workspace fails
	// without creating a replacement session on the host.
	refusedTurn := h.promptBotID("level5-real-f-continue-"+h.nonce, "MOCK_REPLY: must be refused "+h.nonce, otherSession)
	refused := h.waitBotTurnSettled(refusedTurn, 90*time.Second)
	if refused.status != "failed" || !strings.Contains(refused.errText, "refusing to continue it under another workspace") {
		t.Fatalf("F/continue-other-workspace: status=%s error=%q", refused.status, refused.errText)
	}
	refusals["continue-other-workspace"] = refused.errText

	// None of the refusals created or replaced a session on the host.
	sessionsAfter := map[string]int{h.workspaceID: countSessions(h.workspaceID), otherWorkspaceID: countSessions(otherWorkspaceID)}
	for workspaceID, before := range sessionsBefore {
		if sessionsAfter[workspaceID] != before {
			t.Fatalf("F: refusals changed the session count of workspace %s: %d -> %d", workspaceID, before, sessionsAfter[workspaceID])
		}
	}
	h.record("scenarioF", map[string]any{"result": "PASS", "refusals": refusals, "hostSessionsBefore": sessionsBefore, "hostSessionsAfter": sessionsAfter})
}

// promptBotID sends a prompt that must continue the named host session.
func (h *level5RealHarness) promptBotID(promptID, text, chatSessionID string) string {
	h.t.Helper()
	result, err := h.control.promptAgentSessionOnHostSession(h.ctx, h.userID, h.botSession, promptID, text, chatSessionID, nil)
	if err != nil {
		h.t.Fatalf("promptAgentSessionOnHostSession(%s, chatSessionId=%s): %v", promptID, chatSessionID, err)
	}
	turnID, _ := result["turnId"].(string)
	if turnID == "" {
		h.t.Fatalf("prompt %s returned no turnId: %v", promptID, result)
	}
	return turnID
}

func TestLevel5RealLinuxHostSharedSession(t *testing.T) {
	env := level5RealEnvironment(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Redirect ~/.yanhuo to an isolated HOME: only the host-workspace target,
	// no model providers. The operator's real provider configuration is never
	// read by the bot turn in this harness.
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	level5WriteIsolatedRuntimeConfig(t, home, env.machineID, "", "")

	httpServer, control, key, auth, ownerID := relayAccessFixture(t)
	control.relayURL = httpServer.URL
	user, err := auth.UserByID(ctx, ownerID)
	if err != nil {
		t.Fatal(err)
	}
	orgs, err := auth.OrganizationsForUser(ctx, user.ID)
	if err != nil || len(orgs) == 0 {
		t.Fatal(err)
	}
	orgID := orgs[0].ID
	if _, _, err := auth.EnsureHost(ctx, HostRegistration{OrganizationID: orgID, MachineID: env.machineID, Name: "Linux shared host"}, user.ID); err != nil {
		t.Fatal(err)
	}
	hostID := orgID + ":" + env.machineID
	jwt := mintControlJWT(t, key, "http://control.test", user.ID, []string{orgID})
	bridge := startLevel5RealBridge(ctx, t, control, httpServer.URL, hostID, jwt, env)

	agents, err := auth.ListAgents(ctx, user.ID, orgID)
	if err != nil || len(agents) == 0 {
		t.Fatal(err)
	}
	agentID, _ := agents[0]["id"].(string)
	opened, err := auth.ensureDirectMessage(ctx, user.ID, agentID)
	if err != nil {
		t.Fatal(err)
	}
	botSession, _ := opened["sessionId"].(string)
	desktop := &level5Desktop{env: env, http: &http.Client{Timeout: 35 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}}
	client := control.newHostAgentClient(orgID, env.machineID, user.ID)
	projectID, workspaceID := level5EnsureWorkspace(t, ctx, env, client)
	// Freeze the resolved workspace into the isolated bot runtime config and
	// prove the fail-fast guard before any bot turn is dispatched.
	level5WriteIsolatedRuntimeConfig(t, home, env.machineID, workspaceID, projectID)
	if _, err := loadBotModelSelection(); err == nil {
		t.Fatal("isolation broken: the isolated HOME must not provide any model selection")
	}
	seed := control.seedBotTurnExecution(ctx, agentID, botSession, nil, "")
	if err := level5VerifyHostSeed(seed, env.machineID, workspaceID); err != nil {
		t.Fatalf("isolation fail-fast: %v", err)
	}

	h := &level5RealHarness{
		t: t, ctx: ctx, env: env, control: control, auth: auth, bridge: bridge,
		userID: user.ID, orgID: orgID, agentID: agentID, botSession: botSession,
		projectID: projectID, workspaceID: workspaceID, desktop: desktop, client: client,
		nonce:        fmt.Sprintf("%d", time.Now().UnixMilli()%100000),
		evidencePath: os.Getenv("YH_LEVEL5_REAL_EVIDENCE"),
	}
	// Close only the chat sessions this run created, so no CLI process is
	// left behind. The shared host itself is never restarted or cleaned.
	t.Cleanup(func() {
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cleanCancel()
		for chatSessionID := range h.sessions {
			_ = client.closeSession(cleanCtx, chatSessionID)
		}
	})
	h.evidence = map[string]any{
		"checkedAt":    time.Now().UTC(),
		"chain":        "bot (controld) → relay → test-side relay bridge → SSH tunnel → Linux Host Service (chat-v3) → Chat Runtime → ACP → Yanhuo engine on Linux",
		"bridgeNote":   "the bridge is the host end of controld's /v2/control protocol (same framing as the Host Service TunnelClient); every request/frame is forwarded verbatim to the real Linux host",
		"desktopActor": "direct chat-v3 over the SSH tunnel with the host PSK (the Electron chat pane's transport); Electron UI itself is verified by the desktop workstream",
		"machineId":    env.machineID, "workspaceId": workspaceID, "projectId": projectID,
		"paidModelCalls": 0, "realMessagePlatform": "NOT TESTED", "hostRestarts": 0,
		"sharedEnvironmentModified": "reused/created only /tmp/yanhuo-level5-bot/project-b and its local workspaces; no restart/clean of the shared environment",
		"isolation": map[string]any{
			"homeIsolated": true, "operatorProvidersRead": false, "localModelSelectionAvailable": false,
			"seedKind": seed.Kind, "seedMachineId": seed.MachineID, "seedWorkspaceId": seed.WorkspaceID, "failFastVerified": true,
		},
	}
	h.record("status", "RUNNING")
	defer func() {
		if h.evidencePath != "" {
			data, _ := json.MarshalIndent(h.evidence, "", "  ")
			_ = os.WriteFile(h.evidencePath, data, 0o644)
		}
	}()

	// Real catalog and engine state on the Linux host.
	catalog, err := control.hostCatalogAPI(ctx, user.ID, map[string]any{"executionTarget": h.target()})
	if err != nil {
		t.Fatalf("hostCatalogAPI: %v", err)
	}
	h.record("catalog", catalog)
	var engineBefore map[string]any
	if err := client.callTRPC(ctx, "", "agents.yanhuoCoderEngineGet", map[string]any{}, &engineBefore); err != nil {
		t.Fatalf("agents.yanhuoCoderEngineGet: %v", err)
	}
	h.record("engineBefore", engineBefore)
	if mode, _ := engineBefore["mode"].(string); mode != "cli" {
		var engineAfter map[string]any
		if err := client.callTRPC(ctx, "", "agents.yanhuoCoderEngineSet", map[string]any{"mode": "cli", "customCliPath": "/tmp/yanhuo-level3-linux/bin/yanhuo"}, &engineAfter); err != nil {
			t.Fatalf("agents.yanhuoCoderEngineSet: %v", err)
		}
		h.record("engineAfter", engineAfter)
	}

	h.scenarioB()
	h.scenarioA()
	h.scenarioC()
	h.scenarioD()
	h.scenarioE()

	// Scenario F uses the session created by scenario B as the existing
	// session; its id is recorded there.
	existingSession := ""
	if b, ok := h.evidence["scenarioB"].(map[string]any); ok {
		if details, ok := b["details"].(map[string]any); ok {
			if created, ok := details["createdSession"].(map[string]any); ok {
				existingSession, _ = created["chatSessionId"].(string)
			}
		}
	}
	if existingSession == "" {
		t.Fatal("scenario B did not record its session id")
	}
	h.scenarioF(existingSession)

	h.record("bridgeRequests", map[string]any{
		"createSession":     bridge.requestCount("createSession"),
		"prompt":            bridge.requestCount("/trpc/prompt"),
		"respondToApproval": bridge.requestCount("respondToApproval"),
		"cancelTurn":        bridge.requestCount("cancelTurn"),
		"streams":           bridge.requestCount("/stream"),
	})
	h.record("status", "PASS")
}
