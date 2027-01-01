package control

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

// r2cSeedTurn inserts the minimum agent/session/turn triple for privacy tests.
func r2cSeedTurn(t *testing.T, auth *AuthStore, orgID, agentID, sessionID, sessionKind, sessionUserID, turnID, inputText string) {
	t.Helper()
	now := nowMillis()
	if _, err := auth.db.Exec(`INSERT OR IGNORE INTO agents(id,organization_id,name,avatar,created_at,updated_at) VALUES(?,?,?,?,?,?)`,
		agentID, orgID, "agent", "", now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := auth.db.Exec(`INSERT OR IGNORE INTO agent_sessions(id,organization_id,agent_id,kind,user_id,created_at,last_activity_at) VALUES(?,?,?,?,?,?,?)`,
		sessionID, orgID, agentID, sessionKind, sessionUserID, now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		turnID, orgID, agentID, sessionID, "p-"+turnID, sessionUserID, "completed", inputText, now, now); err != nil {
		t.Fatal(err)
	}
}

// TestAgentTurnRowsHideOtherUsersDMTurns is the regression test for the R2c
// privacy finding: agent.get/agent.activity must never surface another
// member's DM prompt text, mirroring the chat-history DM invariant.
func TestAgentTurnRowsHideOtherUsersDMTurns(t *testing.T) {
	_, control, _, auth, ownerID := relayAccessFixture(t)
	ctx := context.Background()
	orgs, err := auth.OrganizationsForUser(ctx, ownerID)
	if err != nil || len(orgs) == 0 {
		t.Fatalf("owner needs an organization: %v", err)
	}
	orgID := orgs[0].ID

	r2cSeedTurn(t, auth, orgID, "agent-priv", "sess-dm-private", "dm", ownerID, "turn-dm", "private dm prompt text")
	r2cSeedTurn(t, auth, orgID, "agent-priv", "sess-pub", "channel", "user-other", "turn-pub", "channel prompt text")

	// The DM owner sees both turns.
	mine, err := control.agentTurnRows(ctx, ownerID, "agent-priv", 10, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(mine) != 2 {
		t.Fatalf("owner rows=%d want 2", len(mine))
	}

	// Another org member must see only the channel turn — never the DM row.
	theirs, err := control.agentTurnRows(ctx, "user-other", "agent-priv", 10, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(theirs) != 1 {
		t.Fatalf("non-owner rows=%d want 1", len(theirs))
	}
	for _, row := range theirs {
		if input, _ := row["input"].(string); strings.Contains(input, "private dm") {
			t.Fatal("non-owner sees private DM prompt text")
		}
		if row["sessionId"] == "sess-dm-private" {
			t.Fatal("non-owner sees the DM turn row itself")
		}
	}
}

// TestAutomationProviderTriggersFailClosed pins the honest-degradation
// contract: provider triggers have no ingress on the self-hosted plane, so
// they must be rejected at write time rather than silently stored.
func TestAutomationProviderTriggersFailClosed(t *testing.T) {
	for _, kind := range []string{"github", "slack", "linear", "sentry", "notion", "microsoft_teams", "gmail"} {
		_, err := automationNormalizeTriggerConfig(map[string]any{"kind": kind, "event": "issue.created"})
		if err == nil {
			t.Fatalf("kind %s must be rejected — it can never fire without ingress", kind)
		}
		if !strings.Contains(err.Error(), "self-hosted") {
			t.Fatalf("kind %s error %q must name the self-hosted limitation", kind, err.Error())
		}
	}
	if _, err := automationNormalizeTriggerConfig(map[string]any{
		"kind": "schedule", "rrule": "FREQ=DAILY", "dtstart": time.Now().UTC().Format(time.RFC3339), "timezone": "UTC",
	}); err != nil {
		t.Fatalf("schedule must stay valid: %v", err)
	}
	if _, err := automationNormalizeTriggerConfig(map[string]any{"kind": "webhook"}); err != nil {
		t.Fatalf("webhook must stay valid: %v", err)
	}
}

// TestReapStaleAutomationDispatches proves crash-stranded dispatching rows
// return to a terminal state so org admission self-heals, while fresh rows
// are left alone.
func TestReapStaleAutomationDispatches(t *testing.T) {
	_, control, _, auth, ownerID := relayAccessFixture(t)
	applyG2Migrations(t, auth)
	ctx := context.Background()
	now := time.Now()
	orgs, err := auth.OrganizationsForUser(ctx, ownerID)
	if err != nil || len(orgs) == 0 {
		t.Fatalf("owner needs an organization: %v", err)
	}
	orgID := orgs[0].ID

	if _, err := auth.db.Exec(`INSERT OR IGNORE INTO automations(id,organization_id,owner_user_id,name,agent,prompt,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
		"auto-1", orgID, ownerID, "a", "claude", "p", 1, nowMillis(), nowMillis()); err != nil {
		t.Fatal(err)
	}
	stale := now.UnixMilli() - automationDispatchStaleMs() - 60_000
	fresh := now.UnixMilli()
	for _, tc := range []struct{ id, status string; updated int64 }{
		{"run-stale", "dispatching", stale},
		{"run-fresh", "dispatching", fresh},
		{"run-terminal", "dispatched", stale},
	} {
		if _, err := auth.db.Exec(`INSERT INTO automation_runs(id,organization_id,automation_id,title,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)`,
			tc.id, orgID, "auto-1", "t", tc.status, tc.updated, tc.updated); err != nil {
			t.Fatal(err)
		}
	}

	if err := control.reapStaleAutomationDispatches(ctx, now); err != nil {
		t.Fatal(err)
	}

	assertStatus := func(id, want string) {
		t.Helper()
		var got string
		if err := auth.db.QueryRowContext(ctx, `SELECT status FROM automation_runs WHERE id=?`, id).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Fatalf("%s status=%s want %s", id, got, want)
		}
	}
	assertStatus("run-stale", "dispatch_failed")
	assertStatus("run-fresh", "dispatching")
	assertStatus("run-terminal", "dispatched")

	var code string
	if err := auth.db.QueryRowContext(ctx, `SELECT error_code FROM automation_runs WHERE id='run-stale'`).Scan(&code); err != nil {
		t.Fatal(err)
	}
	if code != "dispatch_stale_reaped" {
		t.Fatalf("error_code=%s want dispatch_stale_reaped", code)
	}
}

// TestOrgLastOwnerInvariantInsideTransaction is the functional regression for
// the transaction-wrapped member mutations: last-owner protection must still
// behave correctly with the enumeration now inside the transaction.
func TestOrgLastOwnerInvariantInsideTransaction(t *testing.T) {
	_, control, _, auth, ownerID := relayAccessFixture(t)
	ctx := context.Background()
	orgs, err := auth.OrganizationsForUser(ctx, ownerID)
	if err != nil || len(orgs) == 0 {
		t.Fatalf("owner needs an organization: %v", err)
	}
	orgID := orgs[0].ID

	// Sole owner cannot be demoted — inside or outside a transaction.
	_, err = organizationUpdateMemberRoleAPI(control, ctx, &User{ID: ownerID}, map[string]any{
		"organizationId": orgID, "memberId": organizationMemberID(orgID, ownerID), "role": "member",
	})
	if err == nil || !strings.Contains(err.Error(), "last owner") {
		t.Fatalf("sole-owner demotion must fail with last-owner error, got %v", err)
	}

	// Sole owner cannot be removed either.
	_, err = organizationRemoveMemberAPI(control, ctx, &User{ID: ownerID}, map[string]any{
		"organizationId": orgID, "userId": ownerID,
	})
	if err == nil {
		t.Fatal("sole-owner removal must fail")
	}
}

// TestDeadLetterDMRowsHiddenFromNonOwners is the regression for the dead-letter
// privacy finding: rows bound to DM sessions are personal and must be filtered
// from other members' list views.
func TestDeadLetterDMRowsHiddenFromNonOwners(t *testing.T) {
	_, control, _, auth, ownerID := relayAccessFixture(t)
	applyG2Migrations(t, auth)
	ctx := context.Background()
	orgs, err := auth.OrganizationsForUser(ctx, ownerID)
	if err != nil || len(orgs) == 0 {
		t.Fatalf("owner needs an organization: %v", err)
	}
	orgID := orgs[0].ID

	// Seed a DM session and a channel session.
	now := nowMillis()
	for _, tc := range []struct{ id, kind, user string }{
		{"sess-dm-dl", "dm", ownerID},
		{"sess-ch-dl", "channel", ownerID},
	} {
		if _, err := auth.db.Exec(`INSERT OR IGNORE INTO agent_sessions(id,organization_id,agent_id,kind,user_id,created_at,last_activity_at) VALUES(?,?,?,?,?,?,?)`,
			tc.id, orgID, "agent-1", tc.kind, tc.user, now, now); err != nil {
			t.Fatal(err)
		}
	}
	// Two dead letters: one DM-bound, one channel-bound, both owned by ownerID.
	for _, tc := range []struct{ promptID, sessionID string }{
		{"p-dm-dead", "sess-dm-dl"},
		{"p-ch-dead", "sess-ch-dl"},
	} {
		row := &botInboxRow{
			PromptID: tc.promptID, OrganizationID: orgID, AgentID: "agent-1",
			SessionID: tc.sessionID, UserID: ownerID, Text: "prompt text",
			TargetSnapshot: "{}", Status: botInboxStatusDead,
		}
		created, _, err := insertBotInboxRow(ctx, auth.db, row)
		if err != nil || !created {
			t.Fatalf("seed created=%v err=%v", created, err)
		}
	}

	rows, err := control.ListBotInboxDeadLetters(ctx, orgID, 100)
	if err != nil {
		t.Fatal(err)
	}
	restricted, err := control.botInboxRestrictedRows(ctx, rows)
	if err != nil {
		t.Fatal(err)
	}
	if !restricted["p-dm-dead"] {
		t.Fatal("DM-bound dead letter must be classified restricted")
	}
	if restricted["p-ch-dead"] {
		t.Fatal("channel-bound dead letter must stay org-visible")
	}
}

// TestDMWritePathRejectedForNonOwner pins the write-direction half of the DM
// privacy invariant: org membership alone must never authorize prompt
// injection into another user's DM session, and the rejection is 404 so the
// session's existence stays private.
func TestDMWritePathRejectedForNonOwner(t *testing.T) {
	_, control, _, auth, ownerID := relayAccessFixture(t)
	ctx := context.Background()
	orgs, err := auth.OrganizationsForUser(ctx, ownerID)
	if err != nil || len(orgs) == 0 {
		t.Fatalf("owner needs an organization: %v", err)
	}
	orgID := orgs[0].ID

	now := nowMillis()
	if _, err := auth.db.Exec(`INSERT OR IGNORE INTO agents(id,organization_id,name,avatar,created_at,updated_at) VALUES(?,?,?,?,?,?)`,
		"agent-dmw", orgID, "agent", "", now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := auth.db.Exec(`INSERT INTO agent_sessions(id,organization_id,agent_id,kind,user_id,created_at,last_activity_at) VALUES(?,?,?,?,?,?,?)`,
		"sess-dm-write", orgID, "agent-dmw", "dm", ownerID, now, now); err != nil {
		t.Fatal(err)
	}

	// Owner resolves fine.
	if _, err := control.sessionForUser(ctx, ownerID, "sess-dm-write"); err != nil {
		t.Fatalf("owner must resolve own DM session: %v", err)
	}
	// Another org member gets 404, not 403 — existence non-enumeration.
	if _, err := auth.db.Exec(`INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`,
		orgID, "user-other", "member", now); err != nil {
		t.Fatal(err)
	}
	_, err = control.sessionForUser(ctx, "user-other", "sess-dm-write")
	if err == nil {
		t.Fatal("non-owner must not resolve another user's DM session")
	}
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.httpStatus != 404 {
		t.Fatalf("non-owner error must be 404, got %v", err)
	}
	// Channel sessions stay org-accessible.
	if _, err := auth.db.Exec(`INSERT INTO agent_sessions(id,organization_id,agent_id,kind,user_id,created_at,last_activity_at) VALUES(?,?,?,?,?,?,?)`,
		"sess-ch-write", orgID, "agent-dmw", "channel", ownerID, now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := control.sessionForUser(ctx, "user-other", "sess-ch-write"); err != nil {
		t.Fatalf("channel session must stay org-accessible: %v", err)
	}
}

// TestListAgentSessionsHidesOtherUsersDMs pins the metadata half of the DM
// privacy invariant: even session existence/activity metadata must not leak
// across users, matching the read/write protections.
func TestListAgentSessionsHidesOtherUsersDMs(t *testing.T) {
	_, _, _, auth, ownerID := relayAccessFixture(t)
	ctx := context.Background()
	orgs, err := auth.OrganizationsForUser(ctx, ownerID)
	if err != nil || len(orgs) == 0 {
		t.Fatalf("owner needs an organization: %v", err)
	}
	orgID := orgs[0].ID
	now := nowMillis()
	if _, err := auth.db.Exec(`INSERT OR IGNORE INTO agents(id,organization_id,name,avatar,created_at,updated_at) VALUES(?,?,?,?,?,?)`,
		"agent-ls", orgID, "agent", "", now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := auth.db.Exec(`INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`,
		orgID, "user-other", "member", now); err != nil && !isSQLiteSequenceConflict(err) {
		t.Fatal(err)
	}
	for _, sess := range []struct{ id, kind, user string }{
		{"ls-dm", "dm", ownerID},
		{"ls-ch", "channel", ownerID},
	} {
		if _, err := auth.db.Exec(`INSERT INTO agent_sessions(id,organization_id,agent_id,kind,user_id,created_at,last_activity_at) VALUES(?,?,?,?,?,?,?)`,
			sess.id, orgID, "agent-ls", sess.kind, sess.user, now, now); err != nil {
			t.Fatal(err)
		}
	}

	mine, err := auth.listAgentSessions(ctx, ownerID, orgID)
	if err != nil {
		t.Fatal(err)
	}
	var mineDM, mineCh bool
	for _, row := range mine {
		if row["sessionId"] == "ls-dm" {
			mineDM = true
		}
		if row["sessionId"] == "ls-ch" {
			mineCh = true
		}
	}
	if !mineDM || !mineCh {
		t.Fatalf("owner must see both own sessions, dm=%v ch=%v", mineDM, mineCh)
	}

	theirs, err := auth.listAgentSessions(ctx, "user-other", orgID)
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range theirs {
		if row["sessionId"] == "ls-dm" {
			t.Fatal("other user's DM session metadata must not be listed")
		}
	}
	var theirCh bool
	for _, row := range theirs {
		if row["sessionId"] == "ls-ch" {
			theirCh = true
		}
	}
	if !theirCh {
		t.Fatal("channel sessions must stay org-visible")
	}
}
