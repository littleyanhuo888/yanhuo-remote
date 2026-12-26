package control

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func realBotSSHConfigFromEnv(t *testing.T, workdir string) (botRuntimeConfig, bool) {
	t.Helper()
	if os.Getenv("YANHUO_BOT_SSH_E2E") != "1" {
		return botRuntimeConfig{}, false
	}
	hostID := strings.TrimSpace(os.Getenv("YANHUO_BOT_E2E_SSH_HOST_ID"))
	if hostID == "" {
		hostID = "sshcfg-devuser-dev"
	}
	if workdir == "" {
		workdir = strings.TrimSpace(os.Getenv("YANHUO_BOT_E2E_WORKDIR"))
	}
	if workdir == "" {
		workdir = "/home/devuser"
	}
	return botRuntimeConfig{
		RuntimeMode: "ssh",
		SSHHostID:   hostID,
		Workdir:     workdir,
		EnableTools: true,
	}, true
}

func TestRealSSHBotExecutionProbe(t *testing.T) {
	cfg, enabled := realBotSSHConfigFromEnv(t, "")
	if !enabled {
		t.Skip("set YANHUO_BOT_SSH_E2E=1 for real SSH acceptance")
	}
	env, err := resolveBotEnvironment(cfg)
	if err != nil {
		t.Fatal(err)
	}
	probe, err := probeBotExecution(context.Background(), env)
	if err != nil {
		t.Fatal(err)
	}
	if probe.Channel != "ssh" && probe.Channel != "bot-daemon" {
		t.Fatalf("unexpected channel: %+v", probe)
	}
	if probe.ActualWorkdir == "" || probe.User == "" {
		t.Fatalf("incomplete probe: %+v", probe)
	}
	t.Logf("target=%s user=%s channel=%s cwd=%s writable=%v", env.Target.SSHHostID, probe.User, probe.Channel, probe.ActualWorkdir, probe.Writable)
}

func TestRealSSHBotRejectsMissingWorkdir(t *testing.T) {
	cfg, enabled := realBotSSHConfigFromEnv(t, "/definitely-missing-yanhuo-bot-workdir")
	if !enabled {
		t.Skip("set YANHUO_BOT_SSH_E2E=1 for real SSH acceptance")
	}
	env, err := resolveBotEnvironment(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := probeBotExecution(context.Background(), env); err == nil || !strings.Contains(err.Error(), "not usable") {
		t.Fatalf("missing remote workdir must fail validation: %v", err)
	}
}

func TestRealSSHBotListDirectoryStaysInWorkspace(t *testing.T) {
	cfg, enabled := realBotSSHConfigFromEnv(t, "")
	if !enabled {
		t.Skip("set YANHUO_BOT_SSH_E2E=1 for real SSH acceptance")
	}
	env, err := resolveBotEnvironment(cfg)
	if err != nil {
		t.Fatal(err)
	}
	args, _ := json.Marshal(map[string]any{"path": "."})
	summary, output, ok := executeBotTool(context.Background(), "list_directory", string(args), env)
	if !ok {
		t.Fatalf("list_directory failed: summary=%q output=%q", summary, output)
	}
	args, _ = json.Marshal(map[string]any{"path": "../../.."})
	summary, output, ok = executeBotTool(context.Background(), "list_directory", string(args), env)
	if ok || !strings.Contains(output, "escapes configured bot workdir") {
		t.Fatalf("workspace escape was not rejected: summary=%q output=%q", summary, output)
	}
}
