package control

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

// deadLetterRequest exercises the REST dead-letter endpoints end-to-end
// through the real server mux (routes registered in server.go).
func deadLetterRequest(t *testing.T, serverURL, method, path, token string) (int, map[string]any, string) {
	t.Helper()
	req, err := http.NewRequest(method, serverURL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	var decoded map[string]any
	if len(body) > 0 {
		_ = json.Unmarshal(body, &decoded)
	}
	return res.StatusCode, decoded, string(body)
}

func insertDeadLetterRow(t *testing.T, auth *AuthStore, promptID, orgID, text string) {
	t.Helper()
	// The privacy classifier resolves the bound session: model it honestly as
	// a shared channel session (org-visible) rather than leaving it dangling,
	// which the fail-closed classifier treats as personal.
	if _, err := auth.db.ExecContext(context.Background(),
		`INSERT OR IGNORE INTO agent_sessions(id,organization_id,agent_id,kind,user_id,created_at,last_activity_at) VALUES(?,?,?,?,?,?,?)`,
		"sess-1", orgID, "agent-1", "channel", "user-1", nowMillis(), nowMillis()); err != nil {
		t.Fatal(err)
	}
	row := &botInboxRow{
		PromptID: promptID, OrganizationID: orgID, AgentID: "agent-1",
		SessionID: "sess-1", UserID: "user-1", Text: text,
		TargetSnapshot: "{}", Status: botInboxStatusDead, Attempts: 5,
	}
	created, _, err := insertBotInboxRow(context.Background(), auth.db, row)
	if err != nil || !created {
		t.Fatalf("seed dead letter created=%v err=%v", created, err)
	}
	reason := "test dead letter"
	if _, err := auth.db.ExecContext(context.Background(),
		`UPDATE bot_inbox SET status=?,dead_letter_reason=?,finished_at=? WHERE prompt_id=?`,
		botInboxStatusDead, reason, time.Now().UnixMilli(), promptID); err != nil {
		t.Fatal(err)
	}
}

func TestBotInboxDeadLetterAPIAuthAndCrossTenant(t *testing.T) {
	httpServer, _, _, auth, ownerID := relayAccessFixture(t)
	ctx := context.Background()
	user, err := auth.UserByID(ctx, ownerID)
	if err != nil {
		t.Fatal(err)
	}
	orgs, err := auth.OrganizationsForUser(ctx, user.ID)
	if err != nil || len(orgs) == 0 {
		t.Fatalf("default user needs an organization: %v", err)
	}
	orgID := orgs[0].ID
	insertDeadLetterRow(t, auth, "dl-owner-1", orgID, "restart the indexer")
	ownerToken := sessionTokenForUser(t, auth, ownerID)

	// Unauthenticated callers get 401 on both endpoints.
	if status, _, _ := deadLetterRequest(t, httpServer.URL, http.MethodGet, "/api/mobile/bot-inbox/dead-letters?organizationId="+orgID, ""); status != http.StatusUnauthorized {
		t.Fatalf("unauthenticated list status=%d want 401", status)
	}
	if status, _, _ := deadLetterRequest(t, httpServer.URL, http.MethodPost, "/api/mobile/bot-inbox/dead-letters/dl-owner-1/replay", ""); status != http.StatusUnauthorized {
		t.Fatalf("unauthenticated replay status=%d want 401", status)
	}

	// A cross-tenant outsider gets 404 for both list and replay — never a
	// signal that the organization or the prompt exists.
	outsider, err := auth.CreateUser(ctx, "dl-outsider@example.com", "password-1", "Outsider")
	if err != nil {
		t.Fatal(err)
	}
	outsiderToken := sessionTokenForUser(t, auth, outsider.ID)
	if status, body, _ := deadLetterRequest(t, httpServer.URL, http.MethodGet, "/api/mobile/bot-inbox/dead-letters?organizationId="+orgID, outsiderToken); status != http.StatusNotFound {
		t.Fatalf("cross-tenant list status=%d want 404: %v", status, body)
	}
	if status, body, _ := deadLetterRequest(t, httpServer.URL, http.MethodPost, "/api/mobile/bot-inbox/dead-letters/dl-owner-1/replay", outsiderToken); status != http.StatusNotFound {
		t.Fatalf("cross-tenant replay status=%d want 404: %v", status, body)
	}

	// The owner lists their org's dead letters successfully.
	if status, _, raw := deadLetterRequest(t, httpServer.URL, http.MethodGet, "/api/mobile/bot-inbox/dead-letters?organizationId="+orgID, ownerToken); status != http.StatusOK {
		t.Fatalf("owner list status=%d want 200: %s", status, raw)
	}

	// An organization member can list and sees only their org's rows.
	member, err := auth.CreateUser(ctx, "dl-member@example.com", "password-1", "Member")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := auth.db.ExecContext(ctx,
		`INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`,
		orgID, member.ID, "member", time.Now().UnixMilli()); err != nil {
		t.Fatal(err)
	}
	memberToken := sessionTokenForUser(t, auth, member.ID)
	// Rows belonging to another org must never leak into the listing.
	insertDeadLetterRow(t, auth, "dl-foreign-1", "org-foreign", "foreign secret prompt")
	status, body, raw := deadLetterRequest(t, httpServer.URL, http.MethodGet, "/api/mobile/bot-inbox/dead-letters?organizationId="+orgID, memberToken)
	if status != http.StatusOK {
		t.Fatalf("member list status=%d want 200: %s", status, raw)
	}
	items, ok := body["items"].([]any)
	if !ok {
		t.Fatalf("items missing or wrong type: %v", body)
	}
	if len(items) != 1 {
		t.Fatalf("items len=%d want exactly the one org row (foreign row leaked?): %s", len(items), raw)
	}
	first, _ := items[0].(map[string]any)
	if first["promptId"] != "dl-owner-1" {
		t.Fatalf("unexpected row in listing: %v", first)
	}
	if strings.Contains(raw, "foreign secret prompt") {
		t.Fatalf("foreign org prompt text leaked into listing: %s", raw)
	}

	// Replaying a foreign-org row as a member of a different org is 404.
	if status, _, _ := deadLetterRequest(t, httpServer.URL, http.MethodPost, "/api/mobile/bot-inbox/dead-letters/dl-foreign-1/replay", memberToken); status != http.StatusNotFound {
		t.Fatalf("member replaying foreign row status=%d want 404", status)
	}
}

func TestBotInboxDeadLetterReplayLifecycle(t *testing.T) {
	httpServer, _, _, auth, ownerID := relayAccessFixture(t)
	ctx := context.Background()
	user, err := auth.UserByID(ctx, ownerID)
	if err != nil {
		t.Fatal(err)
	}
	orgs, err := auth.OrganizationsForUser(ctx, user.ID)
	if err != nil || len(orgs) == 0 {
		t.Fatalf("default user needs an organization: %v", err)
	}
	orgID := orgs[0].ID
	insertDeadLetterRow(t, auth, "dl-replay-1", orgID, "run the batch")
	ownerToken := sessionTokenForUser(t, auth, ownerID)

	// Replaying a dead row succeeds and flips it back to pending with audit
	// preserved (attempts kept, replayCount incremented).
	status, body, raw := deadLetterRequest(t, httpServer.URL, http.MethodPost, "/api/mobile/bot-inbox/dead-letters/dl-replay-1/replay", ownerToken)
	if status != http.StatusOK {
		t.Fatalf("replay status=%d want 200: %s", status, raw)
	}
	item, _ := body["item"].(map[string]any)
	if item["status"] != botInboxStatusPending {
		t.Fatalf("status=%v want pending after replay", item["status"])
	}
	if attempts, _ := item["attempts"].(float64); int(attempts) != 5 {
		t.Fatalf("attempts=%v want 5 preserved for audit", item["attempts"])
	}
	if replayCount, _ := item["replayCount"].(float64); int(replayCount) != 1 {
		t.Fatalf("replayCount=%v want 1", item["replayCount"])
	}

	// Replaying a row that is no longer dead is a conflict, not a silent
	// success — the operator must know the row moved.
	status, _, _ = deadLetterRequest(t, httpServer.URL, http.MethodPost, "/api/mobile/bot-inbox/dead-letters/dl-replay-1/replay", ownerToken)
	if status != http.StatusConflict {
		t.Fatalf("re-replay status=%d want 409", status)
	}

	// Replaying a nonexistent prompt is 404.
	if status, _, _ := deadLetterRequest(t, httpServer.URL, http.MethodPost, "/api/mobile/bot-inbox/dead-letters/dl-no-such/replay", ownerToken); status != http.StatusNotFound {
		t.Fatalf("nonexistent replay status=%d want 404", status)
	}
}
