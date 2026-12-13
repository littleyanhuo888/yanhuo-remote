package islo

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"yanhuo-remote-v2/internal/supervisor"
)

// ConfigFileName is the Islo settings file inside the hostd config directory.
const ConfigFileName = "islo/config.json"

// Config is the tenant-specific part of the bridge: which Factory, harness
// and model a new remote conversation is created with. It lives on the host
// so the mobile client never has to know it, and it is editable without a
// rebuild. Nothing here is a credential.
type Config struct {
	// Factory is the tenant Factory key or UUID the conversation belongs to.
	Factory string `json:"factory"`
	// Harness is the remote coding harness: codex, cursor, claude, opencode, grok.
	Harness string `json:"harness"`
	// Model is the harness model name, e.g. openai/gpt-6.2-astra.
	Model string `json:"model"`
	// ModelProvider is islo, islo_inference or subscription. Empty sends null.
	ModelProvider string `json:"modelProvider,omitempty"`
	// Effort is an optional reasoning effort for the first turn.
	Effort string `json:"effort,omitempty"`
	// CLIPath explicitly points at islo.exe. Empty uses the standard lookup.
	CLIPath string `json:"cliPath,omitempty"`
}

// ErrNotConfigured reports that Config cannot start a conversation. The
// message is user facing and says what to fill in.
var ErrNotConfigured = errors.New("islo_not_configured")

func LoadConfig(path string) (Config, error) {
	var cfg Config
	b, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return cfg, fmt.Errorf("%w: Islo 尚未配置,请在 %s 填写 factory、harness、model", ErrNotConfigured, path)
		}
		return cfg, fmt.Errorf("%w: 无法读取 %s: %v", ErrNotConfigured, path, err)
	}
	if err := json.Unmarshal(b, &cfg); err != nil {
		return cfg, fmt.Errorf("%w: %s 不是合法的 JSON: %v", ErrNotConfigured, path, err)
	}
	cfg.Factory = strings.TrimSpace(cfg.Factory)
	cfg.Model = strings.TrimSpace(cfg.Model)
	cfg.Harness = strings.TrimSpace(cfg.Harness)
	cfg.ModelProvider = strings.TrimSpace(cfg.ModelProvider)
	cfg.Effort = strings.TrimSpace(cfg.Effort)
	// A relative cliPath is relative to the config file, never to whatever
	// cwd the reader happens to have.
	if cfg.CLIPath != "" && !filepath.IsAbs(cfg.CLIPath) {
		if abs, err := filepath.Abs(filepath.Join(filepath.Dir(path), cfg.CLIPath)); err == nil {
			cfg.CLIPath = abs
		}
	}
	if cfg.Harness == "" {
		cfg.Harness = "codex"
	}
	if err := cfg.Validate(); err != nil {
		return cfg, fmt.Errorf("%w: %v (见 %s)", ErrNotConfigured, err, path)
	}
	return cfg, nil
}

func (c Config) Validate() error {
	switch {
	case c.Factory == "":
		return errors.New("factory 不能为空(islo factory list 可查看 key)")
	case c.Model == "":
		return errors.New("model 不能为空")
	case !contains([]string{"codex", "cursor", "claude", "opencode", "grok"}, c.Harness):
		return fmt.Errorf("harness %q 无效,可选 codex、cursor、claude、opencode、grok", c.Harness)
	case c.ModelProvider != "" && !contains([]string{"islo", "islo_inference", "subscription"}, c.ModelProvider):
		return fmt.Errorf("modelProvider %q 无效,可选 islo、islo_inference、subscription 或留空", c.ModelProvider)
	case c.Effort != "" && !contains([]string{"none", "minimal", "low", "medium", "high", "xhigh", "max"}, c.Effort):
		return fmt.Errorf("effort %q 无效", c.Effort)
	}
	return nil
}

// CLI resolves the executable that runs `islo api`. An explicit CLIPath wins;
// it must exist, because silently falling back to another install would make
// agents.list probe a different binary than sessions.spawn launches.
func (c Config) CLI() (string, error) {
	if c.CLIPath != "" {
		if st, err := os.Stat(c.CLIPath); err == nil && !st.IsDir() {
			return c.CLIPath, nil
		}
		return "", fmt.Errorf("%w: islo config 的 cliPath 不存在: %s", ErrNotConfigured, c.CLIPath)
	}
	cli := supervisor.LookupIsloCLI()
	if cli == "" {
		return "", errors.New("islo_not_installed: 未检测到 islo CLI,请安装官方 CLI 或设置 YANHUO_ISLO_CLI")
	}
	return cli, nil
}

func contains(list []string, value string) bool {
	for _, item := range list {
		if item == value {
			return true
		}
	}
	return false
}

// AgentLister is the agents.list source hostd installs. It layers the Islo
// bridge on top of the ordinary scan: the adapter is hostd itself
// (`hostd islo-acp`), launched with the resolved CLI and the state directory,
// so agents.list probes exactly what sessions.spawn starts. It only reads a
// local file and stats executables; it never waits on the Islo API.
func AgentLister(hostExe, configDir string) func(ctx context.Context) []supervisor.AgentStatus {
	// The bridge is launched with a session's cwd, so it can only be handed
	// an absolute state directory.
	if abs, err := filepath.Abs(configDir); err == nil {
		configDir = abs
	}
	return func(ctx context.Context) []supervisor.AgentStatus {
		agents := supervisor.ScanAgents(ctx)
		for i := range agents {
			if agents[i].ID != "islo" {
				continue
			}
			applyBridge(&agents[i], hostExe, configDir)
		}
		return agents
	}
}

func applyBridge(agent *supervisor.AgentStatus, hostExe, configDir string) {
	dir := filepath.Join(configDir, "islo")
	agent.ACPCommand = []string{hostExe, "islo-acp", "--dir", dir}
	agent.ACPPath = hostExe
	agent.ACPInstalled = true
	agent.Note = "Islo 在远端沙箱中执行,不能读写本机工作目录;factory / harness / model 由主机的 " + filepath.Join(ConfigFileName) + " 决定"
	agent.Launchable = false
	agent.UnavailableReason = ""

	cfg, err := LoadConfig(filepath.Join(configDir, ConfigFileName))
	if err != nil {
		agent.UnavailableReason = err.Error()
		if cfg.CLIPath == "" {
			if cli := supervisor.LookupIsloCLI(); cli != "" {
				agent.Path, agent.Installed = cli, true
			}
		}
		return
	}
	cli, err := cfg.CLI()
	if err != nil {
		agent.UnavailableReason = err.Error()
		agent.Path, agent.Installed = "", false
		if cfg.CLIPath != "" {
			agent.UnavailableReason += "(可在 islo config 的 cliPath 或环境变量 YANHUO_ISLO_CLI 中指定)"
		}
		return
	}
	agent.Path, agent.Installed = cli, true
	agent.ACPCommand = append(agent.ACPCommand, "--islo", cli)
	agent.Launchable = true
}
