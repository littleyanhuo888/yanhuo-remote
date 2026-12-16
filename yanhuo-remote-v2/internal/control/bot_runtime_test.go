package control

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func writeYanhuoJSON(t *testing.T, name string, value any) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	dir := filepath.Join(home, ".yanhuo")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func boolPtr(value bool) *bool { return &value }

func TestLoadBotRuntimeConfigAllowUnsafeExec(t *testing.T) {
	writeYanhuoJSON(t, "bot-configs.json", map[string]any{"bots": map[string]any{
		"dev-1": map[string]any{"runtimeMode": "ssh", "sshHostId": "h1", "allowUnsafeExec": true},
		"dev-2": map[string]any{"allowUnsafeExec": false},
	}})
	if cfg := loadBotRuntimeConfig("dev-1"); !cfg.AllowUnsafeExec || cfg.RuntimeMode != "ssh" || cfg.SSHHostID != "h1" {
		t.Fatalf("dev-1 config=%+v", cfg)
	}
	// Stays opt-in: unset and explicitly false both deny shell execution.
	if cfg := loadBotRuntimeConfig("dev-2"); cfg.AllowUnsafeExec {
		t.Fatalf("dev-2 config=%+v", cfg)
	}
	if cfg := loadBotRuntimeConfig("dev-unknown"); cfg.AllowUnsafeExec {
		t.Fatalf("unknown config=%+v", cfg)
	}
}

func TestResolveBotEnvironmentCarriesDaemonAndHostKeySettings(t *testing.T) {
	writeYanhuoJSON(t, "ssh-hosts.json", map[string]any{"hosts": []map[string]any{{
		"id": "h1", "label": "cloud", "host": "cloud.invalid", "port": 22, "username": "ubuntu",
		"authType": "key", "remoteWorkdir": "/srv/app", "botSecret": "0123456789abcdef0123", "cloudBotPort": 4980,
	}}})
	env, err := resolveBotEnvironment(botRuntimeConfig{RuntimeMode: "ssh", SSHHostID: "h1", AllowUnsafeExec: true})
	if err != nil {
		t.Fatal(err)
	}
	if env.Mode != "ssh" || env.Workdir != "/srv/app" || !env.AllowUnsafeExec || env.botDaemonURL() != "http://127.0.0.1:4980" {
		t.Fatalf("env=%+v url=%q", env, env.botDaemonURL())
	}
	// An older ssh-hosts.json without allowInsecureHostKey still trusts new hosts.
	if !env.SSHHost.acceptsNewHostKeys() {
		t.Fatal("unset allowInsecureHostKey must default to accept-new")
	}
	if _, err := resolveBotEnvironment(botRuntimeConfig{RuntimeMode: "ssh", SSHHostID: "gone"}); err == nil || !strings.Contains(err.Error(), "does not exist") {
		t.Fatalf("missing host must fail instead of falling back to local: %v", err)
	}
	if _, err := resolveBotEnvironment(botRuntimeConfig{RuntimeMode: "ssh"}); err == nil || !strings.Contains(err.Error(), "sshHostId") {
		t.Fatalf("missing explicit host binding must fail: %v", err)
	}
}

func TestBuildBotSSHArgsHostKeyChecking(t *testing.T) {
	cases := []struct {
		name string
		host *botSSHHost
		want string
	}{
		{"unset trusts new keys", &botSSHHost{Host: "cloud.test", AuthType: "key"}, "StrictHostKeyChecking=accept-new"},
		{"explicitly enabled", &botSSHHost{Host: "cloud.test", AuthType: "key", AllowInsecureHostKey: boolPtr(true)}, "StrictHostKeyChecking=accept-new"},
		{"explicitly disabled", &botSSHHost{Host: "cloud.test", AuthType: "key", AllowInsecureHostKey: boolPtr(false)}, "StrictHostKeyChecking=yes"},
	}
	for _, tc := range cases {
		joined := strings.Join(buildBotSSHArgs(tc.host, "echo hi"), " ")
		if !strings.Contains(joined, tc.want) || !strings.Contains(joined, "BatchMode=yes") {
			t.Errorf("%s: args=%q", tc.name, joined)
		}
	}
	joined := strings.Join(buildBotSSHArgs(&botSSHHost{
		Host: "cloud.test", Port: 2222, PrivateKeyPath: "C:/keys/id", ProxyJump: "jump@bastion", ConnectTimeoutSeconds: 9,
		AllowInsecureHostKey: boolPtr(false),
	}, "echo hi"), " ")
	for _, want := range []string{"-p 2222", "ConnectTimeout=9", "-i C:/keys/id", "-J jump@bastion", "root@cloud.test echo hi"} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing %q in %q", want, joined)
		}
	}
}

// startMockBotDaemon serves the subset of yanhuo-bot-daemon's HTTP API that
// the supervised bot runner relies on, recording what it is asked to run.
func startMockBotDaemon(t *testing.T, secret string) (int, *[]map[string]any) {
	t.Helper()
	recorded := &[]map[string]any{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			_, _ = w.Write([]byte(`{"ok":true,"service":"yanhuo-bot-daemon"}`))
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+secret {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/v1/status" && r.Method == http.MethodGet {
			_, _ = w.Write([]byte(`{"ok":true,"service":"yanhuo-bot-daemon","hostname":"cloud-test","platform":"linux","uptimeSeconds":12}`))
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		*recorded = append(*recorded, body)
		command, _ := body["command"].(string)
		switch {
		case strings.Contains(command, "sed -n"):
			_, _ = w.Write([]byte(`{"ok":true,"exitCode":0,"stdout":"hello from cloud\n","stderr":""}`))
		case strings.Contains(command, "ls -la"):
			_, _ = w.Write([]byte(`{"ok":true,"exitCode":0,"stdout":"[DIR] src\n","stderr":""}`))
		case strings.Contains(command, "uname"):
			_, _ = w.Write([]byte(`{"ok":false,"exitCode":3,"stdout":"partial\n","stderr":"boom"}`))
		case strings.Contains(command, "YH_CWD"):
			_, _ = w.Write([]byte(`{"ok":true,"exitCode":0,"stdout":"YH_CWD=/srv/app\nYH_USER=ubuntu\nYH_WRITABLE=1\n","stderr":""}`))
		default:
			_, _ = w.Write([]byte(`{"ok":true,"exitCode":0,"stdout":"Wrote 11 chars\n","stderr":""}`))
		}
	}))
	t.Cleanup(server.Close)
	portString := server.URL[strings.LastIndex(server.URL, ":")+1:]
	port, _ := strconv.Atoi(portString)
	return port, recorded
}

func TestExecuteBotToolViaBotDaemonChannel(t *testing.T) {
	const secret = "0123456789abcdef0123"
	port, requests := startMockBotDaemon(t, secret)
	// Password-only host: unusable over plain SSH, served by the tunnel.
	env := botEnvironment{
		Mode:            "ssh",
		Workdir:         "/srv/app",
		AllowUnsafeExec: true,
		SSHHost: &botSSHHost{
			Host: "cloud.invalid", AuthType: "password", Password: "hunter2",
			BotSecret: secret, CloudBotPort: port,
		},
	}
	cases := []struct {
		name, args, want string
		ok               bool
	}{
		{"run_command", `{"command":"uname -a"}`, "partial\nSTDERR:\nboom", false},
		{"read_file", `{"path":"README.md"}`, "hello from cloud", true},
		{"write_file", `{"path":"notes.txt","content":"hi"}`, "Wrote 11 chars", true},
		{"list_directory", `{}`, "[DIR] src", true},
	}
	for _, tc := range cases {
		summary, output, ok := executeBotTool(context.Background(), tc.name, tc.args, env)
		if !strings.HasPrefix(summary, "[SSH") {
			t.Errorf("%s: summary=%q", tc.name, summary)
		}
		if !strings.Contains(output, tc.want) || ok != tc.ok {
			t.Errorf("%s: ok=%v output=%q", tc.name, ok, output)
		}
	}
	if len(*requests) != len(cases) {
		t.Fatalf("daemon requests=%d", len(*requests))
	}
	first := (*requests)[0]
	if first["cwd"] != "/srv/app" || !strings.Contains(first["command"].(string), "uname -a") {
		t.Fatalf("run_command request=%v", first)
	}
}

func TestExecuteBotToolDaemonRequiresAllowUnsafeExec(t *testing.T) {
	const secret = "0123456789abcdef0123"
	port, requests := startMockBotDaemon(t, secret)
	env := botEnvironment{
		Mode:    "ssh",
		Workdir: "/srv/app",
		SSHHost: &botSSHHost{Host: "cloud.invalid", AuthType: "key", BotSecret: secret, CloudBotPort: port},
	}
	_, output, ok := executeBotTool(context.Background(), "run_command", `{"command":"rm -rf /tmp/x"}`, env)
	if ok || !strings.Contains(output, "run_command is disabled") {
		t.Fatalf("ok=%v output=%q", ok, output)
	}
	if _, _, ok := executeBotTool(context.Background(), "read_file", `{"path":"a.txt"}`, env); !ok {
		t.Fatal("read-only tools should not need allowUnsafeExec")
	}
	if len(*requests) != 1 {
		t.Fatalf("denied run_command must never reach the daemon: requests=%v", *requests)
	}
}

func TestExecuteBotToolPasswordSSHWithoutDaemonGivesGuidance(t *testing.T) {
	env := botEnvironment{
		Mode:    "ssh",
		Workdir: "/srv/app",
		// No secret and no tunnel: nothing answers locally, so this falls
		// back to SSH, which cannot do password auth.
		SSHHost: &botSSHHost{Host: "cloud.invalid", AuthType: "password", Password: "hunter2", CloudBotPort: 1},
	}
	_, output, ok := executeBotTool(context.Background(), "list_directory", `{}`, env)
	if ok || !strings.Contains(output, "密码登录") || !strings.Contains(output, "开启隧道") {
		t.Fatalf("ok=%v output=%q", ok, output)
	}
}

func TestBotDaemonReachableChecksServiceIdentity(t *testing.T) {
	// A plain 200 on /healthz is not enough: the secret must only be sent
	// to something identifying as yanhuo-bot-daemon.
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			_, _ = w.Write([]byte(`{"ok":true,"service":"something-else"}`))
			return
		}
		w.WriteHeader(http.StatusTeapot)
	}))
	t.Cleanup(server.Close)
	portString := server.URL[strings.LastIndex(server.URL, ":")+1:]
	port, _ := strconv.Atoi(portString)
	stranger := botEnvironment{Mode: "ssh", SSHHost: &botSSHHost{BotSecret: "0123456789abcdef0123", CloudBotPort: port}}
	if botDaemonReachable(context.Background(), stranger) {
		t.Fatal("a different service must not be treated as the bot daemon")
	}
	if _, _, err := execViaBotDaemon(context.Background(), stranger, "echo hi"); err == nil {
		t.Fatal("non-200 daemon response must surface as an error")
	}

	noSecret := botEnvironment{Mode: "ssh", SSHHost: &botSSHHost{CloudBotPort: port}}
	if botDaemonReachable(context.Background(), noSecret) {
		t.Fatal("no secret means no daemon channel")
	}
}

func TestBuildRemoteToolCommandStrictlyContainsWorkspace(t *testing.T) {
	env := botEnvironment{Mode: "ssh", Workdir: "/srv/app", SSHHost: &botSSHHost{Host: "cloud.test"}}
	remote, _, err := buildRemoteToolCommand("read_file", map[string]any{"path": "../secret.txt"}, env)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"realpath -m -- '../secret.txt'", `yh_base=$(realpath -m -- "$yh_base")`, `case "$yh_target"`, `"$yh_base"/*`, "path escapes configured bot workdir"} {
		if !strings.Contains(remote, want) {
			t.Errorf("remote command missing %q:\n%s", want, remote)
		}
	}
	if strings.Contains(remote, "|| true") {
		t.Fatalf("remote command must not ignore cd failures:\n%s", remote)
	}

	run, _, err := buildRemoteToolCommand("run_command", map[string]any{"command": "pwd", "cwd": "sub/dir"}, env)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(run, "realpath -m -- 'sub/dir'") || !strings.Contains(run, `cd "$yh_cwd" && pwd`) {
		t.Fatalf("run_command guard incorrect:\n%s", run)
	}
}

func TestProbeBotExecutionLocalRejectsMissingWorkdir(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "missing")
	env := botEnvironment{Mode: "local", Workdir: missing, Target: botExecutionTarget{Kind: "local"}}
	if _, err := probeBotExecution(context.Background(), env); err == nil || !strings.Contains(err.Error(), "not accessible") {
		t.Fatalf("missing local workdir must fail validation: %v", err)
	}
}

func TestProbeBotExecutionLocalReportsActualDirectory(t *testing.T) {
	workdir := t.TempDir()
	env := botEnvironment{Mode: "local", Workdir: workdir, Target: botExecutionTarget{Kind: "local"}}
	probe, err := probeBotExecution(context.Background(), env)
	if err != nil {
		t.Fatal(err)
	}
	if probe.Channel != "local" || probe.ActualWorkdir == "" || probe.Target.Kind != "local" {
		t.Fatalf("probe=%+v", probe)
	}
}

func TestProbeBotExecutionRemoteUsesAuthenticatedDaemon(t *testing.T) {
	const secret = "0123456789abcdef0123"
	port, _ := startMockBotDaemon(t, secret)
	env := botEnvironment{
		Mode:    "ssh",
		Workdir: "/srv/app",
		Target:  botExecutionTarget{Kind: "remote", SSHHostID: "h1"},
		SSHHost: &botSSHHost{Host: "cloud.invalid", AuthType: "password", BotSecret: secret, CloudBotPort: 4980, CloudBotLocalPort: port},
	}
	probe, err := probeBotExecution(context.Background(), env)
	if err != nil {
		t.Fatal(err)
	}
	if probe.Channel != "bot-daemon" || probe.ActualWorkdir != "/srv/app" || probe.User != "ubuntu" || !probe.Writable {
		t.Fatalf("probe=%+v", probe)
	}
	if env.botDaemonURL() != "http://127.0.0.1:"+strconv.Itoa(port) {
		t.Fatalf("daemon url did not use per-host local port: %s", env.botDaemonURL())
	}
}

func TestRunRemoteBotCommandDoesNotFallBackWhenDaemonAuthFails(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/healthz":
			_, _ = w.Write([]byte(`{"ok":true,"service":"yanhuo-bot-daemon"}`))
		case "/v1/status":
			w.WriteHeader(http.StatusUnauthorized)
		default:
			t.Errorf("execution must not be attempted after auth failure: %s", r.URL.Path)
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))
	t.Cleanup(server.Close)
	portString := server.URL[strings.LastIndex(server.URL, ":")+1:]
	port, _ := strconv.Atoi(portString)
	env := botEnvironment{
		Mode:    "ssh",
		Workdir: "/srv/app",
		SSHHost: &botSSHHost{Host: "cloud.invalid", AuthType: "key", BotSecret: "wrong-secret", CloudBotPort: port},
	}
	_, ok, channel, err := runRemoteBotCommandDetailed(context.Background(), env, "echo must-not-run")
	if err == nil || ok || channel != "bot-daemon" || !strings.Contains(err.Error(), "rejected") {
		t.Fatalf("ok=%v channel=%q err=%v", ok, channel, err)
	}
}
