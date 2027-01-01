package control

import (
	"context"
	"strings"
	"testing"
	"time"
)

// Restart-reconcile matrix tests (RFC §3.5). Every test simulates a
// control-plane restart faithfully for the decision matrix: the orphaned
// agent_turns row is crafted directly in the durable store (so no in-process
// runner exists, exactly as after a restart), while the host-service side is
// a real fake host driven through the real relayed chat-v3 protocol. The
// reconciler pass is driven manually for determinism.

func reconcilePassOnce(server *Server) {
	state := &botReconcilerState{startedAt: time.Now(), inProgress: map[string]bool{}}
	server.runBotReconcilePass(context.Background(), state)
}

// seedReconcileSession runs one real prompt so the fake host owns a live chat
// session with realistic metadata, and returns the decoded metadata.
func seedReconcileSession(t *testing.T, fixture *hostWorkspaceFixture) *hostWorkspaceTurnMetadata {
	t.Helper()
	applyG2Migrations(t, fixture.auth)
	seedTurnID := promptHostWorkspaceTurn(t, fixture, "reconcile-seed-"+t.Name(), "hello")
	waitTurnStatus(t, fixture.server, seedTurnID, "completed")
	_, _, _, _, _, _, seedMetadata := turnExecutionColumns(t, fixture.server, seedTurnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(seedMetadata)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("seed metadata=%q", seedMetadata)
	}
	return metadata
}

// insertOrphanTurn writes a running/queued turn whose updated_at is far
// enough in the past that the reconciler's runner-registration grace cannot
// mistake it for a live in-process runner.
func insertOrphanTurn(t *testing.T, fixture *hostWorkspaceFixture, turnID, promptID, status, input string, metadata *hostWorkspaceTurnMetadata) {
	t.Helper()
	stale := time.Now().UnixMilli() - 60_000
	encoded := ""
	if metadata != nil {
		encoded = encodeHostWorkspaceTurnMetadata(metadata)
	}
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		turnID, fixture.orgID, fixture.agentID, fixture.sessionID, promptID, fixture.userID, status, input, stale, stale,
		"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1", encoded)
	if err != nil {
		t.Fatal(err)
	}
}

// injectHostPrompt writes a prompt directly into the fake host journal, as if
// the pre-restart control plane had sent it.
func injectHostPrompt(t *testing.T, fixture *hostWorkspaceFixture, chatSessionID, clientID, text string) string {
	t.Helper()
	fixture.fake.mu.Lock()
	promptResult := fixture.fake.handlePromptLocked(map[string]any{
		"sessionId": chatSessionID,
		"clientId":  clientID,
		"content": []any{map[string]any{
			"type": "text",
			"text": text,
		}},
	})
	fixture.fake.mu.Unlock()
	itemID, _ := promptResult["itemId"].(string)
	if itemID == "" {
		t.Fatalf("injected host prompt did not land: %v", promptResult)
	}
	return itemID
}

func turnErrorText(t *testing.T, fixture *hostWorkspaceFixture, turnID string) string {
	t.Helper()
	var errorText string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(error,'') FROM agent_turns WHERE id=?`, turnID).Scan(&errorText); err != nil {
		t.Fatal(err)
	}
	return errorText
}

func TestReconcilerMatrixRemoteCompletedPullsFinalState(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	metadata := seedReconcileSession(t, fixture)

	orphanTurnID := "11111111-1111-1111-1111-111111111111"
	clientID := "yanhuo-bot-" + orphanTurnID
	itemID := injectHostPrompt(t, fixture, metadata.ChatSessionID, clientID, "wait-for-completion finished while down")
	// The host completes the turn while the control plane is "down".
	fixture.fake.completePendingTurns("answer produced while control plane down")

	orphanMetadata := *metadata
	orphanMetadata.HostPromptStarted = true
	orphanMetadata.HostPromptItemID = itemID
	orphanMetadata.HostTurnID = ""
	insertOrphanTurn(t, fixture, orphanTurnID, "matrix-row1-prompt", "running", "finished while down", &orphanMetadata)

	_, promptsBefore, _, _, _ := fixture.fake.counts()
	reconcilePassOnce(fixture.server)
	waitTurnStatus(t, fixture.server, orphanTurnID, "completed")

	var response string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, orphanTurnID).Scan(&response); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "answer produced while control plane down") {
		t.Fatalf("response=%q — final state was not pulled from the host journal", response)
	}
	_, promptsAfter, _, _, _ := fixture.fake.counts()
	if promptsAfter != promptsBefore {
		t.Fatalf("matrix row 1 must never re-send: prompts before=%d after=%d", promptsBefore, promptsAfter)
	}
}

func TestReconcilerMatrixRemoteRunningReattachesWithoutResend(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	metadata := seedReconcileSession(t, fixture)

	orphanTurnID := "22222222-2222-2222-2222-222222222222"
	clientID := "yanhuo-bot-" + orphanTurnID
	itemID := injectHostPrompt(t, fixture, metadata.ChatSessionID, clientID, "wait-for-completion still running")

	orphanMetadata := *metadata
	orphanMetadata.HostPromptStarted = true
	orphanMetadata.HostPromptItemID = itemID
	orphanMetadata.HostTurnID = ""
	insertOrphanTurn(t, fixture, orphanTurnID, "matrix-row2-prompt", "running", "still running input", &orphanMetadata)

	_, promptsBefore, _, _, _ := fixture.fake.counts()
	reconcilePassOnce(fixture.server)
	// The host turn completes after the re-attach; the mirrored turn must
	// reach completed through the re-attached stream.
	time.Sleep(150 * time.Millisecond)
	fixture.fake.completePendingTurns("reattached mirror answer")
	waitTurnStatus(t, fixture.server, orphanTurnID, "completed")

	var response string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, orphanTurnID).Scan(&response); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "reattached mirror answer") {
		t.Fatalf("response=%q", response)
	}
	_, promptsAfter, _, _, _ := fixture.fake.counts()
	if promptsAfter != promptsBefore {
		t.Fatalf("matrix row 2 must never re-send: prompts before=%d after=%d", promptsBefore, promptsAfter)
	}
}

func TestReconcilerMatrixRemoteQueuedFollowsQueueWithoutResend(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	metadata := seedReconcileSession(t, fixture)

	fixture.fake.mu.Lock()
	fixture.fake.queuePrompts = true
	fixture.fake.mu.Unlock()

	orphanTurnID := "33333333-3333-3333-3333-333333333333"
	clientID := "yanhuo-bot-" + orphanTurnID
	itemID := injectHostPrompt(t, fixture, metadata.ChatSessionID, clientID, "wait-for-completion queued remotely")

	orphanMetadata := *metadata
	orphanMetadata.HostPromptStarted = true
	orphanMetadata.HostPromptItemID = itemID
	orphanMetadata.HostTurnID = ""
	insertOrphanTurn(t, fixture, orphanTurnID, "matrix-row3-prompt", "running", "queued remotely input", &orphanMetadata)

	_, promptsBefore, _, _, _ := fixture.fake.counts()
	reconcilePassOnce(fixture.server)
	// Give the re-attach a moment to wire up, then promote the queued prompt
	// on the host side; the mirrored turn must complete without any
	// re-enqueue of the same clientId.
	time.Sleep(250 * time.Millisecond)
	fixture.fake.promoteQueuedPrompt(metadata.ChatSessionID, itemID, clientID, "host-turn-promoted-1", "promoted queue answer")
	waitTurnStatus(t, fixture.server, orphanTurnID, "completed")

	var response string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, orphanTurnID).Scan(&response); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "promoted queue answer") {
		t.Fatalf("response=%q", response)
	}
	_, promptsAfter, _, _, _ := fixture.fake.counts()
	if promptsAfter != promptsBefore {
		t.Fatalf("matrix row 3 must not re-enqueue: prompts before=%d after=%d", promptsBefore, promptsAfter)
	}
}

func TestReconcilerMatrixProvablyNeverSentResendsOnce(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	metadata := seedReconcileSession(t, fixture)

	orphanTurnID := "44444444-4444-4444-4444-444444444444"
	// HostPromptStarted=false is durable proof the prompt never left the
	// control plane: the marker persists (with retry, failing the turn
	// otherwise) immediately before the send.
	orphanMetadata := *metadata
	orphanMetadata.HostPromptStarted = false
	orphanMetadata.HostPromptItemID = ""
	orphanMetadata.HostTurnID = ""
	insertOrphanTurn(t, fixture, orphanTurnID, "matrix-row4-prompt", "running", "never sent input", &orphanMetadata)

	_, promptsBefore, _, _, _ := fixture.fake.counts()
	reconcilePassOnce(fixture.server)
	waitTurnStatus(t, fixture.server, orphanTurnID, "completed")

	_, promptsAfter, _, _, _ := fixture.fake.counts()
	if promptsAfter != promptsBefore+1 {
		t.Fatalf("matrix row 4 must re-send exactly once: prompts before=%d after=%d", promptsBefore, promptsAfter)
	}
	// The re-sent prompt reuses the same turn-derived clientId, which is what
	// makes the retry collision-safe even in the worst case.
	prompt := fixture.fake.promptInput(lenOfPrompts(t, fixture) - 1)
	if prompt == nil {
		t.Fatal("no prompt input captured")
	}
	if prompt["clientId"] != "yanhuo-bot-"+orphanTurnID {
		t.Fatalf("re-sent clientId=%v, want yanhuo-bot-%s", prompt["clientId"], orphanTurnID)
	}
	var response string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, orphanTurnID).Scan(&response); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "host answer: never sent input") {
		t.Fatalf("response=%q", response)
	}
}

func lenOfPrompts(t *testing.T, fixture *hostWorkspaceFixture) int {
	t.Helper()
	_, prompts, _, _, _ := fixture.fake.counts()
	return prompts
}

func TestReconcilerMatrixUnprovableAbsenceInterruptsRemoteStateLost(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	metadata := seedReconcileSession(t, fixture)

	orphanTurnID := "55555555-5555-5555-5555-555555555555"
	// The prompt marker was written, but the host journal contains nothing
	// for this clientId — the prompt may or may not have arrived. The matrix
	// prefers interruption over any risk of duplicate side effects.
	orphanMetadata := *metadata
	orphanMetadata.HostPromptStarted = true
	orphanMetadata.HostPromptItemID = "prompt-item-nonexistent"
	orphanMetadata.HostTurnID = ""
	insertOrphanTurn(t, fixture, orphanTurnID, "matrix-row5-prompt", "running", "lost input", &orphanMetadata)

	_, promptsBefore, _, _, _ := fixture.fake.counts()
	reconcilePassOnce(fixture.server)
	waitTurnStatus(t, fixture.server, orphanTurnID, "interrupted")

	errorText := turnErrorText(t, fixture, orphanTurnID)
	if !strings.Contains(errorText, "remote_state_lost") {
		t.Fatalf("interruption reason=%q, want remote_state_lost", errorText)
	}
	_, promptsAfter, _, _, _ := fixture.fake.counts()
	if promptsAfter != promptsBefore {
		t.Fatalf("matrix row 5 must never re-send: prompts before=%d after=%d", promptsBefore, promptsAfter)
	}
}

func TestReconcilerMatrixOfflineHostKeepsRunningWithinGrace(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	metadata := seedReconcileSession(t, fixture)

	orphanTurnID := "66666666-6666-6666-6666-666666666666"
	orphanMetadata := *metadata
	orphanMetadata.HostPromptStarted = true
	orphanMetadata.HostPromptItemID = "prompt-item-x"
	insertOrphanTurn(t, fixture, orphanTurnID, "matrix-row6-prompt", "running", "offline host input", &orphanMetadata)
	// Point the turn at a machine that is not online at all.
	if _, err := fixture.auth.db.Exec(`UPDATE agent_turns SET execution_machine_id='machine-offline' WHERE id=?`, orphanTurnID); err != nil {
		t.Fatal(err)
	}

	reconcilePassOnce(fixture.server)
	reconcilePassOnce(fixture.server)
	time.Sleep(300 * time.Millisecond)
	var status string
	if err := fixture.auth.db.QueryRow(`SELECT status FROM agent_turns WHERE id=?`, orphanTurnID).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "running" {
		t.Fatalf("status=%q — offline host within grace must keep the turn running", status)
	}
	// The offline clock must be tracked durably (crash-safe across a second
	// restart mid-reconcile).
	var offlineSince int64
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(host_offline_since,0) FROM agent_turns WHERE id=?`, orphanTurnID).Scan(&offlineSince); err != nil {
		t.Fatal(err)
	}
	if offlineSince == 0 {
		t.Fatal("host_offline_since must be recorded durably")
	}
}

func TestReconcilerMatrixOfflineHostBeyondGraceInterrupts(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	t.Setenv("YH_BOT_HOST_OFFLINE_GRACE_MS", "200")
	metadata := seedReconcileSession(t, fixture)

	orphanTurnID := "77777777-7777-7777-7777-777777777777"
	orphanMetadata := *metadata
	orphanMetadata.HostPromptStarted = true
	orphanMetadata.HostPromptItemID = "prompt-item-y"
	insertOrphanTurn(t, fixture, orphanTurnID, "matrix-row7-prompt", "running", "offline timeout input", &orphanMetadata)
	if _, err := fixture.auth.db.Exec(`UPDATE agent_turns SET execution_machine_id='machine-offline' WHERE id=?`, orphanTurnID); err != nil {
		t.Fatal(err)
	}

	reconcilePassOnce(fixture.server)
	waitTurnStatus(t, fixture.server, orphanTurnID, "interrupted")
	errorText := turnErrorText(t, fixture, orphanTurnID)
	if !strings.Contains(errorText, "host_offline_timeout") {
		t.Fatalf("interruption reason=%q, want host_offline_timeout", errorText)
	}
}

func TestReconcilerMatrixOfflineHostRecoveryResumesAfterReconnect(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	metadata := seedReconcileSession(t, fixture)
	ctx := context.Background()

	// Register a second machine that starts offline (no relay connection).
	const offlineMachine = "machine-flapping"
	if _, _, err := fixture.auth.EnsureHost(ctx, HostRegistration{OrganizationID: fixture.orgID, MachineID: offlineMachine, Name: "Flapping"}, fixture.userID); err != nil {
		t.Fatal(err)
	}

	orphanTurnID := "88888888-8888-8888-8888-888888888888"
	orphanMetadata := *metadata
	orphanMetadata.HostPromptStarted = false
	orphanMetadata.HostPromptItemID = ""
	orphanMetadata.HostTurnID = ""
	orphanMetadata.ChatSessionID = ""
	orphanMetadata.Target.MachineID = offlineMachine
	insertOrphanTurn(t, fixture, orphanTurnID, "matrix-flap-prompt", "running", "offline reconnect input", &orphanMetadata)
	if _, err := fixture.auth.db.Exec(`UPDATE agent_turns SET execution_machine_id=? WHERE id=?`, offlineMachine, orphanTurnID); err != nil {
		t.Fatal(err)
	}

	// While offline the turn must stay running.
	reconcilePassOnce(fixture.server)
	time.Sleep(150 * time.Millisecond)
	var status string
	if err := fixture.auth.db.QueryRow(`SELECT status FROM agent_turns WHERE id=?`, orphanTurnID).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "running" {
		t.Fatalf("status=%q while host offline within grace", status)
	}

	// Bring the machine online through the real relay; the never-sent prompt
	// may now be sent exactly once.
	fake2 := newFakeHostWorkspaceService()
	fake2Ctx, fake2Cancel := context.WithCancel(context.Background())
	t.Cleanup(fake2Cancel)
	jwt := mintControlJWT(t, fixture.key, "http://control.test", fixture.userID, []string{fixture.orgID})
	hostID := fixture.orgID + ":" + offlineMachine
	startFakeHostWorkspaceService(t, fake2Ctx, fixture.server, fixtureServerURL(fixture), hostID, jwt, fake2)

	// The reconcile goroutine spawned by the first pass is still looping in
	// the background; wait for the recovery to complete through it.
	waitTurnStatus(t, fixture.server, orphanTurnID, "completed")
	_, prompts2, _, _, _ := fake2.counts()
	if prompts2 != 1 {
		t.Fatalf("reconnected machine prompts=%d, want exactly 1", prompts2)
	}
}

func fixtureServerURL(fixture *hostWorkspaceFixture) string {
	// The fixture server is the control plane's httptest server; the fake
	// host dialer uses server.relayURL, which the fixture sets.
	return fixture.server.relayURL
}

func TestReconcilerNonHostRunningTurnIsInterrupted(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	// A running turn with no host-workspace execution kind executed fully
	// in-process before the restart; its runner is unrecoverable by
	// definition.
	stale := time.Now().UnixMilli() - 60_000
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
		"orphan-local-turn", fixture.orgID, fixture.agentID, fixture.sessionID, "orphan-local-prompt", fixture.userID, "running", "local work", stale, stale, "local", "local")
	if err != nil {
		t.Fatal(err)
	}
	reconcilePassOnce(fixture.server)
	waitTurnStatus(t, fixture.server, "orphan-local-turn", "interrupted")
	errorText := turnErrorText(t, fixture, "orphan-local-turn")
	if !strings.Contains(errorText, "control plane restarted") {
		t.Fatalf("error=%q", errorText)
	}
}

func TestReconcilerQueuedOrphanTurnResumesExecution(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	// A turn minted but never started (the classic crash window between the
	// INSERT and the goroutine spawn). It is provably unsent — the executor
	// had not even begun — so execution is correct and prompt-safe.
	stale := time.Now().UnixMilli() - 60_000
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		"orphan-queued-turn", fixture.orgID, fixture.agentID, fixture.sessionID, "orphan-queued-prompt", fixture.userID, "queued", "queued orphan work", stale, stale,
		"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1")
	if err != nil {
		t.Fatal(err)
	}
	reconcilePassOnce(fixture.server)
	waitTurnStatus(t, fixture.server, "orphan-queued-turn", "completed")
	_, prompts, _, _, _ := fixture.fake.counts()
	if prompts != 1 {
		t.Fatalf("prompts=%d, want exactly 1 for the queued orphan", prompts)
	}
}

func TestReconcilerDoesNotTouchTurnsWithLiveRunners(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	stale := time.Now().UnixMilli() - 60_000
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
		"live-runner-turn", fixture.orgID, fixture.agentID, fixture.sessionID, "live-runner-prompt", fixture.userID, "running", "live work", stale, stale, "local", "local")
	if err != nil {
		t.Fatal(err)
	}
	// Register a live in-process runner exactly as the real runner does.
	cancelCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	_ = cancelCtx
	fixture.server.botTurns.register(fixture.sessionID, "live-runner-turn", cancel)
	defer fixture.server.botTurns.unregister(fixture.sessionID)

	reconcilePassOnce(fixture.server)
	time.Sleep(150 * time.Millisecond)
	var status string
	if err := fixture.auth.db.QueryRow(`SELECT status FROM agent_turns WHERE id='live-runner-turn'`).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "running" {
		t.Fatalf("turn with a live runner was disturbed: status=%q", status)
	}
}

func TestReconcilerDispatchesInboxRowInsertedBeforeRestart(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	// The classic restart window: the inbox row inserted atomically, then the
	// process died before dispatch. The prompt never executed, so the
	// reconciler must dispatch it exactly once.
	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO bot_inbox(prompt_id,organization_id,agent_id,session_id,user_id,text,target_snapshot,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		"restart-inbox-1", fixture.orgID, fixture.agentID, fixture.sessionID, fixture.userID, "restart inbox work", "{}", botInboxStatusPending, now, now)
	if err != nil {
		t.Fatal(err)
	}
	reconcilePassOnce(fixture.server)
	// The pass dispatches synchronously: a turn must exist immediately.
	var turnID string
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if err := fixture.auth.db.QueryRow(`SELECT id FROM agent_turns WHERE session_id=? AND prompt_id='restart-inbox-1'`, fixture.sessionID).Scan(&turnID); err == nil && turnID != "" {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if turnID == "" {
		t.Fatal("restart inbox row was never dispatched to a turn")
	}
	waitTurnStatus(t, fixture.server, turnID, "completed")
	// The terminal mirror syncs the inbox row itself.
	for pass := 0; pass < 3; pass++ {
		reconcilePassOnce(fixture.server)
	}
	row, err := getBotInboxRow(context.Background(), fixture.auth.db, "restart-inbox-1")
	if err != nil || row == nil {
		t.Fatalf("inbox row missing: %v", err)
	}
	if row.Status != botInboxStatusCompleted {
		t.Fatalf("inbox status=%q, want completed after terminal mirror", row.Status)
	}
	_, prompts, _, _, _ := fixture.fake.counts()
	if prompts != 1 {
		t.Fatalf("prompts=%d — the restart inbox row must execute exactly once", prompts)
	}
}

func TestReconcilerRecyclesOrphanedExecutingClaim(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	t.Setenv("YH_BOT_INBOX_CLAIM_GRACE_MS", "50")
	// An executing inbox row whose turn was never minted: the process died in
	// the handoff window. agent_turns is append-only, so the missing turn is
	// proof the prompt never executed — recycling is safe.
	old := time.Now().UnixMilli() - 5_000
	_, err := fixture.auth.db.Exec(`INSERT INTO bot_inbox(prompt_id,organization_id,agent_id,session_id,user_id,text,target_snapshot,status,attempts,created_at,updated_at,started_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
		"orphan-claim-1", fixture.orgID, fixture.agentID, fixture.sessionID, fixture.userID, "orphaned claim work", "{}", botInboxStatusExecuting, 1, old, old, old)
	if err != nil {
		t.Fatal(err)
	}
	reconcilePassOnce(fixture.server)
	row, err := getBotInboxRow(context.Background(), fixture.auth.db, "orphan-claim-1")
	if err != nil || row == nil {
		t.Fatal("row missing")
	}
	// After recycling, the same pass or the next one redispatches the row.
	deadline := time.Now().Add(4 * time.Second)
	var turnID string
	for time.Now().Before(deadline) {
		reconcilePassOnce(fixture.server)
		if err := fixture.auth.db.QueryRow(`SELECT id FROM agent_turns WHERE prompt_id='orphan-claim-1'`).Scan(&turnID); err == nil && turnID != "" {
			break
		}
		time.Sleep(40 * time.Millisecond)
	}
	if turnID == "" {
		t.Fatal("orphaned claim was never recycled into a real execution")
	}
	waitTurnStatus(t, fixture.server, turnID, "completed")
	_, prompts, _, _, _ := fixture.fake.counts()
	if prompts != 1 {
		t.Fatalf("prompts=%d — recycled claim must execute exactly once", prompts)
	}
	if !strings.Contains(row.History, "") {
		_ = row
	}
	finalRow, _ := getBotInboxRow(context.Background(), fixture.auth.db, "orphan-claim-1")
	if !strings.Contains(finalRow.History, "recycle_orphaned_claim") {
		t.Fatalf("audit history missing recycle entry: %s", finalRow.History)
	}
}

func TestStartBotReconcilerLoopDrivesEndToEnd(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	t.Setenv("YH_BOT_RECONCILE_INTERVAL_MS", "50")
	// The continuous loop itself, exactly as the lead wires it at startup:
	// a pending inbox row inserted "pre-restart" must be dispatched,
	// executed and mirrored without any manual pass driving.
	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO bot_inbox(prompt_id,organization_id,agent_id,session_id,user_id,text,target_snapshot,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		"loop-inbox-1", fixture.orgID, fixture.agentID, fixture.sessionID, fixture.userID, "loop driven work", "{}", botInboxStatusPending, now, now)
	if err != nil {
		t.Fatal(err)
	}
	loopCtx, stopLoop := context.WithCancel(context.Background())
	defer stopLoop()
	fixture.server.StartBotReconciler(loopCtx)

	deadline := time.Now().Add(5 * time.Second)
	var turnID string
	for time.Now().Before(deadline) {
		if err := fixture.auth.db.QueryRow(`SELECT id FROM agent_turns WHERE prompt_id='loop-inbox-1'`).Scan(&turnID); err == nil && turnID != "" {
			break
		}
		time.Sleep(40 * time.Millisecond)
	}
	if turnID == "" {
		t.Fatal("continuous loop never dispatched the inbox row")
	}
	waitTurnStatus(t, fixture.server, turnID, "completed")
	// The loop's mirror duty must terminalize the inbox row without any
	// manual pass.
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		row, err := getBotInboxRow(context.Background(), fixture.auth.db, "loop-inbox-1")
		if err == nil && row != nil && row.Status == botInboxStatusCompleted {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	row, _ := getBotInboxRow(context.Background(), fixture.auth.db, "loop-inbox-1")
	t.Fatalf("inbox row never mirrored to completed by the loop: status=%q", row.Status)
}

func TestReconcilerBackfillsErrorClassOnTerminalTurns(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	applyG2Migrations(t, fixture.auth)
	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,error,created_at,updated_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
		"backfill-turn", fixture.orgID, fixture.agentID, fixture.sessionID, "backfill-prompt", fixture.userID, "failed", "x", "host unreachable: relay offline", now-5000, now-4000, now-4000)
	if err != nil {
		t.Fatal(err)
	}
	reconcilePassOnce(fixture.server)
	var errorClass string
	var durationMS int64
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(error_class,''),COALESCE(duration_ms,0) FROM agent_turns WHERE id='backfill-turn'`).Scan(&errorClass, &durationMS); err != nil {
		t.Fatal(err)
	}
	if errorClass != "host_unreachable" {
		t.Fatalf("error_class=%q", errorClass)
	}
	if durationMS != 1000 {
		t.Fatalf("duration_ms=%d", durationMS)
	}
}
