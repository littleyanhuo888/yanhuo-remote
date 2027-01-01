package control

import (
	"context"
	"strings"
	"testing"
)

func TestParseCustomAcpHarness(t *testing.T) {
	if got := parseCustomAcpHarness("custom-acp:cfg-123"); got != "cfg-123" {
		t.Fatalf("parseCustomAcpHarness valid=%q", got)
	}
	if got := customAcpHarnessID("cfg-123"); got != "custom-acp:cfg-123" {
		t.Fatalf("customAcpHarnessID=%q", got)
	}
	for _, harness := range []string{
		"",
		"custom-acp",
		"custom-acp:",
		"Custom-acp:cfg-123",
		"custom:cfg-123",
		"cfg-123",
		"claude-acp",
		"custom-acp: cfg-123",
	} {
		if got := parseCustomAcpHarness(harness); got != "" {
			t.Fatalf("parseCustomAcpHarness(%q)=%q, want empty", harness, got)
		}
	}
}

func TestHostHarnessPresetIDCustomAcpAndLegacy(t *testing.T) {
	if got := hostHarnessPresetID("custom-acp:cfg-abc"); got != "cfg-abc" {
		t.Fatalf("custom catalog id=%q", got)
	}
	if got := hostHarnessPresetID("claude-code"); got != "claude" {
		t.Fatalf("legacy claude-code preset=%q", got)
	}
	if got := hostHarnessPresetID("claude-acp"); got != "claude" {
		t.Fatalf("claude-acp preset=%q", got)
	}
	if got := hostHarnessPresetID("codex"); got != "codex" {
		t.Fatalf("legacy codex preset=%q", got)
	}
}

func TestApplyCustomAcpHarnessTargetRequiresMatchingConfigID(t *testing.T) {
	target := botExecutionTarget{Harness: "custom-acp:cfg-1"}
	if err := applyCustomAcpHarnessTarget(&target); err != nil {
		t.Fatal(err)
	}
	if target.AgentConfigID != "cfg-1" {
		t.Fatalf("filled agentConfigId=%q", target.AgentConfigID)
	}
	mismatch := botExecutionTarget{Harness: "custom-acp:cfg-1", AgentConfigID: "cfg-2"}
	if err := applyCustomAcpHarnessTarget(&mismatch); err == nil || !strings.Contains(err.Error(), "must equal") {
		t.Fatalf("mismatch error=%v", err)
	}
	invalid := botExecutionTarget{Harness: "custom-acp"}
	if err := validateHostWorkspaceTarget(botExecutionTarget{MachineID: "m", WorkspaceID: "w", Harness: invalid.Harness}); err == nil {
		t.Fatal("malformed custom ACP harness must be rejected")
	}
}

func TestHostHarnessForConfigIgnoresBuiltinAcpEnabled(t *testing.T) {
	builtinClaude := hostAgentConfig{ID: "config-claude", PresetID: "claude", Command: "claude", AcpEnabled: true}
	if got := hostHarnessForConfig(builtinClaude); got != "claude-acp" {
		t.Fatalf("builtin claude+acpEnabled harness=%q, want claude-acp", got)
	}
	builtinCodex := hostAgentConfig{ID: "config-codex", PresetID: "codex", Command: "codex", AcpEnabled: true}
	if got := hostHarnessForConfig(builtinCodex); got != "codex-acp" {
		t.Fatalf("builtin codex+acpEnabled harness=%q, want codex-acp", got)
	}
	custom := hostAgentConfig{ID: "cfg-custom", PresetID: "custom", Command: "my-acp", AcpEnabled: true}
	if got := hostHarnessForConfig(custom); got != "custom-acp:cfg-custom" {
		t.Fatalf("custom+acpEnabled harness=%q", got)
	}
}

func TestSelectHostWorkspaceAgentConfigCustomAcp(t *testing.T) {
	configs := []hostAgentConfig{
		{ID: "cfg-1", PresetID: "custom", Label: "Third Party", Command: "my-acp", AcpEnabled: true},
		{ID: "cfg-off", PresetID: "custom", Label: "Disabled", Command: "other-acp", AcpEnabled: false},
		{ID: "config-claude", PresetID: "claude", Label: "Claude", Command: "claude", AcpEnabled: true},
	}
	selected, err := selectHostWorkspaceAgentConfig(configs, botExecutionTarget{
		Harness: "custom-acp:cfg-1", AgentConfigID: "cfg-1",
	})
	if err != nil || selected == nil || selected.ID != "cfg-1" {
		t.Fatalf("selected=%v err=%v", selected, err)
	}
	if _, err := selectHostWorkspaceAgentConfig(configs, botExecutionTarget{
		Harness: "custom-acp:cfg-1", AgentConfigID: "cfg-off",
	}); err == nil || !strings.Contains(err.Error(), "must equal") {
		t.Fatalf("cross-config error=%v", err)
	}
	if _, err := selectHostWorkspaceAgentConfig(configs, botExecutionTarget{
		Harness: "custom-acp:cfg-off", AgentConfigID: "cfg-off",
	}); err == nil || !strings.Contains(err.Error(), "not enabled") {
		t.Fatalf("disabled custom ACP error=%v", err)
	}
	if _, err := selectHostWorkspaceAgentConfig(configs, botExecutionTarget{
		Harness: "custom-acp:config-claude", AgentConfigID: "config-claude",
	}); err == nil || !strings.Contains(err.Error(), "builtin") {
		t.Fatalf("builtin custom ACP error=%v", err)
	}
}

func TestHostCatalogListsCustomAcpAndClaudeAcp(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	fixture.fake.mu.Lock()
	fixture.fake.agentConfigs = []map[string]any{
		{
			"id": "config-claude", "presetId": "claude", "label": "Claude",
			"command": "claude", "acpEnabled": true,
		},
		{
			"id": "cfg-custom", "presetId": "custom", "label": "Third Party ACP",
			"command": "my-acp", "acpEnabled": true,
		},
	}
	fixture.fake.mu.Unlock()

	catalog, err := fixture.server.hostCatalogAPI(context.Background(), fixture.userID, map[string]any{
		"executionTarget": map[string]any{
			"machineId": fixture.machineID, "workspaceId": "ws-1",
			"harness": "custom-acp:cfg-custom",
		},
	})
	if err != nil {
		t.Fatalf("hostCatalogAPI: %v", err)
	}
	agents, _ := catalog["agents"].([]map[string]any)
	if len(agents) != 2 {
		t.Fatalf("agents=%v", agents)
	}
	if agents[0]["harness"] != "claude-acp" {
		t.Fatalf("new claude mapping=%v", agents[0])
	}
	if agents[1]["harness"] != "custom-acp:cfg-custom" || agents[1]["agentConfigId"] != "cfg-custom" {
		t.Fatalf("custom agent=%v", agents[1])
	}
	if catalog["catalogAgent"] != "cfg-custom" {
		t.Fatalf("catalogAgent=%v", catalog["catalogAgent"])
	}
}

func TestCustomAcpEngineSwitchAndMismatch(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	fixture.fake.mu.Lock()
	fixture.fake.agentConfigs = []map[string]any{{
		"id": "cfg-custom", "presetId": "custom", "label": "Third Party ACP",
		"command": "my-acp", "acpEnabled": true,
	}}
	fixture.fake.mu.Unlock()
	ctx := context.Background()
	target := &botExecutionTarget{MachineID: fixture.machineID, WorkspaceID: "ws-1"}

	result, err := fixture.server.handleBotInboundMessage(ctx, fixture.userID, botInboundRequest{
		SessionID: fixture.sessionID, PromptID: "engine-custom-ok",
		Text: "/engine custom-acp:cfg-custom cfg-custom", ExecutionTarget: target,
	})
	if err != nil {
		t.Fatalf("/engine custom ACP: %v", err)
	}
	if result["harness"] != "custom-acp:cfg-custom" || result["agentConfigId"] != "cfg-custom" {
		t.Fatalf("engine result=%v", result)
	}

	if _, err := fixture.server.handleBotInboundMessage(ctx, fixture.userID, botInboundRequest{
		SessionID: fixture.sessionID, PromptID: "engine-custom-mismatch",
		Text: "/engine custom-acp:cfg-custom other-id", ExecutionTarget: target,
	}); err == nil || !strings.Contains(err.Error(), "must equal") {
		t.Fatalf("mismatched /engine error=%v", err)
	}
}

func TestBuiltinAcpEnabledRejectsCustomAcpEngine(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	fixture.fake.mu.Lock()
	fixture.fake.agentConfigs = []map[string]any{{
		"id": "config-claude", "presetId": "claude", "label": "Claude",
		"command": "claude", "acpEnabled": true,
	}}
	fixture.fake.mu.Unlock()
	_, err := fixture.server.handleBotInboundMessage(context.Background(), fixture.userID, botInboundRequest{
		SessionID: fixture.sessionID, PromptID: "engine-builtin-custom",
		Text:            "/engine custom-acp:config-claude config-claude",
		ExecutionTarget: &botExecutionTarget{MachineID: fixture.machineID, WorkspaceID: "ws-1"},
	})
	if err == nil || !strings.Contains(err.Error(), "builtin") {
		t.Fatalf("builtin custom ACP /engine error=%v", err)
	}
}

func TestCustomAcpHostTurnPassesHarnessAndConfig(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, map[string]any{
		"harness": "custom-acp:cfg-custom", "agentConfigId": "cfg-custom",
	})
	fixture.fake.mu.Lock()
	fixture.fake.agentConfigs = []map[string]any{{
		"id": "cfg-custom", "presetId": "custom", "label": "Third Party ACP",
		"command": "my-acp", "acpEnabled": true,
	}}
	fixture.fake.mu.Unlock()

	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-custom-acp", "hello custom")
	waitTurnStatus(t, fixture.server, turnID, "completed")
	creates, prompts, _, _, _ := fixture.fake.counts()
	if creates != 1 || prompts != 1 {
		t.Fatalf("creates=%d prompts=%d", creates, prompts)
	}
	fixture.fake.mu.Lock()
	defer fixture.fake.mu.Unlock()
	if len(fixture.fake.createInputs) != 1 {
		t.Fatalf("createInputs=%v", fixture.fake.createInputs)
	}
	create := fixture.fake.createInputs[0]
	if create["harness"] != "custom-acp:cfg-custom" || create["agentConfigId"] != "cfg-custom" {
		t.Fatalf("createSession payload=%v", create)
	}
}

func TestCustomAcpHostCatalogDeniesCrossTenant(t *testing.T) {
	f := newIsolationFixture(t)
	_, err := f.control.hostCatalogAPI(context.Background(), f.userB.ID, map[string]any{
		"organizationId": f.orgA,
		"executionTarget": map[string]any{
			"machineId": "machine-a", "workspaceId": "ws-1",
			"harness": "custom-acp:cfg-custom", "agentConfigId": "cfg-custom",
		},
	})
	if err == nil {
		t.Fatal("user B must not read user A's custom ACP catalog")
	}
	_, err = f.control.hostCatalogAPI(context.Background(), f.userB.ID, map[string]any{
		"organizationId": f.orgB,
		"executionTarget": map[string]any{
			"machineId": "machine-a", "workspaceId": "ws-1",
			"harness": "custom-acp:cfg-custom", "agentConfigId": "cfg-custom",
		},
	})
	if err == nil {
		t.Fatal("user B must not target user A's machine for custom ACP")
	}
}

func TestLegacyClaudeCodeSessionHarnessStillMatches(t *testing.T) {
	row := &hostChatSessionRow{ScopeID: "ws-1", Harness: "claude-code", AgentConfigID: "config-claude"}
	if !hostSessionRowMatchesTarget(row, botExecutionTarget{WorkspaceID: "ws-1", Harness: "claude-code", AgentConfigID: "config-claude"}) {
		t.Fatal("historical claude-code sessions must remain matchable")
	}
	if hostHarnessForPreset("claude", "") != "claude-acp" {
		t.Fatal("new claude sessions must use claude-acp")
	}
}
