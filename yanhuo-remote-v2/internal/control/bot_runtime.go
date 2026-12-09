package control

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"yanhuo-remote-v2/internal/supervisor"
)

type botRuntimeConfig struct {
	ProviderID      string `json:"providerId"`
	Model           string `json:"model"`
	ReasoningEffort string `json:"reasoningEffort"`
	RuntimeMode     string `json:"runtimeMode"`
	SSHHostID       string `json:"sshHostId"`
	Workdir         string `json:"workdir"`
	EnableTools     bool   `json:"enableTools"`
	AllowUnsafeExec bool   `json:"allowUnsafeExec"`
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
	AllowInsecureHostKey  bool   `json:"allowInsecureHostKey"`
}

type botEnvironment struct {
	Mode            string
	Workdir         string
	SSHHost         *botSSHHost
	AllowUnsafeExec bool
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
				RuntimeMode     string  `json:"runtimeMode"`
				SSHHostID       *string `json:"sshHostId"`
				Workdir         *string `json:"workdir"`
				EnableTools     *bool   `json:"enableTools"`
				AllowUnsafeExec *bool   `json:"allowUnsafeExec"`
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
		}
	}
	data, err := os.ReadFile(filepath.Join(home, ".yanhuo", "bot-configs.json"))
	if err != nil {
		return cfg
	}
	var disk struct {
		Bots map[string]struct {
			ProviderID      *string `json:"providerId"`
			Model           *string `json:"model"`
			ReasoningEffort *string `json:"reasoningEffort"`
			RuntimeMode     string  `json:"runtimeMode"`
			SSHHostID       *string `json:"sshHostId"`
			Workdir         *string `json:"workdir"`
			EnableTools     *bool   `json:"enableTools"`
			AllowUnsafeExec *bool   `json:"allowUnsafeExec"`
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

func resolveBotEnvironment(cfg botRuntimeConfig) botEnvironment {
	workdir := strings.TrimSpace(cfg.Workdir)
	if cfg.RuntimeMode == "ssh" {
		if host := loadBotSSHHost(cfg.SSHHostID); host != nil {
			if workdir == "" {
				workdir = host.RemoteWorkdir
			}
			if workdir == "" {
				workdir = "/root/workspace"
			}
			return botEnvironment{Mode: "ssh", Workdir: workdir, SSHHost: host, AllowUnsafeExec: cfg.AllowUnsafeExec}
		}
	}
	if workdir == "" {
		if home, err := os.UserHomeDir(); err == nil {
			workdir = home
		} else if cwd, err := os.Getwd(); err == nil {
			workdir = cwd
		}
	}
	return botEnvironment{Mode: "local", Workdir: workdir, AllowUnsafeExec: cfg.AllowUnsafeExec}
}

func shellQuotePOSIX(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}

func runSSHCommand(ctx context.Context, host *botSSHHost, command string, timeout time.Duration) (string, bool, error) {
	if host.AuthType == "password" {
		return "", false, errors.New("password SSH auth is not supported by the supervised runner; use key or agent auth")
	}
	hostKeyChecking := "yes"
	if host.AllowInsecureHostKey {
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
	args = append(args, username+"@"+host.Host, command)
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
		var remote, summary string
		if name == "run_command" && !unsafeBotExecAllowed(env) {
			return unsafeExecDenied()
		}
		switch name {
		case "run_command":
			cwd := stringArg("cwd")
			if cwd == "" {
				cwd = env.Workdir
			}
			command := stringArg("command")
			if command == "" {
				return "empty command", "Error: command is empty", false
			}
			remote = "cd " + shellQuotePOSIX(cwd) + " 2>/dev/null || true; " + command
			summary = "[SSH " + env.SSHHost.Host + "] " + command
		case "read_file":
			path := stringArg("path")
			if path == "" {
				return "missing path", "Error: path required", false
			}
			remote = "cd " + shellQuotePOSIX(env.Workdir) + " 2>/dev/null || true; sed -n '1,250p' " + shellQuotePOSIX(path)
			summary = "[SSH] read " + path
		case "write_file":
			path := stringArg("path")
			content, _ := args["content"].(string)
			if path == "" {
				return "missing path", "Error: path required", false
			}
			remote = "cd " + shellQuotePOSIX(env.Workdir) + " 2>/dev/null || true; mkdir -p \"$(dirname " + shellQuotePOSIX(path) + ")\" && printf '%s' '" + base64.StdEncoding.EncodeToString([]byte(content)) + "' | base64 -d > " + shellQuotePOSIX(path)
			summary = "[SSH] write " + path
		case "list_directory":
			path := stringArg("path")
			if path == "" {
				path = "."
			}
			remote = "cd " + shellQuotePOSIX(env.Workdir) + " 2>/dev/null || true; ls -la " + shellQuotePOSIX(path) + " | head -n 120"
			summary = "[SSH] ls " + path
		default:
			return name, "Error: unknown tool " + name, false
		}
		output, ok, err := runSSHCommand(ctx, env.SSHHost, remote, 45*time.Second)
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
