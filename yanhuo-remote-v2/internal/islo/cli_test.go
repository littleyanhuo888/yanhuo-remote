package islo

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"yanhuo-remote-v2/internal/supervisor"
)

func TestScanAgentsRegistersIsloAsTierOne(t *testing.T) {
	t.Setenv("YANHUO_ISLO_CLI", "")
	var islo *supervisor.AgentStatus
	for _, agent := range supervisor.ScanAgents(context.Background()) {
		if agent.ID == "islo" {
			copy := agent
			islo = &copy
		}
	}
	if islo == nil {
		t.Fatal("islo is not in the agent presets")
	}
	if islo.Label != "Islo" || islo.DriverTier != 1 || islo.LoginHint != "islo login" || islo.Binary != "islo" {
		t.Fatalf("preset = %+v", islo)
	}
	if islo.Installed != (islo.Path != "") {
		t.Fatalf("installed/path disagree: %+v", islo)
	}
	// The adapter is hostd itself, reported missing when hostd is not found.
	if len(islo.ACPCommand) < 2 || islo.ACPCommand[1] != "islo-acp" {
		t.Fatalf("acpCommand = %v", islo.ACPCommand)
	}
	if islo.Installed && !islo.ACPInstalled {
		if !strings.Contains(islo.UnavailableReason, "hostd") {
			t.Fatalf("missing-bridge reason does not name hostd: %q", islo.UnavailableReason)
		}
	}
	if !islo.Installed && !strings.Contains(islo.UnavailableReason, "islo") {
		t.Fatalf("missing-CLI reason does not name islo: %q", islo.UnavailableReason)
	}
}

func writeExecutable(t *testing.T, dir, name string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestAgentListerBridgesThroughHostdOnlyWhenConfigured(t *testing.T) {
	cli := writeExecutable(t, t.TempDir(), "islo.exe")
	t.Setenv("YANHUO_ISLO_CLI", cli)
	hostExe := filepath.Join(t.TempDir(), "hostd.exe")
	islo := func(lister func(context.Context) []supervisor.AgentStatus) supervisor.AgentStatus {
		for _, agent := range lister(context.Background()) {
			if agent.ID == "islo" {
				return agent
			}
		}
		t.Fatal("islo missing from agents.list")
		return supervisor.AgentStatus{}
	}

	// No config file: found but not launchable, with a reason that says
	// where to configure.
	configDir := t.TempDir()
	agent := islo(AgentLister(hostExe, configDir))
	if agent.Launchable || !agent.Installed || !strings.Contains(agent.UnavailableReason, "islo_not_configured") || !strings.HasSuffix(agent.UnavailableReason, filepath.Join("islo", "config.json")+" 填写 factory、harness、model") {
		t.Fatalf("unconfigured islo = %+v", agent)
	}

	// Incomplete config.
	if err := os.MkdirAll(filepath.Join(configDir, "islo"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(configDir, ConfigFileName), []byte(`{"factory":"fac"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if agent = islo(AgentLister(hostExe, configDir)); agent.Launchable || !strings.Contains(agent.UnavailableReason, "model") {
		t.Fatalf("incomplete config = %+v", agent)
	}

	// Configured: the command probes and launches the very same executable.
	if err := os.WriteFile(filepath.Join(configDir, ConfigFileName), []byte(`{"factory":"fac","harness":"claude","model":"m"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	agent = islo(AgentLister(hostExe, configDir))
	dir := filepath.Join(configDir, "islo")
	want := []string{hostExe, "islo-acp", "--dir", dir, "--islo", cli}
	if !agent.Launchable || agent.UnavailableReason != "" || agent.ACPPath != hostExe || !agent.ACPInstalled || strings.Join(agent.ACPCommand, " ") != strings.Join(want, " ") {
		t.Fatalf("configured islo = %+v want command %v", agent, want)
	}
	if agent.Path != cli || !strings.Contains(agent.Note, "远端") {
		t.Fatalf("path/note = %+v", agent)
	}

	// A cliPath that does not exist is reported, not silently replaced.
	if err := os.WriteFile(filepath.Join(configDir, ConfigFileName), []byte(`{"factory":"fac","model":"m","cliPath":"Z:\\\\nope\\\\islo.exe"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if agent = islo(AgentLister(hostExe, configDir)); agent.Launchable || agent.Installed || !strings.Contains(agent.UnavailableReason, "cliPath") {
		t.Fatalf("bad cliPath = %+v", agent)
	}
}

func TestLoadConfigDefaultsAndValidation(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	if _, err := LoadConfig(path); !errors.Is(err, ErrNotConfigured) {
		t.Fatalf("missing file: %v", err)
	}
	if err := os.WriteFile(path, []byte(`{not json`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadConfig(path); !errors.Is(err, ErrNotConfigured) {
		t.Fatalf("broken json: %v", err)
	}
	for _, tc := range []struct {
		body string
		want string
	}{
		{`{"factory":"f","model":"m"}`, ""}, // valid: harness defaults to codex
		{`{"model":"m"}`, "factory"},
		{`{"factory":"f"}`, "model"},
		{`{"factory":"f","model":"m","harness":"vim"}`, "harness"},
		{`{"factory":"f","model":"m","modelProvider":"other"}`, "modelProvider"},
	} {
		if err := os.WriteFile(path, []byte(tc.body), 0o600); err != nil {
			t.Fatal(err)
		}
		cfg, err := LoadConfig(path)
		if tc.want == "" {
			if err != nil || cfg.Harness != "codex" {
				t.Fatalf("%s: %+v %v", tc.body, cfg, err)
			}
			continue
		}
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("%s: want error mentioning %q, got %v", tc.body, tc.want, err)
		}
	}
}

// recordedCall is one islo api invocation captured by the test runner.
type recordedCall struct {
	cli   string
	args  []string
	stdin []byte
	dir   string
}

func TestCLICallerPassesTheBodyOnStdinAndNeverOnTheCommandLine(t *testing.T) {
	var calls []recordedCall
	caller := &CLICaller{CLI: "C:\\tools\\islo.exe", Dir: "C:\\state", Run: func(ctx context.Context, cli string, args []string, stdin []byte, dir string) ([]byte, error) {
		calls = append(calls, recordedCall{cli, args, stdin, dir})
		return []byte("HTTP/1.1 202 Accepted\r\ncontent-type: application/json\r\n\r\n{\"message\":{\"id\":\"u1\"}}"), nil
	}}
	status, body, err := caller.Call(context.Background(), "POST", "/factories/fac/line-runs/abc/messages", []byte(`{"text":"你好 ; & del *","idempotency_key":"k"}`))
	if err != nil || status != 202 || strings.TrimSpace(string(body)) != `{"message":{"id":"u1"}}` {
		t.Fatalf("call: %d %s %v", status, body, err)
	}
	call := calls[0]
	// Every path carries the query workaround for the 0.95.0 404 bug.
	want := []string{"api", "/factories/fac/line-runs/abc/messages?", "-X", "POST", "-o", "json", "-i", "--input", "-"}
	if call.cli != "C:\\tools\\islo.exe" || call.dir != "C:\\state" || strings.Join(call.args, " ") != strings.Join(want, " ") {
		t.Fatalf("argv = %q dir = %q", call.args, call.dir)
	}
	if string(call.stdin) != `{"text":"你好 ; & del *","idempotency_key":"k"}` {
		t.Fatalf("stdin = %q", call.stdin)
	}
	for _, arg := range call.args {
		if strings.Contains(arg, "del *") || strings.Contains(arg, "idempotency_key") {
			t.Fatalf("request data reached the command line: %q", arg)
		}
	}

	// Reads and the stop call carry no body.
	if _, _, err := caller.Call(context.Background(), "GET", "/factories", nil); err != nil {
		t.Fatal(err)
	}
	if _, _, err := caller.Call(context.Background(), "POST", "/factories/fac/line-runs/abc/manager-turn/stop", nil); err != nil {
		t.Fatal(err)
	}
	if calls[1].stdin != nil || calls[1].args[1] != "/factories?" || calls[2].stdin != nil || calls[2].args[2] != "-X" {
		t.Fatalf("bodyless calls = %+v %+v", calls[1], calls[2])
	}
}

func TestCLICallerClassifiesFailures(t *testing.T) {
	doc := func(status int, inner string) []byte {
		return []byte(fmt.Sprintf(`{"code":"API_REQUEST_FAILED","message":"API request failed: %d","details":{"body":%s,"response":{"status_line":"HTTP/1.1 %d X"}}}`, status, inner, status))
	}
	notFound := doc(404, `{"code":"RESOURCE_NOT_FOUND","message":"Requested resource not found"}`)
	cases := []struct {
		name    string
		stdout  []byte
		runErr  error
		kind    string
		status  int
		message string
	}{
		{name: "http 401", stdout: doc(401, `{"message":"nope"}`), kind: ErrKindAuth, status: 401, message: "islo login"},
		{name: "cli oauth error", stdout: []byte(`{"code":"ERROR","message":"OAuth error: Failed to exchange API key: Authentication required"}`), kind: ErrKindAuth, message: "islo login"},
		{name: "resource not found", stdout: notFound, kind: ErrKindNotFound, status: 404},
		{name: "rate limited", stdout: doc(429, `{}`), kind: ErrKindRateLimited, status: 429, message: "429"},
		{name: "validation", stdout: doc(422, `{"code":"VALIDATION_ERROR","message":"Invalid request parameters","hint":"A message requires text or an attachment"}`), kind: ErrKindRejected, status: 422, message: "A message requires text"},
		{name: "server error", stdout: doc(503, `{}`), kind: ErrKindAPI, status: 503},
		{name: "network", runErr: errors.New("exit status 1: Error: Network error. Please check your connection."), kind: ErrKindNetwork, message: "无法连接"},
		{name: "timeout", runErr: context.DeadlineExceeded, kind: ErrKindNetwork},
		{name: "unparseable", stdout: []byte("garbage"), kind: ErrKindCLI},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			caller := &CLICaller{Run: func(context.Context, string, []string, []byte, string) ([]byte, error) {
				if tc.runErr != nil {
					return nil, tc.runErr
				}
				return tc.stdout, errors.New("exit status 1")
			}}
			_, _, err := caller.Call(context.Background(), "GET", "/x", nil)
			var apiErr *APIError
			if !errors.As(err, &apiErr) || apiErr.Kind != tc.kind || apiErr.Status != tc.status {
				t.Fatalf("err = %v (%+v)", err, apiErr)
			}
			if tc.message != "" && !strings.Contains(apiErr.Message, tc.message) {
				t.Fatalf("message = %q", apiErr.Message)
			}
		})
	}
}

func TestCLICallerBoundsOneRequest(t *testing.T) {
	caller := &CLICaller{Timeout: 30 * time.Millisecond, Run: func(ctx context.Context, _ string, _ []string, _ []byte, _ string) ([]byte, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}}
	start := time.Now()
	_, _, err := caller.Call(context.Background(), "GET", "/x", nil)
	if err == nil || time.Since(start) > 2*time.Second {
		t.Fatalf("request was not bounded: %v after %v", err, time.Since(start))
	}
}

func TestErrorsNeverCarryCredentials(t *testing.T) {
	for _, secret := range []string{
		"Authorization: Bearer QA_SENTINEL_ONLY",
		"bearer eyJhbGciOiJI.eyJzdWIi.sigsentinel",
		"\"access_token\": \"QA_SENTINEL_ONLY\"",
		"token=QA_SENTINEL_ONLY&x=1",
		"api_key: QA_SENTINEL_ONLY",
		"password: QA_SENTINEL_ONLY",
		"device yh_device_QA_SENTINEL_ONLY123",
	} {
		err := &APIError{Kind: ErrKindAPI, Message: "upstream said: " + secret + " (request 42)", Code: "E_" + secret}
		for _, text := range []string{err.Error(), Redact("x " + secret + " y")} {
			if strings.Contains(text, "QA_SENTINEL_ONLY") || strings.Contains(text, "sigsentinel") || strings.Contains(text, "eyJzdWIi") {
				t.Fatalf("credential survived in %q (input %q)", text, secret)
			}
			if !strings.Contains(text, "<redacted>") {
				t.Fatalf("marker missing in %q (input %q)", text, secret)
			}
		}
	}
	// The actionable part of an error is kept.
	kept := Redact(`Invalid request parameters: A message requires text or an attachment`)
	if !strings.Contains(kept, "A message requires text") {
		t.Fatalf("redaction ate the explanation: %q", kept)
	}
}

func TestAgentListerHandsTheBridgeAnAbsolutePath(t *testing.T) {
	cli := writeExecutable(t, t.TempDir(), "islo.exe")
	t.Setenv("YANHUO_ISLO_CLI", cli)
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "cfg", "islo"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "cfg", ConfigFileName), []byte(`{"factory":"fac","model":"m","cliPath":"islo.exe"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	writeExecutable(t, filepath.Join(root, "cfg", "islo"), "islo.exe")

	// hostd is started from an unrelated directory and passes the README's
	// relative form; the session cwd would be a third one.
	other := t.TempDir()
	t.Chdir(other)
	var agent supervisor.AgentStatus
	for _, a := range AgentLister(filepath.Join(root, "hostd.exe"), filepath.Join("..", filepath.Base(root), "cfg"))(context.Background()) {
		if a.ID == "islo" {
			agent = a
		}
	}
	cmd := agent.ACPCommand
	if !agent.Launchable || len(cmd) < 6 {
		t.Fatalf("islo not launchable: %+v", agent)
	}
	for _, mustBeAbsolute := range []string{cmd[0], cmd[3], cmd[5]} {
		if !filepath.IsAbs(mustBeAbsolute) {
			t.Fatalf("the bridge was given a relative path %q: %v", mustBeAbsolute, cmd)
		}
	}
	// A relative cliPath resolves against the config file, not the cwd.
	if want := filepath.Join(root, "cfg", "islo", "islo.exe"); !samePath(cmd[5], want) {
		t.Fatalf("cliPath resolved to %q, want %q", cmd[5], want)
	}
}

func TestCLICallerCreatesAndDeletesComputeShares(t *testing.T) {
	var calls []recordedCall
	caller := &CLICaller{CLI: "islo", Dir: "state", Run: func(ctx context.Context, cli string, args []string, stdin []byte, dir string) ([]byte, error) {
		calls = append(calls, recordedCall{cli, args, stdin, dir})
		if len(calls) == 1 {
			return []byte("HTTP/1.1 201 Created\r\ncontent-type: application/json\r\n\r\n{\"share_id\":\"shr_1\",\"url\":\"https://share.example/x/\",\"expires_at\":\"2026-12-13T15:00:00Z\"}"), nil
		}
		return []byte("HTTP/1.1 204 No Content\r\n\r\n"), nil
	}}
	share, err := caller.CreateShare(context.Background(), "sandbox-one", 38123, 3600)
	if err != nil {
		t.Fatal(err)
	}
	if share.ID != "shr_1" || share.URL != "https://share.example/x" || share.ExpiresAt == 0 {
		t.Fatalf("share = %+v", share)
	}
	want := []string{"api", "--plane", "compute", "/sandboxes/sandbox-one/shares?", "-X", "POST", "-o", "json", "-i", "--input", "-"}
	if strings.Join(calls[0].args, " ") != strings.Join(want, " ") {
		t.Fatalf("create argv = %v", calls[0].args)
	}
	var body map[string]any
	if json.Unmarshal(calls[0].stdin, &body) != nil || body["port"] != float64(38123) || body["visibility"] != "public" || body["ttl_seconds"] != float64(3600) {
		t.Fatalf("create body = %s", calls[0].stdin)
	}
	if err := caller.DeleteShare(context.Background(), "sandbox-one", "shr_1"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.Join(calls[1].args, " "), "/sandboxes/sandbox-one/shares/shr_1?") || !strings.Contains(strings.Join(calls[1].args, " "), "DELETE") {
		t.Fatalf("delete argv = %v", calls[1].args)
	}
}
