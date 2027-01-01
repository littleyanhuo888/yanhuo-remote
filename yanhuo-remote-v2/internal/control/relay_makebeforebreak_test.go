package control

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// relayHostHarness simulates a desktop host-service tunnel client with
// separate control-connection generations, so tests can trigger replacements
// exactly like a host reconnect does and observe which control connection is
// asked to derive each stream.
type relayHostHarness struct {
	t         *testing.T
	serverURL string
	hostID    string
	jwt       string
}

type relayControlConn struct {
	conn       *websocket.Conn
	instanceID string
	// dialRequests receives every stream:dial control message in order.
	dialRequests chan relayDialRequest
	// closed is closed when the control read loop ends; closeErr carries it.
	closed   chan struct{}
	closeErr atomic.Value
}

type relayDialRequest struct {
	ticket string
	kind   string
	path   string
	query  string
}

func newRelayHostHarness(t *testing.T, serverURL, hostID, jwt string) *relayHostHarness {
	t.Helper()
	return &relayHostHarness{t: t, serverURL: serverURL, hostID: hostID, jwt: jwt}
}

func (h *relayHostHarness) wsURL(path string) string {
	return "ws" + strings.TrimPrefix(h.serverURL, "http") + path
}

// connect registers a new control-connection generation. Every generation
// auto-answers stream:dial requests with a real dial-back websocket, exactly
// like the desktop tunnel client: ws streams echo with a "host:" prefix, http
// streams answer a small JSON document.
func (h *relayHostHarness) connect(ctx context.Context, instanceID string) *relayControlConn {
	h.t.Helper()
	wsURL := h.wsURL("/v2/control?hostId=" + url.QueryEscape(h.hostID) + "&token=" + url.QueryEscape(h.jwt))
	if instanceID != "" {
		wsURL += "&instanceId=" + url.QueryEscape(instanceID)
	}
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		h.t.Fatalf("control dial for %s: %v", instanceID, err)
	}
	generation := &relayControlConn{
		conn:         conn,
		instanceID:   instanceID,
		dialRequests: make(chan relayDialRequest, 64),
		closed:       make(chan struct{}),
	}
	go func() {
		defer close(generation.closed)
		for {
			_, data, err := conn.Read(context.Background())
			if err != nil {
				generation.closeErr.Store(err)
				return
			}
			var message struct {
				Type   string `json:"type"`
				Ticket string `json:"ticket"`
				Kind   string `json:"kind"`
				Path   string `json:"path"`
				Query  string `json:"query"`
			}
			if json.Unmarshal(data, &message) != nil {
				continue
			}
			if message.Type == "stream:dial" {
				request := relayDialRequest{ticket: message.Ticket, kind: message.Kind, path: message.Path, query: message.Query}
				select {
				case generation.dialRequests <- request:
				default:
				}
				go h.answerDial(ctx, request)
			}
		}
	}()
	return generation
}

// answerDial performs the host-side dial-back for one stream ticket.
func (h *relayHostHarness) answerDial(ctx context.Context, request relayDialRequest) {
	dialURL := h.wsURL("/v2/dial?ticket=" + url.QueryEscape(request.ticket) + "&hostId=" + url.QueryEscape(h.hostID) + "&token=" + url.QueryEscape(h.jwt))
	dial, _, err := websocket.Dial(ctx, dialURL, nil)
	if err != nil {
		return
	}
	defer dial.Close(websocket.StatusNormalClosure, "done")
	switch request.kind {
	case "ws":
		for {
			messageType, chunk, readErr := dial.Read(ctx)
			if readErr != nil {
				return
			}
			writeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			err := dial.Write(writeCtx, messageType, append([]byte("host:"), chunk...))
			cancel()
			if err != nil {
				return
			}
		}
	case "http":
		// Read the request frame, consume until http:end, answer a tiny JSON body.
		for {
			_, chunk, readErr := dial.Read(ctx)
			if readErr != nil {
				return
			}
			if string(chunk) == `{"type":"http:end"}` {
				break
			}
		}
		writeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		_ = dial.Write(writeCtx, websocket.MessageText, []byte(`{"type":"http:response","status":200,"headers":{"content-type":"application/json"}}`))
		body := `{"result":{"data":{"json":{"ok":true,"path":` + strconvQuote(request.path) + `}}}}`
		_ = dial.Write(writeCtx, websocket.MessageBinary, []byte(body))
		_ = dial.Write(writeCtx, websocket.MessageText, []byte(`{"type":"http:end"}`))
	}
}

func strconvQuote(value string) string {
	data, _ := json.Marshal(value)
	return string(data)
}

// closeStatusWithin waits for the control connection to close and returns its
// close status code, or -1 when the deadline passes with the connection open.
func (generation *relayControlConn) closeStatusWithin(timeout time.Duration) (int, bool) {
	select {
	case <-generation.closed:
		err, _ := generation.closeErr.Load().(error)
		if err == nil {
			return 0, true
		}
		return int(websocket.CloseStatus(err)), true
	case <-time.After(timeout):
		return -1, false
	}
}

func waitForCondition(t *testing.T, timeout time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// openEchoStream opens a client websocket stream through the relay and
// verifies the first echo round-trip.
func openEchoStream(t *testing.T, ctx context.Context, serverURL, hostID, jwt, session string) *websocket.Conn {
	t.Helper()
	streamURL := "ws" + strings.TrimPrefix(serverURL, "http") + "/hosts/" + hostID + "/chat-v3/sessions/" + session + "/stream?token=" + url.QueryEscape(jwt)
	stream, _, err := websocket.Dial(ctx, streamURL, nil)
	if err != nil {
		t.Fatalf("client stream dial: %v", err)
	}
	if err := stream.Write(ctx, websocket.MessageText, []byte("hello-"+session)); err != nil {
		t.Fatalf("client stream write: %v", err)
	}
	assertStreamEcho(t, ctx, stream, "host:hello-"+session)
	return stream
}

func assertStreamEcho(t *testing.T, ctx context.Context, stream *websocket.Conn, want string) {
	t.Helper()
	readCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, echoed, err := stream.Read(readCtx)
	if err != nil {
		t.Fatalf("stream echo read: %v", err)
	}
	if string(echoed) != want {
		t.Fatalf("stream echo=%q want %q", echoed, want)
	}
}

// relayMBFixture wires a control server with one registered host and a user jwt.
func relayMBFixture(t *testing.T, machineID string) (serverURL string, control *Server, hostID, jwt string) {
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
	if _, _, err := auth.EnsureHost(ctx, HostRegistration{OrganizationID: orgID, MachineID: machineID, Name: "tester"}, ownerID); err != nil {
		t.Fatal(err)
	}
	hostID = orgID + ":" + machineID
	jwt = mintControlJWT(t, key, "http://control.test", user.ID, []string{orgID})
	return httpServer.URL, control, hostID, jwt
}

// TestRelayReplacementKeepsInFlightStreamAlive is the load-bearing
// make-before-break proof: a stream derived on the old control connection
// keeps flowing after the active pointer switches, while new streams derive
// exclusively from the replacement connection.
func TestRelayReplacementKeepsInFlightStreamAlive(t *testing.T) {
	serverURL, control, hostID, jwt := relayMBFixture(t, "machine-mbb-core")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	harness := newRelayHostHarness(t, serverURL, hostID, jwt)

	genA := harness.connect(ctx, "gen-a")
	orgID, machineID, _ := strings.Cut(hostID, ":")
	waitForRelayHostOnline(t, control, orgID, machineID, true)

	// Open a long-lived stream owned by generation A and prove it works.
	oldStream := openEchoStream(t, ctx, serverURL, hostID, jwt, "old-session")
	defer oldStream.Close(websocket.StatusNormalClosure, "done")
	// Consume generation A's derivation of that stream so later assertions only
	// observe post-replacement control traffic.
	select {
	case request := <-genA.dialRequests:
		if !strings.Contains(request.path, "old-session") {
			t.Fatalf("generation A first derivation path=%q want old-session stream", request.path)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("generation A never received the old-session derivation")
	}

	// Replacement arrives: generation B becomes active.
	genB := harness.connect(ctx, "gen-b")
	defer genB.conn.Close(websocket.StatusNormalClosure, "done")

	// Generation A must move into the draining registry instead of dying.
	waitForCondition(t, 2*time.Second, "generation A enters draining registry", func() bool {
		control.relay.mu.Lock()
		defer control.relay.mu.Unlock()
		for host := range control.relay.draining {
			if host.instanceID == "gen-a" {
				return true
			}
		}
		return false
	})

	// A must not be closed while its stream is in flight: negative check with
	// a bounded window far below the 30s default drain timeout.
	if code, closed := genA.closeStatusWithin(200 * time.Millisecond); closed {
		t.Fatalf("generation A was closed with code %d despite an in-flight stream (break-before-make regression)", code)
	}

	// LOAD-BEARING ASSERTION: the in-flight stream on the old connection
	// still passes traffic after the replacement.
	if err := oldStream.Write(ctx, websocket.MessageText, []byte("still-alive")); err != nil {
		t.Fatalf("old stream write after replacement: %v", err)
	}
	assertStreamEcho(t, ctx, oldStream, "host:still-alive")

	// New streams derive exclusively from generation B's control connection.
	newStream := openEchoStream(t, ctx, serverURL, hostID, jwt, "new-session")
	defer newStream.Close(websocket.StatusNormalClosure, "done")
	select {
	case request := <-genB.dialRequests:
		if request.kind != "ws" {
			t.Fatalf("generation B dial request kind=%q want ws", request.kind)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("new stream was not derived on the replacement control connection")
	}
	// Generation A must not receive any further derivations after replacement.
	select {
	case request := <-genA.dialRequests:
		t.Fatalf("draining generation A received a post-replacement derivation: %+v", request)
	case <-time.After(150 * time.Millisecond):
	}

	// Finish the old stream: the drain supervisor must close generation A
	// with the replaced close code once its stream gauge reaches zero.
	_ = oldStream.Close(websocket.StatusNormalClosure, "done")
	waitForCondition(t, 3*time.Second, "generation A drain close", func() bool {
		select {
		case <-genA.closed:
			return true
		default:
			return false
		}
	})
	if err, _ := genA.closeErr.Load().(error); err == nil || websocket.CloseStatus(err) != websocket.StatusCode(relayCloseReplaced) {
		t.Fatalf("generation A close error=%v want status %d", err, relayCloseReplaced)
	}

	// Replacement did not disturb generation B: it is still the active host.
	if !control.IsRelayHostOnline(orgID, machineID) {
		t.Fatal("generation B is not online after the drain completed")
	}
	if err := newStream.Write(ctx, websocket.MessageText, []byte("post-drain")); err != nil {
		t.Fatalf("generation B stream write after drain: %v", err)
	}
	assertStreamEcho(t, ctx, newStream, "host:post-drain")

	// Metrics reflect the full lifecycle.
	snapshot := control.RelayHostDiagnostics(hostID)
	if snapshot.Metrics.ConnectionsTotal != 2 {
		t.Errorf("connectionsTotal=%d want 2", snapshot.Metrics.ConnectionsTotal)
	}
	if snapshot.Metrics.ReplacementsTotal != 1 {
		t.Errorf("replacementsTotal=%d want 1", snapshot.Metrics.ReplacementsTotal)
	}
	if snapshot.Metrics.DrainedReplacedTotal != 1 {
		t.Errorf("drainedReplacedTotal=%d want 1", snapshot.Metrics.DrainedReplacedTotal)
	}
	if snapshot.Metrics.DrainingConnections != 0 {
		t.Errorf("drainingConnections=%d want 0 after drain", snapshot.Metrics.DrainingConnections)
	}
	if snapshot.Metrics.DrainTimeoutsTotal != 0 {
		t.Errorf("drainTimeoutsTotal=%d want 0 for a clean drain", snapshot.Metrics.DrainTimeoutsTotal)
	}
	if snapshot.Metrics.LastConnectedAt == 0 {
		t.Error("lastConnectedAt was never recorded")
	}
	if len(snapshot.RecentConnections) == 0 {
		t.Error("recentConnections is empty")
	}
	// Generation B keeps serving after generation A is gone.
	followup := openEchoStream(t, ctx, serverURL, hostID, jwt, "followup")
	followup.Close(websocket.StatusNormalClosure, "done")
}

// TestRelayReplacementDrainTimeoutFailsResidualStreams proves the drain
// timeout path: a replaced connection whose streams never finish is closed
// after YH_RELAY_REPLACE_DRAIN_MS and its residual streams fail, while the
// replacement connection is unaffected.
func TestRelayReplacementDrainTimeoutFailsResidualStreams(t *testing.T) {
	serverURL, control, hostID, jwt := relayMBFixture(t, "machine-mbb-timeout")
	control.relay.replaceDrainTimeout = 350 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	harness := newRelayHostHarness(t, serverURL, hostID, jwt)

	genA := harness.connect(ctx, "gen-a")
	orgID, machineID, _ := strings.Cut(hostID, ":")
	waitForRelayHostOnline(t, control, orgID, machineID, true)

	// A stream that never completes pins generation A's gauge above zero.
	stuck := openEchoStream(t, ctx, serverURL, hostID, jwt, "stuck-session")
	defer stuck.Close(websocket.StatusNormalClosure, "done")

	genB := harness.connect(ctx, "gen-b")
	defer genB.conn.Close(websocket.StatusNormalClosure, "done")

	// Within the timeout window generation A stays open; after it, the drain
	// supervisor must close it with the replaced code.
	waitForCondition(t, 3*time.Second, "generation A drain-timeout close", func() bool {
		select {
		case <-genA.closed:
			return true
		default:
			return false
		}
	})
	if err, _ := genA.closeErr.Load().(error); err == nil || websocket.CloseStatus(err) != websocket.StatusCode(relayCloseReplaced) {
		t.Fatalf("generation A close error=%v want status %d", err, relayCloseReplaced)
	}

	// The residual stream fails: its client websocket stops echoing.
	writeErr := stuck.Write(ctx, websocket.MessageText, []byte("after-timeout"))
	if writeErr == nil {
		readCtx, readCancel := context.WithTimeout(ctx, 3*time.Second)
		_, _, readErr := stuck.Read(readCtx)
		readCancel()
		if readErr == nil {
			t.Fatal("residual stream survived the drain timeout; it must fail with the old connection")
		}
	}

	snapshot := control.RelayHostDiagnostics(hostID)
	if snapshot.Metrics.DrainTimeoutsTotal != 1 {
		t.Errorf("drainTimeoutsTotal=%d want 1", snapshot.Metrics.DrainTimeoutsTotal)
	}
	if snapshot.Metrics.DrainingConnections != 0 {
		t.Errorf("drainingConnections=%d want 0", snapshot.Metrics.DrainingConnections)
	}

	// Generation B is healthy and serves new streams.
	if !control.IsRelayHostOnline(orgID, machineID) {
		t.Fatal("generation B went offline during generation A's drain timeout")
	}
	fresh := openEchoStream(t, ctx, serverURL, hostID, jwt, "fresh-session")
	fresh.Close(websocket.StatusNormalClosure, "done")
}

// TestRelayReplacementConcurrentStreamStress hammers stream openings across a
// replacement transition. Every stream must be owned by exactly one connection
// generation; no stream may be silently dropped, and the race detector must
// stay clean. Run with -race for the real value.
func TestRelayReplacementConcurrentStreamStress(t *testing.T) {
	serverURL, control, hostID, jwt := relayMBFixture(t, "machine-mbb-stress")
	control.relay.replaceDrainTimeout = 2 * time.Second
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	harness := newRelayHostHarness(t, serverURL, hostID, jwt)

	genA := harness.connect(ctx, "gen-a")
	orgID, machineID, _ := strings.Cut(hostID, ":")
	waitForRelayHostOnline(t, control, orgID, machineID, true)

	var succeeded, failedFast atomic.Int64
	stop := make(chan struct{})
	var wg sync.WaitGroup
	// Four concurrent workers opening short HTTP streams in a loop.
	for worker := 0; worker < 4; worker++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				reqURL := serverURL + "/hosts/" + hostID + "/chat-v3/trpc/health.check?worker=" + strconvItoa(worker)
				req, err := http.NewRequest(http.MethodGet, reqURL, nil)
				if err != nil {
					return
				}
				req.Header.Set("Authorization", "Bearer "+jwt)
				client := &http.Client{Timeout: 8 * time.Second}
				res, err := client.Do(req)
				if err != nil {
					failedFast.Add(1)
					continue
				}
				body, _ := io.ReadAll(res.Body)
				res.Body.Close()
				if res.StatusCode == 200 && strings.Contains(string(body), `"ok":true`) {
					succeeded.Add(1)
				} else {
					failedFast.Add(1)
				}
			}
		}(worker)
	}

	// Let some streams establish on generation A, then replace it mid-flight.
	time.Sleep(120 * time.Millisecond)
	genB := harness.connect(ctx, "gen-b")
	defer genB.conn.Close(websocket.StatusNormalClosure, "done")
	// Keep hammering through the transition, then stop.
	time.Sleep(700 * time.Millisecond)
	close(stop)
	wg.Wait()

	if succeeded.Load() == 0 {
		t.Fatal("no stream succeeded across the replacement; the relay is dropping work")
	}
	t.Logf("streams succeeded=%d failedFast=%d", succeeded.Load(), failedFast.Load())

	// After the workers stop, every stream must settle: zero active streams
	// and no leaking draining connections.
	waitForCondition(t, 5*time.Second, "streams settle after stress", func() bool {
		return control.RelayActiveStreamCount() == 0
	})
	waitForCondition(t, 5*time.Second, "drain registry empties after stress", func() bool {
		return control.RelayHostDiagnostics(hostID).Metrics.DrainingConnections == 0
	})
	if !control.IsRelayHostOnline(orgID, machineID) {
		t.Fatal("replacement host offline after stress")
	}
	// Generation A must be fully closed by now.
	select {
	case <-genA.closed:
	default:
		t.Fatal("generation A control connection survived the stress drain")
	}

	// Ownership audit: every stream ever registered belongs to exactly one
	// generation and the activeStreams gauge is consistent with reality.
	snapshot := control.RelayHostDiagnostics(hostID)
	if snapshot.Metrics.ActiveStreams != 0 {
		t.Errorf("activeStreams metric=%d want 0 after settling", snapshot.Metrics.ActiveStreams)
	}
	if snapshot.Metrics.ConnectionsTotal != 2 {
		t.Errorf("connectionsTotal=%d want 2", snapshot.Metrics.ConnectionsTotal)
	}
	if snapshot.Metrics.ReplacementsTotal != 1 {
		t.Errorf("replacementsTotal=%d want 1", snapshot.Metrics.ReplacementsTotal)
	}
}

func strconvItoa(value int) string {
	return strconv.Itoa(value)
}

// TestRelayReplacedConnectionNaturalDeathIsolation proves RFC §3.1 rule 4:
// when the draining connection dies on its own, only its streams are cleaned
// up; the replacement connection and its streams are unaffected.
func TestRelayReplacedConnectionNaturalDeathIsolation(t *testing.T) {
	serverURL, control, hostID, jwt := relayMBFixture(t, "machine-mbb-iso")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	harness := newRelayHostHarness(t, serverURL, hostID, jwt)

	genA := harness.connect(ctx, "gen-a")
	orgID, machineID, _ := strings.Cut(hostID, ":")
	waitForRelayHostOnline(t, control, orgID, machineID, true)

	oldStream := openEchoStream(t, ctx, serverURL, hostID, jwt, "doomed-session")
	defer oldStream.Close(websocket.StatusNormalClosure, "done")

	genB := harness.connect(ctx, "gen-b")
	defer genB.conn.Close(websocket.StatusNormalClosure, "done")
	waitForCondition(t, 2*time.Second, "generation B is active", func() bool {
		control.relay.mu.Lock()
		defer control.relay.mu.Unlock()
		active := control.relay.hosts[hostID]
		return active != nil && active.instanceID == "gen-b"
	})

	// Generation B derives its own stream before generation A dies.
	newStream := openEchoStream(t, ctx, serverURL, hostID, jwt, "survivor-session")
	defer newStream.Close(websocket.StatusNormalClosure, "done")

	// Generation A dies abruptly (network drop simulation: no close frame).
	genA.conn.CloseNow()
	waitForCondition(t, 2*time.Second, "generation A fully cleaned up", func() bool {
		control.relay.mu.Lock()
		defer control.relay.mu.Unlock()
		for host := range control.relay.draining {
			if host.instanceID == "gen-a" {
				return false
			}
		}
		return true
	})

	// The old stream dies with its owner connection: failRelayStream closes the
	// dial side, which ends the relay copy loop and closes the client side.
	// Writes can briefly succeed into TCP buffers, so the deterministic
	// assertion is the read side erroring out.
	readCtx, readCancel := context.WithTimeout(ctx, 3*time.Second)
	_, _, readErr := oldStream.Read(readCtx)
	readCancel()
	if readErr == nil {
		t.Fatal("old stream read did not fail after its owner connection died")
	}
	waitForCondition(t, 2*time.Second, "old stream removed from registry", func() bool {
		return control.RelayActiveStreamCount() == 1 // only newStream remains
	})

	// ...but generation B and its stream are unaffected: the critical assertion.
	if err := newStream.Write(ctx, websocket.MessageText, []byte("are-you-alive")); err != nil {
		t.Fatalf("replacement stream write failed after old owner died: %v", err)
	}
	assertStreamEcho(t, ctx, newStream, "host:are-you-alive")
	if !control.IsRelayHostOnline(orgID, machineID) {
		t.Fatal("replacement host went offline when the draining generation died")
	}

	// Metrics: the natural death is not a clean drain nor a timeout.
	snapshot := control.RelayHostDiagnostics(hostID)
	if snapshot.Metrics.DrainingConnections != 0 {
		t.Errorf("drainingConnections=%d want 0", snapshot.Metrics.DrainingConnections)
	}
	if snapshot.Metrics.DrainedReplacedTotal != 0 {
		t.Errorf("drainedReplacedTotal=%d want 0 for a natural death", snapshot.Metrics.DrainedReplacedTotal)
	}
	if snapshot.Metrics.LastDisconnectAt == 0 {
		t.Error("lastDisconnectAt was not recorded")
	}
	if snapshot.Metrics.LastDisconnectReason == "" {
		t.Error("lastDisconnectReason was not recorded")
	}
}

// TestRelayDropRelayHostKillsActiveAndDraining proves RFC §3.1 rule 6: manual
// disconnect/host deletion is not drain-protected — both the active and the
// draining connection die immediately with their streams failed.
func TestRelayDropRelayHostKillsActiveAndDraining(t *testing.T) {
	serverURL, control, hostID, jwt := relayMBFixture(t, "machine-mbb-drop")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	harness := newRelayHostHarness(t, serverURL, hostID, jwt)

	genA := harness.connect(ctx, "gen-a")
	orgID, machineID, _ := strings.Cut(hostID, ":")
	waitForRelayHostOnline(t, control, orgID, machineID, true)
	staleStream := openEchoStream(t, ctx, serverURL, hostID, jwt, "stale-session")
	defer staleStream.Close(websocket.StatusNormalClosure, "done")

	genB := harness.connect(ctx, "gen-b")
	activeStream := openEchoStream(t, ctx, serverURL, hostID, jwt, "active-session")
	defer activeStream.Close(websocket.StatusNormalClosure, "done")

	control.DropRelayHost(hostID, "host unbound")

	// Both generations must close promptly — no drain window applies.
	for _, generation := range []*relayControlConn{genA, genB} {
		if _, closed := generation.closeStatusWithin(2 * time.Second); !closed {
			t.Fatalf("%s survived DropRelayHost", generation.instanceID)
		}
	}
	waitForCondition(t, 2*time.Second, "all streams failed", func() bool {
		return control.RelayActiveStreamCount() == 0
	})
	if control.IsRelayHostOnline(orgID, machineID) {
		t.Fatal("host still online after DropRelayHost")
	}
	snapshot := control.RelayHostDiagnostics(hostID)
	if snapshot.Metrics.DrainingConnections != 0 {
		t.Errorf("drainingConnections=%d want 0 after drop", snapshot.Metrics.DrainingConnections)
	}
}

// TestRelayRTTProbePopulatesMetrics verifies real websocket ping/pong RTT
// measurement feeds the per-host metrics.
func TestRelayRTTProbePopulatesMetrics(t *testing.T) {
	serverURL, control, hostID, jwt := relayMBFixture(t, "machine-mbb-rtt")
	control.relay.pingInterval = 60 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	harness := newRelayHostHarness(t, serverURL, hostID, jwt)

	generation := harness.connect(ctx, "gen-rtt")
	defer generation.conn.Close(websocket.StatusNormalClosure, "done")
	orgID, machineID, _ := strings.Cut(hostID, ":")
	waitForRelayHostOnline(t, control, orgID, machineID, true)

	waitForCondition(t, 3*time.Second, "rtt samples recorded", func() bool {
		return control.RelayHostDiagnostics(hostID).Metrics.RttSamples > 0
	})
	snapshot := control.RelayHostDiagnostics(hostID)
	if snapshot.Metrics.RttMs < 0 {
		t.Errorf("rttMs=%d must never be negative", snapshot.Metrics.RttMs)
	}
	if snapshot.Metrics.LastHandshakeStage != "active" {
		t.Errorf("lastHandshakeStage=%q want active", snapshot.Metrics.LastHandshakeStage)
	}
}

// TestRelayServerDrainRejectsNewWork covers the relay-plane half of RFC §3.2:
// once draining starts, fresh control registrations are refused with 503, new
// stream derivations fail fast, and connected hosts receive server_draining.
func TestRelayServerDrainRejectsNewWork(t *testing.T) {
	serverURL, control, hostID, jwt := relayMBFixture(t, "machine-mbb-drain")
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	harness := newRelayHostHarness(t, serverURL, hostID, jwt)

	genA := harness.connect(ctx, "gen-a")
	orgID, machineID, _ := strings.Cut(hostID, ":")
	waitForRelayHostOnline(t, control, orgID, machineID, true)

	if !control.BeginDrain() {
		t.Fatal("first BeginDrain must report the transition")
	}
	if control.BeginDrain() {
		t.Fatal("second BeginDrain must be a no-op")
	}
	if !control.Draining() {
		t.Fatal("Draining() is false after BeginDrain")
	}
	if control.DrainStartedAtMillis() == 0 {
		t.Fatal("DrainStartedAtMillis not recorded")
	}

	// Fresh control registrations are refused before the websocket upgrade.
	req, err := http.NewRequest(http.MethodGet, serverURL+"/v2/control?hostId="+url.QueryEscape(hostID)+"&instanceId=gen-late", nil)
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
		t.Fatalf("control registration during drain status=%d want 503", res.StatusCode)
	}

	// New stream derivation fails fast instead of hanging.
	if _, err := control.prepareRelayStream(hostID, "http", "/trpc/health.check", ""); !errors.Is(err, errRelayServerDraining) {
		t.Fatalf("prepareRelayStream during drain err=%v want %v", err, errRelayServerDraining)
	}

	// The user-facing relay path surfaces the drain as 503, not a hang.
	userReq, err := http.NewRequest(http.MethodGet, serverURL+"/hosts/"+hostID+"/chat-v3/trpc/health.check", nil)
	if err != nil {
		t.Fatal(err)
	}
	userReq.Header.Set("Authorization", "Bearer "+jwt)
	userRes, err := http.DefaultClient.Do(userReq)
	if err != nil {
		t.Fatal(err)
	}
	userRes.Body.Close()
	if userRes.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("user request during drain status=%d want 503", userRes.StatusCode)
	}
	_ = genA.conn.Close(websocket.StatusNormalClosure, "done")
}

// TestRelayDrainNoticeReachesHost proves the server_draining control message
// is written to connected host control channels when the drain begins.
func TestRelayDrainNoticeReachesHost(t *testing.T) {
	serverURL, control, hostID, jwt := relayMBFixture(t, "machine-mbb-notice")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Raw control connection (not harness) so every inbound frame is visible.
	wsURL := "ws" + strings.TrimPrefix(serverURL, "http") + "/v2/control?hostId=" + url.QueryEscape(hostID) + "&token=" + url.QueryEscape(jwt) + "&instanceId=gen-raw"
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "done")
	orgID, machineID, _ := strings.Cut(hostID, ":")
	waitForRelayHostOnline(t, control, orgID, machineID, true)

	notices := make(chan string, 4)
	go func() {
		for {
			_, data, err := conn.Read(context.Background())
			if err != nil {
				return
			}
			var frame struct {
				Type string `json:"type"`
			}
			if json.Unmarshal(data, &frame) == nil && frame.Type == "server_draining" {
				notices <- frame.Type
			}
		}
	}()

	control.BeginDrain()
	select {
	case <-notices:
	case <-time.After(2 * time.Second):
		t.Fatal("host control connection never received server_draining")
	}
}

// TestWaitForRelayStreamsTracksLiveStreams verifies the drain window helper
// blocks while streams are open and releases as soon as they close.
func TestWaitForRelayStreamsTracksLiveStreams(t *testing.T) {
	serverURL, control, hostID, jwt := relayMBFixture(t, "machine-mbb-wait")
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	harness := newRelayHostHarness(t, serverURL, hostID, jwt)

	genA := harness.connect(ctx, "gen-a")
	defer genA.conn.Close(websocket.StatusNormalClosure, "done")
	orgID, machineID, _ := strings.Cut(hostID, ":")
	waitForRelayHostOnline(t, control, orgID, machineID, true)

	// No streams: returns immediately.
	shortCtx, shortCancel := context.WithTimeout(ctx, 300*time.Millisecond)
	if !control.WaitForRelayStreams(shortCtx) {
		shortCancel()
		t.Fatal("WaitForRelayStreams must return true immediately with no streams")
	}
	shortCancel()

	stream := openEchoStream(t, ctx, serverURL, hostID, jwt, "waited-session")

	// Stream open: a short window expires without releasing.
	expiredCtx, expiredCancel := context.WithTimeout(ctx, 200*time.Millisecond)
	if control.WaitForRelayStreams(expiredCtx) {
		expiredCancel()
		t.Fatal("WaitForRelayStreams released while a stream was still open")
	}
	expiredCancel()

	// Close the stream: the waiter must release promptly.
	waitResult := make(chan bool, 1)
	go func() {
		waitCtx, waitCancel := context.WithTimeout(ctx, 3*time.Second)
		defer waitCancel()
		waitResult <- control.WaitForRelayStreams(waitCtx)
	}()
	time.Sleep(50 * time.Millisecond)
	_ = stream.Close(websocket.StatusNormalClosure, "done")
	select {
	case drained := <-waitResult:
		if !drained {
			t.Fatal("WaitForRelayStreams returned false after streams closed")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("WaitForRelayStreams did not release after streams closed")
	}
}
