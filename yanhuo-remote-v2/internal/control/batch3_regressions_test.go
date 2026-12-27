package control

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"yanhuo-remote-v2/internal/supervisor"
)

func callTRPCJSON(t *testing.T, f *isolationFixture, method, proc, token string, input any) (int, map[string]any) {
	t.Helper()
	var body string
	target := "/api/trpc/" + proc
	if method == http.MethodGet {
		if input != nil {
			raw, _ := json.Marshal(input)
			target += "?input=" + url.QueryEscape(string(raw))
		}
	} else {
		raw, _ := json.Marshal(input)
		body = string(raw)
	}
	res, data := controlRequest(t, f, method, target, token, body)
	var envelope map[string]any
	if err := json.Unmarshal(data, &envelope); err != nil {
		t.Fatalf("invalid tRPC response for %s: status=%d body=%s", proc, res.StatusCode, data)
	}
	return res.StatusCode, envelope
}

func TestSetActiveOrganizationRejectsInvalidSessionAndNonMember(t *testing.T) {
	f := newIsolationFixture(t)
	ctx := context.Background()

	// Invalid session -> 401
	res, _ := controlRequest(t, f, http.MethodPost, "/api/auth/organization/set-active", "invalid-token", fmt.Sprintf(`{"organizationId":%q}`, f.orgA))
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("invalid session must return 401, got %d", res.StatusCode)
	}

	// Real opaque session for user B
	sessB, err := f.auth.CreateSession(ctx, f.userB.ID, "127.0.0.1", "test")
	if err != nil {
		t.Fatal(err)
	}
	if sessB.ActiveOrganizationID != f.orgB {
		t.Fatalf("expected initial active org %s, got %s", f.orgB, sessB.ActiveOrganizationID)
	}

	// User B tries to switch to A's org -> 403 and DB untouched
	res, _ = controlRequest(t, f, http.MethodPost, "/api/auth/organization/set-active", sessB.Token, fmt.Sprintf(`{"organizationId":%q}`, f.orgA))
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("non-member org switch must return 403, got %d", res.StatusCode)
	}
	var dbOrg string
	if err := f.auth.db.QueryRowContext(ctx, `SELECT active_organization_id FROM auth_sessions WHERE token=?`, sessB.Token).Scan(&dbOrg); err != nil {
		t.Fatal(err)
	}
	if dbOrg != f.orgB {
		t.Fatalf("DB active_organization_id changed to %s, want %s", dbOrg, f.orgB)
	}

	// User B switching to own org succeeds
	res, _ = controlRequest(t, f, http.MethodPost, "/api/auth/organization/set-active", sessB.Token, fmt.Sprintf(`{"organizationId":%q}`, f.orgB))
	if res.StatusCode != http.StatusOK {
		t.Fatalf("member org switch must return 200, got %d", res.StatusCode)
	}
}

func TestSessionByTokenAndListMembersIsolateCrossOrg(t *testing.T) {
	f := newIsolationFixture(t)
	ctx := context.Background()

	sessB, err := f.auth.CreateSession(ctx, f.userB.ID, "127.0.0.1", "test")
	if err != nil {
		t.Fatal(err)
	}
	// Simulate tampered DB state where B's active_organization_id points at A's org.
	if _, err := f.auth.db.ExecContext(ctx, `UPDATE auth_sessions SET active_organization_id=? WHERE token=?`, f.orgA, sessB.Token); err != nil {
		t.Fatal(err)
	}

	loaded, err := f.auth.SessionByToken(ctx, sessB.Token)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.ActiveOrganizationID != f.orgB {
		t.Fatalf("SessionByToken must fall back to user's own org %s, got %s", f.orgB, loaded.ActiveOrganizationID)
	}

	// HTTP tRPC calls must not expose A's email or host.
	_, orgRes := callTRPCJSON(t, f, http.MethodGet, "organization.listMembers", sessB.Token, nil)
	orgRaw, _ := json.Marshal(orgRes)
	if strings.Contains(string(orgRaw), f.userA.Email) {
		t.Fatalf("organization.listMembers leaked user A email: %s", orgRaw)
	}
	_, hostRes := callTRPCJSON(t, f, http.MethodGet, "host.listMembers", sessB.Token, nil)
	hostRaw, _ := json.Marshal(hostRes)
	if strings.Contains(string(hostRaw), "machine-a") || strings.Contains(string(hostRaw), f.userA.ID) {
		t.Fatalf("host.listMembers leaked user A host: %s", hostRaw)
	}

	// Direct dispatch with forged active org must also fail membership check.
	forged := &Session{
		ID:                   sessB.ID,
		Token:                sessB.Token,
		UserID:               f.userB.ID,
		ActiveOrganizationID: f.orgA,
		OrganizationIDs:      []string{f.orgB},
	}
	req := httptest.NewRequest(http.MethodGet, "/api/trpc/organization.listMembers", nil)
	if _, err := f.control.dispatchTRPC(req, "organization.listMembers", nil, forged, f.userB); err == nil {
		t.Fatalf("organization.listMembers must reject non-member active organization")
	}
	if _, err := f.control.dispatchTRPC(req, "host.listMembers", nil, forged, f.userB); err == nil {
		t.Fatalf("host.listMembers must reject non-member active organization")
	}
}

func TestDesktopTRPCFiveNewProcedures(t *testing.T) {
	f := newIsolationFixture(t)
	ctx := context.Background()

	// host.rename: non-owner B rejected
	_, env := callTRPCJSON(t, f, http.MethodPost, "host.rename", f.jwtB, map[string]any{"hostId": "machine-a", "name": "evil"})
	if env["error"] == nil {
		t.Fatalf("non-owner host.rename must fail: %v", env)
	}

	// host.rename: owner A succeeds (hostId is machineId)
	_, env = callTRPCJSON(t, f, http.MethodPost, "host.rename", f.jwtA, map[string]any{"hostId": "machine-a", "name": "  A Renamed PC  "})
	if env["error"] != nil {
		t.Fatalf("owner host.rename failed: %v", env)
	}
	var hostName string
	if err := f.auth.db.QueryRowContext(ctx, `SELECT name FROM hosts WHERE organization_id=? AND machine_id=?`, f.orgA, "machine-a").Scan(&hostName); err != nil {
		t.Fatal(err)
	}
	if hostName != "A Renamed PC" {
		t.Fatalf("expected trimmed host name, got %q", hostName)
	}

	// user.updateProfile
	_, env = callTRPCJSON(t, f, http.MethodPost, "user.updateProfile", f.jwtA, map[string]any{"name": "Alice Updated"})
	if env["error"] != nil {
		t.Fatalf("user.updateProfile failed: %v", env)
	}
	updatedUser, err := f.auth.UserByID(ctx, f.userA.ID)
	if err != nil || updatedUser.Name != "Alice Updated" {
		t.Fatalf("user name not updated: user=%+v err=%v", updatedUser, err)
	}

	// user.updateLocale: valid, null, and invalid
	_, env = callTRPCJSON(t, f, http.MethodPost, "user.updateLocale", f.jwtA, map[string]any{"locale": "zh-CN"})
	if env["error"] != nil {
		t.Fatalf("user.updateLocale valid failed: %v", env)
	}
	_, env = callTRPCJSON(t, f, http.MethodPost, "user.updateLocale", f.jwtA, map[string]any{"locale": "bad locale!"})
	if env["error"] == nil {
		t.Fatalf("user.updateLocale invalid must fail: %v", env)
	}
	_, env = callTRPCJSON(t, f, http.MethodPost, "user.updateLocale", f.jwtA, map[string]any{"locale": nil})
	if env["error"] != nil {
		t.Fatalf("user.updateLocale null failed: %v", env)
	}

	// user.uploadAvatar in local mode: valid PNG accepted, SVG rejected, oversize rejected
	tinyPNG := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
		0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
		0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
		0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
	}
	_, env = callTRPCJSON(t, f, http.MethodPost, "user.uploadAvatar", f.jwtA, map[string]any{
		"fileData": "data:image/png;base64," + base64.StdEncoding.EncodeToString(tinyPNG),
		"fileName": "avatar.png",
		"mimeType": "image/png",
	})
	if env["error"] != nil {
		t.Fatalf("user.uploadAvatar valid PNG failed: %v", env)
	}
	_, env = callTRPCJSON(t, f, http.MethodPost, "user.uploadAvatar", f.jwtA, map[string]any{
		"fileData": "data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString([]byte(`<svg onload="alert(1)"/>`)),
		"fileName": "avatar.svg",
		"mimeType": "image/svg+xml",
	})
	if env["error"] == nil {
		t.Fatalf("user.uploadAvatar SVG must be rejected: %v", env)
	}
	oversize := bytes.Repeat([]byte{0x89, 0x50, 0x4e, 0x47}, 600_000)
	_, env = callTRPCJSON(t, f, http.MethodPost, "user.uploadAvatar", f.jwtA, map[string]any{
		"fileData": "data:image/png;base64," + base64.StdEncoding.EncodeToString(oversize),
		"fileName": "big.png",
		"mimeType": "image/png",
	})
	if env["error"] == nil {
		t.Fatalf("user.uploadAvatar oversize must be rejected: %v", env)
	}

	// user.uploadAvatar in cloud mode: rejected with 403
	prevMode := f.control.mode
	f.control.mode = ModeCloud
	_, env = callTRPCJSON(t, f, http.MethodPost, "user.uploadAvatar", f.jwtA, map[string]any{
		"fileData": "data:image/png;base64," + base64.StdEncoding.EncodeToString(tinyPNG),
		"fileName": "avatar.png",
		"mimeType": "image/png",
	})
	f.control.mode = prevMode
	if env["error"] == nil {
		t.Fatalf("user.uploadAvatar in cloud mode must be rejected: %v", env)
	}

	// host.delete: non-owner B rejected
	_, env = callTRPCJSON(t, f, http.MethodPost, "host.delete", f.jwtB, map[string]any{"hostId": "machine-a"})
	if env["error"] == nil {
		t.Fatalf("non-owner host.delete must fail: %v", env)
	}

	// Register a fake connected host to verify host.delete disconnects it.
	fakeChatHost(t, ctx, f.control, f.server.URL, f.hostID, f.jwtA)
	if !f.control.IsRelayHostOnline(f.orgA, "machine-a") {
		t.Fatal("expected host online before delete")
	}
	_, env = callTRPCJSON(t, f, http.MethodPost, "host.delete", f.jwtA, map[string]any{"hostId": "machine-a"})
	if env["error"] != nil {
		t.Fatalf("owner host.delete failed: %v", env)
	}
	if f.control.IsRelayHostOnline(f.orgA, "machine-a") {
		t.Fatalf("expected host disconnected after delete")
	}
	var hostCount int
	if err := f.auth.db.QueryRowContext(ctx, `SELECT count(1) FROM hosts WHERE organization_id=? AND machine_id=?`, f.orgA, "machine-a").Scan(&hostCount); err != nil {
		t.Fatal(err)
	}
	if hostCount != 0 {
		t.Fatalf("expected host deleted, count=%d", hostCount)
	}
}

func TestWSTicketSingleUseUserBoundAndStripped(t *testing.T) {
	f := newIsolationFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// Unauthenticated request rejected
	res, _ := controlRequest(t, f, http.MethodPost, "/api/auth/ws-ticket", "bad-token", "")
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("invalid session ws-ticket must return 401, got %d", res.StatusCode)
	}

	requestTicket := func(token string) string {
		t.Helper()
		res, data := controlRequest(t, f, http.MethodPost, "/api/auth/ws-ticket", token, "")
		if res.StatusCode != http.StatusOK {
			t.Fatalf("ws-ticket status=%d body=%s", res.StatusCode, data)
		}
		var out struct {
			Ticket    string `json:"ticket"`
			ExpiresAt string `json:"expiresAt"`
		}
		if err := json.Unmarshal(data, &out); err != nil || out.Ticket == "" {
			t.Fatalf("invalid ws-ticket payload: %s", data)
		}
		return out.Ticket
	}

	// /v2/user/events accepts ticket once, rejects second use with 401
	t1 := requestTicket(f.jwtA)
	wsURL := "ws" + strings.TrimPrefix(f.server.URL, "http") + "/v2/user/events?ticket=" + url.QueryEscape(t1)
	conn, resp, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("first ws-ticket connect failed: err=%v resp=%v", err, resp)
	}
	_ = conn.Close(websocket.StatusNormalClosure, "done")

	_, resp2, err2 := websocket.Dial(ctx, wsURL, nil)
	if err2 == nil || resp2 == nil || resp2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("reused ws-ticket must return 401, got err=%v resp=%v", err2, resp2)
	}

	// Legacy ?token= still works for desktop
	legacyURL := "ws" + strings.TrimPrefix(f.server.URL, "http") + "/v2/user/events?token=" + url.QueryEscape(f.jwtA)
	lconn, _, err := websocket.Dial(ctx, legacyURL, nil)
	if err != nil {
		t.Fatalf("legacy ?token= ws connect must keep working: %v", err)
	}
	_ = lconn.Close(websocket.StatusNormalClosure, "done")

	// /hosts/{hostId}/... accepts ticket once, strips ticket query before forwarding to host, rejects second use with 401
	forwardedQuery := make(chan string, 1)
	hostWS := "ws" + strings.TrimPrefix(f.server.URL, "http") + "/v2/control?hostId=" + url.QueryEscape(f.hostID) + "&token=" + url.QueryEscape(f.jwtA)
	hostConn, _, err := websocket.Dial(ctx, hostWS, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer hostConn.Close(websocket.StatusNormalClosure, "done")
	go func() {
		for {
			_, data, err := hostConn.Read(ctx)
			if err != nil {
				return
			}
			var msg struct {
				Type   string `json:"type"`
				Ticket string `json:"ticket"`
				Kind   string `json:"kind"`
				Query  string `json:"query"`
			}
			if json.Unmarshal(data, &msg) != nil || msg.Type != "stream:dial" {
				continue
			}
			select {
			case forwardedQuery <- msg.Query:
			default:
			}
			go func(dialTicket string) {
				dialURL := "ws" + strings.TrimPrefix(f.server.URL, "http") + "/v2/dial?ticket=" + url.QueryEscape(dialTicket) + "&hostId=" + url.QueryEscape(f.hostID) + "&token=" + url.QueryEscape(f.jwtA)
				dial, _, err := websocket.Dial(ctx, dialURL, nil)
				if err != nil {
					return
				}
				defer dial.Close(websocket.StatusNormalClosure, "done")
				_, _, _ = dial.Read(ctx)
			}(msg.Ticket)
		}
	}()
	deadline := time.Now().Add(5 * time.Second)
	for !f.control.IsRelayHostOnline(f.orgA, "machine-a") {
		if time.Now().After(deadline) {
			t.Fatal("host never online")
		}
		time.Sleep(10 * time.Millisecond)
	}

	t2 := requestTicket(f.jwtA)
	streamURL := "ws" + strings.TrimPrefix(f.server.URL, "http") + "/hosts/" + f.hostID + "/chat-v3/sessions/s1/stream?deltas=text&ticket=" + url.QueryEscape(t2)
	sconn, sresp, err := websocket.Dial(ctx, streamURL, nil)
	if err != nil {
		t.Fatalf("first relay ticket connect failed: err=%v resp=%v", err, sresp)
	}
	_ = sconn.Close(websocket.StatusNormalClosure, "done")

	select {
	case q := <-forwardedQuery:
		if strings.Contains(q, "ticket=") || strings.Contains(q, t2) {
			t.Fatalf("ticket parameter must be stripped before forwarding to host, got query=%q", q)
		}
		if !strings.Contains(q, "deltas=text") {
			t.Fatalf("expected non-ticket query param preserved, got query=%q", q)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("host did not receive stream:dial")
	}

	_, sresp2, serr2 := websocket.Dial(ctx, streamURL, nil)
	if serr2 == nil || sresp2 == nil || sresp2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("reused relay ticket must return 401, got err=%v resp=%v", serr2, sresp2)
	}

	// Ticket bound to user B cannot connect to user A's host
	tB := requestTicket(f.jwtB)
	badURL := "ws" + strings.TrimPrefix(f.server.URL, "http") + "/hosts/" + f.hostID + "/chat-v3/sessions/s1/stream?ticket=" + url.QueryEscape(tB)
	_, bresp, berr := websocket.Dial(ctx, badURL, nil)
	if berr == nil || bresp == nil || bresp.StatusCode != http.StatusForbidden {
		t.Fatalf("user B ticket must not access user A host, got err=%v resp=%v", berr, bresp)
	}
	_ = io.Discard
}

func TestRelayHostsReturns403ForDeletedOrUnauthorizedHostAnd401ForInvalidToken(t *testing.T) {
	f := newIsolationFixture(t)
	ctx := context.Background()

	// Invalid token -> 401
	res, _ := controlRequest(t, f, http.MethodGet, "/hosts/"+f.hostID+"/api/health", "not-a-valid-jwt", "")
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("invalid token must return 401, got %d", res.StatusCode)
	}

	// Valid user B accessing user A's host -> 403
	res, _ = controlRequest(t, f, http.MethodGet, "/hosts/"+f.hostID+"/api/health", f.jwtB, "")
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("unauthorized user B with valid token must return 403, got %d", res.StatusCode)
	}

	// Valid user A accessing a deleted/non-existent host -> 403
	if err := f.auth.DeleteHost(ctx, f.orgA, "machine-a"); err != nil {
		t.Fatal(err)
	}
	res, _ = controlRequest(t, f, http.MethodGet, "/hosts/"+f.hostID+"/api/health", f.jwtA, "")
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("deleted host with valid token must return 403, got %d", res.StatusCode)
	}

	// Valid ticket for user A accessing deleted host -> 403
	tres, tdata := controlRequest(t, f, http.MethodPost, "/api/auth/ws-ticket", f.jwtA, "")
	if tres.StatusCode != http.StatusOK {
		t.Fatalf("ws-ticket failed: %d %s", tres.StatusCode, tdata)
	}
	var ticketOut struct {
		Ticket string `json:"ticket"`
	}
	_ = json.Unmarshal(tdata, &ticketOut)
	wsURL := "ws" + strings.TrimPrefix(f.server.URL, "http") + "/hosts/" + f.hostID + "/chat-v3/sessions/s1/stream?ticket=" + url.QueryEscape(ticketOut.Ticket)
	_, wresp, werr := websocket.Dial(ctx, wsURL, nil)
	if werr == nil || wresp == nil || wresp.StatusCode != http.StatusForbidden {
		t.Fatalf("valid ticket for deleted host must return 403, got err=%v resp=%v", werr, wresp)
	}
}

func TestCodexACPInstallHintUsesOfficialPackage(t *testing.T) {
	statuses := supervisor.ScanAgents(context.Background())
	for _, st := range statuses {
		if st.ID != "codex" {
			continue
		}
		if st.UnavailableReason != "" && strings.Contains(st.UnavailableReason, "npm i -g codex-acp") {
			t.Fatalf("codex install hint still points at third-party package: %q", st.UnavailableReason)
		}
		return
	}
	t.Fatal("codex preset missing")
}

func TestBotModelRequestHeaderAndIdleTimeoutAndQueueContinues(t *testing.T) {
	prevHeader := botModelHeaderTimeout
	prevIdle := botModelIdleTimeout
	botModelHeaderTimeout = 150 * time.Millisecond
	botModelIdleTimeout = 150 * time.Millisecond
	t.Cleanup(func() {
		botModelHeaderTimeout = prevHeader
		botModelIdleTimeout = prevIdle
	})

	var calls atomic.Int32
	modelServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		switch n {
		case 1:
			// Hang before sending headers.
			select {
			case <-r.Context().Done():
			case <-time.After(3 * time.Second):
			}
		case 2:
			// Send SSE headers and one chunk, then stall silently.
			w.Header().Set("content-type", "text/event-stream")
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n")
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-time.After(3 * time.Second):
			}
		default:
			w.Header().Set("content-type", "text/event-stream")
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"queued ok\"}}]}\n\n")
			fmt.Fprint(w, "data: [DONE]\n\n")
		}
	}))
	defer modelServer.Close()

	writeTestProviders(t, modelServer.URL)
	ctx := context.Background()
	store, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	server := NewServerWithRelayURL(store, nil, "test", "http://control.test", "")
	user, _ := store.DefaultUser(ctx)
	orgID, _ := store.FirstOrganization(ctx, user.ID)
	agents, err := store.ListAgents(ctx, user.ID, orgID)
	if err != nil {
		t.Fatal(err)
	}
	opened, err := store.ensureDirectMessage(ctx, user.ID, agents[0]["id"].(string))
	if err != nil {
		t.Fatal(err)
	}
	sessionID := opened["sessionId"].(string)

	// 1st turn hits header timeout; 2nd queued turn hits idle timeout; 3rd queued turn succeeds.
	r1, err := server.promptAgentSession(ctx, user.ID, sessionID, "p-header", "first")
	if err != nil {
		t.Fatal(err)
	}
	r2, err := server.promptAgentSession(ctx, user.ID, sessionID, "p-idle", "second")
	if err != nil {
		t.Fatal(err)
	}
	r3, err := server.promptAgentSession(ctx, user.ID, sessionID, "p-ok", "third")
	if err != nil {
		t.Fatal(err)
	}

	waitTurnStatus(t, server, r1["turnId"].(string), "failed")
	waitTurnStatus(t, server, r2["turnId"].(string), "failed")
	waitTurnStatus(t, server, r3["turnId"].(string), "completed")

	var err1, err2, body3 string
	_ = store.db.QueryRow(`SELECT COALESCE(error,'') FROM agent_turns WHERE id=?`, r1["turnId"]).Scan(&err1)
	_ = store.db.QueryRow(`SELECT COALESCE(error,'') FROM agent_turns WHERE id=?`, r2["turnId"]).Scan(&err2)
	_ = store.db.QueryRow(`SELECT body FROM channel_messages WHERE id=?`, r3["messageId"]).Scan(&body3)
	if !strings.Contains(err1, "响应头") {
		t.Fatalf("expected clear header timeout reason, got %q", err1)
	}
	if !strings.Contains(err2, "未收到新数据") {
		t.Fatalf("expected clear idle timeout reason, got %q", err2)
	}
	if !strings.Contains(body3, "queued ok") {
		t.Fatalf("expected queued turn to complete, got body=%q", body3)
	}
}

func TestHostWorkspaceDMApprovalTimeoutCancelsAndContinues(t *testing.T) {
	prev := hostDMApprovalTimeout
	hostDMApprovalTimeout = 150 * time.Millisecond
	t.Cleanup(func() { hostDMApprovalTimeout = prev })

	httpServer, control, key, auth, ownerID := relayAccessFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	orgs, err := auth.OrganizationsForUser(ctx, ownerID)
	if err != nil || len(orgs) == 0 {
		t.Fatalf("owner needs org: %v", err)
	}
	orgID := orgs[0].ID
	const machineID = "host-approval-timeout"
	if _, _, err := auth.EnsureHost(ctx, HostRegistration{OrganizationID: orgID, MachineID: machineID, Name: "Approval Host"}, ownerID); err != nil {
		t.Fatal(err)
	}
	hostID := orgID + ":" + machineID
	jwt := mintControlJWT(t, key, "http://control.test", ownerID, []string{orgID})

	cancelledApproval := make(chan string, 1)
	wsServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "respondToApproval") {
			data, _ := io.ReadAll(r.Body)
			select {
			case cancelledApproval <- string(data):
			default:
			}
			writeJSON(w, 200, map[string]any{"result": map[string]any{"data": map[string]any{"json": map[string]any{"ok": true}}}})
			return
		}
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer conn.Close(websocket.StatusNormalClosure, "done")
		// Emit a pending approval item for turn t-wait and stay silent forever.
		_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"v":1,"sessionId":"s-dm","cursor":{"epoch":"e1","seq":1},"event":{"type":"item","turnId":"t-wait","item":{"id":"ap-1","kind":"approval_request","title":"Run dangerous cmd","status":"pending"}}}`))
		<-r.Context().Done()
	}))
	defer wsServer.Close()

	control.relayURL = wsServer.URL
	wsURL := "ws" + strings.TrimPrefix(wsServer.URL, "http") + "/stream"
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "done")

	collection := newHostTurnCollection("u-1")
	collection.autoRejectApprovals = false
	collection.promptTurnID = "t-wait"
	collection.turnStatus = "running"

	client := control.newHostAgentClient(orgID, machineID, ownerID)
	_ = hostID
	_ = httpServer
	_ = jwt
	start := time.Now()
	_, consumeErr := consumeHostTurnStream(ctx, conn, client, "s-dm", collection, nil)
	elapsed := time.Since(start)
	if consumeErr == nil {
		t.Fatal("expected DM approval timeout error, got nil")
	}
	if !strings.Contains(consumeErr.Error(), "私聊审批超时") {
		t.Fatalf("expected clear DM approval timeout message, got %q", consumeErr.Error())
	}
	if elapsed > 3*time.Second {
		t.Fatalf("approval timeout took too long: %v", elapsed)
	}
	select {
	case payload := <-cancelledApproval:
		if !strings.Contains(payload, `"type":"cancel"`) || !strings.Contains(payload, `"approvalId":"ap-1"`) {
			t.Fatalf("unexpected cancel approval payload: %s", payload)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("expected pending approval to be cancelled on timeout")
	}
}
