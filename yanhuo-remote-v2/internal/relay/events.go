package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"

	"yanhuo-remote-v2/internal/protocol"
)

const (
	mobileEventsMaxFrameBytes   = 4 * 1024 * 1024
	mobileEventsAuthTimeout     = 10 * time.Second
	mobileEventsHeadTimeout     = 10 * time.Second
	mobileEventsWriteTimeout    = 30 * time.Second
	mobileEventsMaxControlFrame = 64 * 1024
	mobileEventsMaxSessionIDLen = 512
)

var (
	mobileErrHostNotFound       = errors.New("host not found")
	mobileErrHostOffline        = errors.New("host offline")
	mobileErrEventFrameInvalid  = errors.New("upstream event frame is invalid")
	mobileErrEventFrameTooLarge = errors.New("upstream event frame is too large")
	mobileErrEventsClientClosed = errors.New("events client closed")
)

// handleMobileHostEvents is suitable for mounting at GET /api/hosts/{id}/events.
// The query string is the authoritative subscription: sessionId is required and
// sinceSeq is the durable cursor. It deliberately rejects token-bearing query
// keys so credentials never end up in URLs, browser history or access logs.
func (s *Server) handleMobileHostEvents(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	hostID, ok := mobileHostIDFromAPIPath(r.URL.Path, "events")
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
		return
	}
	if mobileHasTokenQuery(r.URL.Query()) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "token query parameters are not allowed; use the Authorization header or the WebSocket auth frame"})
		return
	}
	isWebSocket := mobileIsWebSocketUpgrade(r)
	if !isWebSocket && !s.ownerAuthorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid owner token"})
		return
	}
	head, err := mobileEventsSubscriptionFromQuery(r.URL.Query())
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	if isWebSocket {
		s.mobileHandleEventsWSS(w, r, hostID, head)
		return
	}
	if !mobileAcceptsEventStream(r) {
		writeJSON(w, http.StatusNotAcceptable, map[string]string{"error": "use a WebSocket upgrade or Accept: text/event-stream"})
		return
	}
	s.mobileHandleEventsSSE(w, r, hostID, head)
}

func mobileHostIDFromAPIPath(requestPath, suffix string) (string, bool) {
	parts := strings.Split(strings.Trim(requestPath, "/"), "/")
	wantParts := 3
	if suffix != "" {
		wantParts = 4
	}
	if len(parts) != wantParts || parts[0] != "api" || parts[1] != "hosts" {
		return "", false
	}
	if suffix != "" && parts[3] != suffix {
		return "", false
	}
	hostID := strings.TrimSpace(parts[2])
	if hostID == "" || len(hostID) > 256 {
		return "", false
	}
	for _, r := range hostID {
		if unicode.IsControl(r) {
			return "", false
		}
	}
	return hostID, true
}

func mobileHasTokenQuery(values url.Values) bool {
	for key := range values {
		if strings.Contains(strings.ToLower(key), "token") {
			return true
		}
	}
	return false
}

func mobileEventsSubscriptionFromQuery(values url.Values) (protocol.EventsSubscribeHead, error) {
	sessionID := strings.TrimSpace(values.Get("sessionId"))
	if sessionID == "" {
		return protocol.EventsSubscribeHead{}, errors.New("sessionId is required")
	}
	if len(sessionID) > mobileEventsMaxSessionIDLen {
		return protocol.EventsSubscribeHead{}, errors.New("sessionId is too long")
	}
	for _, r := range sessionID {
		if unicode.IsControl(r) {
			return protocol.EventsSubscribeHead{}, errors.New("sessionId contains invalid control characters")
		}
	}

	var sinceSeq int64
	if raw := strings.TrimSpace(values.Get("sinceSeq")); raw != "" {
		parsed, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			return protocol.EventsSubscribeHead{}, errors.New("sinceSeq must be an integer")
		}
		// The event contract intentionally treats zero and negative cursors as a
		// request for full durable replay; relayd must not reject that valid form.
		sinceSeq = parsed
	}

	head := protocol.EventsSubscribeHead{
		Kind:      protocol.StreamKindEvents,
		SessionID: sessionID,
		SinceSeq:  sinceSeq,
	}
	if raw := strings.TrimSpace(values.Get("includeSnapshot")); raw != "" {
		parsed, err := strconv.ParseBool(raw)
		if err != nil {
			return protocol.EventsSubscribeHead{}, errors.New("includeSnapshot must be a boolean")
		}
		head.IncludeSnapshot = parsed
	}
	if raw := strings.TrimSpace(values.Get("heartbeatIntervalMs")); raw != "" {
		parsed, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || parsed < 0 {
			return protocol.EventsSubscribeHead{}, errors.New("heartbeatIntervalMs must be a non-negative integer")
		}
		// Positive values are passed through unchanged; hostd owns clamping to
		// its safe runtime range as required by the protocol contract.
		head.HeartbeatIntervalMs = parsed
	}
	return head, nil
}

func mobileIsWebSocketUpgrade(r *http.Request) bool {
	if !strings.EqualFold(strings.TrimSpace(r.Header.Get("Upgrade")), "websocket") {
		return false
	}
	for _, value := range r.Header.Values("Connection") {
		for _, item := range strings.Split(value, ",") {
			if strings.EqualFold(strings.TrimSpace(item), "upgrade") {
				return true
			}
		}
	}
	return false
}

func mobileAcceptsEventStream(r *http.Request) bool {
	for _, candidate := range strings.Split(r.Header.Get("Accept"), ",") {
		parts := strings.Split(candidate, ";")
		mediaType := strings.ToLower(strings.TrimSpace(parts[0]))
		if mediaType != "text/event-stream" && mediaType != "text/*" && mediaType != "*/*" {
			continue
		}
		quality := 1.0
		for _, parameter := range parts[1:] {
			keyValue := strings.SplitN(strings.TrimSpace(parameter), "=", 2)
			if len(keyValue) != 2 || !strings.EqualFold(keyValue[0], "q") {
				continue
			}
			parsed, err := strconv.ParseFloat(keyValue[1], 64)
			if err == nil {
				quality = parsed
			}
		}
		if quality > 0 {
			return true
		}
	}
	return false
}

// mobileOwnerCredentialValid validates a credential carried inside the WSS auth
// frame through the exact same ownerAuthorized policy used by the HTTP API. The
// synthetic request is memory-only; the token is never logged or persisted here.
func (s *Server) mobileOwnerCredentialValid(token string) bool {
	if token == "" {
		return false
	}
	req := &http.Request{Header: make(http.Header)}
	req.Header.Set("Authorization", "Bearer "+token)
	return s.ownerAuthorized(req)
}

func (s *Server) mobileHostConn(hostID string) (*hostConn, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	registered := false
	for _, host := range s.state.Hosts {
		if host.ID == hostID {
			registered = true
			break
		}
	}
	if !registered {
		return nil, mobileErrHostNotFound
	}
	conn := s.hosts[hostID]
	if conn == nil || conn.session == nil || conn.session.IsClosed() {
		return nil, mobileErrHostOffline
	}
	return conn, nil
}

// mobileOpenEventsStream implements the mobile_v2.go wire contract directly:
// after opening a yamux stream, relayd writes one EventsSubscribeHead JSONL
// header. This is intentionally not an RPCRequest envelope; hostd answers with
// a long-lived sequence of EventStreamFrame JSONL objects rather than one RPC
// response.
func (s *Server) mobileOpenEventsStream(hostID string, head protocol.EventsSubscribeHead) (*yamux.Stream, error) {
	conn, err := s.mobileHostConn(hostID)
	if err != nil {
		return nil, err
	}
	stream, err := conn.session.OpenStream()
	if err != nil {
		return nil, mobileErrHostOffline
	}
	head.Kind = protocol.StreamKindEvents
	// Inside the already-authenticated host tunnel the subscribe type may be
	// omitted according to the protocol contract.
	head.Type = ""
	_ = stream.SetWriteDeadline(time.Now().Add(mobileEventsHeadTimeout))
	if err := protocol.WriteJSONLine(stream, head); err != nil {
		_ = stream.Close()
		return nil, mobileErrHostOffline
	}
	// The subscription head is the only relay-to-host write on this stream;
	// clear the temporary connect-time budget so it can live indefinitely.
	_ = stream.SetWriteDeadline(time.Time{})
	return stream, nil
}

func mobileWriteHostStreamError(w http.ResponseWriter, err error) {
	if errors.Is(err, mobileErrHostNotFound) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "host not found"})
		return
	}
	writeJSON(w, http.StatusBadGateway, map[string]string{"error": "host offline or tunnel unavailable"})
}

func (s *Server) mobileHandleEventsSSE(w http.ResponseWriter, r *http.Request, hostID string, head protocol.EventsSubscribeHead) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "streaming is not supported by this response writer"})
		return
	}
	stream, err := s.mobileOpenEventsStream(hostID, head)
	if err != nil {
		mobileWriteHostStreamError(w, err)
		return
	}
	defer stream.Close()

	header := w.Header()
	header.Set("Content-Type", "text/event-stream")
	header.Set("Cache-Control", "no-cache")
	header.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()

	stop := context.AfterFunc(r.Context(), func() { _ = stream.Close() })
	defer stop()

	reader := mobileNewEventFrameReader(stream)
	for {
		line, err := reader.readFrame(r.Context().Done())
		if err != nil {
			if errors.Is(err, io.EOF) || errors.Is(err, mobileErrEventsClientClosed) || r.Context().Err() != nil {
				return
			}
			mobileWriteSSEError(w, flusher, "upstream_interrupted", "host event stream interrupted")
			return
		}
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		payload, frameType, err := mobileParseEventFrame(line)
		if err != nil {
			mobileWriteSSEError(w, flusher, "upstream_frame_invalid", "host event stream sent an invalid frame")
			return
		}
		if err := mobileWriteSSEFrame(w, frameType, payload); err != nil {
			return
		}
		flusher.Flush()
	}
}

func mobileWriteSSEError(w http.ResponseWriter, flusher http.Flusher, code, message string) {
	payload := mobileEventErrorFrameBytes(code, message, true)
	// The generated error frame contains only fixed relay-side metadata, never
	// upstream event content.
	_ = mobileWriteSSEFrame(w, protocol.EventStreamFrameTypeError, payload)
	flusher.Flush()
}

func mobileWriteSSEFrame(w io.Writer, frameType protocol.EventStreamFrameType, payload []byte) error {
	safeFrameType := mobileSafeSSEventType(frameType)
	var out bytes.Buffer
	out.Grow(len(safeFrameType) + len(payload) + 16)
	out.WriteString("event: ")
	out.WriteString(safeFrameType)
	out.WriteByte('\n')
	out.WriteString("data: ")
	out.Write(payload)
	out.WriteString("\n\n")
	_, err := w.Write(out.Bytes())
	return err
}

func mobileSafeSSEventType(frameType protocol.EventStreamFrameType) string {
	if frameType == "" || len(frameType) > 64 {
		return "message"
	}
	for _, r := range frameType {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' || r == '.' {
			continue
		}
		return "message"
	}
	return string(frameType)
}

func (s *Server) mobileHandleEventsWSS(w http.ResponseWriter, r *http.Request, hostID string, head protocol.EventsSubscribeHead) {
	headerToken := bearerToken(r)
	preauthenticated := false
	if headerToken != "" {
		if !s.mobileOwnerCredentialValid(headerToken) {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid owner token"})
			return
		}
		preauthenticated = true
		// Non-browser clients that can set Authorization receive normal HTTP
		// errors before the upgrade. Browser clients use the auth frame below.
		if _, err := s.mobileHostConn(hostID); err != nil {
			mobileWriteHostStreamError(w, err)
			return
		}
	}

	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(mobileEventsMaxControlFrame)

	if !preauthenticated && !s.mobileAuthenticateEventsWSS(conn) {
		return
	}
	if err := mobileWriteWSSBytes(conn, mobileEventControlFrameBytes(protocol.EventStreamFrameTypeAuthOK)); err != nil {
		return
	}

	stream, err := s.mobileOpenEventsStream(hostID, head)
	if err != nil {
		code := "host_offline"
		message := "host offline or tunnel unavailable"
		closeCode := websocket.StatusCode(protocol.CloseTunnelGone)
		if errors.Is(err, mobileErrHostNotFound) {
			code = "host_not_found"
			message = "host not found"
			closeCode = protocol.CloseBadRequest
		}
		_ = mobileWriteWSSBytes(conn, mobileEventErrorFrameBytes(code, message, true))
		_ = conn.Close(closeCode, message)
		return
	}
	defer stream.Close()

	clientDone := s.mobileStartEventsWSSControlReader(conn, head)
	go func() {
		<-clientDone
		_ = stream.Close()
	}()

	pumpErr := mobilePumpEventsToWSS(stream, conn, clientDone)
	if pumpErr == nil || errors.Is(pumpErr, mobileErrEventsClientClosed) {
		_ = conn.Close(websocket.StatusNormalClosure, "event stream ended")
		return
	}
	if errors.Is(pumpErr, mobileErrEventFrameInvalid) || errors.Is(pumpErr, mobileErrEventFrameTooLarge) || errors.Is(pumpErr, io.ErrUnexpectedEOF) {
		_ = mobileWriteWSSBytes(conn, mobileEventErrorFrameBytes("upstream_frame_invalid", "host event stream sent an invalid frame", true))
	}
	_ = conn.Close(websocket.StatusInternalError, "event stream failed")
}

func (s *Server) mobileAuthenticateEventsWSS(conn *websocket.Conn) bool {
	ctx, cancel := context.WithTimeout(context.Background(), mobileEventsAuthTimeout)
	typ, data, err := conn.Read(ctx)
	cancel()
	if err != nil {
		_ = conn.Close(protocol.CloseAuthExpired, "authentication required")
		return false
	}
	if typ != websocket.MessageText {
		_ = conn.Close(protocol.CloseBadRequest, "authentication frame must be text")
		return false
	}
	var frame protocol.EventsWSSAuthFrame
	if err := json.Unmarshal(data, &frame); err != nil || frame.Type != protocol.EventStreamFrameTypeAuth || frame.Token == "" {
		_ = conn.Close(protocol.CloseBadRequest, "invalid authentication frame")
		return false
	}
	if !s.mobileOwnerCredentialValid(frame.Token) {
		_ = conn.Close(protocol.CloseForbidden, "invalid owner token")
		return false
	}
	return true
}

// mobileStartEventsWSSControlReader keeps reading so ping/pong/close frames are
// processed and a browser close promptly tears down the yamux stream. The query
// string already opened the authoritative subscription, so post-auth data frames
// are accepted only as duplicate auth/subscribe control frames; anything else is
// a protocol violation. Frame contents are inspected transiently and never logged.
func (s *Server) mobileStartEventsWSSControlReader(conn *websocket.Conn, expected protocol.EventsSubscribeHead) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		controlFrames := 0
		for {
			typ, data, err := conn.Read(context.Background())
			if err != nil {
				return
			}
			if typ != websocket.MessageText {
				_ = conn.Close(protocol.CloseBadRequest, "unexpected binary client frame")
				return
			}
			controlFrames++
			if controlFrames > 8 {
				_ = conn.Close(protocol.CloseBadRequest, "too many client control frames")
				return
			}
			var envelope struct {
				Type protocol.EventStreamFrameType `json:"type"`
			}
			if err := json.Unmarshal(data, &envelope); err != nil {
				_ = conn.Close(protocol.CloseBadRequest, "invalid client control frame")
				return
			}
			switch envelope.Type {
			case protocol.EventStreamFrameTypeAuth:
				var frame protocol.EventsWSSAuthFrame
				if err := json.Unmarshal(data, &frame); err != nil || frame.Token == "" || !s.mobileOwnerCredentialValid(frame.Token) {
					_ = conn.Close(protocol.CloseForbidden, "invalid owner token")
					return
				}
			case protocol.EventStreamFrameTypeSubscribe:
				var subscribe protocol.EventsSubscribeHead
				if err := json.Unmarshal(data, &subscribe); err != nil || subscribe.SessionID == "" {
					_ = conn.Close(protocol.CloseBadRequest, "invalid subscribe frame")
					return
				}
				if subscribe.Kind != "" && subscribe.Kind != protocol.StreamKindEvents {
					_ = conn.Close(protocol.CloseBadRequest, "invalid subscribe kind")
					return
				}
				if subscribe.SessionID != expected.SessionID || subscribe.SinceSeq != expected.SinceSeq ||
					subscribe.IncludeSnapshot != expected.IncludeSnapshot || subscribe.HeartbeatIntervalMs != expected.HeartbeatIntervalMs {
					_ = conn.Close(protocol.CloseBadRequest, "subscribe frame does not match the authoritative URL subscription")
					return
				}
			default:
				_ = conn.Close(protocol.CloseBadRequest, "unexpected client control frame")
				return
			}
		}
	}()
	return done
}

func mobilePumpEventsToWSS(stream *yamux.Stream, conn *websocket.Conn, clientDone <-chan struct{}) error {
	reader := mobileNewEventFrameReader(stream)
	for {
		line, err := reader.readFrame(clientDone)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		payload, _, err := mobileParseEventFrame(line)
		if err != nil {
			return err
		}
		if err := mobileWriteWSSBytes(conn, payload); err != nil {
			return err
		}
	}
}

func mobileWriteWSSBytes(conn *websocket.Conn, payload []byte) error {
	ctx, cancel := context.WithTimeout(context.Background(), mobileEventsWriteTimeout)
	defer cancel()
	return conn.Write(ctx, websocket.MessageText, payload)
}

func mobileEventControlFrameBytes(frameType protocol.EventStreamFrameType) []byte {
	payload, err := json.Marshal(protocol.EventStreamFrame{
		Type:       frameType,
		ServerTime: time.Now().UnixMilli(),
	})
	if err != nil {
		return []byte(`{"type":"error","code":"relay_internal","message":"event frame encoding failed","serverTime":0,"terminal":true}`)
	}
	return payload
}

func mobileEventErrorFrameBytes(code, message string, terminal bool) []byte {
	payload, err := json.Marshal(protocol.EventStreamFrame{
		Type:       protocol.EventStreamFrameTypeError,
		ServerTime: time.Now().UnixMilli(),
		Code:       code,
		Message:    message,
		Terminal:   terminal,
	})
	if err != nil {
		return []byte(`{"type":"error","code":"relay_internal","message":"event frame encoding failed","serverTime":0,"terminal":true}`)
	}
	return payload
}

type mobileEventFrameReader struct {
	stream  *yamux.Stream
	buf     bytes.Buffer
	scratch []byte
}

func mobileNewEventFrameReader(stream *yamux.Stream) *mobileEventFrameReader {
	return &mobileEventFrameReader{stream: stream, scratch: make([]byte, 32*1024)}
}

// readFrame reads exactly one newline-delimited upstream frame with a hard cap.
// yamux Close is only a half-close and does not reliably wake a locally blocked
// Read, so reads use a short deadline purely as a cancellation poll. Partial
// frame bytes stay in the bounded in-memory buffer across those timeouts; they
// are never logged or persisted. The pending buffer is hard-capped at one
// maximum-size wire frame and the fixed scratch is 32 KiB, so slow-browser
// backpressure stays inside yamux flow control instead of relay memory.
func (r *mobileEventFrameReader) readFrame(done <-chan struct{}) ([]byte, error) {
	for {
		if mobileEventsDoneClosed(done) {
			return nil, mobileErrEventsClientClosed
		}
		if newline := bytes.IndexByte(r.buf.Bytes(), '\n'); newline >= 0 {
			frame := append([]byte(nil), r.buf.Bytes()[:newline+1]...)
			r.buf.Next(newline + 1)
			// A single large frame must not pin its capacity for the lifetime of
			// an otherwise idle long-lived subscription.
			if r.buf.Len() == 0 && r.buf.Cap() > 512*1024 {
				r.buf = bytes.Buffer{}
			}
			return frame, nil
		}
		// At this point no newline exists in the buffer. Len==max+2 therefore
		// already represents non-newline payload beyond the hard frame cap.
		if r.buf.Len() >= mobileEventsMaxFrameBytes+2 {
			return nil, mobileErrEventFrameTooLarge
		}

		_ = r.stream.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		n, readErr := r.stream.Read(r.scratch)
		if n > 0 {
			if r.buf.Len()+n > mobileEventsMaxFrameBytes+2 {
				return nil, mobileErrEventFrameTooLarge
			}
			_, _ = r.buf.Write(r.scratch[:n])
		}
		if readErr == nil {
			continue
		}
		if errors.Is(readErr, yamux.ErrTimeout) {
			continue
		}
		if errors.Is(readErr, io.EOF) {
			if r.buf.Len() == 0 {
				return nil, io.EOF
			}
			return nil, io.ErrUnexpectedEOF
		}
		return nil, readErr
	}
}

func mobileEventsDoneClosed(done <-chan struct{}) bool {
	if done == nil {
		return false
	}
	select {
	case <-done:
		return true
	default:
		return false
	}
}

func mobileParseEventFrame(line []byte) ([]byte, protocol.EventStreamFrameType, error) {
	payload := bytes.TrimSpace(line)
	if len(payload) == 0 || len(payload) > mobileEventsMaxFrameBytes {
		return nil, "", mobileErrEventFrameInvalid
	}
	var meta struct {
		Type protocol.EventStreamFrameType `json:"type"`
	}
	if err := json.Unmarshal(payload, &meta); err != nil || meta.Type == "" {
		return nil, "", mobileErrEventFrameInvalid
	}
	return payload, meta.Type, nil
}
