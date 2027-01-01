package control

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"yanhuo-remote-v2/internal/hostguard"
)

// registerDiagnosticsRouteForTest wires the exact route line the lead adds to
// server.go. Once server.go registers it in routes(), the duplicate
// registration panics inside ServeMux, which the recover absorbs — keeping the
// test correct both before and after integration.
func registerDiagnosticsRouteForTest(control *Server) {
	defer func() { _ = recover() }()
	control.mux.HandleFunc("GET /api/mobile/hosts/{hostId}/diagnostics", control.handleHostDiagnostics)
}

func diagnosticsRequest(t *testing.T, serverURL, hostID, token string) (int, map[string]any, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, serverURL+"/api/mobile/hosts/"+url.PathEscape(hostID)+"/diagnostics", nil)
	if err != nil {
		t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	var decoded map[string]any
	if len(body) > 0 {
		_ = json.Unmarshal(body, &decoded)
	}
	return res.StatusCode, decoded, string(body)
}

// sessionTokenForUser mints a better-auth style session token via the auth
// store so the diagnostics endpoint exercises the real session path.
func sessionTokenForUser(t *testing.T, auth *AuthStore, userID string) string {
	t.Helper()
	sess, err := auth.CreateSession(context.Background(), userID, "127.0.0.1", "go-test")
	if err != nil {
		t.Fatal(err)
	}
	return sess.Token
}

func TestHostDiagnosticsAuthAndCrossTenant404(t *testing.T) {
	httpServer, control, key, auth, ownerID := relayAccessFixture(t)
	registerDiagnosticsRouteForTest(control)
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
	const machineID = "machine-diag"
	if _, _, err := auth.EnsureHost(ctx, HostRegistration{OrganizationID: orgID, MachineID: machineID, Name: "tester"}, ownerID); err != nil {
		t.Fatal(err)
	}
	hostID := orgID + ":" + machineID

	ownerToken := sessionTokenForUser(t, auth, ownerID)

	// Unauthenticated callers get 401.
	if status, _, _ := diagnosticsRequest(t, httpServer.URL, hostID, ""); status != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status=%d want 401", status)
	}

	// A user in a different organization (cross-tenant) gets 404, never 403:
	// the endpoint must not confirm the host exists.
	outsider, err := auth.CreateUser(ctx, "diag-outsider@example.com", "password-1", "Outsider")
	if err != nil {
		t.Fatal(err)
	}
	outsiderToken := sessionTokenForUser(t, auth, outsider.ID)
	if status, body, _ := diagnosticsRequest(t, httpServer.URL, hostID, outsiderToken); status != http.StatusNotFound {
		t.Fatalf("cross-tenant status=%d want 404 (anti-enumeration): %v", status, body)
	}

	// An organization member WITHOUT host access also gets 404.
	member, err := auth.CreateUser(ctx, "diag-member@example.com", "password-1", "Member")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UnixMilli()
	if _, err := auth.db.ExecContext(ctx,
		`INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`,
		orgID, member.ID, "member", now); err != nil {
		t.Fatal(err)
	}
	memberToken := sessionTokenForUser(t, auth, member.ID)
	if status, body, _ := diagnosticsRequest(t, httpServer.URL, hostID, memberToken); status != http.StatusNotFound {
		t.Fatalf("member-without-host-access status=%d want 404: %v", status, body)
	}

	// A nonexistent host in the caller's own org is also 404.
	if status, _, _ := diagnosticsRequest(t, httpServer.URL, orgID+":no-such-machine", ownerToken); status != http.StatusNotFound {
		t.Fatalf("nonexistent host status=%d want 404", status)
	}

	// A jwt-style caller (control JWT rather than session token) also passes,
	// because diagnostics rides the same session() resolution as the mobile app.
	jwt := mintControlJWT(t, key, "http://control.test", ownerID, []string{orgID})
	if status, _, _ := diagnosticsRequest(t, httpServer.URL, hostID, jwt); status != http.StatusOK {
		t.Fatalf("owner jwt status=%d want 200", status)
	}

	// The owner with access gets 200 and a well-formed payload.
	status, body, raw := diagnosticsRequest(t, httpServer.URL, hostID, ownerToken)
	if status != http.StatusOK {
		t.Fatalf("owner status=%d want 200: %s", status, raw)
	}
	if body["hostId"] != hostID {
		t.Errorf("hostId=%v want %s", body["hostId"], hostID)
	}
	if _, ok := body["online"].(bool); !ok {
		t.Errorf("online missing or not boolean: %v", body)
	}
	if _, ok := body["metrics"].(map[string]any); !ok {
		t.Errorf("metrics missing: %v", body)
	}
	if _, ok := body["recentConnections"]; !ok {
		t.Errorf("recentConnections missing: %v", body)
	}
	// The response must never leak credentials: scan the raw body for the
	// owner token, the jwt and obvious secret field names.
	for _, leaked := range []string{ownerToken, jwt} {
		if strings.Contains(raw, leaked) {
			t.Errorf("diagnostics response leaks a credential: %s", raw)
		}
	}
	lower := strings.ToLower(raw)
	for _, field := range []string{`"token"`, `"secret"`, `"jwt"`, `"password"`} {
		if strings.Contains(lower, field) {
			t.Errorf("diagnostics response contains sensitive field %s: %s", field, raw)
		}
	}
}

func TestHostDiagnosticsReflectsLiveRelayState(t *testing.T) {
	serverURL, control, hostID, jwt := relayMBFixture(t, "machine-diag-live")
	registerDiagnosticsRouteForTest(control)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	harness := newRelayHostHarness(t, serverURL, hostID, jwt)

	genA := harness.connect(ctx, "gen-diag")
	defer genA.conn.Close(websocket.StatusNormalClosure, "done")
	orgID, machineID, _ := strings.Cut(hostID, ":")
	waitForRelayHostOnline(t, control, orgID, machineID, true)

	// The diagnostics endpoint is session-based; mint a session for the
	// fixture's default user (the same subject the relay jwt carries).
	ownerToken := diagnosticsSessionTokenForFixture(t, control)

	stream := openEchoStream(t, ctx, serverURL, hostID, jwt, "diag-session")
	defer stream.Close(websocket.StatusNormalClosure, "done")

	status, body, raw := diagnosticsRequest(t, serverURL, hostID, ownerToken)
	if status != http.StatusOK {
		t.Fatalf("status=%d: %s", status, raw)
	}
	if body["online"] != true {
		t.Errorf("online=%v want true for a connected host", body["online"])
	}
	metrics, ok := body["metrics"].(map[string]any)
	if !ok {
		t.Fatalf("metrics missing: %s", raw)
	}
	if metrics["connectionsTotal"].(float64) < 1 {
		t.Errorf("connectionsTotal=%v want >=1", metrics["connectionsTotal"])
	}
	if metrics["activeStreams"].(float64) != 1 {
		t.Errorf("activeStreams=%v want exactly 1 while the echo stream is open", metrics["activeStreams"])
	}
	if body["activeStreams"].(float64) != 1 {
		t.Errorf("top-level activeStreams=%v want 1", body["activeStreams"])
	}
	if metrics["lastHandshakeStage"] != "active" {
		t.Errorf("lastHandshakeStage=%v want active", metrics["lastHandshakeStage"])
	}
	recent, ok := body["recentConnections"].([]any)
	if !ok || len(recent) == 0 {
		t.Fatalf("recentConnections empty: %s", raw)
	}
	first, ok := recent[0].(map[string]any)
	if !ok {
		t.Fatalf("recentConnections entries malformed: %s", raw)
	}
	if first["connId"] == "" || first["connectedAt"].(float64) == 0 {
		t.Errorf("recent connection entry missing connId/connectedAt: %v", first)
	}
	if first["instanceId"] != "gen-diag" {
		t.Errorf("instanceId=%v want gen-diag", first["instanceId"])
	}

	// After the stream closes, activeStreams returns to zero.
	_ = stream.Close(websocket.StatusNormalClosure, "done")
	waitForCondition(t, 2*time.Second, "activeStreams metric settles", func() bool {
		return control.RelayHostDiagnostics(hostID).Metrics.ActiveStreams == 0
	})
}

// diagnosticsSessionTokenForFixture mints a session token for the default
// user of the control server's auth store.
func diagnosticsSessionTokenForFixture(t *testing.T, control *Server) string {
	t.Helper()
	user, err := control.auth.DefaultUser(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return sessionTokenForUser(t, control.auth, user.ID)
}

// --- guard integration ---

type guardTestProc struct {
	pid   int
	alive atomic.Bool
	done  chan struct{}
	once  sync.Once
}

func (p *guardTestProc) PID() int    { return p.pid }
func (p *guardTestProc) Wait() error { <-p.done; return nil }
func (p *guardTestProc) Kill() error { p.stop(); return nil }
func (p *guardTestProc) stop() {
	p.alive.Store(false)
	p.once.Do(func() { close(p.done) })
}

// startGuardForDiagnostics runs a real in-process hostguard supervising one
// fake host-service health endpoint, wiring the launch config/manifest the
// guard needs to adopt it.
func startGuardForDiagnostics(t *testing.T, home, orgID string) {
	t.Helper()
	secret := "guard-diag-secret"
	healthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+secret {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if r.URL.Path != "/trpc/health.check" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"result": map[string]any{"data": map[string]any{"json": map[string]any{
				"status": "ok", "pid": 4242, "runningSessions": 2, "awaitingApprovalSessions": 1,
			}}},
		})
	}))
	t.Cleanup(healthSrv.Close)
	var port int
	_, _ = fmt.Sscanf(healthSrv.Listener.Addr().String(), "127.0.0.1:%d", &port)

	dir := filepath.Join(home, "host", orgID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := hostguard.LaunchConfig{
		Version: 1, OrganizationID: orgID, Program: "fake", Script: "fake.js",
		Port: port, Secret: secret, Env: map[string]string{},
	}
	cfgData, _ := json.Marshal(cfg)
	if err := os.WriteFile(filepath.Join(dir, "launch.json"), cfgData, 0o600); err != nil {
		t.Fatal(err)
	}
	manifest := hostguard.Manifest{
		PID: 4242, Endpoint: fmt.Sprintf("http://127.0.0.1:%d", port),
		AuthToken: secret, StartedAt: time.Now().UnixMilli(), OrganizationID: orgID,
	}
	manifestData, _ := json.Marshal(manifest)
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), manifestData, 0o600); err != nil {
		t.Fatal(err)
	}

	proc := &guardTestProc{pid: 4242, done: make(chan struct{})}
	proc.alive.Store(true)
	g, err := hostguard.NewGuard(hostguard.Options{
		HomeDir:        home,
		HealthInterval: 50 * time.Millisecond,
		HealthTimeout:  500 * time.Millisecond,
		Spawner: func(cfg hostguard.LaunchConfig) (hostguard.ManagedProcess, error) {
			return proc, nil
		},
		IsAlive: func(pid int) bool { return pid == 4242 },
		Kill:    func(int) error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go func() { _ = g.Run(ctx) }()
	waitForCondition(t, 3*time.Second, "guard adopts the fake host-service", func() bool {
		org := g.Snapshot().Orgs[orgID]
		return org.State == "running"
	})
}

func TestHostDiagnosticsIncludesGuardSnapshotWhenAvailable(t *testing.T) {
	serverURL, control, hostID, jwt := relayMBFixture(t, "machine-diag-guard")
	registerDiagnosticsRouteForTest(control)
	_ = jwt
	orgID, _, _ := strings.Cut(hostID, ":")

	guardHome := t.TempDir()
	startGuardForDiagnostics(t, guardHome, orgID)
	t.Setenv("YH_CONTROLD_GUARD_HOME", guardHome)

	ownerToken := diagnosticsSessionTokenForFixture(t, control)
	status, body, raw := diagnosticsRequest(t, serverURL, hostID, ownerToken)
	if status != http.StatusOK {
		t.Fatalf("status=%d: %s", status, raw)
	}
	guard, ok := body["guard"].(map[string]any)
	if !ok {
		t.Fatalf("guard key missing despite a running guard: %s", raw)
	}
	org, ok := guard["org"].(map[string]any)
	if !ok {
		t.Fatalf("guard.org missing: %s", raw)
	}
	if org["state"] != "running" {
		t.Errorf("guard org state=%v want running", org["state"])
	}
	if org["runningSessions"].(float64) != 2 {
		t.Errorf("guard runningSessions=%v want 2", org["runningSessions"])
	}
	// The guard token from guard.json must never appear in the response.
	lower := strings.ToLower(raw)
	for _, field := range []string{`"token"`, `"secret"`, "guard-diag-secret"} {
		if strings.Contains(lower, field) {
			t.Errorf("guard diagnostics leak %s: %s", field, raw)
		}
	}
}

func TestHostDiagnosticsOmitsGuardWhenUnavailable(t *testing.T) {
	serverURL, control, hostID, _ := relayMBFixture(t, "machine-diag-noguard")
	registerDiagnosticsRouteForTest(control)
	// Point at an empty directory: no guard.json exists.
	t.Setenv("YH_CONTROLD_GUARD_HOME", t.TempDir())

	ownerToken := diagnosticsSessionTokenForFixture(t, control)
	status, body, raw := diagnosticsRequest(t, serverURL, hostID, ownerToken)
	if status != http.StatusOK {
		t.Fatalf("status=%d: %s", status, raw)
	}
	if _, present := body["guard"]; present {
		t.Fatalf("guard key must be omitted when no guard is available: %s", raw)
	}
}
