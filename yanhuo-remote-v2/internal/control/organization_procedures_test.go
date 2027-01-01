package control

import (
	"context"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func addOrganizationMemberForTest(t *testing.T, fixture *automationTestFixture, userID, role string) {
	t.Helper()
	if _, err := fixture.auth.db.Exec(`INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`, fixture.orgID, userID, role, nowMillis()); err != nil {
		t.Fatal(err)
	}
}

func TestOrganizationCreateAndUpdate(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	created, err := organizationCreateAPI(fixture.server, ctx, fixture.owner, map[string]any{"name": "Second Org", "slug": "second-org", "logo": "https://example.com/logo.png"})
	if err != nil {
		t.Fatal(err)
	}
	org := created.(map[string]any)
	if org["name"] != "Second Org" || org["slug"] != "second-org" || org["taskTracker"] != "superset" || org["logo"] == nil {
		t.Fatalf("org=%#v", org)
	}
	orgID := org["id"].(string)
	if !validUUID(orgID) {
		t.Fatalf("org id=%q", orgID)
	}
	orgs, err := fixture.auth.OrganizationsForUser(ctx, fixture.owner.ID)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, row := range orgs {
		if row.ID == orgID {
			found = true
		}
	}
	if !found {
		t.Fatal("created organization is not listed for its creator")
	}
	_, err = organizationCreateAPI(fixture.server, ctx, fixture.owner, map[string]any{"name": "Duplicate", "slug": "second-org"})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "BAD_REQUEST" || procedureErr.message != "Organization already exists" {
		t.Fatalf("duplicate err=%v", err)
	}

	updated, err := organizationUpdateAPI(fixture.server, ctx, fixture.owner, map[string]any{"id": orgID, "name": "Renamed Org", "slug": "renamed-org", "taskTracker": "superset"})
	if err != nil {
		t.Fatal(err)
	}
	updatedOrg := updated.(map[string]any)
	if updatedOrg["name"] != "Renamed Org" || updatedOrg["slug"] != "renamed-org" {
		t.Fatalf("updated=%#v", updatedOrg)
	}
	_, err = organizationUpdateAPI(fixture.server, ctx, fixture.owner, map[string]any{"id": orgID, "taskTracker": "linear"})
	if !errors.As(err, &procedureErr) || procedureErr.code != "PRECONDITION_FAILED" {
		t.Fatalf("linear err=%v", err)
	}
	_, err = organizationUpdateAPI(fixture.server, ctx, fixture.owner, map[string]any{"id": orgID, "slug": "-bad"})
	if !errors.As(err, &procedureErr) || procedureErr.code != "BAD_REQUEST" {
		t.Fatalf("bad slug err=%v", err)
	}

	member, err := fixture.auth.CreateUser(ctx, "org-member@example.com", "password-1", "Member")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.auth.db.Exec(`INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`, orgID, member.ID, "member", nowMillis()); err != nil {
		t.Fatal(err)
	}
	_, err = organizationUpdateAPI(fixture.server, ctx, member, map[string]any{"id": orgID, "name": "Takeover"})
	if !errors.As(err, &procedureErr) || procedureErr.code != "FORBIDDEN" {
		t.Fatalf("member update err=%v", err)
	}
}

func TestOrganizationListTeamsMissingActiveOrgUsesUpstreamErrorContract(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	_, err := organizationListTeamsAPI(fixture.server, context.Background(), fixture.owner, "")
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "FORBIDDEN" || procedureErr.message != "No active organization selected" {
		t.Fatalf("missing active org err=%v", err)
	}
}

func TestOrganizationListTeamsShape(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	teamID := uuid.NewString()
	memberID := uuid.NewString()
	created := time.Now().UnixMilli()
	if _, err := fixture.auth.db.Exec(`INSERT INTO teams(id,organization_id,name,slug,created_at,updated_at) VALUES(?,?,?,?,?,?)`, teamID, fixture.orgID, "Platform", "platform", created, created); err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.auth.db.Exec(`INSERT INTO team_members(id,team_id,organization_id,user_id,created_at) VALUES(?,?,?,?,?)`, memberID, teamID, fixture.orgID, fixture.owner.ID, created); err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.auth.db.Exec(`INSERT INTO task_sequences(team_id,organization_id,key,last_number) VALUES(?,?,?,?)`, teamID, fixture.orgID, "PLAT", 7); err != nil {
		t.Fatal(err)
	}
	result, err := organizationListTeamsAPI(fixture.server, ctx, fixture.owner, fixture.orgID)
	if err != nil {
		t.Fatal(err)
	}
	teams := result.([]map[string]any)
	if len(teams) != 1 {
		t.Fatalf("teams=%#v", teams)
	}
	team := teams[0]
	if team["id"] != teamID || team["name"] != "Platform" || team["slug"] != "platform" || team["taskKey"] != "PLAT" {
		t.Fatalf("team=%#v", team)
	}
	members := team["members"].([]map[string]any)
	if len(members) != 1 || members[0]["id"] != memberID || members[0]["userId"] != fixture.owner.ID {
		t.Fatalf("members=%#v", members)
	}
}

func TestOrganizationUpdateMemberRolePermissionsAndLastOwner(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	member, err := fixture.auth.CreateUser(ctx, "role-member@example.com", "password-1", "Role Member")
	if err != nil {
		t.Fatal(err)
	}
	addOrganizationMemberForTest(t, fixture, member.ID, "member")
	listed, err := fixture.auth.ListOrganizationMembers(ctx, fixture.orgID)
	if err != nil {
		t.Fatal(err)
	}
	var targetMemberID string
	for _, row := range listed {
		if row.UserID == member.ID {
			targetMemberID = row.ID
		}
	}
	if targetMemberID == "" || !validUUID(targetMemberID) {
		t.Fatalf("member id=%q", targetMemberID)
	}
	updated, err := organizationUpdateMemberRoleAPI(fixture.server, ctx, fixture.owner, map[string]any{"organizationId": fixture.orgID, "memberId": targetMemberID, "role": "admin"})
	if err != nil {
		t.Fatal(err)
	}
	if updated.(map[string]any)["role"] != "admin" || updated.(map[string]any)["id"] != targetMemberID {
		t.Fatalf("updated=%#v", updated)
	}

	var procedureErr *trpcProcedureError
	_, err = organizationUpdateMemberRoleAPI(fixture.server, ctx, member, map[string]any{"organizationId": fixture.orgID, "memberId": targetMemberID, "role": "owner"})
	if !errors.As(err, &procedureErr) || procedureErr.code != "FORBIDDEN" || !strings.Contains(procedureErr.message, "Admins cannot promote") {
		t.Fatalf("admin promote err=%v", err)
	}
	ownerMemberID := organizationMemberID(fixture.orgID, fixture.owner.ID)
	_, err = organizationUpdateMemberRoleAPI(fixture.server, ctx, fixture.owner, map[string]any{"organizationId": fixture.orgID, "memberId": ownerMemberID, "role": "member"})
	if !errors.As(err, &procedureErr) || procedureErr.code != "FORBIDDEN" || !strings.Contains(procedureErr.message, "last owner") {
		t.Fatalf("last owner err=%v", err)
	}
	outsider, err := fixture.auth.CreateUser(ctx, "role-outsider@example.com", "password-1", "Outsider")
	if err != nil {
		t.Fatal(err)
	}
	_, err = organizationUpdateMemberRoleAPI(fixture.server, ctx, outsider, map[string]any{"organizationId": fixture.orgID, "memberId": targetMemberID, "role": "member"})
	if !errors.As(err, &procedureErr) || procedureErr.code != "FORBIDDEN" {
		t.Fatalf("outsider err=%v", err)
	}
}

func TestOrganizationRemoveMemberCleanupAndGuards(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	member, err := fixture.auth.CreateUser(ctx, "remove-member@example.com", "password-1", "Remove Member")
	if err != nil {
		t.Fatal(err)
	}
	addOrganizationMemberForTest(t, fixture, member.ID, "member")

	// The member owns one live automation and is the sole owner of one host.
	created := createAutomationForTest(t, fixture, nil)
	automationID := created["id"].(string)
	if _, err := fixture.auth.db.Exec(`UPDATE automations SET owner_user_id=? WHERE id=?`, member.ID, automationID); err != nil {
		t.Fatal(err)
	}
	hostID := "member-only-host"
	if _, _, err := fixture.auth.EnsureHost(ctx, HostRegistration{OrganizationID: fixture.orgID, MachineID: hostID, Name: "Member host"}, member.ID); err != nil {
		t.Fatal(err)
	}
	channelID, err := fixture.auth.CreateChannel(ctx, fixture.owner.ID, fixture.orgID, "remove-cleanup", nil, "public", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := fixture.auth.JoinChannel(ctx, member.ID, channelID); err != nil {
		t.Fatal(err)
	}

	result, err := organizationRemoveMemberAPI(fixture.server, ctx, fixture.owner, map[string]any{"organizationId": fixture.orgID, "userId": member.ID})
	if err != nil {
		t.Fatal(err)
	}
	body := result.(map[string]any)
	cleanup := body["cleanup"].(map[string]any)
	if body["success"] != true || cleanup["automations"] != 1 || cleanup["hosts"] != 1 {
		t.Fatalf("result=%#v", result)
	}
	var count, enabled int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM organization_members WHERE organization_id=? AND user_id=?`, fixture.orgID, member.ID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatal("membership row remains")
	}
	if err := fixture.auth.db.QueryRow(`SELECT enabled FROM automations WHERE id=?`, automationID).Scan(&enabled); err != nil {
		t.Fatal(err)
	}
	if enabled != 0 {
		t.Fatal("departed member automation was not paused")
	}
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM hosts WHERE organization_id=? AND machine_id=?`, fixture.orgID, hostID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatal("orphaned host remains")
	}
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM channel_members WHERE channel_id=? AND actor_id=?`, channelID, member.ID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatal("channel membership remains")
	}

	var procedureErr *trpcProcedureError
	_, err = organizationRemoveMemberAPI(fixture.server, ctx, fixture.owner, map[string]any{"organizationId": fixture.orgID, "userId": fixture.owner.ID})
	if !errors.As(err, &procedureErr) || procedureErr.code != "FORBIDDEN" || !strings.Contains(procedureErr.message, "yourself") {
		t.Fatalf("self remove err=%v", err)
	}
	_, err = organizationRemoveMemberAPI(fixture.server, ctx, fixture.owner, map[string]any{"organizationId": fixture.orgID, "userId": member.ID})
	if !errors.As(err, &procedureErr) || procedureErr.code != "NOT_FOUND" {
		t.Fatalf("missing member err=%v", err)
	}
}

func TestOrganizationListMembersIncludeDeactivatedDispatch(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	member, err := fixture.auth.CreateUser(ctx, "deactivated-member@example.com", "password-1", "Deactivated Member")
	if err != nil {
		t.Fatal(err)
	}
	addOrganizationMemberForTest(t, fixture, member.ID, "member")
	if _, err := fixture.auth.db.Exec(`UPDATE users SET deletion_requested_at=? WHERE id=?`, nowMillis(), member.ID); err != nil {
		t.Fatal(err)
	}
	session := &Session{ID: "org-list-test", Token: "org-list-test", UserID: fixture.owner.ID, ActiveOrganizationID: fixture.orgID}
	request := httptest.NewRequest("POST", "/api/trpc/organization.listMembers", nil)

	_, err = fixture.server.dispatchTRPC(request, "organization.listMembers", []byte(`{}`), &Session{ID: "org-list-no-active", Token: "org-list-no-active", UserID: fixture.owner.ID}, fixture.owner)
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "FORBIDDEN" || procedureErr.message != "No active organization selected" {
		t.Fatalf("missing active org listMembers err=%v", err)
	}

	withoutDeactivated, err := fixture.server.dispatchTRPC(request, "organization.listMembers", []byte(`{}`), session, fixture.owner)
	if err != nil {
		t.Fatal(err)
	}
	rows := withoutDeactivated.([]OrganizationMemberRow)
	if len(rows) != 1 || rows[0].UserID != fixture.owner.ID {
		t.Fatalf("without deactivated=%#v", rows)
	}

	withDeactivated, err := fixture.server.dispatchTRPC(request, "organization.listMembers", []byte(`{"includeDeactivated":true}`), session, fixture.owner)
	if err != nil {
		t.Fatal(err)
	}
	rows = withDeactivated.([]OrganizationMemberRow)
	if len(rows) != 2 {
		t.Fatalf("with deactivated len=%d rows=%#v", len(rows), rows)
	}
	var deactivated *OrganizationMemberRow
	for i := range rows {
		if rows[i].UserID == member.ID {
			deactivated = &rows[i]
		}
	}
	if deactivated == nil || deactivated.User == nil || deactivated.User.DeletionRequestedAt == nil {
		t.Fatalf("deactivated row=%#v", deactivated)
	}
	if deactivated.ID != organizationMemberID(fixture.orgID, member.ID) {
		t.Fatalf("member id=%q want deterministic round-trip id", deactivated.ID)
	}
}
