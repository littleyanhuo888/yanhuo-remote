package supervisor

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

type AgentStatus struct {
	ID         string   `json:"id"`
	Label      string   `json:"label"`
	Binary     string   `json:"binary"`
	Path       string   `json:"path,omitempty"`
	Installed  bool     `json:"installed"`
	DriverTier int      `json:"driverTier"`
	ACPCommand []string `json:"acpCommand,omitempty"`
	LoginHint  string   `json:"loginHint,omitempty"`
	// ACPInstalled reports whether the ACP adapter binary (acpCommand[0]) was
	// found on this host. It can differ from Installed: the claude/codex CLIs
	// ship without their ACP bridge, which is a separate npm package.
	ACPInstalled bool `json:"acpInstalled"`
	// ACPPath is the resolved absolute path of the ACP adapter binary.
	ACPPath string `json:"acpPath,omitempty"`
	// Launchable is true only when hostd can actually start an ACP session with
	// this agent right now: installed, tier-1 driver, bridge present.
	Launchable bool `json:"launchable"`
	// UnavailableReason is a user-facing explanation whenever the agent cannot
	// be launched; it doubles as the install hint for missing ACP bridges.
	UnavailableReason string `json:"unavailableReason,omitempty"`
	// Note is a short user-facing caveat shown when the agent is selected,
	// e.g. that its code runs remotely and cannot see the host cwd.
	Note string `json:"note,omitempty"`
}

type preset struct {
	id         string
	label      string
	binary     string
	aliases    []string
	driverTier int
	acpCommand []string
	loginHint  string
	// acpInstallHint explains how to install a missing ACP bridge for tier-1
	// agents whose adapter is a separate package.
	acpInstallHint string
	// lookup overrides the binary resolution for agents installed outside
	// the PATH/npm locations LookupBinary knows about.
	lookup func() string
}

var presets = []preset{
	{id: "claude", label: "Claude Code", binary: "claude", driverTier: 1, acpCommand: []string{"claude-agent-acp"}, loginHint: "claude auth login", acpInstallHint: "npm i -g @agentclientprotocol/claude-agent-acp"},
	{id: "codex", label: "OpenAI Codex", binary: "codex", driverTier: 1, acpCommand: []string{"codex-acp"}, loginHint: "codex login", acpInstallHint: "npm i -g codex-acp"},
	{id: "gemini", label: "Gemini CLI", binary: "gemini", driverTier: 1, acpCommand: []string{"gemini", "--acp"}, loginHint: "gemini auth login"},
	{id: "opencode", label: "OpenCode", binary: "opencode", driverTier: 1, acpCommand: []string{"opencode", "acp"}, loginHint: "opencode auth login"},
	// Islo's CLI has no ACP mode: hostd itself bridges ACP onto the official
	// CLI (hostd islo-acp), so the adapter binary is hostd.
	{id: "islo", label: "Islo", binary: "islo", driverTier: 1, acpCommand: []string{"hostd", "islo-acp"}, loginHint: "islo login", lookup: LookupIsloCLI},
	{id: "vibe", label: "Mistral Vibe", binary: "vibe", aliases: []string{"vibe-acp"}, driverTier: 1, acpCommand: []string{"vibe-acp"}},
	{id: "zcode", label: "ZCode", binary: "zcode", driverTier: 2},
	{id: "opensquilla", label: "OpenSquilla", binary: "opensquilla", driverTier: 2},
	{id: "hermes", label: "Hermes", binary: "hermes", driverTier: 2},
	{id: "aider", label: "Aider", binary: "aider", driverTier: 2},
	{id: "powershell", label: "PowerShell", binary: "powershell", driverTier: 3},
}

func ScanAgents(ctx context.Context) []AgentStatus {
	out := make([]AgentStatus, 0, len(presets))
	for _, p := range presets {
		select {
		case <-ctx.Done():
			return out
		default:
		}
		out = append(out, scanPreset(p))
	}
	return out
}

func scanPreset(p preset) AgentStatus {
	var path string
	if p.lookup != nil {
		path = p.lookup()
	} else {
		path = LookupBinary(p.binary)
	}
	if path == "" {
		for _, alias := range p.aliases {
			path = LookupBinary(alias)
			if path != "" {
				break
			}
		}
	}
	status := AgentStatus{
		ID:         p.id,
		Label:      p.label,
		Binary:     p.binary,
		Path:       path,
		Installed:  path != "",
		DriverTier: p.driverTier,
		ACPCommand: append([]string(nil), p.acpCommand...),
		LoginHint:  p.loginHint,
	}

	if len(p.acpCommand) > 0 {
		status.ACPPath = LookupBinary(p.acpCommand[0])
		status.ACPInstalled = status.ACPPath != ""
	}

	switch {
	case len(p.acpCommand) == 0 || p.driverTier != 1:
		status.Launchable = false
		if status.Installed {
			status.UnavailableReason = fmt.Sprintf("%s 的远程驱动尚未接入(Tier-%d),暂无法通过 ACP 启动", p.label, p.driverTier)
		} else {
			status.UnavailableReason = fmt.Sprintf("%s 未安装,且其远程驱动尚未接入(Tier-%d)", p.label, p.driverTier)
		}
	case !status.Installed:
		status.Launchable = false
		status.UnavailableReason = fmt.Sprintf("未检测到 %s CLI", p.binary)
	case !status.ACPInstalled:
		status.Launchable = false
		if p.acpInstallHint != "" {
			status.UnavailableReason = fmt.Sprintf("CLI 已安装,但缺少 ACP 桥接器 %s,可运行: %s", p.acpCommand[0], p.acpInstallHint)
		} else {
			status.UnavailableReason = fmt.Sprintf("CLI 已安装,但缺少 ACP 桥接器 %s", p.acpCommand[0])
		}
	default:
		status.Launchable = true
	}
	return status
}

// LookupBinary resolves name to an executable path. It uses the PATH lookup
// first and then, on Windows, the well-known npm/bun/user-local install
// directories that are frequently missing from a service process PATH.
func LookupBinary(name string) string {
	if name == "" {
		return ""
	}
	if p, err := exec.LookPath(name); err == nil {
		return p
	}
	if runtime.GOOS == "windows" {
		for _, candidate := range windowsInstallCandidates(name) {
			if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
				return candidate
			}
		}
	}
	return ""
}

// LookupIsloCLI resolves the official Islo CLI: an explicit path in
// YANHUO_ISLO_CLI, then PATH, then the Windows default install location.
func LookupIsloCLI() string {
	if explicit := strings.TrimSpace(os.Getenv("YANHUO_ISLO_CLI")); explicit != "" {
		if st, err := os.Stat(explicit); err == nil && !st.IsDir() {
			return explicit
		}
		return ""
	}
	if p := LookupBinary("islo"); p != "" {
		return p
	}
	if runtime.GOOS == "windows" {
		if local := os.Getenv("LOCALAPPDATA"); local != "" {
			candidate := filepath.Join(local, `Programs\islo\bin\islo.exe`)
			if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
				return candidate
			}
		}
	}
	return ""
}

func windowsInstallCandidates(name string) []string {
	var out []string
	home, _ := os.UserHomeDir()
	for _, dir := range []string{
		filepath.Join(home, `.local\bin`),
		`C:\npm-global`,
		filepath.Join(home, `AppData\Roaming\npm`),
		filepath.Join(home, `.bun\bin`),
	} {
		for _, ext := range []string{".exe", ".cmd", ".bat", ""} {
			out = append(out, filepath.Join(dir, name+ext))
		}
	}
	if pathExt := os.Getenv("PATHEXT"); pathExt != "" {
		for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
			for _, ext := range strings.Split(pathExt, ";") {
				if ext != "" {
					out = append(out, filepath.Join(dir, name+strings.ToLower(ext)))
				}
			}
		}
	}
	return out
}
