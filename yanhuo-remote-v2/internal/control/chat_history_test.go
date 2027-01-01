package control

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"
)

type chatHistoryTestFixture struct {
	server    *Server
	auth      *AuthStore
	user      *User
	orgID     string
	agentID   string
	sessionID string
}

func newChatHistoryTestFixture(t *testing.T) *chatHistoryTestFixture {
	t.Helper()
	ctx := context.Background()
	auth, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { auth.Close() })
	if err := migrateChatHistory(ctx, auth.db); err != nil {
		t.Fatal(err)
	}
	user, err := auth.DefaultUser(ctx)
	if err != nil {
		t.Fatal(err)
	}
	orgID, err := auth.FirstOrganization(ctx, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	agent, err := auth.CreateAgent(ctx, user.ID, orgID, map[string]any{"name": "History Bot"})
	if err != nil {
		t.Fatal(err)
	}
	agentID, _ := agent["id"].(string)
	dm, err := auth.ensureDirectMessage(ctx, user.ID, agentID)
	if err != nil {
		t.Fatal(err)
	}
	sessionID, _ := dm["sessionId"].(string)
	server := &Server{auth: auth, agentHub: newAgentSessionHub()}
	return &chatHistoryTestFixture{server: server, auth: auth, user: user, orgID: orgID, agentID: agentID, sessionID: sessionID}
}

func (f *chatHistoryTestFixture) appendTurn(t *testing.T, turnID, promptID, input, answer string, created, finished int64) {
	t.Helper()
	ctx := context.Background()
	if _, err := f.auth.db.ExecContext(ctx, `INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,response_text,created_at,updated_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
		turnID, f.orgID, f.agentID, f.sessionID, promptID, f.user.ID, "completed", input, answer, created, finished, finished); err != nil {
		t.Fatal(err)
	}
	f.server.recordBotTurnStarted(ctx, f.sessionID, turnID, promptID, input, created)
	f.server.recordBotTurnFinished(ctx, f.sessionID, turnID, "completed", answer, "", created, finished, nil)
}

func TestChatHistorySessionsProjectsDurableBotJournal(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	now := nowMillis()
	fixture.appendTurn(t, uuid.NewString(), uuid.NewString(), "Investigate the flaky migration test", "The index migration is stable.", now-2000, now-1000)

	result, err := fixture.server.chatHistorySessionsAPI(context.Background(), fixture.user, fixture.orgID, map[string]any{"limit": float64(10)})
	if err != nil {
		t.Fatal(err)
	}
	rows, ok := result.([]map[string]any)
	if !ok || len(rows) != 1 {
		t.Fatalf("rows=%#v", result)
	}
	row := rows[0]
	if row["id"] != fixture.sessionID || row["controlSessionId"] != fixture.sessionID {
		t.Fatalf("session ids=%#v", row)
	}
	title, _ := row["title"].(*string)
	if title == nil || *title != "Investigate the flaky migration test" {
		t.Fatalf("title=%#v", row["title"])
	}
	if row["turnCount"] != 1 || row["running"] != false {
		t.Fatalf("stats=%#v", row)
	}
}

func TestChatHistoryEventsCursorPaginationAndHostSessionAlias(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	now := nowMillis()
	fixture.appendTurn(t, uuid.NewString(), uuid.NewString(), "first prompt", "first answer", now-3000, now-2500)
	fixture.appendTurn(t, uuid.NewString(), uuid.NewString(), "second prompt", "second answer", now-2000, now-1500)

	workspaceID := uuid.NewString()
	hostChatID := uuid.NewString()
	if err := fixture.server.saveBotSessionHostBinding(context.Background(), fixture.sessionID, botSessionHostBinding{
		OrganizationID: fixture.orgID,
		MachineID:      "machine-a",
		WorkspaceID:    workspaceID,
		Harness:        "yanhuo-coder-acp",
		ChatSessionID:  hostChatID,
	}); err != nil {
		t.Fatal(err)
	}

	page, err := fixture.server.chatHistoryEventsAPI(context.Background(), fixture.user, fixture.orgID, map[string]any{
		"chatSessionId": hostChatID,
		"latest":        true,
		"limit":         float64(2),
	})
	if err != nil {
		t.Fatal(err)
	}
	result, ok := page.(map[string]any)
	if !ok {
		t.Fatalf("page=%#v", page)
	}
	events, _ := result["events"].([]map[string]any)
	if len(events) != 2 {
		t.Fatalf("events len=%d result=%#v", len(events), result)
	}
	firstSeq, _ := events[0]["seq"].(int64)
	secondSeq, _ := events[1]["seq"].(int64)
	if firstSeq >= secondSeq {
		t.Fatalf("events not ascending: %#v", events)
	}
	if result["nextBeforeSeq"] == nil {
		t.Fatalf("expected nextBeforeSeq for a partial page: %#v", result)
	}

	ofWorkspace, err := fixture.server.chatHistoryOfWorkspaceAPI(context.Background(), fixture.user, fixture.orgID, map[string]any{"workspaceId": workspaceID})
	if err != nil {
		t.Fatal(err)
	}
	rows, _ := ofWorkspace.([]map[string]any)
	if len(rows) != 1 || rows[0]["id"] != hostChatID || rows[0]["workspaceId"] != workspaceID {
		t.Fatalf("ofWorkspace=%#v", ofWorkspace)
	}
}

func TestChatHistoryEventsRejectCrossTenantAndMalformedInput(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	now := nowMillis()
	fixture.appendTurn(t, uuid.NewString(), uuid.NewString(), "secret tenant data", "answer", now-1000, now)
	outsider, err := fixture.auth.CreateUser(context.Background(), "chat-outsider@example.com", "password-1", "Outsider")
	if err != nil {
		t.Fatal(err)
	}
	outsiderOrg, err := fixture.auth.FirstOrganization(context.Background(), outsider.ID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = fixture.server.chatHistoryEventsAPI(context.Background(), outsider, outsiderOrg, map[string]any{"chatSessionId": fixture.sessionID})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "NOT_FOUND" {
		t.Fatalf("err=%v", err)
	}
	if _, err := fixture.server.chatHistoryEventsAPI(context.Background(), fixture.user, fixture.orgID, map[string]any{"chatSessionId": "not-a-uuid"}); err == nil {
		t.Fatal("expected malformed uuid rejection")
	}
}

func TestChatHistorySearchFindsTurnsAndJournalText(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	now := nowMillis()
	fixture.appendTurn(t, uuid.NewString(), uuid.NewString(), "Please inspect the purple websocket regression", "The purple regression is fixed.", now-2000, now-1000)

	result, err := fixture.server.chatHistorySearchAPI(context.Background(), fixture.user, fixture.orgID, map[string]any{"query": "purple websocket", "limit": float64(5)})
	if err != nil {
		t.Fatal(err)
	}
	rows, ok := result.([]map[string]any)
	if !ok || len(rows) != 1 {
		t.Fatalf("search=%#v", result)
	}
	if rows[0]["sessionId"] != fixture.sessionID {
		t.Fatalf("row=%#v", rows[0])
	}
	snippet, _ := rows[0]["snippet"].(string)
	if !strings.Contains(snippet, "purple websocket") {
		t.Fatalf("snippet=%q", snippet)
	}

	// Percent and underscore are data, not wildcards.
	result, err = fixture.server.chatHistorySearchAPI(context.Background(), fixture.user, fixture.orgID, map[string]any{"query": "%%%%", "limit": float64(5)})
	if err != nil {
		t.Fatal(err)
	}
	rows, _ = result.([]map[string]any)
	if len(rows) != 0 {
		t.Fatalf("wildcard query matched rows: %#v", rows)
	}
}

func TestChatHistoryMigrationIsIdempotent(t *testing.T) {
	ctx := context.Background()
	auth, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer auth.Close()
	for i := 0; i < 2; i++ {
		if err := migrateChatHistory(ctx, auth.db); err != nil {
			t.Fatal(err)
		}
	}
	var count int
	if err := auth.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_agent_sessions_org_activity'`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("index count=%d", count)
	}
}

func TestChatHistorySearchAndFilterEmptyQueryListsFilteredSessions(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	now := nowMillis()
	fixture.appendTurn(t, uuid.NewString(), uuid.NewString(), "filter me", "done", now-1000, now)
	result, err := fixture.server.chatHistorySearchAndFilterAPI(context.Background(), fixture.user, fixture.orgID, map[string]any{"agentId": fixture.agentID, "limit": float64(10)})
	if err != nil {
		t.Fatal(err)
	}
	rows, _ := result.([]map[string]any)
	if len(rows) != 1 || rows[0]["agentId"] != fixture.agentID {
		t.Fatalf("rows=%#v", rows)
	}
	encoded, err := json.Marshal(rows[0])
	if err != nil || !strings.Contains(string(encoded), "filter me") {
		t.Fatalf("encoded=%s err=%v", encoded, err)
	}
}

func TestChatHistorySearchAndFilterMissingActiveOrgUsesUpstreamErrorContract(t *testing.T) {
	fixture := newChatHistoryTestFixture(t)
	_, err := fixture.server.chatHistorySearchAndFilterAPI(context.Background(), fixture.user, "", map[string]any{})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) {
		t.Fatalf("err=%v", err)
	}
	if procedureErr.code != "FORBIDDEN" || procedureErr.message != "No active organization selected" {
		t.Fatalf("procedure error=%#v", procedureErr)
	}
}
