package islo

// Real end-to-end smoke test. Unlike the rest of this package it talks to the
// real Islo service through the official CLI, so it is opt-in:
//
//	YANHUO_ISLO_E2E=1 \
//	YANHUO_ISLO_BIN_DIR=<dir with hostd.exe and relayd.exe> \
//	YANHUO_ISLO_CLI=<islo.exe> \
//	YANHUO_ISLO_FACTORY=<factory key> YANHUO_ISLO_MODEL=<model> \
//	YANHUO_ISLO_E2E_OUT=<report dir> \
//	go test ./internal/islo/ -run TestRealIsloEndToEnd -v -count=1 -timeout 25m
//
// It builds nothing: point it at a fresh `go build`. It starts its own relayd
// and hostd on free loopback ports with a throw-away config directory (it
// never touches a running service, pairing or database), pairs them, and
// drives the same RPC path the web client uses. It creates exactly one new
// remote conversation and leaves it in place for inspection. The report it
// writes holds short ids only — no owner token, pairing code, local token or
// host path.

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"text/template"
	"time"
)

const (
	e2eHostName = "islo-e2e"
	e2eTurnWait = 8 * time.Minute
)

type e2e struct {
	t        *testing.T
	cli      string
	factory  string
	relayURL string
	owner    string
	pairCode string
	hostID   string
	hostExe  string
	hostDir  string
	hostCfg  string
	hostd    *exec.Cmd
	hostLog  *bytes.Buffer
	relayLog *bytes.Buffer
	report   map[string]any
	checks   *[]map[string]any
	secrets  []string
}

type e2eEvent struct {
	EventType   string `json:"eventType"`
	TurnID      string `json:"turnId"`
	PayloadJSON string `json:"payloadJson"`
	Seq         int64  `json:"seq"`
}

type rpcResponse struct {
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

type turnOutcome struct {
	TurnID    string
	CommandID string
	Events    []e2eEvent
	Kind      string // the terminal event: turn_completed | turn_failed | turn_cancelled
	Text      string // every agent_message_chunk of the turn, in order
	Duration  time.Duration
}

// ---------------------------------------------------------------- plumbing

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func shortID(id string) string {
	if len(id) > 8 {
		return id[:8]
	}
	return id
}

func samePath(a, b string) bool {
	clean := func(p string) string {
		abs, err := filepath.Abs(p)
		if err != nil {
			abs = p
		}
		return strings.ToLower(filepath.Clean(abs))
	}
	return clean(a) == clean(b)
}

func secs(d time.Duration) float64 { return float64(d.Milliseconds()) / 1000 }

func freePort(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return fmt.Sprint(l.Addr().(*net.TCPAddr).Port)
}

func decodeInto(t *testing.T, b []byte, out any) {
	t.Helper()
	if err := json.Unmarshal(b, out); err != nil {
		t.Fatalf("decode %.200s: %v", string(b), err)
	}
}

// httpJSON is the same call yhctl makes against the relay.
func httpJSON(t *testing.T, method, url, token string, body any) json.RawMessage {
	t.Helper()
	var reader io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := (&http.Client{Timeout: 110 * time.Second}).Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("%s %s: HTTP %d %s", method, url, resp.StatusCode, b)
	}
	return b
}

func waitFor(t *testing.T, what string, limit time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(limit)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(300 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func processAlive(pid int) bool {
	out, err := exec.Command("tasklist", "/FI", fmt.Sprintf("PID eq %d", pid), "/NH").Output()
	return err == nil && strings.Contains(string(out), fmt.Sprintf(" %d ", pid))
}

// randomToken is the context challenge: no dictionary word, nothing personal.
func randomToken(n int) string {
	const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	out := make([]byte, n)
	for i := range out {
		idx, _ := rand.Int(rand.Reader, big.NewInt(int64(len(alphabet))))
		out[i] = alphabet[idx.Int64()]
	}
	return string(out)
}

// ---------------------------------------------------------------- the run

func (e *e2e) check(name string, ok bool, detail any) {
	e.t.Helper()
	status := "pass"
	if !ok {
		status = "fail"
		e.t.Errorf("%s: %v", name, detail)
	}
	*e.checks = append(*e.checks, map[string]any{"name": name, "status": status, "detail": detail})
	e.t.Logf("CHECK [%s] %s", status, name)
}

func (e *e2e) blocked(what string, err error) {
	e.t.Helper()
	*e.checks = append(*e.checks, map[string]any{"name": what, "status": "blocked", "detail": err.Error()})
	e.t.Fatalf("%s: %v", what, err)
}

// startHost launches hostd with the given config directory (a relative one
// is resolved from workDir) and returns once it is online.
func (e *e2e) startHost(configDir, workDir string) {
	e.t.Helper()
	local := "127.0.0.1:" + freePort(e.t)
	args := []string{"--config-dir", configDir, "--local", local, "--relay", e.relayURL, "--name", e2eHostName}
	if e.pairCode != "" {
		args = append(args, "--pair", e.pairCode)
		e.secrets = append(e.secrets, e.pairCode)
		e.pairCode = ""
	}
	e.hostLog = &bytes.Buffer{}
	e.hostd = exec.Command(e.hostExe, args...)
	e.hostd.Dir = workDir
	e.hostd.Stdout, e.hostd.Stderr = e.hostLog, e.hostLog
	if err := e.hostd.Start(); err != nil {
		e.blocked("start hostd", err)
	}
	hostd := e.hostd
	e.t.Cleanup(func() {
		if hostd.Process != nil && hostd.ProcessState == nil {
			_ = hostd.Process.Kill()
			_ = hostd.Wait()
		}
	})
	waitFor(e.t, "the hostd local api", 30*time.Second, func() bool {
		resp, err := (&http.Client{Timeout: 2 * time.Second}).Get("http://" + local + "/healthz")
		if err != nil {
			return false
		}
		resp.Body.Close()
		return resp.StatusCode == http.StatusOK
	})
	waitFor(e.t, "the host to come online at the relay", 45*time.Second, func() bool {
		var hosts []struct {
			ID     string `json:"id"`
			Name   string `json:"name"`
			Online bool   `json:"online"`
		}
		decodeInto(e.t, httpJSON(e.t, http.MethodGet, e.relayURL+"/api/hosts", e.owner, nil), &hosts)
		for _, h := range hosts {
			if h.Name == e2eHostName && h.Online {
				e.hostID = h.ID
				return true
			}
		}
		return false
	})
}

func (e *e2e) stopHost() {
	e.t.Helper()
	if err := e.hostd.Process.Kill(); err != nil {
		e.blocked("stop hostd", err)
	}
	_ = e.hostd.Wait()
	e.hostd = nil
}

// rpcRaw is the same round trip yhctl rpc performs; the caller inspects the
// response, error included.
func (e *e2e) rpcRaw(method string, params any) *rpcResponse {
	e.t.Helper()
	resp := &rpcResponse{}
	decodeInto(e.t, httpJSON(e.t, http.MethodPost, e.relayURL+"/api/hosts/"+e.hostID+"/rpc", e.owner,
		map[string]any{"id": "islo-e2e", "kind": "rpc", "method": method, "params": params}), resp)
	return resp
}

func errCode(err *struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}) string {
	if err == nil {
		return ""
	}
	return err.Code
}

func errMessage(err *struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}) string {
	if err == nil {
		return ""
	}
	return err.Message
}

func (e *e2e) rpc(method string, params any, out any) *rpcResponse {
	e.t.Helper()
	resp := e.rpcRaw(method, params)
	if resp.Error != nil {
		e.blocked(method, fmt.Errorf("%s: %s", resp.Error.Code, resp.Error.Message))
	}
	if out != nil {
		decodeInto(e.t, resp.Result, out)
	}
	return resp
}

func (e *e2e) events(sessionID string) []e2eEvent {
	var events []e2eEvent
	e.rpc("journal.since", map[string]any{"sessionId": sessionID, "sinceSeq": 0}, &events)
	return events
}

// startTurn sends one prompt and returns its turn id; the turn is still
// running.
func (e *e2e) startTurn(sessionID, text string) (turnID, commandID string) {
	e.t.Helper()
	commandID = newCommandID()
	var started struct {
		TurnID string `json:"turnId"`
	}
	e.rpc("sessions.prompt", map[string]any{"sessionId": sessionID, "prompt": text, "commandId": commandID}, &started)
	if started.TurnID == "" {
		e.blocked("sessions.prompt", fmt.Errorf("no turnId returned"))
	}
	return started.TurnID, commandID
}

// waitTurn polls the journal until the turn's single terminal event lands.
func (e *e2e) waitTurn(sessionID, turnID string, began time.Time) turnOutcome {
	e.t.Helper()
	deadline := time.Now().Add(e2eTurnWait)
	for time.Now().Before(deadline) {
		for _, ev := range e.events(sessionID) {
			if ev.EventType == "spawn_failed" {
				e.blocked("turn "+shortID(turnID), fmt.Errorf("%s", ev.PayloadJSON))
			}
			if ev.TurnID == turnID && isTerminal(ev.EventType) {
				return e.outcome(sessionID, turnID, ev.EventType, time.Since(began))
			}
		}
		time.Sleep(600 * time.Millisecond)
	}
	e.blocked("turn "+shortID(turnID), fmt.Errorf("no terminal journal event within %v", e2eTurnWait))
	return turnOutcome{}
}

func isTerminal(eventType string) bool {
	return eventType == "turn_completed" || eventType == "turn_failed" || eventType == "turn_cancelled"
}

func (e *e2e) outcome(sessionID, turnID, kind string, took time.Duration) turnOutcome {
	out := turnOutcome{TurnID: turnID, Kind: kind, Duration: took}
	for _, ev := range e.events(sessionID) {
		if ev.TurnID != turnID {
			continue
		}
		out.Events = append(out.Events, ev)
		if ev.EventType == "agent_message_chunk" {
			var p struct {
				Text string `json:"text"`
			}
			_ = json.Unmarshal([]byte(ev.PayloadJSON), &p)
			out.Text += p.Text
		}
	}
	return out
}

func (e *e2e) send(sessionID, text string) turnOutcome {
	e.t.Helper()
	began := time.Now()
	turnID, commandID := e.startTurn(sessionID, text)
	out := e.waitTurn(sessionID, turnID, began)
	out.CommandID = commandID
	return out
}

// wellFormed is the journal shape of one turn: the prompt first, the reply
// chunks after it (at least one when a reply is expected), and exactly one
// terminal event last.
func wellFormed(out turnOutcome, expectReply bool) bool {
	n := len(out.Events)
	if n < 2 || out.Events[0].EventType != "user_prompt" || out.Events[n-1].EventType != out.Kind || !isTerminal(out.Kind) {
		return false
	}
	terminals, chunks := 0, 0
	for _, ev := range out.Events[1 : n-1] {
		switch {
		case isTerminal(ev.EventType):
			terminals++
		case ev.EventType == "agent_message_chunk":
			chunks++
		}
	}
	return terminals == 0 && (!expectReply || chunks > 0)
}

func eventTypes(events []e2eEvent) []string {
	out := []string{}
	for _, ev := range events {
		out = append(out, ev.EventType)
	}
	return out
}

// cloud reads the remote conversation straight through the official CLI —
// the same read the bridge performs — to cross-check the journal.
func (e *e2e) cloud(runID string) (*conversation, error) {
	caller := &CLICaller{CLI: e.cli, Dir: e.t.TempDir(), Timeout: 40 * time.Second}
	_, body, err := caller.Call(context.Background(), "GET", "/factories/"+e.factory+"/line-runs/"+runID+"/conversation", nil)
	if err != nil {
		return nil, err
	}
	var conv conversation
	if err := json.Unmarshal(body, &conv); err != nil {
		return nil, err
	}
	return &conv, nil
}

func cloudSummary(c *conversation) map[string]any {
	if c == nil {
		return nil
	}
	users, managers := []map[string]any{}, []map[string]any{}
	for _, it := range c.Items {
		switch it.Kind {
		case "user_message":
			users = append(users, map[string]any{"chars": len([]rune(it.Text)), "starts": prefix(it.Text, 12)})
		case "manager_message":
			managers = append(managers, map[string]any{"status": it.Status, "text": prefix(deref(it.DisplayText), 60), "userError": deref(it.UserError)})
		}
	}
	state := ""
	if c.Composer != nil {
		state = c.Composer.State
	}
	return map[string]any{"userMessages": users, "managerMessages": managers, "composer": state, "managerRunning": c.ManagerRunning}
}

func cloudOrErr(c *conversation, err error) map[string]any {
	if err != nil {
		return map[string]any{"error": err.Error()}
	}
	return cloudSummary(c)
}

// lastManagerIs reports that the conversation is idle and its last manager
// message ended with the given status.
func lastManagerIs(c *conversation, err error, status string) bool {
	if err != nil || c == nil || c.working() {
		return false
	}
	for i := len(c.Items) - 1; i >= 0; i-- {
		if c.Items[i].Kind == "manager_message" {
			return c.Items[i].Status == status
		}
	}
	return false
}

func countKind(c *conversation, kind string) int {
	n := 0
	for _, it := range c.Items {
		if it.Kind == kind {
			n++
		}
	}
	return n
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func prefix(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "…"
}

func (e *e2e) mapping(sessionID string) *Mapping {
	b, err := os.ReadFile(filepath.Join(e.hostDir, "sessions", sessionID+".json"))
	if err != nil {
		return nil
	}
	var m Mapping
	if json.Unmarshal(b, &m) != nil {
		return nil
	}
	return &m
}

var reportTemplate = template.Must(template.New("report").Funcs(template.FuncMap{"json": func(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}}).Parse(`# Islo ACP real end-to-end report

- Generated: {{.when}}
- CLI SHA-256: ` + "`{{.cliSha}}`" + `
- Scope: one new Islo conversation (run ` + "`{{.runShort}}`" + `), ACP session ` + "`{{.sessionShort}}`" + `, test host ` + "`{{.hostShort}}`" + ` on throw-away loopback ports and a temporary config directory.
- Left out on purpose: owner token, pairing code, local token, full ids, host paths, account data.

| Result | Check | Detail |
| --- | --- | --- |
{{range .checks}}| **{{.status}}** | {{.name}} | ` + "`{{json .detail}}`" + ` |
{{end}}
`))

func TestRealIsloEndToEnd(t *testing.T) {
	if os.Getenv("YANHUO_ISLO_E2E") != "1" {
		t.Skip("set YANHUO_ISLO_E2E=1 to run against the real Islo service (creates one real conversation)")
	}
	binDir, cli := os.Getenv("YANHUO_ISLO_BIN_DIR"), os.Getenv("YANHUO_ISLO_CLI")
	factory, model := os.Getenv("YANHUO_ISLO_FACTORY"), os.Getenv("YANHUO_ISLO_MODEL")
	outDir := os.Getenv("YANHUO_ISLO_E2E_OUT")
	for name, value := range map[string]string{"YANHUO_ISLO_BIN_DIR": binDir, "YANHUO_ISLO_CLI": cli, "YANHUO_ISLO_FACTORY": factory, "YANHUO_ISLO_MODEL": model} {
		if value == "" {
			t.Fatalf("%s is required", name)
		}
	}
	root := t.TempDir()
	checks := []map[string]any{}
	e := &e2e{t: t, cli: cli, factory: factory, hostExe: filepath.Join(binDir, "hostd.exe"), hostCfg: filepath.Join(root, "host-config"), hostDir: filepath.Join(root, "host-config", "islo"), checks: &checks,
		report: map[string]any{"when": time.Now().Format(time.RFC3339)}}
	if exe, err := os.ReadFile(cli); err == nil {
		sum := sha256.Sum256(exe)
		e.report["cliSha"] = hex.EncodeToString(sum[:])
	}

	// cliPath is written explicitly: hostd must find the CLI through the
	// config file, not through an environment variable the test inherited.
	cfg := Config{Factory: factory, Harness: envOr("YANHUO_ISLO_HARNESS", "codex"), Model: model, ModelProvider: envOr("YANHUO_ISLO_MODEL_PROVIDER", "islo_inference"), CLIPath: cli}
	t.Setenv("YANHUO_ISLO_CLI", "")
	if err := os.MkdirAll(e.hostDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfgBytes, _ := json.MarshalIndent(cfg, "", "  ")
	if err := os.WriteFile(filepath.Join(e.hostDir, "config.json"), cfgBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	// relayd on a free loopback port with its own state file and web build.
	relayPort := freePort(t)
	e.relayURL = "http://127.0.0.1:" + relayPort
	relay := exec.Command(filepath.Join(binDir, "relayd.exe"), "--addr", "127.0.0.1:"+relayPort, "--state", filepath.Join(root, "relay-state.json"), "--web", envOr("YANHUO_ISLO_WEB_DIR", filepath.Join("..", "..", "web", "dist")))
	e.relayLog = &bytes.Buffer{}
	relay.Stdout, relay.Stderr = e.relayLog, e.relayLog
	if err := relay.Start(); err != nil {
		t.Fatalf("start relayd: %v", err)
	}
	t.Cleanup(func() {
		if relay.Process != nil && relay.ProcessState == nil {
			_ = relay.Process.Kill()
			_ = relay.Wait()
		}
	})
	const tokenMarker = "bootstrap owner token (shown once): "
	waitFor(t, "the relay owner token", 20*time.Second, func() bool {
		for _, line := range strings.Split(e.relayLog.String(), "\n") {
			if i := strings.Index(line, tokenMarker); i >= 0 {
				e.owner = strings.TrimSpace(line[i+len(tokenMarker):])
				e.secrets = append(e.secrets, e.owner)
				return true
			}
		}
		return false
	})
	t.Cleanup(func() { e.writeReport(outDir) })

	var pairing struct {
		Code string `json:"code"`
	}
	decodeInto(t, httpJSON(t, http.MethodPost, e.relayURL+"/api/pairing-codes", e.owner, nil), &pairing)
	e.pairCode = pairing.Code
	e.startHost(e.hostCfg, root)
	e.report["hostShort"] = shortID(e.hostID)
	t.Logf("paired; test host %s online at %s", shortID(e.hostID), e.relayURL)

	// 1. Discovery: agents.list reports exactly what spawn will launch.
	var agents []struct {
		ID         string   `json:"id"`
		Label      string   `json:"label"`
		DriverTier int      `json:"driverTier"`
		Launchable bool     `json:"launchable"`
		ACPCommand []string `json:"acpCommand"`
		Path       string   `json:"path"`
		Note       string   `json:"note"`
	}
	e.rpc("agents.list", map[string]any{}, &agents)
	var islo struct {
		ID         string   `json:"id"`
		Label      string   `json:"label"`
		DriverTier int      `json:"driverTier"`
		Launchable bool     `json:"launchable"`
		ACPCommand []string `json:"acpCommand"`
		Path       string   `json:"path"`
		Note       string   `json:"note"`
	}
	found := false
	for _, a := range agents {
		if a.ID == "islo" {
			islo, found = a, true
		}
	}
	if !found {
		e.blocked("agents.list", fmt.Errorf("islo is not listed"))
	}
	last := len(islo.ACPCommand) - 1
	e.check("agents.list: Islo is Tier 1 and launchable; the adapter is this hostd (`hostd islo-acp`) pointed at the probed CLI",
		islo.Label == "Islo" && islo.DriverTier == 1 && islo.Launchable && len(islo.ACPCommand) >= 6 && samePath(islo.ACPCommand[0], e.hostExe) && islo.ACPCommand[1] == "islo-acp" && islo.ACPCommand[last-1] == "--islo" && samePath(islo.ACPCommand[last], islo.Path) && samePath(islo.Path, cli) && strings.Contains(islo.Note, "远端"),
		map[string]any{"label": islo.Label, "tier": islo.DriverTier, "launchable": islo.Launchable, "adapter": filepath.Base(islo.ACPCommand[0]) + " islo-acp --dir <config>/islo --islo <islo.exe>", "note": islo.Note})

	// 2. Spawn: a stable ACP session id is returned and persisted before any
	// remote conversation exists.
	var spawned struct {
		Session struct {
			ID              string `json:"id"`
			NativeSessionID string `json:"nativeSessionId"`
			ProfileID       string `json:"profileId"`
		} `json:"session"`
		Agent struct {
			Name            string `json:"name"`
			ProtocolVersion int    `json:"protocolVersion"`
			PID             int    `json:"pid"`
		} `json:"agent"`
	}
	e.rpc("sessions.spawn", map[string]any{"agentId": "islo", "cwd": "", "title": "Islo E2E", "commandId": newCommandID()}, &spawned)
	sessionID, nativeID := spawned.Session.ID, spawned.Session.NativeSessionID
	if nativeID == "" {
		e.blocked("sessions.spawn", fmt.Errorf("no nativeSessionId"))
	}
	e.report["sessionShort"] = shortID(nativeID)
	m := e.mapping(nativeID)
	e.check("sessions.spawn: ACP session id returned and mapped on disk; no remote conversation yet",
		spawned.Session.ProfileID == "islo" && m != nil && m.RunID == "" && m.CreateKey != "" && spawned.Agent.PID != 0,
		map[string]any{"session": shortID(nativeID), "runId": "", "mappingOnDisk": m != nil, "agentName": spawned.Agent.Name, "protocolVersion": spawned.Agent.ProtocolVersion, "bridgePid": spawned.Agent.PID})

	// 3. First turn: remember a random token, answer only 收到.
	token := randomToken(8)
	e.report["token"] = token
	first := fmt.Sprintf("请记住这个字符串：%s。之后我问起时，只回答这个字符串本身，不要加引号或其他任何文字。现在只回复两个字：收到", token)
	turn1 := e.send(sessionID, first)
	runID := ""
	if m = e.mapping(nativeID); m != nil {
		runID = m.RunID
		e.report["runShort"] = shortID(runID)
	}
	cloud1, err1 := e.cloud(runID)
	e.check("turn 1: journal is user_prompt → reply chunk → exactly one turn_completed; reply is 收到", wellFormed(turn1, true) && turn1.Kind == "turn_completed" && strings.TrimSpace(turn1.Text) == "收到",
		map[string]any{"events": eventTypes(turn1.Events), "reply": turn1.Text, "seconds": secs(turn1.Duration)})
	e.check("turn 1: one remote run was created; cloud shows one user message and one succeeded reply; journal text equals the cloud display_text",
		runID != "" && err1 == nil && len(cloud1.Items) == 2 && cloud1.Items[1].Status == "succeeded" && deref(cloud1.Items[1].DisplayText) == turn1.Text && !cloud1.working(),
		map[string]any{"run": shortID(runID), "cloud": cloudOrErr(cloud1, err1)})

	// 4. Duplicate request: the same commandId must not send a second message.
	var again struct {
		TurnID string `json:"turnId"`
	}
	e.rpc("sessions.prompt", map[string]any{"sessionId": sessionID, "prompt": first, "commandId": turn1.CommandID}, &again)
	cloudDup, errDup := e.cloud(runID)
	prompts := 0
	for _, ev := range e.events(sessionID) {
		if ev.EventType == "user_prompt" && strings.Contains(ev.PayloadJSON, token) {
			prompts++
		}
	}
	e.check("dedupe: resubmitting the same commandId returns the first turn and sends nothing (journal and cloud both show one message)",
		again.TurnID == turn1.TurnID && prompts == 1 && errDup == nil && countKind(cloudDup, "user_message") == 1,
		map[string]any{"turnId": shortID(again.TurnID), "sameTurn": again.TurnID == turn1.TurnID, "journalPrompts": prompts, "cloudUserMessages": countKind(cloudDup, "user_message")})

	// 5. Restart the test hostd with the README's relative --config-dir, from
	// a directory that is neither the config parent nor the session cwd. The
	// bridge runs with the session cwd, which is where a relative path broke.
	bridgePID := spawned.Agent.PID
	e.stopHost()
	waitFor(t, "the bridge process to be gone", 15*time.Second, func() bool { return !processAlive(bridgePID) })
	other := filepath.Join(root, "unrelated", "start", "dir")
	if err := os.MkdirAll(other, 0o700); err != nil {
		t.Fatal(err)
	}
	relCfg, err := filepath.Rel(other, e.hostCfg)
	if err != nil || filepath.IsAbs(relCfg) {
		t.Fatalf("config dir relative to the start dir: %q %v", relCfg, err)
	}
	e.startHost(relCfg, other)
	var resumed struct {
		OK              bool   `json:"ok"`
		NativeSessionID string `json:"nativeSessionId"`
	}
	e.rpc("sessions.load", map[string]any{"sessionId": sessionID, "commandId": newCommandID()}, &resumed)
	hasResumed := false
	for _, ev := range e.events(sessionID) {
		if ev.EventType == "session_resumed" {
			hasResumed = true
		}
	}
	if m = e.mapping(nativeID); m != nil {
		e.check("restart with a relative --config-dir from a different cwd + sessions.load: same ACP session, same remote run, journal records session_resumed, no process leaked",
			resumed.OK && resumed.NativeSessionID == nativeID && m.RunID == runID && hasResumed,
			map[string]any{"sameSession": resumed.NativeSessionID == nativeID, "run": shortID(m.RunID), "sessionResumed": hasResumed})
	}

	// 6. Second turn on the restored session: the token comes back verbatim.
	turn2 := e.send(sessionID, "刚才让你记住的字符串是什么？")
	cloud2, err2 := e.cloud(runID)
	e.check("turn 2 after restart: reply is exactly the remembered token", wellFormed(turn2, true) && turn2.Kind == "turn_completed" && strings.TrimSpace(turn2.Text) == token,
		map[string]any{"reply": turn2.Text, "expected": token, "events": eventTypes(turn2.Events), "seconds": secs(turn2.Duration)})
	e.check("turn 2: same remote run, exactly two user messages on the cloud, no duplicates",
		err2 == nil && e.mapping(nativeID) != nil && e.mapping(nativeID).RunID == runID && countKind(cloud2, "user_message") == 2 && len(cloud2.Items) == 4,
		map[string]any{"run": shortID(runID), "cloud": cloudOrErr(cloud2, err2)})

	// 7. Cancel a reply that is still being generated, then keep chatting.
	long := "请写一篇不少于 3000 字的中文长文，介绍分布式系统的一致性模型，直接开始写正文，不要提问，也不要提前结束。"
	began := time.Now()
	longTurn, _ := e.startTurn(sessionID, long)
	waitFor(t, "the remote turn to be working", 2*time.Minute, func() bool {
		c, err := e.cloud(runID)
		return err == nil && c.working()
	})
	var ack struct {
		OK     bool   `json:"ok"`
		TurnID string `json:"turnId"`
	}
	e.rpc("turns.cancel", map[string]any{"sessionId": sessionID, "commandId": newCommandID()}, &ack)
	turn3 := e.waitTurn(sessionID, longTurn, began)
	// The conversation endpoint is served by more than one replica, so a
	// single read right after the stop can still show the previous state.
	// The cloud is asked until its answer is settled, and the report says
	// whether the first read was stale.
	cloud3, err3 := e.cloud(runID)
	reads := 1
	cancelledOnCloud := lastManagerIs(cloud3, err3, "cancelled")
	for !cancelledOnCloud && reads < 15 {
		time.Sleep(2 * time.Second)
		cloud3, err3 = e.cloud(runID)
		reads++
		cancelledOnCloud = lastManagerIs(cloud3, err3, "cancelled")
	}
	e.check("cancel: turns.cancel stops the running reply; journal ends with exactly one turn_cancelled; cloud shows the reply cancelled and the manager idle",
		ack.OK && ack.TurnID == longTurn && turn3.Kind == "turn_cancelled" && wellFormed(turn3, false) && cancelledOnCloud,
		map[string]any{"cancelAckOK": ack.OK, "cancelAckTurnMatches": ack.TurnID == longTurn, "cancelledTurn": shortID(longTurn), "events": eventTypes(turn3.Events), "partialReplyChars": len([]rune(turn3.Text)), "seconds": secs(turn3.Duration), "cloudReadsUntilSettled": reads, "cloud": cloudOrErr(cloud3, err3)})
	turn4 := e.send(sessionID, "只回复两个字：继续")
	cloud4, err4 := e.cloud(runID)
	e.check("after cancel: the same conversation keeps working", wellFormed(turn4, true) && turn4.Kind == "turn_completed" && strings.Contains(turn4.Text, "继续"),
		map[string]any{"reply": turn4.Text, "events": eventTypes(turn4.Events), "seconds": secs(turn4.Duration), "cloud": cloudOrErr(cloud4, err4)})
	// 8. A Factory the account cannot use is refused when the session is
	// created, and leaves no session behind.
	e.stopHost()
	badCfg := filepath.Join(root, "bad-config")
	if err := os.MkdirAll(filepath.Join(badCfg, "islo"), 0o700); err != nil {
		t.Fatal(err)
	}
	bad := cfg
	bad.Factory = "no-such-factory-" + strings.ToLower(randomToken(6))
	if b, jerr := json.MarshalIndent(bad, "", "  "); jerr != nil || os.WriteFile(filepath.Join(badCfg, "islo", "config.json"), b, 0o600) != nil {
		t.Fatal("write bad config")
	}
	decodeInto(t, httpJSON(t, http.MethodPost, e.relayURL+"/api/pairing-codes", e.owner, nil), &pairing)
	e.pairCode = pairing.Code
	e.startHost(badCfg, root)
	spawnResp := e.rpcRaw("sessions.spawn", map[string]any{"agentId": "islo", "cwd": "", "commandId": newCommandID()})
	var leftover []json.RawMessage
	e.rpc("sessions.list", map[string]any{}, &leftover)
	refused := spawnResp.Error != nil && spawnResp.Error.Code == "spawn_failed" && strings.Contains(spawnResp.Error.Message, "islo_factory_denied")
	e.check("unknown factory: sessions.spawn is refused with islo_factory_denied and no session row survives",
		refused && len(leftover) == 0,
		map[string]any{"spawnErrorCode": errCode(spawnResp.Error), "mentionsFactoryDenied": strings.Contains(errMessage(spawnResp.Error), "islo_factory_denied"), "sessionsAfter": len(leftover)})
}

func newCommandID() string { return "islo-e2e-" + randomToken(12) }

func (e *e2e) writeReport(dir string) {
	if dir == "" {
		return
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		e.t.Error(err)
		return
	}
	redact := func(text string) string {
		for _, s := range e.secrets {
			if s != "" {
				text = strings.ReplaceAll(text, s, "<redacted>")
			}
		}
		if e.hostID != "" {
			text = strings.ReplaceAll(text, e.hostID, "<host>")
		}
		// hostd prints the config path, which contains the user profile.
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			text = strings.ReplaceAll(text, home, "<home>")
		}
		return text
	}
	e.report["checks"] = *e.checks
	var md bytes.Buffer
	if err := reportTemplate.Execute(&md, e.report); err != nil {
		e.t.Error(err)
		return
	}
	_ = os.WriteFile(filepath.Join(dir, "islo-e2e-report.md"), md.Bytes(), 0o600)
	checks, _ := json.MarshalIndent(*e.checks, "", "  ")
	_ = os.WriteFile(filepath.Join(dir, "islo-e2e-report.json"), checks, 0o600)
	_ = os.WriteFile(filepath.Join(dir, "relayd.log"), []byte(redact(e.relayLog.String())), 0o600)
	if e.hostLog != nil {
		_ = os.WriteFile(filepath.Join(dir, "hostd.log"), []byte(redact(e.hostLog.String())), 0o600)
	}
}
