package control

import (
	"context"
	"fmt"
	"github.com/coder/websocket"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestMissingPongRemovesUser(t *testing.T) {
	f := newIsolationFixture(t)
	rt := f.control.realtime
	rt.pingInterval, rt.pingTimeout = 30*time.Millisecond, 100*time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(f.server.URL, "http")+"/v2/user/events?token="+f.jwtA,
		&websocket.DialOptions{OnPingReceived: func(context.Context, []byte) bool { return false }})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	if _, _, err := conn.Read(ctx); err == nil || ctx.Err() != nil {
		t.Fatal("server did not disconnect silent peer")
	}
	for {
		rt.mu.Lock()
		n := len(rt.users[f.userA.ID])
		rt.mu.Unlock()
		if n == 0 {
			return
		}
		if ctx.Err() != nil {
			t.Fatal("stale socket still registered")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestSilentUserSocket(t *testing.T) {
	s := &Server{realtime: newRealtimeState()}
	c := &realtimeClient{status: "active"}
	s.realtime.users["u"] = map[*realtimeClient]bool{c: true}
	if s.hasForegroundUser("u") {
		t.Fatal("silent socket suppresses push")
	}
	r := s.realtime
	now := time.Now()
	r.now = func() time.Time { return now }
	r.observe(c, []byte("ping"))
	if s.hasForegroundUser("u") {
		t.Fatal("legacy heartbeat")
	}
	r.observe(c, []byte(`{"type":"visibility","visible":true}`))
	if !s.hasForegroundUser("u") {
		t.Fatal("visible")
	}
	now = now.Add(41 * time.Second)
	if s.hasForegroundUser("u") {
		t.Fatal("expired")
	}
	r.observe(c, []byte(`{"type":"visibility","visible":false}`))
	if s.hasForegroundUser("u") {
		t.Fatal("hidden")
	}
	var callbacks []func()
	r.after = func(d time.Duration, f func()) *time.Timer {
		if d != 2*time.Minute {
			t.Fatal(d)
		}
		callbacks = append(callbacks, f)
		return nil
	}
	count := 0
	for _, pending := range []bool{true, false} {
		for range 2 {
			s.scheduleReminder("u", publishedSessionEvent{}, func() bool { return pending }, func() { count++ })
		}
		if len(callbacks) != 1 {
			t.Fatal("duplicate timer")
		}
		callbacks[0]()
		callbacks = nil
	}
	if count != 1 {
		t.Fatal(count)
	}
}

func TestSilentSocketDeliversWebhook(t *testing.T) {
	testSocketWebhook(t, false)
}

func TestPongDoesNotSuppressWebhook(t *testing.T) {
	testSocketWebhook(t, true)
}

func testSocketWebhook(t *testing.T, visible bool) {
	f := newIsolationFixture(t)
	rt := f.control.realtime
	rt.pingInterval, rt.pingTimeout = 30*time.Millisecond, time.Second
	now := time.Now()
	rt.now = func() time.Time { return now }
	pings := make(chan struct{}, 4)
	opts := &websocket.DialOptions{OnPingReceived: func(context.Context, []byte) bool {
		select {
		case pings <- struct{}{}:
		default:
		}
		return true
	}}
	delivered := make(chan struct{}, 1)
	hook := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { delivered <- struct{}{}; w.WriteHeader(200) }))
	defer hook.Close()
	res, data := controlRequest(t, f, http.MethodPut, "/api/mobile/notify/config", f.jwtA, fmt.Sprintf(`{"enabled":true,"provider":"webhook","webhookUrl":%q,"events":{"approvalRequested":true}}`, hook.URL))
	if res.StatusCode != 200 {
		t.Fatalf("config: %s", data)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(f.server.URL, "http")+"/v2/user/events?token="+f.jwtA, opts)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	if visible {
		if err := conn.Write(ctx, websocket.MessageText, []byte(`{"type":"visibility","visible":true}`)); err != nil {
			t.Fatal(err)
		}
	}
	go func() {
		for {
			if _, _, err := conn.Read(ctx); err != nil {
				return
			}
		}
	}()
	if visible {
		for !f.control.hasForegroundUser(f.userA.ID) {
			if ctx.Err() != nil {
				t.Fatal("visibility not observed")
			}
			time.Sleep(time.Millisecond)
		}
		rt.mu.Lock()
		now = now.Add(40 * time.Second)
		rt.mu.Unlock()
	}
	for range 3 {
		select {
		case <-pings:
		case <-ctx.Done():
			t.Fatal("no periodic protocol ping")
		}
	}
	res, data = controlRequest(t, f, http.MethodPost, "/v2/users/publish", f.jwtA, `{"event":{"type":"session.changed","eventKind":"approval.requested","approvalId":"a","sessionId":"s"}}`)
	if res.StatusCode != 200 || !strings.Contains(string(data), `"delivered":1`) {
		t.Fatalf("publish: %s", data)
	}
	select {
	case <-delivered:
	case <-ctx.Done():
		t.Fatal("no webhook")
	}
}
