package supervisor

import (
	"context"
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
}

type preset struct {
	id         string
	label      string
	binary     string
	aliases    []string
	driverTier int
	acpCommand []string
	loginHint  string
}

var presets = []preset{
	{id: "claude", label: "Claude Code", binary: "claude", driverTier: 1, acpCommand: []string{"claude-agent-acp"}, loginHint: "claude auth login"},
	{id: "codex", label: "OpenAI Codex", binary: "codex", driverTier: 1, acpCommand: []string{"codex-acp"}, loginHint: "codex login"},
	{id: "gemini", label: "Gemini CLI", binary: "gemini", driverTier: 1, acpCommand: []string{"gemini", "--acp"}, loginHint: "gemini auth login"},
	{id: "opencode", label: "OpenCode", binary: "opencode", driverTier: 1, acpCommand: []string{"opencode", "acp"}, loginHint: "opencode auth login"},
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
		path := lookup(p.binary)
		if path == "" {
			for _, alias := range p.aliases {
				path = lookup(alias)
				if path != "" {
					break
				}
			}
		}
		out = append(out, AgentStatus{
			ID:         p.id,
			Label:      p.label,
			Binary:     p.binary,
			Path:       path,
			Installed:  path != "",
			DriverTier: p.driverTier,
			ACPCommand: append([]string(nil), p.acpCommand...),
			LoginHint:  p.loginHint,
		})
	}
	return out
}

func lookup(name string) string {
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

func windowsInstallCandidates(name string) []string {
	var out []string
	home, _ := os.UserHomeDir()
	for _, dir := range []string{
		`C:\npm-global`,
		filepath.Join(home, `AppData\Roaming\npm`),
		filepath.Join(home, `.bun\bin`),
		filepath.Join(home, `.local\bin`),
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
