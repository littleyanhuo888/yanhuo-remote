package control

import (
	"context"
	"errors"
	"net/http/httptest"
	"path/filepath"
	"testing"
)

// TestRFC36ProceduresAreDispatched is intentionally a registration contract,
// not a success-path substitute. Empty input may legitimately fail validation;
// only NOT_IMPLEMENTED proves that a released desktop procedure would fall
// through the compatibility surface.
func TestRFC36ProceduresAreDispatched(t *testing.T) {
	ctx := context.Background()
	auth, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer auth.Close()
	user, err := auth.DefaultUser(ctx)
	if err != nil {
		t.Fatal(err)
	}
	orgID, err := auth.FirstOrganization(ctx, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	server := &Server{auth: auth, mode: ModeLocal}
	session := &Session{ID: "registration-test", Token: "registration-test", UserID: user.ID, ActiveOrganizationID: orgID}
	procedures := []string{
		"chatHistory.ofWorkspace", "chatHistory.events", "chatHistory.search",
		"apiKey.create", "apiKey.list", "apiKey.revoke",
		"host.addMember", "host.removeMember", "host.setMemberRole", "host.setCloudWorkspaceAccess",
		"automation.create", "automation.get", "automation.list", "automation.update", "automation.archive", "automation.unarchive", "automation.deleteArchived", "automation.setEnabled", "automation.setGroup", "automation.getPrompt", "automation.runNow", "automation.runPayload", "automation.listOrgRuns", "automation.orgRunStats", "automation.rotateWebhookSecret", "automation.versions.list", "automation.versions.getContent", "automation.versions.restore",
		"agentRoutine.update", "agentRoutine.delete", "agentRoutine.runNow",
		"organization.create", "organization.update", "organization.listTeams", "organization.updateMemberRole", "organization.removeMember",
	}
	if len(procedures) != 36 {
		t.Fatalf("contract list length=%d", len(procedures))
	}
	for _, procedure := range procedures {
		request := httptest.NewRequest("POST", "/api/trpc/"+procedure, nil)
		_, err := server.dispatchTRPC(request, procedure, []byte(`{}`), session, user)
		var procedureErr *trpcProcedureError
		if errors.As(err, &procedureErr) && procedureErr.code == "NOT_IMPLEMENTED" {
			t.Errorf("%s is not dispatched", procedure)
		}
	}
}

// TestAdditiveV3CompatibilityProceduresAreDispatched pins the non-desktop-36
// surface that the self-hosted control plane deliberately exposes: cloud-box
// history ingest plus newer additive history/automation helpers. As above,
// validation errors are acceptable; NOT_IMPLEMENTED is the registration bug.
func TestAdditiveV3CompatibilityProceduresAreDispatched(t *testing.T) {
	ctx := context.Background()
	auth, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer auth.Close()
	user, err := auth.DefaultUser(ctx)
	if err != nil {
		t.Fatal(err)
	}
	orgID, err := auth.FirstOrganization(ctx, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	server := &Server{auth: auth, mode: ModeLocal}
	session := &Session{ID: "registration-test", Token: "registration-test", UserID: user.ID, ActiveOrganizationID: orgID}
	procedures := []string{
		"chatHistory.push", "chatHistory.syncEnabled", "chatHistory.sessions", "chatHistory.searchAndFilter",
		"automation.setPrompt", "automation.delete", "automation.listRuns", "automation.latestRuns",
		"automation.setTriggerSecret", "automation.validateRrule",
	}
	for _, procedure := range procedures {
		request := httptest.NewRequest("POST", "/api/trpc/"+procedure, nil)
		_, err := server.dispatchTRPC(request, procedure, []byte(`{}`), session, user)
		var procedureErr *trpcProcedureError
		if errors.As(err, &procedureErr) && procedureErr.code == "NOT_IMPLEMENTED" {
			t.Errorf("%s is not dispatched", procedure)
		}
	}
}
