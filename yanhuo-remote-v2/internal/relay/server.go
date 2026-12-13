package relay

import (
	"bufio"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"

	"yanhuo-remote-v2/internal/protocol"
)

type registeredHost struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	TokenHash string    `json:"tokenHash"`
	CreatedAt time.Time `json:"createdAt"`
}

type persistedState struct {
	OwnerTokenHash string           `json:"ownerTokenHash"`
	Hosts          []registeredHost `json:"hosts"`
}

type hostConn struct {
	registered registeredHost
	session    *yamux.Session
	ws         *websocket.Conn
	connected  time.Time
}

type pairFailures struct {
	count        int
	windowStart  time.Time
	blockedUntil time.Time
}

type Server struct {
	mu             sync.Mutex
	statePath      string
	state          persistedState
	pairingCodes   map[string]time.Time
	pairFailures   map[string]*pairFailures
	hosts          map[string]*hostConn
	bootstrapToken string
	webDir         string
}

func NewServer(statePath, webDir string) (*Server, error) {
	s := &Server{
		statePath:    statePath,
		pairingCodes: map[string]time.Time{},
		pairFailures: map[string]*pairFailures{},
		hosts:        map[string]*hostConn{},
		webDir:       webDir,
	}
	if err := s.loadOrCreateState(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Server) BootstrapToken() string { return s.bootstrapToken }

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	s.RegisterOAuthRoutes(mux)
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "service": "yanhuo-relayd", "proto": 3})
	})
	mux.HandleFunc("/api/pairing-codes", s.handlePairingCodes)
	mux.HandleFunc("/api/pair", s.handlePair)
	mux.HandleFunc("/api/hosts", s.handleHosts)
	mux.HandleFunc("/api/hosts/", s.handleHostSubroutes)
	mux.HandleFunc(protocol.TunnelPath, s.handleTunnel)
	mux.HandleFunc("/", s.handleStatic)
	return mux
}

func (s *Server) loadOrCreateState() error {
	b, err := os.ReadFile(s.statePath)
	if err == nil {
		if err := json.Unmarshal(b, &s.state); err != nil {
			return err
		}
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	ownerToken, err := randomToken("yh_owner")
	if err != nil {
		return err
	}
	s.state = persistedState{OwnerTokenHash: hashToken(ownerToken), Hosts: []registeredHost{}}
	s.bootstrapToken = ownerToken
	return s.saveState()
}

func (s *Server) saveState() error {
	if err := os.MkdirAll(filepath.Dir(s.statePath), 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(s.state, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.statePath + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.statePath)
}

func constantTimeEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func (s *Server) prunePairingCodesLocked(now time.Time) {
	for code, expires := range s.pairingCodes {
		if now.After(expires) {
			delete(s.pairingCodes, code)
		}
	}
}

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func (s *Server) pairRateLimited(ip string) bool {
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, item := range s.pairFailures {
		if now.After(item.windowStart.Add(10*time.Minute)) && now.After(item.blockedUntil) {
			delete(s.pairFailures, key)
		}
	}
	item := s.pairFailures[ip]
	return item != nil && now.Before(item.blockedUntil)
}

func (s *Server) notePairFailure(ip string) {
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	item := s.pairFailures[ip]
	if item == nil || now.After(item.windowStart.Add(time.Minute)) {
		item = &pairFailures{windowStart: now}
		s.pairFailures[ip] = item
	}
	item.count++
	if item.count >= 5 {
		item.blockedUntil = now.Add(time.Minute)
		item.count = 0
		item.windowStart = now
	}
}

func (s *Server) notePairSuccess(ip string) {
	s.mu.Lock()
	delete(s.pairFailures, ip)
	s.mu.Unlock()
}

func (s *Server) handlePairingCodes(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	if !s.ownerAuthorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid owner token"})
		return
	}
	code, err := randomDigits(8)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	expires := time.Now().Add(10 * time.Minute)
	s.mu.Lock()
	s.prunePairingCodesLocked(time.Now())
	s.pairingCodes[code] = expires
	s.mu.Unlock()
	writeJSON(w, http.StatusOK, protocol.PairingCode{Code: code, ExpiresAt: expires})
}

func (s *Server) handlePair(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	if s.pairRateLimited(clientIP(r)) {
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "too many failed pairing attempts"})
		return
	}
	var req protocol.PairRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid json"})
		return
	}
	now := time.Now()
	s.mu.Lock()
	s.prunePairingCodesLocked(now)
	expires, ok := s.pairingCodes[req.Code]
	if ok && now.Before(expires) {
		delete(s.pairingCodes, req.Code)
	} else {
		ok = false
	}
	s.mu.Unlock()
	if !ok {
		s.notePairFailure(clientIP(r))
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "invalid or expired pairing code"})
		return
	}
	s.notePairSuccess(clientIP(r))
	hostID, err := randomToken("host")
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	deviceToken, err := randomToken("yh_device")
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = hostID
	}
	registered := registeredHost{ID: hostID, Name: name, TokenHash: hashToken(deviceToken), CreatedAt: time.Now()}
	s.mu.Lock()
	s.state.Hosts = append(s.state.Hosts, registered)
	err = s.saveStateLocked()
	s.mu.Unlock()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, protocol.HostCredentials{HostID: hostID, DeviceToken: deviceToken})
}

func (s *Server) handleHosts(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	if !s.ownerAuthorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid owner token"})
		return
	}
	writeJSON(w, http.StatusOK, s.hostSummaries())
}

func (s *Server) handleHostSubroutes(w http.ResponseWriter, r *http.Request) {
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	if len(parts) >= 2 && parts[0] == "api" && parts[1] == "hosts" {
		// Exact host management (/api/hosts/{id}) and the events stream must be
		// dispatched before the legacy /rpc suffix logic; both handlers perform
		// their own method and owner/OAuth authorization checks.
		if len(parts) == 3 {
			s.handleMobileHostManage(w, r)
			return
		}
		if len(parts) == 4 && parts[3] == "events" {
			s.handleMobileHostEvents(w, r)
			return
		}
	}
	if len(parts) != 4 || parts[0] != "api" || parts[1] != "hosts" || parts[3] != "rpc" {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	if !s.ownerAuthorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid owner token"})
		return
	}
	hostID := parts[2]
	var req protocol.RPCRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid json"})
		return
	}
	if req.ID == "" {
		req.ID, _ = randomToken("rpc")
	}
	if req.Kind == "" {
		req.Kind = protocol.StreamKindRPC
	}
	// The relay-side budget mirrors the hostd execution budget (plus network
	// margin) so a foreground subagents.run is not cut at the old blanket 30 s.
	resp, err := s.roundTrip(hostID, req, protocol.RPCTimeoutForMethod(req.Method)+15*time.Second)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) roundTrip(hostID string, req protocol.RPCRequest, timeout time.Duration) (protocol.RPCResponse, error) {
	s.mu.Lock()
	hc := s.hosts[hostID]
	s.mu.Unlock()
	if hc == nil || hc.session == nil || hc.session.IsClosed() {
		return protocol.RPCResponse{}, fmt.Errorf("host %s is offline", hostID)
	}
	stream, err := hc.session.OpenStream()
	if err != nil {
		return protocol.RPCResponse{}, err
	}
	defer stream.Close()
	_ = stream.SetDeadline(time.Now().Add(timeout))
	if err := protocol.WriteJSONLine(stream, req); err != nil {
		return protocol.RPCResponse{}, err
	}
	var resp protocol.RPCResponse
	if err := protocol.ReadJSONLine(bufio.NewReader(stream), &resp); err != nil {
		return protocol.RPCResponse{}, err
	}
	return resp, nil
}

func (s *Server) handleTunnel(w http.ResponseWriter, r *http.Request) {
	token := bearerToken(r)
	if token == "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "missing device token"})
		return
	}
	registered, ok := s.findHostByToken(token)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid device token"})
		return
	}
	c, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	c.SetReadLimit(16 * 1024 * 1024)
	conn := websocket.NetConn(r.Context(), c, websocket.MessageBinary)
	session, err := yamux.Client(conn, protocol.YamuxConfig())
	if err != nil {
		_ = c.Close(websocket.StatusInternalError, "yamux client init failed")
		return
	}
	hc := &hostConn{registered: registered, session: session, ws: c, connected: time.Now()}
	s.mu.Lock()
	old := s.hosts[registered.ID]
	s.hosts[registered.ID] = hc
	s.mu.Unlock()
	if old != nil {
		_ = old.ws.Close(protocol.CloseReplaced, "replaced by newer connection")
		_ = old.session.Close()
	}
	<-session.CloseChan()
	s.mu.Lock()
	if s.hosts[registered.ID] == hc {
		delete(s.hosts, registered.ID)
	}
	s.mu.Unlock()
	_ = c.Close(websocket.StatusNormalClosure, "session closed")
}

func (s *Server) findHostByToken(token string) (registeredHost, bool) {
	h := hashToken(token)
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, host := range s.state.Hosts {
		if constantTimeEqual(host.TokenHash, h) {
			return host, true
		}
	}
	return registeredHost{}, false
}

func (s *Server) ownerAuthorized(r *http.Request) bool {
	token := bearerToken(r)
	if token != "" && constantTimeEqual(hashToken(token), s.state.OwnerTokenHash) {
		return true
	}
	// Community OAuth sessions are an additional owner credential for browser
	// clients. They never replace or relax the separate host/device tunnel token
	// authentication path.
	return s.IsOAuthAuthorized(r)
}

func (s *Server) hostSummaries() []protocol.HostSummary {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]protocol.HostSummary, 0, len(s.state.Hosts))
	for _, host := range s.state.Hosts {
		summary := protocol.HostSummary{ID: host.ID, Name: host.Name}
		if conn := s.hosts[host.ID]; conn != nil && !conn.session.IsClosed() {
			summary.Online = true
			summary.Connected = conn.connected
			summary.LastSeen = time.Now()
		}
		out = append(out, summary)
	}
	return out
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	if s.webDir == "" {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "web ui not built"})
		return
	}
	cleaned := filepath.Clean(string(filepath.Separator) + strings.TrimPrefix(r.URL.Path, "/"))
	if strings.Contains(cleaned, "..") {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid path"})
		return
	}
	path := filepath.Join(s.webDir, strings.TrimPrefix(cleaned, string(filepath.Separator)))
	if st, err := os.Stat(path); err == nil && !st.IsDir() {
		staticCacheApplyHeaders(w, path)
		http.ServeFile(w, r, path)
		return
	}
	indexPath := filepath.Join(s.webDir, "index.html")
	staticCacheApplyHeaders(w, indexPath)
	http.ServeFile(w, r, indexPath)
}

func (s *Server) saveStateLocked() error {
	b, err := json.MarshalIndent(s.state, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.statePath + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.statePath)
}

func bearerToken(r *http.Request) string {
	const prefix = "Bearer "
	auth := r.Header.Get("Authorization")
	if len(auth) > len(prefix) && strings.EqualFold(auth[:len(prefix)], prefix) {
		return auth[len(prefix):]
	}
	return r.Header.Get("X-Yanhuo-Token")
}

func randomToken(prefix string) (string, error) {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return prefix + "_" + hex.EncodeToString(b[:]), nil
}

func randomDigits(n int) (string, error) {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	for i := range buf {
		buf[i] = '0' + buf[i]%10
	}
	return string(buf), nil
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
