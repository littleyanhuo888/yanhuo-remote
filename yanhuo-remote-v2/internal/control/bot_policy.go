package control

import (
	"context"
	"database/sql"
	"math/rand"
	"os"
	"strconv"
	"strings"
)

// Bot resource, approval and usage policy (RFC v3.0 §3.6).
//
// Resource admission is enforced at inbox dispatch time inside the claiming
// transaction. Because the control plane's SQLite handle is single-connection,
// check-and-claim is fully serialized in-process and the configured concurrency
// limits are hard guarantees, not best-effort hints. Over-limit prompts are
// never dropped: they stay queued in bot_inbox with a next_retry_at and are
// admitted later when capacity frees.
//
// Limits are read from the environment on every check so tests and operators
// can tune them without restarting:
//
//	YH_BOT_MAX_CONCURRENT_TURNS_PER_ORG       default 8   (0 = unlimited)
//	YH_BOT_MAX_CONCURRENT_TURNS_PER_MACHINE   default 2   (0 = unlimited)
//	YH_BOT_PROMPT_RATE_PER_MINUTE             default 60  (0 = unlimited)
//	YH_BOT_POLICY_RETRY_MS                    default 2000 (base requeue delay)

type botResourcePolicy struct {
	MaxConcurrentPerOrg     int
	MaxConcurrentPerMachine int
	PromptRatePerMinute     int
	PolicyRetryMs           int64
}

func envPositiveInt(name string, fallback int) int {
	raw := strings.TrimSpace(os.Getenv(name))
	if raw == "" {
		return fallback
	}
	if v, err := strconv.Atoi(raw); err == nil {
		return v
	}
	return fallback
}

func loadBotResourcePolicy() botResourcePolicy {
	return botResourcePolicy{
		MaxConcurrentPerOrg:     envPositiveInt("YH_BOT_MAX_CONCURRENT_TURNS_PER_ORG", 8),
		MaxConcurrentPerMachine: envPositiveInt("YH_BOT_MAX_CONCURRENT_TURNS_PER_MACHINE", 2),
		PromptRatePerMinute:     envPositiveInt("YH_BOT_PROMPT_RATE_PER_MINUTE", 60),
		PolicyRetryMs:           envMilliseconds("YH_BOT_POLICY_RETRY_MS", 2000),
	}
}

type botResourceAdmission struct {
	admit        bool
	reason       string
	retryAfterMs int64
}

// checkBotResourceAdmissionTx evaluates the resource admission policy inside
// the claiming transaction. Running turns count against org and machine
// concurrency; turn minting in the last minute counts against the org prompt
// rate. In-flight executing inbox rows that have not minted their turn yet
// count against org concurrency as well so a dispatch burst cannot over-admit.
func (s *Server) checkBotResourceAdmissionTx(ctx context.Context, tx *sql.Tx, orgID, machineID string, now int64) botResourceAdmission {
	policy := loadBotResourcePolicy()
	retryAfter := policy.PolicyRetryMs
	if retryAfter <= 0 {
		retryAfter = 2000
	}
	// Small deterministic-ish jitter so rows requeued in the same tick do not
	// thundering-herd the admission check.
	retryAfter += rand.Int63n(retryAfter/2 + 1)
	overLimit := func(reason string) botResourceAdmission {
		return botResourceAdmission{admit: false, reason: reason, retryAfterMs: retryAfter}
	}
	if orgID == "" {
		// organization_id is NOT NULL in the schema, so this is unreachable
		// in practice; without an org the accounting dimensions cannot apply.
		return botResourceAdmission{admit: true}
	}
	if policy.MaxConcurrentPerOrg > 0 {
		var running int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM agent_turns WHERE organization_id=? AND status='running'`, orgID).Scan(&running); err != nil {
			// A failed policy read must fail closed for admission but the row
			// is retried, not dropped.
			return overLimit("resource policy read failed: " + err.Error())
		}
		// Executing inbox rows whose turn is not yet minted occupy a slot the
		// running-turn count cannot see yet. Rows whose turn already exists
		// must NOT be counted again — that would double-count one execution.
		var inflight int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM bot_inbox bi WHERE bi.organization_id=? AND bi.status=? AND NOT EXISTS (SELECT 1 FROM agent_turns at2 WHERE at2.session_id=bi.session_id AND at2.prompt_id=bi.prompt_id)`, orgID, botInboxStatusExecuting).Scan(&inflight); err == nil {
			running += inflight
		}
		if running >= policy.MaxConcurrentPerOrg {
			return overLimit("org concurrent turn limit reached")
		}
	}
	if machineID != "" && policy.MaxConcurrentPerMachine > 0 {
		var machineRunning int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM agent_turns WHERE organization_id=? AND status='running' AND execution_machine_id=?`, orgID, machineID).Scan(&machineRunning); err != nil {
			return overLimit("resource policy read failed: " + err.Error())
		}
		// In-flight executing rows whose turn is not yet minted and whose
		// explicit target names this machine. Binding/config-attributed
		// machines cannot be expressed in SQL; the residual window for those
		// is the milliseconds between claim and mint, and such rows are
		// interactive DM traffic rather than bursts.
		var machineInflight int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM bot_inbox bi WHERE bi.organization_id=? AND bi.status=? AND json_extract(bi.target_snapshot,'$.executionTarget.machineId')=? AND NOT EXISTS (SELECT 1 FROM agent_turns at3 WHERE at3.session_id=bi.session_id AND at3.prompt_id=bi.prompt_id)`, orgID, botInboxStatusExecuting, machineID).Scan(&machineInflight); err == nil {
			machineRunning += machineInflight
		}
		if machineRunning >= policy.MaxConcurrentPerMachine {
			return overLimit("machine concurrent turn limit reached")
		}
	}
	if policy.PromptRatePerMinute > 0 {
		windowStart := now - 60_000
		var recent int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM agent_turns WHERE organization_id=? AND created_at>=?`, orgID, windowStart).Scan(&recent); err != nil {
			return overLimit("resource policy read failed: " + err.Error())
		}
		if recent >= policy.PromptRatePerMinute {
			return overLimit("org prompt rate limit reached")
		}
	}
	return botResourceAdmission{admit: true}
}

// --- approval timeout policy (RFC §3.6) ---
//
// When a DM/channel approval times out, one of two policies applies:
//
//	reject_and_continue (default) — fail closed: every pending approval is
//	  rejected, and the host turn is LEFT RUNNING on the host. The agent can
//	  continue work that needs no approval, and the session stays attachable.
//	  The bot-side turn ends with the approval-timeout error.
//	cancel_turn — additionally cancel the host turn itself, destroying any
//	  in-flight work. This is the conservative cost-control option.
//
// Resolution order: per-agent bot-configs.json approvalTimeoutPolicy wins
// over providers.json defaultRuntime approvalTimeoutPolicy; when neither is
// set (or valid), the YH_BOT_APPROVAL_TIMEOUT_POLICY environment value
// applies, and otherwise the RFC default reject_and_continue. There is no
// org-level fallback — the RFC does not define one.

const (
	botApprovalTimeoutPolicyRejectAndContinue = "reject_and_continue"
	botApprovalTimeoutPolicyCancelTurn        = "cancel_turn"
)

func validBotApprovalTimeoutPolicy(value string) string {
	switch strings.TrimSpace(value) {
	case botApprovalTimeoutPolicyRejectAndContinue:
		return botApprovalTimeoutPolicyRejectAndContinue
	case botApprovalTimeoutPolicyCancelTurn:
		return botApprovalTimeoutPolicyCancelTurn
	}
	return ""
}

func resolveBotApprovalTimeoutPolicy(cfg botRuntimeConfig) string {
	if policy := validBotApprovalTimeoutPolicy(cfg.ApprovalTimeoutPolicy); policy != "" {
		return policy
	}
	if policy := validBotApprovalTimeoutPolicy(os.Getenv("YH_BOT_APPROVAL_TIMEOUT_POLICY")); policy != "" {
		return policy
	}
	return botApprovalTimeoutPolicyRejectAndContinue
}

// resolveBotApprovalTimeoutPolicyForTurn resolves the policy for the agent
// that owns a turn, without trusting caller input.
func (s *Server) resolveBotApprovalTimeoutPolicyForTurn(ctx context.Context, turnID string) string {
	var agentID string
	if err := s.auth.db.QueryRowContext(ctx, `SELECT agent_id FROM agent_turns WHERE id=?`, turnID).Scan(&agentID); err != nil {
		return botApprovalTimeoutPolicyRejectAndContinue
	}
	return resolveBotApprovalTimeoutPolicy(loadBotRuntimeConfig(agentID))
}

// --- usage / duration / error-class recording (RFC §3.6) ---
//
// Every turn records tokens (only when host/provider events actually provide
// them — never fabricated), duration, status and error class. Secrets are
// never recorded: only numeric token counts and cost micros.

type botTurnUsage struct {
	InputTokens           int64
	CachedInputTokens     int64
	CacheWriteInputTokens int64
	OutputTokens          int64
	CostMicros            int64
	Present               bool
}

// usageFromHostTurnUsage converts host chat-v3 turn usage (which is optional
// per the host protocol) into the durable recording shape. costUsd is
// converted to micros (1e6) to stay exact in integer columns.
func usageFromHostTurnUsage(raw *hostChatTurnUsage) botTurnUsage {
	if raw == nil {
		return botTurnUsage{}
	}
	usage := botTurnUsage{
		InputTokens:           int64(raw.InputTokens),
		CachedInputTokens:     int64(raw.CachedInputTokens),
		CacheWriteInputTokens: int64(raw.CacheWriteInputTokens),
		OutputTokens:          int64(raw.OutputTokens),
		Present:               true,
	}
	if raw.CostUsd > 0 {
		usage.CostMicros = int64(raw.CostUsd * 1_000_000)
	}
	return usage
}

// mergeBotTurnUsage prefers non-zero values from newer reports without ever
// zeroing out a previously recorded non-zero value.
func mergeBotTurnUsage(base, extra botTurnUsage) botTurnUsage {
	if !base.Present {
		return extra
	}
	if !extra.Present {
		return base
	}
	if base.InputTokens == 0 {
		base.InputTokens = extra.InputTokens
	}
	if base.CachedInputTokens == 0 {
		base.CachedInputTokens = extra.CachedInputTokens
	}
	if base.CacheWriteInputTokens == 0 {
		base.CacheWriteInputTokens = extra.CacheWriteInputTokens
	}
	if base.OutputTokens == 0 {
		base.OutputTokens = extra.OutputTokens
	}
	if base.CostMicros == 0 {
		base.CostMicros = extra.CostMicros
	}
	return base
}

// classifyBotTurnError derives a stable error class for a finished turn. It
// never stores the error text itself (which may mention paths or command
// lines); only the coarse class is durably recorded.
func classifyBotTurnError(status, errorText string) string {
	if status == "interrupted" {
		return "interrupted"
	}
	lower := strings.ToLower(errorText)
	if strings.TrimSpace(lower) == "" {
		if status == "failed" {
			return "unknown_error"
		}
		return ""
	}
	switch {
	case strings.Contains(lower, "审批超时") || strings.Contains(lower, "approval timed out") || strings.Contains(lower, "approval timeout"):
		return "approval_timeout"
	case strings.Contains(lower, "host_offline_timeout"):
		return "host_offline_timeout"
	case strings.Contains(lower, "remote_state_lost"):
		return "remote_state_lost"
	case strings.Contains(lower, "control plane restarted"):
		return "control_restart"
	case strings.Contains(lower, "context canceled") || strings.Contains(lower, "interrupted"):
		return "interrupted"
	case strings.Contains(lower, "approval") && strings.Contains(lower, "reject"):
		return "approval_rejected"
	case strings.Contains(lower, "usage limit") || strings.Contains(lower, "usage_limit") || strings.Contains(lower, "quota"):
		return "usage_limit"
	case strings.Contains(lower, "unreachable") || strings.Contains(lower, "offline") || strings.Contains(lower, "stream") || strings.Contains(lower, "websocket") || strings.Contains(lower, "relay"):
		return "host_unreachable"
	case strings.Contains(lower, "host rpc") || strings.Contains(lower, "host chat") || strings.Contains(lower, "host agent") || strings.Contains(lower, "host-service"):
		return "host_error"
	case strings.Contains(lower, "provider") || strings.Contains(lower, "model") || strings.Contains(lower, "openai") || strings.Contains(lower, "anthropic"):
		return "provider_error"
	case strings.Contains(lower, "config") || strings.Contains(lower, "validation") || strings.Contains(lower, "requires an explicit") || strings.Contains(lower, "does not exist"):
		return "config_error"
	case strings.Contains(lower, "not a member") || strings.Contains(lower, "forbidden") || strings.Contains(lower, "unauthorized"):
		return "permission_error"
	default:
		return "unknown_error"
	}
}

// writeBotTurnUsageColumns additively records usage, duration and error class
// onto agent_turns. Every column write is COALESCE-guarded: existing non-NULL
// values are never overwritten, so repeated calls (live path + reconciler
// backstop) are idempotent, and absent data is never fabricated.
func writeBotTurnUsageColumns(ctx context.Context, db *sql.DB, turnID string, usage botTurnUsage, durationMs int64, errorClass string) error {
	var inputTokens, cachedTokens, cacheWriteTokens, outputTokens, costMicros, duration any
	if usage.Present {
		inputTokens = usage.InputTokens
		cachedTokens = usage.CachedInputTokens
		if usage.CacheWriteInputTokens != 0 {
			cacheWriteTokens = usage.CacheWriteInputTokens
		}
		outputTokens = usage.OutputTokens
		if usage.CostMicros != 0 {
			costMicros = usage.CostMicros
		}
	}
	if durationMs > 0 {
		duration = durationMs
	}
	var class any
	if errorClass != "" {
		class = errorClass
	}
	_, err := db.ExecContext(ctx, `UPDATE agent_turns SET
		input_tokens=COALESCE(input_tokens,?),
		cached_input_tokens=COALESCE(cached_input_tokens,?),
		cache_write_input_tokens=COALESCE(cache_write_input_tokens,?),
		output_tokens=COALESCE(output_tokens,?),
		cost_micros=COALESCE(cost_micros,?),
		duration_ms=COALESCE(duration_ms,?),
		error_class=COALESCE(error_class,?)
		WHERE id=?`,
		inputTokens, cachedTokens, cacheWriteTokens, outputTokens, costMicros, duration, class, turnID)
	return err
}

// finalizeBotTurnUsageForTerminal writes duration and error class for a turn
// that reached a terminal state, derived purely from its durable row. It is
// safe to call repeatedly and never fabricates token usage. A clean
// completion records error_class "none" so the backfill scan can tell
// "classified, no error" apart from "never classified" without reprocessing
// every successful turn on every tick.
func finalizeBotTurnUsageForTerminal(ctx context.Context, db *sql.DB, turnID string) error {
	var status, errorText string
	var created, finished sql.NullInt64
	err := db.QueryRowContext(ctx, `SELECT status,COALESCE(error,''),created_at,finished_at FROM agent_turns WHERE id=?`, turnID).Scan(&status, &errorText, &created, &finished)
	if err != nil {
		return err
	}
	var duration int64
	if created.Valid && finished.Valid && finished.Int64 > created.Int64 {
		duration = finished.Int64 - created.Int64
	}
	errorClass := classifyBotTurnError(status, errorText)
	if errorClass == "" {
		errorClass = "none"
	}
	return writeBotTurnUsageColumns(ctx, db, turnID, botTurnUsage{}, duration, errorClass)
}
