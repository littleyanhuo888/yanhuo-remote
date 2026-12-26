package control

import (
	"context"
	"net"
	"os"
	"strings"
	"testing"
)

// These tests use the real ~/.yanhuo/ssh-hosts.json entry and real network
// access. They are read-only on the remote host: no deployment, no remote
// file writes, and no SSH config edits. The positive daemon assertions need a
// manually established desktop tunnel for the host first, so its
// cloudBotLocalPort (or legacy cloudBotPort loopback) reaches
// yanhuo-bot-daemon with the configured botSecret. Without that tunnel they
// skip; the negative assertions still check the safe unavailable/auth states.
func requireRealSSHDaemonE2E(t *testing.T) {
	t.Helper()
	if os.Getenv("YANHUO_E2E_SSH") != "1" {
		t.Skip("set YANHUO_E2E_SSH=1 for real SSH/bot-daemon integration tests")
	}
}

func realSSHDaemonHostID() string {
	if value := strings.TrimSpace(os.Getenv("YANHUO_E2E_SSH_HOST_ID")); value != "" {
		return value
	}
	if value := strings.TrimSpace(os.Getenv("YANHUO_BOT_E2E_SSH_HOST_ID")); value != "" {
		return value
	}
	return "sshcfg-devuser-dev"
}

func loadRealSSHDaemonEnvironment(t *testing.T, workdir string) (botRuntimeConfig, botEnvironment) {
	t.Helper()
	requireRealSSHDaemonE2E(t)
	hostID := realSSHDaemonHostID()
	host := loadBotSSHHost(hostID)
	if host == nil {
		t.Skipf("SSH host %q is not configured in ~/.yanhuo/ssh-hosts.json", hostID)
	}
	if strings.TrimSpace(workdir) == "" {
		workdir = strings.TrimSpace(os.Getenv("YANHUO_E2E_WORKDIR"))
	}
	if strings.TrimSpace(workdir) == "" {
		workdir = strings.TrimSpace(os.Getenv("YANHUO_BOT_E2E_WORKDIR"))
	}
	if strings.TrimSpace(workdir) == "" {
		workdir = strings.TrimSpace(host.RemoteWorkdir)
	}
	if strings.TrimSpace(workdir) == "" {
		workdir = "/home/devuser"
	}
	cfg := botRuntimeConfig{
		RuntimeMode: "ssh",
		SSHHostID:   hostID,
		Workdir:     workdir,
		EnableTools: true,
		Target:      &botExecutionTarget{Kind: "remote", SSHHostID: hostID},
	}
	env, err := resolveBotEnvironment(cfg)
	if err != nil {
		t.Fatalf("resolve real SSH target %q: %v", hostID, err)
	}
	return cfg, env
}

func cloneRealSSHDaemonEnvironment(env botEnvironment, mutate func(*botSSHHost)) botEnvironment {
	out := env
	host := *env.SSHHost
	mutate(&host)
	out.SSHHost = &host
	return out
}

func closedLoopbackPortForRealSSHDaemonTest(t *testing.T) int {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Skipf("cannot allocate a loopback port: %v", err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	if err := listener.Close(); err != nil {
		t.Fatalf("close temporary loopback listener: %v", err)
	}
	return port
}

func realSSHDaemonTargetInput(cfg botRuntimeConfig) map[string]any {
	return map[string]any{
		"runtimeMode": cfg.RuntimeMode,
		"sshHostId":   cfg.SSHHostID,
		"workdir":     cfg.Workdir,
		"target": map[string]any{
			"kind":      "remote",
			"sshHostId": cfg.SSHHostID,
		},
	}
}

func realSSHDaemonNestedMap(t *testing.T, parent map[string]any, key string) map[string]any {
	t.Helper()
	value, ok := parent[key].(map[string]any)
	if !ok {
		t.Fatalf("response field %q is missing or not an object: %v", key, parent)
	}
	return value
}

func TestRealSSHDaemonExecutionChannel(t *testing.T) {
	cfg, env := loadRealSSHDaemonEnvironment(t, "")
	ctx := context.Background()
	endpoint := env.botDaemonURL()
	if endpoint == "" {
		t.Skipf("host %q has no cloud bot endpoint/secret; configure the desktop cloud Bot tunnel first", env.Target.SSHHostID)
	}
	daemon := probeBotDaemon(ctx, env)
	if !daemon.Authenticated {
		t.Skipf("no authenticated yanhuo-bot-daemon at %s (state=%s); start the desktop per-host tunnel before running the positive daemon assertion", endpoint, daemon.State)
	}

	probe, err := probeBotExecution(ctx, env)
	if err != nil {
		t.Fatalf("authenticated daemon must validate the execution target: %v", err)
	}
	if probe.Channel != "bot-daemon" || probe.ActualWorkdir == "" || probe.User == "" {
		t.Fatalf("probe must use the authenticated bot daemon and report its remote context: %+v", probe)
	}

	server, token := newTestControlServer(t)
	result := postTRPCTest(t, server.URL, token, "agent.testExecutionTarget", realSSHDaemonTargetInput(cfg))
	if result["ok"] != true || result["stage"] != "validated" {
		t.Fatalf("agent.testExecutionTarget did not validate: %v", result)
	}
	execution := realSSHDaemonNestedMap(t, result, "execution")
	if execution["channel"] != "bot-daemon" {
		t.Fatalf("agent.testExecutionTarget execution channel=%v, want bot-daemon: %v", execution["channel"], result)
	}
	daemonResult := realSSHDaemonNestedMap(t, result, "botDaemon")
	if daemonResult["state"] != "authenticated" || daemonResult["authenticated"] != true {
		t.Fatalf("agent.testExecutionTarget daemon state is not authenticated: %v", daemonResult)
	}
	connection := realSSHDaemonNestedMap(t, result, "connection")
	if connection["daemonEndpoint"] != endpoint {
		t.Fatalf("agent.testExecutionTarget endpoint=%v, want %s", connection["daemonEndpoint"], endpoint)
	}

	// Make direct SSH unusable in memory only. A successful command then cannot
	// have fallen back to the SSH channel; it must have used the tunnelled daemon.
	brokenSSH := cloneRealSSHDaemonEnvironment(env, func(host *botSSHHost) {
		host.Host = "127.0.0.1"
		host.Port = closedLoopbackPortForRealSSHDaemonTest(t)
		host.AuthType = "key"
		host.PrivateKeyPath = ""
		host.ProxyJump = ""
	})
	output, ok, channel, err := runRemoteBotCommandDetailed(ctx, brokenSSH, `printf 'YH_REAL_SSH_DAEMON_OK=1\n'`)
	if err != nil || !ok || channel != "bot-daemon" || !strings.Contains(output, "YH_REAL_SSH_DAEMON_OK=1") {
		t.Fatalf("daemon execution with SSH disabled must succeed without fallback: output=%q ok=%v channel=%q err=%v", output, ok, channel, err)
	}
}

func TestRealSSHDaemonNegativeAuthAndPort(t *testing.T) {
	_, env := loadRealSSHDaemonEnvironment(t, "")
	ctx := context.Background()

	t.Run("wrong secret is an auth failure and never falls back", func(t *testing.T) {
		endpoint := env.botDaemonURL()
		baseProbe := probeBotDaemon(ctx, env)
		if endpoint == "" || !baseProbe.ServiceSeen {
			t.Skipf("no yanhuo-bot-daemon service is visible at %s (state=%s); start the desktop tunnel to validate wrong-secret auth", endpoint, baseProbe.State)
		}
		wrongSecret := cloneRealSSHDaemonEnvironment(env, func(host *botSSHHost) {
			host.BotSecret = "definitely-wrong-yanhuo-bot-secret"
		})
		wrongProbe := probeBotDaemon(ctx, wrongSecret)
		if wrongProbe.Authenticated || wrongProbe.State != "auth_failed" {
			t.Fatalf("wrong secret probe=%+v, want unauthenticated auth_failed", wrongProbe)
		}
		output, ok, channel, err := runRemoteBotCommandDetailed(ctx, wrongSecret, `printf 'YH_WRONG_SECRET_MUST_NOT_RUN=1\n'`)
		if err == nil || ok || channel != "bot-daemon" || !strings.Contains(err.Error(), "rejected") {
			t.Fatalf("wrong secret must stop on bot-daemon auth without SSH fallback: output=%q ok=%v channel=%q err=%v", output, ok, channel, err)
		}
	})

	t.Run("wrong port is explicit unavailable or labelled ssh fallback", func(t *testing.T) {
		wrongPort := closedLoopbackPortForRealSSHDaemonTest(t)
		wrongPortEnv := cloneRealSSHDaemonEnvironment(env, func(host *botSSHHost) {
			host.CloudBotLocalPort = wrongPort
			host.CloudBotPort = wrongPort
			if host.BotSecret == "" {
				host.BotSecret = "wrong-port-probe-secret"
			}
			// Keep the negative case local and fast: if execution falls back,
			// direct SSH must fail immediately instead of touching the real host.
			host.Host = "127.0.0.1"
			host.Port = closedLoopbackPortForRealSSHDaemonTest(t)
			host.AuthType = "key"
			host.PrivateKeyPath = ""
			host.ProxyJump = ""
		})
		daemon := probeBotDaemon(ctx, wrongPortEnv)
		if daemon.Authenticated {
			t.Fatalf("closed loopback port %d unexpectedly authenticated as a bot daemon", wrongPort)
		}
		switch daemon.State {
		case "unreachable", "wrong_service", "status_unreachable", "status_error":
		default:
			t.Fatalf("wrong port must be reported as unavailable, not as auth success/failure: probe=%+v", daemon)
		}

		output, ok, channel, err := runRemoteBotCommandDetailed(ctx, wrongPortEnv, `printf 'YH_WRONG_PORT_CHANNEL=1\n'`)
		switch channel {
		case "ssh":
			// SSH fallback is permitted for an unavailable daemon only because the
			// caller explicitly sees channel="ssh" alongside the unavailable probe.
			// The in-memory SSH endpoint is deliberately closed, so that fallback
			// must fail rather than silently executing elsewhere.
			if err == nil || ok {
				t.Fatalf("closed in-memory SSH endpoint cannot succeed after fallback: output=%q ok=%v err=%v", output, ok, err)
			}
			t.Logf("daemon unavailable at wrong port (state=%s); fallback was explicitly labelled channel=ssh", daemon.State)
		case "bot-daemon":
			if err == nil || ok {
				t.Fatalf("wrong port cannot succeed through the daemon channel: output=%q ok=%v err=%v", output, ok, err)
			}
			lower := strings.ToLower(err.Error())
			if !strings.Contains(lower, "daemon") && !strings.Contains(lower, "unavailable") && !strings.Contains(lower, "unreachable") {
				t.Fatalf("wrong-port daemon error is not explicit: %v", err)
			}
		default:
			t.Fatalf("wrong-port execution returned unknown channel %q (output=%q ok=%v err=%v)", channel, output, ok, err)
		}
	})
}

func TestRealSSHDaemonRejectsMissingWorkdir(t *testing.T) {
	missingWorkdir := "/definitely-missing-yanhuo-bot-workdir/bot-daemon-integration"
	cfg, env := loadRealSSHDaemonEnvironment(t, missingWorkdir)
	ctx := context.Background()

	_, reachableEnv := loadRealSSHDaemonEnvironment(t, "")
	reachableProbe, reachableErr := probeBotExecution(ctx, reachableEnv)
	if reachableErr != nil {
		t.Skipf("real SSH/daemon target is not currently reachable, so a missing-workdir rejection cannot be distinguished from a connection failure: probe=%+v err=%v", reachableProbe, reachableErr)
	}

	probe, err := probeBotExecution(ctx, env)
	if err == nil {
		t.Fatalf("missing remote workdir %q must fail validation: probe=%+v", missingWorkdir, probe)
	}
	if probe == nil || (probe.Channel != "ssh" && probe.Channel != "bot-daemon") {
		t.Fatalf("missing-workdir failure must identify its execution channel: probe=%+v err=%v", probe, err)
	}
	if !strings.Contains(err.Error(), "workdir") || (!strings.Contains(err.Error(), "not usable") && !strings.Contains(err.Error(), "not accessible")) {
		t.Fatalf("missing-workdir error is not explicit via %s: %v", probe.Channel, err)
	}

	server, token := newTestControlServer(t)
	result := postTRPCTest(t, server.URL, token, "agent.testExecutionTarget", realSSHDaemonTargetInput(cfg))
	if result["ok"] != false || result["stage"] != "execution_validation" {
		t.Fatalf("agent.testExecutionTarget must reject the missing workdir at execution_validation: %v", result)
	}
	errorText, _ := result["error"].(string)
	if !strings.Contains(errorText, "workdir") || (!strings.Contains(errorText, "not usable") && !strings.Contains(errorText, "not accessible")) {
		t.Fatalf("agent.testExecutionTarget missing-workdir error is not explicit: %v", result)
	}
	execution := realSSHDaemonNestedMap(t, result, "execution")
	if execution["channel"] != "ssh" && execution["channel"] != "bot-daemon" {
		t.Fatalf("agent.testExecutionTarget failure must identify the execution channel: %v", result)
	}
}
