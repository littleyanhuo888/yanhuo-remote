package control

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// ---------------------------------------------------------------------------
// Fake-host helpers for the "desktop actor"
//
// The desktop actor in these tests is a second client that speaks the exact
// chat-v3 procedures the Electron chat pane uses (createSession, prompt,
// getItems, the session stream) through the same controld relay the bot uses.
// It is an isolated test entry standing in for the desktop UI; it is not a
// simulated bot clientId. The real Electron UI takeover is verified by the
// desktop workstream against the same host.
// ---------------------------------------------------------------------------

// desktopActor drives chat-v3 the way the desktop chat pane does.
type desktopActor struct {
	client     *hostAgentClient
	nextPrompt int
}

func (f *hostWorkspaceFixture) desktop() *desktopActor {
	return &desktopActor{client: f.server.newHostAgentClient(f.orgID, f.machineID, f.userID)}
}

func (d *desktopActor) createSession(t *testing.T, ctx context.Context, workspaceID, harness string) string {
	t.Helper()
	created, err := d.client.createSession(ctx, hostChatCreateSessionInput{WorkspaceID: workspaceID, Harness: harness, ModeID: hostChatAgentDefaultMode})
	if err != nil {
		t.Fatalf("desktop createSession: %v", err)
	}
	return created.SessionID
}

func (d *desktopActor) prompt(t *testing.T, ctx context.Context, sessionID, text string) string {
	t.Helper()
	d.nextPrompt++
	clientID := "desktop-ui-" + string(rune('0'+d.nextPrompt))
	if d.nextPrompt >= 10 {
		clientID = "desktop-ui-" + time.Now().Format("150405.000000000")
	}
	result, err := d.client.prompt(ctx, sessionID, clientID, []hostChatUserContent{{Type: "text", Text: text}})
	if err != nil {
		t.Fatalf("desktop prompt: %v", err)
	}
	return result.ItemID
}

// journal reads the durable host journal, which is what the desktop replays
// when it reopens a session.
func (d *desktopActor) journal(t *testing.T, ctx context.Context, sessionID string) []hostChatEnvelope {
	t.Helper()
	envelopes, err := d.client.readSessionJournal(ctx, sessionID, 500)
	if err != nil {
		t.Fatalf("desktop getItems: %v", err)
	}
	return envelopes
}

type hostStreamReader struct {
	mu        sync.Mutex
	envelopes []hostChatEnvelope
}

// openStream subscribes to the live chat-v3 stream like the desktop's
// SessionClient socket does.
func (d *desktopActor) openStream(t *testing.T, ctx context.Context, sessionID string) *hostStreamReader {
	t.Helper()
	conn, err := d.client.openStream(ctx, sessionID, nil)
	if err != nil {
		t.Fatalf("desktop stream: %v", err)
	}
	reader := &hostStreamReader{}
	t.Cleanup(func() { _ = conn.Close(websocket.StatusNormalClosure, "test done") })
	go func() {
		for {
			_, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			var envelope hostChatEnvelope
			if json.Unmarshal(data, &envelope) != nil {
				continue
			}
			reader.mu.Lock()
			reader.envelopes = append(reader.envelopes, envelope)
			reader.mu.Unlock()
		}
	}()
	return reader
}

func (r *hostStreamReader) waitFor(t *testing.T, timeout time.Duration, what string, condition func([]hostChatEnvelope) bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		r.mu.Lock()
		ok := condition(append([]hostChatEnvelope(nil), r.envelopes...))
		r.mu.Unlock()
		if ok {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("desktop stream timed out waiting for %s", what)
}

// approvalItem finds the latest state of one approval in a journal.
func approvalItem(envelopes []hostChatEnvelope, approvalID string) (item hostChatItem, turnID string, found bool) {
	for index := range envelopes {
		envelope := &envelopes[index]
		if len(envelope.Event) == 0 {
			continue
		}
		var event hostChatDurableEvent
		if json.Unmarshal(envelope.Event, &event) != nil || event.Type != "item" || len(event.Item) == 0 {
			continue
		}
		var candidate hostChatItem
		if json.Unmarshal(event.Item, &candidate) != nil || candidate.ID != approvalID {
			continue
		}
		item, turnID, found = candidate, event.TurnID, true
	}
	return
}

func latestTurn(envelopes []hostChatEnvelope, turnID string) (hostChatTurn, bool) {
	var turn hostChatTurn
	found := false
	for index := range envelopes {
		envelope := &envelopes[index]
		if len(envelope.Event) == 0 {
			continue
		}
		var event hostChatDurableEvent
		if json.Unmarshal(envelope.Event, &event) != nil || event.Type != "turn" || event.Turn == nil || event.Turn.ID != turnID {
			continue
		}
		turn, found = *event.Turn, true
	}
	return turn, found
}

func agentTexts(envelopes []hostChatEnvelope, turnID string) []string {
	texts := []string{}
	for index := range envelopes {
		envelope := &envelopes[index]
		if len(envelope.Event) == 0 {
			continue
		}
		var event hostChatDurableEvent
		if json.Unmarshal(envelope.Event, &event) != nil || event.Type != "item" || len(event.Item) == 0 {
			continue
		}
		if turnID != "" && event.TurnID != turnID {
			continue
		}
		var item hostChatItem
		if json.Unmarshal(event.Item, &item) != nil || item.Kind != "agent_message" || item.Text == "" {
			continue
		}
		texts = append(texts, item.Text)
	}
	return texts
}

// appendToolCallAsHost adds a tool_call item to a running turn, the way the
// ACP adapter reports a tool before asking for permission.
func (f *fakeHostWorkspaceService) appendToolCallAsHost(sessionID, turnID, title string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	session := f.sessions[sessionID]
	if session == nil {
		return
	}
	f.appendEventLocked(session, map[string]any{
		"type":   "item",
		"turnId": turnID,
		"item": map[string]any{
			"id":          "tool-" + turnID,
			"kind":        "tool_call",
			"title":       title,
			"status":      "running",
			"startedAtMs": float64(1150),
		},
	})
}

// answerApprovalAsHost applies a decision as if another client (the desktop)
// answered it, recording the decision on the durable item.
func (f *fakeHostWorkspaceService) answerApprovalAsHost(sessionID, approvalID string, decision map[string]any, completion string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	session := f.sessions[sessionID]
	if session == nil {
		return
	}
	turnID := session.pendingApprovals[approvalID]
	f.appendEventLocked(session, map[string]any{
		"type":   "item",
		"turnId": turnID,
		"item": map[string]any{
			"id":            approvalID,
			"kind":          "approval_request",
			"title":         "Approve dangerous command?",
			"status":        "answered",
			"decision":      decision,
			"startedAtMs":   float64(1200),
			"completedAtMs": float64(1300),
		},
	})
	delete(session.pendingApprovals, approvalID)
	f.completeTurnLocked(session, turnID, completion)
}

func (f *fakeHostWorkspaceService) runningTurnID(sessionID string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if session := f.sessions[sessionID]; session != nil {
		return session.currentTurnID
	}
	return ""
}

func (f *fakeHostWorkspaceService) pendingApprovalID(sessionID string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if session := f.sessions[sessionID]; session != nil {
		for approvalID := range session.pendingApprovals {
			return approvalID
		}
	}
	return ""
}

func attachInput(fixture *hostWorkspaceFixture, chatSessionID, promptID string) map[string]any {
	input := map[string]any{
		"sessionId":     fixture.sessionID,
		"chatSessionId": chatSessionID,
		"executionTarget": map[string]any{
			"kind": "host-workspace", "machineId": fixture.machineID, "workspaceId": "ws-1", "projectId": "project-1",
		},
	}
	if promptID != "" {
		input["promptId"] = promptID
	}
	return input
}

func attachHostSession(t *testing.T, fixture *hostWorkspaceFixture, chatSessionID, promptID string) map[string]any {
	t.Helper()
	result, err := fixture.server.attachHostSessionAPI(context.Background(), fixture.userID, attachInput(fixture, chatSessionID, promptID))
	if err != nil {
		t.Fatalf("attachHostSessionAPI: %v", err)
	}
	turnID, _ := result["turnId"].(string)
	if turnID == "" {
		t.Fatalf("attach result=%v", result)
	}
	return result
}

// waitUntil polls a condition that may take the fake host's lock itself.
// (fakeHostWorkspaceService.waitFor holds its mutex while evaluating, so a
// condition that calls cancelInput/counters must use this helper instead.)
func waitUntil(t *testing.T, timeout time.Duration, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func waitForMirroredApproval(t *testing.T, fixture *hostWorkspaceFixture, approvalID string) {
	t.Helper()
	waitUntil(t, 4*time.Second, "mirrored approval "+approvalID, func() bool {
		var count int
		_ = fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_session_events WHERE session_id=? AND payload LIKE ?`, fixture.sessionID, "%"+approvalID+"%").Scan(&count)
		return count > 0
	})
}

func assertNoHostSideEffects(t *testing.T, fake *fakeHostWorkspaceService, wantCreates, wantPrompts int) {
	t.Helper()
	creates, prompts, _, _, _ := fake.counts()
	if creates != wantCreates || prompts != wantPrompts {
		t.Fatalf("host side effects creates=%d prompts=%d, want %d/%d", creates, prompts, wantCreates, wantPrompts)
	}
}

func assertTurnStayedOnHost(t *testing.T, fixture *hostWorkspaceFixture, turnID string) {
	t.Helper()
	kind, mode, machineID, workspaceID, channel, executorKind, metadataRaw := turnExecutionColumns(t, fixture.server, turnID)
	if kind != "host-workspace" || mode != "host-workspace" || machineID != fixture.machineID || workspaceID != "ws-1" {
		t.Fatalf("turn left its host target: kind=%q mode=%q machine=%q workspace=%q", kind, mode, machineID, workspaceID)
	}
	if executorKind == "go-bot-tools" || channel == "local" {
		t.Fatalf("turn fell back to the local go tool loop: channel=%q executor=%q", channel, executorKind)
	}
	metadata, ok := decodeHostWorkspaceTurnMetadata(metadataRaw)
	if !ok || metadata.Target.MachineID != fixture.machineID || metadata.Target.WorkspaceID != "ws-1" {
		t.Fatalf("turn metadata lost its target: %q", metadataRaw)
	}
}

// ---------------------------------------------------------------------------
// Scenario A: desktop creates the task → bot queries → bot approves →
// desktop sees the result.
// ---------------------------------------------------------------------------

func TestLevel5ScenarioADesktopTaskBotTakesOverApprovesDesktopSeesResult(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx := context.Background()
	desktop := fixture.desktop()

	// The desktop creates a session and starts a turn that needs approval.
	chatSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
	desktop.prompt(t, ctx, chatSessionID, "approval-needed: edit the file")
	hostTurnID := fixture.fake.runningTurnID(chatSessionID)
	approvalID := fixture.fake.pendingApprovalID(chatSessionID)
	if hostTurnID == "" || approvalID == "" {
		t.Fatalf("desktop turn=%q approval=%q", hostTurnID, approvalID)
	}
	fixture.fake.appendToolCallAsHost(chatSessionID, hostTurnID, "Edit README.md")

	// Bot: query progress before taking over.
	progress, err := fixture.server.hostSessionStateAPI(ctx, fixture.userID, map[string]any{
		"chatSessionId": chatSessionID,
		"executionTarget": map[string]any{
			"kind": "host-workspace", "machineId": fixture.machineID, "workspaceId": "ws-1",
		},
	})
	if err != nil {
		t.Fatalf("hostSessionStateAPI: %v", err)
	}
	session, _ := progress["session"].(*hostSessionSummary)
	if session == nil || session.ActiveTurn == nil || session.ActiveTurn.ID != hostTurnID || len(session.PendingApprovals) != 1 || session.PendingApprovals[0]["id"] != approvalID {
		t.Fatalf("progress=%+v", progress)
	}
	if len(session.ToolSummary) != 1 || session.ToolSummary[0]["title"] != "Edit README.md" {
		t.Fatalf("tool summary=%v", session.ToolSummary)
	}
	if session.Engine != defaultHostWorkspaceHarness || session.WorkspaceID != "ws-1" || session.HarnessSessionID == "" {
		t.Fatalf("session identity=%+v", session)
	}

	// Bot: take over the running desktop turn.
	result := attachHostSession(t, fixture, chatSessionID, "attach-a")
	turnID := result["turnId"].(string)
	if result["operation"] != hostTurnOperationAttach || result["chatSessionId"] != chatSessionID {
		t.Fatalf("attach result=%v", result)
	}
	waitForMirroredApproval(t, fixture, approvalID)
	assertNoHostSideEffects(t, fixture.fake, 1, 1)

	// Bot: approve. The host executes the decision exactly once.
	responded, err := fixture.server.respondAgentSessionApproval(ctx, fixture.userID, fixture.sessionID, approvalID, map[string]any{"type": "accept"})
	if err != nil {
		t.Fatalf("bot approval: %v", err)
	}
	if responded["responded"] != true {
		t.Fatalf("responded=%v", responded)
	}
	waitTurnStatus(t, fixture.server, turnID, "completed")
	assertNoHostSideEffects(t, fixture.fake, 1, 1)

	// A second answer for the same approval is refused and never reaches the host.
	if _, err := fixture.server.respondAgentSessionApproval(ctx, fixture.userID, fixture.sessionID, approvalID, map[string]any{"type": "decline"}); err == nil {
		t.Fatal("answering an already-answered approval must be refused")
	}
	fixture.fake.waitFor(t, 2*time.Second, "exactly one approval response", func() bool {
		return len(fixture.fake.approvalInputs) == 1
	})

	// Desktop: reads its own journal and sees the bot's decision and the result.
	journal := desktop.journal(t, ctx, chatSessionID)
	item, _, found := approvalItem(journal, approvalID)
	if !found || item.Status != "answered" {
		t.Fatalf("desktop view of approval=%+v", item)
	}
	var decision map[string]any
	_ = json.Unmarshal(item.Decision, &decision)
	if decision["type"] != "accept" {
		t.Fatalf("desktop view of decision=%v", decision)
	}
	texts := agentTexts(journal, hostTurnID)
	if len(texts) == 0 || !strings.Contains(texts[len(texts)-1], "host completed") {
		t.Fatalf("desktop view of result=%v", texts)
	}
	turn, _ := latestTurn(journal, hostTurnID)
	if turn.Status != "completed" {
		t.Fatalf("desktop view of turn=%+v", turn)
	}

	// Identity chain stays consistent end to end.
	state, err := fixture.server.hostSessionTurnStateAPI(ctx, fixture.userID, turnID)
	if err != nil {
		t.Fatalf("hostSessionTurnStateAPI: %v", err)
	}
	fixture.fake.mu.Lock()
	harnessSessionID := fixture.fake.sessions[chatSessionID].harnessSessionID
	fixture.fake.mu.Unlock()
	for key, want := range map[string]string{
		"machineId": fixture.machineID, "workspaceId": "ws-1", "chatSessionId": chatSessionID,
		"harnessSessionId": harnessSessionID, "engine": defaultHostWorkspaceHarness, "hostTurnId": hostTurnID,
		"operation": hostTurnOperationAttach,
	} {
		if got, _ := state[key].(string); got != want {
			t.Fatalf("identity %s=%q want %q (state=%v)", key, got, want, state)
		}
	}
	assertTurnStayedOnHost(t, fixture, turnID)
}

// ---------------------------------------------------------------------------
// Scenario B: bot creates the task → desktop resumes it → desktop continues
// → bot sees the desktop's turn. Also covers "continue the conversation" on
// the same host session.
// ---------------------------------------------------------------------------

func TestLevel5ScenarioBBotCreatesDesktopResumesAndContinues(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx := context.Background()
	desktop := fixture.desktop()

	firstTurn := promptHostWorkspaceTurn(t, fixture, "bot-first", "bot starts the work")
	waitTurnStatus(t, fixture.server, firstTurn, "completed")
	_, _, _, _, _, _, metadataRaw := turnExecutionColumns(t, fixture.server, firstTurn)
	botMetadata, ok := decodeHostWorkspaceTurnMetadata(metadataRaw)
	if !ok || botMetadata.ChatSessionID == "" {
		t.Fatalf("bot turn metadata=%q", metadataRaw)
	}
	chatSessionID := botMetadata.ChatSessionID

	// The desktop history lists the bot's session (same listSessions rows).
	listed, err := fixture.server.listHostSessionsAPI(ctx, fixture.userID, map[string]any{
		"executionTarget": map[string]any{"kind": "host-workspace", "machineId": fixture.machineID, "workspaceId": "ws-1"},
	})
	if err != nil {
		t.Fatalf("listHostSessionsAPI: %v", err)
	}
	sessions, _ := listed["sessions"].([]map[string]any)
	found := false
	for _, row := range sessions {
		if row["chatSessionId"] == chatSessionID {
			found = true
			if row["live"] != true || row["harnessSessionId"] == "" || row["engine"] != defaultHostWorkspaceHarness {
				t.Fatalf("listed session=%v", row)
			}
		}
	}
	if !found || listed["desktopVisible"] != true {
		t.Fatalf("bot session not visible in desktop history: %v", listed)
	}

	// Desktop resumes: replays the journal, sees the bot's answer, then
	// continues the same CLI session with its own prompt.
	journal := desktop.journal(t, ctx, chatSessionID)
	texts := agentTexts(journal, "")
	if len(texts) == 0 || !strings.Contains(strings.Join(texts, "\n"), "host answer: bot starts the work") {
		t.Fatalf("desktop replay of bot turn=%v", texts)
	}
	desktop.prompt(t, ctx, chatSessionID, "desktop continues wait-for-completion")
	hostTurnID := fixture.fake.runningTurnID(chatSessionID)
	if hostTurnID == "" {
		t.Fatal("desktop follow-up did not start a host turn")
	}

	// Bot takes over the desktop's follow-up and follows it to completion.
	result := attachHostSession(t, fixture, chatSessionID, "attach-b")
	turnID := result["turnId"].(string)
	waitUntil(t, 3*time.Second, "bot transcript showing the desktop's prompt", func() bool {
		var count int
		_ = fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_session_events WHERE session_id=? AND payload LIKE ?`, fixture.sessionID, "%desktop continues wait-for-completion%").Scan(&count)
		return count > 0
	})
	fixture.fake.completePendingTurns("desktop follow-up finished")
	waitTurnStatus(t, fixture.server, turnID, "completed")
	var response string
	_ = fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, turnID).Scan(&response)
	if !strings.Contains(response, "desktop follow-up finished") {
		t.Fatalf("bot saw response=%q", response)
	}
	// Only the bot's first prompt and the desktop's follow-up reached the host.
	assertNoHostSideEffects(t, fixture.fake, 1, 2)

	// Bot continues the very same conversation by naming the host session.
	continued, err := fixture.server.promptAgentSessionOnHostSession(ctx, fixture.userID, fixture.sessionID, "bot-continue", "bot continues the conversation", chatSessionID, nil)
	if err != nil {
		t.Fatalf("promptAgentSessionOnHostSession: %v", err)
	}
	continueTurn, _ := continued["turnId"].(string)
	waitTurnStatus(t, fixture.server, continueTurn, "completed")
	prompts := fixture.fake.promptInput(2)
	if prompts == nil || prompts["sessionId"] != chatSessionID {
		t.Fatalf("continuation prompt=%v want session %q", prompts, chatSessionID)
	}
	assertNoHostSideEffects(t, fixture.fake, 1, 3)
	assertTurnStayedOnHost(t, fixture, continueTurn)
}

// ---------------------------------------------------------------------------
// Scenario C: desktop goes away → bot keeps control → desktop reconnects.
// ---------------------------------------------------------------------------

func TestLevel5ScenarioCDesktopAwayBotControlsDesktopReconnects(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx := context.Background()
	desktop := fixture.desktop()

	chatSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
	desktop.prompt(t, ctx, chatSessionID, "long task wait-for-completion")
	hostTurnID := fixture.fake.runningTurnID(chatSessionID)

	// "Desktop closed": no desktop stream exists any more. The host keeps
	// running the turn; nothing is cancelled on the host.
	creates, prompts, approvals, cancels, streams := fixture.fake.counts()
	if cancels != 0 || creates != 1 || prompts != 1 {
		t.Fatalf("desktop closing must not touch the host: creates=%d prompts=%d approvals=%d cancels=%d streams=%d", creates, prompts, approvals, cancels, streams)
	}

	// Bot takes over while the desktop is away and follows the turn.
	result := attachHostSession(t, fixture, chatSessionID, "")
	turnID := result["turnId"].(string)
	fixture.fake.waitFor(t, 2*time.Second, "bot stream subscription", func() bool {
		return len(fixture.fake.streamQueries) >= 1
	})
	fixture.fake.completePendingTurns("finished while the desktop was away")
	waitTurnStatus(t, fixture.server, turnID, "completed")

	// Desktop reconnects: replays the journal and finds the finished turn.
	journal := desktop.journal(t, ctx, chatSessionID)
	turn, ok := latestTurn(journal, hostTurnID)
	if !ok || turn.Status != "completed" {
		t.Fatalf("reconnected desktop sees turn=%+v", turn)
	}
	texts := agentTexts(journal, hostTurnID)
	if len(texts) == 0 || !strings.Contains(texts[len(texts)-1], "finished while the desktop was away") {
		t.Fatalf("reconnected desktop sees texts=%v", texts)
	}
	state, err := fixture.server.hostSessionStateAPI(ctx, fixture.userID, map[string]any{
		"chatSessionId": chatSessionID,
		"executionTarget": map[string]any{
			"kind": "host-workspace", "machineId": fixture.machineID, "workspaceId": "ws-1",
		},
	})
	if err != nil {
		t.Fatalf("hostSessionStateAPI: %v", err)
	}
	summary := state["session"].(*hostSessionSummary)
	if summary.ActiveTurn != nil || !summary.Live || !strings.Contains(summary.LastAgentMessage, "finished while the desktop was away") {
		t.Fatalf("post-completion state=%+v", summary)
	}
	assertNoHostSideEffects(t, fixture.fake, 1, 1)
}

// ---------------------------------------------------------------------------
// Scenario D: desktop and bot online at the same time → one answers → the
// other side's state synchronises; the losing answer is refused.
// ---------------------------------------------------------------------------

func TestLevel5ScenarioDConcurrentApprovalSynchronises(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	desktop := fixture.desktop()

	chatSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
	stream := desktop.openStream(t, ctx, chatSessionID)
	desktop.prompt(t, ctx, chatSessionID, "approval-needed from desktop")
	approvalID := fixture.fake.pendingApprovalID(chatSessionID)
	hostTurnID := fixture.fake.runningTurnID(chatSessionID)

	result := attachHostSession(t, fixture, chatSessionID, "attach-d1")
	turnID := result["turnId"].(string)
	waitForMirroredApproval(t, fixture, approvalID)

	// Bot answers; the desktop's live stream must show the same decision.
	if _, err := fixture.server.respondAgentSessionApproval(ctx, fixture.userID, fixture.sessionID, approvalID, map[string]any{"type": "accept"}); err != nil {
		t.Fatalf("bot approval: %v", err)
	}
	waitTurnStatus(t, fixture.server, turnID, "completed")
	stream.waitFor(t, 3*time.Second, "desktop stream showing the bot's decision", func(envelopes []hostChatEnvelope) bool {
		item, _, found := approvalItem(envelopes, approvalID)
		if !found || item.Status != "answered" {
			return false
		}
		var decision map[string]any
		_ = json.Unmarshal(item.Decision, &decision)
		return decision["type"] == "accept"
	})
	stream.waitFor(t, 3*time.Second, "desktop stream showing the completed turn", func(envelopes []hostChatEnvelope) bool {
		turn, found := latestTurn(envelopes, hostTurnID)
		return found && turn.Status == "completed"
	})

	// Reverse order: the desktop answers first, the bot's answer is refused.
	desktop.prompt(t, ctx, chatSessionID, "approval-needed again")
	secondApproval := fixture.fake.pendingApprovalID(chatSessionID)
	if secondApproval == "" || secondApproval == approvalID {
		t.Fatalf("second approval=%q", secondApproval)
	}
	result = attachHostSession(t, fixture, chatSessionID, "attach-d2")
	turnID = result["turnId"].(string)
	waitForMirroredApproval(t, fixture, secondApproval)
	fixture.fake.answerApprovalAsHost(chatSessionID, secondApproval, map[string]any{"type": "decline"}, "desktop declined first")
	waitTurnStatus(t, fixture.server, turnID, "completed")
	_, err := fixture.server.respondAgentSessionApproval(ctx, fixture.userID, fixture.sessionID, secondApproval, map[string]any{"type": "accept"})
	if err == nil || !strings.Contains(err.Error(), "already been answered") {
		t.Fatalf("late bot answer must be refused with a conflict, got %v", err)
	}
	fixture.fake.waitFor(t, 2*time.Second, "only the first approval was sent by the bot", func() bool {
		return len(fixture.fake.approvalInputs) == 1
	})
	var count int
	_ = fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_session_events WHERE session_id=? AND payload LIKE ?`, fixture.sessionID, "%"+secondApproval+"%answered%").Scan(&count)
	if count == 0 {
		t.Fatal("the bot journal never recorded the desktop's decision")
	}
}

// ---------------------------------------------------------------------------
// Scenario E: bot cancels → the host tool process is interrupted → the
// desktop sees the status change.
// ---------------------------------------------------------------------------

func TestLevel5ScenarioEBotCancelInterruptsHostTurnDesktopSeesIt(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	desktop := fixture.desktop()

	chatSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
	desktop.prompt(t, ctx, chatSessionID, "long running wait-for-completion")
	hostTurnID := fixture.fake.runningTurnID(chatSessionID)
	stream := desktop.openStream(t, ctx, chatSessionID)

	result := attachHostSession(t, fixture, chatSessionID, "attach-e")
	turnID := result["turnId"].(string)
	waitUntil(t, 2*time.Second, "bot following the desktop turn", func() bool {
		var count int
		_ = fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_turns WHERE id=? AND executor_metadata LIKE ?`, turnID, "%hostTurnId%"+hostTurnID+"%").Scan(&count)
		return count > 0
	})

	interrupted, err := fixture.server.interruptAgentTurnAPI(ctx, fixture.userID, "", fixture.sessionID, turnID)
	if err != nil || interrupted["interrupted"] != true {
		t.Fatalf("interrupt=%v err=%v", interrupted, err)
	}
	waitTurnStatus(t, fixture.server, turnID, "interrupted")
	waitUntil(t, 2*time.Second, "host cancelTurn for the desktop's turn", func() bool {
		for index := 0; index < 100; index++ {
			input := fixture.fake.cancelInput(index)
			if input == nil {
				return false
			}
			if input["sessionId"] == chatSessionID && input["turnId"] == hostTurnID {
				return true
			}
		}
		return false
	})
	stream.waitFor(t, 3*time.Second, "desktop stream showing the interrupted turn", func(envelopes []hostChatEnvelope) bool {
		turn, found := latestTurn(envelopes, hostTurnID)
		return found && turn.Status == "interrupted"
	})
	turn, _ := latestTurn(desktop.journal(t, ctx, chatSessionID), hostTurnID)
	if turn.Status != "interrupted" {
		t.Fatalf("desktop journal shows turn=%+v", turn)
	}
}

// ---------------------------------------------------------------------------
// Scenario F: wrong machine, no permission, other workspace, offline machine
// and dead session are refused explicitly, with no local fallback.
// ---------------------------------------------------------------------------

func TestLevel5ScenarioFWrongTargetIsRefusedWithoutFallback(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx := context.Background()
	desktop := fixture.desktop()
	chatSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
	otherWorkspaceSession := fixture.fake.handleTRPC("createSession", map[string]any{"workspaceId": "ws-2", "harness": defaultHostWorkspaceHarness})
	otherID, _ := otherWorkspaceSession.(map[string]any)["sessionId"].(string)

	if _, _, err := fixture.auth.EnsureHost(ctx, HostRegistration{OrganizationID: fixture.orgID, MachineID: "machine-2", Name: "Offline"}, fixture.userID); err != nil {
		t.Fatal(err)
	}
	member, err := fixture.auth.CreateUser(ctx, "outsider@example.com", "password-1", "Outsider")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UnixMilli()
	if _, err := fixture.auth.db.ExecContext(ctx, `INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`, fixture.orgID, member.ID, "member", now); err != nil {
		t.Fatal(err)
	}
	opened, err := fixture.auth.ensureDirectMessage(ctx, member.ID, fixture.agentID)
	if err != nil {
		t.Fatal(err)
	}
	target := func(machineID, workspaceID string) map[string]any {
		return map[string]any{"machineId": machineID, "workspaceId": workspaceID}
	}
	cases := []struct {
		name   string
		userID string
		input  map[string]any
		want   []string
	}{
		{"unregistered machine", fixture.userID, map[string]any{
			"sessionId": fixture.sessionID, "chatSessionId": chatSessionID, "executionTarget": target("machine-other", "ws-1"),
		}, []string{"not registered"}},
		{"offline machine", fixture.userID, map[string]any{
			"sessionId": fixture.sessionID, "chatSessionId": chatSessionID, "executionTarget": target("machine-2", "ws-1"),
		}, []string{"offline"}},
		{"session of another workspace", fixture.userID, map[string]any{
			"sessionId": fixture.sessionID, "chatSessionId": otherID, "executionTarget": target(fixture.machineID, "ws-1"),
		}, []string{"belongs to workspace", "ws-2"}},
		{"unknown session", fixture.userID, map[string]any{
			"sessionId": fixture.sessionID, "chatSessionId": "chat-does-not-exist", "executionTarget": target(fixture.machineID, "ws-1"),
		}, []string{"does not exist"}},
		{"user without host access", member.ID, map[string]any{
			"sessionId": opened["sessionId"], "chatSessionId": chatSessionID, "executionTarget": target(fixture.machineID, "ws-1"),
		}, []string{"does not have access"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := fixture.server.attachHostSessionAPI(ctx, tc.userID, tc.input)
			if err == nil {
				t.Fatal("attach must be refused")
			}
			for _, want := range tc.want {
				if !strings.Contains(err.Error(), want) {
					t.Fatalf("err=%q want substring %q", err, want)
				}
			}
		})
	}
	// A dead session is refused as a conflict, after everything else checked out.
	fixture.fake.killSession(chatSessionID)
	_, err = fixture.server.attachHostSessionAPI(ctx, fixture.userID, map[string]any{
		"sessionId": fixture.sessionID, "chatSessionId": chatSessionID, "executionTarget": target(fixture.machineID, "ws-1"),
	})
	if err == nil || !strings.Contains(err.Error(), "not live") {
		t.Fatalf("dead session err=%v", err)
	}
	// Nothing was queued, created or prompted on the host by the refusals.
	var turns int
	_ = fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_turns WHERE session_id IN (?,?)`, fixture.sessionID, opened["sessionId"]).Scan(&turns)
	if turns != 0 {
		t.Fatalf("refused attaches queued %d turns", turns)
	}
	assertNoHostSideEffects(t, fixture.fake, 2, 0)
}

func TestLevel5ContinueNamedSessionRefusesOtherWorkspaceWithoutCreating(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx := context.Background()
	other := fixture.fake.handleTRPC("createSession", map[string]any{"workspaceId": "ws-2", "harness": defaultHostWorkspaceHarness})
	otherID, _ := other.(map[string]any)["sessionId"].(string)

	result, err := fixture.server.promptAgentSessionOnHostSession(ctx, fixture.userID, fixture.sessionID, "continue-other", "continue this", otherID, nil)
	if err != nil {
		t.Fatalf("prompt dispatch: %v", err)
	}
	turnID, _ := result["turnId"].(string)
	waitTurnStatus(t, fixture.server, turnID, "failed")
	var runErr string
	_ = fixture.auth.db.QueryRow(`SELECT COALESCE(error,'') FROM agent_turns WHERE id=?`, turnID).Scan(&runErr)
	if !strings.Contains(runErr, "refusing to continue it under another workspace") {
		t.Fatalf("turn error=%q", runErr)
	}
	// The host saw no prompt for the refused turn and no replacement session.
	assertNoHostSideEffects(t, fixture.fake, 1, 0)
	assertTurnStayedOnHost(t, fixture, turnID)
}

// ---------------------------------------------------------------------------
// Dedup, reconnect, catalog, and the HTTP entry point.
// ---------------------------------------------------------------------------

func TestLevel5AttachIsIdempotentAndNeverDuplicatesHostWork(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx := context.Background()
	desktop := fixture.desktop()
	chatSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
	desktop.prompt(t, ctx, chatSessionID, "wait-for-completion")

	first := attachHostSession(t, fixture, chatSessionID, "attach-once")
	again := attachHostSession(t, fixture, chatSessionID, "attach-once")
	if first["turnId"] != again["turnId"] || again["deduplicated"] != true {
		t.Fatalf("attach must dedupe on promptId: %v vs %v", first, again)
	}
	var count int
	_ = fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_turns WHERE session_id=? AND prompt_id=?`, fixture.sessionID, "attach-once").Scan(&count)
	if count != 1 {
		t.Fatalf("dedup inserted %d turns", count)
	}
	// A second attach with another promptId only follows the same host turn.
	second := attachHostSession(t, fixture, chatSessionID, "attach-twice")
	fixture.fake.completePendingTurns("single host execution")
	waitTurnStatus(t, fixture.server, first["turnId"].(string), "completed")
	waitTurnStatus(t, fixture.server, second["turnId"].(string), "completed")
	assertNoHostSideEffects(t, fixture.fake, 1, 1)
}

func TestLevel5AttachReconnectsAfterStreamDrop(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx := context.Background()
	desktop := fixture.desktop()
	chatSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
	desktop.prompt(t, ctx, chatSessionID, "wait-for-completion")
	fixture.fake.mu.Lock()
	fixture.fake.closeFirstStream = true
	fixture.fake.mu.Unlock()

	result := attachHostSession(t, fixture, chatSessionID, "attach-reconnect")
	fixture.fake.waitFor(t, 2*time.Second, "first stream close", func() bool {
		return fixture.fake.firstStreamCloseSent
	})
	fixture.fake.waitFor(t, 2*time.Second, "stream reconnect", func() bool {
		return fixture.fake.streamAttempts >= 2
	})
	fixture.fake.completePendingTurns("survived the stream drop")
	waitTurnStatus(t, fixture.server, result["turnId"].(string), "completed")
	var response string
	_ = fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, result["turnId"]).Scan(&response)
	if !strings.Contains(response, "survived the stream drop") {
		t.Fatalf("response=%q", response)
	}
}

func TestLevel5HostCatalogListsAgentsAndModels(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx := context.Background()
	catalog, err := fixture.server.hostCatalogAPI(ctx, fixture.userID, map[string]any{
		"executionTarget": map[string]any{"machineId": fixture.machineID, "workspaceId": "ws-1"},
	})
	if err != nil {
		t.Fatalf("hostCatalogAPI: %v", err)
	}
	agents, _ := catalog["agents"].([]map[string]any)
	if len(agents) != 1 || agents[0]["agentConfigId"] != "config-yanhuo" || agents[0]["harness"] != "yanhuo-coder-acp" {
		t.Fatalf("agents=%v", agents)
	}
	models, _ := catalog["models"].([]map[string]any)
	if len(models) != 1 || models[0]["id"] != "test-model" || len(models[0]["efforts"].([]map[string]any)) != 2 {
		t.Fatalf("models=%v", models)
	}
	if catalog["paidInferenceRun"] != false {
		t.Fatalf("catalog=%v", catalog)
	}
}

func TestLevel5HostHarnessForPreset(t *testing.T) {
	cases := map[string]string{
		"yanhuo-coder": "yanhuo-coder-acp", "claude": "claude-code", "codex": "codex-acp",
		"custom/x": "custom/x-acp",
	}
	for preset, want := range cases {
		if got := hostHarnessForPreset(preset, ""); got != want {
			t.Fatalf("hostHarnessForPreset(%q)=%q want %q", preset, got, want)
		}
	}
}

func postTRPCTestRaw(t *testing.T, base, token, procedure string, input map[string]any) (int, []map[string]any) {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"0": map[string]any{"json": input}})
	req, err := http.NewRequest(http.MethodPost, base+"/api/trpc/"+procedure+"?batch=1", strings.NewReader(string(body)))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("authorization", "Bearer "+token)
	req.Header.Set("content-type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var rows []map[string]any
	if err := json.NewDecoder(res.Body).Decode(&rows); err != nil {
		t.Fatalf("%s: %v", procedure, err)
	}
	return res.StatusCode, rows
}

func trpcData(t *testing.T, rows []map[string]any) map[string]any {
	t.Helper()
	if len(rows) == 0 {
		t.Fatal("empty tRPC response")
	}
	result, ok := rows[0]["result"].(map[string]any)
	if !ok {
		t.Fatalf("tRPC error: %v", rows[0]["error"])
	}
	data, _ := result["data"].(map[string]any)
	jsonValue, ok := data["json"].(map[string]any)
	if !ok {
		t.Fatalf("tRPC data=%v", data)
	}
	return jsonValue
}

// TestLevel5ProceduresOverHTTP drives the whole backend chain through the
// public HTTP entry point: HTTP → controld tRPC → relay → host chat-v3.
func TestLevel5ProceduresOverHTTP(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	ctx := context.Background()
	desktop := fixture.desktop()
	chatSessionID := desktop.createSession(t, ctx, "ws-1", defaultHostWorkspaceHarness)
	desktop.prompt(t, ctx, chatSessionID, "approval-needed over http")
	approvalID := fixture.fake.pendingApprovalID(chatSessionID)

	// The owner signs in over HTTP like any client.
	token := mintControlJWT(t, fixture.key, "http://control.test", fixture.userID, []string{fixture.orgID})
	base := fixture.server.relayURL

	status, rows := postTRPCTestRaw(t, base, token, "agent.listHostSessions", map[string]any{
		"executionTarget": map[string]any{"machineId": fixture.machineID, "workspaceId": "ws-1"},
	})
	if status != http.StatusOK {
		t.Fatalf("listHostSessions status=%d rows=%v", status, rows)
	}
	listed := trpcData(t, rows)
	sessions, _ := listed["sessions"].([]any)
	if len(sessions) != 1 {
		t.Fatalf("sessions=%v", sessions)
	}

	status, rows = postTRPCTestRaw(t, base, token, "agent.attachHostSession", map[string]any{
		"sessionId": fixture.sessionID, "chatSessionId": chatSessionID,
		"executionTarget": map[string]any{"machineId": fixture.machineID, "workspaceId": "ws-1"},
	})
	if status != http.StatusOK {
		t.Fatalf("attachHostSession status=%d rows=%v", status, rows)
	}
	attached := trpcData(t, rows)
	turnID, _ := attached["turnId"].(string)
	waitForMirroredApproval(t, fixture, approvalID)

	status, rows = postTRPCTestRaw(t, base, token, "agent.hostSessionState", map[string]any{
		"chatSessionId":   chatSessionID,
		"executionTarget": map[string]any{"machineId": fixture.machineID, "workspaceId": "ws-1"},
	})
	if status != http.StatusOK {
		t.Fatalf("hostSessionState status=%d rows=%v", status, rows)
	}
	if state := trpcData(t, rows)["session"].(map[string]any); len(state["pendingApprovals"].([]any)) != 1 {
		t.Fatalf("state=%v", state)
	}

	status, rows = postTRPCTestRaw(t, base, token, "agent.hostCatalog", map[string]any{
		"executionTarget": map[string]any{"machineId": fixture.machineID, "workspaceId": "ws-1"},
	})
	if status != http.StatusOK || len(trpcData(t, rows)["agents"].([]any)) != 1 {
		t.Fatalf("hostCatalog status=%d rows=%v", status, rows)
	}

	status, rows = postTRPCTestRaw(t, base, token, "agent.respondToApproval", map[string]any{
		"sessionId": fixture.sessionID, "approvalId": approvalID, "decision": map[string]any{"type": "accept"},
	})
	if status != http.StatusOK {
		t.Fatalf("respondToApproval status=%d rows=%v", status, rows)
	}
	waitTurnStatus(t, fixture.server, turnID, "completed")

	status, rows = postTRPCTestRaw(t, base, token, "agent.hostTurnState", map[string]any{"turnId": turnID})
	if status != http.StatusOK {
		t.Fatalf("hostTurnState status=%d rows=%v", status, rows)
	}
	identity := trpcData(t, rows)
	if identity["chatSessionId"] != chatSessionID || identity["machineId"] != fixture.machineID || identity["operation"] != hostTurnOperationAttach {
		t.Fatalf("identity=%v", identity)
	}

	// Wrong machine over HTTP is a structured refusal, not a fallback. The
	// batched tRPC error carries the FORBIDDEN code and HTTP status in its
	// body; the transport status itself may stay 200 for batch responses.
	status, rows = postTRPCTestRaw(t, base, token, "agent.attachHostSession", map[string]any{
		"sessionId": fixture.sessionID, "chatSessionId": chatSessionID,
		"executionTarget": map[string]any{"machineId": "machine-other", "workspaceId": "ws-1"},
	})
	if status != http.StatusOK && status != http.StatusForbidden {
		t.Fatalf("unexpected transport status=%d rows=%v", status, rows)
	}
	errObj, ok := rows[0]["error"].(map[string]any)
	if !ok {
		t.Fatalf("expected structured error, got %v", rows[0])
	}
	if encoded, _ := json.Marshal(errObj); !strings.Contains(string(encoded), "FORBIDDEN") || !strings.Contains(string(encoded), "not registered") {
		t.Fatalf("refusal=%s", encoded)
	}
	var queued int
	_ = fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_turns WHERE session_id=?`, fixture.sessionID).Scan(&queued)
	if queued != 1 {
		t.Fatalf("the refused attach queued a turn anyway: %d turns", queued)
	}
	assertNoHostSideEffects(t, fixture.fake, 1, 1)
}
