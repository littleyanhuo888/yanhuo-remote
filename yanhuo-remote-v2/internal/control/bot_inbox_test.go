package control

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// applyG2Migrations runs the exact migration calls the lead wires into
// auth.go's migrate(). Tests exercise them against real temp SQLite databases
// so a schema drift breaks loudly here rather than in production.
func applyG2Migrations(t *testing.T, auth *AuthStore) {
	t.Helper()
	if err := migrateBotInbox(context.Background(), auth.db); err != nil {
		t.Fatalf("migrateBotInbox: %v", err)
	}
	if err := migrateBotTurnUsageColumns(context.Background(), auth.db); err != nil {
		t.Fatalf("migrateBotTurnUsageColumns: %v", err)
	}
}

func openTempAuthStore(t *testing.T) *AuthStore {
	t.Helper()
	auth, err := OpenAuthStore(context.Background(), filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { auth.Close() })
	return auth
}

func TestMigrateBotInboxIsIdempotent(t *testing.T) {
	auth := openTempAuthStore(t)
	ctx := context.Background()
	for round := 0; round < 3; round++ {
		if err := migrateBotInbox(ctx, auth.db); err != nil {
			t.Fatalf("migration round %d: %v", round, err)
		}
	}
	// Every RFC §3.4 column must exist.
	cols := map[string]bool{}
	rows, err := auth.db.Query(`PRAGMA table_info(bot_inbox)`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull int
		var dflt any
		var pk int
		if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
			t.Fatal(err)
		}
		cols[name] = true
	}
	rows.Close()
	for _, required := range []string{
		"prompt_id", "organization_id", "agent_id", "session_id", "user_id",
		"channel_id", "message_id", "text", "target_snapshot", "status",
		"attempts", "next_retry_at", "dead_letter_reason", "created_at",
		"updated_at", "started_at", "finished_at", "history", "replay_count",
	} {
		if !cols[required] {
			t.Fatalf("bot_inbox missing column %q (have %v)", required, cols)
		}
	}
	for _, index := range []string{"idx_bot_inbox_status_retry", "idx_bot_inbox_org_agent"} {
		var found int
		if err := auth.db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name=?`, index).Scan(&found); err != nil || found != 1 {
			t.Fatalf("index %s missing (count=%d err=%v)", index, found, err)
		}
	}
}

func TestMigrateBotTurnUsageColumnsIsIdempotent(t *testing.T) {
	auth := openTempAuthStore(t)
	ctx := context.Background()
	for round := 0; round < 3; round++ {
		if err := migrateBotTurnUsageColumns(ctx, auth.db); err != nil {
			t.Fatalf("migration round %d: %v", round, err)
		}
	}
	cols := map[string]bool{}
	rows, err := auth.db.Query(`PRAGMA table_info(agent_turns)`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull int
		var dflt any
		var pk int
		if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
			t.Fatal(err)
		}
		cols[name] = true
	}
	rows.Close()
	for _, required := range []string{
		"input_tokens", "cached_input_tokens", "cache_write_input_tokens",
		"output_tokens", "cost_micros", "duration_ms", "error_class", "host_offline_since",
	} {
		if !cols[required] {
			t.Fatalf("agent_turns missing column %q", required)
		}
	}
}

func TestBotInboxInsertDedupesPromptID(t *testing.T) {
	auth := openTempAuthStore(t)
	applyG2Migrations(t, auth)
	ctx := context.Background()
	row := &botInboxRow{
		PromptID: "p-dup", OrganizationID: "org-1", AgentID: "agent-1",
		SessionID: "sess-1", UserID: "user-1", Text: "hello",
		TargetSnapshot: "{}", Status: botInboxStatusPending,
	}
	created, _, err := insertBotInboxRow(ctx, auth.db, row)
	if err != nil || !created {
		t.Fatalf("first insert created=%v err=%v", created, err)
	}
	// Same prompt_id, different everything else: must never insert.
	second := &botInboxRow{
		PromptID: "p-dup", OrganizationID: "org-2", AgentID: "agent-2",
		SessionID: "sess-2", UserID: "user-2", Text: "malicious replay",
		TargetSnapshot: "{}", Status: botInboxStatusPending,
	}
	created, existing, err := insertBotInboxRow(ctx, auth.db, second)
	if err != nil {
		t.Fatalf("second insert err=%v", err)
	}
	if created {
		t.Fatal("duplicate prompt_id inserted a second row")
	}
	if existing == nil || existing.OrganizationID != "org-1" || existing.Text != "hello" {
		t.Fatalf("existing row=%+v", existing)
	}
	var count int
	if err := auth.db.QueryRow(`SELECT COUNT(*) FROM bot_inbox WHERE prompt_id='p-dup'`).Scan(&count); err != nil || count != 1 {
		t.Fatalf("rows=%d err=%v", count, err)
	}
}

func TestBotInboxRetryDelayFollowsRFCSchedule(t *testing.T) {
	t.Setenv("YH_BOT_INBOX_BACKOFF_BASE_MS", "2000")
	t.Setenv("YH_BOT_INBOX_BACKOFF_CAP_MS", "300000")
	// Base 2s, doubling per attempt, capped at 5min, plus up to 25% jitter.
	for attempt := 1; attempt <= 10; attempt++ {
		delay := botInboxRetryDelay(attempt)
		base := int64(2000)
		for i := 1; i < attempt; i++ {
			base *= 2
			if base >= 300000 {
				base = 300000
				break
			}
		}
		if base > 300000 {
			base = 300000
		}
		want := time.Duration(base) * time.Millisecond
		if delay < want {
			t.Fatalf("attempt %d: delay %s below base %s", attempt, delay, want)
		}
		if delay > want+want/4+time.Millisecond {
			t.Fatalf("attempt %d: delay %s exceeds base+25%% jitter (%s)", attempt, delay, want)
		}
	}
	if cap := botInboxRetryDelay(20); cap > 300000*time.Millisecond+75*time.Second {
		t.Fatalf("cap exceeded at high attempt: %s", cap)
	}
}

// insertDeadLetterCandidate creates an executing inbox row directly, so the
// failure policy can be driven without any host interaction.
func insertExecutingInboxRow(t *testing.T, auth *AuthStore, promptID string, attempts int) {
	t.Helper()
	now := nowMillis()
	_, err := auth.db.Exec(`INSERT INTO bot_inbox(prompt_id,organization_id,agent_id,session_id,user_id,text,target_snapshot,status,attempts,created_at,updated_at,started_at,history) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		promptID, "org-1", "agent-1", "sess-1", "user-1", "work", "{}", botInboxStatusExecuting, attempts, now, now, now, "[]")
	if err != nil {
		t.Fatal(err)
	}
}

func TestBotInboxFailureRetriesWithBackoffThenDeadLetters(t *testing.T) {
	auth := openTempAuthStore(t)
	applyG2Migrations(t, auth)
	t.Setenv("YH_BOT_INBOX_MAX_ATTEMPTS", "3")
	t.Setenv("YH_BOT_INBOX_BACKOFF_BASE_MS", "100")
	server := NewServer(auth, nil, "test-key", "http://control.test")
	ctx := context.Background()
	insertExecutingInboxRow(t, auth, "p-retry", 1)

	row, _ := getBotInboxRow(ctx, auth.db, "p-retry")
	dead := server.failBotInboxDispatch(ctx, row, false, "transient relay error")
	if dead {
		t.Fatal("first retryable failure must not dead-letter")
	}
	row, _ = getBotInboxRow(ctx, auth.db, "p-retry")
	if row.Status != botInboxStatusPending {
		t.Fatalf("status=%q after retryable failure", row.Status)
	}
	if row.NextRetryAt == nil {
		t.Fatal("retryable failure must schedule next_retry_at")
	}
	delay := *row.NextRetryAt - row.UpdatedAt
	if delay < 100 || delay > 130 {
		t.Fatalf("retry delay %dms outside [100,130]", delay)
	}

	// Second failure at attempts=2: still retryable. Each failure cycle
	// starts from a fresh claim, so the row is executing in the database.
	reclaim := func(attempts int) *botInboxRow {
		t.Helper()
		if _, err := auth.db.Exec(`UPDATE bot_inbox SET status=?,attempts=?,next_retry_at=NULL WHERE prompt_id='p-retry'`, botInboxStatusExecuting, attempts); err != nil {
			t.Fatal(err)
		}
		fresh, err := getBotInboxRow(ctx, auth.db, "p-retry")
		if err != nil || fresh == nil {
			t.Fatalf("reload: %v", err)
		}
		return fresh
	}
	dead = server.failBotInboxDispatch(ctx, reclaim(2), false, "transient relay error")
	if dead {
		t.Fatal("second failure below maxAttempts must not dead-letter")
	}

	// Third failure at attempts=3 == maxAttempts: dead-letters with the
	// exhaustion reason preserved for operators.
	dead = server.failBotInboxDispatch(ctx, reclaim(3), false, "transient relay error")
	if !dead {
		t.Fatal("failure at maxAttempts must dead-letter")
	}
	row, _ = getBotInboxRow(ctx, auth.db, "p-retry")
	if row.Status != botInboxStatusDead {
		t.Fatalf("status=%q, want dead", row.Status)
	}
	if row.DeadLetterReason == nil || !strings.Contains(*row.DeadLetterReason, "exhausted") || !strings.Contains(*row.DeadLetterReason, "transient relay error") {
		t.Fatalf("dead letter reason=%v", row.DeadLetterReason)
	}
	if !strings.Contains(row.History, "dispatch_failed") || !strings.Contains(row.History, "dead_letter") {
		t.Fatalf("audit history missing failure trail: %s", row.History)
	}
}

func TestBotInboxPermanentFailureDeadLettersImmediately(t *testing.T) {
	auth := openTempAuthStore(t)
	applyG2Migrations(t, auth)
	server := NewServer(auth, nil, "test-key", "http://control.test")
	ctx := context.Background()
	insertExecutingInboxRow(t, auth, "p-perm", 1)
	row, _ := getBotInboxRow(ctx, auth.db, "p-perm")
	dead := server.failBotInboxDispatch(ctx, row, true, "BAD_REQUEST: session does not exist")
	if !dead {
		t.Fatal("permanent failure must dead-letter on the first attempt")
	}
	row, _ = getBotInboxRow(ctx, auth.db, "p-perm")
	if row.Status != botInboxStatusDead || row.DeadLetterReason == nil || !strings.Contains(*row.DeadLetterReason, "BAD_REQUEST") {
		t.Fatalf("row=%+v reason=%v", row, row.DeadLetterReason)
	}
}

func TestBotInboxDeadLetterQueryAndReplay(t *testing.T) {
	auth := openTempAuthStore(t)
	applyG2Migrations(t, auth)
	server := NewServer(auth, nil, "test-key", "http://control.test")
	ctx := context.Background()
	insertExecutingInboxRow(t, auth, "p-replay", 2)
	row, _ := getBotInboxRow(ctx, auth.db, "p-replay")
	server.failBotInboxDispatch(ctx, row, true, "permanent validation failure")

	dead, err := server.ListBotInboxDeadLetters(ctx, "org-1", 10)
	if err != nil || len(dead) != 1 || dead[0].PromptID != "p-replay" {
		t.Fatalf("dead letters=%v err=%v", dead, err)
	}
	// Wrong org scope must not see it.
	other, _ := server.ListBotInboxDeadLetters(ctx, "org-2", 10)
	if len(other) != 0 {
		t.Fatalf("cross-org dead letter leak: %v", other)
	}

	replayed, err := server.ReplayBotInboxDeadLetter(ctx, "p-replay")
	if err != nil {
		t.Fatalf("replay: %v", err)
	}
	if replayed.Status != botInboxStatusPending {
		t.Fatalf("replayed status=%q", replayed.Status)
	}
	if replayed.ReplayCount != 1 {
		t.Fatalf("replay_count=%d", replayed.ReplayCount)
	}
	if replayed.DeadLetterReason != nil {
		t.Fatalf("dead letter reason must be cleared, got %v", replayed.DeadLetterReason)
	}
	// RFC §3.4: replay resets the dispatch state but preserves the audit
	// attempts/history — it is a deliberate manual retry, not an amnesia
	// button.
	if replayed.Attempts != 2 {
		t.Fatalf("audit attempts must be preserved across replay, got %d", replayed.Attempts)
	}
	if !strings.Contains(replayed.History, "replay") || !strings.Contains(replayed.History, "attempts=2") || !strings.Contains(replayed.History, "dead_letter") {
		t.Fatalf("audit history=%s", replayed.History)
	}

	// Replaying a non-dead row is refused.
	if _, err := server.ReplayBotInboxDeadLetter(ctx, "p-replay"); err == nil {
		t.Fatal("replaying a pending row must be refused")
	}
}

func TestBotInboxReplayedDeadLetterExecutesExactlyOnce(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	ctx := context.Background()
	now := nowMillis()
	// A dead letter that never minted a turn (e.g. the session briefly did
	// not validate). Manual replay must re-execute the prompt exactly once.
	_, err := fixture.auth.db.Exec(`INSERT INTO bot_inbox(prompt_id,organization_id,agent_id,session_id,user_id,text,target_snapshot,status,attempts,created_at,updated_at,dead_letter_reason,history) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		"replay-exec-1", fixture.orgID, fixture.agentID, fixture.sessionID, fixture.userID, "replayed work", "{}", botInboxStatusDead, 1, now, now, "permanent validation failure", "[]")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.server.ReplayBotInboxDeadLetter(ctx, "replay-exec-1"); err != nil {
		t.Fatalf("replay: %v", err)
	}
	reconcilePassOnce(fixture.server)
	deadline := time.Now().Add(4 * time.Second)
	var turnID string
	for time.Now().Before(deadline) {
		if err := fixture.auth.db.QueryRow(`SELECT id FROM agent_turns WHERE prompt_id='replay-exec-1'`).Scan(&turnID); err == nil && turnID != "" {
			break
		}
		reconcilePassOnce(fixture.server)
		time.Sleep(40 * time.Millisecond)
	}
	if turnID == "" {
		t.Fatal("replayed dead letter never executed")
	}
	waitTurnStatus(t, fixture.server, turnID, "completed")
	_, prompts, _, _, _ := fixture.fake.counts()
	if prompts != 1 {
		t.Fatalf("host prompts=%d — replay must execute exactly once", prompts)
	}
	row, _ := getBotInboxRow(ctx, fixture.auth.db, "replay-exec-1")
	for pass := 0; pass < 3 && row != nil && row.Status != botInboxStatusCompleted; pass++ {
		reconcilePassOnce(fixture.server)
		row, _ = getBotInboxRow(ctx, fixture.auth.db, "replay-exec-1")
	}
	if row == nil || row.Status != botInboxStatusCompleted {
		t.Fatalf("replayed row status=%v after execution", row)
	}
}

func TestBotInboxReplayRefusedWhenTurnExists(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	ctx := context.Background()
	now := nowMillis()
	// Dead-lettered inbox row whose prompt already minted a terminal turn:
	// replaying can never re-execute (the agent_turns dedupe would swallow
	// it), so the honest answer is a refusal.
	_, err := fixture.auth.db.Exec(`INSERT INTO bot_inbox(prompt_id,organization_id,agent_id,session_id,user_id,text,target_snapshot,status,attempts,created_at,updated_at,dead_letter_reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
		"p-has-turn", fixture.orgID, fixture.agentID, fixture.sessionID, fixture.userID, "work", "{}", botInboxStatusDead, 1, now, now, "permanent")
	if err != nil {
		t.Fatal(err)
	}
	_, err = fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
		"turn-has-turn", fixture.orgID, fixture.agentID, fixture.sessionID, "p-has-turn", fixture.userID, "completed", "work", now, now, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.server.ReplayBotInboxDeadLetter(ctx, "p-has-turn"); err == nil {
		t.Fatal("replay of a prompt with an existing turn must be refused")
	} else if !strings.Contains(err.Error(), "already executed") {
		t.Fatalf("refusal reason=%v", err)
	}
}

func TestSubmitBotInboxPromptExecutesEndToEnd(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	ctx := context.Background()
	session, err := fixture.server.sessionForUser(ctx, fixture.userID, fixture.sessionID)
	if err != nil {
		t.Fatal(err)
	}
	result, err := fixture.server.handleBotInboundMessage(ctx, fixture.userID, botInboundRequest{
		SessionID: fixture.sessionID,
		PromptID:  "inbox-e2e-1",
		Text:      "hello through inbox",
	})
	if err != nil {
		t.Fatalf("inbound: %v", err)
	}
	turnID, _ := result["turnId"].(string)
	if turnID == "" {
		t.Fatalf("no turnId in result %v", result)
	}
	waitTurnStatus(t, fixture.server, turnID, "completed")
	// The turn executes exactly the pre-inbox pipeline: one host prompt.
	_, prompts, _, _, _ := fixture.fake.counts()
	if prompts != 1 {
		t.Fatalf("host prompts=%d, want exactly 1", prompts)
	}
	// Inbox row is executing until the reconciler mirrors the terminal turn.
	row, err := getBotInboxRow(ctx, fixture.auth.db, "inbox-e2e-1")
	if err != nil || row == nil {
		t.Fatalf("inbox row missing: %v", err)
	}
	if row.Status != botInboxStatusExecuting {
		t.Fatalf("inbox status=%q before reconcile mirror", row.Status)
	}
	state := &botReconcilerState{startedAt: time.Now(), inProgress: map[string]bool{}}
	fixture.server.runBotReconcilePass(ctx, state)
	row, _ = getBotInboxRow(ctx, fixture.auth.db, "inbox-e2e-1")
	if row.Status != botInboxStatusCompleted {
		t.Fatalf("inbox status=%q after mirror, want completed", row.Status)
	}
	if row.FinishedAt == nil {
		t.Fatal("mirrored row must carry finished_at")
	}
	// The mirror also finalizes duration/error-class bookkeeping.
	var durationMS sql.NullInt64
	if err := fixture.auth.db.QueryRow(`SELECT duration_ms FROM agent_turns WHERE id=?`, turnID).Scan(&durationMS); err != nil {
		t.Fatal(err)
	}
	if !durationMS.Valid {
		t.Fatal("terminal turn must carry duration_ms after the mirror pass")
	}
	_ = session
}

func TestSubmitBotInboxPromptDeduplicatesRepeatSubmission(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	ctx := context.Background()
	first, err := fixture.server.handleBotInboundMessage(ctx, fixture.userID, botInboundRequest{
		SessionID: fixture.sessionID,
		PromptID:  "inbox-dup-1",
		Text:      "exactly once please",
	})
	if err != nil {
		t.Fatal(err)
	}
	turnID, _ := first["turnId"].(string)
	if turnID == "" {
		t.Fatalf("first result=%v", first)
	}
	waitTurnStatus(t, fixture.server, turnID, "completed")

	second, err := fixture.server.handleBotInboundMessage(ctx, fixture.userID, botInboundRequest{
		SessionID: fixture.sessionID,
		PromptID:  "inbox-dup-1",
		Text:      "exactly once please",
	})
	if err != nil {
		t.Fatal(err)
	}
	if dedup, _ := second["deduplicated"].(bool); !dedup {
		t.Fatalf("second submission not deduplicated: %v", second)
	}
	if second["turnId"] != turnID {
		t.Fatalf("dedup must return the original turn: %v vs %s", second, turnID)
	}
	_, prompts, _, _, _ := fixture.fake.counts()
	if prompts != 1 {
		t.Fatalf("host prompts=%d — duplicate submission re-executed", prompts)
	}
	var turnCount int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_turns WHERE prompt_id='inbox-dup-1'`).Scan(&turnCount); err != nil || turnCount != 1 {
		t.Fatalf("turns=%d err=%v", turnCount, err)
	}
}

func TestSubmitBotInboxPromptCrossSessionDuplicateReportsOriginalSession(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	ctx := context.Background()
	first, err := fixture.server.handleBotInboundMessage(ctx, fixture.userID, botInboundRequest{
		SessionID: fixture.sessionID,
		PromptID:  "xsession-dup-1",
		Text:      "original execution",
	})
	if err != nil {
		t.Fatal(err)
	}
	turnID, _ := first["turnId"].(string)
	if turnID == "" {
		t.Fatalf("first result=%v", first)
	}
	waitTurnStatus(t, fixture.server, turnID, "completed")
	// A second session (different agent in the same org) submits the same
	// prompt id. The global prompt_id dedupe must not re-execute and must
	// answer with the ORIGINAL session/turn, never the duplicate's session.
	secondAgent, err := fixture.auth.CreateAgent(ctx, fixture.userID, fixture.orgID, map[string]any{"name": "Second Agent"})
	if err != nil {
		t.Fatal(err)
	}
	secondAgentID, _ := secondAgent["id"].(string)
	opened, err := fixture.auth.ensureDirectMessage(ctx, fixture.userID, secondAgentID)
	if err != nil {
		t.Fatal(err)
	}
	secondSessionID, _ := opened["sessionId"].(string)
	if secondSessionID == "" || secondSessionID == fixture.sessionID {
		t.Fatalf("second session=%q original=%q", secondSessionID, fixture.sessionID)
	}
	second, err := fixture.server.handleBotInboundMessage(ctx, fixture.userID, botInboundRequest{
		SessionID: secondSessionID,
		PromptID:  "xsession-dup-1",
		Text:      "must never execute",
	})
	if err != nil {
		t.Fatal(err)
	}
	if dedup, _ := second["deduplicated"].(bool); !dedup {
		t.Fatalf("cross-session duplicate not deduplicated: %v", second)
	}
	if second["sessionId"] != fixture.sessionID {
		t.Fatalf("cross-session duplicate must report the original session %s, got %v", fixture.sessionID, second)
	}
	if second["requestedSessionId"] != secondSessionID {
		t.Fatalf("requested session must be transparently reported: %v", second)
	}
	if second["turnId"] != turnID {
		t.Fatalf("cross-session duplicate must return the original turn: %v vs %s", second, turnID)
	}
	_, prompts, _, _, _ := fixture.fake.counts()
	if prompts != 1 {
		t.Fatalf("host prompts=%d — cross-session duplicate re-executed", prompts)
	}
}

func TestBotInboxConcurrentDispatchMintsExactlyOneTurn(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	ctx := context.Background()
	// Insert the inbox row directly (no synchronous dispatch) so every
	// dispatcher races for the same row.
	now := nowMillis()
	_, err := fixture.auth.db.Exec(`INSERT INTO bot_inbox(prompt_id,organization_id,agent_id,session_id,user_id,text,target_snapshot,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		"inbox-race-1", fixture.orgID, fixture.agentID, fixture.sessionID, fixture.userID, "racy prompt", "{}", botInboxStatusPending, now, now)
	if err != nil {
		t.Fatal(err)
	}
	const dispatchers = 8
	var wg sync.WaitGroup
	outcomes := make([]botInboxDispatchResult, dispatchers)
	for i := 0; i < dispatchers; i++ {
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			outcomes[index] = fixture.server.dispatchBotInboxRow(ctx, "inbox-race-1")
		}(i)
	}
	wg.Wait()
	executed := 0
	for _, outcome := range outcomes {
		if outcome.Outcome == botInboxDispatchExecuted {
			executed++
		}
	}
	if executed != 1 {
		t.Fatalf("executed outcomes=%d, want exactly 1", executed)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		var count int
		if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_turns WHERE session_id=? AND prompt_id='inbox-race-1'`, fixture.sessionID).Scan(&count); err == nil && count == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("turn count did not converge to 1")
		}
		time.Sleep(20 * time.Millisecond)
	}
	// Exactly one host prompt must result even under the race.
	var turnID string
	if err := fixture.auth.db.QueryRow(`SELECT id FROM agent_turns WHERE prompt_id='inbox-race-1'`).Scan(&turnID); err != nil {
		t.Fatal(err)
	}
	waitTurnStatus(t, fixture.server, turnID, "completed")
	_, prompts, _, _, _ := fixture.fake.counts()
	if prompts != 1 {
		t.Fatalf("host prompts=%d under concurrent dispatch, want exactly 1", prompts)
	}
}

func TestBotInboxOrgConcurrencyAdmissionRequeuesThenAdmits(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	t.Setenv("YH_BOT_MAX_CONCURRENT_TURNS_PER_ORG", "1")
	t.Setenv("YH_BOT_POLICY_RETRY_MS", "50")
	ctx := context.Background()
	// Occupy the single org slot with a running turn.
	now := nowMillis()
	if _, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		"blocker-turn", fixture.orgID, fixture.agentID, "other-session", "blocker-prompt", fixture.userID, "running", "blocker", now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.auth.db.Exec(`INSERT INTO bot_inbox(prompt_id,organization_id,agent_id,session_id,user_id,text,target_snapshot,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		"inbox-admit-1", fixture.orgID, fixture.agentID, fixture.sessionID, fixture.userID, "admission test", "{}", botInboxStatusPending, now, now); err != nil {
		t.Fatal(err)
	}
	result := fixture.server.dispatchBotInboxRow(ctx, "inbox-admit-1")
	if result.Outcome != botInboxDispatchOverLimit {
		t.Fatalf("outcome=%q, want over_limit", result.Outcome)
	}
	row, _ := getBotInboxRow(ctx, fixture.auth.db, "inbox-admit-1")
	if row.Status != botInboxStatusQueued {
		t.Fatalf("over-limit row status=%q, want queued (never dropped)", row.Status)
	}
	if row.NextRetryAt == nil {
		t.Fatal("over-limit row must carry next_retry_at")
	}
	if row.Attempts != 0 {
		t.Fatalf("over-limit must not spend attempts, got %d", row.Attempts)
	}
	// No turn may have been minted.
	var turnCount int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_turns WHERE prompt_id='inbox-admit-1'`).Scan(&turnCount); err != nil || turnCount != 0 {
		t.Fatalf("turns=%d while over limit", turnCount)
	}
	// Free the org slot: admission succeeds on the next attempt.
	if _, err := fixture.auth.db.Exec(`UPDATE agent_turns SET status='completed',finished_at=? WHERE id='blocker-turn'`, nowMillis()); err != nil {
		t.Fatal(err)
	}
	// The queued row is not due until next_retry_at; wait it out.
	time.Sleep(80 * time.Millisecond)
	result = fixture.server.dispatchBotInboxRow(ctx, "inbox-admit-1")
	if result.Outcome != botInboxDispatchExecuted {
		t.Fatalf("outcome=%q after capacity freed, want executed (err=%v)", result.Outcome, result.Err)
	}
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_turns WHERE prompt_id='inbox-admit-1'`).Scan(&turnCount); err != nil || turnCount != 1 {
		t.Fatalf("turns=%d after admission", turnCount)
	}
}

func TestBotInboxPromptRateLimitRequeues(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	t.Setenv("YH_BOT_MAX_CONCURRENT_TURNS_PER_ORG", "0")
	t.Setenv("YH_BOT_PROMPT_RATE_PER_MINUTE", "2")
	t.Setenv("YH_BOT_POLICY_RETRY_MS", "50")
	ctx := context.Background()
	now := nowMillis()
	// Two turns in the last minute saturate the rate window.
	for i := 0; i < 2; i++ {
		if _, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
			fmt.Sprintf("rate-turn-%d", i), fixture.orgID, fixture.agentID, fixture.sessionID, fmt.Sprintf("rate-prompt-%d", i), fixture.userID, "completed", "x", now-1000, now-1000, now-900); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := fixture.auth.db.Exec(`INSERT INTO bot_inbox(prompt_id,organization_id,agent_id,session_id,user_id,text,target_snapshot,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		"inbox-rate-1", fixture.orgID, fixture.agentID, fixture.sessionID, fixture.userID, "rate limited", "{}", botInboxStatusPending, now, now); err != nil {
		t.Fatal(err)
	}
	result := fixture.server.dispatchBotInboxRow(ctx, "inbox-rate-1")
	if result.Outcome != botInboxDispatchOverLimit {
		t.Fatalf("outcome=%q, want over_limit under rate limit", result.Outcome)
	}
	row, _ := getBotInboxRow(ctx, fixture.auth.db, "inbox-rate-1")
	if row.Status != botInboxStatusQueued {
		t.Fatalf("status=%q", row.Status)
	}
}

func TestBotInboxMachineConcurrencyAdmission(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	t.Setenv("YH_BOT_MAX_CONCURRENT_TURNS_PER_ORG", "0")
	t.Setenv("YH_BOT_PROMPT_RATE_PER_MINUTE", "0")
	t.Setenv("YH_BOT_MAX_CONCURRENT_TURNS_PER_MACHINE", "1")
	t.Setenv("YH_BOT_POLICY_RETRY_MS", "50")
	ctx := context.Background()
	now := nowMillis()
	// A running turn on machine-1 occupies the per-machine slot. The session
	// the inbox row targets is bound (via the fixture's config target) to the
	// same machine, so admission must hold the row back.
	if _, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_machine_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
		"machine-blocker", fixture.orgID, fixture.agentID, "other-session", "machine-blocker-prompt", fixture.userID, "running", "x", now, now, fixture.machineID); err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.auth.db.Exec(`INSERT INTO bot_inbox(prompt_id,organization_id,agent_id,session_id,user_id,text,target_snapshot,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		"inbox-machine-1", fixture.orgID, fixture.agentID, fixture.sessionID, fixture.userID, "machine scoped", "{}", botInboxStatusPending, now, now); err != nil {
		t.Fatal(err)
	}
	result := fixture.server.dispatchBotInboxRow(ctx, "inbox-machine-1")
	if result.Outcome != botInboxDispatchOverLimit {
		t.Fatalf("outcome=%q, want over_limit for saturated machine", result.Outcome)
	}
	// A running turn on a DIFFERENT machine must not block machine-1's
	// admission once the blocker completes.
	if _, err := fixture.auth.db.Exec(`UPDATE agent_turns SET status='completed' WHERE id='machine-blocker'`); err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_machine_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
		"other-machine-turn", fixture.orgID, fixture.agentID, "other-session", "other-machine-prompt", fixture.userID, "running", "x", now, now, "machine-other"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(80 * time.Millisecond)
	result = fixture.server.dispatchBotInboxRow(ctx, "inbox-machine-1")
	if result.Outcome != botInboxDispatchExecuted {
		t.Fatalf("outcome=%q, want executed with only foreign machines busy (err=%v)", result.Outcome, result.Err)
	}
}

func TestClassifyBotDispatchErrorPermanentVsRetryable(t *testing.T) {
	permanent, _ := classifyBotDispatchError(newTRPCError("BAD_REQUEST", "text is required", 400))
	if !permanent {
		t.Fatal("BAD_REQUEST must be permanent")
	}
	permanent, _ = classifyBotDispatchError(newTRPCError("FORBIDDEN", "not a member", 403))
	if !permanent {
		t.Fatal("FORBIDDEN must be permanent")
	}
	permanent, _ = classifyBotDispatchError(newTRPCError("INTERNAL_SERVER_ERROR", "db write failed", 500))
	if permanent {
		t.Fatal("internal errors are retryable infrastructure failures")
	}
	permanent, _ = classifyBotDispatchError(sql.ErrConnDone)
	if permanent {
		t.Fatal("connection errors must be retryable")
	}
}
