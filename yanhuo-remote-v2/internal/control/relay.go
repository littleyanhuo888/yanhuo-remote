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
	relayDialTimeout           = 35 * time.Second
	relayInstancedYieldAfter   = 45_000
	relayBodyChunkBytes        = 256 * 1024
	relayMessageReadLimitBytes = 4 * relayBodyChunkBytes
	relayBufferedHTTPBodyBytes = 64 * 1024 * 1024
	relayMaxHTTPBodyBytes      = 64 * 1024 * 1024
)

var errRelayRequestBodyTooLarge = errors.New("request body too large")

type relayHost struct {
	conn       *websocket.Conn
	instanceID string
	writeMu    sync.Mutex
	lastSeen   atomic.Int64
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
		dial := stream.dial
		s.relay.mu.Unlock()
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
	conn, err := acceptRelayWebSocket(w, r)
	if err != nil {
		return
	}
	host := &relayHost{conn: conn, instanceID: r.URL.Query().Get("instanceId")}
	host.lastSeen.Store(time.Now().UnixMilli())

	var replaced *websocket.Conn
	s.relay.mu.Lock()
	if old := s.relay.hosts[hostID]; old != nil {
		if old.instanceID != "" && host.instanceID == "" && time.Now().UnixMilli()-old.lastSeen.Load() < relayInstancedYieldAfter {
			s.relay.mu.Unlock()
			_ = conn.Close(relayCloseStaleHost, "instanced host connection is active")
			logRequest("relay legacy host connection rejected %s", hostID)
			return
		}
		replaced = old.conn
	}
	s.relay.hosts[hostID] = host
	s.relay.mu.Unlock()
	if replaced != nil {
		_ = replaced.Close(relayCloseReplaced, "replaced by new connection")
	}
	logRequest("relay host online %s", hostID)

	defer func() {
		s.relay.mu.Lock()
		if s.relay.hosts[hostID] == host {
			delete(s.relay.hosts, hostID)
		}
		s.relay.mu.Unlock()
		s.failHostStreams(host, errors.New("host control disconnected"))
		_ = conn.Close(websocket.StatusNormalClosure, "control closed")
		logRequest("relay host offline %s", hostID)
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
			if stream != nil && stream.host == host {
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
		ticket: uuidString(), hostID: hostID, host: host, kind: kind, path: path, query: query,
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
	if s.relay.hosts[stream.hostID] != stream.host {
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
	case "dial failed":
		return http.StatusBadGateway
	default:
		return http.StatusGatewayTimeout
	}
}

func relayRequestHeaders(r *http.Request, userID string) map[string]string {
	headers := make(map[string]string, len(r.Header)+3)
	for key, values := range r.Header {
		if len(values) > 0 {
			headers[strings.ToLower(key)] = values[0]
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

func uuidString() string {
	return uuid.NewString()
}
