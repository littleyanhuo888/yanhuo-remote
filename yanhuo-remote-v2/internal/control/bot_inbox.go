package control

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

// Durable bot_inbox (RFC v3.0 §3.4).
//
// The inbox is the durable write-ahead log for side-effecting bot prompts.
// The ordering invariant is strict: the inbox row is atomically inserted
// BEFORE any side effect (channel placeholder message, host prompt, LLM tool
// loop) may be produced. A duplicate prompt_id never re-executes — the
// original row/turn is returned instead. Rows that cannot be dispatched are
// retried with exponential backoff and eventually dead-lettered; dead letters
// stay queryable and can be manually replayed. Replay resets the dispatch
// state but preserves the audit history of prior attempts.
//
// Status state machine:
//
//	pending     — freshly inserted or retry-scheduled after a failed dispatch.
//	              next_retry_at NULL means dispatchable immediately.
//	queued      — held back by the resource policy (over-limit). Never dropped.
//	executing   — claimed by a dispatcher; the agent_turns handoff is in
//	              flight or completed. The reconciler mirrors the linked turn.
//	completed   — terminal mirror of the linked turn.
//	failed      — terminal mirror of the linked turn.
//	interrupted — terminal mirror of the linked turn.
//	dead        — dispatch attempts exhausted or permanent pre-side-effect
//	              error. Queryable and manually replayable.
const (
	botInboxStatusPending     = "pending"
	botInboxStatusQueued      = "queued"
	botInboxStatusExecuting   = "executing"
	botInboxStatusCompleted   = "completed"
	botInboxStatusFailed      = "failed"
	botInboxStatusInterrupted = "interrupted"
	botInboxStatusDead        = "dead"
)

func botInboxTerminalStatus(status string) bool {
	switch status {
	case botInboxStatusCompleted, botInboxStatusFailed, botInboxStatusInterrupted, botInboxStatusDead:
		return true
	}
	return false
}

// migrateBotInbox creates the durable bot_inbox table exactly per RFC §3.4
// plus two additive audit columns (history, replay_count). It is idempotent
// and safe to run on existing databases. The lead wires this into auth.go's
// migrate() with a single call:  if err := migrateBotInbox(ctx, s.db); err != nil { return err }
func migrateBotInbox(ctx context.Context, db *sql.DB) error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS bot_inbox(
			prompt_id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL,
			agent_id TEXT NOT NULL,
			session_id TEXT NOT NULL,
			user_id TEXT,
			channel_id TEXT,
			message_id TEXT,
			text TEXT NOT NULL,
			target_snapshot TEXT NOT NULL,
			status TEXT NOT NULL,
			attempts INTEGER NOT NULL DEFAULT 0,
			next_retry_at INTEGER,
			dead_letter_reason TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			started_at INTEGER,
			finished_at INTEGER
		)`,
		`CREATE INDEX IF NOT EXISTS idx_bot_inbox_status_retry ON bot_inbox(status,next_retry_at)`,
		`CREATE INDEX IF NOT EXISTS idx_bot_inbox_org_agent ON bot_inbox(organization_id,agent_id,created_at)`,
	}
	for _, stmt := range stmts {
		if _, err := db.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	// Additive audit columns beyond the RFC baseline. history is a JSON array
	// of audit entries (dispatch attempts, failures, dead-lettering, replays);
	// replay_count counts manual replays. Both are idempotent ALTERs.
	return ensureBotInboxColumns(ctx, db, map[string]string{
		"history":      "TEXT",
		"replay_count": "INTEGER NOT NULL DEFAULT 0",
	})
}

// migrateBotTurnUsageColumns additively extends agent_turns with usage,
// duration and error-classification columns (RFC §3.6 + Wave-0 audit anomaly:
// agent_turns lacked token/cost columns). Every column stays NULL unless real
// data exists — usage is recorded only when host/provider events actually
// provide it, never fabricated. host_offline_since backs the restart
// reconciler's crash-safe offline grace tracking. The lead wires this into
// auth.go's migrate() with:  if err := migrateBotTurnUsageColumns(ctx, s.db); err != nil { return err }
func migrateBotTurnUsageColumns(ctx context.Context, db *sql.DB) error {
	return ensureBotInboxColumns(ctx, db, map[string]string{
		"input_tokens":             "INTEGER",
		"cached_input_tokens":      "INTEGER",
		"cache_write_input_tokens": "INTEGER",
		"output_tokens":            "INTEGER",
		"cost_micros":              "INTEGER",
		"duration_ms":              "INTEGER",
		"error_class":              "TEXT",
		"host_offline_since":       "INTEGER",
	}, "agent_turns")
}

func ensureBotInboxColumns(ctx context.Context, db *sql.DB, required map[string]string, table ...string) error {
	tableName := "bot_inbox"
	if len(table) > 0 && table[0] != "" {
		tableName = table[0]
	}
	rows, err := db.QueryContext(ctx, `PRAGMA table_info(`+tableName+`)`)
	if err != nil {
		return err
	}
	existing := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull int
		var defaultValue any
		var pk int
		if err := rows.Scan(&cid, &name, &typ, &notNull, &defaultValue, &pk); err != nil {
			rows.Close()
			return err
		}
		existing[name] = true
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	for name, columnType := range required {
		if existing[name] {
			continue
		}
		if _, err := db.ExecContext(ctx, `ALTER TABLE `+tableName+` ADD COLUMN `+name+` `+columnType); err != nil {
			return err
		}
	}
	return nil
}

// botInboxTargetSnapshot is the frozen execution context of one inbox row.
// It carries everything the reconciler needs to re-dispatch the prompt after
// a control-plane restart without any in-memory assumptions.
type botInboxTargetSnapshot struct {
	ExecutionTarget  *botExecutionTarget `json:"executionTarget,omitempty"`
	ChatSessionID    string              `json:"chatSessionId,omitempty"`
	ThreadRootID     *string             `json:"threadRootId,omitempty"`
	TriggerMessageID string              `json:"triggerMessageId,omitempty"`
	FromChannel      bool                `json:"fromChannel,omitempty"`
}

type botInboxRow struct {
	PromptID         string
	OrganizationID   string
	AgentID          string
	SessionID        string
	UserID           string
	ChannelID        string
	MessageID        string
	Text             string
	TargetSnapshot   string
	Status           string
	Attempts         int
	NextRetryAt      *int64
	DeadLetterReason *string
	CreatedAt        int64
	UpdatedAt        int64
	StartedAt        *int64
	FinishedAt       *int64
	History          string
	ReplayCount      int
}

func (row *botInboxRow) snapshot() (*botInboxTargetSnapshot, error) {
	snap := &botInboxTargetSnapshot{}
	if strings.TrimSpace(row.TargetSnapshot) == "" {
		return snap, nil
	}
	if err := json.Unmarshal([]byte(row.TargetSnapshot), snap); err != nil {
		return nil, fmt.Errorf("decode bot_inbox target snapshot for %s: %w", row.PromptID, err)
	}
	return snap, nil
}

func encodeBotInboxSnapshot(snap *botInboxTargetSnapshot) string {
	if snap == nil {
		return "{}"
	}
	data, err := json.Marshal(snap)
	if err != nil {
		return "{}"
	}
	return string(data)
}

func scanBotInboxRow(scanner interface{ Scan(...any) error }) (*botInboxRow, error) {
	var row botInboxRow
	var userID, channelID, messageID, deadReason, history sql.NullString
	var nextRetry, started, finished sql.NullInt64
	var replayCount sql.NullInt64
	err := scanner.Scan(
		&row.PromptID, &row.OrganizationID, &row.AgentID, &row.SessionID,
		&userID, &channelID, &messageID, &row.Text, &row.TargetSnapshot,
		&row.Status, &row.Attempts, &nextRetry, &deadReason,
		&row.CreatedAt, &row.UpdatedAt, &started, &finished, &history, &replayCount,
	)
	if err != nil {
		return nil, err
	}
	row.UserID = userID.String
	row.ChannelID = channelID.String
	row.MessageID = messageID.String
	if deadReason.Valid {
		row.DeadLetterReason = &deadReason.String
	}
	if nextRetry.Valid {
		v := nextRetry.Int64
		row.NextRetryAt = &v
	}
	if started.Valid {
		v := started.Int64
		row.StartedAt = &v
	}
	if finished.Valid {
		v := finished.Int64
		row.FinishedAt = &v
	}
	row.History = history.String
	if replayCount.Valid {
		row.ReplayCount = int(replayCount.Int64)
	}
	return &row, nil
}

const botInboxSelect = `SELECT prompt_id,organization_id,agent_id,session_id,COALESCE(user_id,''),COALESCE(channel_id,''),COALESCE(message_id,''),text,target_snapshot,status,attempts,next_retry_at,dead_letter_reason,created_at,updated_at,started_at,finished_at,COALESCE(history,''),replay_count FROM bot_inbox`

func getBotInboxRow(ctx context.Context, db *sql.DB, promptID string) (*botInboxRow, error) {
	row, err := scanBotInboxRow(db.QueryRowContext(ctx, botInboxSelect+` WHERE prompt_id=?`, promptID))
	if err == sql.ErrNoRows {
		return nil, nil
	}
	return row, err
}

// insertBotInboxRow atomically inserts the inbox row. It returns created=false
// (with the pre-existing row loaded) when the prompt_id already exists — the
// caller must then NEVER re-execute, only report the original row/turn.
func insertBotInboxRow(ctx context.Context, db *sql.DB, row *botInboxRow) (created bool, existing *botInboxRow, err error) {
	now := nowMillis()
	if row.CreatedAt == 0 {
		row.CreatedAt = now
	}
	if row.UpdatedAt == 0 {
		row.UpdatedAt = row.CreatedAt
	}
	if row.Status == "" {
		row.Status = botInboxStatusPending
	}
	if row.TargetSnapshot == "" {
		row.TargetSnapshot = "{}"
	}
	_, err = db.ExecContext(ctx, `INSERT INTO bot_inbox(prompt_id,organization_id,agent_id,session_id,user_id,channel_id,message_id,text,target_snapshot,status,attempts,next_retry_at,dead_letter_reason,created_at,updated_at,started_at,finished_at,history,replay_count) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		row.PromptID, row.OrganizationID, row.AgentID, row.SessionID,
		nullableStringValue(row.UserID), nullableStringValue(row.ChannelID), nullableStringValue(row.MessageID),
		row.Text, row.TargetSnapshot, row.Status, row.Attempts, nil, nil,
		row.CreatedAt, row.UpdatedAt, nil, nil, nullableStringValue(row.History), row.ReplayCount,
	)
	if err == nil {
		return true, row, nil
	}
	if !isSQLiteConstraintError(err) {
		return false, nil, err
	}
	loaded, loadErr := getBotInboxRow(ctx, db, row.PromptID)
	if loadErr != nil {
		return false, nil, loadErr
	}
	if loaded == nil {
		return false, nil, err
	}
	return false, loaded, nil
}

func isSQLiteConstraintError(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "constraint") || strings.Contains(msg, "UNIQUE") || strings.Contains(msg, "PRIMARY KEY")
}

// --- retry backoff (RFC §3.4: base 2s, x2 up to 5min cap + jitter) ---

func envMilliseconds(name string, fallback int64) int64 {
	raw := strings.TrimSpace(os.Getenv(name))
	if raw == "" {
		return fallback
	}
	if d, err := time.ParseDuration(raw); err == nil && d > 0 {
		return d.Milliseconds()
	}
	if v, err := strconv.ParseInt(raw, 10, 64); err == nil && v > 0 {
		return v
	}
	return fallback
}

func botInboxBackoffBaseMs() int64 { return envMilliseconds("YH_BOT_INBOX_BACKOFF_BASE_MS", 2000) }
func botInboxBackoffCapMs() int64  { return envMilliseconds("YH_BOT_INBOX_BACKOFF_CAP_MS", 300000) }

func botInboxMaxAttempts() int {
	raw := strings.TrimSpace(os.Getenv("YH_BOT_INBOX_MAX_ATTEMPTS"))
	if raw == "" {
		return 8
	}
	if v, err := strconv.Atoi(raw); err == nil && v > 0 {
		return v
	}
	return 8
}

// botInboxRetryDelay computes the exponential backoff for the given attempt
// count (1-based): base*2^(attempt-1), capped, plus up to 25% jitter. The
// jitter is deterministic-safe: math/rand is fine here (not a secret).
func botInboxRetryDelay(attempts int) time.Duration {
	if attempts < 1 {
		attempts = 1
	}
	base := botInboxBackoffBaseMs()
	cap := botInboxBackoffCapMs()
	delay := base
	for i := 1; i < attempts; i++ {
		delay *= 2
		if delay >= cap {
			delay = cap
			break
		}
	}
	if delay > cap {
		delay = cap
	}
	jitter := int64(0)
	if delay > 0 {
		jitter = rand.Int63n(delay/4 + 1)
	}
	return time.Duration(delay+jitter) * time.Millisecond
}

// --- audit history ---

type botInboxHistoryEntry struct {
	At     int64  `json:"at"`
	Event  string `json:"event"`
	Detail string `json:"detail,omitempty"`
}

const botInboxHistoryLimit = 64

func appendBotInboxHistory(raw string, event, detail string, at int64) string {
	entries := []botInboxHistoryEntry{}
	if strings.TrimSpace(raw) != "" {
		_ = json.Unmarshal([]byte(raw), &entries)
	}
	entries = append(entries, botInboxHistoryEntry{At: at, Event: event, Detail: detail})
	if len(entries) > botInboxHistoryLimit {
		entries = entries[len(entries)-botInboxHistoryLimit:]
	}
	data, err := json.Marshal(entries)
	if err != nil {
		return raw
	}
	return string(data)
}

// --- dead letter query & replay ---

func listBotInboxRows(ctx context.Context, db *sql.DB, where string, args ...any) ([]*botInboxRow, error) {
	query := botInboxSelect
	if where != "" {
		query += ` WHERE ` + where
	}
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*botInboxRow{}
	for rows.Next() {
		row, err := scanBotInboxRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

// ListBotInboxDeadLetters returns dead-lettered inbox rows, newest first.
// orgID optionally scopes the query; empty means all organizations (used by
// internal tooling — API exposure must scope by caller membership).
func (s *Server) ListBotInboxDeadLetters(ctx context.Context, orgID string, limit int) ([]*botInboxRow, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	if orgID == "" {
		return listBotInboxRows(ctx, s.auth.db, `status=? ORDER BY updated_at DESC LIMIT ?`, botInboxStatusDead, limit)
	}
	return listBotInboxRows(ctx, s.auth.db, `status=? AND organization_id=? ORDER BY updated_at DESC LIMIT ?`, botInboxStatusDead, orgID, limit)
}

// ListBotInboxRows exposes inbox rows for one session/agent, newest first.
func (s *Server) ListBotInboxRows(ctx context.Context, orgID, agentID string, limit int) ([]*botInboxRow, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	if agentID != "" {
		return listBotInboxRows(ctx, s.auth.db, `organization_id=? AND agent_id=? ORDER BY created_at DESC LIMIT ?`, orgID, agentID, limit)
	}
	return listBotInboxRows(ctx, s.auth.db, `organization_id=? ORDER BY created_at DESC LIMIT ?`, orgID, limit)
}

// ReplayBotInboxDeadLetter manually replays a dead-lettered prompt. Per RFC
// §3.4 the dispatch state resets to pending so the reconciler/fast path can
// execute it again, but the audit attempts counter and history are preserved
// — replay is a deliberate manual retry, not an amnesia button: a row that
// exhausted its attempts budget gets exactly one shot per replay, and every
// prior attempt stays visible in the durable record. Replaying a row whose
// prompt already minted a live (non-terminal) turn is refused: re-execution
// would duplicate side effects. A replayed row whose earlier turn is terminal
// is also refused, because the agent_turns (session_id,prompt_id) dedupe
// would silently swallow the re-execution — the honest answer is to send a
// new prompt instead.
func (s *Server) ReplayBotInboxDeadLetter(ctx context.Context, promptID string) (*botInboxRow, error) {
	row, err := getBotInboxRow(ctx, s.auth.db, promptID)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, newTRPCError("NOT_FOUND", "bot inbox row not found", 404)
	}
	if row.Status != botInboxStatusDead {
		return nil, newTRPCError("CONFLICT", fmt.Sprintf("bot inbox row %s is %q, not dead; only dead letters can be replayed", promptID, row.Status), 409)
	}
	var turnStatus string
	turnErr := s.auth.db.QueryRowContext(ctx, `SELECT status FROM agent_turns WHERE session_id=? AND prompt_id=?`, row.SessionID, promptID).Scan(&turnStatus)
	if turnErr != nil && !errors.Is(turnErr, sql.ErrNoRows) {
		// A failed lookup must not silently pass as "no turn exists": replaying
		// on a guess risks exactly the duplicate-side-effect class the inbox
		// exists to prevent. Fail the replay and let the operator retry.
		return nil, turnErr
	}
	if turnErr == nil {
		if turnStatus == "queued" || turnStatus == "running" {
			return nil, newTRPCError("CONFLICT", fmt.Sprintf("prompt %s already has a live turn in state %q; refusing to duplicate side effects", promptID, turnStatus), 409)
		}
		return nil, newTRPCError("CONFLICT", fmt.Sprintf("prompt %s already executed as a %s turn; send a new prompt instead of replaying", promptID, turnStatus), 409)
	}
	now := nowMillis()
	history := appendBotInboxHistory(row.History, "replay", fmt.Sprintf("manual replay #%d after dead letter (attempts=%d, reason=%q)", row.ReplayCount+1, row.Attempts, nullStringDeref(row.DeadLetterReason)), now)
	result, err := s.auth.db.ExecContext(ctx, `UPDATE bot_inbox SET status=?,next_retry_at=NULL,dead_letter_reason=NULL,finished_at=NULL,started_at=NULL,replay_count=replay_count+1,updated_at=?,history=? WHERE prompt_id=? AND status=?`,
		botInboxStatusPending, now, history, promptID, botInboxStatusDead)
	if err != nil {
		return nil, err
	}
	if affected, rowsErr := result.RowsAffected(); rowsErr != nil || affected == 0 {
		return nil, newTRPCError("CONFLICT", "bot inbox row changed concurrently; retry the replay", 409)
	}
	return getBotInboxRow(ctx, s.auth.db, promptID)
}

func nullStringDeref(v *string) string {
	if v == nil {
		return ""
	}
	return *v
}

// --- dispatch pipeline ---

type botInboxDispatchOutcome string

const (
	botInboxDispatchExecuted  botInboxDispatchOutcome = "executed"
	botInboxDispatchDuplicate botInboxDispatchOutcome = "duplicate"
	botInboxDispatchOverLimit botInboxDispatchOutcome = "over_limit"
	botInboxDispatchRetry     botInboxDispatchOutcome = "retry_scheduled"
	botInboxDispatchDead      botInboxDispatchOutcome = "dead"
	botInboxDispatchLostClaim botInboxDispatchOutcome = "lost_claim"
	botInboxDispatchNotReady  botInboxDispatchOutcome = "not_ready"
)

type botInboxDispatchResult struct {
	Outcome    botInboxDispatchOutcome
	PromptID   string
	Response   map[string]any
	Err        error
	RetryAfter time.Duration
}

// classifyBotDispatchError splits pre-side-effect handoff failures into
// permanent (dead-letter immediately: validation, authorization, missing
// objects — retrying cannot help) and retryable (infrastructure: relay,
// database, transient host reachability).
func classifyBotDispatchError(err error) (permanent bool, reason string) {
	if err == nil {
		return false, ""
	}
	var procedureError *trpcProcedureError
	if errors.As(err, &procedureError) {
		switch procedureError.code {
		case "BAD_REQUEST", "FORBIDDEN", "NOT_FOUND", "UNAUTHORIZED", "CONFLICT":
			return true, procedureError.code + ": " + procedureError.message
		}
		return false, procedureError.code + ": " + procedureError.message
	}
	return false, err.Error()
}

// claimBotInboxForDispatch atomically claims a due pending/queued inbox row
// for dispatch, enforcing the resource admission policy inside the same
// transaction. Because the control plane's SQLite handle is single-connection,
// the check-and-claim sequence is fully serialized across in-process
// dispatchers, so concurrent admission cannot exceed the configured limits.
// Over-limit rows are never dropped: they transition to queued with a fresh
// next_retry_at and zero attempts spent (nothing was executed).
func (s *Server) claimBotInboxForDispatch(ctx context.Context, promptID string, now int64) (claimed bool, overLimit bool, row *botInboxRow, err error) {
	// The machine scope must be resolved BEFORE opening the transaction:
	// the control plane's SQLite handle is single-connection, so querying
	// the database through the db handle while the claim tx holds that
	// connection would deadlock. The resolution is a best-effort hint; a
	// binding changing in the microseconds before the tx opens merely
	// attributes the admission check to the previous machine.
	preRow, preErr := getBotInboxRow(ctx, s.auth.db, promptID)
	if preErr != nil {
		return false, false, nil, preErr
	}
	if preRow == nil || (preRow.Status != botInboxStatusPending && preRow.Status != botInboxStatusQueued) {
		return false, false, nil, nil
	}
	machine := s.botInboxMachineScope(ctx, preRow)
	tx, err := s.auth.db.BeginTx(ctx, nil)
	if err != nil {
		return false, false, nil, err
	}
	defer tx.Rollback()
	var status string
	var nextRetry sql.NullInt64
	err = tx.QueryRowContext(ctx, `SELECT status,next_retry_at FROM bot_inbox WHERE prompt_id=?`, promptID).Scan(&status, &nextRetry)
	if err == sql.ErrNoRows {
		return false, false, nil, nil
	}
	if err != nil {
		return false, false, nil, err
	}
	if status != botInboxStatusPending && status != botInboxStatusQueued {
		return false, false, nil, nil
	}
	if nextRetry.Valid && nextRetry.Int64 > now {
		return false, false, nil, nil
	}
	// Resource admission: load the snapshot to determine the machine scope.
	fullRow, rowErr := scanBotInboxRow(tx.QueryRowContext(ctx, botInboxSelect+` WHERE prompt_id=?`, promptID))
	if rowErr != nil {
		return false, false, nil, rowErr
	}
	admission := s.checkBotResourceAdmissionTx(ctx, tx, fullRow.OrganizationID, machine, now)
	if !admission.admit {
		retryAt := now + admission.retryAfterMs
		if _, uerr := tx.ExecContext(ctx, `UPDATE bot_inbox SET status=?,next_retry_at=?,updated_at=? WHERE prompt_id=? AND status IN (?,?)`,
			botInboxStatusQueued, retryAt, now, promptID, botInboxStatusPending, botInboxStatusQueued); uerr != nil {
			return false, false, nil, uerr
		}
		if err := tx.Commit(); err != nil {
			return false, false, nil, err
		}
		updated, rerr := getBotInboxRow(ctx, s.auth.db, promptID)
		if rerr != nil || updated == nil {
			// The re-read is freshness, not truth: the committed mutation is
			// deterministic, so a transient read failure falls back to the
			// exact post-state instead of dropping the row on the floor.
			updated = fullRow
			updated.Status = botInboxStatusQueued
			updated.NextRetryAt = &retryAt
			updated.UpdatedAt = now
		}
		return false, true, updated, nil
	}
	result, uerr := tx.ExecContext(ctx, `UPDATE bot_inbox SET status=?,attempts=attempts+1,started_at=COALESCE(started_at,?),next_retry_at=NULL,updated_at=? WHERE prompt_id=? AND status IN (?,?)`,
		botInboxStatusExecuting, now, now, promptID, botInboxStatusPending, botInboxStatusQueued)
	if uerr != nil {
		return false, false, nil, uerr
	}
	if affected, rowsErr := result.RowsAffected(); rowsErr != nil || affected == 0 {
		return false, false, nil, nil
	}
	history := appendBotInboxHistory(fullRow.History, "dispatch_attempt", fmt.Sprintf("attempt %d", fullRow.Attempts+1), now)
	if _, uerr := tx.ExecContext(ctx, `UPDATE bot_inbox SET history=? WHERE prompt_id=?`, history, promptID); uerr != nil {
		return false, false, nil, uerr
	}
	if err := tx.Commit(); err != nil {
		return false, false, nil, err
	}
	updated, rerr := getBotInboxRow(ctx, s.auth.db, promptID)
	if rerr != nil || updated == nil {
		// Same deterministic fallback: the claim either committed exactly this
		// state or nothing at all — never return claimed=true with a nil row,
		// which used to burn an attempt and strand the row for the claim grace.
		updated = fullRow
		updated.Status = botInboxStatusExecuting
		updated.Attempts = fullRow.Attempts + 1
		updated.UpdatedAt = now
		updated.History = history
		if updated.StartedAt == nil {
			startedAt := now
			updated.StartedAt = &startedAt
		}
	}
	return true, false, updated, nil
}

// botInboxMachineScope determines the machine a prompt will execute on, for
// per-machine concurrency admission. It mirrors the executor's own resolution
// order — explicit per-message target, then the session's durable host
// binding, then the agent's configured runtime target — because
// agent_turns.execution_machine_id is seeded by exactly that chain. Only
// host-workspace executions carry a machine identity there; local/ssh turns
// store no execution_machine_id, so they return "" and per-machine admission
// simply does not apply to them (org-level admission always does). Returning
// "" instead of a wrong pseudo-machine is deliberate: mis-attribution would
// throttle unrelated prompts against each other.
func (s *Server) botInboxMachineScope(ctx context.Context, row *botInboxRow) string {
	if row == nil {
		return ""
	}
	var target *botExecutionTarget
	if snap, err := row.snapshot(); err == nil && snap != nil && snap.ExecutionTarget != nil {
		candidate := *snap.ExecutionTarget
		if strings.TrimSpace(candidate.MachineID) != "" && strings.TrimSpace(candidate.WorkspaceID) != "" {
			target = &candidate
		}
	}
	if target == nil {
		if binding, ok := s.loadBotSessionHostBinding(ctx, row.SessionID); ok {
			if strings.TrimSpace(binding.MachineID) != "" && strings.TrimSpace(binding.WorkspaceID) != "" {
				bound := binding.executionTarget()
				target = &bound
			}
		}
	}
	if target == nil {
		if cfg := loadBotRuntimeConfig(row.AgentID); cfg.Target != nil {
			candidate := *cfg.Target
			if candidate.Kind == botExecutionTargetHostWorkspace && strings.TrimSpace(candidate.MachineID) != "" {
				target = &candidate
			}
		}
	}
	if target == nil {
		return ""
	}
	if target.Kind == botExecutionTargetHostWorkspace || strings.TrimSpace(target.MachineID) != "" {
		return strings.TrimSpace(target.MachineID)
	}
	return ""
}

// dispatchBotInboxRow claims one inbox row and hands it to the agent_turns →
// host execution pipeline. The handoff itself (promptAgentSessionInThread)
// mints the durable agent_turn and spawns the in-process runner exactly as
// before; the inbox row stays executing while the reconciler mirrors the
// linked turn to its terminal state. Errors before the mint are classified:
// permanent errors dead-letter immediately, retryable errors requeue with
// exponential backoff until maxAttempts, never losing the message.
func (s *Server) dispatchBotInboxRow(ctx context.Context, promptID string) botInboxDispatchResult {
	now := nowMillis()
	claimed, overLimit, row, err := s.claimBotInboxForDispatch(ctx, promptID, now)
	if err != nil {
		return botInboxDispatchResult{Outcome: botInboxDispatchRetry, PromptID: promptID, Err: err}
	}
	if row == nil {
		return botInboxDispatchResult{Outcome: botInboxDispatchNotReady, PromptID: promptID}
	}
	if overLimit {
		retry := time.Duration(0)
		if row.NextRetryAt != nil {
			retry = time.Duration(*row.NextRetryAt-now) * time.Millisecond
		}
		return botInboxDispatchResult{Outcome: botInboxDispatchOverLimit, PromptID: promptID, RetryAfter: retry}
	}
	if !claimed {
		return botInboxDispatchResult{Outcome: botInboxDispatchLostClaim, PromptID: promptID}
	}
	return s.executeClaimedBotInboxRow(ctx, row)
}

func (s *Server) executeClaimedBotInboxRow(ctx context.Context, row *botInboxRow) botInboxDispatchResult {
	snap, snapErr := row.snapshot()
	if snapErr != nil {
		s.failBotInboxDispatch(context.WithoutCancel(ctx), row, true, "undecodable target snapshot: "+snapErr.Error())
		return botInboxDispatchResult{Outcome: botInboxDispatchDead, PromptID: row.PromptID, Err: snapErr}
	}
	userID := row.UserID
	if userID == "" {
		// Rows without an acting user cannot execute: nothing can mint the
		// host JWT. This is a permanent invariant violation, not transient.
		err := errors.New("bot inbox row has no acting user")
		s.failBotInboxDispatch(context.WithoutCancel(ctx), row, true, err.Error())
		return botInboxDispatchResult{Outcome: botInboxDispatchDead, PromptID: row.PromptID, Err: err}
	}
	var threadRoot *string
	if snap != nil {
		threadRoot = snap.ThreadRootID
	}
	chatSessionID := ""
	triggerMessageID := ""
	var target *botExecutionTarget
	if snap != nil {
		chatSessionID = snap.ChatSessionID
		triggerMessageID = snap.TriggerMessageID
		target = snap.ExecutionTarget
	}
	response, err := s.promptAgentSessionInThread(ctx, userID, row.SessionID, row.PromptID, row.Text, target, chatSessionID, threadRoot, triggerMessageID)
	if err == nil {
		outcome := botInboxDispatchExecuted
		if dedup, _ := response["deduplicated"].(bool); dedup {
			outcome = botInboxDispatchDuplicate
		}
		if response == nil {
			response = map[string]any{}
		}
		return botInboxDispatchResult{Outcome: outcome, PromptID: row.PromptID, Response: response}
	}
	permanent, reason := classifyBotDispatchError(err)
	dead := s.failBotInboxDispatch(context.WithoutCancel(ctx), row, permanent, reason)
	if dead {
		return botInboxDispatchResult{Outcome: botInboxDispatchDead, PromptID: row.PromptID, Err: err}
	}
	return botInboxDispatchResult{Outcome: botInboxDispatchRetry, PromptID: row.PromptID, Err: err, RetryAfter: botInboxRetryDelay(row.Attempts)}
}

// failBotInboxDispatch records a failed pre-side-effect dispatch attempt and
// reports whether the row dead-lettered. Retryable failures go back to
// pending with exponential backoff; once the attempts budget is spent (or
// the error is permanent) the row dead-letters with a queryable reason.
// Either way the message is never silently dropped.
func (s *Server) failBotInboxDispatch(ctx context.Context, row *botInboxRow, permanent bool, reason string) (dead bool) {
	now := nowMillis()
	maxAttempts := botInboxMaxAttempts()
	// Re-read the current history so the dispatch_attempt entry written by
	// the claiming transaction is not clobbered.
	baseHistory := row.History
	if fresh, err := getBotInboxRow(ctx, s.auth.db, row.PromptID); err == nil && fresh != nil {
		baseHistory = fresh.History
	}
	history := appendBotInboxHistory(baseHistory, "dispatch_failed", reason, now)
	if permanent || row.Attempts >= maxAttempts {
		deadReason := reason
		if !permanent {
			deadReason = fmt.Sprintf("exhausted %d dispatch attempts: %s", row.Attempts, reason)
		}
		history = appendBotInboxHistory(history, "dead_letter", deadReason, now)
		_, err := s.auth.db.ExecContext(ctx, `UPDATE bot_inbox SET status=?,dead_letter_reason=?,next_retry_at=NULL,finished_at=?,updated_at=?,history=? WHERE prompt_id=? AND status=?`,
			botInboxStatusDead, deadReason, now, now, history, row.PromptID, botInboxStatusExecuting)
		if err != nil {
			logRequest("bot inbox %s dead-letter update failed: %v", row.PromptID, err)
		}
		return true
	}
	delay := botInboxRetryDelay(row.Attempts)
	retryAt := now + delay.Milliseconds()
	history = appendBotInboxHistory(history, "retry_scheduled", fmt.Sprintf("attempt %d of %d; retry in %s", row.Attempts, maxAttempts, delay), now)
	_, err := s.auth.db.ExecContext(ctx, `UPDATE bot_inbox SET status=?,next_retry_at=?,updated_at=?,history=? WHERE prompt_id=? AND status=?`,
		botInboxStatusPending, retryAt, now, history, row.PromptID, botInboxStatusExecuting)
	if err != nil {
		logRequest("bot inbox %s retry update failed: %v", row.PromptID, err)
	}
	return false
}

// promptAgentSessionInThreadDurable is the drop-in durable replacement for
// promptAgentSessionInThread: identical signature and response shape, but the
// prompt passes through the durable bot_inbox write ordering (RFC §3.4)
// before any side effect. Lead wiring: every caller of
// promptAgentSessionInThread / promptAgentSessionWithTarget /
// promptAgentSessionOnHostSession outside bot_inbound_commands.go (currently
// trpc.go's agent.prompt cases) should call this instead, so no prompt path
// bypasses the inbox.
func (s *Server) promptAgentSessionInThreadDurable(ctx context.Context, userID, sessionID, promptID, text string, workspaceTarget *botExecutionTarget, hostChatSessionID string, threadRootID *string, triggerMessageIDs ...string) (map[string]any, error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return nil, newTRPCError("BAD_REQUEST", "text is required", 400)
	}
	session, err := s.sessionForUser(ctx, userID, sessionID)
	if err != nil {
		return nil, err
	}
	triggerMessageID := ""
	if len(triggerMessageIDs) > 0 {
		triggerMessageID = triggerMessageIDs[0]
	}
	return s.submitBotInboxPrompt(ctx, userID, session, promptID, text, workspaceTarget, hostChatSessionID, threadRootID, triggerMessageID, false)
}

// submitBotInboxPrompt is the interception point for every side-effecting bot
// prompt (RFC §3.4 write ordering). It atomically inserts the durable inbox
// row BEFORE any side effect can happen, then attempts the fast-path dispatch
// synchronously so the common case behaves exactly like the pre-inbox
// pipeline. Duplicates return the original row/turn without re-executing.
// Over-limit admissions stay queued in the inbox (never dropped) and the
// reconciler dispatches them when capacity frees.
func (s *Server) submitBotInboxPrompt(ctx context.Context, userID string, session *agentSessionRow, promptID, text string, target *botExecutionTarget, chatSessionID string, threadRootID *string, triggerMessageID string, fromChannel bool) (map[string]any, error) {
	if s.Draining() {
		return nil, newTRPCError("SERVICE_UNAVAILABLE", "server is draining; new bot prompts are not accepted", 503)
	}
	promptID = strings.TrimSpace(promptID)
	if promptID == "" {
		promptID = uuid.NewString()
	}
	snap := &botInboxTargetSnapshot{
		ExecutionTarget:  target,
		ChatSessionID:    strings.TrimSpace(chatSessionID),
		ThreadRootID:     threadRootID,
		TriggerMessageID: strings.TrimSpace(triggerMessageID),
		FromChannel:      fromChannel,
	}
	channelID := ""
	if session.ChannelID != nil {
		channelID = *session.ChannelID
	}
	row := &botInboxRow{
		PromptID:       promptID,
		OrganizationID: session.OrganizationID,
		AgentID:        session.AgentID,
		SessionID:      session.ID,
		UserID:         userID,
		ChannelID:      channelID,
		MessageID:      strings.TrimSpace(triggerMessageID),
		Text:           text,
		TargetSnapshot: encodeBotInboxSnapshot(snap),
		Status:         botInboxStatusPending,
	}
	created, existing, err := insertBotInboxRow(ctx, s.auth.db, row)
	if err != nil {
		return nil, err
	}
	if !created {
		// Cross-tenant collisions are never deduplicated silently: the global
		// prompt_id primary key means a foreign organization can squat or
		// collide on an id, and returning the existing row would leak the other
		// tenant's session/turn identifiers while swallowing this submission
		// without a trace. CONFLICT makes the collision visible to the caller;
		// honest clients use unique prompt ids and never notice.
		if existing.OrganizationID != session.OrganizationID {
			return nil, newTRPCError("CONFLICT", "promptId is already in use; choose a unique prompt id", 409)
		}
		// Duplicate submission: return the original row/turn. Never re-execute.
		// Report the ORIGINAL session — bot_inbox.prompt_id is global, so a
		// cross-session duplicate must point at the session where the prompt
		// actually executes, not the session the duplicate was submitted to.
		out := map[string]any{
			"sessionId":    existing.SessionID,
			"promptId":     promptID,
			"deduplicated": true,
			"inboxStatus":  existing.Status,
		}
		if existing.SessionID != session.ID {
			out["requestedSessionId"] = session.ID
		}
		var turnID string
		if scanErr := s.auth.db.QueryRowContext(ctx, `SELECT id FROM agent_turns WHERE session_id=? AND prompt_id=?`, existing.SessionID, promptID).Scan(&turnID); scanErr == nil && turnID != "" {
			out["turnId"] = turnID
		}
		if existing.FinishedAt != nil {
			out["inboxFinished"] = true
		}
		return out, nil
	}
	result := s.dispatchBotInboxRow(ctx, promptID)
	switch result.Outcome {
	case botInboxDispatchExecuted:
		out := result.Response
		if out == nil {
			out = map[string]any{}
		}
		out["promptId"] = promptID
		return out, nil
	case botInboxDispatchDuplicate:
		out := result.Response
		if out == nil {
			out = map[string]any{}
		}
		out["promptId"] = promptID
		return out, nil
	case botInboxDispatchOverLimit:
		return map[string]any{
			"sessionId":    session.ID,
			"promptId":     promptID,
			"status":       "queued",
			"inboxStatus":  botInboxStatusQueued,
			"inboxQueued":  true,
			"retryAfterMs": result.RetryAfter.Milliseconds(),
		}, nil
	case botInboxDispatchLostClaim, botInboxDispatchNotReady:
		// A concurrent dispatcher (usually the reconciler) owns this row; the
		// prompt is durably queued and will execute exactly once.
		return map[string]any{
			"sessionId":   session.ID,
			"promptId":    promptID,
			"status":      "queued",
			"inboxStatus": botInboxStatusPending,
			"inboxQueued": true,
		}, nil
	case botInboxDispatchDead:
		if result.Err != nil {
			return nil, result.Err
		}
		return nil, errors.New("bot prompt could not be dispatched")
	default:
		// Retry scheduled: the message is durably captured and will be
		// retried by the reconciler. Surface the original error so callers
		// observe the same failure they would have seen before the inbox
		// existed, but the prompt is no longer lost.
		if result.Err != nil {
			return nil, result.Err
		}
		return map[string]any{
			"sessionId":   session.ID,
			"promptId":    promptID,
			"status":      "queued",
			"inboxStatus": botInboxStatusPending,
			"inboxQueued": true,
		}, nil
	}
}
