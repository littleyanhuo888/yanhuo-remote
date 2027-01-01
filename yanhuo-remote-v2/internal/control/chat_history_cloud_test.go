package control

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func cloudChatTestPushInput(sessionID, workspaceID string) map[string]any {
	return map[string]any{
		"sessionId":        sessionID,
		"workspaceId":      workspaceID,
		"harness":          "claude",
		"harnessSessionId": "harness-session-1",
		"epoch":            "epoch-1",
		"events": []any{
			map[string]any{"seq": float64(1), "ts": float64(1000), "event": map[string]any{"type": "turn", "turn": map[string]any{"id": "turn-1", "status": "running", "startedAtMs": float64(1000)}}},
			map[string]any{"seq": float64(2), "ts": float64(1001), "event": map[string]any{"type": "item", "turnId": "turn-1", "item": map[string]any{"id": "user-1", "kind": "user_message", "startedAtMs": float64(1001), "content": []any{map[string]any{"type": "text", "text": "Investigate the purple deployment regression"}}}}},
			map[string]any{"seq": float64(3), "ts": float64(1002), "event": map[string]any{"type": "item", "turnId": "turn-1", "item": map[string]any{"id": "agent-1", "kind": "agent_message", "startedAtMs": float64(1002), "text": "The purple regression is fixed"}}},
			map[string]any{"seq": float64(4), "ts": float64(1003), "event": map[string]any{"type": "session", "session": map[string]any{"status": "idle", "harness": "claude", "harnessSessionId": "harness-session-1", "title": "Purple regression", "availableCommands": []any{map[string]any{"name": "ignored"}}}}},
		},
	}
}

func TestCloudChatHistoryPushEventsOfWorkspaceAndSearch(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	ctx := context.Background()
	sessionID := uuid.NewString()
	workspaceID := uuid.NewString()

	pushed, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, cloudChatTestPushInput(sessionID, workspaceID))
	if err != nil {
		t.Fatal(err)
	}
	if pushed.(map[string]any)["ackedSeq"] != int64(4) {
		t.Fatalf("push=%#v", pushed)
	}

	// Before the workspace is known as a cloud workspace upstream readers
	// deliberately expose an empty projection, just as for host workspaces.
	page, err := fixture.server.chatHistoryEventsAPI(ctx, fixture.user, fixture.orgID, map[string]any{"chatSessionId": sessionID})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.(map[string]any)["events"].([]map[string]any)) != 0 || page.(map[string]any)["epoch"] != nil {
		t.Fatalf("non-cloud page=%#v", page)
	}
	if _, err := fixture.auth.db.Exec(`INSERT INTO cloud_workspaces(id,organization_id,created_at) VALUES(?,?,?)`, workspaceID, fixture.orgID, nowMillis()); err != nil {
		t.Fatal(err)
	}

	page, err = fixture.server.chatHistoryEventsAPI(ctx, fixture.user, fixture.orgID, map[string]any{"chatSessionId": sessionID, "limit": float64(2)})
	if err != nil {
		t.Fatal(err)
	}
	result := page.(map[string]any)
	events := result["events"].([]map[string]any)
	if result["epoch"] != "epoch-1" || len(events) != 2 || result["nextAfterSeq"] != int64(2) {
		t.Fatalf("forward page=%#v", result)
	}
	first := events[0]["event"].(map[string]any)
	second := events[1]["event"].(map[string]any)
	if first["type"] != "turn" || second["type"] != "item" || second["turnId"] != "turn-1" {
		t.Fatalf("events=%#v", events)
	}

	latest, err := fixture.server.chatHistoryEventsAPI(ctx, fixture.user, fixture.orgID, map[string]any{"chatSessionId": sessionID, "latest": true, "limit": float64(2)})
	if err != nil {
		t.Fatal(err)
	}
	latestResult := latest.(map[string]any)
	latestEvents := latestResult["events"].([]map[string]any)
	// The newest page contains the two items and also prepends their owning
	// turn even though that turn is older than the page window.
	if len(latestEvents) != 3 || latestEvents[0]["event"].(map[string]any)["type"] != "turn" || latestResult["nextBeforeSeq"] != int64(2) {
		t.Fatalf("latest page=%#v", latestResult)
	}

	ofWorkspace, err := fixture.server.chatHistoryOfWorkspaceAPI(ctx, fixture.user, fixture.orgID, map[string]any{"workspaceId": workspaceID})
	if err != nil {
		t.Fatal(err)
	}
	rows := ofWorkspace.([]map[string]any)
	if len(rows) != 1 || rows[0]["id"] != sessionID || rows[0]["title"] != "Purple regression" || rows[0]["harness"] != "claude" {
		t.Fatalf("ofWorkspace=%#v", rows)
	}
	if _, exists := rows[0]["workspaceId"]; exists {
		t.Fatalf("cloud workspace row has additive legacy shape: %#v", rows[0])
	}

	search, err := fixture.server.chatHistorySearchAPI(ctx, fixture.user, fixture.orgID, map[string]any{"query": "purple regression", "limit": float64(5)})
	if err != nil {
		t.Fatal(err)
	}
	hits := search.([]map[string]any)
	if len(hits) == 0 || hits[0]["sessionId"] != sessionID || hits[0]["itemId"] == nil || hits[0]["kind"] == nil || hits[0]["score"] == nil {
		t.Fatalf("search=%#v", search)
	}
	snippet, _ := hits[0]["snippet"].(string)
	if !strings.Contains(snippet, "«") || !strings.Contains(snippet, "»") {
		t.Fatalf("snippet=%q", snippet)
	}
}

func TestCloudChatHistorySearchFindsCodeNamesAndGroupsCopies(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	ctx := context.Background()
	workspaceID := uuid.NewString()
	text := "Fixed packages/chat-runtime/src/harness/acp/acpAdapter.ts"
	pushHit := func(user *User, harnessSession, content string) string {
		t.Helper()
		sessionID := uuid.NewString()
		input := cloudChatTestPushInput(sessionID, workspaceID)
		input["harnessSessionId"] = harnessSession
		input["events"] = []any{
			map[string]any{"seq": float64(1), "ts": float64(1), "event": map[string]any{"type": "item", "turnId": "turn-1", "item": map[string]any{"id": "hit", "kind": "agent_message", "text": content, "startedAtMs": float64(1)}}},
		}
		if _, err := fixture.server.chatHistoryPushAPI(ctx, user, fixture.orgID, input); err != nil {
			t.Fatal(err)
		}
		return sessionID
	}
	first := pushHit(fixture.user, "harness-copy", text)
	copy := pushHit(fixture.user, "harness-copy", text)
	unrelated := pushHit(fixture.user, "harness-unrelated", "Nothing relevant here")

	other, err := fixture.auth.CreateUser(ctx, "cloud-chat-search-member@example.com", "password-1", "Other")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.auth.db.Exec(`INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`, fixture.orgID, other.ID, "member", nowMillis()); err != nil {
		t.Fatal(err)
	}
	someoneElses := pushHit(other, "harness-copy", text)

	search, err := fixture.server.chatHistorySearchAPI(ctx, fixture.user, fixture.orgID, map[string]any{"query": "acpAdapter", "limit": float64(10)})
	if err != nil {
		t.Fatal(err)
	}
	hits := search.([]map[string]any)
	copyHits := 0
	for _, hit := range hits {
		if hit["sessionId"] == first || hit["sessionId"] == copy {
			copyHits++
		}
		if hit["sessionId"] == unrelated || hit["sessionId"] == someoneElses {
			t.Fatalf("unexpected hit in %#v", hits)
		}
	}
	if copyHits != 1 {
		t.Fatalf("copies should collapse to one hit, got %#v", hits)
	}

	theirs, err := fixture.server.chatHistorySearchAPI(ctx, other, fixture.orgID, map[string]any{"query": "acpAdapter", "limit": float64(10)})
	if err != nil {
		t.Fatal(err)
	}
	theirHits := theirs.([]map[string]any)
	if len(theirHits) == 0 || theirHits[0]["sessionId"] != someoneElses {
		t.Fatalf("other user's hits=%#v", theirHits)
	}
}

func TestCloudChatHistoryRequiresActiveMembershipBeforeSessionAccess(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	ctx := context.Background()
	sessionID := uuid.NewString()
	workspaceID := uuid.NewString()
	if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, cloudChatTestPushInput(sessionID, workspaceID)); err != nil {
		t.Fatal(err)
	}

	_, err := fixture.server.chatHistoryEventsAPI(ctx, fixture.user, "", map[string]any{"chatSessionId": sessionID})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "FORBIDDEN" || procedureErr.message != "No active organization selected" {
		t.Fatalf("missing active org err=%v", err)
	}
	if _, err := fixture.auth.db.Exec(`DELETE FROM organization_members WHERE organization_id=? AND user_id=?`, fixture.orgID, fixture.user.ID); err != nil {
		t.Fatal(err)
	}
	_, err = fixture.server.chatHistoryEventsAPI(ctx, fixture.user, fixture.orgID, map[string]any{"chatSessionId": sessionID})
	if !errors.As(err, &procedureErr) || procedureErr.code != "FORBIDDEN" || procedureErr.message != "Not a member of this organization" {
		t.Fatalf("removed member err=%v", err)
	}
}

func TestCloudChatHistoryPushClaimsSessionWithoutWorkspace(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	ctx := context.Background()
	sessionID := uuid.NewString()
	workspaceID := uuid.NewString()
	now := nowMillis()
	if _, err := fixture.auth.db.Exec(`INSERT INTO chat_sessions(id,organization_id,created_by,v2_workspace_id,epoch,last_seq,last_active_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`, sessionID, fixture.orgID, fixture.user.ID, nil, nil, 0, now, now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, cloudChatTestPushInput(sessionID, workspaceID)); err != nil {
		t.Fatal(err)
	}
	var claimed string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(v2_workspace_id,'') FROM chat_sessions WHERE id=?`, sessionID).Scan(&claimed); err != nil {
		t.Fatal(err)
	}
	if claimed != workspaceID {
		t.Fatalf("claimed workspace=%q", claimed)
	}
}

func TestCloudChatHistoryPushNewerWinsAndAccess(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	ctx := context.Background()
	sessionID := uuid.NewString()
	workspaceID := uuid.NewString()
	input := cloudChatTestPushInput(sessionID, workspaceID)
	if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, input); err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.auth.db.Exec(`INSERT INTO cloud_workspaces(id,organization_id,created_at) VALUES(?,?,?)`, workspaceID, fixture.orgID, nowMillis()); err != nil {
		t.Fatal(err)
	}
	// A retried older version must not overwrite the newer folded body.
	update := cloudChatTestPushInput(sessionID, workspaceID)
	update["events"] = []any{
		map[string]any{"seq": float64(5), "ts": float64(1004), "event": map[string]any{"type": "item", "turnId": "turn-1", "item": map[string]any{"id": "agent-1", "kind": "agent_message", "startedAtMs": float64(1002), "text": "newest answer"}}},
	}
	if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, update); err != nil {
		t.Fatal(err)
	}
	stale := cloudChatTestPushInput(sessionID, workspaceID)
	stale["events"] = []any{
		map[string]any{"seq": float64(4), "ts": float64(1003), "event": map[string]any{"type": "item", "turnId": "turn-1", "item": map[string]any{"id": "agent-1", "kind": "agent_message", "startedAtMs": float64(1002), "text": "stale answer"}}},
	}
	if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, stale); err != nil {
		t.Fatal(err)
	}
	var body string
	if err := fixture.auth.db.QueryRow(`SELECT body FROM chat_items WHERE session_id=? AND item_id='agent-1'`, sessionID).Scan(&body); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(body, "newest answer") || strings.Contains(body, "stale answer") {
		t.Fatalf("body=%s", body)
	}

	outsider, err := fixture.auth.CreateUser(ctx, "cloud-chat-outsider@example.com", "password-1", "Outsider")
	if err != nil {
		t.Fatal(err)
	}
	outsiderOrg, err := fixture.auth.FirstOrganization(ctx, outsider.ID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = fixture.server.chatHistoryEventsAPI(ctx, outsider, outsiderOrg, map[string]any{"chatSessionId": sessionID})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "NOT_FOUND" {
		t.Fatalf("outsider err=%v", err)
	}
	movedWorkspace := uuid.NewString()
	moved := cloudChatTestPushInput(sessionID, movedWorkspace)
	_, err = fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, moved)
	if !errors.As(err, &procedureErr) || procedureErr.code != "CONFLICT" {
		t.Fatalf("moved err=%v", err)
	}
}

func TestCloudChatHistoryLatestPaginationMatchesUpstreamExample(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	ctx := context.Background()
	sessionID := uuid.NewString()
	workspaceID := uuid.NewString()
	input := cloudChatTestPushInput(sessionID, workspaceID)
	events := []any{
		map[string]any{"seq": float64(1), "ts": float64(1), "event": map[string]any{"type": "turn", "turn": map[string]any{"id": "turn-1", "status": "completed", "startedAtMs": float64(1)}}},
	}
	for index, id := range []string{"a1", "a2", "a3"} {
		seq := float64(index + 2)
		events = append(events, map[string]any{"seq": seq, "ts": float64(1), "event": map[string]any{"type": "item", "turnId": "turn-1", "item": map[string]any{"id": id, "kind": "agent_message", "text": id, "startedAtMs": seq}}})
	}
	input["events"] = events
	if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, input); err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.auth.db.Exec(`INSERT INTO cloud_workspaces(id,organization_id,created_at) VALUES(?,?,?)`, workspaceID, fixture.orgID, nowMillis()); err != nil {
		t.Fatal(err)
	}

	page, err := fixture.server.chatHistoryEventsAPI(ctx, fixture.user, fixture.orgID, map[string]any{"chatSessionId": sessionID, "latest": true, "limit": float64(2)})
	if err != nil {
		t.Fatal(err)
	}
	result := page.(map[string]any)
	rows := result["events"].([]map[string]any)
	seqs := make([]int64, 0, len(rows))
	for _, row := range rows {
		seqs = append(seqs, row["seq"].(int64))
	}
	if len(seqs) != 3 || seqs[0] != 1 || seqs[1] != 3 || seqs[2] != 4 || result["nextBeforeSeq"] != int64(3) {
		t.Fatalf("latest=%#v seqs=%v", result, seqs)
	}

	older, err := fixture.server.chatHistoryEventsAPI(ctx, fixture.user, fixture.orgID, map[string]any{"chatSessionId": sessionID, "latest": true, "beforeSeq": float64(3), "limit": float64(5)})
	if err != nil {
		t.Fatal(err)
	}
	olderResult := older.(map[string]any)
	rows = olderResult["events"].([]map[string]any)
	seqs = seqs[:0]
	for _, row := range rows {
		seqs = append(seqs, row["seq"].(int64))
	}
	if len(seqs) != 2 || seqs[0] != 1 || seqs[1] != 2 || olderResult["nextBeforeSeq"] != nil {
		t.Fatalf("older=%#v seqs=%v", olderResult, seqs)
	}
}

func TestCloudChatHistoryRetryKeepsFirstAppearanceOrderAndNewestBody(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	ctx := context.Background()
	sessionID := uuid.NewString()
	workspaceID := uuid.NewString()
	tool := func(seq float64, status string) map[string]any {
		return map[string]any{"seq": seq, "ts": float64(1), "event": map[string]any{"type": "item", "turnId": "turn-1", "item": map[string]any{"id": "tool", "kind": "tool_call", "title": "Run tests", "toolKind": "execute", "toolName": "bash", "status": status, "content": []any{}, "startedAtMs": float64(1)}}}
	}
	reply := func(seq float64) map[string]any {
		return map[string]any{"seq": seq, "ts": float64(1), "event": map[string]any{"type": "item", "turnId": "turn-1", "item": map[string]any{"id": "reply", "kind": "agent_message", "text": "Running the tests now", "startedAtMs": float64(1)}}}
	}
	push := func(events ...map[string]any) {
		t.Helper()
		input := cloudChatTestPushInput(sessionID, workspaceID)
		encoded := make([]any, 0, len(events))
		for _, event := range events {
			encoded = append(encoded, event)
		}
		input["events"] = encoded
		if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, input); err != nil {
			t.Fatal(err)
		}
	}
	push(tool(1, "running"), reply(2))
	push(tool(3, "completed"))
	// A retried batch can arrive backwards; first_seq still orders display while
	// seq 3 remains the surviving version of the item body.
	push(tool(3, "completed"), reply(2), tool(1, "running"))
	if _, err := fixture.auth.db.Exec(`INSERT INTO cloud_workspaces(id,organization_id,created_at) VALUES(?,?,?)`, workspaceID, fixture.orgID, nowMillis()); err != nil {
		t.Fatal(err)
	}
	page, err := fixture.server.chatHistoryEventsAPI(ctx, fixture.user, fixture.orgID, map[string]any{"chatSessionId": sessionID})
	if err != nil {
		t.Fatal(err)
	}
	events := page.(map[string]any)["events"].([]map[string]any)
	if len(events) != 2 || events[0]["seq"] != int64(1) || events[1]["seq"] != int64(2) {
		t.Fatalf("events=%#v", events)
	}
	item := events[0]["event"].(map[string]any)["item"].(map[string]any)
	if item["status"] != "completed" {
		t.Fatalf("item=%#v", item)
	}
	var lastSeq int64
	if err := fixture.auth.db.QueryRow(`SELECT last_seq FROM chat_sessions WHERE id=?`, sessionID).Scan(&lastSeq); err != nil {
		t.Fatal(err)
	}
	if lastSeq != 3 {
		t.Fatalf("lastSeq=%d", lastSeq)
	}
}

func TestCloudChatHistoryLateRetryKeepsNewerSessionMetadata(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	ctx := context.Background()
	sessionID := uuid.NewString()
	workspaceID := uuid.NewString()
	push := func(status, title string, seq float64) {
		t.Helper()
		input := cloudChatTestPushInput(sessionID, workspaceID)
		input["events"] = []any{map[string]any{"seq": seq, "ts": float64(1), "event": map[string]any{"type": "session", "session": map[string]any{"status": status, "title": title, "harness": "claude"}}}}
		if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, input); err != nil {
			t.Fatal(err)
		}
	}
	push("running", "Old title", 1)
	push("idle", "New title", 2)
	push("running", "Old title", 1)
	var status, title string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(status,''),COALESCE(title,'') FROM chat_sessions WHERE id=?`, sessionID).Scan(&status, &title); err != nil {
		t.Fatal(err)
	}
	if status != "idle" || title != "New title" {
		t.Fatalf("status=%q title=%q", status, title)
	}
}

func TestCloudChatHistoryRejectsBadPush(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	ctx := context.Background()
	input := cloudChatTestPushInput(uuid.NewString(), uuid.NewString())
	input["events"] = []any{}
	if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, input); err == nil {
		t.Fatal("empty events accepted")
	}
	input = cloudChatTestPushInput(uuid.NewString(), uuid.NewString())
	input["events"].([]any)[0].(map[string]any)["seq"] = float64(0)
	if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, input); err == nil {
		t.Fatal("zero seq accepted")
	}
	input = cloudChatTestPushInput(uuid.NewString(), uuid.NewString())
	input["events"].([]any)[0].(map[string]any)["event"] = map[string]any{"type": "mystery"}
	if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, input); err == nil {
		t.Fatal("unknown durable event accepted")
	}
}

func TestCloudChatHistoryEpochResetClearsOldItems(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	ctx := context.Background()
	sessionID := uuid.NewString()
	workspaceID := uuid.NewString()
	if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, cloudChatTestPushInput(sessionID, workspaceID)); err != nil {
		t.Fatal(err)
	}
	reset := cloudChatTestPushInput(sessionID, workspaceID)
	reset["epoch"] = "epoch-2"
	reset["events"] = []any{
		map[string]any{"seq": float64(1), "ts": float64(2000), "event": map[string]any{"type": "session", "session": map[string]any{"status": "running", "harness": "claude", "title": "Fresh epoch"}}},
	}
	if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, reset); err != nil {
		t.Fatal(err)
	}
	var itemCount, turnCount int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM chat_items WHERE session_id=?`, sessionID).Scan(&itemCount); err != nil {
		t.Fatal(err)
	}
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM chat_turns WHERE session_id=?`, sessionID).Scan(&turnCount); err != nil {
		t.Fatal(err)
	}
	if itemCount != 0 || turnCount != 0 {
		t.Fatalf("epoch reset kept items=%d turns=%d", itemCount, turnCount)
	}
	var title string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(title,'') FROM chat_sessions WHERE id=?`, sessionID).Scan(&title); err != nil {
		t.Fatal(err)
	}
	if title != "Fresh epoch" {
		t.Fatalf("title=%q", title)
	}
}

func TestCloudChatHistorySyncEnabledShape(t *testing.T) {
	server := &Server{}
	result := server.chatHistorySyncEnabledAPI()
	if result["enabled"] != true || result["checkpointGapMs"] != 3000 {
		t.Fatalf("syncEnabled=%#v", result)
	}
}

func TestCloudChatHistoryMalformedKnownItemFallsBackToUnknownShape(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	ctx := context.Background()
	sessionID := uuid.NewString()
	workspaceID := uuid.NewString()
	input := cloudChatTestPushInput(sessionID, workspaceID)
	// Upstream's item schema is a union with the loose unknown-item schema. A
	// known kind missing its kind-specific payload is therefore still durable
	// when the common base fields are valid; it merely indexes no search text.
	input["events"] = []any{
		map[string]any{"seq": float64(1), "ts": float64(1), "event": map[string]any{"type": "item", "turnId": "turn-1", "item": map[string]any{"id": "broken-agent", "kind": "agent_message", "startedAtMs": float64(1)}}},
	}
	if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, input); err != nil {
		t.Fatalf("malformed known item should parse through the unknown-item fallback: %v", err)
	}
	var body, searchText string
	if err := fixture.auth.db.QueryRow(`SELECT body,search_text FROM chat_items WHERE session_id=? AND item_id=?`, sessionID, "broken-agent").Scan(&body, &searchText); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(body, `"kind":"agent_message"`) || searchText != "" {
		t.Fatalf("body=%s search=%q", body, searchText)
	}
}

func TestCloudChatHistoryCatchFieldsNormalizeBeforeStorage(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	ctx := context.Background()
	sessionID := uuid.NewString()
	workspaceID := uuid.NewString()
	input := cloudChatTestPushInput(sessionID, workspaceID)
	input["events"] = []any{
		map[string]any{"seq": float64(1), "ts": float64(1), "event": map[string]any{"type": "turn", "turn": map[string]any{
			"id": "turn-1", "status": "failed", "startedAtMs": float64(1),
			"error":        map[string]any{"message": "boom", "kind": "not-a-real-kind"},
			"sessionUsage": "not-an-object",
		}}},
	}
	if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, input); err != nil {
		t.Fatal(err)
	}
	var raw string
	if err := fixture.auth.db.QueryRow(`SELECT body FROM chat_turns WHERE session_id=? AND turn_id=?`, sessionID, "turn-1").Scan(&raw); err != nil {
		t.Fatal(err)
	}
	var body map[string]any
	if err := json.Unmarshal([]byte(raw), &body); err != nil {
		t.Fatal(err)
	}
	errorBody, _ := body["error"].(map[string]any)
	if _, exists := errorBody["kind"]; exists {
		t.Fatalf("invalid caught error kind retained in %s", raw)
	}
	if _, exists := body["sessionUsage"]; exists {
		t.Fatalf("invalid caught sessionUsage retained in %s", raw)
	}
}

func TestCloudChatHistoryPushByteCaps(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	ctx := context.Background()
	paddedEvents := func(textLengths ...int) []any {
		events := make([]any, 0, len(textLengths))
		for index, textLength := range textLengths {
			id := string(rune('a' + index))
			id = "pa" + id
			events = append(events, map[string]any{"seq": float64(index + 1), "ts": float64(1), "event": map[string]any{"type": "item", "turnId": "turn-1", "item": map[string]any{"id": id, "kind": "agent_message", "startedAtMs": float64(1), "text": strings.Repeat("x", textLength)}}})
		}
		return events
	}
	pushEvents := func(events []any) error {
		input := cloudChatTestPushInput(uuid.NewString(), uuid.NewString())
		input["events"] = events
		_, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, input)
		return err
	}

	// With this fixed envelope and a three-character item id, the empty-text
	// durable event is exactly 102 bytes as JSON.stringify measures it.
	const emptyEventBytes = 102
	if err := pushEvents(paddedEvents(cloudChatMaxEventBytes - emptyEventBytes)); err != nil {
		t.Fatalf("exactly max-sized event rejected: %v", err)
	}
	if err := pushEvents(paddedEvents(cloudChatMaxEventBytes + 1 - emptyEventBytes)); err == nil {
		t.Fatal("event one byte over the individual cap accepted")
	}

	// 400000+400000+248576 == 1 MiB. Each event is below its own 512 KiB cap,
	// so these cases isolate the whole-push byte refinement.
	under := cloudChatMaxPushBytes - 800000
	if err := pushEvents(paddedEvents(400000-emptyEventBytes, 400000-emptyEventBytes, under-emptyEventBytes)); err != nil {
		t.Fatalf("exactly max-sized push rejected: %v", err)
	}
	if err := pushEvents(paddedEvents(400000-emptyEventBytes, 400000-emptyEventBytes, under+1-emptyEventBytes)); err == nil {
		t.Fatal("push one byte over the aggregate cap accepted")
	}
}

func TestCloudChatHistoryExactInputValidationBoundaries(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	ctx := context.Background()
	sessionID := uuid.NewString()
	workspaceID := uuid.NewString()

	input := cloudChatTestPushInput(sessionID, workspaceID)
	input["sessionId"] = " " + sessionID + " "
	if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, input); err == nil {
		t.Fatal("whitespace-padded session UUID accepted")
	}

	input = cloudChatTestPushInput(sessionID, workspaceID)
	input["harnessSessionId"] = nil
	if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, input); err == nil {
		t.Fatal("null harnessSessionId accepted")
	}

	// z.string().min(1) does not trim: a single-space harness is upstream-valid
	// even though it is not useful as a display name.
	input = cloudChatTestPushInput(sessionID, workspaceID)
	input["harness"] = " "
	if _, err := fixture.server.chatHistoryPushAPI(ctx, fixture.user, fixture.orgID, input); err != nil {
		t.Fatalf("single-space harness should satisfy upstream min(1): %v", err)
	}

	if _, err := fixture.server.chatHistoryEventsAPI(ctx, fixture.user, fixture.orgID, map[string]any{"chatSessionId": uuid.NewString(), "limit": float64(0)}); err == nil {
		t.Fatal("zero events limit accepted")
	}
	for key, value := range map[string]any{"limit": nil, "latest": nil, "afterSeq": nil, "beforeSeq": nil} {
		if _, err := fixture.server.chatHistoryEventsAPI(ctx, fixture.user, fixture.orgID, map[string]any{"chatSessionId": uuid.NewString(), key: value}); err == nil {
			t.Fatalf("null %s accepted", key)
		}
	}
	if _, err := fixture.server.chatHistoryEventsAPI(ctx, fixture.user, fixture.orgID, map[string]any{"chatSessionId": uuid.NewString(), "latest": true, "beforeSeq": float64(2147483648)}); err == nil {
		t.Fatal("out-of-range beforeSeq accepted")
	}
	_, err := fixture.server.chatHistoryEventsAPI(ctx, fixture.user, fixture.orgID, map[string]any{"chatSessionId": uuid.NewString(), "afterSeq": float64(9007199254740991)})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "NOT_FOUND" {
		t.Fatalf("max-safe afterSeq should pass validation and miss the session, err=%v", err)
	}
	_, err = fixture.server.chatHistoryEventsAPI(ctx, fixture.user, fixture.orgID, map[string]any{"chatSessionId": uuid.NewString(), "afterSeq": float64(9007199254740992)})
	if !errors.As(err, &procedureErr) || procedureErr.code != "BAD_REQUEST" {
		t.Fatalf("unsafe afterSeq err=%v", err)
	}
	if _, err := fixture.server.chatHistorySearchAPI(ctx, fixture.user, fixture.orgID, map[string]any{"query": "purple", "limit": float64(51)}); err == nil {
		t.Fatal("search limit above 50 accepted")
	}
}

func TestCloudChatJSONMatchesJSONStringifyEscaping(t *testing.T) {
	encoded := cloudChatJSON(map[string]any{"x": "<>&\u2028\n\x01"})
	expected := "{\"x\":\"<>&\u2028\\n\\u0001\"}"
	if encoded != expected {
		t.Fatalf("encoded=%q expected=%q", encoded, expected)
	}
	if got, want := len(encoded), len(expected); got != want {
		t.Fatalf("byte length=%d want=%d", got, want)
	}
}

func TestCloudChatNullableMSMatchesInvalidDateRange(t *testing.T) {
	if valid := cloudChatNullableMS(float64(8.64e15)); !valid.Valid {
		t.Fatal("largest valid JavaScript Date became NULL")
	}
	for _, value := range []float64{8.64e15 + 1, -8.64e15 - 1} {
		if valid := cloudChatNullableMS(value); valid.Valid {
			t.Fatalf("invalid JavaScript Date %v did not become NULL", value)
		}
	}
}
