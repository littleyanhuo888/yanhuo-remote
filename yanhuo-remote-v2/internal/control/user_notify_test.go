package control

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

type capturedNotificationRequest struct {
	URL  string
	Body string
}

func captureNotificationTransport(requests chan<- capturedNotificationRequest) communityTransport {
	return communityTransport(func(req *http.Request) (*http.Response, error) {
		body := ""
		if req.Body != nil {
			data, _ := io.ReadAll(req.Body)
			body = string(data)
		}
		requests <- capturedNotificationRequest{URL: req.URL.String(), Body: body}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"ok":true}`)), Header: make(http.Header)}, nil
	})
}

func putWebhookNotifyConfig(t *testing.T, fixture *tenantFixture, token, webhookURL string) *http.Response {
	t.Helper()
	body := `{"config":{"enabled":true,"events":{"approval.requested":true,"turn.completed":true,"turn.failed":true},"channels":{"webhook":{"enabled":true,"url":` + strconvQuote(webhookURL) + `}}}}`
	return tenantRequest(t, fixture.server.Client(), http.MethodPut, fixture.server.URL+"/api/mobile/notify/config", token, body)
}

func TestUserNotifyConfigIsolationRedactionAndRedactedUpdate(t *testing.T) {
	fixture := newTenantFixture(t, ServerModeCloud)
	userA := fixture.createUser(t, "notify-a@example.test", "Notify A")
	userB := fixture.createUser(t, "notify-b@example.test", "Notify B")
	secretURL := "https://notify.example/hook/secret-token"

	res := putWebhookNotifyConfig(t, fixture, userA.token, secretURL)
	if res.StatusCode != 200 {
		t.Fatalf("put status=%d", res.StatusCode)
	}
	bodyBytes, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if strings.Contains(string(bodyBytes), secretURL) || !strings.Contains(string(bodyBytes), redactedNotifySecret) {
		t.Fatalf("PUT response did not redact channel secret: %s", bodyBytes)
	}

	res = tenantRequest(t, fixture.server.Client(), http.MethodGet, fixture.server.URL+"/api/mobile/notify/config", userA.token, "")
	if res.StatusCode != 200 {
		t.Fatalf("get A status=%d", res.StatusCode)
	}
	var gotA struct {
		Config userNotifyConfig `json:"config"`
	}
	readAndCloseJSON(t, res, &gotA)
	channel := gotA.Config.Channels["webhook"]
	if !gotA.Config.Enabled || !channel.Enabled || channel.URL != redactedNotifySecret {
		t.Fatalf("unexpected redacted config A: %#v", gotA.Config)
	}

	res = tenantRequest(t, fixture.server.Client(), http.MethodGet, fixture.server.URL+"/api/mobile/notify/config", userB.token, "")
	if res.StatusCode != 200 {
		t.Fatalf("get B status=%d", res.StatusCode)
	}
	var gotB struct {
		Config userNotifyConfig `json:"config"`
	}
	readAndCloseJSON(t, res, &gotB)
	if len(gotB.Config.Channels) != 0 || gotB.Config.Enabled {
		t.Fatalf("user B can observe user A notify config: %#v", gotB.Config)
	}

	// PUT the redacted representation back: the stored webhook secret must be
	// preserved rather than overwritten with the redaction sentinel.
	redactedBody := `{"config":{"enabled":true,"events":{"approval.requested":true,"turn.completed":true,"turn.failed":true},"channels":{"webhook":{"enabled":true,"url":"` + redactedNotifySecret + `"}}}}`
	res = tenantRequest(t, fixture.server.Client(), http.MethodPut, fixture.server.URL+"/api/mobile/notify/config", userA.token, redactedBody)
	_ = res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("redacted update status=%d", res.StatusCode)
	}
	raw, found, err := fixture.auth.userNotifyConfigJSON(context.Background(), userA.user.ID)
	if err != nil || !found || !strings.Contains(raw, secretURL) || strings.Contains(raw, redactedNotifySecret) {
		t.Fatalf("stored config does not preserve secret raw=%q found=%v err=%v", raw, found, err)
	}
	rawB, foundB, err := fixture.auth.userNotifyConfigJSON(context.Background(), userB.user.ID)
	if err != nil || foundB || rawB != "" {
		t.Fatalf("user B config unexpectedly written raw=%q found=%v err=%v", rawB, foundB, err)
	}
}

func TestOfflineNotifyDispatchIsPerUserAndUsesDeepLink(t *testing.T) {
	fixture := newTenantFixture(t, ServerModeCloud)
	userA := fixture.createUser(t, "dispatch-a@example.test", "Dispatch A")
	userB := fixture.createUser(t, "dispatch-b@example.test", "Dispatch B")
	hostA := fixture.ensureHost(t, userA, "machine-a", "A 的电脑")
	requests := make(chan capturedNotificationRequest, 8)
	fixture.app.notifyTransport = captureNotificationTransport(requests)
	fixture.app.notifyEndpointValidator = func(string) error { return nil }

	res := putWebhookNotifyConfig(t, fixture, userA.token, "https://notify.example/hook/secret-token")
	_ = res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("put status=%d", res.StatusCode)
	}

	wsURL := strings.Replace(fixture.server.URL, "http://", "ws://", 1) + "/v2/user/events?token=" + userA.token
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "done")
	handshakeUserEventsConn(t, ctx, conn)

	event := `{"userIds":[` + strconvQuote(userA.user.ID) + `],"event":{"type":"approval.requested","hostId":` + strconvQuote(hostA) + `,"sessionId":"session-1","prompt":"绝不应该外发的正文"}}`
	res = tenantRequest(t, fixture.server.Client(), http.MethodPost, fixture.server.URL+"/v2/users/publish", userA.token, event)
	_ = res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("publish active status=%d", res.StatusCode)
	}
	select {
	case request := <-requests:
		t.Fatalf("active foreground connection still triggered offline notify: %#v", request)
	case <-time.After(120 * time.Millisecond):
	}

	if err := conn.Write(context.Background(), websocket.MessageText, []byte(`{"type":"presence","status":"background"}`)); err != nil {
		t.Fatal(err)
	}
	// The socket processes frames in order. A ping after the presence report is
	// therefore a deterministic barrier: once pong returns, the server has also
	// applied the background state.
	handshakeUserEventsConn(t, ctx, conn)
	res = tenantRequest(t, fixture.server.Client(), http.MethodPost, fixture.server.URL+"/v2/users/publish", userA.token, event)
	_ = res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("publish background status=%d", res.StatusCode)
	}
	var delivered capturedNotificationRequest
	select {
	case delivered = <-requests:
	case <-time.After(time.Second):
		t.Fatal("background connection did not trigger offline notify")
	}
	if delivered.URL != "https://notify.example/hook/secret-token" {
		t.Fatalf("unexpected webhook URL %q", delivered.URL)
	}
	var payload outgoingNotification
	if err := json.Unmarshal([]byte(delivered.Body), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Kind != "approval.requested" || payload.HostID != hostA || payload.SessionID != "session-1" || !strings.Contains(payload.DeepLink, "hostId=") || !strings.Contains(payload.DeepLink, "sessionId=session-1") {
		t.Fatalf("notification missing deep-link metadata: %#v", payload)
	}
	if strings.Contains(delivered.Body, "绝不应该外发") {
		t.Fatalf("offline notification leaked event正文: %s", delivered.Body)
	}

	// User B publishes their own event but has no configured channel. Crucially,
	// it must never be dispatched through User A's webhook.
	bEvent := `{"userIds":[` + strconvQuote(userB.user.ID) + `],"event":{"type":"turn.failed","hostId":"other","sessionId":"other-session"}}`
	res = tenantRequest(t, fixture.server.Client(), http.MethodPost, fixture.server.URL+"/v2/users/publish", userB.token, bEvent)
	_ = res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("publish B status=%d", res.StatusCode)
	}
	select {
	case request := <-requests:
		t.Fatalf("user B event reached user A channel: %#v", request)
	case <-time.After(120 * time.Millisecond):
	}

	res = tenantRequest(t, fixture.server.Client(), http.MethodPost, fixture.server.URL+"/api/mobile/notify/test", userA.token, `{}`)
	body, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("notify test status=%d body=%s", res.StatusCode, body)
	}
	if strings.Contains(string(body), "secret-token") || strings.Contains(string(body), "notify.example") {
		t.Fatalf("notify test response leaked endpoint: %s", body)
	}
	select {
	case <-requests:
	case <-time.After(time.Second):
		t.Fatal("explicit test notification was not delivered")
	}
}

func TestNotifyEndpointRejectsPrivateTargetsInCloud(t *testing.T) {
	for _, rawURL := range []string{
		"http://127.0.0.1/hook",
		"https://127.0.0.1/hook",
		"https://localhost/hook",
		"https://10.0.0.8/hook",
		"https://169.254.169.254/latest/meta-data",
	} {
		if err := validateNotifyEndpointNetwork(rawURL, false); err == nil {
			t.Errorf("private cloud notify endpoint accepted: %s", rawURL)
		}
	}
	if err := validateNotifyEndpointNetwork("https://8.8.8.8/hook", false); err != nil {
		t.Errorf("public IP endpoint rejected: %v", err)
	}
	if err := validateNotifyEndpointNetwork("http://127.0.0.1/hook", true); err != nil {
		t.Errorf("local-mode private endpoint rejected: %v", err)
	}
}
