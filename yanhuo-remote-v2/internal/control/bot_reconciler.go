package control

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

// Restart reconciler (RFC v3.0 §3.5) and continuous inbox driver (§3.4/§3.6).
//
// The reconciler is a background loop with four duties per tick:
//
//  1. dispatch due bot_inbox rows (pending/queued whose next_retry_at is due)
//     through the resource-controlled dispatch pipeline;
//  2. mirror executing bot_inbox rows against their linked agent_turns,
//     completing/failing/interrupting them and recycling orphaned claims
//     (executing rows whose turn was never minted — a provably-never-sent
//     prompt that is safe to redispatch);
//  3. apply the restart decision matrix to orphaned agent_turns (running or
//     queued without an in-process runner). Every decision derives only from
//     durable state (bot_inbox + agent_turns) plus remote host-service
//     queries — never from in-memory assumptions. In-memory hints (runner
//     registry, per-process resume set) only suppress redundant work; the
//     CAS-guarded terminal writes and the host-side clientId dedupe make a
//     wrong hint harmless;
//  4. backfill usage/duration/error-class onto terminal agent_turns.
//
// Restart decision matrix (RFC §3.5) as implemented here:
//
//	remote turn/prompt completed      → finishRecoveredBotTurn/reconcile pulls
//	                                    final state, marks completed/failed; no resend
//	remote turn/prompt running        → resumeBotTurn re-attaches and mirrors
//	                                    to completion; no resend
//	prompt queued remotely            → the re-attached collector follows the
//	                                    remote queue; no re-enqueue
//	absent remotely + journal proves  → HostPromptStarted=false in durable
//	  never sent                        metadata is proof (the marker persists
//	                                    before the send or the turn dies);
//	                                    resumeBotTurn re-executes, reusing the
//	                                    same clientId/prompt_id
//	absent remotely, cannot prove     → interrupted, reason remote_state_lost
//	host offline within grace         → stay running, background retry; no resend
//	host offline beyond grace         → interrupted, reason host_offline_timeout
//
// Intervals are configurable through env vars so tests can shorten them
// without skipping assertions:
//
//	YH_BOT_RECONCILE_INTERVAL_MS   default 2000   tick interval
//	YH_BOT_RECONCILE_BATCH         default 25     rows per category per tick
//	YH_BOT_HOST_OFFLINE_GRACE_MS   default 600000 offline grace before interrupting
//	YH_BOT_RUNNER_GRACE_MS         default 15000  time after which a running turn
//	                                              with no registered runner is an orphan
//	YH_BOT_INBOX_CLAIM_GRACE_MS    default 30000  age after which an executing inbox
//	                                              row with no minted turn is recycled

func botReconcileIntervalMs() int64 { return envMilliseconds("YH_BOT_RECONCILE_INTERVAL_MS", 2000) }
func botReconcileBatchSize() int    { return envPositiveInt("YH_BOT_RECONCILE_BATCH", 25) }
func botHostOfflineGraceMs() int64  { return envMilliseconds("YH_BOT_HOST_OFFLINE_GRACE_MS", 600000) }
func botRunnerGraceMs() int64       { return envMilliseconds("YH_BOT_RUNNER_GRACE_MS", 15000) }
func botInboxClaimGraceMs() int64   { return envMilliseconds("YH_BOT_INBOX_CLAIM_GRACE_MS", 30000) }

type botReconcilerState struct {
	mu         sync.Mutex
	startedAt  time.Time
	inProgress map[string]bool
}

// hasRunner reports whether an in-process runner is registered for this turn.
// Registration happens within milliseconds of the queued→running CAS in the
// turn runner, so a positive answer is reliable evidence of a live runner.
func (r *botTurnRunner) hasRunner(sessionID, turnID string) bool {
	if r == nil {
		return false
	}
	r.mu.Lock()
	entry, ok := r.cancels[sessionID]
	r.mu.Unlock()
	return ok && entry.turnID == turnID && entry.cancel != nil
}

// StartBotReconciler starts the continuous reconciler loop. The lead wires it
// at startup (replacing the legacy one-shot RecoverBotTurns call) with a
// context that is cancelled during graceful drain. The first pass runs
// immediately so restart recovery does not wait one full interval.
func (s *Server) StartBotReconciler(ctx context.Context) {
	state := &botReconcilerState{
		startedAt:  time.Now(),
		inProgress: map[string]bool{},
	}
	go func() {
		s.runBotReconcilePass(ctx, state)
		for {
			interval := botReconcileIntervalMs()
			if interval < 20 {
				interval = 20
			}
			timer := time.NewTimer(time.Duration(interval) * time.Millisecond)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
			if ctx.Err() != nil {
				return
			}
			s.runBotReconcilePass(ctx, state)
		}
	}()
}

func (s *Server) runBotReconcilePass(ctx context.Context, state *botReconcilerState) {
	defer func() {
		if rec := recover(); rec != nil {
			logRequest("bot reconcile pass panic: %v", rec)
		}
	}()
	if !s.Draining() {
		s.dispatchDueBotInboxRows(ctx)
		// Duty 3 is gated for the same reason as duty 1: reconcileOrphanedBotTurns
		// spawns runners whose restart-matrix path can send a brand-new prompt.
		// During drain the process is exiting within the window, so every
		// orphaned turn is left durable for the next boot — which is exactly
		// the handoff the restart matrix exists for.
		s.reconcileOrphanedBotTurns(ctx, state)
	}
	s.syncExecutingBotInboxRows(ctx)
	s.backfillBotTurnUsage(ctx)
}

// --- duty 1: dispatch due inbox rows ---

func (s *Server) dispatchDueBotInboxRows(ctx context.Context) {
	now := nowMillis()
	limit := botReconcileBatchSize()
	rows, err := listBotInboxRows(ctx, s.auth.db, `status IN (?,?) AND (next_retry_at IS NULL OR next_retry_at<=?) ORDER BY created_at,prompt_id LIMIT ?`,
		botInboxStatusPending, botInboxStatusQueued, now, limit)
	if err != nil {
		logRequest("bot inbox dispatch scan failed: %v", err)
		return
	}
	for _, row := range rows {
		if ctx.Err() != nil {
			return
		}
		result := s.dispatchBotInboxRow(ctx, row.PromptID)
		if result.Err != nil && result.Outcome != botInboxDispatchDead {
			logRequest("bot inbox %s dispatch outcome=%s err=%v", row.PromptID, result.Outcome, result.Err)
		}
	}
}

// --- duty 2: mirror executing inbox rows / recycle orphaned claims ---

func (s *Server) syncExecutingBotInboxRows(ctx context.Context) {
	limit := botReconcileBatchSize()
	rows, err := listBotInboxRows(ctx, s.auth.db, `status=? ORDER BY updated_at LIMIT ?`, botInboxStatusExecuting, limit)
	if err != nil {
		logRequest("bot inbox sync scan failed: %v", err)
		return
	}
	now := nowMillis()
	claimGrace := botInboxClaimGraceMs()
	for _, row := range rows {
		if ctx.Err() != nil {
			return
		}
		s.syncOneExecutingBotInboxRow(ctx, row, now, claimGrace)
	}
}

func (s *Server) syncOneExecutingBotInboxRow(ctx context.Context, row *botInboxRow, now, claimGrace int64) {
	var turnID, turnStatus, turnError string
	var turnFinished sql.NullInt64
	err := s.auth.db.QueryRowContext(ctx, `SELECT id,status,COALESCE(error,''),finished_at FROM agent_turns WHERE session_id=? AND prompt_id=?`, row.SessionID, row.PromptID).Scan(&turnID, &turnStatus, &turnError, &turnFinished)
	if err == sql.ErrNoRows {
		// No turn exists for this executing row. Within the claim grace the
		// handoff may still be in flight; beyond it the claim is orphaned —
		// the prompt provably never produced its side effect (agent_turns is
		// append-only, so absence is proof), and redispatch is safe.
		if now-row.UpdatedAt < claimGrace {
			return
		}
		history := ""
		if fresh, loadErr := getBotInboxRow(ctx, s.auth.db, row.PromptID); loadErr == nil && fresh != nil {
			history = fresh.History
		}
		history = appendBotInboxHistory(history, "recycle_orphaned_claim", "executing claim had no minted turn after the claim grace; prompt provably never executed", now)
		_, uerr := s.auth.db.ExecContext(ctx, `UPDATE bot_inbox SET status=?,next_retry_at=NULL,updated_at=?,history=? WHERE prompt_id=? AND status=?`,
			botInboxStatusPending, now, history, row.PromptID, botInboxStatusExecuting)
		if uerr != nil {
			logRequest("bot inbox %s orphan-claim recycle failed: %v", row.PromptID, uerr)
		}
		return
	}
	if err != nil {
		logRequest("bot inbox %s turn lookup failed: %v", row.PromptID, err)
		return
	}
	if turnStatus == "queued" || turnStatus == "running" {
		return
	}
	inboxStatus := botInboxStatusFailed
	switch turnStatus {
	case "completed":
		inboxStatus = botInboxStatusCompleted
	case "interrupted":
		inboxStatus = botInboxStatusInterrupted
	case "failed":
		inboxStatus = botInboxStatusFailed
	}
	finished := now
	if turnFinished.Valid && turnFinished.Int64 > 0 {
		finished = turnFinished.Int64
	}
	baseHistory := row.History
	if fresh, loadErr := getBotInboxRow(ctx, s.auth.db, row.PromptID); loadErr == nil && fresh != nil {
		baseHistory = fresh.History
	}
	history := appendBotInboxHistory(baseHistory, "terminal_mirror", fmt.Sprintf("turn %s reached %s", turnID, turnStatus), now)
	_, uerr := s.auth.db.ExecContext(ctx, `UPDATE bot_inbox SET status=?,finished_at=?,updated_at=?,history=? WHERE prompt_id=? AND status=?`,
		inboxStatus, finished, now, history, row.PromptID, botInboxStatusExecuting)
	if uerr != nil {
		logRequest("bot inbox %s terminal mirror failed: %v", row.PromptID, uerr)
	}
	// Usage/error-class bookkeeping rides the same mirror pass. It is
	// COALESCE-guarded and never fabricates tokens.
	if ferr := finalizeBotTurnUsageForTerminal(ctx, s.auth.db, turnID); ferr != nil {
		logRequest("bot turn %s usage finalize failed: %v", turnID, ferr)
	}
	s.backfillHostTurnUsageFromJournal(ctx, turnID)
}

// --- duty 3: restart decision matrix for orphaned agent_turns ---

func (s *Server) reconcileOrphanedBotTurns(ctx context.Context, state *botReconcilerState) {
	limit := botReconcileBatchSize()
	now := nowMillis()
	runnerGrace := botRunnerGraceMs()
	rows, err := s.auth.db.QueryContext(ctx, `SELECT id,session_id,agent_id,organization_id,COALESCE(acting_user_id,''),COALESCE(message_id,''),COALESCE(channel_id,''),COALESCE(execution_kind,''),COALESCE(execution_machine_id,''),COALESCE(executor_metadata,''),created_at,updated_at FROM agent_turns WHERE status='running' ORDER BY updated_at LIMIT ?`, limit)
	if err != nil {
		logRequest("bot reconcile running-turn scan failed: %v", err)
		return
	}
	running := []recoveredBotTurn{}
	updatedAts := map[string]int64{}
	for rows.Next() {
		var turn recoveredBotTurn
		var updatedAt int64
		if err := rows.Scan(&turn.id, &turn.sessionID, &turn.agentID, &turn.organizationID, &turn.actingUserID, &turn.messageID, &turn.channelID, &turn.executionKind, &turn.executionMachine, &turn.executorMetadata, &turn.startedAt, &updatedAt); err == nil {
			running = append(running, turn)
			updatedAts[turn.id] = updatedAt
		}
	}
	_ = rows.Close()
	for _, turn := range running {
		if ctx.Err() != nil {
			return
		}
		if s.botTurns.hasRunner(turn.sessionID, turn.id) {
			continue
		}
		if state.isTracked(turn.id) {
			continue
		}
		// A runner registers within milliseconds of the running CAS. Only
		// after the grace can absence of registration mean a dead runner.
		if now-updatedAts[turn.id] < runnerGrace {
			continue
		}
		if !state.track(turn.id) {
			continue
		}
		go s.reconcileOrphanedTurn(ctx, state, turn)
	}

	// Queued turns: post-restart they have no runner at all. In-process
	// runners for queued turns are spawned at mint time, so only turns minted
	// before this process started can lack one. Double-spawning is harmless
	// (the queued→running CAS admits exactly one runner), but the per-process
	// tracking set keeps it rare.
	queuedRows, err := s.auth.db.QueryContext(ctx, `SELECT id,session_id,created_at FROM agent_turns WHERE status='queued' ORDER BY created_at LIMIT ?`, limit)
	if err != nil {
		logRequest("bot reconcile queued-turn scan failed: %v", err)
		return
	}
	type queuedTurn struct {
		id, sessionID string
		createdAt     int64
	}
	queued := []queuedTurn{}
	for queuedRows.Next() {
		var q queuedTurn
		if err := queuedRows.Scan(&q.id, &q.sessionID, &q.createdAt); err == nil {
			queued = append(queued, q)
		}
	}
	_ = queuedRows.Close()
	for _, q := range queued {
		if ctx.Err() != nil {
			return
		}
		if state.isTracked(q.id) {
			continue
		}
		if q.createdAt >= state.startedAt.UnixMilli() {
			// Minted in this process: the mint path always spawns a runner.
			continue
		}
		if !state.track(q.id) {
			continue
		}
		go func(q queuedTurn) {
			defer state.untrack(q.id)
			s.runBotTurn(q.id)
		}(q)
	}
}

// reconcileOrphanedTurn applies the restart decision matrix to one orphaned
// running turn. It owns the turn until the turn reaches a terminal state or a
// fresh runner is verifiably attached, looping in the background while the
// host is offline within the grace window.
func (s *Server) reconcileOrphanedTurn(ctx context.Context, state *botReconcilerState, turn recoveredBotTurn) {
	defer state.untrack(turn.id)
	graceMs := botHostOfflineGraceMs()
	retryDelay := 500 * time.Millisecond
	for {
		if ctx.Err() != nil {
			return
		}
		var status string
		if err := s.auth.db.QueryRowContext(ctx, `SELECT status FROM agent_turns WHERE id=?`, turn.id).Scan(&status); err != nil || status != "running" {
			return
		}
		if s.botTurns.hasRunner(turn.sessionID, turn.id) {
			return
		}
		if turn.executionKind != botExecutionTargetHostWorkspace {
			// Local/ssh tool-loop turns executed inside this process; a dead
			// runner means the execution is unrecoverable by definition.
			finishErr := errors.New("control plane restarted while the turn was running")
			if err := s.finishRecoveredBotTurn(ctx, turn, "interrupted", "", "", finishErr); err != nil {
				logRequest("reconcile orphan turn %s finish failed: %v", turn.id, err)
			}
			return
		}
		machineID := turn.hostMachineID()
		if machineID == "" {
			finishErr := errors.New("control plane restarted before the host machine was recorded")
			if err := s.finishRecoveredBotTurn(ctx, turn, "interrupted", "", "", finishErr); err != nil {
				logRequest("reconcile orphan turn %s finish failed: %v", turn.id, err)
			}
			return
		}
		if !s.IsRelayHostOnline(turn.organizationID, machineID) {
			// Host offline: keep the turn running within the grace window and
			// retry in the background; beyond it, prefer interruption over any
			// risk of duplicate side effects (matrix rows 6/7).
			since := s.markBotTurnOfflineSince(ctx, turn.id)
			if since > 0 && time.Now().UnixMilli()-since >= graceMs {
				finishErr := fmt.Errorf("host_offline_timeout: the host machine stayed offline beyond the %s reconcile grace", time.Duration(graceMs)*time.Millisecond)
				if err := s.finishRecoveredBotTurn(ctx, turn, "interrupted", "", "", finishErr); err != nil {
					logRequest("reconcile orphan turn %s offline-timeout finish failed: %v", turn.id, err)
				}
				return
			}
			if !sleepOrDone(ctx, retryDelay) {
				return
			}
			continue
		}
		s.clearBotTurnOfflineSince(ctx, turn.id)
		resolved, err := s.applyHostRestartMatrix(ctx, turn)
		if err != nil {
			logRequest("reconcile host turn %s matrix application failed: %v", turn.id, err)
			// Transient query/execution failures retry within the same grace
			// budget the offline path uses, measured from the first failure.
			since := s.markBotTurnOfflineSince(ctx, turn.id)
			if since > 0 && time.Now().UnixMilli()-since >= graceMs {
				finishErr := fmt.Errorf("remote_state_lost: the host state could not be reconciled within the %s grace window: %v", time.Duration(graceMs)*time.Millisecond, err)
				if ferr := s.finishRecoveredBotTurn(ctx, turn, "interrupted", "", "", finishErr); ferr != nil {
					logRequest("reconcile orphan turn %s reconcile-timeout finish failed: %v", turn.id, ferr)
				}
				return
			}
			if !sleepOrDone(ctx, retryDelay) {
				return
			}
			continue
		}
		if resolved {
			// The matrix either finished the turn in place or spawned a
			// resume. A spawned resume only registers its runner after
			// acquiring the per-session lock, which can take arbitrarily long
			// when another turn in the same session is executing. Until then
			// the orphan scan would keep re-detecting this turn; holding the
			// tracking entry while watching is what prevents an unbounded
			// pile-up of duplicate resume goroutines on the session lock.
			// Correctness never depends on this: duplicate resumes are
			// serialized by the lock and re-check the durable status after
			// acquiring it, so they exit harmlessly — this is purely about
			// not wasting goroutines.
			s.watchResumedTurnOutcome(ctx, turn)
			return
		}
		if !sleepOrDone(ctx, retryDelay) {
			return
		}
	}
}

// watchResumedTurnOutcome blocks until the turn is either terminal or has a
// registered in-process runner again, keeping the reconciler's tracking entry
// held in the meantime. It is time-bounded: a resume that dies silently (a
// transient store error at load is swallowed inside the runner) must not pin
// the tracking entry forever, or the turn would never be reconciled again.
// Expiry merely re-exposes the turn to the orphan scan; any duplicate resume
// it spawns is serialized by the session lock and re-checks the durable
// status after acquiring it, so it exits harmlessly.
func (s *Server) watchResumedTurnOutcome(ctx context.Context, turn recoveredBotTurn) {
	watchMs := envMilliseconds("YH_BOT_RESUME_WATCH_MS", 90000)
	deadline := time.Now().Add(time.Duration(watchMs) * time.Millisecond)
	for time.Now().Before(deadline) {
		if s.botTurns.hasRunner(turn.sessionID, turn.id) {
			return
		}
		var status string
		if err := s.auth.db.QueryRowContext(ctx, `SELECT status FROM agent_turns WHERE id=?`, turn.id).Scan(&status); err != nil || status != "running" {
			return
		}
		if !sleepOrDone(ctx, 500*time.Millisecond) {
			return
		}
	}
}

// applyHostRestartMatrix implements the remote-query half of the restart
// decision matrix for one host-workspace turn whose machine is online. It
// returns resolved=true when the turn no longer needs reconcile attention
// (either terminally finished or a fresh runner was verifiably attached).
func (s *Server) applyHostRestartMatrix(ctx context.Context, turn recoveredBotTurn) (bool, error) {
	metadata, ok := decodeHostWorkspaceTurnMetadata(turn.executorMetadata)
	if ok && metadata.Operation == hostTurnOperationAttach {
		// Attach turns never sent a prompt; the takeover-aware recovery path
		// mirrors or finishes the followed turn without any resend question.
		return true, s.reconcileRecoveredHostWorkspaceTurn(ctx, turn)
	}
	if ok && !metadata.HostPromptStarted {
		// Matrix row 4: the durable metadata marker is only persisted (with
		// retry, failing the turn otherwise) immediately before the prompt is
		// sent, so HostPromptStarted=false proves the prompt never left the
		// control plane. Re-executing reuses the same turn-derived clientId
		// and prompt_id, which the host additionally dedupes client-side.
		go s.resumeBotTurn(turn.id)
		return true, nil
	}
	if !ok || metadata.ChatSessionID == "" {
		// Undecodable metadata, or a started-but-unlocatable prompt: nothing
		// can be proven about the remote side. Prefer interruption over any
		// risk of duplicate side effects (matrix row 5).
		finishErr := errors.New("remote_state_lost: control plane restarted after the prompt marker was written, but the host chat session needed to verify the prompt was never durably recorded")
		return true, s.finishRecoveredBotTurn(ctx, turn, "interrupted", "", "", finishErr)
	}
	inspection, inspectErr := s.inspectRecoveredHostWorkspaceTurn(ctx, turn.id, turn.organizationID, turn.actingUserID, turn.executionMachine, turn.executorMetadata)
	if inspectErr != nil {
		// The remote state cannot be queried right now (relay hiccup, host
		// restarting). This is transient: the caller retries within the
		// grace budget instead of guessing.
		return false, inspectErr
	}
	if inspection == nil || !inspection.Found {
		// Matrix row 5: the prompt marker was written but the remote journal
		// does not contain the prompt. It may have been lost in flight or
		// the journal may be truncated; neither can be proven safe. Prefer
		// interruption over duplicate side effects. Best-effort cancel any
		// orphaned remote work first.
		s.requestHostWorkspaceCancel(ctx, turn.id)
		_ = s.cancelRecoveredHostWorkspaceTurn(ctx, turn.id, turn.organizationID, turn.actingUserID, turn.executionMachine, turn.executorMetadata)
		finishErr := errors.New("remote_state_lost: control plane restarted and the host journal does not contain the prompt; it was not re-sent")
		return true, s.finishRecoveredBotTurn(ctx, turn, "interrupted", "", "", finishErr)
	}
	// Rows 1-3: the prompt exists remotely. Terminal states are written back
	// from the journal; a running or remotely queued prompt is re-attached
	// and mirrored to completion — never re-sent.
	answer := inspection.Answer
	thinking := inspection.Thinking
	switch {
	case inspection.Status == "completed":
		if strings.TrimSpace(answer) == "" {
			answer = "Host agent completed without a text answer."
		}
		return true, s.finishRecoveredBotTurn(ctx, turn, "completed", answer, thinking, nil)
	case inspection.Status == "failed":
		finishErr := errors.New("host agent turn failed")
		if inspection.Error != "" {
			finishErr = errors.New(inspection.Error)
		}
		return true, s.finishRecoveredBotTurn(ctx, turn, "failed", answer, thinking, finishErr)
	case inspection.Status == "interrupted" || inspection.Discarded:
		finishErr := errors.New("host agent turn was interrupted before the control plane restarted")
		return true, s.finishRecoveredBotTurn(ctx, turn, "interrupted", answer, thinking, finishErr)
	default:
		// Running or queued remotely: persist the discovered prompt linkage
		// so the resumed runner re-attaches the exact prompt instead of
		// considering a resend, then re-attach and mirror to completion.
		if inspection.ItemID != "" {
			metadata.HostPromptStarted = true
			metadata.HostPromptItemID = inspection.ItemID
			if inspection.TurnID != "" {
				metadata.HostTurnID = inspection.TurnID
			}
			if _, err := s.auth.db.ExecContext(ctx, `UPDATE agent_turns SET executor_metadata=? WHERE id=? AND status='running'`, encodeHostWorkspaceTurnMetadata(metadata), turn.id); err != nil {
				return false, err
			}
		}
		go s.resumeBotTurn(turn.id)
		return true, nil
	}
}

// markBotTurnOfflineSince durably records when a turn's host was first seen
// offline (or unreconcilable). Being durable, the grace clock survives a
// control-plane restart mid-reconcile instead of resetting.
func (s *Server) markBotTurnOfflineSince(ctx context.Context, turnID string) int64 {
	var since sql.NullInt64
	if err := s.auth.db.QueryRowContext(ctx, `SELECT host_offline_since FROM agent_turns WHERE id=?`, turnID).Scan(&since); err != nil {
		return 0
	}
	if since.Valid && since.Int64 > 0 {
		return since.Int64
	}
	now := nowMillis()
	_, _ = s.auth.db.ExecContext(ctx, `UPDATE agent_turns SET host_offline_since=? WHERE id=? AND host_offline_since IS NULL`, now, turnID)
	return now
}

func (s *Server) clearBotTurnOfflineSince(ctx context.Context, turnID string) {
	_, _ = s.auth.db.ExecContext(ctx, `UPDATE agent_turns SET host_offline_since=NULL WHERE id=? AND host_offline_since IS NOT NULL`, turnID)
}

func sleepOrDone(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func (state *botReconcilerState) track(turnID string) bool {
	state.mu.Lock()
	defer state.mu.Unlock()
	if state.inProgress[turnID] {
		return false
	}
	state.inProgress[turnID] = true
	return true
}

func (state *botReconcilerState) untrack(turnID string) {
	state.mu.Lock()
	delete(state.inProgress, turnID)
	state.mu.Unlock()
}

func (state *botReconcilerState) isTracked(turnID string) bool {
	state.mu.Lock()
	defer state.mu.Unlock()
	return state.inProgress[turnID]
}

// --- duty 4: usage/duration/error-class backfill ---

func (s *Server) backfillBotTurnUsage(ctx context.Context) {
	limit := botReconcileBatchSize()
	rows, err := s.auth.db.QueryContext(ctx, `SELECT id FROM agent_turns WHERE status IN ('completed','failed','interrupted') AND error_class IS NULL ORDER BY finished_at LIMIT ?`, limit)
	if err != nil {
		return
	}
	ids := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err == nil {
			ids = append(ids, id)
		}
	}
	_ = rows.Close()
	for _, id := range ids {
		if ctx.Err() != nil {
			return
		}
		if err := finalizeBotTurnUsageForTerminal(ctx, s.auth.db, id); err != nil {
			logRequest("bot turn %s usage backfill failed: %v", id, err)
		}
	}
}

// backfillHostTurnUsageFromJournal re-reads token usage from the host journal
// for host-workspace turns that finished without usage (e.g. the process
// crashed before the live-path write). Usage comes only from durable host
// turn events — never estimated or fabricated.
func (s *Server) backfillHostTurnUsageFromJournal(ctx context.Context, turnID string) {
	var kind, orgID, actingUserID, machineID, metadataRaw string
	var inputTokens sql.NullInt64
	err := s.auth.db.QueryRowContext(ctx, `SELECT COALESCE(execution_kind,''),organization_id,COALESCE(acting_user_id,''),COALESCE(execution_machine_id,''),COALESCE(executor_metadata,''),input_tokens FROM agent_turns WHERE id=?`, turnID).Scan(&kind, &orgID, &actingUserID, &machineID, &metadataRaw, &inputTokens)
	if err != nil || kind != botExecutionTargetHostWorkspace || inputTokens.Valid {
		return
	}
	metadata, ok := decodeHostWorkspaceTurnMetadata(metadataRaw)
	if !ok || metadata.ChatSessionID == "" {
		return
	}
	if machineID == "" {
		machineID = metadata.Target.MachineID
	}
	if machineID == "" || orgID == "" || actingUserID == "" {
		return
	}
	if !s.IsRelayHostOnline(orgID, machineID) {
		return
	}
	client := s.newHostAgentClient(orgID, machineID, actingUserID)
	inspectCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	inspection, err := inspectHostPrompt(inspectCtx, client, metadata.ChatSessionID, metadata.HostPromptItemID, "yanhuo-bot-"+turnID)
	if err != nil || inspection == nil || inspection.Collection == nil {
		return
	}
	usage := inspection.Collection.usage()
	if !usage.Present {
		return
	}
	writeCtx, writeCancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer writeCancel()
	if err := writeBotTurnUsageColumns(writeCtx, s.auth.db, turnID, usage, 0, ""); err != nil {
		logRequest("bot turn %s usage journal backfill failed: %v", turnID, err)
	}
}
