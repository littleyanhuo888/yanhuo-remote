package control

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
)

const (
	relayCloseBadRequest       = 4400
	relayCloseUnknownTicket    = 4404
	relayCloseStaleHost        = 4408
	relayCloseReplaced         = 4409
	relayCloseTunnelGone       = 4410
	relayCloseServerDraining   = 4412
	relayDialTimeout           = 35 * time.Second
	relayInstancedYieldAfter   = 45_000
	relayBodyChunkBytes        = 256 * 1024
	relayMessageReadLimitBytes = 4 * relayBodyChunkBytes
	relayBufferedHTTPBodyBytes = 64 * 1024 * 1024
	relayMaxHTTPBodyBytes      = 64 * 1024 * 1024

	defaultRelayReplaceDrainTimeout = 30 * time.Second
	defaultRelayPingInterval        = 20 * time.Second
	relayRecentConnectionsKept      = 12
)

var errRelayRequestBodyTooLarge = errors.New("request body too large")
var errRelayServerDraining = errors.New("server-draining")

// relayHostLifecycle is the make-before-break tunnel state machine:
// connecting -> authenticating -> ready -> active -> draining_replaced -> closed.
//
// The connecting/authenticating stages complete before the relayHost object is
// registered (during the HTTP upgrade); the object lifecycle starts at ready.
type relayHostLifecycle int32

const (
	relayStageConnecting relayHostLifecycle = iota
	relayStageAuthenticating
	relayStageReady
	relayStageActive
	relayStageDrainingReplaced
	relayStageClosed
)

func (stage relayHostLifecycle) String() string {
	switch stage {
	case relayStageConnecting:
		return "connecting"
	case relayStageAuthenticating:
		return "authenticating"
	case relayStageReady:
		return "ready"
	case relayStageActive:
		return "active"
	case relayStageDrainingReplaced:
		return "draining_replaced"
	case relayStageClosed:
		return "closed"
	}
	return "unknown"
}

type relayHost struct {
	conn       *websocket.Conn
	instanceID string
	writeMu    sync.Mutex
	lastSeen   atomic.Int64

	// hostID is the org:machine relay identity this connection serves.
	hostID string
	// connID uniquely identifies this control connection for metrics correlation.
	connID      string
	connectedAt int64
	// stage is the lifecycle state (atomic relayHostLifecycle).
	stage atomic.Int32
	// streamsActive counts streams owned by this connection that have not
	// failed/completed yet. Incremented under relay.mu in prepareRelayStream so
	// a replacement can never observe a false zero for in-flight derivations.
	streamsActive atomic.Int64
	// drainNotify is pinged (non-blocking) whenever streamsActive reaches zero;
	// the drain supervisor re-checks the gauge on every ping. Nil for hosts
	// constructed outside handleRelayControl (unit tests).
	drainNotify chan struct{}
	// dead is closed when the control read loop exits, in exactly one place
	// (the handleRelayControl defer). Nil for unit-test constructed hosts.
	dead chan struct{}
	// wasReplaced is set when this connection is superseded by a newer one; it
	// survives the stage transition to closed so disconnect metrics can
	// attribute the reason correctly.
	wasReplaced atomic.Bool
	// readErr is the terminal read-loop error, written and read only on the
	// handleRelayControl goroutine (the defer observes it after the loop).
	readErr error
}

func (host *relayHost) lifecycle() relayHostLifecycle {
	return relayHostLifecycle(host.stage.Load())
}

func (host *relayHost) setLifecycle(stage relayHostLifecycle) {
	host.stage.Store(int32(stage))
}

type relayStream struct {
	ticket  string
	hostID  string
	host    *relayHost
	kind    string
	path    string
	query   string
	ready   chan error
	done    chan struct{}
	dial    *websocket.Conn
	closeMu sync.Once
	// counted is true when the stream was registered through prepareRelayStream
	// and therefore incremented the owner/per-host stream gauges.
	counted bool
}

// relayHostMetrics is the diagnostics-facing per-host metric snapshot. Field
// names mirror the v3 RFC §3.1 contract exactly.
type relayHostMetrics struct {
	ConnectionsTotal        int64  `json:"connectionsTotal"`
	ReplacementsTotal       int64  `json:"replacementsTotal"`
	LastHandshakeStage      string `json:"lastHandshakeStage"`
	LastConnectedAt         int64  `json:"lastConnectedAt"`
	LastDisconnectAt        int64  `json:"lastDisconnectAt"`
	LastDisconnectReason    string `json:"lastDisconnectReason"`
	RttMs                   int64  `json:"rttMs"`
	RttSamples              int64  `json:"rttSamples"`
	ActiveStreams           int64  `json:"activeStreams"`
	DrainingConnections     int64  `json:"drainingConnections"`
	StreamOpenFailures      int64  `json:"streamOpenFailures"`
	DrainTimeoutsTotal      int64  `json:"drainTimeoutsTotal"`
	DrainedReplacedTotal    int64  `json:"drainedReplacedTotal"`
	ConnectionsRefusedDrain int64  `json:"connectionsRefusedDrain"`
}

// relayConnectionEvent is one entry of the recentConnections ring. Tokens and
// credentials are never recorded here.
type relayConnectionEvent struct {
	ConnID           string `json:"connId"`
	InstanceID       string `json:"instanceId,omitempty"`
	State            string `json:"state"`
	ConnectedAt      int64  `json:"connectedAt"`
	DisconnectedAt   int64  `json:"disconnectedAt,omitempty"`
	DisconnectReason string `json:"disconnectReason,omitempty"`
	Replaced         bool   `json:"replaced,omitempty"`
}

type relayHostMetricsEntry struct {
	metrics relayHostMetrics
	recent  []relayConnectionEvent
}

// relayMetricsStore is the lock-independent per-host metrics registry. It is
// never accessed while relay.mu is held: relay code collects facts under
// relay.mu, releases it, then updates the store, so there is no lock ordering
// between the two. The diagnostics API snapshots entries under the store lock
// only.
type relayMetricsStore struct {
	mu    sync.Mutex
	hosts map[string]*relayHostMetricsEntry
}

func newRelayMetricsStore() *relayMetricsStore {
	return &relayMetricsStore{hosts: make(map[string]*relayHostMetricsEntry)}
}

func (store *relayMetricsStore) entry(hostID string) *relayHostMetricsEntry {
	entry, ok := store.hosts[hostID]
	if !ok {
		entry = &relayHostMetricsEntry{}
		store.hosts[hostID] = entry
	}
	return entry
}

func (store *relayMetricsStore) noteHandshakeStage(hostID string, stage relayHostLifecycle) {
	store.mu.Lock()
	defer store.mu.Unlock()
	store.entry(hostID).metrics.LastHandshakeStage = stage.String()
}

func (store *relayMetricsStore) noteConnected(host *relayHost) {
	store.mu.Lock()
	defer store.mu.Unlock()
	entry := store.entry(host.hostID)
	entry.metrics.ConnectionsTotal++
	entry.metrics.LastConnectedAt = host.connectedAt
	entry.metrics.LastHandshakeStage = relayStageActive.String()
	entry.recent = append(entry.recent, relayConnectionEvent{
		ConnID: host.connID, InstanceID: host.instanceID,
		State: relayStageActive.String(), ConnectedAt: host.connectedAt,
	})
	if len(entry.recent) > relayRecentConnectionsKept {
		entry.recent = append([]relayConnectionEvent(nil), entry.recent[len(entry.recent)-relayRecentConnectionsKept:]...)
	}
}

func (store *relayMetricsStore) noteReplacement(hostID string) {
	store.mu.Lock()
	defer store.mu.Unlock()
	entry := store.entry(hostID)
	entry.metrics.ReplacementsTotal++
	entry.metrics.DrainingConnections++
}

// noteDrainingDecrement is called exactly once per draining connection by
// whoever wins the draining-registry removal (supervisor, read-loop defer or
// DropRelayHost), keeping the gauge accurate under every race interleaving.
func (store *relayMetricsStore) noteDrainingDecrement(hostID string) {
	store.mu.Lock()
	defer store.mu.Unlock()
	entry := store.entry(hostID)
	if entry.metrics.DrainingConnections > 0 {
		entry.metrics.DrainingConnections--
	}
}

func (store *relayMetricsStore) noteDrainedClean(hostID string) {
	store.mu.Lock()
	defer store.mu.Unlock()
	store.entry(hostID).metrics.DrainedReplacedTotal++
}

func (store *relayMetricsStore) noteDrainTimeout(hostID string) {
	store.mu.Lock()
	defer store.mu.Unlock()
	store.entry(hostID).metrics.DrainTimeoutsTotal++
}

// noteDisconnected completes the recent-connections ring entry matching connID.
func (store *relayMetricsStore) noteDisconnected(host *relayHost, reason string, replaced bool) {
	store.mu.Lock()
	defer store.mu.Unlock()
	entry := store.entry(host.hostID)
	now := time.Now().UnixMilli()
	entry.metrics.LastDisconnectAt = now
	entry.metrics.LastDisconnectReason = reason
	entry.metrics.LastHandshakeStage = relayStageClosed.String()
	for i := len(entry.recent) - 1; i >= 0; i-- {
		if entry.recent[i].ConnID == host.connID && entry.recent[i].DisconnectedAt == 0 {
			entry.recent[i].DisconnectedAt = now
			entry.recent[i].DisconnectReason = reason
			entry.recent[i].State = relayStageClosed.String()
			entry.recent[i].Replaced = replaced
			break
		}
	}
}

func (store *relayMetricsStore) noteRTT(hostID string, rtt time.Duration) {
	store.mu.Lock()
	defer store.mu.Unlock()
	entry := store.entry(hostID)
	entry.metrics.RttMs = rtt.Milliseconds()
	entry.metrics.RttSamples++
}

func (store *relayMetricsStore) noteStreamOpened(hostID string) {
	store.mu.Lock()
	defer store.mu.Unlock()
	store.entry(hostID).metrics.ActiveStreams++
}

func (store *relayMetricsStore) noteStreamClosed(hostID string) {
	store.mu.Lock()
	defer store.mu.Unlock()
	entry := store.entry(hostID)
	if entry.metrics.ActiveStreams > 0 {
		entry.metrics.ActiveStreams--
	}
}

func (store *relayMetricsStore) noteStreamOpenFailure(hostID string) {
	store.mu.Lock()
	defer store.mu.Unlock()
	store.entry(hostID).metrics.StreamOpenFailures++
}

func (store *relayMetricsStore) noteConnectionRefusedDrain(hostID string) {
	store.mu.Lock()
	defer store.mu.Unlock()
	store.entry(hostID).metrics.ConnectionsRefusedDrain++
}

func (store *relayMetricsStore) noteStage(hostID, connID string, stage relayHostLifecycle) {
	store.mu.Lock()
	defer store.mu.Unlock()
	entry := store.entry(hostID)
	entry.metrics.LastHandshakeStage = stage.String()
	for i := len(entry.recent) - 1; i >= 0; i-- {
		if entry.recent[i].ConnID == connID && entry.recent[i].DisconnectedAt == 0 {
			entry.recent[i].State = stage.String()
			break
		}
	}
}

// relayHostDiagnostics is the full diagnostics snapshot for one host.
type relayHostDiagnostics struct {
	Metrics           relayHostMetrics       `json:"metrics"`
	RecentConnections []relayConnectionEvent `json:"recentConnections"`
}

func (store *relayMetricsStore) snapshot(hostID string) relayHostDiagnostics {
	store.mu.Lock()
	defer store.mu.Unlock()
	entry, ok := store.hosts[hostID]
	if !ok {
		return relayHostDiagnostics{RecentConnections: []relayConnectionEvent{}}
	}
	recent := make([]relayConnectionEvent, len(entry.recent))
	copy(recent, entry.recent)
	return relayHostDiagnostics{Metrics: entry.metrics, RecentConnections: recent}
}

// relayServerDrain is the controld-wide graceful drain state carrier. It lives
// inside relayState because relay.go owns it; server.go reads it through the
// exported Server accessors for the /healthz body and bot admission gates.
type relayServerDrain struct {
	draining  atomic.Bool
	startedAt atomic.Int64
}

type relayState struct {
	mu       sync.Mutex
	hosts    map[string]*relayHost
	streams  map[string]*relayStream
	draining map[*relayHost]bool

	metrics *relayMetricsStore
	drain   *relayServerDrain

	// replaceDrainTimeout bounds how long a replaced control connection is kept
	// alive for its in-flight streams (env YH_RELAY_REPLACE_DRAIN_MS, default 30s).
	// It is a field (not a global) so tests can shorten it per-server.
	replaceDrainTimeout time.Duration
	// pingInterval drives the websocket-level RTT probe. Tests may shorten it.
	pingInterval time.Duration
	// streamsChanged is pinged (non-blocking) whenever a stream is removed,
	// letting drain waiters wake promptly instead of sleeping.
	streamsChanged chan struct{}
}

func relayReplaceDrainTimeoutFromEnv() time.Duration {
	if raw := strings.TrimSpace(os.Getenv("YH_RELAY_REPLACE_DRAIN_MS")); raw != "" {
		if ms, err := strconv.Atoi(raw); err == nil && ms > 0 {
			return time.Duration(ms) * time.Millisecond
		}
	}
	return defaultRelayReplaceDrainTimeout
}

func newRelayState() *relayState {
	return &relayState{
		hosts:               make(map[string]*relayHost),
		streams:             make(map[string]*relayStream),
		draining:            make(map[*relayHost]bool),
		metrics:             newRelayMetricsStore(),
		drain:               &relayServerDrain{},
		replaceDrainTimeout: relayReplaceDrainTimeoutFromEnv(),
		pingInterval:        defaultRelayPingInterval,
		streamsChanged:      make(chan struct{}, 1),
	}
}

func relayToken(r *http.Request) string {
	header := r.Header.Get("Authorization")
	if strings.HasPrefix(strings.ToLower(header), "bearer ") {
		return strings.TrimSpace(header[7:])
	}
	if token := r.URL.Query().Get("token"); token != "" {
		return token
	}
	if cookie, err := r.Cookie("yh_token"); err == nil && cookie.Value != "" {
		return cookie.Value
	}
	// Browser WebSocket handshakes cannot set Authorization headers. The cloud
	// login sets the same session cookie the REST API uses, so accept it here.
	return bearerToken(r)
}

var errRelayForbidden = errors.New("forbidden")

func (s *Server) authorizeRelayHost(ctx context.Context, token, hostID string, register bool) (*controlJWTClaims, error) {
	if token == "" {
		return nil, errors.New("missing token")
	}
	if s.chatRelayHostID != "" && hostID == s.chatRelayHostID {
		role := "client"
		if register {
			role = "host"
		}
		if !verifyChatRelayToken(token, hostID, role, s.chatRelaySecret) {
			return nil, errors.New("invalid chat relay credential")
		}
		return &controlJWTClaims{Subject: hostID}, nil
	}
	claims, err := s.verifyControlJWT(token)
	if err != nil {
		return nil, err
	}
	organizationID, machineID, ok := strings.Cut(hostID, ":")
	if !ok || organizationID == "" || machineID == "" {
		return nil, fmt.Errorf("%w: invalid host id", errRelayForbidden)
	}
	for _, claimed := range claims.OrganizationID {
		if claimed == organizationID {
			member, err := s.auth.IsOrganizationMember(ctx, claims.Subject, organizationID)
			if err != nil || !member {
				return nil, fmt.Errorf("%w: organization membership required", errRelayForbidden)
			}
			checkAccess := s.auth.UserHasHost
			if register {
				checkAccess = s.auth.UserOwnsHost
			}
			allowed, err := checkAccess(ctx, claims.Subject, organizationID, machineID)
			if err != nil || !allowed {
				return nil, fmt.Errorf("%w: device access required", errRelayForbidden)
			}
			return claims, nil
		}
	}
	return nil, fmt.Errorf("%w: host organization is not in jwt", errRelayForbidden)
}

func verifyChatRelayToken(token, hostID, role string, secret []byte) bool {
	parts := strings.Split(token, ".")
	if len(parts) != 3 || parts[0] != "v1" {
		return false
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, secret)
	_, _ = mac.Write([]byte(parts[1]))
	if !hmac.Equal(signature, mac.Sum(nil)) {
		return false
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return false
	}
	var claims struct {
		Host string `json:"host"`
		Role string `json:"role"`
		Exp  int64  `json:"exp"`
	}
	return json.Unmarshal(payload, &claims) == nil && claims.Host == hostID && claims.Role == role && claims.Exp > time.Now().Unix()
}

func acceptRelayWebSocket(w http.ResponseWriter, r *http.Request) (*websocket.Conn, error) {
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return nil, err
	}
	conn.SetReadLimit(relayMessageReadLimitBytes)
	return conn, nil
}

func writeControlJSON(host *relayHost, value any) error {
	if host == nil || host.conn == nil {
		return errors.New("relay host control websocket is not connected")
	}
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	host.writeMu.Lock()
	defer host.writeMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return host.conn.Write(ctx, websocket.MessageText, data)
}

func (host *relayHost) pingStreamDrained() {
	if host == nil || host.drainNotify == nil {
		return
	}
	select {
	case host.drainNotify <- struct{}{}:
	default:
	}
}

func (s *Server) pingStreamsChanged() {
	select {
	case s.relay.streamsChanged <- struct{}{}:
	default:
	}
}

func (s *Server) failRelayStream(stream *relayStream, err error) {
	stream.closeMu.Do(func() {
		if err != nil {
			select {
			case stream.ready <- err:
			default:
			}
		}
		close(stream.done)
		s.relay.mu.Lock()
		if s.relay.streams[stream.ticket] == stream {
			delete(s.relay.streams, stream.ticket)
		}
		dial := stream.dial
		s.relay.mu.Unlock()
		if stream.counted {
			if host := stream.host; host != nil {
				if host.streamsActive.Add(-1) == 0 {
					host.pingStreamDrained()
				}
			}
			s.relay.metrics.noteStreamClosed(stream.hostID)
		}
		s.pingStreamsChanged()
		if dial != nil {
			_ = dial.Close(websocket.StatusNormalClosure, "stream closed")
		}
	})
}

func (s *Server) failHostStreams(host *relayHost, err error) {
	s.relay.mu.Lock()
	streams := make([]*relayStream, 0)
	for _, stream := range s.relay.streams {
		if stream.host == host {
			streams = append(streams, stream)
		}
	}
	s.relay.mu.Unlock()
	for _, stream := range streams {
		s.failRelayStream(stream, err)
	}
}

// relayHostCloseDescription extracts a human readable disconnect reason from
// the read-loop error of a control connection.
func relayHostCloseDescription(readErr error) string {
	if readErr == nil {
		return "control closed"
	}
	status := websocket.CloseStatus(readErr)
	switch {
	case status == websocket.StatusCode(relayCloseReplaced):
		return "replaced by new connection"
	case status == websocket.StatusCode(relayCloseStaleHost):
		return "stale host connection closed"
	case status == websocket.StatusCode(relayCloseServerDraining):
		return "server draining"
	case status == websocket.StatusNormalClosure:
		return "control closed"
	case status == websocket.StatusGoingAway:
		return "peer going away"
	case status == websocket.StatusAbnormalClosure:
		return "abnormal closure (network drop)"
	}
	return "read error: " + readErr.Error()
}

func (s *Server) handleRelayControl(w http.ResponseWriter, r *http.Request) {
	hostID := r.URL.Query().Get("hostId")
	if hostID == "" {
		http.Error(w, "missing hostId", http.StatusBadRequest)
		return
	}
	if _, err := s.authorizeRelayHost(r.Context(), relayToken(r), hostID, true); err != nil {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	// Graceful drain: refuse fresh control plane registrations so hosts back
	// off instead of churning reconnects while the server is going down.
	if s.relay.drain.draining.Load() {
		s.relay.metrics.noteConnectionRefusedDrain(hostID)
		http.Error(w, "server draining", http.StatusServiceUnavailable)
		return
	}
	conn, err := acceptRelayWebSocket(w, r)
	if err != nil {
		return
	}
	host := &relayHost{
		conn:        conn,
		instanceID:  r.URL.Query().Get("instanceId"),
		hostID:      hostID,
		connID:      uuidString(),
		connectedAt: time.Now().UnixMilli(),
		drainNotify: make(chan struct{}, 1),
		dead:        make(chan struct{}),
	}
	host.setLifecycle(relayStageReady)
	host.lastSeen.Store(time.Now().UnixMilli())
	s.relay.metrics.noteHandshakeStage(hostID, relayStageReady)

	var replaced *relayHost
	s.relay.mu.Lock()
	// Re-checked inside the critical section: the drain broadcast snapshots
	// under the same mutex, so a registration either completes before the
	// snapshot (the connection receives server_draining) or is rejected here —
	// never silently admitted in between.
	if s.relay.drain.draining.Load() {
		s.relay.mu.Unlock()
		s.relay.metrics.noteConnectionRefusedDrain(hostID)
		_ = conn.Close(relayCloseServerDraining, "server draining")
		return
	}
	if old := s.relay.hosts[hostID]; old != nil {
		if old.instanceID != "" && host.instanceID == "" && time.Now().UnixMilli()-old.lastSeen.Load() < relayInstancedYieldAfter {
			s.relay.mu.Unlock()
			_ = conn.Close(relayCloseStaleHost, "instanced host connection is active")
			s.relay.metrics.noteHandshakeStage(hostID, relayStageClosed)
			logRequest("relay legacy host connection rejected %s", hostID)
			return
		}
		// Make-before-break: the old connection is not closed here. It moves
		// into the draining registry and keeps its in-flight streams alive
		// until they finish or the drain timeout fires.
		replaced = old
		old.setLifecycle(relayStageDrainingReplaced)
		old.wasReplaced.Store(true)
		s.relay.draining[old] = true
	}
	s.relay.hosts[hostID] = host
	host.setLifecycle(relayStageActive)
	s.relay.mu.Unlock()

	if replaced != nil {
		go s.superviseReplacedDrain(hostID, replaced)
	}

	s.relay.metrics.noteConnected(host)
	if replaced != nil {
		s.relay.metrics.noteReplacement(hostID)
		s.relay.metrics.noteStage(hostID, replaced.connID, relayStageDrainingReplaced)
	}
	go s.probeRelayHostRTT(host)
	logRequest("relay host online %s", hostID)

	defer func() {
		host.setLifecycle(relayStageClosed)
		close(host.dead)
		s.relay.mu.Lock()
		if s.relay.hosts[hostID] == host {
			delete(s.relay.hosts, hostID)
		}
		wasDraining := s.removeFromDrainingLocked(host)
		s.relay.mu.Unlock()
		if wasDraining {
			// The replaced connection died naturally while draining: this
			// defer is the sole owner of the draining-registry removal, so it
			// also owns the metrics decrement. The drain supervisor loses the
			// race and does nothing.
			s.relay.metrics.noteDrainingDecrement(hostID)
		}
		s.relay.metrics.noteDisconnected(host, relayHostCloseDescription(host.readErr), host.wasReplaced.Load())
		// Only this connection's own streams are failed. The active pointer may
		// already belong to a replacement; its streams are never touched here.
		s.failHostStreams(host, errors.New("host control disconnected"))
		_ = conn.Close(websocket.StatusNormalClosure, "control closed")
		logRequest("relay host offline %s", hostID)
	}()

	for {
		messageType, data, err := conn.Read(context.Background())
		if err != nil {
			host.readErr = err
			return
		}
		host.lastSeen.Store(time.Now().UnixMilli())
		if messageType != websocket.MessageText {
			continue
		}
		var message struct {
			Type   string `json:"type"`
			Ticket string `json:"ticket"`
		}
		if err := json.Unmarshal(data, &message); err != nil {
			continue
		}
		switch message.Type {
		case "ping":
			_ = writeControlJSON(host, map[string]any{"type": "pong"})
		case "stream:dial-failed":
			s.relay.mu.Lock()
			stream := s.relay.streams[message.Ticket]
			s.relay.mu.Unlock()
			if stream != nil && stream.host == host {
				s.relay.metrics.noteStreamOpenFailure(hostID)
				s.failRelayStream(stream, errors.New("dial failed"))
			}
		}
	}
}

// probeRelayHostRTT measures real websocket round-trip latency using protocol
// level ping/pong (the peer stack answers automatically). Results feed the
// per-host rttMs metric. The loop ends when the control connection dies.
func (s *Server) probeRelayHostRTT(host *relayHost) {
	if host.dead == nil {
		return
	}
	interval := s.relay.pingInterval
	if interval <= 0 {
		interval = defaultRelayPingInterval
	}
	timer := time.NewTimer(interval / 4)
	defer timer.Stop()
	for {
		select {
		case <-host.dead:
			return
		case <-timer.C:
		}
		probeCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		start := time.Now()
		err := host.conn.Ping(probeCtx)
		cancel()
		if err != nil {
			// The read loop owns teardown; the probe just stops.
			return
		}
		s.relay.metrics.noteRTT(host.hostID, time.Since(start))
		timer.Reset(interval)
	}
}

// superviseReplacedDrain implements the draining_replaced state: the replaced
// connection survives until its owned streams reach zero or the drain timeout
// fires. On timeout the residual streams are failed explicitly and the metrics
// record the timeout.
func (s *Server) superviseReplacedDrain(hostID string, old *relayHost) {
	timeout := s.relay.replaceDrainTimeout
	if timeout <= 0 {
		timeout = defaultRelayReplaceDrainTimeout
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		if old.streamsActive.Load() <= 0 {
			s.finishReplacedDrain(hostID, old, false)
			return
		}
		select {
		case <-old.dead:
			// Natural death: the read loop defer already failed this
			// connection's streams and removed it from the registry. Nothing
			// more to do; the new active connection is unaffected either way.
			return
		case <-old.drainNotify:
			// A stream completed; loop re-checks the gauge.
		case <-timer.C:
			s.finishReplacedDrain(hostID, old, true)
			return
		}
	}
}

// removeFromDrainingLocked deletes host from the draining registry and reports
// whether this call performed the removal. Exactly one caller wins: the drain
// supervisor, the read-loop defer (natural death) or DropRelayHost. The winner
// owns the drainingConnections gauge decrement. Callers must hold relay.mu.
func (s *Server) removeFromDrainingLocked(host *relayHost) bool {
	if !s.relay.draining[host] {
		return false
	}
	delete(s.relay.draining, host)
	return true
}

func (s *Server) finishReplacedDrain(hostID string, old *relayHost, timedOut bool) {
	// Claim the registry removal atomically. If the connection died naturally
	// first, its read-loop defer already owns the teardown and there is
	// nothing to finish.
	s.relay.mu.Lock()
	won := s.removeFromDrainingLocked(old)
	s.relay.mu.Unlock()
	if !won {
		return
	}
	s.relay.metrics.noteDrainingDecrement(hostID)
	if timedOut {
		residual := old.streamsActive.Load()
		s.relay.metrics.noteDrainTimeout(hostID)
		logRequest("relay host %s replaced connection drain timed out with %d residual streams", hostID, residual)
		// Fail the residual streams first so their HTTP handlers unblock before
		// the control connection disappears under them.
		s.failHostStreams(old, errors.New("replaced control connection drain timed out"))
		_ = old.conn.Close(relayCloseReplaced, "replaced by new connection")
		return
	}
	s.relay.metrics.noteDrainedClean(hostID)
	_ = old.conn.Close(relayCloseReplaced, "replaced by new connection")
}

// DropRelayHost forcefully disconnects every control connection of a host —
// active and draining alike — and fails all of their streams immediately.
// Host deletion and manual disconnect are NOT drain-protected (RFC §3.1 rule 6).
func (s *Server) DropRelayHost(hostID, reason string) {
	if reason == "" {
		reason = "host unbound"
	}
	s.relay.mu.Lock()
	hosts := make([]*relayHost, 0, 2)
	if active := s.relay.hosts[hostID]; active != nil {
		delete(s.relay.hosts, hostID)
		hosts = append(hosts, active)
	}
	drainingRemoved := 0
	for candidate := range s.relay.draining {
		if candidate.hostID == hostID && s.removeFromDrainingLocked(candidate) {
			drainingRemoved++
			hosts = append(hosts, candidate)
		}
	}
	s.relay.mu.Unlock()
	for i := 0; i < drainingRemoved; i++ {
		s.relay.metrics.noteDrainingDecrement(hostID)
	}
	for _, host := range hosts {
		s.failHostStreams(host, errors.New(reason))
		_ = host.conn.Close(relayCloseReplaced, reason)
	}
}

func (s *Server) prepareRelayStream(hostID, kind, path, query string) (*relayStream, error) {
	if s.relay.drain.draining.Load() {
		return nil, errRelayServerDraining
	}
	s.relay.mu.Lock()
	if s.relay.drain.draining.Load() {
		s.relay.mu.Unlock()
		return nil, errRelayServerDraining
	}
	host := s.relay.hosts[hostID]
	if host == nil {
		s.relay.mu.Unlock()
		return nil, errors.New("no-host")
	}
	stream := &relayStream{
		ticket: uuidString(), hostID: hostID, host: host, kind: kind, path: path, query: query,
		ready: make(chan error, 1), done: make(chan struct{}), counted: true,
	}
	s.relay.streams[stream.ticket] = stream
	// The owner gauge increments inside the relay.mu critical section that
	// registers the stream: a concurrent replacement either happens before
	// this section (stream lands on the new connection) or after it (the
	// drain supervisor is guaranteed to observe a non-zero gauge).
	host.streamsActive.Add(1)
	s.relay.mu.Unlock()
	s.relay.metrics.noteStreamOpened(hostID)

	if err := writeControlJSON(host, map[string]any{
		"type": "stream:dial", "ticket": stream.ticket, "kind": kind, "path": path, "query": query,
	}); err != nil {
		s.relay.metrics.noteStreamOpenFailure(hostID)
		s.failRelayStream(stream, err)
		return nil, err
	}
	select {
	case err := <-stream.ready:
		if err != nil {
			s.relay.metrics.noteStreamOpenFailure(hostID)
			s.failRelayStream(stream, err)
			return nil, err
		}
		return stream, nil
	case <-time.After(relayDialTimeout):
		err := errors.New("timeout")
		s.relay.metrics.noteStreamOpenFailure(hostID)
		s.failRelayStream(stream, err)
		return nil, err
	}
}

// relayHostLiveLocked reports whether the stream owner connection is still
// allowed to claim dial-backs: it is the active connection or a draining
// replaced connection whose in-flight streams are protected. The hostID is
// passed explicitly because streams are indexed by it and unit tests construct
// bare owner hosts without one.
func (s *Server) relayHostLiveLocked(hostID string, host *relayHost) bool {
	if host == nil {
		return false
	}
	if s.relay.hosts[hostID] == host {
		return true
	}
	return s.relay.draining[host]
}

func (s *Server) handleRelayDial(w http.ResponseWriter, r *http.Request) {
	ticket := r.URL.Query().Get("ticket")
	if ticket == "" {
		http.Error(w, "missing ticket", http.StatusBadRequest)
		return
	}
	s.relay.mu.Lock()
	stream := s.relay.streams[ticket]
	s.relay.mu.Unlock()
	if stream == nil {
		http.Error(w, "unknown ticket", http.StatusBadRequest)
		return
	}
	if hostID := r.URL.Query().Get("hostId"); hostID != "" && hostID != stream.hostID {
		http.Error(w, "ticket host mismatch", http.StatusBadRequest)
		return
	}
	if _, err := s.authorizeRelayHost(r.Context(), relayToken(r), stream.hostID, true); err != nil {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	conn, err := acceptRelayWebSocket(w, r)
	if err != nil {
		return
	}
	s.relay.mu.Lock()
	if s.relay.streams[ticket] != stream || stream.dial != nil {
		s.relay.mu.Unlock()
		_ = conn.Close(relayCloseUnknownTicket, "dial ticket already consumed")
		return
	}
	// Make-before-break: a replaced-but-draining owner may still claim its
	// dial-back — that is exactly how in-flight streams survive replacement.
	// Only fully retired owners (drain finished/timed out/natural death) are
	// rejected here.
	if !s.relayHostLiveLocked(stream.hostID, stream.host) {
		s.relay.mu.Unlock()
		_ = conn.Close(relayCloseStaleHost, "stream owner was replaced")
		return
	}
	stream.dial = conn
	s.relay.mu.Unlock()
	select {
	case stream.ready <- nil:
	default:
	}
	<-stream.done
	_ = conn.Close(websocket.StatusNormalClosure, "stream closed")
}

func copyRelayWebSocket(dst, src *websocket.Conn, done chan<- struct{}) {
	for {
		messageType, data, err := src.Read(context.Background())
		if err != nil {
			break
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		err = dst.Write(ctx, messageType, data)
		cancel()
		if err != nil {
			break
		}
	}
	done <- struct{}{}
}

func relayCloseStatus(err error) int {
	if err == nil {
		return http.StatusBadGateway
	}
	switch err.Error() {
	case "no-host":
		return http.StatusServiceUnavailable
	case errRelayServerDraining.Error():
		return http.StatusServiceUnavailable
	case "dial failed":
		return http.StatusBadGateway
	default:
		return http.StatusGatewayTimeout
	}
}

func relayRequestHeaders(r *http.Request, userID string) map[string]string {
	headers := make(map[string]string, len(r.Header)+3)
	for key, values := range r.Header {
		if len(values) == 0 {
			continue
		}
		lower := strings.ToLower(key)
		// Never forward cookies: the control plane issues its session cookie
		// (better-auth.session_token) at Path=/, so browsers attach it to relay
		// requests, while host-service authenticates exclusively via bearer
		// tokens — never cookies. Forwarding would leak control-plane session
		// material into host processes that host sharing can place under
		// another member's control.
		if lower == "cookie" {
			continue
		}
		headers[lower] = values[0]
	}
	headers["x-superset-user-id"] = userID
	headers["x-forwarded-proto"] = "http"
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		headers["x-forwarded-proto"] = "https"
	}
	headers["x-forwarded-host"] = r.Host
	return headers
}

func writeRelayRequestBodyLimit(dial *websocket.Conn, body io.Reader, maxBytes int64) error {
	limited := io.LimitReader(body, maxBytes+1)
	chunk := make([]byte, relayBodyChunkBytes)
	var total int64
	for {
		n, readErr := limited.Read(chunk)
		if n > 0 {
			total += int64(n)
			if total > maxBytes {
				return errRelayRequestBodyTooLarge
			}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			err := dial.Write(ctx, websocket.MessageBinary, chunk[:n])
			cancel()
			if err != nil {
				return err
			}
		}
		if readErr == io.EOF {
			return nil
		}
		if readErr != nil {
			return readErr
		}
	}
}

func writeRelayRequestBody(dial *websocket.Conn, body io.Reader) error {
	return writeRelayRequestBodyLimit(dial, body, relayMaxHTTPBodyBytes)
}

func (s *Server) handleRelayHostHTTP(w http.ResponseWriter, r *http.Request, hostID, rest string, claims *controlJWTClaims) {
	cleanQuery := stripTicketQuery(r.URL.RawQuery)
	stream, err := s.prepareRelayStream(hostID, "http", rest+querySuffix(cleanQuery), "")
	if err != nil {
		http.Error(w, "relay: "+err.Error(), relayCloseStatus(err))
		return
	}
	defer s.failRelayStream(stream, nil)

	dial := stream.dial
	writeText := func(value any) error {
		data, err := json.Marshal(value)
		if err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		return dial.Write(ctx, websocket.MessageText, data)
	}
	if err := writeText(map[string]any{
		"type": "http:request", "method": r.Method, "path": rest + querySuffix(cleanQuery), "headers": relayRequestHeaders(r, claims.Subject),
	}); err != nil {
		http.Error(w, "relay: request write failed", http.StatusBadGateway)
		return
	}
	if err := writeRelayRequestBody(dial, r.Body); err != nil {
		if errors.Is(err, errRelayRequestBodyTooLarge) {
			http.Error(w, "relay: request body too large", http.StatusRequestEntityTooLarge)
		} else {
			http.Error(w, "relay: request body write failed", http.StatusBadGateway)
		}
		return
	}
	if err := writeText(map[string]any{"type": "http:end"}); err != nil {
		http.Error(w, "relay: request end write failed", http.StatusBadGateway)
		return
	}

	flusher, canFlush := w.(http.Flusher)
	flush := func() {
		if canFlush {
			flusher.Flush()
		}
	}
	headersWritten := false
	writeResponseHeaders := func(status int, headers map[string]string) {
		if status < 100 || status > 999 {
			status = http.StatusBadGateway
		}
		for key, value := range headers {
			lower := strings.ToLower(key)
			if lower == "connection" || lower == "keep-alive" || lower == "transfer-encoding" || lower == "content-length" || lower == "content-encoding" {
				continue
			}
			w.Header().Set(key, value)
		}
		w.WriteHeader(status)
		headersWritten = true
		flush()
	}

	// tRPC responses are JSON documents, not progressive media. The host-side
	// tunnel already reads the whole upstream body before forwarding it, so hold
	// the relayed body until http:end as well; otherwise a tunnel drop after the
	// status frame is indistinguishable from a successful empty HTTP 200.
	bufferResponseBody := strings.HasSuffix(rest, "/trpc") || strings.Contains(rest, "/trpc/")
	mayBufferResponseBody := bufferResponseBody
	responseReceived := false
	responseStatus := http.StatusBadGateway
	var responseHeaders map[string]string
	var responseBody [][]byte
	responseBodyBytes := 0
	responseBodyTooLarge := false
	writeBufferedResponse := func() {
		writeResponseHeaders(responseStatus, responseHeaders)
		for _, chunk := range responseBody {
			_, _ = w.Write(chunk)
		}
		flush()
	}

	for {
		messageType, data, err := dial.Read(r.Context())
		if err != nil {
			if !headersWritten {
				http.Error(w, "relay: response read failed", http.StatusBadGateway)
			}
			return
		}
		if messageType == websocket.MessageBinary {
			if !responseReceived {
				continue
			}
			if bufferResponseBody {
				if responseBodyBytes+len(data) > relayBufferedHTTPBodyBytes {
					responseBodyTooLarge = true
					responseBody = nil
				} else if !responseBodyTooLarge {
					responseBody = append(responseBody, append([]byte(nil), data...))
					responseBodyBytes += len(data)
				}
			} else if headersWritten {
				_, _ = w.Write(data)
				flush()
			}
			continue
		}
		var frame struct {
			Type    string            `json:"type"`
			Status  int               `json:"status"`
			Headers map[string]string `json:"headers"`
		}
		if err := json.Unmarshal(data, &frame); err != nil {
			continue
		}
		switch frame.Type {
		case "http:response":
			if responseReceived {
				continue
			}
			responseReceived = true
			responseStatus = frame.Status
			responseHeaders = frame.Headers
			if !mayBufferResponseBody {
				contentType := ""
				for key, value := range frame.Headers {
					if strings.EqualFold(key, "content-type") {
						contentType = strings.ToLower(value)
						break
					}
				}
				bufferResponseBody = strings.Contains(contentType, "application/json") || strings.Contains(contentType, "+json")
			}
			if !bufferResponseBody {
				writeResponseHeaders(frame.Status, frame.Headers)
			}
		case "http:end":
			if !responseReceived {
				writeResponseHeaders(http.StatusBadGateway, nil)
				return
			}
			if bufferResponseBody {
				if responseBodyTooLarge {
					writeResponseHeaders(http.StatusBadGateway, nil)
				} else {
					writeBufferedResponse()
				}
				return
			}
			if !headersWritten {
				writeResponseHeaders(http.StatusBadGateway, nil)
			}
			return
		}
	}
}

func querySuffix(rawQuery string) string {
	if rawQuery == "" {
		return ""
	}
	return "?" + rawQuery
}

func (s *Server) handleRelayHostWS(w http.ResponseWriter, r *http.Request, hostID, rest string) {
	cleanQuery := stripTicketQuery(r.URL.RawQuery)
	stream, err := s.prepareRelayStream(hostID, "ws", rest, cleanQuery)
	if err != nil {
		http.Error(w, "relay: "+err.Error(), relayCloseStatus(err))
		return
	}
	client, err := acceptRelayWebSocket(w, r)
	if err != nil {
		s.failRelayStream(stream, err)
		return
	}
	done := make(chan struct{}, 2)
	go copyRelayWebSocket(stream.dial, client, done)
	go copyRelayWebSocket(client, stream.dial, done)
	<-done
	_ = client.Close(websocket.StatusNormalClosure, "stream closed")
	_ = stream.dial.Close(websocket.StatusNormalClosure, "stream closed")
	s.failRelayStream(stream, nil)
}

func (s *Server) authorizeRelayTicket(ctx context.Context, ticket, hostID string) (*controlJWTClaims, error) {
	entry, ok := s.wsTickets.consume(ticket)
	if !ok {
		return nil, errors.New("invalid or expired ticket")
	}
	organizationID, machineID, ok := strings.Cut(hostID, ":")
	if !ok || organizationID == "" || machineID == "" {
		return nil, fmt.Errorf("%w: invalid host id", errRelayForbidden)
	}
	orgAllowed := false
	for _, claimed := range entry.organizationIDs {
		if claimed == organizationID {
			orgAllowed = true
			break
		}
	}
	if !orgAllowed {
		return nil, fmt.Errorf("%w: host organization is not allowed for ticket", errRelayForbidden)
	}
	member, err := s.auth.IsOrganizationMember(ctx, entry.userID, organizationID)
	if err != nil || !member {
		return nil, fmt.Errorf("%w: organization membership required", errRelayForbidden)
	}
	allowed, err := s.auth.UserHasHost(ctx, entry.userID, organizationID, machineID)
	if err != nil || !allowed {
		return nil, fmt.Errorf("%w: device access required", errRelayForbidden)
	}
	return &controlJWTClaims{Subject: entry.userID, OrganizationID: entry.organizationIDs}, nil
}

func (s *Server) handleRelayHosts(w http.ResponseWriter, r *http.Request) {
	trimmed := strings.TrimPrefix(r.URL.Path, "/hosts/")
	parts := strings.SplitN(trimmed, "/", 2)
	if len(parts) == 0 || parts[0] == "" {
		http.Error(w, "missing host id", http.StatusBadRequest)
		return
	}
	hostID := parts[0]
	rest := "/"
	if len(parts) == 2 {
		rest += parts[1]
	}
	var claims *controlJWTClaims
	var err error
	if ticket := r.URL.Query().Get("ticket"); ticket != "" {
		claims, err = s.authorizeRelayTicket(r.Context(), ticket, hostID)
	} else {
		claims, err = s.authorizeRelayHost(r.Context(), relayToken(r), hostID, false)
	}
	if err != nil {
		if errors.Is(err, errRelayForbidden) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		s.handleRelayHostWS(w, r, hostID, rest)
		return
	}
	s.handleRelayHostHTTP(w, r, hostID, rest, claims)
}

func relayHostOnline(host *relayHost, nowMillis int64) bool {
	return host != nil && nowMillis-host.lastSeen.Load() <= 90_000
}

func (s *Server) IsRelayHostOnline(organizationID, machineID string) bool {
	s.relay.mu.Lock()
	defer s.relay.mu.Unlock()
	return relayHostOnline(s.relay.hosts[organizationID+":"+machineID], time.Now().UnixMilli())
}

func (s *Server) StartRelayJanitor(ctx context.Context) {
	go func() {
		ticker := time.NewTicker(45 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				_ = now
				s.relay.mu.Lock()
				stale := make([]struct {
					hostID string
					host   *relayHost
				}, 0)
				for hostID, host := range s.relay.hosts {
					if now.UnixMilli()-host.lastSeen.Load() > 90_000 {
						delete(s.relay.hosts, hostID)
						stale = append(stale, struct {
							hostID string
							host   *relayHost
						}{hostID: hostID, host: host})
					}
				}
				s.relay.mu.Unlock()
				for _, entry := range stale {
					_ = entry.host.conn.Close(relayCloseStaleHost, "no keepalive from host")
					s.failHostStreams(entry.host, errors.New("host keepalive timed out"))
					logRequest("relay host stale %s", entry.hostID)
				}
			}
		}
	}()
}

func (s *Server) handleRelayPresence(w http.ResponseWriter, r *http.Request) {
	token := relayToken(r)
	if token == "" {
		writeJSON(w, 401, map[string]any{"error": "Unauthorized"})
		return
	}
	hostIDs := strings.Split(r.URL.Query().Get("hostIds"), ",")
	hosts := make(map[string]any, len(hostIDs))
	for _, hostID := range hostIDs {
		hostID = strings.TrimSpace(hostID)
		if hostID == "" {
			continue
		}
		if _, err := s.authorizeRelayHost(r.Context(), token, hostID, false); err != nil {
			continue
		}
		s.relay.mu.Lock()
		host := s.relay.hosts[hostID]
		s.relay.mu.Unlock()
		var lastSeen any
		online := false
		if host != nil {
			lastSeen = host.lastSeen.Load()
			online = relayHostOnline(host, time.Now().UnixMilli())
		}
		hosts[hostID] = map[string]any{"online": online, "lastSeenAt": lastSeen}
	}
	writeJSON(w, 200, map[string]any{"hosts": hosts})
}

// --- Graceful drain participation (RFC §3.2) ---

// Draining reports whether controld has begun its graceful shutdown. server.go
// wires this into the /healthz body; bot admission gates use it to refuse new
// work.
func (s *Server) Draining() bool {
	if s == nil || s.relay == nil || s.relay.drain == nil {
		return false
	}
	return s.relay.drain.draining.Load()
}

// DrainStartedAtMillis is the unix-milli timestamp of the drain start (0 when
// not draining). Diagnostics and tests use it to observe the transition.
func (s *Server) DrainStartedAtMillis() int64 {
	if s == nil || s.relay == nil || s.relay.drain == nil {
		return 0
	}
	return s.relay.drain.startedAt.Load()
}

// BeginDrain flips the draining flag exactly once and notifies every connected
// host control channel and realtime user/org socket with a server_draining
// notice. It returns true when this call performed the transition.
func (s *Server) BeginDrain() bool {
	if !s.relay.drain.draining.CompareAndSwap(false, true) {
		return false
	}
	s.relay.drain.startedAt.Store(time.Now().UnixMilli())
	s.broadcastServerDraining()
	logRequest("controld drain started; relay/realtime peers notified")
	return true
}

// broadcastServerDraining sends the server_draining notice to every live
// control/realtime websocket. Writes are best-effort with short timeouts and
// never block the drain sequence.
func (s *Server) broadcastServerDraining() {
	notice := map[string]any{"type": "server_draining", "at": time.Now().UnixMilli()}
	s.relay.mu.Lock()
	hosts := make([]*relayHost, 0, len(s.relay.hosts)+len(s.relay.draining))
	for _, host := range s.relay.hosts {
		hosts = append(hosts, host)
	}
	for host := range s.relay.draining {
		hosts = append(hosts, host)
	}
	s.relay.mu.Unlock()
	for _, host := range hosts {
		_ = writeControlJSON(host, notice)
	}

	clients := make([]*realtimeClient, 0)
	if s.realtime != nil {
		s.realtime.mu.Lock()
		seen := make(map[*realtimeClient]bool)
		for _, set := range s.realtime.orgs {
			for client := range set {
				if !seen[client] {
					seen[client] = true
					clients = append(clients, client)
				}
			}
		}
		for _, set := range s.realtime.users {
			for client := range set {
				if !seen[client] {
					seen[client] = true
					clients = append(clients, client)
				}
			}
		}
		s.realtime.mu.Unlock()
	}
	for _, client := range clients {
		writeRealtimeJSON(client, notice)
	}
	for _, client := range s.agentHub.allClients() {
		writeRealtimeJSON(client, notice)
	}
}

// RelayActiveStreamCount returns the number of relay streams still registered.
func (s *Server) RelayActiveStreamCount() int {
	s.relay.mu.Lock()
	defer s.relay.mu.Unlock()
	return len(s.relay.streams)
}

// WaitForRelayStreams blocks until every relay stream has closed or ctx
// expires. It returns true when the relay plane fully drained. Callers should
// give it the in-flight window (default 10s, env YH_CONTROLD_DRAIN_TIMEOUT_MS).
func (s *Server) WaitForRelayStreams(ctx context.Context) bool {
	for {
		if s.RelayActiveStreamCount() == 0 {
			return true
		}
		select {
		case <-ctx.Done():
			return s.RelayActiveStreamCount() == 0
		case <-s.relay.streamsChanged:
		}
	}
}

// CloseRelayForShutdown force-closes every relay host control connection,
// realtime socket and stream after the drain window expired. http.Server
// shutdown alone cannot reclaim hijacked websockets, so the drain sequence
// must close them explicitly before exiting.
func (s *Server) CloseRelayForShutdown(reason string) {
	if reason == "" {
		reason = "server shutting down"
	}
	s.relay.mu.Lock()
	hosts := make([]*relayHost, 0, len(s.relay.hosts)+len(s.relay.draining))
	for _, host := range s.relay.hosts {
		hosts = append(hosts, host)
	}
	for host := range s.relay.draining {
		hosts = append(hosts, host)
	}
	s.relay.mu.Unlock()
	for _, host := range hosts {
		_ = writeControlJSON(host, map[string]any{"type": "server_draining", "closing": true, "at": time.Now().UnixMilli()})
		_ = host.conn.Close(relayCloseServerDraining, reason)
	}

	s.relay.mu.Lock()
	streams := make([]*relayStream, 0, len(s.relay.streams))
	for _, stream := range s.relay.streams {
		streams = append(streams, stream)
	}
	s.relay.mu.Unlock()
	for _, stream := range streams {
		s.failRelayStream(stream, errors.New(reason))
	}

	s.realtime.mu.Lock()
	clients := make([]*realtimeClient, 0)
	seen := make(map[*realtimeClient]bool)
	for _, set := range s.realtime.orgs {
		for client := range set {
			if !seen[client] {
				seen[client] = true
				clients = append(clients, client)
			}
		}
	}
	for _, set := range s.realtime.users {
		for client := range set {
			if !seen[client] {
				seen[client] = true
				clients = append(clients, client)
			}
		}
	}
	s.realtime.mu.Unlock()
	for _, client := range clients {
		_ = client.conn.Close(websocket.StatusGoingAway, reason)
	}
	for _, client := range s.agentHub.allClients() {
		_ = client.conn.Close(websocket.StatusGoingAway, reason)
	}
}

// RelayHostDiagnostics exposes the per-host metrics snapshot for the
// diagnostics API. The store is lock-independent from relay.mu.
func (s *Server) RelayHostDiagnostics(hostID string) relayHostDiagnostics {
	return s.relay.metrics.snapshot(hostID)
}

func uuidString() string {
	return uuid.NewString()
}
