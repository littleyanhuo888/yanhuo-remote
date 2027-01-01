package control

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// TestBotAdmissionRejectedWhileDraining covers the RFC §3.2 bot half: once the
// drain begins, new bot prompt admissions fail with SERVICE_UNAVAILABLE rather
// than entering the durable pipeline, and the error is the typed tRPC error
// (clients must see 503, not a misleading 500).
func TestBotAdmissionRejectedWhileDraining(t *testing.T) {
	_, control, _, auth, ownerID := relayAccessFixture(t)
	applyG2Migrations(t, auth)

	control.BeginDrain()
	session := &agentSessionRow{ID: "sess-drain", OrganizationID: "org-drain", AgentID: "agent-drain"}
	_, err := control.submitBotInboxPrompt(context.Background(), ownerID, session, "p-drain-1", "hello", nil, "", nil, "", false)
	if err == nil {
		t.Fatal("draining admission must be rejected")
	}
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) {
		t.Fatalf("error type %T want trpcProcedureError (typed, not bare)", err)
	}
	if procedureErr.code != "SERVICE_UNAVAILABLE" || procedureErr.httpStatus != http.StatusServiceUnavailable {
		t.Fatalf("code=%s status=%d want SERVICE_UNAVAILABLE/503", procedureErr.code, procedureErr.httpStatus)
	}
	// The rejection happens before any durable write: no inbox row may exist.
	row, lookupErr := getBotInboxRow(context.Background(), auth.db, "p-drain-1")
	if lookupErr != nil {
		t.Fatal(lookupErr)
	}
	if row != nil {
		t.Fatal("rejected admission must not mint an inbox row")
	}
}

// TestReconcilerSkipsNewWorkWhileDraining proves the reconcile pass mints no
// new work during drain: dispatch is skipped even for due rows, so nothing
// burns the attempts budget while the process is going down.
func TestReconcilerSkipsNewWorkWhileDraining(t *testing.T) {
	_, control, _, auth, ownerID := relayAccessFixture(t)
	applyG2Migrations(t, auth)
	ctx := context.Background()

	row := &botInboxRow{
		PromptID: "p-drain-due", OrganizationID: "org-drain", AgentID: "agent-drain",
		SessionID: "sess-drain", UserID: ownerID, Text: "run",
		TargetSnapshot: "{}", Status: botInboxStatusPending,
	}
	created, _, err := insertBotInboxRow(ctx, auth.db, row)
	if err != nil || !created {
		t.Fatalf("seed created=%v err=%v", created, err)
	}

	control.BeginDrain()
	state := &botReconcilerState{startedAt: time.Now(), inProgress: map[string]bool{}}
	control.runBotReconcilePass(ctx, state)

	fresh, err := getBotInboxRow(ctx, auth.db, "p-drain-due")
	if err != nil {
		t.Fatal(err)
	}
	if fresh == nil || fresh.Status != botInboxStatusPending {
		t.Fatalf("status=%v want pending (dispatch must be skipped while draining)", fresh)
	}
	if fresh.Attempts != 0 {
		t.Fatalf("attempts=%d want 0 — no dispatch attempt may burn budget during drain", fresh.Attempts)
	}
}

// TestRealtimeEndpointsRejectDuringDrain proves the user-facing realtime
// websocket endpoints refuse new connections once the drain starts, so
// clients back off instead of churning reconnects into a dying process.
func TestRealtimeEndpointsRejectDuringDrain(t *testing.T) {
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
	jwt := mintControlJWT(t, key, "http://control.test", ownerID, []string{orgID})

	control.BeginDrain()
	for _, path := range []string{
		"/v2/org/" + orgID + "/nudges",
		"/v2/user/events",
	} {
		req, err := http.NewRequest(http.MethodGet, httpServer.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+jwt)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("%s during drain status=%d want 503", path, res.StatusCode)
		}
	}
}

// TestRealtimeAndAgentHubClientsReceiveDrainNotice is the end-to-end half of
// RFC §3.2 step 2 for user realtime sockets: a connected /v2/user/events
// client receives server_draining, and the same client additionally registered
// in the agent-session hub is covered by the shutdown close path — the hub is
// inside the drain contract, not outside it.
func TestRealtimeAndAgentHubClientsReceiveDrainNotice(t *testing.T) {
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
	jwt := mintControlJWT(t, key, "http://control.test", ownerID, []string{orgs[0].ID})

	wsURL := "ws" + httpServer.URL[len("http"):] + "/v2/user/events?token=" + jwt
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "done")

	// Wait for the server-side registration, then additionally register the
	// server-side client in the agent-session hub: this exercises the hub
	// integration through a real websocket without needing a full agent
	// session fixture.
	deadline := time.Now().Add(2 * time.Second)
	var serverClient *realtimeClient
	for time.Now().Before(deadline) {
		control.realtime.mu.Lock()
		for set := range control.realtime.users {
			for c := range control.realtime.users[set] {
				serverClient = c
			}
		}
		control.realtime.mu.Unlock()
		if serverClient != nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if serverClient == nil {
		t.Fatal("server-side realtime client never registered")
	}
	control.agentHub.add("sess-hub-integration", serverClient)

	notices := make(chan struct{}, 4)
	readErr := make(chan error, 1)
	go func() {
		for {
			_, data, err := conn.Read(context.Background())
			if err != nil {
				readErr <- err
				return
			}
			var frame struct {
				Type string `json:"type"`
			}
			if json.Unmarshal(data, &frame) == nil && frame.Type == "server_draining" {
				notices <- struct{}{}
			}
		}
	}()

	control.BeginDrain()
	select {
	case <-notices:
	case <-time.After(2 * time.Second):
		t.Fatal("realtime client never received server_draining")
	case err := <-readErr:
		t.Fatalf("socket errored before the notice: %v", err)
	}

	// CloseRelayForShutdown must terminate the socket even though the client
	// is registered only in the realtime/agentHub plane (hijacked websockets
	// are invisible to http.Server.Shutdown).
	control.CloseRelayForShutdown("test shutdown")
	select {
	case <-readErr:
		// Any read error here is the close propagating — success.
	case <-time.After(2 * time.Second):
		t.Fatal("socket survived CloseRelayForShutdown")
	}
}

// TestRelayCredentialStripping pins the relay credential boundary: cookies are
// never forwarded to host services (the control-plane session cookie would
// otherwise leak into shared hosts), and token/ticket query credentials are
// stripped even from malformed queries.
func TestRelayCredentialStripping(t *testing.T) {
	req, err := http.NewRequest(http.MethodGet, "http://control.test/x", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Cookie", "better-auth.session_token=secret; other=1")
	req.Header.Set("Authorization", "Bearer user-jwt")
	req.Header.Set("X-Custom", "keep")
	headers := relayRequestHeaders(req, "user-1")
	if _, leaked := headers["cookie"]; leaked {
		t.Fatal("cookie header must never be forwarded to host services")
	}
	if headers["authorization"] != "Bearer user-jwt" {
		t.Fatal("authorization forwarding is the intentional host-auth design")
	}
	if headers["x-custom"] != "keep" {
		t.Fatal("ordinary headers must survive")
	}

	for _, tc := range []struct{ raw, wantAbsent, wantPresent string }{
		{"token=abc&foo=bar", "token=", "foo=bar"},
		{"ticket=abc&foo=bar", "ticket=", "foo=bar"},
		{"foo=bar&token=abc&ticket=def", "token=", "foo=bar"},
		{"%zz&token=abc", "token=", ""},
	} {
		got := stripTicketQuery(tc.raw)
		if tc.wantAbsent != "" && strings.Contains(got, tc.wantAbsent) {
			t.Fatalf("stripTicketQuery(%q)=%q still contains %q", tc.raw, got, tc.wantAbsent)
		}
		if tc.wantPresent != "" && !strings.Contains(got, tc.wantPresent) {
			t.Fatalf("stripTicketQuery(%q)=%q lost %q", tc.raw, got, tc.wantPresent)
		}
	}
}
