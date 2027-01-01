package control

import (
	"context"
	"errors"
	"path/filepath"
	"sync"
	"testing"
)

type hostSharingTestFixture struct {
	server   *Server
	auth     *AuthStore
	owner    *User
	orgID    string
	hostID   string
	member   *User
	outsider *User
}

func newHostSharingTestFixture(t *testing.T) *hostSharingTestFixture {
	t.Helper()
	ctx := context.Background()
	auth, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { auth.Close() })
	if err := migrateHostSharing(ctx, auth.db); err != nil {
		t.Fatal(err)
	}
	owner, err := auth.DefaultUser(ctx)
	if err != nil {
		t.Fatal(err)
	}
	orgID, err := auth.FirstOrganization(ctx, owner.ID)
	if err != nil {
		t.Fatal(err)
	}
	hostID := "machine-host-sharing"
	if _, _, err := auth.EnsureHost(ctx, HostRegistration{OrganizationID: orgID, MachineID: hostID, Name: "Owner workstation"}, owner.ID); err != nil {
		t.Fatal(err)
	}
	member, err := auth.CreateUser(ctx, "host-member@example.com", "password-1", "Member")
	if err != nil {
		t.Fatal(err)
	}
	outsider, err := auth.CreateUser(ctx, "host-outsider@example.com", "password-1", "Outsider")
	if err != nil {
		t.Fatal(err)
	}
	now := nowMillis()
	if _, err := auth.db.ExecContext(ctx, `INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`, orgID, member.ID, "member", now); err != nil {
		t.Fatal(err)
	}
	if _, err := auth.db.ExecContext(ctx, `INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`, orgID, outsider.ID, "member", now); err != nil {
		t.Fatal(err)
	}
	return &hostSharingTestFixture{server: &Server{auth: auth}, auth: auth, owner: owner, orgID: orgID, hostID: hostID, member: member, outsider: outsider}
}

func TestHostSharingAddListSharedAndRemoveMember(t *testing.T) {
	fixture := newHostSharingTestFixture(t)
	ctx := context.Background()
	added, err := fixture.server.hostAddMemberAPI(ctx, fixture.owner, fixture.orgID, map[string]any{"hostId": fixture.hostID, "userId": fixture.member.ID})
	if err != nil {
		t.Fatal(err)
	}
	row, _ := added.(map[string]any)
	if row["hostId"] != fixture.hostID || row["userId"] != fixture.member.ID || row["role"] != "member" {
		t.Fatalf("added=%#v", added)
	}

	listed, err := fixture.server.hostListMembersAPI(ctx, fixture.owner, fixture.orgID)
	if err != nil {
		t.Fatal(err)
	}
	rows, _ := listed.([]map[string]any)
	if len(rows) != 2 {
		t.Fatalf("list=%#v", listed)
	}
	shared, err := fixture.server.hostSharedUsersAPI(ctx, fixture.member, fixture.orgID, map[string]any{"hostId": fixture.hostID})
	if err != nil {
		t.Fatal(err)
	}
	sharedRows, _ := shared.([]map[string]any)
	if len(sharedRows) != 2 {
		t.Fatalf("shared=%#v", shared)
	}

	removed, err := fixture.server.hostRemoveMemberAPI(ctx, fixture.owner, fixture.orgID, map[string]any{"hostId": fixture.hostID, "userId": fixture.member.ID})
	if err != nil {
		t.Fatal(err)
	}
	if ok, _ := removed.(map[string]any)["success"].(bool); !ok {
		t.Fatalf("removed=%#v", removed)
	}
	// Missing rows are idempotent, matching the upstream mutation.
	if _, err := fixture.server.hostRemoveMemberAPI(ctx, fixture.owner, fixture.orgID, map[string]any{"hostId": fixture.hostID, "userId": fixture.member.ID}); err != nil {
		t.Fatal(err)
	}
}

func TestHostSharingRejectsDuplicateNonOwnerAndOrgOutsider(t *testing.T) {
	fixture := newHostSharingTestFixture(t)
	ctx := context.Background()
	if _, err := fixture.server.hostAddMemberAPI(ctx, fixture.owner, fixture.orgID, map[string]any{"hostId": fixture.hostID, "userId": fixture.member.ID}); err != nil {
		t.Fatal(err)
	}
	_, err := fixture.server.hostAddMemberAPI(ctx, fixture.owner, fixture.orgID, map[string]any{"hostId": fixture.hostID, "userId": fixture.member.ID})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "CONFLICT" {
		t.Fatalf("duplicate err=%v", err)
	}
	_, err = fixture.server.hostAddMemberAPI(ctx, fixture.member, fixture.orgID, map[string]any{"hostId": fixture.hostID, "userId": fixture.outsider.ID})
	if !errors.As(err, &procedureErr) || procedureErr.code != "FORBIDDEN" {
		t.Fatalf("non-owner err=%v", err)
	}
	crossOrgUser, err := fixture.auth.CreateUser(ctx, "not-in-org@example.com", "password-1", "No Org")
	if err != nil {
		t.Fatal(err)
	}
	_, err = fixture.server.hostAddMemberAPI(ctx, fixture.owner, fixture.orgID, map[string]any{"hostId": fixture.hostID, "userId": crossOrgUser.ID})
	if !errors.As(err, &procedureErr) || procedureErr.code != "BAD_REQUEST" {
		t.Fatalf("org outsider err=%v", err)
	}
}

func TestHostSharingProtectsCreatorAndLastOwner(t *testing.T) {
	fixture := newHostSharingTestFixture(t)
	ctx := context.Background()
	_, err := fixture.server.hostRemoveMemberAPI(ctx, fixture.owner, fixture.orgID, map[string]any{"hostId": fixture.hostID, "userId": fixture.owner.ID})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "BAD_REQUEST" || procedureErr.message != "This user runs the host service for this device and can't be removed." {
		t.Fatalf("remove creator err=%v", err)
	}
	_, err = fixture.server.hostSetMemberRoleAPI(ctx, fixture.owner, fixture.orgID, map[string]any{"hostId": fixture.hostID, "userId": fixture.owner.ID, "role": "member"})
	if !errors.As(err, &procedureErr) || procedureErr.code != "BAD_REQUEST" || procedureErr.message != "This user runs the host service for this device and must remain an owner." {
		t.Fatalf("demote creator err=%v", err)
	}

	if _, err := fixture.server.hostAddMemberAPI(ctx, fixture.owner, fixture.orgID, map[string]any{"hostId": fixture.hostID, "userId": fixture.member.ID, "role": "owner"}); err != nil {
		t.Fatal(err)
	}
	// The second owner can be removed because the creator remains an owner.
	if _, err := fixture.server.hostRemoveMemberAPI(ctx, fixture.owner, fixture.orgID, map[string]any{"hostId": fixture.hostID, "userId": fixture.member.ID}); err != nil {
		t.Fatal(err)
	}
}

func TestHostSharingLastOwnerErrorUsesUpstreamPunctuation(t *testing.T) {
	fixture := newHostSharingTestFixture(t)
	ctx := context.Background()
	if _, err := fixture.server.hostAddMemberAPI(ctx, fixture.owner, fixture.orgID, map[string]any{"hostId": fixture.hostID, "userId": fixture.member.ID, "role": "owner"}); err != nil {
		t.Fatal(err)
	}
	// If the host-service creator later leaves the organization, their access
	// row is removed while created_by_user_id remains as audit metadata. A
	// different user can then become the sole owner and must hit upstream's
	// exact last-owner contract rather than the creator-protection branch.
	if _, err := fixture.auth.db.ExecContext(ctx, `DELETE FROM user_hosts WHERE organization_id=? AND host_id=? AND user_id=?`, fixture.orgID, fixture.hostID, fixture.owner.ID); err != nil {
		t.Fatal(err)
	}
	_, err := fixture.server.hostRemoveMemberAPI(ctx, fixture.member, fixture.orgID, map[string]any{"hostId": fixture.hostID, "userId": fixture.member.ID})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "BAD_REQUEST" || procedureErr.message != "A host must have at least one owner." {
		t.Fatalf("remove last owner err=%v", err)
	}
	_, err = fixture.server.hostSetMemberRoleAPI(ctx, fixture.member, fixture.orgID, map[string]any{"hostId": fixture.hostID, "userId": fixture.member.ID, "role": "member"})
	if !errors.As(err, &procedureErr) || procedureErr.code != "BAD_REQUEST" || procedureErr.message != "A host must have at least one owner." {
		t.Fatalf("demote last owner err=%v", err)
	}
}

func TestHostSharingCloudWorkspaceAccessRequiresOwner(t *testing.T) {
	fixture := newHostSharingTestFixture(t)
	ctx := context.Background()
	if _, err := fixture.server.hostAddMemberAPI(ctx, fixture.owner, fixture.orgID, map[string]any{"hostId": fixture.hostID, "userId": fixture.member.ID}); err != nil {
		t.Fatal(err)
	}
	_, err := fixture.server.hostSetCloudWorkspaceAccessAPI(ctx, fixture.member, map[string]any{"organizationId": fixture.orgID, "machineId": fixture.hostID, "allowed": true})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "FORBIDDEN" {
		t.Fatalf("member cloud access err=%v", err)
	}
	result, err := fixture.server.hostSetCloudWorkspaceAccessAPI(ctx, fixture.owner, map[string]any{"organizationId": fixture.orgID, "machineId": fixture.hostID, "allowed": true})
	if err != nil {
		t.Fatal(err)
	}
	if allowed, _ := result.(map[string]any)["allowed"].(bool); !allowed {
		t.Fatalf("result=%#v", result)
	}
	_, err = fixture.server.hostSetCloudWorkspaceAccessAPI(ctx, fixture.owner, map[string]any{"machineId": fixture.hostID, "allowed": true})
	if !errors.As(err, &procedureErr) || procedureErr.code != "BAD_REQUEST" {
		t.Fatalf("missing organization err=%v", err)
	}
	_, err = fixture.server.hostSetCloudWorkspaceAccessAPI(ctx, fixture.owner, map[string]any{"organizationId": fixture.orgID, "machineId": "missing-host", "allowed": true})
	if !errors.As(err, &procedureErr) || procedureErr.code != "FORBIDDEN" {
		t.Fatalf("missing host err=%v", err)
	}
	var enabled int
	if err := fixture.auth.db.QueryRow(`SELECT allow_cloud_workspaces FROM hosts WHERE organization_id=? AND machine_id=?`, fixture.orgID, fixture.hostID).Scan(&enabled); err != nil {
		t.Fatal(err)
	}
	if enabled != 1 {
		t.Fatalf("allow_cloud_workspaces=%d", enabled)
	}
}

func TestHostSharingConcurrentDuplicateAddHasOneWinner(t *testing.T) {
	fixture := newHostSharingTestFixture(t)
	ctx := context.Background()
	const goroutines = 8
	var wg sync.WaitGroup
	successes := make(chan bool, goroutines)
	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := fixture.server.hostAddMemberAPI(ctx, fixture.owner, fixture.orgID, map[string]any{"hostId": fixture.hostID, "userId": fixture.member.ID})
			successes <- err == nil
		}()
	}
	wg.Wait()
	close(successes)
	winners := 0
	for success := range successes {
		if success {
			winners++
		}
	}
	if winners != 1 {
		t.Fatalf("winners=%d", winners)
	}
	var count int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM user_hosts WHERE organization_id=? AND host_id=? AND user_id=?`, fixture.orgID, fixture.hostID, fixture.member.ID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("membership rows=%d", count)
	}
}

func TestHostSharingMigrationIsIdempotent(t *testing.T) {
	ctx := context.Background()
	auth, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer auth.Close()
	for i := 0; i < 2; i++ {
		if err := migrateHostSharing(ctx, auth.db); err != nil {
			t.Fatal(err)
		}
	}
}
