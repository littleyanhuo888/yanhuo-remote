package control

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"
)

type apiKeyTestFixture struct {
	server *Server
	auth   *AuthStore
	user   *User
	orgID  string
}

func newAPIKeyTestFixture(t *testing.T) *apiKeyTestFixture {
	t.Helper()
	ctx := context.Background()
	auth, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { auth.Close() })
	if err := migrateAPIKeys(ctx, auth.db); err != nil {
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
	return &apiKeyTestFixture{server: &Server{auth: auth}, auth: auth, user: user, orgID: orgID}
}

func (f *apiKeyTestFixture) createKey(t *testing.T, name string, scopes ...any) string {
	t.Helper()
	input := map[string]any{"name": name}
	if scopes != nil {
		input["scopes"] = scopes
	}
	result, err := f.server.apiKeyCreateAPI(context.Background(), f.user, f.orgID, input)
	if err != nil {
		t.Fatal(err)
	}
	row, _ := result.(map[string]any)
	plaintext, _ := row["key"].(string)
	if plaintext == "" || !strings.HasPrefix(plaintext, apiKeyTokenPrefix) {
		t.Fatalf("plaintext=%q", plaintext)
	}
	return plaintext
}

func TestAPIKeyCreateListAndVerifyStoresOnlyHash(t *testing.T) {
	fixture := newAPIKeyTestFixture(t)
	plaintext := fixture.createKey(t, "Claude Desktop", "trpc:*")

	listed, err := fixture.server.apiKeyListAPI(context.Background(), fixture.user, fixture.orgID)
	if err != nil {
		t.Fatal(err)
	}
	rows, _ := listed.([]map[string]any)
	if len(rows) != 1 {
		t.Fatalf("rows=%#v", listed)
	}
	if rows[0]["name"] == nil || rows[0]["start"] == "" {
		t.Fatalf("row=%#v", rows[0])
	}
	if _, exists := rows[0]["key"]; exists {
		t.Fatalf("list leaked key plaintext/hash: %#v", rows[0])
	}

	var stored string
	if err := fixture.auth.db.QueryRow(`SELECT key_hash FROM api_keys`).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored == plaintext || strings.Contains(stored, plaintext) || len(stored) != 64 {
		t.Fatalf("stored secret material=%q", stored)
	}
	var plaintextRows int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM api_keys WHERE key_hash=? OR prefix=?`, plaintext, plaintext).Scan(&plaintextRows); err != nil {
		t.Fatal(err)
	}
	if plaintextRows != 0 {
		t.Fatal("plaintext token persisted")
	}

	verification, err := fixture.auth.VerifyAPIKey(context.Background(), plaintext, "trpc:write")
	if err != nil {
		t.Fatal(err)
	}
	if verification.UserID != fixture.user.ID || verification.OrganizationID != fixture.orgID {
		t.Fatalf("verification=%#v", verification)
	}
	var lastUsed int64
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(last_used_at,0) FROM api_keys WHERE id=?`, verification.ID).Scan(&lastUsed); err != nil {
		t.Fatal(err)
	}
	if lastUsed == 0 {
		t.Fatal("last_used_at not updated")
	}
}

func TestAPIKeyVerifyRejectsWrongScopeExpiredAndRevoked(t *testing.T) {
	fixture := newAPIKeyTestFixture(t)
	plaintext := fixture.createKey(t, "scoped", "read")
	if _, err := fixture.auth.VerifyAPIKey(context.Background(), plaintext, "write"); err == nil {
		t.Fatal("expected scope rejection")
	} else {
		var procedureErr *trpcProcedureError
		if !errors.As(err, &procedureErr) || procedureErr.code != "FORBIDDEN" {
			t.Fatalf("scope err=%v", err)
		}
	}

	if _, err := fixture.auth.db.Exec(`UPDATE api_keys SET expires_at=?`, nowMillis()-1); err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.auth.VerifyAPIKey(context.Background(), plaintext, "read"); err == nil {
		t.Fatal("expected expired key rejection")
	}
	if _, err := fixture.auth.db.Exec(`UPDATE api_keys SET expires_at=NULL`); err != nil {
		t.Fatal(err)
	}

	listed, err := fixture.server.apiKeyListAPI(context.Background(), fixture.user, fixture.orgID)
	if err != nil {
		t.Fatal(err)
	}
	rows, _ := listed.([]map[string]any)
	id, _ := rows[0]["id"].(string)
	if _, err := fixture.server.apiKeyRevokeAPI(context.Background(), fixture.user, fixture.orgID, map[string]any{"id": id}); err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.auth.VerifyAPIKey(context.Background(), plaintext, "read"); err == nil {
		t.Fatal("expected revoked key rejection")
	}
	listed, err = fixture.server.apiKeyListAPI(context.Background(), fixture.user, fixture.orgID)
	if err != nil {
		t.Fatal(err)
	}
	rows, _ = listed.([]map[string]any)
	if len(rows) != 0 {
		t.Fatalf("revoked key remained listed: %#v", rows)
	}
}

func TestAPIKeyRejectsCrossTenantMutationAndBadInput(t *testing.T) {
	fixture := newAPIKeyTestFixture(t)
	plaintext := fixture.createKey(t, "owned")
	verification, err := fixture.auth.VerifyAPIKey(context.Background(), plaintext, "")
	if err != nil {
		t.Fatal(err)
	}
	outsider, err := fixture.auth.CreateUser(context.Background(), "apikey-outsider@example.com", "password-1", "Outsider")
	if err != nil {
		t.Fatal(err)
	}
	outsiderOrg, err := fixture.auth.FirstOrganization(context.Background(), outsider.ID)
	if err != nil {
		t.Fatal(err)
	}
	outsiderUser := outsider
	_, err = fixture.server.apiKeyRevokeAPI(context.Background(), outsiderUser, outsiderOrg, map[string]any{"id": verification.ID})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "NOT_FOUND" {
		t.Fatalf("cross tenant revoke err=%v", err)
	}
	if _, err := fixture.server.apiKeyCreateAPI(context.Background(), fixture.user, fixture.orgID, map[string]any{"name": "bad", "scopes": []any{}}); err == nil {
		t.Fatal("expected empty scopes rejection")
	}
	// The router schema itself only enforces min(1), but better-auth's backing
	// createApiKey endpoint rejects names longer than 32 and the upstream error
	// contract test pins that behavior.
	if _, err := fixture.server.apiKeyCreateAPI(context.Background(), fixture.user, fixture.orgID, map[string]any{"name": strings.Repeat("x", 32)}); err != nil {
		t.Fatalf("32-character name rejected: %v", err)
	}
	_, err = fixture.server.apiKeyCreateAPI(context.Background(), fixture.user, fixture.orgID, map[string]any{"name": strings.Repeat("x", 33)})
	if !errors.As(err, &procedureErr) || procedureErr.code != "BAD_REQUEST" || procedureErr.message != "The name length is either too large or too small." {
		t.Fatalf("33-character name err=%v", err)
	}
	_, err = fixture.server.apiKeyCreateAPI(context.Background(), fixture.user, "", map[string]any{"name": "needs-org"})
	if !errors.As(err, &procedureErr) || procedureErr.code != "BAD_REQUEST" || procedureErr.message != "Active organization required to create an API key" {
		t.Fatalf("missing active org create err=%v", err)
	}
	// Upstream stores the active organization as metadata without re-checking
	// membership; the credential remains personal and authentication falls back
	// to a valid organization if that metadata is stale.
	if _, err := fixture.server.apiKeyCreateAPI(context.Background(), fixture.user, uuid.NewString(), map[string]any{"name": "stale-org-metadata"}); err != nil {
		t.Fatalf("stale active-org metadata rejected unlike upstream: %v", err)
	}
	// Listing and revocation are personal rather than active-organization
	// scoped upstream. Even a caller-facing empty active org does not hide or
	// protect the key from its owner.
	listed, err := fixture.server.apiKeyListAPI(context.Background(), fixture.user, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(listed.([]map[string]any)) == 0 {
		t.Fatal("personal keys hidden when active organization is empty")
	}
	if _, err := fixture.server.apiKeyRevokeAPI(context.Background(), fixture.user, "", map[string]any{"id": verification.ID}); err != nil {
		t.Fatalf("owner revoke independent of active org: %v", err)
	}
	_, err = fixture.server.apiKeyRevokeAPI(context.Background(), fixture.user, "", map[string]any{"id": verification.ID})
	if !errors.As(err, &procedureErr) || procedureErr.code != "NOT_FOUND" {
		t.Fatalf("repeated revoke err=%v", err)
	}
}

func TestAPIKeyMigrationIsIdempotent(t *testing.T) {
	ctx := context.Background()
	auth, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer auth.Close()
	for i := 0; i < 2; i++ {
		if err := migrateAPIKeys(ctx, auth.db); err != nil {
			t.Fatal(err)
		}
	}
	var count int
	if err := auth.db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='api_keys'`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("api_keys count=%d", count)
	}
}
