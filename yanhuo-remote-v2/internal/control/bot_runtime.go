package control

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"yanhuo-remote-v2/internal/supervisor"
)

type botExecutionTarget struct {
	Kind          string `json:"kind"`
	MachineID     string `json:"machineId,omitempty"`
	SSHHostID     string `json:"sshHostId,omitempty"`
	ProjectID     string `json:"projectId,omitempty"`
	WorkspaceID   string `json:"workspaceId,omitempty"`
	Harness       string `json:"harness,omitempty"`
	AgentConfigID string `json:"agentConfigId,omitempty"`
	ModeID        string `json:"modeId,omitempty"`
	ModelID       string `json:"modelId,omitempty"`
	EffortID      string `json:"effortId,omitempty"`
}

const (
	botExecutionTargetHostWorkspace = "host-workspace"
	botExecutionModeHost            = "host-workspace"
	botExecutionModeFollowWorkspace = "follow-workspace"
	defaultHostWorkspaceHarness     = "yanhuo-coder-acp"
)

type botRuntimeConfig struct {
	ProviderID      string              `json:"providerId"`
	Model           string              `json:"model"`
	ReasoningEffort string              `json:"reasoningEffort"`
	RuntimeMode     string              `json:"runtimeMode"`
	SSHHostID       string              `json:"sshHostId"`
	Workdir         string              `json:"workdir"`
	EnableTools     bool                `json:"enableTools"`
	AllowUnsafeExec bool                `json:"allowUnsafeExec"`
	Target          *botExecutionTarget `json:"target,omitempty"`
	// ApprovalTimeoutPolicy selects what happens when a DM/channel approval
	// times out: "reject_and_continue" (RFC default) or "cancel_turn".
	ApprovalTimeoutPolicy string `json:"approvalTimeoutPolicy,omitempty"`
}

type botSSHHost struct {
	ID                    string `json:"id"`
	Label                 string `json:"label"`
	Host                  string `json:"host"`
	Port                  int    `json:"port"`
	Username              string `json:"username"`
	AuthType              string `json:"authType"`
	PrivateKeyPath        string `json:"privateKeyPath"`
	Password              string `json:"password"`
	RemoteWorkdir         string `json:"remoteWorkdir"`
	ProxyJump             string `json:"proxyJump"`
	ConnectTimeoutSeconds int    `json:"connectTimeoutSeconds"`
	// Nil means unset: new host keys are trusted on first contact, matching
	// the desktop's StrictHostKeyChecking=accept-new default.
	AllowInsecureHostKey *bool  `json:"allowInsecureHostKey"`
	BotSecret            string `json:"botSecret"`
	CloudBotPort         int    `json:"cloudBotPort"`
	CloudBotLocalPort    int    `json:"cloudBotLocalPort"`
}

// acceptsNewHostKeys reports whether first contact with an unknown host key is
// trusted (accept-new). A changed key for a known host is still rejected.
func (h *botSSHHost) acceptsNewHostKeys() bool {
	return h == nil || h.AllowInsecureHostKey == nil || *h.AllowInsecureHostKey
}

type botEnvironment struct {
	Mode            string
	Workdir         string
	SSHHost         *botSSHHost
	AllowUnsafeExec bool
	Target          botExecutionTarget
}

// botDaemonURL is the loopback address of a yanhuo-bot-daemon reached through
// an SSH tunnel. Empty when the host has no secret or port to reach it with.
func (e botEnvironment) botDaemonURL() string {
	if e.SSHHost == nil || e.SSHHost.BotSecret == "" {
		return ""
	}
	port := e.SSHHost.CloudBotLocalPort
	if port <= 0 {
		port = e.SSHHost.CloudBotPort
	}
	if port <= 0 {
		return ""
	}
	return fmt.Sprintf("http://127.0.0.1:%d", port)
}

func loadBotRuntimeConfig(agentID string) botRuntimeConfig {
	cfg := botRuntimeConfig{RuntimeMode: "local", EnableTools: true}
	home, err := os.UserHomeDir()
	if err != nil {
		return cfg
	}
	if data, readErr := os.ReadFile(filepath.Join(home, ".yanhuo", "providers.json")); readErr == nil {
		var providersDisk struct {
			DefaultRuntime *struct {
				RuntimeMode           string              `json:"runtimeMode"`
				SSHHostID             *string             `json:"sshHostId"`
				Workdir               *string             `json:"workdir"`
				EnableTools           *bool               `json:"enableTools"`
				AllowUnsafeExec       *bool               `json:"allowUnsafeExec"`
				Target                *botExecutionTarget `json:"target"`
				ApprovalTimeoutPolicy *string             `json:"approvalTimeoutPolicy"`
			} `json:"defaultRuntime"`
		}
		if json.Unmarshal(data, &providersDisk) == nil && providersDisk.DefaultRuntime != nil {
			if providersDisk.DefaultRuntime.RuntimeMode != "" {
				cfg.RuntimeMode = providersDisk.DefaultRuntime.RuntimeMode
			}
			if providersDisk.DefaultRuntime.SSHHostID != nil {
				cfg.SSHHostID = *providersDisk.DefaultRuntime.SSHHostID
			}
			if providersDisk.DefaultRuntime.Workdir != nil {
				cfg.Workdir = *providersDisk.DefaultRuntime.Workdir
			}
			if providersDisk.DefaultRuntime.EnableTools != nil {
				cfg.EnableTools = *providersDisk.DefaultRuntime.EnableTools
			}
			if providersDisk.DefaultRuntime.AllowUnsafeExec != nil {
				cfg.AllowUnsafeExec = *providersDisk.DefaultRuntime.AllowUnsafeExec
			}
			if providersDisk.DefaultRuntime.Target != nil {
				target := *providersDisk.DefaultRuntime.Target
				cfg.Target = &target
			}
			if providersDisk.DefaultRuntime.ApprovalTimeoutPolicy != nil {
				cfg.ApprovalTimeoutPolicy = *providersDisk.DefaultRuntime.ApprovalTimeoutPolicy
			}
		}
	}
	data, err := os.ReadFile(filepath.Join(home, ".yanhuo", "bot-configs.json"))
	if err != nil {
		return cfg
	}
	var disk struct {
		Bots map[string]struct {
			ProviderID            *string             `json:"providerId"`
			Model                 *string             `json:"model"`
			ReasoningEffort       *string             `json:"reasoningEffort"`
			RuntimeMode           string              `json:"runtimeMode"`
			SSHHostID             *string             `json:"sshHostId"`
			Workdir               *string             `json:"workdir"`
			EnableTools           *bool               `json:"enableTools"`
			AllowUnsafeExec       *bool               `json:"allowUnsafeExec"`
			Target                *botExecutionTarget `json:"target"`
			ApprovalTimeoutPolicy *string             `json:"approvalTimeoutPolicy"`
		} `json:"bots"`
	}
	if json.Unmarshal(data, &disk) != nil {
		return cfg
	}
	item, ok := disk.Bots[agentID]
	if !ok {
		return cfg
	}
	if item.ProviderID != nil {
		cfg.ProviderID = *item.ProviderID
	}
	if item.Model != nil {
		cfg.Model = *item.Model
	}
	if item.ReasoningEffort != nil {
		cfg.ReasoningEffort = *item.ReasoningEffort
	}
	if item.RuntimeMode != "" {
		cfg.RuntimeMode = item.RuntimeMode
	}
	if item.SSHHostID != nil {
		cfg.SSHHostID = *item.SSHHostID
	}
	if item.Workdir != nil {
		cfg.Workdir = *item.Workdir
	}
	if item.EnableTools != nil {
		cfg.EnableTools = *item.EnableTools
	}
	if item.AllowUnsafeExec != nil {
		cfg.AllowUnsafeExec = *item.AllowUnsafeExec
	}
	if item.Target != nil {
		target := *item.Target
		cfg.Target = &target
	}
	if item.ApprovalTimeoutPolicy != nil {
		cfg.ApprovalTimeoutPolicy = *item.ApprovalTimeoutPolicy
	}
	return cfg
}

func loadBotSSHHost(id string) *botSSHHost {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	data, err := os.ReadFile(filepath.Join(home, ".yanhuo", "ssh-hosts.json"))
	if err != nil {
		return nil
	}
	var disk struct {
		ActiveID string       `json:"activeSshHostId"`
		Hosts    []botSSHHost `json:"hosts"`
	}
	if json.Unmarshal(data, &disk) != nil {
		return nil
	}
	if id == "" {
		id = disk.ActiveID
	}
	for i := range disk.Hosts {
		if disk.Hosts[i].ID == id {
			return &disk.Hosts[i]
		}
	}
	return nil
}

func applyBotRuntimeSelection(base *botModelSelection, cfg botRuntimeConfig) (*botModelSelection, error) {
	selected := *base
	if cfg.ProviderID == "" && cfg.Model == "" && cfg.ReasoningEffort == "" {
		return &selected, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	data, _ := os.ReadFile(filepath.Join(home, ".yanhuo", "providers.json"))
	var disk struct {
		Providers []botProvider `json:"providers"`
	}
	if len(data) > 0 {
		_ = json.Unmarshal(data, &disk)
	}
	if len(disk.Providers) == 0 {
		disk.Providers, _ = loadZcodeBotProviders(home)
	}
	if cfg.ProviderID != "" {
		for _, provider := range disk.Providers {
			if provider.ID == cfg.ProviderID {
				selected.Provider = provider
				break
			}
		}
	}
	if cfg.Model != "" {
		selected.Model = cfg.Model
	} else if cfg.ProviderID != "" && cfg.ProviderID != base.Provider.ID {
		if selected.Provider.DefaultModel != "" {
			selected.Model = selected.Provider.DefaultModel
		} else if len(selected.Provider.Models) > 0 {
			selected.Model = selected.Provider.Models[0].ID
		} else {
			selected.Model = ""
		}
	}
	if cfg.ReasoningEffort != "" {
		selected.Effort = cfg.ReasoningEffort
	}
	if selected.Provider.BaseURL == "" || selected.Model == "" {
		return nil, errors.New("configured bot provider is incomplete")
	}
	return &selected, nil
}

func normalizedBotExecutionTarget(cfg botRuntimeConfig) botExecutionTarget {
	target := botExecutionTarget{Kind: "local"}
	if cfg.Target != nil {
		target = *cfg.Target
	}
	target.Kind = strings.TrimSpace(target.Kind)
	target.MachineID = strings.TrimSpace(target.MachineID)
	target.SSHHostID = strings.TrimSpace(target.SSHHostID)
	target.ProjectID = strings.TrimSpace(target.ProjectID)
	target.WorkspaceID = strings.TrimSpace(target.WorkspaceID)
	target.Harness = strings.TrimSpace(target.Harness)
	target.AgentConfigID = strings.TrimSpace(target.AgentConfigID)
	target.ModeID = strings.TrimSpace(target.ModeID)
	target.ModelID = strings.TrimSpace(target.ModelID)
	target.EffortID = strings.TrimSpace(target.EffortID)
	if target.SSHHostID == "" {
		target.SSHHostID = strings.TrimSpace(cfg.SSHHostID)
	}
	if target.Kind == botExecutionTargetHostWorkspace && target.Harness == "" {
		target.Harness = defaultHostWorkspaceHarness
	}
	if target.Kind == botExecutionTargetHostWorkspace {
		_ = applyCustomAcpHarnessTarget(&target)
	}
	return target
}

func validateHostWorkspaceTarget(target botExecutionTarget) error {
	if target.MachineID == "" {
		return errors.New("host-workspace bot target requires an explicit machineId")
	}
	if strings.ContainsAny(target.MachineID, "/\\:") {
		return fmt.Errorf("host-workspace bot target machineId %q is not a plain machine id", target.MachineID)
	}
	if target.WorkspaceID == "" {
		return errors.New("host-workspace bot target requires an explicit workspaceId")
	}
	if target.Harness == "" {
		return errors.New("host-workspace bot target requires a harness")
	}
	if err := validateHostWorkspaceHarness(target.Harness); err != nil {
		return err
	}
	if err := applyCustomAcpHarnessTarget(&target); err != nil {
		return err
	}
	return nil
}

func resolveBotEnvironment(cfg botRuntimeConfig) (botEnvironment, error) {
	workdir := strings.TrimSpace(cfg.Workdir)
	target := normalizedBotExecutionTarget(cfg)

	mode := strings.TrimSpace(cfg.RuntimeMode)
	hostWorkspaceMode := mode == botExecutionModeHost
	if mode == botExecutionModeFollowWorkspace && target.Kind != botExecutionTargetHostWorkspace {
		return botEnvironment{}, errors.New("follow-workspace bot execution requires the current workspace execution context; use a fixed target for channel or scheduled messages")
	}
	if target.Kind != "" {
		switch target.Kind {
		case "local":
			if mode == "" {
				mode = "local"
			}
		case "remote":
			mode = "ssh"
		case botExecutionTargetHostWorkspace:
			mode = botExecutionModeHost
		default:
			return botEnvironment{}, fmt.Errorf("unsupported bot execution target kind %q", target.Kind)
		}
	}
	if hostWorkspaceMode && target.Kind != botExecutionTargetHostWorkspace {
		return botEnvironment{}, errors.New("host-workspace runtime mode requires an explicit host-workspace target")
	}
	if mode == "" {
		mode = "local"
	}

	if target.Kind == botExecutionTargetHostWorkspace {
		if err := validateHostWorkspaceTarget(target); err != nil {
			return botEnvironment{}, err
		}
		return botEnvironment{Mode: botExecutionModeHost, Workdir: workdir, AllowUnsafeExec: cfg.AllowUnsafeExec, Target: target}, nil
	}

	switch mode {
	case "ssh":
		if target.SSHHostID == "" {
			return botEnvironment{}, errors.New("SSH Bot 没有绑定明确的 sshHostId；请在运行环境中重新选择固定主机，禁止沿用活动主机猜测目标")
		}
		host := loadBotSSHHost(target.SSHHostID)
		if host == nil {
			return botEnvironment{}, fmt.Errorf("SSH host %q does not exist or is no longer configured", target.SSHHostID)
		}
		if workdir == "" {
			workdir = strings.TrimSpace(host.RemoteWorkdir)
		}
		if workdir == "" {
			return botEnvironment{}, fmt.Errorf("SSH host %q has no remote workdir configured", target.SSHHostID)
		}
		target.Kind = "remote"
		return botEnvironment{Mode: "ssh", Workdir: workdir, SSHHost: host, AllowUnsafeExec: cfg.AllowUnsafeExec, Target: target}, nil
	case "local":
		if target.Kind == "remote" {
			return botEnvironment{}, errors.New("remote bot execution target cannot be resolved as local")
		}
		if workdir == "" {
			if home, err := os.UserHomeDir(); err == nil {
				workdir = home
			} else if cwd, err := os.Getwd(); err == nil {
				workdir = cwd
			}
		}
		if workdir == "" {
			return botEnvironment{}, errors.New("local bot workdir could not be determined")
		}
		target.Kind = "local"
		return botEnvironment{Mode: "local", Workdir: workdir, AllowUnsafeExec: cfg.AllowUnsafeExec, Target: target}, nil
	default:
		return botEnvironment{}, fmt.Errorf("unsupported bot runtime mode %q", mode)
	}
}

func shellQuotePOSIX(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}

// passwordSSHError names the two working routes for a password-only host:
// the tunnelled bot daemon (which serves password auth) or key auth.
var passwordSSHError = errors.New("该云端机器使用密码登录，Bot 无法直接通过 SSH 执行。请任选其一：① 在「SSH & 云端机器」中一键部署云端服务并开启隧道（支持密码登录）；② 或把该机器改为 SSH 密钥登录后再试")

func buildBotSSHArgs(host *botSSHHost, command string) []string {
	hostKeyChecking := "yes"
	if host.acceptsNewHostKeys() {
		hostKeyChecking = "accept-new"
	}
	args := []string{"-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=" + hostKeyChecking}
	if host.ConnectTimeoutSeconds > 0 {
		args = append(args, "-o", fmt.Sprintf("ConnectTimeout=%d", host.ConnectTimeoutSeconds))
	}
	if host.Port > 0 {
		args = append(args, "-p", fmt.Sprint(host.Port))
	}
	if host.PrivateKeyPath != "" {
		args = append(args, "-i", host.PrivateKeyPath)
	}
	if host.ProxyJump != "" {
		args = append(args, "-J", host.ProxyJump)
	}
	username := host.Username
	if username == "" {
		username = "root"
	}
	return append(args, username+"@"+host.Host, command)
}

func runSSHCommand(ctx context.Context, host *botSSHHost, command string, timeout time.Duration) (string, bool, error) {
	if host.AuthType == "password" {
		return "", false, passwordSSHError
	}
	args := buildBotSSHArgs(host, command)
	var stdout, stderr bytes.Buffer
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	result, err := supervisor.Launch(runCtx, supervisor.LaunchSpec{Path: "ssh", Args: args, Stdout: &stdout, Stderr: &stderr, Env: []string{"SSH_ASKPASS_REQUIRE=force"}})
	if err != nil {
		return "", false, err
	}
	waitErr := result.Wait()
	output := strings.TrimSpace(stdout.String())
	if stderr.Len() > 0 {
		output = strings.TrimSpace(output + "\nSTDERR:\n" + stderr.String())
	}
	return output, waitErr == nil, waitErr
}

var botProbeHTTPClient = &http.Client{Timeout: 3 * time.Second}
var botExecHTTPClient = &http.Client{Timeout: 50 * time.Second}

type botDaemonExecResult struct {
	OK       bool   `json:"ok"`
	ExitCode int    `json:"exitCode"`
	Stdout   string `json:"stdout"`
	Stderr   string `json:"stderr"`
}

type botDaemonStatus struct {
	OK            bool   `json:"ok"`
	Service       string `json:"service"`
	Hostname      string `json:"hostname"`
	Platform      string `json:"platform"`
	UptimeSeconds int    `json:"uptimeSeconds"`
}

type botDaemonProbe struct {
	State         string
	ServiceSeen   bool
	Authenticated bool
	Status        *botDaemonStatus
	Err           error
}

// probeBotDaemon separates "a daemon is listening" from "this host's credential
// is accepted". Health alone is never enough to execute through the tunnel.
func probeBotDaemon(ctx context.Context, env botEnvironment) botDaemonProbe {
	probe := botDaemonProbe{State: "unavailable"}
	base := env.botDaemonURL()
	if base == "" {
		return probe
	}
	probeCtx, cancel := context.WithTimeout(ctx, botProbeHTTPClient.Timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, base+"/healthz", nil)
	if err != nil {
		probe.Err = err
		probe.State = "error"
		return probe
	}
	resp, err := botProbeHTTPClient.Do(req)
	if err != nil {
		probe.State = "unreachable"
		return probe
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		probe.State = "unreachable"
		return probe
	}
	var health struct {
		Service string `json:"service"`
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&health) != nil || health.Service != "yanhuo-bot-daemon" {
		probe.State = "wrong_service"
		return probe
	}
	probe.ServiceSeen = true

	statusReq, err := http.NewRequestWithContext(probeCtx, http.MethodGet, base+"/v1/status", nil)
	if err != nil {
		probe.Err = err
		probe.State = "error"
		return probe
	}
	statusReq.Header.Set("Authorization", "Bearer "+env.SSHHost.BotSecret)
	statusResp, err := botProbeHTTPClient.Do(statusReq)
	if err != nil {
		probe.State = "status_unreachable"
		return probe
	}
	defer statusResp.Body.Close()
	if statusResp.StatusCode == http.StatusUnauthorized || statusResp.StatusCode == http.StatusForbidden {
		probe.State = "auth_failed"
		return probe
	}
	if statusResp.StatusCode != http.StatusOK {
		probe.State = "status_error"
		probe.Err = fmt.Errorf("yanhuo-bot-daemon status returned HTTP %d", statusResp.StatusCode)
		return probe
	}
	var status botDaemonStatus
	if json.NewDecoder(io.LimitReader(statusResp.Body, 8192)).Decode(&status) != nil || status.Service != "yanhuo-bot-daemon" {
		probe.State = "wrong_service"
		return probe
	}
	probe.State = "authenticated"
	probe.Authenticated = true
	probe.Status = &status
	return probe
}

func botDaemonReachable(ctx context.Context, env botEnvironment) bool {
	return probeBotDaemon(ctx, env).Authenticated
}

func execViaBotDaemon(ctx context.Context, env botEnvironment, command string) (string, bool, error) {
	payload, err := json.Marshal(map[string]string{"command": command, "cwd": env.Workdir})
	if err != nil {
		return "", false, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, env.botDaemonURL()+"/v1/exec", bytes.NewReader(payload))
	if err != nil {
		return "", false, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+env.SSHHost.BotSecret)
	resp, err := botExecHTTPClient.Do(req)
	if err != nil {
		return "", false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", false, fmt.Errorf("yanhuo-bot-daemon returned HTTP %d", resp.StatusCode)
	}
	var result botDaemonExecResult
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&result); err != nil {
		return "", false, err
	}
	output := strings.TrimSpace(result.Stdout)
	if stderr := strings.TrimSpace(result.Stderr); stderr != "" {
		output = strings.TrimSpace(output + "\nSTDERR:\n" + stderr)
	}
	return output, result.OK && result.ExitCode == 0, nil
}

// runRemoteBotCommand executes on the cloud host. A tunnelled
// yanhuo-bot-daemon is preferred only after this host's credential has been
// accepted; an authenticated failure never falls through to another channel.
func runRemoteBotCommandDetailed(ctx context.Context, env botEnvironment, command string) (string, bool, string, error) {
	probe := probeBotDaemon(ctx, env)
	if probe.Authenticated {
		output, ok, err := execViaBotDaemon(ctx, env, command)
		return output, ok, "bot-daemon", err
	}
	if probe.State == "auth_failed" {
		return "", false, "bot-daemon", fmt.Errorf("yanhuo-bot-daemon rejected this host's credential on %s; check the host tunnel and botSecret binding", env.botDaemonURL())
	}
	output, ok, err := runSSHCommand(ctx, env.SSHHost, command, 45*time.Second)
	return output, ok, "ssh", err
}

func runRemoteBotCommand(ctx context.Context, env botEnvironment, command string) (string, bool, error) {
	output, ok, _, err := runRemoteBotCommandDetailed(ctx, env, command)
	return output, ok, err
}

func unsafeBotExecAllowed(env botEnvironment) bool {
	return env.AllowUnsafeExec || os.Getenv("YH_CONTROLD_ALLOW_UNSAFE_BOT_EXEC") == "1"
}

func unsafeExecDenied() (string, string, bool) {
	return "run_command", "Error: run_command is disabled by default because it executes arbitrary shell commands without approval. Set YH_CONTROLD_ALLOW_UNSAFE_BOT_EXEC=1 or allowUnsafeExec in the bot runtime config to enable it explicitly.", false
}

func pathWithinBase(base, target string) bool {
	rel, err := filepath.Rel(base, target)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

func resolveBotPath(workdir, input string) (string, error) {
	baseAbs, err := filepath.Abs(workdir)
	if err != nil {
		return "", err
	}
	base := baseAbs
	if resolved, err := filepath.EvalSymlinks(baseAbs); err == nil {
		base = resolved
	}
	target := input
	if !filepath.IsAbs(target) {
		target = filepath.Join(baseAbs, target)
	}
	target, err = filepath.Abs(filepath.Clean(target))
	if err != nil {
		return "", err
	}
	// Existing paths are fully resolved. For new files, resolve the deepest
	// existing ancestor so a symlinked parent cannot escape the workspace.
	resolvedTarget := target
	if evaluated, err := filepath.EvalSymlinks(target); err == nil {
		resolvedTarget = evaluated
	} else {
		ancestor := filepath.Dir(target)
		var missing []string
		for {
			if evaluated, evalErr := filepath.EvalSymlinks(ancestor); evalErr == nil {
				parts := append([]string{evaluated}, missing...)
				parts = append(parts, filepath.Base(target))
				resolvedTarget = filepath.Join(parts...)
				break
			}
			parent := filepath.Dir(ancestor)
			if parent == ancestor {
				return "", errors.New("workspace path does not exist")
			}
			missing = append([]string{filepath.Base(ancestor)}, missing...)
			ancestor = parent
		}
	}
	if !pathWithinBase(base, resolvedTarget) {
		return "", errors.New("path escapes configured bot workdir")
	}
	return resolvedTarget, nil
}

func remotePathGuard(workdir, input, targetVar string) string {
	return fmt.Sprintf(`cd %s 2>/dev/null || { echo "Error: configured workdir is not accessible" >&2; exit 1; }
yh_base=$(pwd -P) || exit 1
yh_base=$(realpath -m -- "$yh_base") || exit 1
%s=$(realpath -m -- %s 2>/dev/null) || { echo "Error: could not resolve workspace path" >&2; exit 1; }
case "$%s" in
  "$yh_base"|"$yh_base"/*) ;;
  *) echo "Error: path escapes configured bot workdir" >&2; exit 1 ;;
esac`, shellQuotePOSIX(workdir), targetVar, shellQuotePOSIX(input), targetVar)
}

func remoteStringArg(args map[string]any, key string) string {
	value, _ := args[key].(string)
	return strings.TrimSpace(value)
}

func buildRemoteToolCommand(name string, args map[string]any, env botEnvironment) (string, string, error) {
	switch name {
	case "run_command":
		cwd := remoteStringArg(args, "cwd")
		if cwd == "" {
			cwd = "."
		}
		command := remoteStringArg(args, "command")
		if command == "" {
			return "", "", errors.New("command is empty")
		}
		remote := remotePathGuard(env.Workdir, cwd, "yh_cwd") + "\ncd \"$yh_cwd\" && " + command
		return remote, "[SSH " + env.SSHHost.Host + "] " + command, nil
	case "read_file":
		path := remoteStringArg(args, "path")
		if path == "" {
			return "", "", errors.New("path required")
		}
		remote := remotePathGuard(env.Workdir, path, "yh_target") + "\nsed -n '1,250p' -- \"$yh_target\""
		return remote, "[SSH] read " + path, nil
	case "write_file":
		path := remoteStringArg(args, "path")
		content, _ := args["content"].(string)
		if path == "" {
			return "", "", errors.New("path required")
		}
		remote := remotePathGuard(env.Workdir, path, "yh_target") + "\nmkdir -p -- \"$(dirname -- \"$yh_target\")\" && printf '%s' '" + base64.StdEncoding.EncodeToString([]byte(content)) + "' | base64 -d > \"$yh_target\""
		return remote, "[SSH] write " + path, nil
	case "list_directory":
		path := remoteStringArg(args, "path")
		if path == "" {
			path = "."
		}
		remote := remotePathGuard(env.Workdir, path, "yh_target") + "\nls -la -- \"$yh_target\" | head -n 120"
		return remote, "[SSH] ls " + path, nil
	default:
		return "", "", errors.New("unknown tool " + name)
	}
}

type botExecutionProbe struct {
	Target        botExecutionTarget `json:"target"`
	Mode          string             `json:"mode"`
	Workdir       string             `json:"workdir"`
	ActualWorkdir string             `json:"actualWorkdir"`
	Channel       string             `json:"channel"`
	User          string             `json:"user"`
	Writable      bool               `json:"writable"`
	CheckedAt     time.Time          `json:"checkedAt"`
}

func localBotUsername() string {
	if value := os.Getenv("USER"); value != "" {
		return value
	}
	return os.Getenv("USERNAME")
}

func probeBotExecution(ctx context.Context, env botEnvironment) (*botExecutionProbe, error) {
	probe := &botExecutionProbe{
		Target:    env.Target,
		Mode:      env.Mode,
		Workdir:   env.Workdir,
		CheckedAt: time.Now().UTC(),
	}
	if env.Mode == "local" {
		resolved, err := resolveBotPath(env.Workdir, ".")
		if err != nil {
			return probe, fmt.Errorf("local bot workdir is invalid: %w", err)
		}
		info, err := os.Stat(resolved)
		if err != nil {
			return probe, fmt.Errorf("local bot workdir is not accessible: %w", err)
		}
		if !info.IsDir() {
			return probe, errors.New("local bot workdir is not a directory")
		}
		if _, err := os.ReadDir(resolved); err != nil {
			return probe, fmt.Errorf("local bot workdir is not readable: %w", err)
		}
		probe.ActualWorkdir = resolved
		probe.Channel = "local"
		probe.User = localBotUsername()
		probe.Writable = true
		return probe, nil
	}
	if env.Mode != "ssh" || env.SSHHost == nil {
		return probe, errors.New("bot execution target is not fully resolved")
	}
	command := `cd ` + shellQuotePOSIX(env.Workdir) + ` 2>/dev/null || { echo "configured workdir is not accessible" >&2; exit 1; }
yh_base=$(pwd -P) || exit 1
yh_base=$(realpath -m -- "$yh_base") || exit 1
test -d "$yh_base" || { echo "configured workdir is not a directory" >&2; exit 1; }
test -r "$yh_base" || { echo "configured workdir is not readable" >&2; exit 1; }
printf 'YH_CWD=%s\n' "$yh_base"
printf 'YH_USER=%s\n' "$(id -un 2>/dev/null || whoami 2>/dev/null || echo unknown)"
if test -w "$yh_base"; then printf 'YH_WRITABLE=1\n'; else printf 'YH_WRITABLE=0\n'; fi`
	output, ok, channel, err := runRemoteBotCommandDetailed(ctx, env, command)
	probe.Channel = channel
	detail := strings.TrimSpace(output)
	if err != nil {
		if detail != "" {
			return probe, fmt.Errorf("remote execution target is not usable via %s: %s (%v)", channel, detail, err)
		}
		return probe, fmt.Errorf("remote execution validation failed via %s: %w", channel, err)
	}
	if !ok {
		if detail == "" {
			detail = "remote validation command failed"
		}
		return probe, fmt.Errorf("remote execution target is not usable via %s: %s", channel, detail)
	}
	for _, line := range strings.Split(output, "\n") {
		key, value, found := strings.Cut(strings.TrimSpace(line), "=")
		if !found {
			continue
		}
		switch key {
		case "YH_CWD":
			probe.ActualWorkdir = value
		case "YH_USER":
			probe.User = value
		case "YH_WRITABLE":
			probe.Writable = value == "1"
		}
	}
	if probe.ActualWorkdir == "" {
		return probe, errors.New("remote execution validation did not report its working directory")
	}
	return probe, nil
}

func executeBotTool(ctx context.Context, name, rawArgs string, env botEnvironment) (string, string, bool) {
	var args map[string]any
	if err := json.Unmarshal([]byte(rawArgs), &args); err != nil {
		return "invalid JSON arguments", "Error: invalid JSON tool arguments", false
	}
	stringArg := func(key string) string {
		value, _ := args[key].(string)
		return strings.TrimSpace(value)
	}
	if env.Mode == "ssh" && env.SSHHost != nil {
		if name == "run_command" && !unsafeBotExecAllowed(env) {
			return unsafeExecDenied()
		}
		remote, summary, buildErr := buildRemoteToolCommand(name, args, env)
		if buildErr != nil {
			return name, "Error: " + buildErr.Error(), false
		}
		output, ok, err := runRemoteBotCommand(ctx, env, remote)
		if err != nil && output == "" {
			return summary, "Error: " + err.Error(), false
		}
		if len(output) > 16000 {
			output = output[:16000] + "\n…(truncated)"
		}
		return summary, output, ok
	}

	if name == "run_command" && !unsafeBotExecAllowed(env) {
		return unsafeExecDenied()
	}
	switch name {
	case "run_command":
		command := stringArg("command")
		if command == "" {
			return "empty command", "Error: command is empty", false
		}
		cwd := stringArg("cwd")
		if cwd == "" {
			cwd = env.Workdir
		}
		if resolved, err := resolveBotPath(env.Workdir, cwd); err != nil {
			return "[Local] run_command", "Error: " + err.Error(), false
		} else {
			cwd = resolved
		}
		runCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
		output, err := runSupervisedShellCommand(runCtx, command, cwd)
		cancel()
		if len(output) > 16000 {
			output = output[:16000] + "\n…(truncated)"
		}
		return "[Local] " + command, output, err == nil
	case "read_file":
		path := stringArg("path")
		if path == "" {
			return "missing path", "Error: path required", false
		}
		resolved, err := resolveBotPath(env.Workdir, path)
		if err != nil {
			return "[Local] read " + path + " failed", "Error: " + err.Error(), false
		}
		path = resolved
		data, err := os.ReadFile(path)
		if err != nil {
			return "[Local] read " + path + " failed", "Error: " + err.Error(), false
		}
		lines := strings.Split(string(data), "\n")
		if len(lines) > 250 {
			lines = lines[:250]
		}
		text := strings.Join(lines, "\n")
		if len(text) > 20000 {
			text = text[:20000] + "\n…(truncated)"
		}
		return "[Local] read " + path, text, true
	case "write_file":
		path := stringArg("path")
		content, _ := args["content"].(string)
		if path == "" {
			return "missing path", "Error: path required", false
		}
		resolved, err := resolveBotPath(env.Workdir, path)
		if err != nil {
			return "[Local] write failed", "Error: " + err.Error(), false
		}
		path = resolved
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return "[Local] write failed", "Error: " + err.Error(), false
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			return "[Local] write failed", "Error: " + err.Error(), false
		}
		return "[Local] write " + path, fmt.Sprintf("Wrote %d chars to %s", len(content), path), true
	case "list_directory":
		path := stringArg("path")
		if path == "" {
			path = "."
		}
		resolved, err := resolveBotPath(env.Workdir, path)
		if err != nil {
			return "[Local] ls " + path + " failed", "Error: " + err.Error(), false
		}
		path = resolved
		entries, err := os.ReadDir(path)
		if err != nil {
			return "[Local] ls " + path + " failed", "Error: " + err.Error(), false
		}
		lines := []string{}
		for i, entry := range entries {
			if i >= 120 {
				break
			}
			prefix := "      "
			if entry.IsDir() {
				prefix = "[DIR] "
			}
			lines = append(lines, prefix+entry.Name())
		}
		if len(lines) == 0 {
			lines = append(lines, "(empty)")
		}
		return "[Local] ls " + path, strings.Join(lines, "\n"), true
	default:
		return name, "Error: unknown tool " + name, false
	}
}
