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
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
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

func relayDialAuthFixture(t *testing.T) (*httptest.Server, *Server, string, string) {
	t.Helper()
	httpServer, control, key, auth, ownerID := relayAccessFixture(t)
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
	const machineID = "machine"
	if _, _, err := auth.EnsureHost(ctx, HostRegistration{OrganizationID: orgID, MachineID: machineID, Name: "tester"}, ownerID); err != nil {
		t.Fatal(err)
	}
	hostID := orgID + ":" + machineID
	jwt := mintControlJWT(t, key, "http://control.test", user.ID, []string{orgID})
	return httpServer, control, hostID, jwt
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
	if status := relayStatus(t, httpServer.URL, outsiderJWT, hostsPath); status != http.StatusForbidden {
		t.Errorf("outsider must be rejected at /hosts with 403, got %d", status)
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

func dialRelayControlForTest(t *testing.T, ctx context.Context, serverURL, hostID, token, instanceID string) *websocket.Conn {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(serverURL, "http") + "/v2/control?hostId=" + url.QueryEscape(hostID) + "&token=" + url.QueryEscape(token)
	if instanceID != "" {
		wsURL += "&instanceId=" + url.QueryEscape(instanceID)
	}
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	return conn
}

func readRelayCloseStatus(t *testing.T, conn *websocket.Conn) websocket.StatusCode {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, _, err := conn.Read(ctx)
	if err == nil {
		t.Fatal("control connection unexpectedly stayed open")
	}
	return websocket.CloseStatus(err)
}

func waitForRelayHostOnline(t *testing.T, control *Server, organizationID, machineID string, want bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for control.IsRelayHostOnline(organizationID, machineID) != want {
		if time.Now().After(deadline) {
			t.Fatalf("relay host online=%v, want %v", !want, want)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func waitForRelayHostInstance(t *testing.T, control *Server, hostID, instanceID string) *relayHost {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		control.relay.mu.Lock()
		host := control.relay.hosts[hostID]
		control.relay.mu.Unlock()
		if host != nil && host.instanceID == instanceID {
			return host
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("relay host instance %q was not registered", instanceID)
	return nil
}
func TestRelayControlInstancedHostSuppressesLegacyReconnectLoop(t *testing.T) {
	httpServer, control, key, auth, ownerID := relayAccessFixture(t)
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
	const machineID = "machine-instanced"
	if _, _, err := auth.EnsureHost(ctx, HostRegistration{OrganizationID: orgID, MachineID: machineID, Name: "tester"}, ownerID); err != nil {
		t.Fatal(err)
	}
	hostID := orgID + ":" + machineID
	jwt := mintControlJWT(t, key, "http://control.test", ownerID, []string{orgID})

	legacy := dialRelayControlForTest(t, ctx, httpServer.URL, hostID, jwt, "")
	instanced := dialRelayControlForTest(t, ctx, httpServer.URL, hostID, jwt, "process-1")
	if code := readRelayCloseStatus(t, legacy); code != websocket.StatusCode(relayCloseReplaced) {
		t.Fatalf("legacy close code=%d want %d", code, relayCloseReplaced)
	}

	legacyRetry := dialRelayControlForTest(t, ctx, httpServer.URL, hostID, jwt, "")
	if code := readRelayCloseStatus(t, legacyRetry); code != websocket.StatusCode(relayCloseStaleHost) {
		t.Fatalf("legacy retry close code=%d want %d", code, relayCloseStaleHost)
	}
	if !control.IsRelayHostOnline(orgID, machineID) {
		t.Fatal("instanced host did not remain online after rejecting the legacy retry")
	}

	_ = instanced.Close(websocket.StatusNormalClosure, "done")
	waitForRelayHostOnline(t, control, orgID, machineID, false)
	restartedLegacy := dialRelayControlForTest(t, ctx, httpServer.URL, hostID, jwt, "")
	defer restartedLegacy.Close(websocket.StatusNormalClosure, "done")
	waitForRelayHostOnline(t, control, orgID, machineID, true)
}

func TestRelayControlSilentInstancedHostYieldsToLegacy(t *testing.T) {
	httpServer, control, key, auth, ownerID := relayAccessFixture(t)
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
	const machineID = "machine-silent-instanced"
	if _, _, err := auth.EnsureHost(ctx, HostRegistration{OrganizationID: orgID, MachineID: machineID, Name: "tester"}, ownerID); err != nil {
		t.Fatal(err)
	}
	hostID := orgID + ":" + machineID
	jwt := mintControlJWT(t, key, "http://control.test", ownerID, []string{orgID})

	instanced := dialRelayControlForTest(t, ctx, httpServer.URL, hostID, jwt, "process-silent")
	defer instanced.Close(websocket.StatusNormalClosure, "done")
	waitForRelayHostOnline(t, control, orgID, machineID, true)

	immediateLegacy := dialRelayControlForTest(t, ctx, httpServer.URL, hostID, jwt, "")
	if code := readRelayCloseStatus(t, immediateLegacy); code != websocket.StatusCode(relayCloseStaleHost) {
		t.Fatalf("immediate legacy close code=%d want %d", code, relayCloseStaleHost)
	}

	control.relay.mu.Lock()
	registered := control.relay.hosts[hostID]
	control.relay.mu.Unlock()
	if registered == nil {
		t.Fatal("instanced host was not registered")
	}
	registered.lastSeen.Store(time.Now().UnixMilli() - relayInstancedYieldAfter - 1)

	legacy := dialRelayControlForTest(t, ctx, httpServer.URL, hostID, jwt, "")
	defer legacy.Close(websocket.StatusNormalClosure, "done")
	if code := readRelayCloseStatus(t, instanced); code != websocket.StatusCode(relayCloseReplaced) {
		t.Fatalf("silent instanced close code=%d want %d", code, relayCloseReplaced)
	}
	waitForRelayHostOnline(t, control, orgID, machineID, true)
}
func TestReplacedControlConnectionDoesNotFailReplacementStreams(t *testing.T) {
	httpServer, control, key, auth, ownerID := relayAccessFixture(t)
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
	const machineID = "machine-stream-owner"
	if _, _, err := auth.EnsureHost(ctx, HostRegistration{OrganizationID: orgID, MachineID: machineID, Name: "tester"}, ownerID); err != nil {
		t.Fatal(err)
	}
	hostID := orgID + ":" + machineID
	jwt := mintControlJWT(t, key, "http://control.test", ownerID, []string{orgID})

	first := dialRelayControlForTest(t, ctx, httpServer.URL, hostID, jwt, "process-old")
	defer first.Close(websocket.StatusNormalClosure, "done")
	waitForRelayHostOnline(t, control, orgID, machineID, true)
	firstHost := waitForRelayHostInstance(t, control, hostID, "process-old")

	second := dialRelayControlForTest(t, ctx, httpServer.URL, hostID, jwt, "process-new")
	defer second.Close(websocket.StatusNormalClosure, "done")
	secondHost := waitForRelayHostInstance(t, control, hostID, "process-new")
	if secondHost == firstHost {
		t.Fatal("replacement host was not registered")
	}

	type prepareResult struct {
		stream *relayStream
		err    error
	}
	prepared := make(chan prepareResult, 1)
	go func() {
		stream, err := control.prepareRelayStream(hostID, "http", "/trpc/health.check", "")
		prepared <- prepareResult{stream: stream, err: err}
	}()

	var stream *relayStream
	deadline := time.Now().Add(2 * time.Second)
	for stream == nil {
		control.relay.mu.Lock()
		for _, candidate := range control.relay.streams {
			stream = candidate
		}
		control.relay.mu.Unlock()
		if stream == nil && time.Now().After(deadline) {
			t.Fatal("replacement stream was not registered")
		}
		if stream == nil {
			time.Sleep(10 * time.Millisecond)
		}
	}
	if stream.host != secondHost {
		t.Fatal("replacement stream is not owned by the replacement control connection")
	}

	control.failHostStreams(firstHost, errors.New("old control disconnected"))
	select {
	case result := <-prepared:
		t.Fatalf("old control disconnect failed replacement stream: stream=%v err=%v", result.stream, result.err)
	case <-time.After(75 * time.Millisecond):
	}

	stream.ready <- nil
	result := <-prepared
	if result.err != nil || result.stream != stream {
		t.Fatalf("replacement stream did not survive old control disconnect: stream=%v err=%v", result.stream, result.err)
	}
	control.failRelayStream(stream, nil)
}

func TestRelayDialTicketCanOnlyBeConsumedOnce(t *testing.T) {
	httpServer, control, hostID, jwt := relayDialAuthFixture(t)
	host := &relayHost{}
	stream := &relayStream{
		ticket: "ticket-once",
		hostID: hostID,
		host:   host,
		ready:  make(chan error, 1),
		done:   make(chan struct{}),
	}
	control.relay.mu.Lock()
	control.relay.streams[stream.ticket] = stream
	control.relay.hosts[hostID] = host
	control.relay.mu.Unlock()

	dialURL := "ws" + strings.TrimPrefix(httpServer.URL, "http") + "/v2/dial?ticket=" + url.QueryEscape(stream.ticket) + "&hostId=" + url.QueryEscape(hostID) + "&token=" + url.QueryEscape(jwt)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	first, _, err := websocket.Dial(ctx, dialURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	second, _, err := websocket.Dial(ctx, dialURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	if code := readRelayCloseStatus(t, second); code != websocket.StatusCode(relayCloseUnknownTicket) {
		t.Fatalf("second dial close code=%d want %d", code, relayCloseUnknownTicket)
	}
	control.failRelayStream(stream, nil)
	_ = first.Close(websocket.StatusNormalClosure, "done")
}

func TestRelayDialRejectsMismatchedHostID(t *testing.T) {
	httpServer, control, hostID, jwt := relayDialAuthFixture(t)
	host := &relayHost{}
	stream := &relayStream{
		ticket: "ticket-host-bound",
		hostID: hostID,
		host:   host,
		ready:  make(chan error, 1),
		done:   make(chan struct{}),
	}
	control.relay.mu.Lock()
	control.relay.streams[stream.ticket] = stream
	control.relay.hosts[hostID] = host
	control.relay.mu.Unlock()

	badURL := httpServer.URL + "/v2/dial?ticket=" + url.QueryEscape(stream.ticket) + "&hostId=org%3Aother&token=" + url.QueryEscape(jwt)
	response, err := http.Get(badURL)
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("mismatched host status=%d want %d", response.StatusCode, http.StatusBadRequest)
	}

	unauthenticatedURL := httpServer.URL + "/v2/dial?ticket=" + url.QueryEscape(stream.ticket) + "&hostId=" + url.QueryEscape(hostID)
	unauthenticated, err := http.Get(unauthenticatedURL)
	if err != nil {
		t.Fatal(err)
	}
	_ = unauthenticated.Body.Close()
	if unauthenticated.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated dial status=%d want %d", unauthenticated.StatusCode, http.StatusUnauthorized)
	}

	dialURL := "ws" + strings.TrimPrefix(httpServer.URL, "http") + "/v2/dial?ticket=" + url.QueryEscape(stream.ticket) + "&hostId=" + url.QueryEscape(hostID) + "&token=" + url.QueryEscape(jwt)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, dialURL, nil)
	if err != nil {
		t.Fatalf("matching host dial failed: %v", err)
	}
	control.failRelayStream(stream, nil)
	_ = conn.Close(websocket.StatusNormalClosure, "done")
}

func TestRelayDialRejectsTicketOwnedByReplacedControl(t *testing.T) {
	httpServer, control, key, auth, ownerID := relayAccessFixture(t)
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
	const machineID = "machine-replaced-dial"
	if _, _, err := auth.EnsureHost(ctx, HostRegistration{OrganizationID: orgID, MachineID: machineID, Name: "tester"}, ownerID); err != nil {
		t.Fatal(err)
	}
	hostID := orgID + ":" + machineID
	jwt := mintControlJWT(t, key, "http://control.test", user.ID, []string{orgID})

	firstHost := &relayHost{}
	replacementHost := &relayHost{}
	stream := &relayStream{
		ticket: "ticket-owned-by-replaced-control",
		hostID: hostID,
		host:   firstHost,
		ready:  make(chan error, 1),
		done:   make(chan struct{}),
	}
	control.relay.mu.Lock()
	control.relay.streams[stream.ticket] = stream
	control.relay.hosts[hostID] = replacementHost
	control.relay.mu.Unlock()

	dialURL := "ws" + strings.TrimPrefix(httpServer.URL, "http") + "/v2/dial?ticket=" + url.QueryEscape(stream.ticket) + "&hostId=" + url.QueryEscape(hostID) + "&token=" + url.QueryEscape(jwt)
	conn, _, err := websocket.Dial(ctx, dialURL, nil)
	if err != nil {
		t.Fatalf("replaced-owner dial should complete the websocket handshake before closing: %v", err)
	}
	if code := readRelayCloseStatus(t, conn); code != websocket.StatusCode(relayCloseStaleHost) {
		t.Fatalf("replaced-owner dial close code=%d want %d", code, relayCloseStaleHost)
	}
	control.relay.mu.Lock()
	dial := stream.dial
	control.relay.mu.Unlock()
	if dial != nil {
		t.Fatal("replaced control connection claimed a stream after ownership transfer")
	}
	control.failRelayStream(stream, nil)
}

func collectRelayRequestBodyFrames(t *testing.T, maxBytes int64, payload string) (int, error) {
	t.Helper()
	frameBytes := make(chan int, 8)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close(websocket.StatusNormalClosure, "done")
		for {
			messageType, data, err := conn.Read(context.Background())
			if err != nil {
				close(frameBytes)
				return
			}
			if messageType == websocket.MessageBinary {
				frameBytes <- len(data)
			}
		}
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	writeErr := writeRelayRequestBodyLimit(conn, strings.NewReader(payload), maxBytes)
	_ = conn.Close(websocket.StatusNormalClosure, "done")
	total := 0
	for n := range frameBytes {
		total += n
	}
	return total, writeErr
}

func TestWriteRelayRequestBodyLimit(t *testing.T) {
	written, err := collectRelayRequestBodyFrames(t, 16, strings.Repeat("x", 16))
	if err != nil {
		t.Fatalf("body at the limit must pass: %v", err)
	}
	if written != 16 {
		t.Fatalf("body at the limit wrote %d bytes, want 16", written)
	}

	written, err = collectRelayRequestBodyFrames(t, 16, strings.Repeat("x", 17))
	if !errors.Is(err, errRelayRequestBodyTooLarge) {
		t.Fatalf("body over the limit error=%v, want %v", err, errRelayRequestBodyTooLarge)
	}
	if written > 16 {
		t.Fatalf("over-limit body wrote %d bytes, want at most 16", written)
	}
}

func TestRelayHostOnlineRequiresFreshKeepalive(t *testing.T) {
	host := &relayHost{}
	now := time.Now().UnixMilli()
	host.lastSeen.Store(now)
	if !relayHostOnline(host, now) {
		t.Fatal("fresh host must be online")
	}
	if relayHostOnline(host, now+91_000) {
		t.Fatal("host older than the keepalive window must not be online")
	}
}
