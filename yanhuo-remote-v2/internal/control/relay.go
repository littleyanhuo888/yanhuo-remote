package control

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
)

const (
	relayCloseBadRequest    = 4400
	relayCloseUnknownTicket = 4404
	relayCloseStaleHost     = 4408
	relayCloseReplaced      = 4409
	relayCloseTunnelGone    = 4410
	relayDialTimeout        = 35 * time.Second
	relayBodyChunkBytes     = 256 * 1024
	relayMaxBodyBytes       = 16 << 20
)

type relayHost struct {
	conn     *websocket.Conn
	writeMu  sync.Mutex
	lastSeen atomic.Int64
}

type relayStream struct {
	ticket  string
	hostID  string
	kind    string
	path    string
	query   string
	ready   chan error
	done    chan struct{}
	dial    *websocket.Conn
	closeMu sync.Once
}

type relayState struct {
	mu      sync.Mutex
	hosts   map[string]*relayHost
	streams map[string]*relayStream
}

func newRelayState() *relayState {
	return &relayState{
		hosts:   make(map[string]*relayHost),
		streams: make(map[string]*relayStream),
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
	if cookie, err := r.Cookie("yh_token"); err == nil {
		return cookie.Value
	}
	return ""
}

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
	claims, err := s.claimsFromToken(ctx, token)
	if err != nil {
		return nil, err
	}
	organizationID, machineID, ok := strings.Cut(hostID, ":")
	if !ok || organizationID == "" || machineID == "" {
		return nil, errors.New("invalid host id")
	}
	for _, claimed := range claims.OrganizationID {
		if claimed == organizationID {
			member, err := s.auth.IsOrganizationMember(ctx, claims.Subject, organizationID)
			if err != nil || !member {
				return nil, errors.New("organization membership required")
			}
			checkAccess := s.auth.UserHasHost
			if register {
				checkAccess = s.auth.UserOwnsHost
			}
			allowed, err := checkAccess(ctx, claims.Subject, organizationID, machineID)
			if err != nil || !allowed {
				return nil, errors.New("device access required")
			}
			return claims, nil
		}
	}
	return nil, errors.New("host organization is not in jwt")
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

func (s *Server) acceptRelayWebSocket(w http.ResponseWriter, r *http.Request) (*websocket.Conn, error) {
	// Desktop host-service clients normally send no Origin. Browsers always do
	// on cross-site WebSockets, and yh_token is SameSite=None for the Capacitor
	// shell, so accepting an untrusted browser Origin here would turn user
	// events/host streams into a cross-site data exfiltration channel.
	if origin := r.Header.Get("Origin"); origin != "" && !s.trustedOrigin(origin) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return nil, errors.New("forbidden websocket origin")
	}
	return websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
}

func writeControlJSON(host *relayHost, value any) error {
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
		s.relay.mu.Unlock()
		if stream.dial != nil {
			_ = stream.dial.Close(websocket.StatusNormalClosure, "stream closed")
		}
	})
}

func (s *Server) failHostStreams(hostID string, err error) {
	s.relay.mu.Lock()
	streams := make([]*relayStream, 0)
	for _, stream := range s.relay.streams {
		if stream.hostID == hostID {
			streams = append(streams, stream)
		}
	}
	s.relay.mu.Unlock()
	for _, stream := range streams {
		s.failRelayStream(stream, err)
	}
}

// kickHost force-closes the current reverse tunnel and every in-flight dial
// for hostID. It is used when ownership is revoked, so an unbound desktop
// cannot continue serving traffic on an already-established websocket.
func (s *Server) kickHost(hostID string) {
	s.relay.mu.Lock()
	host := s.relay.hosts[hostID]
	s.relay.mu.Unlock()
	if host != nil {
		_ = host.conn.Close(websocket.StatusNormalClosure, "host unbound")
	}
	s.failHostStreams(hostID, errors.New("host unbound"))
}

func (s *Server) broadcastHostAvailability(hostID string, online bool) {
	if s.auth == nil {
		return
	}
	organizationID, machineID, ok := splitCompositeHostID(hostID)
	if !ok {
		return
	}
	users, err := s.auth.UsersForHost(context.Background(), organizationID, machineID)
	if err != nil {
		return
	}
	eventType := "host.offline"
	if online {
		eventType = "host.online"
	}
	event := map[string]any{"type": eventType, "hostId": hostID, "online": online, "at": time.Now().UnixMilli()}
	for _, userID := range users {
		s.publishUserEvent(userID, event)
	}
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
	conn, err := s.acceptRelayWebSocket(w, r)
	if err != nil {
		return
	}
	host := &relayHost{conn: conn}
	host.lastSeen.Store(time.Now().UnixMilli())

	s.relay.mu.Lock()
	if old := s.relay.hosts[hostID]; old != nil {
		_ = old.conn.Close(relayCloseReplaced, "replaced by new connection")
	}
	s.relay.hosts[hostID] = host
	s.relay.mu.Unlock()
	logRequest("relay host online %s", hostID)
	s.broadcastHostAvailability(hostID, true)

	defer func() {
		s.relay.mu.Lock()
		stillCurrent := s.relay.hosts[hostID] == host
		if stillCurrent {
			delete(s.relay.hosts, hostID)
		}
		s.relay.mu.Unlock()
		s.failHostStreams(hostID, errors.New("host control disconnected"))
		_ = conn.Close(websocket.StatusNormalClosure, "control closed")
		logRequest("relay host offline %s", hostID)
		if stillCurrent {
			s.broadcastHostAvailability(hostID, false)
		}
	}()

	for {
		messageType, data, err := conn.Read(context.Background())
		if err != nil {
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
			if stream != nil {
				s.failRelayStream(stream, errors.New("dial failed"))
			}
		}
	}
}

func (s *Server) prepareRelayStream(hostID, kind, path, query string) (*relayStream, error) {
	s.relay.mu.Lock()
	host := s.relay.hosts[hostID]
	if host == nil {
		s.relay.mu.Unlock()
		return nil, errors.New("no-host")
	}
	stream := &relayStream{
		ticket: uuidString(), hostID: hostID, kind: kind, path: path, query: query,
		ready: make(chan error, 1), done: make(chan struct{}),
	}
	s.relay.streams[stream.ticket] = stream
	s.relay.mu.Unlock()

	if err := writeControlJSON(host, map[string]any{
		"type": "stream:dial", "ticket": stream.ticket, "kind": kind, "path": path, "query": query,
	}); err != nil {
		s.failRelayStream(stream, err)
		return nil, err
	}
	select {
	case err := <-stream.ready:
		if err != nil {
			s.failRelayStream(stream, err)
			return nil, err
		}
		return stream, nil
	case <-time.After(relayDialTimeout):
		err := errors.New("timeout")
		s.failRelayStream(stream, err)
		return nil, err
	}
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
	conn, err := s.acceptRelayWebSocket(w, r)
	if err != nil {
		return
	}
	s.relay.mu.Lock()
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
	case "dial failed":
		return http.StatusBadGateway
	default:
		return http.StatusGatewayTimeout
	}
}

func relayRequestHeaders(r *http.Request, userID string) map[string]string {
	headers := make(map[string]string, len(r.Header)+3)
	blocked := map[string]bool{
		"authorization": true, "cookie": true, "cookie2": true, "proxy-authorization": true,
		"host": true, "content-length": true, "connection": true, "keep-alive": true,
		"upgrade": true, "transfer-encoding": true, "te": true, "trailer": true, "expect": true,
	}
	for key, values := range r.Header {
		lower := strings.ToLower(key)
		// The cloud credential authorizes this hop only. Forwarding it to the
		// desktop would let a shared/hostile host owner reuse a collaborator's
		// session outside the machine boundary; the host-service instead receives
		// x-superset-user-id plus its own local tunnel secret.
		if blocked[lower] {
			continue
		}
		if len(values) > 0 {
			headers[lower] = values[0]
		}
	}
	headers["x-superset-user-id"] = userID
	headers["x-forwarded-proto"] = "http"
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		headers["x-forwarded-proto"] = "https"
	}
	headers["x-forwarded-host"] = r.Host
	return headers
}

func (s *Server) handleRelayHostHTTP(w http.ResponseWriter, r *http.Request, hostID, rest string, claims *controlJWTClaims) {
	stream, err := s.prepareRelayStream(hostID, "http", rest+querySuffix(relayForwardQuery(r.URL.RawQuery)), "")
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
		"type": "http:request", "method": r.Method, "path": rest + querySuffix(relayForwardQuery(r.URL.RawQuery)), "headers": relayRequestHeaders(r, claims.Subject),
	}); err != nil {
		http.Error(w, "relay: request write failed", http.StatusBadGateway)
		return
	}
	// Forward large tRPC/upload bodies incrementally. The dial protocol is
	// explicitly chunked, so buffering the whole request here would only create
	// a public-cloud memory-amplification primitive.
	limitedBody := http.MaxBytesReader(w, r.Body, relayMaxBodyBytes)
	buffer := make([]byte, relayBodyChunkBytes)
	for {
		n, readErr := limitedBody.Read(buffer)
		if n > 0 {
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			err = dial.Write(ctx, websocket.MessageBinary, buffer[:n])
			cancel()
			if err != nil {
				http.Error(w, "relay: request body write failed", http.StatusBadGateway)
				return
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			http.Error(w, "relay: request body too large or unreadable", http.StatusRequestEntityTooLarge)
			return
		}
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

	for {
		messageType, data, err := dial.Read(r.Context())
		if err != nil {
			if !headersWritten {
				http.Error(w, "relay: response read failed", http.StatusBadGateway)
			}
			return
		}
		if messageType == websocket.MessageBinary {
			if headersWritten {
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
			if !headersWritten {
				writeResponseHeaders(frame.Status, frame.Headers)
			}
		case "http:end":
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

// relayForwardQuery removes the control-plane bearer fallback before a request
// reaches the desktop. The tunnel authenticates the client at controld; exposing
// the same token again in host-side access logs or crash reports serves no purpose.
func relayForwardQuery(rawQuery string) string {
	if rawQuery == "" {
		return ""
	}
	values, err := url.ParseQuery(rawQuery)
	if err != nil {
		return ""
	}
	values.Del("token")
	return values.Encode()
}

func (s *Server) handleRelayHostWS(w http.ResponseWriter, r *http.Request, hostID, rest string) {
	stream, err := s.prepareRelayStream(hostID, "ws", rest, relayForwardQuery(r.URL.RawQuery))
	if err != nil {
		http.Error(w, "relay: "+err.Error(), relayCloseStatus(err))
		return
	}
	client, err := s.acceptRelayWebSocket(w, r)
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
	claims, err := s.authorizeRelayHost(r.Context(), relayToken(r), hostID, false)
	if err != nil {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		s.handleRelayHostWS(w, r, hostID, rest)
		return
	}
	s.handleRelayHostHTTP(w, r, hostID, rest, claims)
}

func (s *Server) IsRelayHostOnline(organizationID, machineID string) bool {
	s.relay.mu.Lock()
	defer s.relay.mu.Unlock()
	return s.relay.hosts[organizationID+":"+machineID] != nil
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
					s.failHostStreams(entry.hostID, errors.New("host keepalive timed out"))
					logRequest("relay host stale %s", entry.hostID)
				}
			}
		}
	}()
}

func (s *Server) relayHostStatus(hostID string) (online bool, lastSeen int64) {
	s.relay.mu.Lock()
	host := s.relay.hosts[hostID]
	s.relay.mu.Unlock()
	if host == nil {
		return false, 0
	}
	return true, host.lastSeen.Load()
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
			online = true
			lastSeen = host.lastSeen.Load()
		}
		hosts[hostID] = map[string]any{"online": online, "lastSeenAt": lastSeen}
	}
	writeJSON(w, 200, map[string]any{"hosts": hosts})
}

func uuidString() string {
	return uuid.NewString()
}
