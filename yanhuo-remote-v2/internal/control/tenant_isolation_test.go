package control

import (
	"context"
	"crypto/rsa"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
)

type isolationFixture struct {
	server  *httptest.Server
	control *Server
	key     *rsa.PrivateKey
	auth    *AuthStore
	userA   *User
	orgA    string
	jwtA    string
	userB   *User
	orgB    string
	jwtB    string
	hostID  string
}

func newIsolationFixture(t *testing.T) *isolationFixture {
	t.Helper()
	httpServer, control, key, auth, _ := relayAccessFixture(t)
	ctx := context.Background()
	userA, err := auth.CreateUser(ctx, "a@example.com", "password-a", "User A")
	if err != nil {
		t.Fatal(err)
	}
	userB, err := auth.CreateUser(ctx, "b@example.com", "password-b", "User B")
	if err != nil {
		t.Fatal(err)
	}
	orgsA, err := auth.OrganizationsForUser(ctx, userA.ID)
	if err != nil || len(orgsA) == 0 {
		t.Fatalf("user A needs an organization: %v", err)
	}
	orgsB, err := auth.OrganizationsForUser(ctx, userB.ID)
	if err != nil || len(orgsB) == 0 {
		t.Fatalf("user B needs an organization: %v", err)
	}
	if orgsA[0].ID == orgsB[0].ID {
		t.Fatal("tenant organizations must be distinct")
	}
	const machineID = "machine-a"
	if _, _, err := auth.EnsureHost(ctx, HostRegistration{OrganizationID: orgsA[0].ID, MachineID: machineID, Name: "A's PC"}, userA.ID); err != nil {
		t.Fatal(err)
	}
	return &isolationFixture{
		server: httpServer, control: control, key: key, auth: auth,
		userA: userA, orgA: orgsA[0].ID, jwtA: mintControlJWT(t, key, "http://control.test", userA.ID, []string{orgsA[0].ID}),
		userB: userB, orgB: orgsB[0].ID, jwtB: mintControlJWT(t, key, "http://control.test", userB.ID, []string{orgsB[0].ID}),
		hostID: orgsA[0].ID + ":" + machineID,
	}
}

func controlRequest(t *testing.T, f *isolationFixture, method, path, token, body string) (*http.Response, []byte) {
	t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, f.server.URL+path, reader)
	if err != nil {
		t.Fatal(err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(res.Body)
	return res, data
}

func TestTenantIsolationHostsAndPublish(t *testing.T) {
	f := newIsolationFixture(t)

	res, data := controlRequest(t, f, http.MethodGet, "/api/mobile/hosts", f.jwtA, "")
	if res.StatusCode != 200 || !strings.Contains(string(data), f.hostID) {
		t.Fatalf("user A must see its host: %d %s", res.StatusCode, data)
	}
	res, data = controlRequest(t, f, http.MethodGet, "/api/mobile/hosts", f.jwtB, "")
	if res.StatusCode != 200 || strings.Contains(string(data), f.hostID) || strings.Contains(string(data), "machine-a") {
		t.Fatalf("user B must not see user A's host: %d %s", res.StatusCode, data)
	}

	for _, method := range []string{http.MethodPatch, http.MethodDelete} {
		path := "/api/mobile/hosts/" + url.PathEscape(f.hostID)
		body := ""
		if method == http.MethodPatch {
			body = `{"name":"hijacked"}`
		}
		res, _ := controlRequest(t, f, method, path, f.jwtB, body)
		if res.StatusCode != http.StatusNotFound {
			t.Errorf("user B %s on A's host must be 404, got %d", method, res.StatusCode)
		}
	}

	res, _ = controlRequest(t, f, http.MethodGet, "/hosts/"+f.hostID+"/api/health", f.jwtB, "")
	if res.StatusCode != http.StatusForbidden {
		t.Errorf("user B must not proxy to A's host, got %d", res.StatusCode)
	}
	res, data = controlRequest(t, f, http.MethodGet, "/presence?hostIds="+url.QueryEscape(f.hostID), f.jwtB, "")
	if res.StatusCode != 200 || strings.Contains(string(data), `"online":true`) {
		t.Errorf("user B presence must not expose A's host: %d %s", res.StatusCode, data)
	}

	res, _ = controlRequest(t, f, http.MethodPost, "/v2/users/publish",
		f.jwtB, fmt.Sprintf(`{"userIds":[%q],"event":{"type":"session.changed","hostId":%q,"eventKind":"turn.completed"}}`, f.userA.ID, f.hostID))
	if res.StatusCode != http.StatusForbidden {
		t.Errorf("cross-user publish must be forbidden, got %d", res.StatusCode)
	}
	res, _ = controlRequest(t, f, http.MethodPost, "/v2/users/publish",
		f.jwtA, fmt.Sprintf(`{"userIds":[%q],"event":{"type":"session.changed","hostId":%q,"eventKind":"turn.completed"}}`, f.userB.ID, f.hostID))
	if res.StatusCode != http.StatusForbidden {
		t.Errorf("host may publish only to its own account, got %d", res.StatusCode)
	}

	res, data = controlRequest(t, f, http.MethodGet,
		"/api/trpc/host.list?input="+url.QueryEscape(fmt.Sprintf(`{"organizationId":%q}`, f.orgA)), f.jwtB, "")
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-tenant tRPC error status: %d", res.StatusCode)
	}
	var single map[string]any
	if err := json.Unmarshal(data, &single); err != nil {
		t.Fatalf("invalid tRPC envelope: %s", data)
	}
	if single["error"] == nil {
		t.Errorf("user B must not list A's organization hosts: %s", data)
	}
}

func TestTenantIsolationUserEventsAndNotify(t *testing.T) {
	f := newIsolationFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(f.server.URL, "http") + "/v2/user/events?token=" + url.QueryEscape(f.jwtA)
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "done")

	// Publishing to B while A is connected must not reach A.
	res, _ := controlRequest(t, f, http.MethodPost, "/v2/users/publish",
		f.jwtB, fmt.Sprintf(`{"userIds":[%q],"event":{"type":"session.changed","eventKind":"turn.completed"}}`, f.userB.ID))
	if res.StatusCode != 200 {
		t.Fatalf("self publish failed: %d", res.StatusCode)
	}
	shortCtx, shortCancel := context.WithTimeout(ctx, 300*time.Millisecond)
	_, _, readErr := conn.Read(shortCtx)
	shortCancel()
	if readErr == nil {
		t.Fatal("user B's event leaked into user A's stream")
	}

	res, data := controlRequest(t, f, http.MethodPut, "/api/mobile/notify/config", f.jwtA,
		`{"enabled":true,"provider":"webhook","webhookUrl":"https://example.com/hook","events":{"approvalRequested":true}}`)
	if res.StatusCode != 200 {
		t.Fatalf("save A notify config: %d %s", res.StatusCode, data)
	}
	res, data = controlRequest(t, f, http.MethodGet, "/api/mobile/notify/config", f.jwtB, "")
	if res.StatusCode != 200 || strings.Contains(string(data), "example.com") || strings.Contains(string(data), `"enabled":true`) {
		t.Fatalf("user B must not read A's notify config: %d %s", res.StatusCode, data)
	}
}

func TestCloudModeRejectsPasswordAndCORS(t *testing.T) {
	dir := t.TempDir()
	webDir := filepath.Join(dir, "web")
	if err := os.MkdirAll(webDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "index.html"), []byte("<!doctype html>"), 0o644); err != nil {
		t.Fatal(err)
	}
	auth, err := OpenCloudAuthStore(context.Background(), filepath.Join(dir, "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer auth.Close()
	key, _, err := LoadKey(filepath.Join(dir, "jwt.pem"))
	if err != nil {
		t.Fatal(err)
	}
	control := NewServerWithRelayURL(auth, key, "test", "https://cloud.test", "")
	if err := control.ConfigureCloud(CloudOptions{Mode: "cloud", WebDir: webDir}); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(control.Handler())
	defer server.Close()

	post := func(path, body string) (*http.Response, string) {
		req, _ := http.NewRequest(http.MethodPost, server.URL+path, strings.NewReader(body))
		req.Host = "cloud.test"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Forwarded-Proto", "https")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		data, _ := io.ReadAll(res.Body)
		return res, string(data)
	}
	res, _ := post("/api/auth/sign-in/email", `{"email":"admin@local.test","password":"x"}`)
	if res.StatusCode != http.StatusForbidden {
		t.Errorf("cloud password sign-in must be disabled, got %d", res.StatusCode)
	}
	res, _ = post("/api/auth/sign-up/email", `{"email":"x@example.com","password":"x","name":"x"}`)
	if res.StatusCode != http.StatusForbidden {
		t.Errorf("cloud password sign-up must be disabled, got %d", res.StatusCode)
	}
	var count int
	if err := auth.db.QueryRowContext(context.Background(), `SELECT count(1) FROM users WHERE email=?`, defaultUserEmail).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Errorf("cloud store must not seed the local admin account")
	}

	preflight := func(origin string) (*http.Response, string) {
		req, _ := http.NewRequest(http.MethodOptions, server.URL+"/api/mobile/hosts", nil)
		req.Host = "cloud.test"
		req.Header.Set("Origin", origin)
		req.Header.Set("Access-Control-Request-Method", "GET")
		req.Header.Set("X-Forwarded-Proto", "https")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return res, res.Header.Get("Access-Control-Allow-Origin")
	}
	res, allowed := preflight("https://evil.example")
	if res.StatusCode != http.StatusForbidden || allowed != "" {
		t.Errorf("arbitrary origin must be rejected: %d %q", res.StatusCode, allowed)
	}
	res, allowed = preflight("https://cloud.test")
	if res.StatusCode != http.StatusNoContent || allowed != "https://cloud.test" {
		t.Errorf("same origin must be allowed: %d %q", res.StatusCode, allowed)
	}
	res, allowed = preflight("https://localhost")
	if res.StatusCode != http.StatusNoContent || allowed != "https://localhost" {
		t.Errorf("capacitor origin must be allowed: %d %q", res.StatusCode, allowed)
	}
	res, allowed = preflight("capacitor://localhost")
	if res.StatusCode != http.StatusNoContent || allowed != "capacitor://localhost" {
		t.Errorf("capacitor scheme must be allowed: %d %q", res.StatusCode, allowed)
	}
}

func TestCloudMobileOAuthTicketExchange(t *testing.T) {
	dir := t.TempDir()
	webDir := filepath.Join(dir, "web")
	if err := os.MkdirAll(webDir, 0o755); err != nil {
		t.Fatal(err)
	}
	auth, err := OpenCloudAuthStore(context.Background(), filepath.Join(dir, "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer auth.Close()
	key, _, err := LoadKey(filepath.Join(dir, "jwt.pem"))
	if err != nil {
		t.Fatal(err)
	}
	control := NewServerWithRelayURL(auth, key, "test", "https://cloud.test", "")
	if err := control.ConfigureCloud(CloudOptions{Mode: "cloud", WebDir: webDir}); err != nil {
		t.Fatal(err)
	}
	control.community.transport = communityTransport(func(req *http.Request) (*http.Response, error) {
		var body string
		switch req.URL.String() {
		case communityIssuer + "/api/oauth/token":
			if err := req.ParseForm(); err != nil {
				t.Fatal(err)
			}
			if req.Form.Get("redirect_uri") != "https://cloud.test/auth/yanhuo/callback" {
				t.Fatalf("unexpected redirect_uri %q", req.Form.Get("redirect_uri"))
			}
			body = `{"access_token":"mobile-access"}`
		case communityIssuer + "/api/oauth/userinfo":
			body = `{"sub":"mobile-user-1","preferred_username":"Mobile User"}`
		default:
			t.Fatalf("unexpected oauth destination %s", req.URL)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
	})

	call := func(path string, cookie *http.Cookie) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "https://cloud.test"+path, nil)
		req.RemoteAddr = "203.0.113.9:5555"
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		control.Handler().ServeHTTP(rec, req)
		return rec
	}
	start := call(communityMobileStartPath+"?redirect=%2Fm", nil)
	if start.Code != http.StatusFound {
		t.Fatalf("start status %d", start.Code)
	}
	authURL, err := url.Parse(start.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	if authURL.Host != "yanhuo888.top" || authURL.Query().Get("redirect_uri") != "https://cloud.test/auth/yanhuo/callback" {
		t.Fatalf("incorrect authorize redirect: %s", authURL)
	}
	cookie := start.Result().Cookies()[0]
	callback := call(communityMobileCallbackPath+"?code=test-code&state="+authURL.Query().Get("state"), cookie)
	if callback.Code != http.StatusFound {
		t.Fatalf("callback status %d body=%s", callback.Code, callback.Body.String())
	}
	target, err := url.Parse(callback.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	ticket := target.Query().Get("oauth_ticket")
	if target.Path != "/m" || ticket == "" {
		t.Fatalf("callback must return a one-time ticket: %s", target)
	}
	exchange := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "https://cloud.test/api/auth/mobile/yanhuo/exchange", strings.NewReader(fmt.Sprintf(`{"ticket":%q}`, ticket)))
		req.RemoteAddr = "203.0.113.9:5555"
		rec := httptest.NewRecorder()
		control.Handler().ServeHTTP(rec, req)
		return rec
	}
	first := exchange()
	if first.Code != 200 {
		t.Fatalf("exchange status %d body=%s", first.Code, first.Body.String())
	}
	var payload struct {
		Token string
		JWT   string
		User  User
	}
	if err := json.Unmarshal(first.Body.Bytes(), &payload); err != nil || payload.Token == "" || payload.JWT == "" || payload.User.ID == "" {
		t.Fatalf("invalid exchange payload: %s", first.Body.String())
	}
	if second := exchange(); second.Code != http.StatusUnauthorized {
		t.Fatalf("ticket must be single-use, got %d", second.Code)
	}
	if _, _, err := control.sessionFromControlJWT(httptest.NewRequest(http.MethodGet, "/", nil), payload.JWT); err != nil {
		t.Fatalf("minted JWT must verify: %v", err)
	}
}

func TestMobileReleaseBroadcastAndDownload(t *testing.T) {
	dir := t.TempDir()
	webDir := filepath.Join(dir, "web")
	downloadDir := filepath.Join(dir, "download")
	if err := os.MkdirAll(webDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(downloadDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sw := func(version string) {
		_ = os.WriteFile(filepath.Join(webDir, "sw.js"), []byte("const BUILD_HASH = '"+version+"';\n"), 0o644)
	}
	sw("build-v1")
	releaseFile := filepath.Join(dir, "mobile-release.json")
	_ = os.WriteFile(releaseFile, []byte(`{"apk":{"versionCode":2,"versionName":"1.1.0","minSupportedVersionCode":1,"downloadUrl":"/download/app.apk","changelog":"fix"}}`), 0o644)
	_ = os.WriteFile(filepath.Join(downloadDir, "app.apk"), []byte("apk-bytes"), 0o644)

	auth, err := OpenCloudAuthStore(context.Background(), filepath.Join(dir, "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer auth.Close()
	key, _, err := LoadKey(filepath.Join(dir, "jwt.pem"))
	if err != nil {
		t.Fatal(err)
	}
	control := NewServerWithRelayURL(auth, key, "test", "https://cloud.test", "")
	if err := control.ConfigureCloud(CloudOptions{Mode: "cloud", WebDir: webDir, DownloadsDir: downloadDir, ReleaseFile: releaseFile}); err != nil {
		t.Fatal(err)
	}
	control.StartReleaseWatcher(context.Background())
	server := httptest.NewServer(control.Handler())
	defer server.Close()

	res, err := http.Get(server.URL + "/api/mobile/release")
	if err != nil {
		t.Fatal(err)
	}
	var release struct {
		WebVersion string
		APK        *MobileAPKRelease
	}
	_ = json.NewDecoder(res.Body).Decode(&release)
	res.Body.Close()
	if release.WebVersion != "build-v1" || release.APK == nil || release.APK.VersionCode != 2 {
		t.Fatalf("unexpected release: %+v", release)
	}

	apk, err := http.Get(server.URL + "/download/app.apk")
	if err != nil {
		t.Fatal(err)
	}
	apkBody, _ := io.ReadAll(apk.Body)
	apk.Body.Close()
	if apk.StatusCode != 200 || apk.Header.Get("Content-Type") != "application/vnd.android.package-archive" || string(apkBody) != "apk-bytes" {
		t.Fatalf("apk download failed: %d %q %q", apk.StatusCode, apk.Header.Get("Content-Type"), apkBody)
	}
	for _, path := range []string{"/download/..%2fcontrol.db", "/download/%2e%2e/control.db"} {
		bad, err := http.Get(server.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		bad.Body.Close()
		if bad.StatusCode != http.StatusNotFound {
			t.Errorf("%s must not escape the download directory, got %d", path, bad.StatusCode)
		}
	}

	user, err := auth.CreateUser(context.Background(), "phone@example.com", "password-phone", "Phone")
	if err != nil {
		t.Fatal(err)
	}
	orgs, _ := auth.OrganizationsForUser(context.Background(), user.ID)
	jwt := mintControlJWT(t, key, "https://cloud.test", user.ID, []string{orgs[0].ID})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(server.URL, "http") + "/v2/user/events?token=" + url.QueryEscape(jwt)
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "done")

	sw("build-v2")
	control.ReloadMobileRelease()
	readCtx, readCancel := context.WithTimeout(ctx, 5*time.Second)
	defer readCancel()
	_, data, err := conn.Read(readCtx)
	if err != nil {
		t.Fatalf("update event not received: %v", err)
	}
	var event struct {
		Type       string
		WebVersion string
		APK        *MobileAPKRelease
	}
	if err := json.Unmarshal(data, &event); err != nil || event.Type != "app.update_available" || event.WebVersion != "build-v2" || event.APK == nil || event.APK.VersionCode != 2 {
		t.Fatalf("unexpected update event: %s", data)
	}
}

func TestCloudModeBlocksContentWrites(t *testing.T) {
	dir := t.TempDir()
	webDir := filepath.Join(dir, "web")
	if err := os.MkdirAll(webDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "index.html"), []byte("<!doctype html>"), 0o644); err != nil {
		t.Fatal(err)
	}
	auth, err := OpenCloudAuthStore(context.Background(), filepath.Join(dir, "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer auth.Close()
	key, _, err := LoadKey(filepath.Join(dir, "jwt.pem"))
	if err != nil {
		t.Fatal(err)
	}
	control := NewServerWithRelayURL(auth, key, "test", "https://cloud.test", "")
	if err := control.ConfigureCloud(CloudOptions{Mode: "cloud", WebDir: webDir}); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(control.Handler())
	defer server.Close()

	ctx := context.Background()
	user, err := auth.CreateUser(ctx, "writer@example.com", "password", "Writer")
	if err != nil {
		t.Fatal(err)
	}
	sess, err := auth.CreateSession(ctx, user.ID, "127.0.0.1", "test")
	if err != nil {
		t.Fatal(err)
	}

	call := func(procedure string) (int, string) {
		req, _ := http.NewRequest(http.MethodPost, server.URL+"/api/trpc/"+procedure+"?batch=1", strings.NewReader(`{"0":{}}`))
		req.Host = "cloud.test"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+sess.Token)
		req.Header.Set("X-Forwarded-Proto", "https")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		data, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(data)
	}

	blocked := []string{
		"channelMessage.send", "channel.create", "agent.create", "agent.promptSession",
		"githubUser.connect", "integration.github.disconnect",
		"chatHistory.push",
		"automation.create", "automation.update", "automation.setGroup", "automation.setPrompt",
		"automation.archive", "automation.unarchive", "automation.delete", "automation.deleteArchived", "automation.setEnabled",
		"automation.runNow", "automation.rotateWebhookSecret", "automation.setTriggerSecret", "automation.versions.restore",
		"agentRoutine.update", "agentRoutine.delete", "agentRoutine.runNow",
	}
	for _, procedure := range blocked {
		status, body := call(procedure)
		if status != http.StatusForbidden || !strings.Contains(body, "云端中继模式不存储") {
			t.Errorf("%s must be forbidden in cloud mode, got %d: %s", procedure, status, body)
		}
	}
	webhookReq, _ := http.NewRequest(http.MethodPost, server.URL+"/api/automations/webhook/"+uuid.NewString(), strings.NewReader(`{"title":"secret-bearing payload"}`))
	webhookRes, err := http.DefaultClient.Do(webhookReq)
	if err != nil {
		t.Fatal(err)
	}
	webhookBody, _ := io.ReadAll(webhookRes.Body)
	webhookRes.Body.Close()
	if webhookRes.StatusCode != http.StatusForbidden || !strings.Contains(string(webhookBody), "云端中继模式") {
		t.Fatalf("cloud webhook status=%d body=%s", webhookRes.StatusCode, webhookBody)
	}

	// Reads still answer so the desktop UI degrades to empty lists.
	for _, procedure := range []string{"channel.list", "agent.list", "organization.list"} {
		status, body := call(procedure)
		if status != http.StatusOK {
			t.Errorf("%s read must stay available in cloud mode, got %d: %s", procedure, status, body)
		}
	}
	// Content-bearing tables must stay empty: agent/channel rows created at
	// account setup are metadata shells, never user content.
	for _, table := range []string{"channel_messages", "agent_turns"} {
		var count int
		if err := auth.db.QueryRowContext(ctx, `SELECT count(1) FROM `+table).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 0 {
			t.Errorf("%s must stay empty in cloud mode, found %d rows", table, count)
		}
	}
}
