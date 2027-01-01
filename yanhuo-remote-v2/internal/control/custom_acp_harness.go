package control

import (
	"fmt"
	"strings"
)

const customAcpHarnessPrefix = "custom-acp:"

// parseCustomAcpHarness returns the host agent config id encoded in a
// custom-acp:<configId> harness. The prefix is case-sensitive. Illegal forms
// return an empty string.
func parseCustomAcpHarness(harness string) string {
	harness = strings.TrimSpace(harness)
	if !strings.HasPrefix(harness, customAcpHarnessPrefix) {
		return ""
	}
	configID := strings.TrimPrefix(harness, customAcpHarnessPrefix)
	if configID == "" || strings.TrimSpace(configID) != configID || strings.ContainsAny(configID, " \t\r\n") {
		return ""
	}
	return configID
}

func customAcpHarnessID(configID string) string {
	return customAcpHarnessPrefix + strings.TrimSpace(configID)
}

func looksLikeCustomAcpHarness(harness string) bool {
	harness = strings.TrimSpace(harness)
	return harness == "custom-acp" || strings.HasPrefix(harness, customAcpHarnessPrefix)
}

func validateHostWorkspaceHarness(harness string) error {
	harness = strings.TrimSpace(harness)
	if harness == "" {
		return nil
	}
	if looksLikeCustomAcpHarness(harness) && parseCustomAcpHarness(harness) == "" {
		return fmt.Errorf("custom ACP harness must be custom-acp:<configId>")
	}
	return nil
}

// applyCustomAcpHarnessTarget keeps agentConfigId aligned with
// custom-acp:<configId>. Empty agentConfigId is filled from the harness.
func applyCustomAcpHarnessTarget(target *botExecutionTarget) error {
	if target == nil {
		return nil
	}
	if err := validateHostWorkspaceHarness(target.Harness); err != nil {
		return err
	}
	configID := parseCustomAcpHarness(target.Harness)
	if configID == "" {
		return nil
	}
	if target.AgentConfigID == "" {
		target.AgentConfigID = configID
		return nil
	}
	if target.AgentConfigID != configID {
		return fmt.Errorf("agentConfigId %q must equal custom ACP config id %q", target.AgentConfigID, configID)
	}
	return nil
}

func isBuiltinHostAgentPreset(presetID string) bool {
	switch strings.TrimSpace(presetID) {
	case "yanhuo-coder", "claude", "codex", "gemini", "opencode", "vibe", "pi", "pdev":
		return true
	default:
		return false
	}
}

func hostHarnessForConfig(config hostAgentConfig) string {
	if config.AcpEnabled && strings.TrimSpace(config.ID) != "" && !isBuiltinHostAgentPreset(config.PresetID) {
		return customAcpHarnessID(config.ID)
	}
	return hostHarnessForPreset(config.PresetID, config.Command)
}

func hostCatalogAgentID(target botExecutionTarget) string {
	if strings.TrimSpace(target.AgentConfigID) != "" {
		return strings.TrimSpace(target.AgentConfigID)
	}
	return hostHarnessPresetID(target.Harness)
}
