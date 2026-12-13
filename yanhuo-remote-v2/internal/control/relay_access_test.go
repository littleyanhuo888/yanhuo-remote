package control

import (
	"context"
	"crypto"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func mintControlJWT(t *testing.T, key *rsa.PrivateKey, issuer, subject string, orgs []string) string {
	t.Helper()
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	payloadMap := map[string]any{
		"iss":             issuer,
		"aud":             issuer,
		"exp":             time.Now().Add(10 * time.Minute).Unix(),
		"sub":             subject,
		"organizationIds": orgs,
	}
	payloadJSON, err := json.Marshal(payloadMap)
	if err != nil {
		t.Fatal(err)
	}
	payload := base64.RawURLEncoding.EncodeToString(payloadJSON)
	unsigned := header + "." + payload
	digest := sha256.Sum256([]byte(unsigned))
	signature, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	return unsigned + "." + base64.RawURLEncoding.EncodeToString(signature)
}

// relayAccessFixture builds a control server whose RSA key stays in the test,
// so the test can mint control JWTs for arbitrary users.
func relayAccessFixture(t *testing.T) (*httptest.Server, *Server, *rsa.PrivateKey, *AuthStore, string) {
	t.Helper()
	dir := t.TempDir()
	auth, err := OpenAuthStore(context.Background(), filepath.Join(dir, "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	control := NewServer(auth, key, "test-key", "http://control.test")
	httpServer := httptest.NewServer(control.Handler())
	t.Cleanup(func() {
		httpServer.Close()
		auth.Close()
	})
	user, err := auth.DefaultUser(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return httpServer, control, key, auth, user.ID
}

func relayStatus(t *testing.T, serverURL, token, path string) int {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, serverURL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	return res.StatusCode
}

func TestRelayControlRegisterRequiresOwnerAndHostsRequireMember(t *testing.T) {
	httpServer, _, key, auth, ownerID := relayAccessFixture(t)
	ctx := context.Background()

	user, err := auth.DefaultUser(ctx)
	if err != nil {
		t.Fatal(err)
	}
	orgs, err := auth.OrganizationsForUser(ctx, user.ID)
	if err != nil || len(orgs) == 0 {
		t.Fatalf("default user needs an organization: %v", err)
	}
	orgID := orgs[0].ID
	const machineID = "machine-1"
	if _, _, err := auth.EnsureHost(ctx, HostRegistration{OrganizationID: orgID, MachineID: machineID, Name: "tester"}, ownerID); err != nil {
		t.Fatal(err)
	}
	hostID := orgID + ":" + machineID

	// A second organization member granted the host with a non-owner role.
	member, err := auth.CreateUser(ctx, "member@example.com", "password-1", "Member")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UnixMilli()
	if _, err := auth.db.ExecContext(ctx,
		`INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`,
		orgID, member.ID, "member", now); err != nil {
		t.Fatal(err)
	}
	if _, err := auth.db.ExecContext(ctx,
		`INSERT INTO user_hosts(organization_id,user_id,host_id,role,created_at,updated_at) VALUES(?,?,?,?,?,?)`,
		orgID, member.ID, machineID, "member", now, now); err != nil {
		t.Fatal(err)
	}
	// A third user with no access to the host at all.
	outsider, err := auth.CreateUser(ctx, "outsider@example.com", "password-1", "Outsider")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := auth.db.ExecContext(ctx,
		`INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`,
		orgID, outsider.ID, "member", now); err != nil {
		t.Fatal(err)
	}

	ownerJWT := mintControlJWT(t, key, "http://control.test", ownerID, []string{orgID})
	memberJWT := mintControlJWT(t, key, "http://control.test", member.ID, []string{orgID})
	outsiderJWT := mintControlJWT(t, key, "http://control.test", outsider.ID, []string{orgID})

	controlPath := "/v2/control?hostId=" + hostID
	hostsPath := "/hosts/" + hostID + "/api/health"

	// /v2/control registration: only the owner passes the auth gate (non-401
	// means the request got past authorization into the websocket upgrade).
	if status := relayStatus(t, httpServer.URL, ownerJWT, controlPath); status == http.StatusUnauthorized {
		t.Error("owner must pass the /v2/control auth gate")
	}
	if status := relayStatus(t, httpServer.URL, memberJWT, controlPath); status != http.StatusUnauthorized {
		t.Errorf("non-owner member must be rejected at /v2/control, got %d", status)
	}
	if status := relayStatus(t, httpServer.URL, outsiderJWT, controlPath); status != http.StatusUnauthorized {
		t.Errorf("outsider must be rejected at /v2/control, got %d", status)
	}

	// /hosts/* access: both the owner and the non-owner member pass.
	if status := relayStatus(t, httpServer.URL, ownerJWT, hostsPath); status == http.StatusUnauthorized {
		t.Error("owner must pass the /hosts auth gate")
	}
	if status := relayStatus(t, httpServer.URL, memberJWT, hostsPath); status == http.StatusUnauthorized {
		t.Error("non-owner member with host access must pass the /hosts auth gate")
	}
	if status := relayStatus(t, httpServer.URL, outsiderJWT, hostsPath); status != http.StatusUnauthorized {
		t.Errorf("outsider must be rejected at /hosts, got %d", status)
	}
}

func TestConfigureChatRelayValidation(t *testing.T) {
	_, control, _, _, _ := relayAccessFixture(t)
	for _, bad := range []struct{ hostID, secret string }{
		{"notlocal", strings.Repeat("s", 32)},
		{"local:", strings.Repeat("s", 32)},
		{"local:host", "short"},
		{"other:host", strings.Repeat("s", 32)},
	} {
		if err := control.ConfigureChatRelay(bad.hostID, bad.secret); err == nil {
			t.Errorf("ConfigureChatRelay(%q, ...) must fail", bad.hostID)
		}
	}
	if err := control.ConfigureChatRelay("", ""); err != nil {
		t.Error("empty hostID+secret pair disables the relay and must not error")
	}
	if err := control.ConfigureChatRelay("local:tester", strings.Repeat("s", 32)); err != nil {
		t.Errorf("valid local host configuration must not error: %v", err)
	}
}

func TestVerifyChatRelayToken(t *testing.T) {
	secret := []byte(strings.Repeat("k", 32))
	mint := func(hostID, role string, exp int64) string {
		payload, _ := json.Marshal(map[string]any{"host": hostID, "role": role, "exp": exp})
		body := base64.RawURLEncoding.EncodeToString(payload)
		mac := hmac.New(sha256.New, secret)
		_, _ = mac.Write([]byte(body))
		return "v1." + body + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	}
	future := time.Now().Add(time.Hour).Unix()
	if !verifyChatRelayToken(mint("local:h", "host", future), "local:h", "host", secret) {
		t.Error("valid host token must verify")
	}
	if !verifyChatRelayToken(mint("local:h", "client", future), "local:h", "client", secret) {
		t.Error("valid client token must verify")
	}
	cases := []struct {
		name  string
		token string
	}{
		{"expired", mint("local:h", "host", time.Now().Add(-time.Hour).Unix())},
		{"wrong role in token", mint("local:h", "client", future)},
		{"garbage", "v1.notbase64.nosig"},
		{"two segments", "v1.abc"},
	}
	for _, tc := range cases {
		if verifyChatRelayToken(tc.token, "local:h", "host", secret) {
			t.Errorf("%s: must not verify", tc.name)
		}
	}
	if verifyChatRelayToken(mint("local:other", "host", future), "local:h", "host", secret) {
		t.Error("token for another host must not verify")
	}
	// Tampered signature: genuine payload, wrong secret.
	payload, _ := json.Marshal(map[string]any{"host": "local:h", "role": "host", "exp": future})
	body := base64.RawURLEncoding.EncodeToString(payload)
	mac := hmac.New(sha256.New, []byte("wrong-secret-wrong-secret-wrong!!"))
	_, _ = mac.Write([]byte(body))
	forged := fmt.Sprintf("v1.%s.%s", body, base64.RawURLEncoding.EncodeToString(mac.Sum(nil)))
	if verifyChatRelayToken(forged, "local:h", "host", secret) {
		t.Error("forged signature must not verify")
	}
}
