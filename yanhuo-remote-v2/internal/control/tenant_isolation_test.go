package control

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

type tenantFixture struct {
	server *httptest.Server
	app    *Server
	auth   *AuthStore
}

type tenantUser struct {
	user    *User
	session *Session
	token   string
	orgID   string
}

func newTenantFixture(t *testing.T, mode string) *tenantFixture {
	t.Helper()
	auth, err := OpenAuthStoreWithOptions(context.Background(), filepath.Join(t.TempDir(), "control.db"), AuthStoreOptions{EnsureLocalIdentity: mode != ServerModeCloud})
	if err != nil {
		t.Fatal(err)
	}
	app := NewServerWithOptions(auth, testRSAKey(t), "test-key", "http://control.test", "", ServerOptions{Mode: mode, AllowLocalPasswordAuth: mode != ServerModeCloud})
	server := httptest.NewServer(app.Handler())
	t.Cleanup(func() {
		server.Close()
		auth.Close()
	})
	return &tenantFixture{server: server, app: app, auth: auth}
}

func testRSAKey(t *testing.T) *rsa.PrivateKey {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	return key
}

func (f *tenantFixture) createUser(t *testing.T, email, name string) tenantUser {
	t.Helper()
	user, err := f.auth.CreateUser(context.Background(), email, "password-not-used-in-tests", name)
	if err != nil {
		t.Fatal(err)
	}
	sess, err := f.auth.CreateSession(context.Background(), user.ID, "127.0.0.1", "tenant-test")
	if err != nil {
		t.Fatal(err)
	}
	if len(sess.OrganizationIDs) == 0 {
		t.Fatal("user has no organization")
	}
	return tenantUser{user: user, session: sess, token: sess.Token, orgID: sess.OrganizationIDs[0]}
}

func (f *tenantFixture) ensureHost(t *testing.T, user tenantUser, machineID, name string) string {
	t.Helper()
	version := "1.2.3"
	platform := "linux"
	_, _, err := f.auth.EnsureHost(context.Background(), HostRegistration{
		OrganizationID: user.orgID, MachineID: machineID, Name: name, Version: &version, Platform: &platform,
	}, user.user.ID)
	if err != nil {
		t.Fatal(err)
	}
	return compositeHostID(user.orgID, machineID)
}

func tenantRequest(t *testing.T, client *http.Client, method, rawURL, token, body string) *http.Response {
	t.Helper()
	var reader *strings.Reader
	if body == "" {
		reader = strings.NewReader("")
	} else {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, rawURL, reader)
	if err != nil {
		t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func readAndCloseJSON(t *testing.T, res *http.Response, dst any) {
	t.Helper()
	defer res.Body.Close()
	if err := json.NewDecoder(res.Body).Decode(dst); err != nil {
		t.Fatalf("decode response status=%d: %v", res.StatusCode, err)
	}
}

func TestMobileHostsAreStrictlyTenantIsolated(t *testing.T) {
	fixture := newTenantFixture(t, ServerModeCloud)
	userA := fixture.createUser(t, "a@example.test", "User A")
	userB := fixture.createUser(t, "b@example.test", "User B")
	hostA := fixture.ensureHost(t, userA, "machine-a", "A 的电脑")
	hostB := fixture.ensureHost(t, userB, "machine-b", "B 的电脑")

	res := tenantRequest(t, fixture.server.Client(), http.MethodGet, fixture.server.URL+"/api/mobile/hosts", userA.token, "")
	if res.StatusCode != 200 {
		t.Fatalf("hosts status=%d", res.StatusCode)
	}
	var list struct {
		Hosts []struct {
			HostID   string `json:"hostId"`
			Name     string `json:"name"`
			Online   bool   `json:"online"`
			Platform string `json:"platform"`
			Version  string `json:"version"`
		} `json:"hosts"`
	}
	readAndCloseJSON(t, res, &list)
	if len(list.Hosts) != 1 || list.Hosts[0].HostID != hostA || list.Hosts[0].Name != "A 的电脑" {
		t.Fatalf("host list leaked or wrong: %#v", list.Hosts)
	}
	if list.Hosts[0].Platform != "linux" || list.Hosts[0].Version != "1.2.3" {
		t.Fatalf("host metadata missing: %#v", list.Hosts[0])
	}

	for _, tc := range []struct {
		method string
		body   string
	}{
		{http.MethodPatch, `{"name":"越权改名"}`},
		{http.MethodDelete, ""},
	} {
		res := tenantRequest(t, fixture.server.Client(), tc.method, fixture.server.URL+"/api/mobile/hosts/"+hostB, userA.token, tc.body)
		_ = res.Body.Close()
		if res.StatusCode != 404 {
			t.Fatalf("cross-user %s status=%d, want 404", tc.method, res.StatusCode)
		}
	}

	res = tenantRequest(t, fixture.server.Client(), http.MethodPatch, fixture.server.URL+"/api/mobile/hosts/"+hostA, userA.token, `{"name":"新的名字"}`)
	if res.StatusCode != 200 {
		t.Fatalf("own rename status=%d", res.StatusCode)
	}
	_ = res.Body.Close()
	hosts, err := fixture.auth.ListHostsForUser(context.Background(), userA.user.ID, userA.orgID)
	if err != nil || len(hosts) != 1 || hosts[0].Name != "新的名字" {
		t.Fatalf("rename did not persist: hosts=%#v err=%v", hosts, err)
	}

	res = tenantRequest(t, fixture.server.Client(), http.MethodGet, fixture.server.URL+"/presence?hostIds="+hostB, userA.token, "")
	if res.StatusCode != 200 {
		t.Fatalf("presence status=%d", res.StatusCode)
	}
	var presence struct {
		Hosts map[string]any `json:"hosts"`
	}
	readAndCloseJSON(t, res, &presence)
	if len(presence.Hosts) != 0 {
		t.Fatalf("presence leaked inaccessible host: %#v", presence.Hosts)
	}
}

func TestRelayRoutesRejectCrossTenantTokens(t *testing.T) {
	fixture := newTenantFixture(t, ServerModeCloud)
	userA := fixture.createUser(t, "relay-a@example.test", "Relay A")
	userB := fixture.createUser(t, "relay-b@example.test", "Relay B")
	hostB := fixture.ensureHost(t, userB, "machine-b", "B 的电脑")

	for _, path := range []string{
		"/hosts/" + hostB + "/chat-v3/trpc/listSessions",
		"/v2/control?hostId=" + hostB,
	} {
		res := tenantRequest(t, fixture.server.Client(), http.MethodGet, fixture.server.URL+path, userA.token, "")
		_ = res.Body.Close()
		if res.StatusCode != 401 {
			t.Fatalf("%s status=%d, want 401", path, res.StatusCode)
		}
	}

	res := tenantRequest(t, fixture.server.Client(), http.MethodPost, fixture.server.URL+"/v2/users/publish", userA.token,
		fmt.Sprintf(`{"userIds":[%q],"event":{"type":"turn.completed"}}`, userB.user.ID))
	_ = res.Body.Close()
	if res.StatusCode != 403 {
		t.Fatalf("foreign user publish status=%d, want 403", res.StatusCode)
	}
}

func TestDesktopHostMayPublishOnlyToUsersSharingThatHost(t *testing.T) {
	fixture := newTenantFixture(t, ServerModeCloud)
	owner := fixture.createUser(t, "publish-owner@example.test", "Publish Owner")
	member := fixture.createUser(t, "publish-member@example.test", "Publish Member")
	outsider := fixture.createUser(t, "publish-outsider@example.test", "Publish Outsider")
	hostID := fixture.ensureHost(t, owner, "machine-shared", "共享电脑")
	organizationID, machineID, _ := splitCompositeHostID(hostID)
	now := time.Now().UnixMilli()
	for _, userID := range []string{member.user.ID, outsider.user.ID} {
		if _, err := fixture.auth.db.ExecContext(context.Background(),
			`INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`,
			organizationID, userID, "member", now); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := fixture.auth.db.ExecContext(context.Background(),
		`INSERT INTO user_hosts(organization_id,user_id,host_id,role,created_at,updated_at) VALUES(?,?,?,?,?,?)`,
		organizationID, member.user.ID, machineID, "member", now, now); err != nil {
		t.Fatal(err)
	}

	publish := func(target tenantUser, bodyHostID, eventHostID string) int {
		eventHost := ""
		if eventHostID != "" {
			eventHost = fmt.Sprintf(`,"hostId":%q`, eventHostID)
		}
		body := fmt.Sprintf(`{"userIds":[%q],"hostId":%q,"event":{"type":"approval.requested","sessionId":"s1"%s}}`, target.user.ID, bodyHostID, eventHost)
		res := tenantRequest(t, fixture.server.Client(), http.MethodPost, fixture.server.URL+"/v2/users/publish", owner.token, body)
		_ = res.Body.Close()
		return res.StatusCode
	}
	if got := publish(member, hostID, hostID); got != 200 {
		t.Fatalf("host-mediated publish to sharing member status=%d, want 200", got)
	}
	if got := publish(member, "", hostID); got != 403 {
		t.Fatalf("cross-user publish without host binding status=%d, want 403", got)
	}
	if got := publish(outsider, hostID, hostID); got != 403 {
		t.Fatalf("host-mediated publish to non-sharing user status=%d, want 403", got)
	}
	if got := publish(member, hostID, owner.orgID+":other-machine"); got != 403 {
		t.Fatalf("host-mediated publish with mismatched event host status=%d, want 403", got)
	}
}

func TestUserEventsDeliverOnlyToOwnerAndDeleteUnbindKicksTunnel(t *testing.T) {
	fixture := newTenantFixture(t, ServerModeCloud)
	userA := fixture.createUser(t, "events-a@example.test", "Events A")
	userB := fixture.createUser(t, "events-b@example.test", "Events B")
	hostA := fixture.ensureHost(t, userA, "machine-a", "A 的电脑")

	wsURL := strings.Replace(fixture.server.URL, "http://", "ws://", 1) + "/v2/user/events?token="
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	connA, _, err := websocket.Dial(ctx, wsURL+userA.token, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer connA.Close(websocket.StatusNormalClosure, "done")
	connB, _, err := websocket.Dial(ctx, wsURL+userB.token, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer connB.Close(websocket.StatusNormalClosure, "done")
	handshakeUserEventsConn(t, ctx, connA)
	handshakeUserEventsConn(t, ctx, connB)

	res := tenantRequest(t, fixture.server.Client(), http.MethodPost, fixture.server.URL+"/v2/users/publish", userA.token,
		fmt.Sprintf(`{"userIds":[%q],"event":{"type":"turn.completed","hostId":%q,"sessionId":"s1"}}`, userA.user.ID, hostA))
	_ = res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("own publish status=%d", res.StatusCode)
	}
	readCtx, readCancel := context.WithTimeout(context.Background(), time.Second)
	defer readCancel()
	_, data, err := connA.Read(readCtx)
	if err != nil || !strings.Contains(string(data), "turn.completed") {
		t.Fatalf("owner did not receive event: %v %q", err, data)
	}
	noCtx, noCancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer noCancel()
	_, data, err = connB.Read(noCtx)
	if err == nil {
		t.Fatalf("other user received cross-tenant event: %q", data)
	}

	// Establish a reverse tunnel as the owner, then unbind the host. DELETE must
	// both remove the binding and actively close the already-established tunnel.
	controlCtx, controlCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer controlCancel()
	hostConn, _, err := websocket.Dial(controlCtx, strings.Replace(fixture.server.URL, "http://", "ws://", 1)+"/v2/control?hostId="+hostA+"&token="+userA.token, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer hostConn.Close(websocket.StatusNormalClosure, "done")
	handshakeControlConn(t, controlCtx, hostConn)
	res = tenantRequest(t, fixture.server.Client(), http.MethodDelete, fixture.server.URL+"/api/mobile/hosts/"+hostA, userA.token, "")
	_ = res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("own delete status=%d", res.StatusCode)
	}
	closeCtx, closeCancel := context.WithTimeout(context.Background(), time.Second)
	defer closeCancel()
	_, _, err = hostConn.Read(closeCtx)
	if err == nil {
		t.Fatal("reverse tunnel stayed open after unbind")
	}
	allowed, err := fixture.auth.UserHasHost(context.Background(), userA.user.ID, userA.orgID, "machine-a")
	if err != nil || allowed {
		t.Fatalf("host binding still present allowed=%v err=%v", allowed, err)
	}
}

func TestControlTokenRefreshRequiresOpaqueSessionAndMintsUserJWT(t *testing.T) {
	fixture := newTenantFixture(t, ServerModeCloud)
	user := fixture.createUser(t, "refresh@example.test", "Refresh User")
	refresh := func(token string) *http.Response {
		return tenantRequest(t, fixture.server.Client(), http.MethodPost, fixture.server.URL+"/api/auth/control-token/refresh", token, "")
	}
	res := refresh("")
	_ = res.Body.Close()
	if res.StatusCode != 401 {
		t.Fatalf("missing token status=%d, want 401", res.StatusCode)
	}
	res = refresh(user.token)
	if res.StatusCode != 200 {
		t.Fatalf("session refresh status=%d, want 200", res.StatusCode)
	}
	var payload struct {
		ControlToken string `json:"controlToken"`
	}
	if err := json.NewDecoder(res.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	claims, err := fixture.app.verifyControlJWT(payload.ControlToken)
	if err != nil || claims.Subject != user.user.ID {
		t.Fatalf("invalid refreshed control jwt: %v", err)
	}
	res = refresh(payload.ControlToken)
	_ = res.Body.Close()
	if res.StatusCode != 401 {
		t.Fatalf("control jwt self-refresh status=%d, want 401", res.StatusCode)
	}
	legacyMint := tenantRequest(t, fixture.server.Client(), http.MethodPost, fixture.server.URL+"/api/auth/token", payload.ControlToken, "")
	_ = legacyMint.Body.Close()
	if legacyMint.StatusCode != 401 {
		t.Fatalf("legacy jwt self-mint status=%d, want 401", legacyMint.StatusCode)
	}
}

func TestHostAvailabilityEventsReachOnlyBoundUsers(t *testing.T) {
	fixture := newTenantFixture(t, ServerModeCloud)
	userA := fixture.createUser(t, "presence-a@example.test", "Presence A")
	userB := fixture.createUser(t, "presence-b@example.test", "Presence B")
	hostA := fixture.ensureHost(t, userA, "machine-presence", "Presence Desktop")

	wsBase := strings.Replace(fixture.server.URL, "http://", "ws://", 1)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	connA, _, err := websocket.Dial(ctx, wsBase+"/v2/user/events?token="+userA.token, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer connA.Close(websocket.StatusNormalClosure, "done")
	connB, _, err := websocket.Dial(ctx, wsBase+"/v2/user/events?token="+userB.token, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer connB.Close(websocket.StatusNormalClosure, "done")
	handshakeUserEventsConn(t, ctx, connA)
	handshakeUserEventsConn(t, ctx, connB)

	hostConn, _, err := websocket.Dial(ctx, wsBase+"/v2/control?hostId="+hostA+"&token="+userA.token, nil)
	if err != nil {
		t.Fatal(err)
	}
	readCtx, readCancel := context.WithTimeout(context.Background(), time.Second)
	_, data, err := connA.Read(readCtx)
	readCancel()
	if err != nil || !strings.Contains(string(data), "host.online") || !strings.Contains(string(data), hostA) {
		t.Fatalf("owner did not receive host.online: %v %q", err, data)
	}
	noCtx, noCancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	_, data, err = connB.Read(noCtx)
	noCancel()
	if err == nil {
		t.Fatalf("unbound user received host availability event: %q", data)
	}
	_ = hostConn.Close(websocket.StatusNormalClosure, "done")
	readCtx, readCancel = context.WithTimeout(context.Background(), time.Second)
	_, data, err = connA.Read(readCtx)
	readCancel()
	if err != nil || !strings.Contains(string(data), "host.offline") {
		t.Fatalf("owner did not receive host.offline: %v %q", err, data)
	}
}

func TestCloudModeRefusesLegacyChatAndSecretStorageProcedures(t *testing.T) {
	fixture := newTenantFixture(t, ServerModeCloud)
	user := fixture.createUser(t, "zero-content@example.test", "Zero Content")
	for _, procedure := range []string{"channelMessage.send", "agent.create", "githubUser.connect"} {
		res := tenantRequest(t, fixture.server.Client(), http.MethodPost, fixture.server.URL+"/api/trpc/"+procedure, user.token, `{}`)
		var envelope struct {
			Error struct {
				JSON struct {
					Data struct {
						HTTPStatus int `json:"httpStatus"`
					} `json:"data"`
				} `json:"json"`
			} `json:"error"`
		}
		readAndCloseJSON(t, res, &envelope)
		if res.StatusCode != 200 || envelope.Error.JSON.Data.HTTPStatus != 412 {
			t.Fatalf("%s status=%d trpcStatus=%d, want trpc 412", procedure, res.StatusCode, envelope.Error.JSON.Data.HTTPStatus)
		}
	}
	var count int
	if err := fixture.auth.db.QueryRowContext(context.Background(), `SELECT (SELECT count(1) FROM channel_messages)+(SELECT count(1) FROM agent_turns)+(SELECT count(1) FROM github_connections)`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("cloud control database persisted legacy content rows: %d", count)
	}
}

func TestCloudWebSocketRejectsUntrustedBrowserOrigin(t *testing.T) {
	fixture := newTenantFixture(t, ServerModeCloud)
	user := fixture.createUser(t, "ws-origin@example.test", "WS Origin")
	wsURL := strings.Replace(fixture.server.URL, "http://", "ws://", 1) + "/v2/user/events?token=" + user.token
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	evilHeader := http.Header{"Origin": []string{"https://evil.example"}}
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPHeader: evilHeader})
	if err == nil {
		_ = conn.Close(websocket.StatusNormalClosure, "unexpected")
		t.Fatal("untrusted browser origin accepted")
	}
	trustedHeader := http.Header{"Origin": []string{"https://localhost"}}
	conn, _, err = websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPHeader: trustedHeader})
	if err != nil {
		t.Fatalf("capacitor browser origin rejected: %v", err)
	}
	_ = conn.Close(websocket.StatusNormalClosure, "done")
}

func TestCloudModeDisablesLocalPasswordAuthAndDefaultAdmin(t *testing.T) {
	fixture := newTenantFixture(t, ServerModeCloud)
	if _, err := fixture.auth.DefaultUser(context.Background()); err == nil {
		t.Fatal("cloud database unexpectedly contains admin@local.test")
	}
	for _, tc := range []struct {
		path string
		body string
	}{
		{"/api/auth/sign-in/email", `{"email":"admin@local.test","password":"admin"}`},
		{"/api/auth/sign-up/email", `{"email":"new@example.test","password":"password","name":"New"}`},
	} {
		res := tenantRequest(t, fixture.server.Client(), http.MethodPost, fixture.server.URL+tc.path, "", tc.body)
		_ = res.Body.Close()
		if res.StatusCode != 403 {
			t.Fatalf("%s status=%d, want 403", tc.path, res.StatusCode)
		}
	}
}

func TestControlledCORSInCloudMode(t *testing.T) {
	t.Setenv("YH_CONTROLD_TRUSTED_ORIGINS", "https://trusted.example")
	fixture := newTenantFixture(t, ServerModeCloud)
	for _, tc := range []struct {
		origin string
		want   bool
	}{
		{"https://evil.example", false},
		{"http://127.0.0.1:5173", false},
		{"http://localhost:5173", false},
		{"capacitor://localhost", true},
		{"https://localhost", true},
		{"https://trusted.example", true},
		{"http://control.test", true},
	} {
		req, err := http.NewRequest(http.MethodOptions, fixture.server.URL+"/api/mobile/me", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Origin", tc.origin)
		req.Header.Set("Access-Control-Request-Method", "GET")
		req.Header.Set("Access-Control-Request-Headers", "authorization,content-type")
		res, err := fixture.server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		allowOrigin := res.Header.Get("Access-Control-Allow-Origin")
		_ = res.Body.Close()
		if tc.want && allowOrigin != tc.origin {
			t.Errorf("origin %s: missing exact allow header %q", tc.origin, allowOrigin)
		}
		if !tc.want && allowOrigin != "" {
			t.Errorf("origin %s: untrusted origin reflected", tc.origin)
		}
		if res.StatusCode != 204 {
			t.Errorf("origin %s: preflight status=%d", tc.origin, res.StatusCode)
		}
	}
}
