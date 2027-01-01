package control

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestResolveBotApprovalTimeoutPolicyPrecedence(t *testing.T) {
	// Default with no config and no env: RFC default reject_and_continue.
	if got := resolveBotApprovalTimeoutPolicy(botRuntimeConfig{}); got != botApprovalTimeoutPolicyRejectAndContinue {
		t.Fatalf("default policy=%q", got)
	}
	// Config file value wins over everything.
	cfg := botRuntimeConfig{ApprovalTimeoutPolicy: botApprovalTimeoutPolicyCancelTurn}
	if got := resolveBotApprovalTimeoutPolicy(cfg); got != botApprovalTimeoutPolicyCancelTurn {
		t.Fatalf("config policy=%q", got)
	}
	// Env applies when config is silent.
	t.Setenv("YH_BOT_APPROVAL_TIMEOUT_POLICY", botApprovalTimeoutPolicyCancelTurn)
	if got := resolveBotApprovalTimeoutPolicy(botRuntimeConfig{}); got != botApprovalTimeoutPolicyCancelTurn {
		t.Fatalf("env policy=%q", got)
	}
	// Invalid values fall through to the next source rather than silently
	// changing the fail-closed behavior.
	t.Setenv("YH_BOT_APPROVAL_TIMEOUT_POLICY", "nuke-everything")
	if got := resolveBotApprovalTimeoutPolicy(botRuntimeConfig{}); got != botApprovalTimeoutPolicyRejectAndContinue {
		t.Fatalf("invalid env must fall back to default, got %q", got)
	}
}

func writeBotConfigsFile(t *testing.T, agentID string, fields map[string]any) {
	t.Helper()
	home := os.Getenv("HOME")
	if home == "" {
		t.Fatal("HOME not set in test")
	}
	configs := map[string]any{"bots": map[string]any{agentID: fields}}
	data, _ := json.Marshal(configs)
	if err := os.WriteFile(filepath.Join(home, ".yanhuo", "bot-configs.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestLoadBotRuntimeConfigParsesApprovalTimeoutPolicy(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	if err := os.MkdirAll(filepath.Join(home, ".yanhuo"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeBotConfigsFile(t, "agent-x", map[string]any{"approvalTimeoutPolicy": "cancel_turn"})
	cfg := loadBotRuntimeConfig("agent-x")
	if cfg.ApprovalTimeoutPolicy != "cancel_turn" {
		t.Fatalf("per-agent policy=%q", cfg.ApprovalTimeoutPolicy)
	}
	// providers.json defaultRuntime is the org-wide fallback.
	if err := os.Remove(filepath.Join(home, ".yanhuo", "bot-configs.json")); err != nil {
		t.Fatal(err)
	}
	providers := map[string]any{"defaultRuntime": map[string]any{"approvalTimeoutPolicy": "cancel_turn"}}
	data, _ := json.Marshal(providers)
	if err := os.WriteFile(filepath.Join(home, ".yanhuo", "providers.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	cfg = loadBotRuntimeConfig("agent-y")
	if cfg.ApprovalTimeoutPolicy != "cancel_turn" {
		t.Fatalf("defaultRuntime policy=%q", cfg.ApprovalTimeoutPolicy)
	}
}

// driveApprovalTimeoutTurn submits an approval-needed prompt with a short
// approval timeout and waits for the turn to fail with the timeout.
func driveApprovalTimeoutTurn(t *testing.T, fixture *hostWorkspaceFixture, promptID string) string {
	t.Helper()
	prev := hostDMApprovalTimeout
	hostDMApprovalTimeout = 150 * time.Millisecond
	t.Cleanup(func() { hostDMApprovalTimeout = prev })

	ctx := context.Background()
	result, err := fixture.server.handleBotInboundMessage(ctx, fixture.userID, botInboundRequest{
		SessionID: fixture.sessionID,
		PromptID:  promptID,
		Text:      "approval-needed dangerous operation",
	})
	if err != nil {
		t.Fatal(err)
	}
	turnID, _ := result["turnId"].(string)
	if turnID == "" {
		t.Fatalf("no turn id in %v", result)
	}
	waitTurnStatus(t, fixture.server, turnID, "failed")
	errorText := turnErrorText(t, fixture, turnID)
	if !strings.Contains(errorText, "审批超时") && !strings.Contains(strings.ToLower(errorText), "approval") {
		t.Fatalf("turn error=%q, want approval timeout", errorText)
	}
	return turnID
}

func TestApprovalTimeoutRejectAndContinueLeavesHostTurnRunning(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	// Default policy: reject_and_continue. The pending approval is rejected
	// (fail-closed) but the host turn itself is NOT cancelled — the agent can
	// continue approval-free work and the session stays attachable.
	driveApprovalTimeoutTurn(t, fixture, "policy-reject-continue")
	_, _, approvals, cancels, _ := fixture.fake.counts()
	if approvals == 0 {
		t.Fatal("the host never received the approval rejection — fail-closed half is broken")
	}
	if cancels != 0 {
		t.Fatalf("reject_and_continue must not cancel the host turn, got %d cancels", cancels)
	}
}

func TestApprovalTimeoutCancelTurnPolicyCancelsHostTurn(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	writeBotConfigsFile(t, fixture.agentID, map[string]any{"approvalTimeoutPolicy": "cancel_turn"})
	driveApprovalTimeoutTurn(t, fixture, "policy-cancel-turn")
	_, _, approvals, cancels, _ := fixture.fake.counts()
	if approvals == 0 {
		t.Fatal("the host never received the approval rejection — fail-closed half is broken")
	}
	if cancels == 0 {
		t.Fatal("cancel_turn policy must additionally cancel the host turn")
	}
}

func TestUsageFromHostTurnUsageConversion(t *testing.T) {
	if usage := usageFromHostTurnUsage(nil); usage.Present {
		t.Fatal("nil usage must stay absent — never fabricated")
	}
	usage := usageFromHostTurnUsage(&hostChatTurnUsage{
		InputTokens:       1234,
		CachedInputTokens: 200,
		OutputTokens:      56,
		CostUsd:           0.0123,
	})
	if !usage.Present || usage.InputTokens != 1234 || usage.CachedInputTokens != 200 || usage.OutputTokens != 56 {
		t.Fatalf("usage=%+v", usage)
	}
	if usage.CostMicros != 12300 {
		t.Fatalf("cost micros=%d, want 12300", usage.CostMicros)
	}
}

func TestMergeBotTurnUsageNeverZeroesRecordedValues(t *testing.T) {
	base := botTurnUsage{Present: true, InputTokens: 100, OutputTokens: 50, CostMicros: 900}
	merged := mergeBotTurnUsage(base, botTurnUsage{Present: true})
	if merged.InputTokens != 100 || merged.OutputTokens != 50 || merged.CostMicros != 900 {
		t.Fatalf("merge clobbered recorded values: %+v", merged)
	}
	merged = mergeBotTurnUsage(base, botTurnUsage{Present: true, CachedInputTokens: 42})
	if merged.CachedInputTokens != 42 || merged.InputTokens != 100 {
		t.Fatalf("merge=%+v", merged)
	}
	if empty := mergeBotTurnUsage(botTurnUsage{}, base); !empty.Present || empty.InputTokens != 100 {
		t.Fatalf("merge into empty=%+v", empty)
	}
}

func TestClassifyBotTurnError(t *testing.T) {
	cases := []struct {
		status, errorText, want string
	}{
		{"interrupted", "", "interrupted"},
		{"failed", "私聊审批超时（30 分钟）", "approval_timeout"},
		{"failed", "host_offline_timeout: the host machine stayed offline", "host_offline_timeout"},
		{"failed", "remote_state_lost: control plane restarted", "remote_state_lost"},
		{"failed", "control plane restarted while the turn was running", "control_restart"},
		{"failed", "host unreachable: relay offline", "host_unreachable"},
		{"failed", "usage limit reached for this model", "usage_limit"},
		{"failed", "host rpc error: boom", "host_error"},
		{"failed", "provider authentication failed", "provider_error"},
		{"failed", "host workspace requires an explicit target", "config_error"},
		{"failed", "", "unknown_error"},
		{"completed", "", ""},
	}
	for _, tc := range cases {
		if got := classifyBotTurnError(tc.status, tc.errorText); got != tc.want {
			t.Errorf("classify(%q,%q)=%q, want %q", tc.status, tc.errorText, got, tc.want)
		}
	}
}

func TestWriteBotTurnUsageColumnsCoalesceSemantics(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	ctx := context.Background()
	now := time.Now().UnixMilli()
	if _, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		"usage-turn", fixture.orgID, fixture.agentID, fixture.sessionID, "usage-prompt", fixture.userID, "running", "x", now, now); err != nil {
		t.Fatal(err)
	}
	// Empty usage must leave every column NULL — never fabricated.
	if err := writeBotTurnUsageColumns(ctx, fixture.auth.db, "usage-turn", botTurnUsage{}, 0, ""); err != nil {
		t.Fatal(err)
	}
	var inputTokens any
	if err := fixture.auth.db.QueryRow(`SELECT input_tokens FROM agent_turns WHERE id='usage-turn'`).Scan(&inputTokens); err != nil {
		t.Fatal(err)
	}
	if inputTokens != nil {
		t.Fatalf("empty usage wrote tokens: %v", inputTokens)
	}
	// Real usage lands exactly once and a later empty write cannot erase it.
	real := botTurnUsage{Present: true, InputTokens: 500, OutputTokens: 60, CostMicros: 4200}
	if err := writeBotTurnUsageColumns(ctx, fixture.auth.db, "usage-turn", real, 1800, ""); err != nil {
		t.Fatal(err)
	}
	if err := writeBotTurnUsageColumns(ctx, fixture.auth.db, "usage-turn", botTurnUsage{}, 0, ""); err != nil {
		t.Fatal(err)
	}
	var tokens, output, cost, duration int64
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(input_tokens,0),COALESCE(output_tokens,0),COALESCE(cost_micros,0),COALESCE(duration_ms,0) FROM agent_turns WHERE id='usage-turn'`).Scan(&tokens, &output, &cost, &duration); err != nil {
		t.Fatal(err)
	}
	if tokens != 500 || output != 60 || cost != 4200 || duration != 1800 {
		t.Fatalf("tokens=%d output=%d cost=%d duration=%d", tokens, output, cost, duration)
	}
}

func TestHostWorkspaceTurnRecordsUsageFromHostEvents(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	fixture.fake.mu.Lock()
	fixture.fake.emitUsage = true
	fixture.fake.mu.Unlock()

	turnID := promptHostWorkspaceTurn(t, fixture, "usage-e2e-prompt", "usage hello")
	waitTurnStatus(t, fixture.server, turnID, "completed")
	var tokens, cached, output, cost int64
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(input_tokens,0),COALESCE(cached_input_tokens,0),COALESCE(output_tokens,0),COALESCE(cost_micros,0) FROM agent_turns WHERE id=?`, turnID).Scan(&tokens, &cached, &output, &cost); err != nil {
		t.Fatal(err)
	}
	if tokens != 1234 || cached != 200 || output != 56 || cost != 12300 {
		t.Fatalf("recorded usage tokens=%d cached=%d output=%d cost=%d — host-reported usage was not persisted", tokens, cached, output, cost)
	}
}

func TestHostWorkspaceTurnWithoutHostUsageStaysEmpty(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	// emitUsage is false: the host reports nothing, and the durable record
	// must stay empty — never fabricated.
	turnID := promptHostWorkspaceTurn(t, fixture, "usage-none-prompt", "no usage hello")
	waitTurnStatus(t, fixture.server, turnID, "completed")
	var inputTokens any
	if err := fixture.auth.db.QueryRow(`SELECT input_tokens FROM agent_turns WHERE id=?`, turnID).Scan(&inputTokens); err != nil {
		t.Fatal(err)
	}
	if inputTokens != nil {
		t.Fatalf("usage fabricated out of thin air: %v", inputTokens)
	}
}

func TestTerminalTurnUsageFinalizesDurationAndErrorClass(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	turnID := promptHostWorkspaceTurn(t, fixture, "usage-finalize-prompt", "finalize hello")
	waitTurnStatus(t, fixture.server, turnID, "completed")
	if err := finalizeBotTurnUsageForTerminal(context.Background(), fixture.auth.db, turnID); err != nil {
		t.Fatal(err)
	}
	var errorClass string
	var duration int64
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(error_class,''),COALESCE(duration_ms,0) FROM agent_turns WHERE id=?`, turnID).Scan(&errorClass, &duration); err != nil {
		t.Fatal(err)
	}
	if errorClass != "none" && errorClass != "" {
		t.Fatalf("clean completion error_class=%q", errorClass)
	}
	if duration <= 0 {
		t.Fatalf("terminal duration=%d, want positive", duration)
	}
}
