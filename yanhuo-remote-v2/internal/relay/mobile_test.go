package relay

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"

	"yanhuo-remote-v2/internal/protocol"
)

type mobileTestAcceptedStream struct {
	stream *yamux.Stream
	err    error
}

func mobileTestNewServer(t *testing.T) (*Server, string, string) {
	t.Helper()
	statePath := filepath.Join(t.TempDir(), "relay.json")
	server, err := NewServer(statePath, "")
	if err != nil {
		t.Fatal(err)
	}
	return server, server.BootstrapToken(), statePath
}

func mobileTestAddHost(t *testing.T, server *Server, id, name string) registeredHost {
	t.Helper()
	host := registeredHost{
		ID:        id,
		Name:      name,
		TokenHash: hashToken("yh_device_mobile_test"),
		CreatedAt: time.Now(),
	}
	server.mu.Lock()
	server.state.Hosts = append(server.state.Hosts, host)
	err := server.saveStateLocked()
	server.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	return host
}

func mobileTestYamuxSessions(t *testing.T) (*yamux.Session, *yamux.Session) {
	t.Helper()
	relayNet, hostNet := net.Pipe()
	relaySession, err := yamux.Client(relayNet, protocol.YamuxConfig())
	if err != nil {
		t.Fatal(err)
	}
	hostSession, err := yamux.Server(hostNet, protocol.YamuxConfig())
	if err != nil {
		_ = relaySession.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = relaySession.Close()
		_ = hostSession.Close()
	})
	return relaySession, hostSession
}

func mobileTestAttachHostSession(t *testing.T, server *Server, host registeredHost) *yamux.Session {
	t.Helper()
	relaySession, hostSession := mobileTestYamuxSessions(t)
	server.mu.Lock()
	server.hosts[host.ID] = &hostConn{registered: host, session: relaySession, connected: time.Now()}
	server.mu.Unlock()
	return hostSession
}

func mobileTestAcceptStream(t *testing.T, session *yamux.Session) <-chan mobileTestAcceptedStream {
	t.Helper()
	accepted := make(chan mobileTestAcceptedStream, 1)
	go func() {
		stream, err := session.AcceptStream()
		accepted <- mobileTestAcceptedStream{stream: stream, err: err}
	}()
	return accepted
}

func mobileTestReadSubscribeHead(t *testing.T, reader *bufio.Reader) protocol.EventsSubscribeHead {
	t.Helper()
	line, err := reader.ReadBytes('\n')
	if err != nil {
		t.Fatalf("read subscribe head: %v", err)
	}
	var head protocol.EventsSubscribeHead
	if err := json.Unmarshal(line, &head); err != nil {
		t.Fatalf("decode subscribe head: %v", err)
	}
	return head
}

func mobileTestExpectRemoteClose(t *testing.T, reader *bufio.Reader, stream *yamux.Stream) {
	t.Helper()
	_ = stream.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, err := reader.ReadByte()
	if err == nil {
		t.Fatal("host-side events stream unexpectedly produced more data")
	}
	if errors.Is(err, yamux.ErrTimeout) {
		t.Fatal("relay did not close the host-side events stream before the deadline")
	}
}

func mobileTestInvokeManage(server *Server, method, target, owner, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	if owner != "" {
		req.Header.Set("Authorization", "Bearer "+owner)
	}
	recorder := httptest.NewRecorder()
	server.handleMobileHostManage(recorder, req)
	return recorder
}

func mobileTestInvokeEvents(server *Server, target, owner, accept string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, target, nil)
	if owner != "" {
		req.Header.Set("Authorization", "Bearer "+owner)
	}
	if accept != "" {
		req.Header.Set("Accept", accept)
	}
	recorder := httptest.NewRecorder()
	server.handleMobileHostEvents(recorder, req)
	return recorder
}

func TestStaticCacheControlForPath(t *testing.T) {
	tests := []struct {
		path string
		want string
	}{
		{path: "/index.html", want: staticCacheNoCache},
		{path: `C:\web\sw.js`, want: staticCacheNoCache},
		{path: "/assets/index-a1b2c3d4.js", want: staticCacheImmutableYear},
		{path: `D:\web\assets\vendor-abcdef12.css`, want: staticCacheImmutableYear},
		{path: "/static/app.0123456789abcdef.wasm", want: staticCacheImmutableYear},
		{path: "/manifest.webmanifest", want: staticCacheShort},
		{path: "/favicon.png", want: staticCacheShort},
	}
	for _, test := range tests {
		if got := staticCacheControlForPath(test.path); got != test.want {
			t.Errorf("staticCacheControlForPath(%q)=%q want %q", test.path, got, test.want)
		}
	}
}

func TestMobileAcceptsEventStreamHonorsQValues(t *testing.T) {
	for _, test := range []struct {
		accept string
		want   bool
	}{
		{accept: "text/event-stream", want: true},
		{accept: "application/json, text/event-stream;q=0.5", want: true},
		{accept: "text/event-stream;q=0", want: false},
		{accept: "application/json", want: false},
		{accept: "*/*", want: true},
	} {
		req := httptest.NewRequest(http.MethodGet, "http://example.test/", nil)
		req.Header.Set("Accept", test.accept)
		if got := mobileAcceptsEventStream(req); got != test.want {
			t.Errorf("mobileAcceptsEventStream(%q)=%v want %v", test.accept, got, test.want)
		}
	}
}

func TestMobileEventsSubscriptionQueryContract(t *testing.T) {
	head, err := mobileEventsSubscriptionFromQuery(url.Values{
		"sessionId":           {"sess-mobile"},
		"sinceSeq":            {"-1"},
		"heartbeatIntervalMs": {"1"},
	})
	if err != nil {
		t.Fatalf("valid contract query rejected: %v", err)
	}
	if head.SessionID != "sess-mobile" || head.SinceSeq != -1 || head.HeartbeatIntervalMs != 1 {
		t.Fatalf("unexpected parsed subscribe head: %+v", head)
	}
	if _, err := mobileEventsSubscriptionFromQuery(url.Values{
		"sessionId":           {"sess-mobile"},
		"heartbeatIntervalMs": {"-1"},
	}); err == nil {
		t.Fatal("negative heartbeatIntervalMs was accepted")
	}
}

func TestMobileHostPatchRenameAndValidation(t *testing.T) {
	server, owner, statePath := mobileTestNewServer(t)
	host := mobileTestAddHost(t, server, "host_mobile_patch", "old name")

	recorder := mobileTestInvokeManage(server, http.MethodPatch, "http://example.test/api/hosts/"+host.ID, owner, `{"name":"  renamed host  "}`)
	if recorder.Code != http.StatusOK {
		t.Fatalf("patch status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if bytes.Contains(recorder.Body.Bytes(), []byte("tokenHash")) || bytes.Contains(recorder.Body.Bytes(), []byte("TokenHash")) {
		t.Fatalf("patch response leaks token hash: %s", recorder.Body.String())
	}
	var summary protocol.HostSummary
	if err := json.Unmarshal(recorder.Body.Bytes(), &summary); err != nil {
		t.Fatal(err)
	}
	if summary.ID != host.ID || summary.Name != "renamed host" {
		t.Fatalf("unexpected patch summary: %+v", summary)
	}
	persisted, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(persisted, []byte("renamed host")) {
		t.Fatalf("rename was not persisted: %s", persisted)
	}

	// Repeating the same write is safe and returns the same successful resource.
	recorder = mobileTestInvokeManage(server, http.MethodPatch, "http://example.test/api/hosts/"+host.ID, owner, `{"name":"renamed host"}`)
	if recorder.Code != http.StatusOK {
		t.Fatalf("idempotent patch status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	for _, body := range []string{`{"name":"   "}`, `{"name":"` + strings.Repeat("x", mobileHostNameMaxRunes+1) + `"}`, `{"name":"bad\nname"}`} {
		recorder = mobileTestInvokeManage(server, http.MethodPatch, "http://example.test/api/hosts/"+host.ID, owner, body)
		if recorder.Code != http.StatusBadRequest {
			t.Fatalf("invalid patch body %q status=%d", body, recorder.Code)
		}
	}
	recorder = mobileTestInvokeManage(server, http.MethodPatch, "http://example.test/api/hosts/"+host.ID, "bad-owner", `{"name":"x"}`)
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated patch status=%d", recorder.Code)
	}
	recorder = mobileTestInvokeManage(server, http.MethodPatch, "http://example.test/api/hosts/host_missing", owner, `{"name":"x"}`)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("missing host patch status=%d", recorder.Code)
	}
}

func TestMobileHostDeleteUnpairsAndClosesTunnel(t *testing.T) {
	server, owner, statePath := mobileTestNewServer(t)
	host := mobileTestAddHost(t, server, "host_mobile_delete", "delete me")
	if server.hosts[host.ID] != nil {
		t.Fatalf("unexpected pre-existing host connection")
	}
	mobileTestAttachHostSession(t, server, host)

	server.mu.Lock()
	conn := server.hosts[host.ID]
	server.mu.Unlock()
	if conn == nil || conn.session == nil {
		t.Fatal("fake host tunnel was not attached")
	}

	recorder := mobileTestInvokeManage(server, http.MethodDelete, "http://example.test/api/hosts/"+host.ID, owner, "")
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var deleteResponse mobileHostDeleteResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &deleteResponse); err != nil {
		t.Fatal(err)
	}
	if !deleteResponse.OK || !deleteResponse.Deleted || deleteResponse.HostID != host.ID {
		t.Fatalf("unexpected delete response: %+v", deleteResponse)
	}
	if !conn.session.IsClosed() {
		t.Fatal("delete did not close the online yamux tunnel")
	}

	persisted, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(persisted, []byte(host.ID)) {
		t.Fatalf("host id still persisted after delete: %s", persisted)
	}

	// DELETE is idempotent for retrying mobile clients: the second request is
	// still a success, but reports that this particular request deleted nothing.
	recorder = mobileTestInvokeManage(server, http.MethodDelete, "http://example.test/api/hosts/"+host.ID, owner, "")
	if recorder.Code != http.StatusOK {
		t.Fatalf("repeat delete status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &deleteResponse); err != nil {
		t.Fatal(err)
	}
	if !deleteResponse.OK || deleteResponse.Deleted {
		t.Fatalf("unexpected repeat delete response: %+v", deleteResponse)
	}

	recorder = mobileTestInvokeManage(server, http.MethodDelete, "http://example.test/api/hosts/"+host.ID, "bad-owner", "")
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated delete status=%d", recorder.Code)
	}
}

func TestMobileEventFrameReaderHardCap(t *testing.T) {
	relaySession, hostSession := mobileTestYamuxSessions(t)
	relayStream, err := relaySession.OpenStream()
	if err != nil {
		t.Fatal(err)
	}
	accepted := mobileTestAcceptStream(t, hostSession)
	var upstream mobileTestAcceptedStream
	select {
	case upstream = <-accepted:
	case <-time.After(3 * time.Second):
		t.Fatal("host did not accept cap-test stream")
	}
	if upstream.err != nil {
		t.Fatal(upstream.err)
	}

	reader := mobileNewEventFrameReader(relayStream)
	readResult := make(chan error, 1)
	go func() {
		_, err := reader.readFrame(nil)
		readResult <- err
	}()
	oversized := bytes.Repeat([]byte("a"), mobileEventsMaxFrameBytes+3) // deliberately no newline
	writeDone := make(chan error, 1)
	go func() {
		_, err := upstream.stream.Write(oversized)
		writeDone <- err
	}()

	select {
	case err := <-readResult:
		if !errors.Is(err, mobileErrEventFrameTooLarge) {
			t.Fatalf("oversized frame error=%v want %v", err, mobileErrEventFrameTooLarge)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("oversized frame was not rejected before the deadline")
	}
	_ = relayStream.Close()
	_ = upstream.stream.Close()
	select {
	case <-writeDone:
	case <-time.After(2 * time.Second):
		t.Fatal("oversized writer did not unblock after stream close")
	}
}

func TestMobileEventsRejectsBadAuthTokenQueryAndOfflineHost(t *testing.T) {
	server, owner, _ := mobileTestNewServer(t)
	host := mobileTestAddHost(t, server, "host_mobile_events", "events host")
	base := "http://example.test/api/hosts/" + host.ID + "/events?sessionId=sess-mobile&sinceSeq=3"

	recorder := mobileTestInvokeEvents(server, base, "", "text/event-stream")
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("missing auth SSE status=%d", recorder.Code)
	}
	recorder = mobileTestInvokeEvents(server, base, "bad-owner", "text/event-stream")
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("bad auth SSE status=%d", recorder.Code)
	}

	withTokenQuery := base + "&token=" + owner
	recorder = mobileTestInvokeEvents(server, withTokenQuery, owner, "text/event-stream")
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("token query status=%d", recorder.Code)
	}
	if !strings.Contains(recorder.Body.String(), "auth frame") || strings.Contains(recorder.Body.String(), owner) {
		t.Fatalf("token query response is unsafe or unclear: %s", recorder.Body.String())
	}

	badSeq := "http://example.test/api/hosts/" + host.ID + "/events?sessionId=sess-mobile&sinceSeq=not-a-number"
	recorder = mobileTestInvokeEvents(server, badSeq, owner, "text/event-stream")
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("malformed sinceSeq status=%d", recorder.Code)
	}

	missing := "http://example.test/api/hosts/host_missing/events?sessionId=sess-mobile"
	recorder = mobileTestInvokeEvents(server, missing, owner, "text/event-stream")
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("missing host status=%d", recorder.Code)
	}

	// The host is registered but has no live tunnel, so SSE receives a clear
	// gateway error before any response body is started.
	recorder = mobileTestInvokeEvents(server, base, owner, "text/event-stream")
	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("offline host status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestMobileEventsSSEForwardsJSONLFrames(t *testing.T) {
	server, owner, _ := mobileTestNewServer(t)
	host := mobileTestAddHost(t, server, "host_mobile_sse", "sse host")
	hostSession := mobileTestAttachHostSession(t, server, host)
	accepted := mobileTestAcceptStream(t, hostSession)

	req := httptest.NewRequest(http.MethodGet, "http://example.test/api/hosts/"+host.ID+"/events?sessionId=sess-mobile&sinceSeq=7", nil)
	req.Header.Set("Authorization", "Bearer "+owner)
	req.Header.Set("Accept", "text/event-stream")
	recorder := httptest.NewRecorder()
	handlerDone := make(chan struct{})
	go func() {
		defer close(handlerDone)
		server.handleMobileHostEvents(recorder, req)
	}()

	var upstream mobileTestAcceptedStream
	select {
	case upstream = <-accepted:
	case <-time.After(3 * time.Second):
		t.Fatal("relay did not open the events yamux stream")
	}
	if upstream.err != nil {
		t.Fatalf("accept events stream: %v", upstream.err)
	}
	reader := bufio.NewReader(upstream.stream)
	head := mobileTestReadSubscribeHead(t, reader)
	if head.Kind != protocol.StreamKindEvents || head.Type != "" || head.SessionID != "sess-mobile" || head.SinceSeq != 7 {
		t.Fatalf("unexpected events subscribe head: %+v", head)
	}

	journalFrame := `{"type":"journal","sessionId":"sess-mobile","event":{"sessionId":"sess-mobile","seq":8,"eventType":"agent_message","payloadJson":"{}","createdAt":1},"serverTime":2}`
	heartbeatFrame := `{"type":"heartbeat","lastSeq":8,"serverTime":3}`
	if _, err := upstream.stream.Write([]byte(journalFrame + "\n" + heartbeatFrame + "\n")); err != nil {
		t.Fatalf("write upstream frames: %v", err)
	}
	_ = upstream.stream.Close()

	select {
	case <-handlerDone:
	case <-time.After(3 * time.Second):
		t.Fatal("SSE handler did not finish after upstream EOF")
	}
	if recorder.Code != http.StatusOK {
		t.Fatalf("SSE status=%d body=%q", recorder.Code, recorder.Body.String())
	}
	if got := recorder.Header().Get("Content-Type"); got != "text/event-stream" {
		t.Fatalf("SSE content-type=%q", got)
	}
	if got := recorder.Header().Get("Cache-Control"); got != "no-cache" {
		t.Fatalf("SSE cache-control=%q", got)
	}
	body := recorder.Body.String()
	wantJournal := "event: journal\ndata: " + journalFrame + "\n\n"
	wantHeartbeat := "event: heartbeat\ndata: " + heartbeatFrame + "\n\n"
	if !strings.Contains(body, wantJournal) || !strings.Contains(body, wantHeartbeat) {
		t.Fatalf("SSE body missing exact frames\nwant journal: %q\nwant heartbeat: %q\ngot: %q", wantJournal, wantHeartbeat, body)
	}
}

func TestMobileEventsSSEMalformedUpstreamFrameDoesNotEchoContent(t *testing.T) {
	server, owner, _ := mobileTestNewServer(t)
	host := mobileTestAddHost(t, server, "host_mobile_sse_bad_frame", "sse bad frame host")
	hostSession := mobileTestAttachHostSession(t, server, host)
	accepted := mobileTestAcceptStream(t, hostSession)

	req := httptest.NewRequest(http.MethodGet, "http://example.test/api/hosts/"+host.ID+"/events?sessionId=sess-mobile", nil)
	req.Header.Set("Authorization", "Bearer "+owner)
	req.Header.Set("Accept", "text/event-stream")
	recorder := httptest.NewRecorder()
	handlerDone := make(chan struct{})
	go func() {
		defer close(handlerDone)
		server.handleMobileHostEvents(recorder, req)
	}()

	var upstream mobileTestAcceptedStream
	select {
	case upstream = <-accepted:
	case <-time.After(3 * time.Second):
		t.Fatal("relay did not open the events yamux stream")
	}
	if upstream.err != nil {
		t.Fatalf("accept events stream: %v", upstream.err)
	}
	reader := bufio.NewReader(upstream.stream)
	_ = mobileTestReadSubscribeHead(t, reader)

	const sentinel = "SECRET-DO-NOT-ECHO"
	malformed := `{"type":"journal","payloadJson":"` + sentinel + `"`
	if _, err := upstream.stream.Write([]byte(malformed + "\n")); err != nil {
		t.Fatalf("write malformed upstream frame: %v", err)
	}
	select {
	case <-handlerDone:
	case <-time.After(3 * time.Second):
		t.Fatal("SSE handler did not finish after a malformed upstream frame")
	}
	body := recorder.Body.String()
	if strings.Contains(body, sentinel) {
		t.Fatalf("malformed upstream content leaked into SSE response: %q", body)
	}
	if !strings.Contains(body, "upstream_frame_invalid") {
		t.Fatalf("SSE response missing fixed terminal error frame: %q", body)
	}
}

func TestMobileEventsSSEClientCancelClosesYamuxStream(t *testing.T) {
	server, owner, _ := mobileTestNewServer(t)
	host := mobileTestAddHost(t, server, "host_mobile_sse_cancel", "sse cancel host")
	hostSession := mobileTestAttachHostSession(t, server, host)
	accepted := mobileTestAcceptStream(t, hostSession)

	requestCtx, cancelRequest := context.WithCancel(context.Background())
	req := httptest.NewRequest(http.MethodGet, "http://example.test/api/hosts/"+host.ID+"/events?sessionId=sess-mobile", nil).WithContext(requestCtx)
	req.Header.Set("Authorization", "Bearer "+owner)
	req.Header.Set("Accept", "text/event-stream")
	recorder := httptest.NewRecorder()
	handlerDone := make(chan struct{})
	go func() {
		defer close(handlerDone)
		server.handleMobileHostEvents(recorder, req)
	}()

	var upstream mobileTestAcceptedStream
	select {
	case upstream = <-accepted:
	case <-time.After(3 * time.Second):
		t.Fatal("relay did not open the events yamux stream")
	}
	if upstream.err != nil {
		t.Fatalf("accept events stream: %v", upstream.err)
	}
	reader := bufio.NewReader(upstream.stream)
	_ = mobileTestReadSubscribeHead(t, reader)

	cancelRequest()
	select {
	case <-handlerDone:
	case <-time.After(2 * time.Second):
		t.Fatal("SSE handler did not stop after client cancellation")
	}
	mobileTestExpectRemoteClose(t, reader, upstream.stream)
}

func TestMobileEventsWSSAuthFrameAndForwarding(t *testing.T) {
	server, owner, _ := mobileTestNewServer(t)
	host := mobileTestAddHost(t, server, "host_mobile_wss", "wss host")
	hostSession := mobileTestAttachHostSession(t, server, host)
	accepted := mobileTestAcceptStream(t, hostSession)

	mux := http.NewServeMux()
	mux.HandleFunc("/api/hosts/", server.handleMobileHostEvents)
	httpServer := httptest.NewServer(mux)
	defer httpServer.Close()

	wsURL := strings.Replace(httpServer.URL, "http://", "ws://", 1) + "/api/hosts/" + host.ID + "/events?sessionId=sess-mobile&sinceSeq=7"
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial events websocket: %v", err)
	}
	defer conn.CloseNow()

	authFrame, _ := json.Marshal(protocol.EventsWSSAuthFrame{Type: protocol.EventStreamFrameTypeAuth, Token: owner})
	if err := conn.Write(ctx, websocket.MessageText, authFrame); err != nil {
		t.Fatalf("write auth frame: %v", err)
	}
	typ, authOKPayload, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("read authOk: %v", err)
	}
	if typ != websocket.MessageText {
		t.Fatalf("authOk message type=%v", typ)
	}
	var authOK protocol.EventStreamFrame
	if err := json.Unmarshal(authOKPayload, &authOK); err != nil {
		t.Fatal(err)
	}
	if authOK.Type != protocol.EventStreamFrameTypeAuthOK {
		t.Fatalf("first WSS frame type=%q want authOk", authOK.Type)
	}

	// The URL query remains authoritative, but a duplicate standards-shaped
	// subscribe frame is tolerated for clients implementing the full WSS contract.
	subscribeFrame, _ := json.Marshal(protocol.EventsSubscribeHead{Kind: protocol.StreamKindEvents, Type: protocol.EventStreamFrameTypeSubscribe, SessionID: "sess-mobile", SinceSeq: 7})
	if err := conn.Write(ctx, websocket.MessageText, subscribeFrame); err != nil {
		t.Fatalf("write duplicate subscribe frame: %v", err)
	}

	var upstream mobileTestAcceptedStream
	select {
	case upstream = <-accepted:
	case <-time.After(3 * time.Second):
		t.Fatal("relay did not open the events yamux stream")
	}
	if upstream.err != nil {
		t.Fatalf("accept events stream: %v", upstream.err)
	}
	reader := bufio.NewReader(upstream.stream)
	head := mobileTestReadSubscribeHead(t, reader)
	if head.Kind != protocol.StreamKindEvents || head.Type != "" || head.SessionID != "sess-mobile" || head.SinceSeq != 7 {
		t.Fatalf("unexpected events subscribe head: %+v", head)
	}

	journalFrame := `{"type":"journal","sessionId":"sess-mobile","event":{"sessionId":"sess-mobile","seq":8,"eventType":"agent_message","payloadJson":"{}","createdAt":1},"serverTime":2}`
	if _, err := upstream.stream.Write([]byte(journalFrame + "\n")); err != nil {
		t.Fatalf("write upstream journal frame: %v", err)
	}
	typ, forwarded, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("read forwarded frame: %v", err)
	}
	if typ != websocket.MessageText || string(forwarded) != journalFrame {
		t.Fatalf("forwarded frame type=%v payload=%q want %q", typ, forwarded, journalFrame)
	}
	_ = conn.Close(websocket.StatusNormalClosure, "test done")
}

func TestMobileEventsWSSClientCloseClosesYamuxStream(t *testing.T) {
	server, owner, _ := mobileTestNewServer(t)
	host := mobileTestAddHost(t, server, "host_mobile_wss_close", "wss close host")
	hostSession := mobileTestAttachHostSession(t, server, host)
	accepted := mobileTestAcceptStream(t, hostSession)

	mux := http.NewServeMux()
	mux.HandleFunc("/api/hosts/", server.handleMobileHostEvents)
	httpServer := httptest.NewServer(mux)
	defer httpServer.Close()

	wsURL := strings.Replace(httpServer.URL, "http://", "ws://", 1) + "/api/hosts/" + host.ID + "/events?sessionId=sess-mobile"
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial events websocket: %v", err)
	}
	authFrame, _ := json.Marshal(protocol.EventsWSSAuthFrame{Type: protocol.EventStreamFrameTypeAuth, Token: owner})
	if err := conn.Write(ctx, websocket.MessageText, authFrame); err != nil {
		t.Fatalf("write auth frame: %v", err)
	}
	if _, _, err := conn.Read(ctx); err != nil {
		t.Fatalf("read authOk: %v", err)
	}

	var upstream mobileTestAcceptedStream
	select {
	case upstream = <-accepted:
	case <-time.After(3 * time.Second):
		t.Fatal("relay did not open the events yamux stream")
	}
	if upstream.err != nil {
		t.Fatalf("accept events stream: %v", upstream.err)
	}
	reader := bufio.NewReader(upstream.stream)
	_ = mobileTestReadSubscribeHead(t, reader)

	if err := conn.Close(websocket.StatusNormalClosure, "test done"); err != nil {
		t.Fatalf("close client websocket: %v", err)
	}
	mobileTestExpectRemoteClose(t, reader, upstream.stream)
}

func TestMobileEventsWSSHeaderAuthGetsOfflineHTTPError(t *testing.T) {
	server, owner, _ := mobileTestNewServer(t)
	host := mobileTestAddHost(t, server, "host_mobile_wss_offline", "offline wss host")

	mux := http.NewServeMux()
	mux.HandleFunc("/api/hosts/", server.handleMobileHostEvents)
	httpServer := httptest.NewServer(mux)
	defer httpServer.Close()

	wsURL := strings.Replace(httpServer.URL, "http://", "ws://", 1) + "/api/hosts/" + host.ID + "/events?sessionId=sess-mobile"
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	header := http.Header{}
	header.Set("Authorization", "Bearer "+owner)
	conn, response, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPHeader: header})
	if err == nil {
		_ = conn.CloseNow()
		t.Fatal("offline host websocket unexpectedly upgraded")
	}
	if response == nil || response.StatusCode != http.StatusBadGateway {
		status := 0
		if response != nil {
			status = response.StatusCode
		}
		t.Fatalf("offline header-authenticated WSS status=%d err=%v", status, err)
	}
}

func TestMobileEventsWSSRejectsBadAuthFrame(t *testing.T) {
	server, _, _ := mobileTestNewServer(t)
	host := mobileTestAddHost(t, server, "host_mobile_bad_wss", "wss host")

	mux := http.NewServeMux()
	mux.HandleFunc("/api/hosts/", server.handleMobileHostEvents)
	httpServer := httptest.NewServer(mux)
	defer httpServer.Close()

	wsURL := strings.Replace(httpServer.URL, "http://", "ws://", 1) + "/api/hosts/" + host.ID + "/events?sessionId=sess-mobile"
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial events websocket: %v", err)
	}
	defer conn.CloseNow()
	badAuth, _ := json.Marshal(protocol.EventsWSSAuthFrame{Type: protocol.EventStreamFrameTypeAuth, Token: "bad-owner"})
	if err := conn.Write(ctx, websocket.MessageText, badAuth); err != nil {
		t.Fatalf("write bad auth frame: %v", err)
	}
	_, _, err = conn.Read(ctx)
	if err == nil {
		t.Fatal("bad auth frame unexpectedly kept the websocket open")
	}
	if status := websocket.CloseStatus(err); status != websocket.StatusCode(protocol.CloseForbidden) {
		t.Fatalf("bad auth close status=%v want %v", status, protocol.CloseForbidden)
	}
}
