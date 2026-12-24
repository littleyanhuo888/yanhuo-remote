package control

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

// helper to simulate a Desktop restart that closed oldSessionID and reopened
// a new live chatSessionId sharing the exact same harnessSessionId in a target
// workspace.
func simulateDesktopRestartSuccessor(fake *fakeHostWorkspaceService, oldSessionID, newWorkspaceID string) string {
	fake.mu.Lock()
	defer fake.mu.Unlock()
	old := fake.sessions[oldSessionID]
	if old == nil {
		return ""
	}
	old.live = false
	old.status = "closed"
	old.closedAt = time.Now().UnixMilli()
	if newWorkspaceID == "" {
		newWorkspaceID = old.scopeID
	}
	fake.nextSession++
	newID := "host-chat-" + string(rune('0'+fake.nextSession))
	if fake.nextSession >= 10 {
		newID = "host-chat-successor-" + time.Now().Format("150405.000000")
	}
	fake.sessions[newID] = &fakeHostChatSession{
		id:               newID,
		scopeID:          newWorkspaceID,
		harness:          old.harness,
		harnessSessionID: old.harnessSessionID,
		agentConfigID:    old.agentConfigID,
		epoch:            "epoch-reopened",
		status:           "idle",
		live:             true,
		pendingTurns:     map[string]bool{},
		pendingApprovals: map[string]string{},
		subscribers:      map[chan string]bool{},
	}
	fake.notifyLocked()
	return newID
}

// TestLevel5ScenarioGDesktopRestartChatSessionIdDriftReResolution verifies
// that when Desktop restarts and reopens a session under a new chatSessionId
// sharing the same (org, machine, workspace, harnessSessionId, engine), Bot's
// state query, attach takeover, approval, and continuation all re-resolve
// cleanly from the stale chatSessionId without creating an unrelated session.
func TestLevel5ScenarioGDesktopRestartChatSessionIdDriftReResolution(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx := context.Background()
	desktop := fixture.desktop()

	oldSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
	desktop.prompt(t, ctx, oldSessionID, "initial work before desktop restart")
	fixture.fake.mu.Lock()
	harnessID := fixture.fake.sessions[oldSessionID].harnessSessionID
	fixture.fake.mu.Unlock()
	if harnessID == "" {
		t.Fatal("expected durable harnessSessionId on desktop session")
	}

	// Desktop restarts: oldSessionID is closed and reopened as newSessionID
	// with the exact same harnessSessionId in ws-1.
	newSessionID := simulateDesktopRestartSuccessor(fixture.fake, oldSessionID, "ws-1")
	if newSessionID == "" || newSessionID == oldSessionID {
		t.Fatalf("expected distinct successor chatSessionId, got %q", newSessionID)
	}

	// Desktop starts a running approval-needed task on the reopened session.
	desktop.prompt(t, ctx, newSessionID, "approval-needed after desktop restart")
	approvalID := fixture.fake.pendingApprovalID(newSessionID)
	if approvalID == "" {
		t.Fatal("expected pending approval on reopened session")
	}

	// 1. State query using STALE oldSessionID re-resolves cleanly to newSessionID.
	state, err := fixture.server.hostSessionStateAPI(ctx, fixture.userID, map[string]any{
		"chatSessionId":   oldSessionID,
		"executionTarget": map[string]any{"machineId": fixture.machineID, "workspaceId": "ws-1"},
	})
	if err != nil {
		t.Fatalf("hostSessionStateAPI with stale chatSessionId failed: %v", err)
	}
	if state["reResolved"] != true || state["requestedChatSessionId"] != oldSessionID || state["resolvedChatSessionId"] != newSessionID {
		t.Fatalf("expected re-resolution %s -> %s, got %v", oldSessionID, newSessionID, state)
	}
	summary, ok := state["session"].(*hostSessionSummary)
	if !ok || summary.ChatSessionID != newSessionID || summary.HarnessSessionID != harnessID || len(summary.PendingApprovals) != 1 {
		t.Fatalf("unexpected re-resolved summary: %+v", summary)
	}

	// 2. Attach using STALE oldSessionID re-resolves to newSessionID, mirrors
	// the approval, and Bot approves it without creating any replacement session.
	attached, err := fixture.server.attachHostSessionAPI(ctx, fixture.userID, map[string]any{
		"sessionId":       fixture.sessionID,
		"chatSessionId":   oldSessionID,
		"promptId":        "attach-stale-drift",
		"executionTarget": map[string]any{"machineId": fixture.machineID, "workspaceId": "ws-1"},
	})
	if err != nil {
		t.Fatalf("attachHostSessionAPI with stale chatSessionId failed: %v", err)
	}
	if attached["reResolved"] != true || attached["chatSessionId"] != newSessionID || attached["harnessSessionId"] != harnessID {
		t.Fatalf("expected attach re-resolution to %s, got %v", newSessionID, attached)
	}
	attachTurnID := attached["turnId"].(string)
	waitForMirroredApproval(t, fixture, approvalID)
	if _, err := fixture.server.respondAgentSessionApproval(ctx, fixture.userID, fixture.sessionID, approvalID, map[string]any{"type": "accept"}); err != nil {
		t.Fatalf("respondAgentSessionApproval after drift re-resolution: %v", err)
	}
	waitTurnStatus(t, fixture.server, attachTurnID, "completed")

	// 3. Continue using STALE oldSessionID re-resolves to live newSessionID
	// without calling createSession again.
	createsBefore, promptsBefore, _, _, _ := fixture.fake.counts()
	cont, err := fixture.server.promptAgentSessionOnHostSession(ctx, fixture.userID, fixture.sessionID, "continue-stale-drift", "bot continues after drift", oldSessionID, nil)
	if err != nil {
		t.Fatalf("promptAgentSessionOnHostSession with stale chatSessionId: %v", err)
	}
	contTurnID := cont["turnId"].(string)
	waitTurnStatus(t, fixture.server, contTurnID, "completed")

	createsAfter, promptsAfter, _, _, _ := fixture.fake.counts()
	if createsAfter != createsBefore {
		t.Fatalf("stale chatSessionId continuation must reuse live successor, not create a session (%d -> %d)", createsBefore, createsAfter)
	}
	if promptsAfter != promptsBefore+1 {
		t.Fatalf("expected 1 prompt on live successor, got %d -> %d", promptsBefore, promptsAfter)
	}
	turnState, err := fixture.server.hostSessionTurnStateAPI(ctx, fixture.userID, contTurnID)
	if err != nil {
		t.Fatalf("hostSessionTurnStateAPI: %v", err)
	}
	if turnState["chatSessionId"] != newSessionID || turnState["harnessSessionId"] != harnessID {
		t.Fatalf("continuation bound to wrong session: %v", turnState)
	}
}

// TestLevel5ScenarioGAmbiguousSuccessorSessionsRefusedExplicitly verifies that
// if multiple live sessions share the same harnessSessionId in the same
// workspace, Bot refuses explicitly with CONFLICT + structured candidate list
// across state, attach, and continuation — never guessing.
func TestLevel5ScenarioGAmbiguousSuccessorSessionsRefusedExplicitly(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx := context.Background()
	desktop := fixture.desktop()

	oldSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
	desktop.prompt(t, ctx, oldSessionID, "turn before fork")

	succA := simulateDesktopRestartSuccessor(fixture.fake, oldSessionID, "ws-1")
	succB := simulateDesktopRestartSuccessor(fixture.fake, oldSessionID, "ws-1")
	if succA == "" || succB == "" || succA == succB {
		t.Fatalf("expected two distinct live successors, got %q and %q", succA, succB)
	}

	target := map[string]any{"machineId": fixture.machineID, "workspaceId": "ws-1"}
	createsBefore, promptsBefore, _, _, _ := fixture.fake.counts()

	// 1. State query refuses with CONFLICT + candidates.
	_, err := fixture.server.hostSessionStateAPI(ctx, fixture.userID, map[string]any{
		"chatSessionId":   oldSessionID,
		"executionTarget": target,
	})
	if err == nil || !isAmbiguousSessionError(err) {
		t.Fatalf("expected ambiguous session error from hostSessionStateAPI, got %v", err)
	}
	code, _, httpStatus := trpcErrorDetails(err)
	extra := trpcErrorExtra(err)
	if code != "CONFLICT" || httpStatus != 409 || extra["reason"] != "ambiguous_successor_sessions" {
		t.Fatalf("unexpected ambiguous error shape: code=%s status=%d extra=%v", code, httpStatus, extra)
	}
	candidates, _ := extra["candidates"].([]map[string]any)
	if len(candidates) != 2 {
		t.Fatalf("expected 2 structured candidates, got %v", extra["candidates"])
	}

	// 2. Attach refuses synchronously with CONFLICT.
	_, err = fixture.server.attachHostSessionAPI(ctx, fixture.userID, map[string]any{
		"sessionId":       fixture.sessionID,
		"chatSessionId":   oldSessionID,
		"promptId":        "attach-ambiguous",
		"executionTarget": target,
	})
	if err == nil || !isAmbiguousSessionError(err) {
		t.Fatalf("expected ambiguous session error from attachHostSessionAPI, got %v", err)
	}

	// 3. Explicit continuation fails without guessing or creating a session.
	cont, err := fixture.server.promptAgentSessionOnHostSession(ctx, fixture.userID, fixture.sessionID, "continue-ambiguous", "should refuse", oldSessionID, nil)
	if err != nil {
		t.Fatalf("queue continuation: %v", err)
	}
	waitTurnStatus(t, fixture.server, cont["turnId"].(string), "failed")
	var errText string
	_ = fixture.auth.db.QueryRow(`SELECT COALESCE(error,'') FROM agent_turns WHERE id=?`, cont["turnId"]).Scan(&errText)
	if !strings.Contains(errText, "multiple live sessions") {
		t.Fatalf("expected ambiguity refusal error, got %q", errText)
	}
	assertNoHostSideEffects(t, fixture.fake, createsBefore, promptsBefore)
}

// TestLevel5ScenarioGCrossWorkspaceSuccessorIsNeverReResolved proves that a
// live session with the same harnessSessionId in ANOTHER workspace is never
// selected during drift re-resolution.
func TestLevel5ScenarioGCrossWorkspaceSuccessorIsNeverReResolved(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx := context.Background()
	desktop := fixture.desktop()

	oldSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
	desktop.prompt(t, ctx, oldSessionID, "work in ws-1")
	_ = simulateDesktopRestartSuccessor(fixture.fake, oldSessionID, "ws-other")

	target := map[string]any{"machineId": fixture.machineID, "workspaceId": "ws-1"}
	state, err := fixture.server.hostSessionStateAPI(ctx, fixture.userID, map[string]any{
		"chatSessionId":   oldSessionID,
		"executionTarget": target,
	})
	if err != nil {
		t.Fatalf("hostSessionStateAPI on closed session should return closed row, got %v", err)
	}
	if state["reResolved"] == true || state["resolvedChatSessionId"] != oldSessionID {
		t.Fatalf("must NEVER re-resolve to another workspace's session: %v", state)
	}
	_, attachErr := fixture.server.attachHostSessionAPI(ctx, fixture.userID, map[string]any{
		"sessionId":       fixture.sessionID,
		"chatSessionId":   oldSessionID,
		"promptId":        "attach-cross-ws-successor",
		"executionTarget": target,
	})
	if attachErr == nil || !strings.Contains(attachErr.Error(), "not live") {
		t.Fatalf("attach must refuse dead ws-1 session instead of jumping to ws-other, got %v", attachErr)
	}
}

// TestLevel5ScenarioHInboundBotChannelAndDMFullTakeoverE2E proves the REAL
// inbound Bot message path over HTTP channelMessage.send (both DM and @bot
// channel mentions):
//
//	/help, /machines, /machine, /workspaces, /workspace, /catalog, /model,
//	/sessions, /attach, /status, /approvals, /approve, duplicate /approve,
//	conflicting /reject, /continue, plain follow-up prompt, duplicate inbound
//	clientId dedup, /cancel, /results, @bot channel mention, and invalid target
//	refusal.
func TestLevel5ScenarioHInboundBotChannelAndDMFullTakeoverE2E(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx := context.Background()
	desktop := fixture.desktop()
	base := fixture.server.relayURL
	token := mintControlJWT(t, fixture.key, "http://control.test", fixture.userID, []string{fixture.orgID})

	sendDM := func(clientID, body string) map[string]any {
		t.Helper()
		status, rows := postTRPCTestRaw(t, base, token, "channelMessage.send", map[string]any{
			"channelId":    fixture.channelID,
			"body":         body,
			"clientId":     clientID,
			"mentionedIds": []string{},
		})
		if status != http.StatusOK {
			t.Fatalf("channelMessage.send(%q) HTTP %d: %v", body, status, rows)
		}
		return trpcData(t, rows)
	}
	latestBotReply := func() string {
		t.Helper()
		var body string
		err := fixture.auth.db.QueryRow(`SELECT body FROM channel_messages WHERE channel_id=? AND author_id=? ORDER BY seq DESC LIMIT 1`, fixture.channelID, fixture.agentID).Scan(&body)
		if err != nil {
			t.Fatalf("query latest bot reply: %v", err)
		}
		return body
	}

	// 1. /help, /machines, /machine, /workspaces, /workspace, /catalog, /model
	sendDM("dm-help", "/help")
	if reply := latestBotReply(); !strings.Contains(reply, "/machines") || !strings.Contains(reply, "/attach") {
		t.Fatalf("unexpected /help reply: %q", reply)
	}

	sendDM("dm-machines", "/machines")
	if reply := latestBotReply(); !strings.Contains(reply, fixture.machineID) || !strings.Contains(reply, "online") {
		t.Fatalf("unexpected /machines reply: %q", reply)
	}

	sendDM("dm-machine", "/machine "+fixture.machineID)
	if reply := latestBotReply(); !strings.Contains(reply, "Selected machine") {
		t.Fatalf("unexpected /machine reply: %q", reply)
	}

	sendDM("dm-workspaces", "/workspaces")
	if reply := latestBotReply(); !strings.Contains(reply, "ws-1") {
		t.Fatalf("unexpected /workspaces reply: %q", reply)
	}

	sendDM("dm-workspace", "/workspace ws-1")
	if reply := latestBotReply(); !strings.Contains(reply, "Selected workspace") || !strings.Contains(reply, "ws-1") {
		t.Fatalf("unexpected /workspace reply: %q", reply)
	}

	sendDM("dm-catalog", "/catalog")
	if reply := latestBotReply(); !strings.Contains(reply, "config-yanhuo") || !strings.Contains(reply, "test-model") {
		t.Fatalf("unexpected /catalog reply: %q", reply)
	}

	sendDM("dm-model", "/model test-model medium")
	if reply := latestBotReply(); !strings.Contains(reply, "Selected model") || !strings.Contains(reply, "test-model") {
		t.Fatalf("unexpected /model reply: %q", reply)
	}

	// 2. Desktop creates a session and hits an approval gate.
	chatSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
	desktopStream := desktop.openStream(t, ctx, chatSessionID)
	desktop.prompt(t, ctx, chatSessionID, "approval-needed from desktop")
	approvalID := fixture.fake.pendingApprovalID(chatSessionID)
	if approvalID == "" {
		t.Fatal("desktop prompt did not create pending approval")
	}

	// 3. /sessions lists Desktop's session, /attach takes it over, /status & /approvals inspect it.
	sendDM("dm-sessions", "/sessions")
	if reply := latestBotReply(); !strings.Contains(reply, chatSessionID) {
		t.Fatalf("/sessions reply did not include desktop session %s: %q", chatSessionID, reply)
	}

	sendDM("dm-attach", "/attach "+chatSessionID)
	if reply := latestBotReply(); !strings.Contains(reply, "Attached to host session") || !strings.Contains(reply, chatSessionID) {
		t.Fatalf("unexpected /attach reply: %q", reply)
	}
	waitForMirroredApproval(t, fixture, approvalID)

	sendDM("dm-status", "/status")
	if reply := latestBotReply(); !strings.Contains(reply, chatSessionID) || !strings.Contains(reply, "Pending approvals: 1") {
		t.Fatalf("unexpected /status reply: %q", reply)
	}

	sendDM("dm-approvals", "/approvals")
	if reply := latestBotReply(); !strings.Contains(reply, approvalID) {
		t.Fatalf("unexpected /approvals reply: %q", reply)
	}

	// 4. /approve approves on the real Host, Desktop sees accept & completion.
	sendDM("dm-approve", "/approve "+approvalID)
	if reply := latestBotReply(); !strings.Contains(reply, "accept") {
		t.Fatalf("unexpected /approve reply: %q", reply)
	}
	desktopStream.waitFor(t, 3*time.Second, "desktop stream sees inbound /approve accept", func(envelopes []hostChatEnvelope) bool {
		item, _, found := approvalItem(envelopes, approvalID)
		if !found || item.Status != "answered" {
			return false
		}
		var dec map[string]any
		_ = json.Unmarshal(item.Decision, &dec)
		return dec["type"] == "accept"
	})

	// 5. Duplicate /approve is idempotent; conflicting /reject is refused.
	sendDM("dm-approve-dup", "/approve "+approvalID)
	if reply := latestBotReply(); !strings.Contains(reply, "deduplicated") {
		t.Fatalf("expected deduplicated reply on repeat /approve, got %q", reply)
	}
	if len(fixture.fake.approvalInputs) != 1 {
		t.Fatalf("repeat /approve must not call host again; approvalInputs=%d", len(fixture.fake.approvalInputs))
	}
	sendDM("dm-reject-conflict", "/reject "+approvalID)
	if reply := latestBotReply(); !strings.Contains(reply, "refused") || !strings.Contains(reply, "already been answered") {
		t.Fatalf("conflicting /reject must report refusal, got %q", reply)
	}

	// 6. /continue sends a real prompt into the SAME Host chatSessionId.
	createsBeforeContinue, promptsBeforeContinue, _, _, _ := fixture.fake.counts()
	sendDM("dm-continue", "/continue inbound continue prompt")
	fixture.fake.waitFor(t, 3*time.Second, "host receives /continue prompt", func() bool {
		return len(fixture.fake.promptInputs) == promptsBeforeContinue+1
	})
	var continueTurnID string
	_ = fixture.auth.db.QueryRow(`SELECT id FROM agent_turns WHERE session_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1`, fixture.sessionID).Scan(&continueTurnID)
	waitTurnStatus(t, fixture.server, continueTurnID, "completed")

	// 7. Plain non-command inbound DM text uses durable host_target_binding on
	// the SAME Host chatSessionId — and resending the same clientId deduplicates!
	sendDM("dm-plain-1", "plain follow up via dm")
	fixture.fake.waitFor(t, 3*time.Second, "host receives plain follow-up prompt", func() bool {
		return len(fixture.fake.promptInputs) == promptsBeforeContinue+2
	})
	var plainTurnID string
	_ = fixture.auth.db.QueryRow(`SELECT id FROM agent_turns WHERE session_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1`, fixture.sessionID).Scan(&plainTurnID)
	waitTurnStatus(t, fixture.server, plainTurnID, "completed")

	// Duplicate webhook/channelMessage.send delivery with the exact same clientId!
	sendDM("dm-plain-1", "plain follow up via dm")
	time.Sleep(100 * time.Millisecond)
	createsAfterPlain, promptsAfterPlain, _, _, _ := fixture.fake.counts()
	if createsAfterPlain != createsBeforeContinue {
		t.Fatalf("inbound continuation & plain follow-up must reuse desktop session (%d -> %d)", createsBeforeContinue, createsAfterPlain)
	}
	if promptsAfterPlain != promptsBeforeContinue+2 {
		t.Fatalf("duplicate inbound clientId must not duplicate host prompt: got %d prompts, want %d", promptsAfterPlain, promptsBeforeContinue+2)
	}

	// 8. /cancel interrupts a running Desktop task on the bound Host session.
	desktop.prompt(t, ctx, chatSessionID, "wait-for-completion before inbound cancel")
	runningHostTurn := fixture.fake.runningTurnID(chatSessionID)
	if runningHostTurn == "" {
		t.Fatal("expected running desktop turn before /cancel")
	}
	sendDM("dm-cancel", "/cancel")
	if reply := latestBotReply(); !strings.Contains(strings.ToLower(reply), "cancel") && !strings.Contains(strings.ToLower(reply), "interrupt") {
		t.Fatalf("unexpected /cancel reply: %q", reply)
	}
	desktopStream.waitFor(t, 3*time.Second, "desktop sees host turn interrupted by inbound /cancel", func(envelopes []hostChatEnvelope) bool {
		turn, found := latestTurn(envelopes, runningHostTurn)
		return found && turn.Status == "interrupted"
	})

	// 9. /results returns durable Host journal history.
	sendDM("dm-results", "/results")
	if reply := latestBotReply(); !strings.Contains(reply, "plain follow up via dm") && !strings.Contains(reply, "Turns (") {
		t.Fatalf("unexpected /results reply: %q", reply)
	}

	// 10. Invalid target via inbound /machine is refused cleanly with zero fallback.
	sendDM("dm-bad-machine", "/machine machine-unauthorized")
	if reply := latestBotReply(); !strings.Contains(reply, "refused") {
		t.Fatalf("expected refusal reply for unauthorized machine, got %q", reply)
	}

	// 11. @bot channel mention path works end-to-end in a group channel!
	desc := "ops"
	groupChannelID, err := fixture.auth.CreateChannel(ctx, fixture.userID, fixture.orgID, "ops-bot-channel", &desc, "public", []string{fixture.agentID})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	status, rows := postTRPCTestRaw(t, base, token, "channelMessage.send", map[string]any{
		"channelId":    groupChannelID,
		"body":         "@bot /machines",
		"clientId":     "group-mention-machines",
		"mentionedIds": []string{fixture.agentID},
	})
	if status != http.StatusOK {
		t.Fatalf("group @bot /machines HTTP %d: %v", status, rows)
	}
	var groupReply string
	if err := fixture.auth.db.QueryRow(`SELECT body FROM channel_messages WHERE channel_id=? AND author_id=? ORDER BY seq DESC LIMIT 1`, groupChannelID, fixture.agentID).Scan(&groupReply); err != nil {
		t.Fatalf("query group bot reply: %v", err)
	}
	if !strings.Contains(groupReply, fixture.machineID) || !strings.Contains(groupReply, "online") {
		t.Fatalf("unexpected group @bot /machines reply: %q", groupReply)
	}
}

// TestLevel5ScenarioIHostRestartAndControlPlaneRestartResumeAndIdempotency
// verifies:
//  1. Host restart leaves session dead with no live successor -> attach fails
//     with CONFLICT (never creates session), while promptAgentSessionOnHostSession
//     resumes via harnessSessionId cleanly into a resumed session.
//  2. controld restart mid-attach reconciles both already-completed AND
//     still-running Host turns without re-sending any prompt.
//  3. Repeat identical approval is deduplicated without hitting Host again;
//     opposite decision returns CONFLICT 409.
func TestLevel5ScenarioIHostRestartAndControlPlaneRestartResumeAndIdempotency(t *testing.T) {
	t.Run("host_restart_resumes_via_harnessSessionId", func(t *testing.T) {
		fixture := newHostWorkspaceFixture(t, nil)
		ctx := context.Background()
		desktop := fixture.desktop()

		deadSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
		desktop.prompt(t, ctx, deadSessionID, "work before host restart")
		fixture.fake.mu.Lock()
		harnessID := fixture.fake.sessions[deadSessionID].harnessSessionID
		fixture.fake.sessions[deadSessionID].live = false
		fixture.fake.sessions[deadSessionID].status = "dead"
		fixture.fake.mu.Unlock()

		// Attach refuses dead session without creating a replacement.
		createsBefore, promptsBefore, _, _, _ := fixture.fake.counts()
		_, err := fixture.server.attachHostSessionAPI(ctx, fixture.userID, map[string]any{
			"sessionId":       fixture.sessionID,
			"chatSessionId":   deadSessionID,
			"promptId":        "attach-dead",
			"executionTarget": map[string]any{"machineId": fixture.machineID, "workspaceId": "ws-1"},
		})
		if err == nil || !strings.Contains(err.Error(), "not live") {
			t.Fatalf("attach on dead session must fail with CONFLICT, got %v", err)
		}
		assertNoHostSideEffects(t, fixture.fake, createsBefore, promptsBefore)

		// Continuation resumes cleanly via createSession(resume={harnessSessionId, replacesSessionId}).
		cont, err := fixture.server.promptAgentSessionOnHostSession(ctx, fixture.userID, fixture.sessionID, "resume-after-host-restart", "continue after host restart", deadSessionID, nil)
		if err != nil {
			t.Fatalf("promptAgentSessionOnHostSession resume: %v", err)
		}
		contTurnID := cont["turnId"].(string)
		waitTurnStatus(t, fixture.server, contTurnID, "completed")

		fixture.fake.mu.Lock()
		lastCreate := fixture.fake.createInputs[len(fixture.fake.createInputs)-1]
		fixture.fake.mu.Unlock()
		resumeMap, _ := lastCreate["resume"].(map[string]any)
		if resumeMap["harnessSessionId"] != harnessID || resumeMap["replacesSessionId"] != deadSessionID {
			t.Fatalf("expected resume with harnessSessionId=%s replacesSessionId=%s, got %v", harnessID, deadSessionID, lastCreate)
		}
		turnState, err := fixture.server.hostSessionTurnStateAPI(ctx, fixture.userID, contTurnID)
		if err != nil {
			t.Fatalf("hostSessionTurnStateAPI: %v", err)
		}
		if turnState["harnessSessionId"] != harnessID || turnState["chatSessionId"] == deadSessionID {
			t.Fatalf("expected resumed chatSessionId with same harnessSessionId %s, got %v", harnessID, turnState)
		}
	})

	t.Run("controld_restart_reconciles_completed_and_running_attach_turns", func(t *testing.T) {
		fixture := newHostWorkspaceFixture(t, nil)
		ctx := context.Background()
		desktop := fixture.desktop()

		// Case A: Host turn completes while controld was down.
		sessionA := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
		desktop.prompt(t, ctx, sessionA, "completed during controld restart")
		journalA := desktop.journal(t, ctx, sessionA)
		var hostTurnA string
		for _, env := range journalA {
			var ev hostChatDurableEvent
			if json.Unmarshal(env.Event, &ev) == nil && ev.Type == "turn" && ev.Turn != nil {
				hostTurnA = ev.Turn.ID
			}
		}
		metaA := newHostWorkspaceTurnMetadata(botExecutionTarget{
			Kind:        botExecutionTargetHostWorkspace,
			MachineID:   fixture.machineID,
			WorkspaceID: "ws-1",
			ProjectID:   "project-1",
			Harness:     defaultHostWorkspaceHarness,
		})
		metaA.Operation = hostTurnOperationAttach
		metaA.ChatSessionID = sessionA
		metaA.HostTurnID = hostTurnA
		metaA.ExplicitChatSessionID = true
		turnIDA := "attach-recover-completed-1"
		now := nowMillis()
		if _, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			turnIDA, fixture.orgID, fixture.agentID, fixture.sessionID, "recover-a", fixture.userID, "running", "[takeover]", now, now,
			botExecutionTargetHostWorkspace, botExecutionModeHost, fixture.machineID, "project-1", "ws-1", encodeHostWorkspaceTurnMetadata(metaA)); err != nil {
			t.Fatal(err)
		}
		promptsBefore := len(fixture.fake.promptInputs)
		if err := fixture.server.reconcileRecoveredHostWorkspaceTurn(ctx, recoveredBotTurn{
			id:               turnIDA,
			organizationID:   fixture.orgID,
			agentID:          fixture.agentID,
			sessionID:        fixture.sessionID,
			actingUserID:     fixture.userID,
			executionMachine: fixture.machineID,
			executorMetadata: encodeHostWorkspaceTurnMetadata(metaA),
		}); err != nil {
			t.Fatalf("reconcileRecoveredHostWorkspaceTurn(completed): %v", err)
		}
		waitTurnStatus(t, fixture.server, turnIDA, "completed")
		if len(fixture.fake.promptInputs) != promptsBefore {
			t.Fatalf("recovering completed attach turn must not re-send host prompts")
		}

		// Case B: Host turn is STILL running when controld restarts -> resumes following live stream.
		sessionB := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
		desktop.prompt(t, ctx, sessionB, "wait-for-completion across controld restart")
		hostTurnB := fixture.fake.runningTurnID(sessionB)
		metaB := *metaA
		metaB.ChatSessionID = sessionB
		metaB.HostTurnID = hostTurnB
		turnIDB := "attach-recover-running-1"
		if _, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			turnIDB, fixture.orgID, fixture.agentID, fixture.sessionID, "recover-b", fixture.userID, "running", "[takeover]", now, now,
			botExecutionTargetHostWorkspace, botExecutionModeHost, fixture.machineID, "project-1", "ws-1", encodeHostWorkspaceTurnMetadata(&metaB)); err != nil {
			t.Fatal(err)
		}
		promptsBeforeB := len(fixture.fake.promptInputs)
		if err := fixture.server.reconcileRecoveredHostWorkspaceTurn(ctx, recoveredBotTurn{
			id:               turnIDB,
			organizationID:   fixture.orgID,
			agentID:          fixture.agentID,
			sessionID:        fixture.sessionID,
			actingUserID:     fixture.userID,
			executionMachine: fixture.machineID,
			executorMetadata: encodeHostWorkspaceTurnMetadata(&metaB),
		}); err != nil {
			t.Fatalf("reconcileRecoveredHostWorkspaceTurn(running): %v", err)
		}
		fixture.fake.waitFor(t, 2*time.Second, "resumed attach opens live stream", func() bool {
			return fixture.fake.streamAttempts >= 1
		})
		fixture.fake.completePendingTurns("completed after controld restart")
		waitTurnStatus(t, fixture.server, turnIDB, "completed")
		if len(fixture.fake.promptInputs) != promptsBeforeB {
			t.Fatalf("resuming running attach turn must not re-send host prompts")
		}
		var responseB string
		_ = fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, turnIDB).Scan(&responseB)
		if !strings.Contains(responseB, "completed after controld restart") {
			t.Fatalf("resumed attach turn response=%q", responseB)
		}
	})

	t.Run("duplicate_approval_idempotency_and_conflict", func(t *testing.T) {
		fixture := newHostWorkspaceFixture(t, nil)
		ctx := context.Background()
		desktop := fixture.desktop()

		chatSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
		desktop.prompt(t, ctx, chatSessionID, "approval-needed idempotency check")
		approvalID := fixture.fake.pendingApprovalID(chatSessionID)
		att := attachHostSession(t, fixture, chatSessionID, "attach-idem-approval")
		waitForMirroredApproval(t, fixture, approvalID)

		// First accept applies on Host.
		res1, err := fixture.server.respondAgentSessionApproval(ctx, fixture.userID, fixture.sessionID, approvalID, map[string]any{"type": "accept"})
		if err != nil || res1["responded"] != true {
			t.Fatalf("first accept failed: res=%v err=%v", res1, err)
		}
		waitTurnStatus(t, fixture.server, att["turnId"].(string), "completed")

		// Identical repeat accept returns deduplicated: true with zero extra host calls.
		res2, err := fixture.server.respondAgentSessionApproval(ctx, fixture.userID, fixture.sessionID, approvalID, map[string]any{"type": "accept"})
		if err != nil || res2["responded"] != true || res2["deduplicated"] != true {
			t.Fatalf("repeat identical accept must deduplicate cleanly: res=%v err=%v", res2, err)
		}
		if len(fixture.fake.approvalInputs) != 1 {
			t.Fatalf("expected exactly 1 host approval call, got %d", len(fixture.fake.approvalInputs))
		}

		// Opposite decision returns CONFLICT 409 with zero extra host calls.
		_, err3 := fixture.server.respondAgentSessionApproval(ctx, fixture.userID, fixture.sessionID, approvalID, map[string]any{"type": "decline"})
		if err3 == nil {
			t.Fatal("conflicting decision after accept must return CONFLICT")
		}
		code, _, status := trpcErrorDetails(err3)
		if code != "CONFLICT" || status != 409 {
			t.Fatalf("expected CONFLICT 409, got code=%s status=%d err=%v", code, status, err3)
		}
		if len(fixture.fake.approvalInputs) != 1 {
			t.Fatalf("conflicting approval must not call host again, got %d", len(fixture.fake.approvalInputs))
		}
	})
}

// A host approval id is only unique inside its host chat session. A stale
// mirrored answer from an older session must never deduplicate the same id
// when the durable binding has moved to another session whose approval is
// still pending.
func TestLevel5ApprovalPostSubmitDetectsDifferentDecisionPayload(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx := context.Background()
	desktop := fixture.desktop()

	chatSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
	desktop.prompt(t, ctx, chatSessionID, "approval-needed decision payload race")
	approvalID := fixture.fake.pendingApprovalID(chatSessionID)
	attachHostSession(t, fixture, chatSessionID, "attach-decision-race")
	waitForMirroredApproval(t, fixture, approvalID)

	fixture.fake.mu.Lock()
	fixture.fake.approvalDecisionOverride = map[string]any{"type": "option", "optionId": "allow-always"}
	fixture.fake.mu.Unlock()
	_, err := fixture.server.respondAgentSessionApproval(ctx, fixture.userID, fixture.sessionID, approvalID, map[string]any{"type": "option", "optionId": "allow-once"})
	if err == nil {
		t.Fatal("a same-type but different-payload approval decision must be a conflict")
	}
	code, _, status := trpcErrorDetails(err)
	if code != "CONFLICT" || status != 409 {
		t.Fatalf("expected CONFLICT 409, got code=%s status=%d err=%v", code, status, err)
	}
	if len(fixture.fake.approvalInputs) != 1 {
		t.Fatalf("post-submit race should reach the host once, got %d", len(fixture.fake.approvalInputs))
	}
}

func TestLevel5ApprovalIDCollisionUsesBoundHostSession(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx := context.Background()
	desktop := fixture.desktop()

	firstSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
	desktop.prompt(t, ctx, firstSessionID, "approval-needed first collision session")
	approvalID := fixture.fake.pendingApprovalID(firstSessionID)
	if approvalID == "" {
		t.Fatal("first session did not create a pending approval")
	}
	attachHostSession(t, fixture, firstSessionID, "attach-first-collision")
	waitForMirroredApproval(t, fixture, approvalID)
	if _, err := fixture.server.respondAgentSessionApproval(ctx, fixture.userID, fixture.sessionID, approvalID, map[string]any{"type": "accept"}); err != nil {
		t.Fatalf("approve first session: %v", err)
	}
	waitUntil(t, 4*time.Second, "mirrored answered approval "+approvalID, func() bool {
		var count int
		_ = fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_session_events WHERE session_id=? AND payload LIKE ? AND payload LIKE '%answered%'`, fixture.sessionID, "%"+approvalID+"%").Scan(&count)
		return count > 0
	})
	if len(fixture.fake.approvalInputs) != 1 {
		t.Fatalf("first approval should reach host exactly once, got %d", len(fixture.fake.approvalInputs))
	}

	secondSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
	fixture.fake.mu.Lock()
	fixture.fake.nextPrompt = 0
	fixture.fake.mu.Unlock()
	desktop.prompt(t, ctx, secondSessionID, "approval-needed second collision session")
	if got := fixture.fake.pendingApprovalID(secondSessionID); got != approvalID {
		t.Fatalf("test setup failed to force approval id collision: first=%q second=%q", approvalID, got)
	}

	binding, ok := fixture.server.loadBotSessionHostBinding(ctx, fixture.sessionID)
	if !ok || binding.ChatSessionID != firstSessionID {
		t.Fatalf("expected first-session binding before retargeting, got %+v ok=%v", binding, ok)
	}
	fixture.fake.mu.Lock()
	second := fixture.fake.sessions[secondSessionID]
	fixture.fake.mu.Unlock()
	if second == nil {
		t.Fatal("second host session missing")
	}
	binding.ChatSessionID = secondSessionID
	binding.HarnessSessionID = second.harnessSessionID
	binding.Epoch = second.epoch
	if err := fixture.server.saveBotSessionHostBinding(ctx, fixture.sessionID, binding); err != nil {
		t.Fatalf("retarget binding to second session: %v", err)
	}

	res, err := fixture.server.respondAgentSessionApproval(ctx, fixture.userID, fixture.sessionID, approvalID, map[string]any{"type": "accept"})
	if err != nil {
		t.Fatalf("approval id collision must not refuse the pending bound approval: %v", err)
	}
	if res["deduplicated"] == true {
		t.Fatalf("stale mirrored answer deduplicated a different session's pending approval: %v", res)
	}
	if len(fixture.fake.approvalInputs) != 2 {
		t.Fatalf("second pending approval did not reach host: approvalInputs=%d", len(fixture.fake.approvalInputs))
	}
	input := fixture.fake.approvalInput(1)
	if input["sessionId"] != secondSessionID || input["approvalId"] != approvalID {
		t.Fatalf("second approval went to wrong target: %v", input)
	}
	if got := fixture.fake.pendingApprovalID(secondSessionID); got != "" {
		t.Fatalf("second approval is still pending after accept: %q", got)
	}
}
