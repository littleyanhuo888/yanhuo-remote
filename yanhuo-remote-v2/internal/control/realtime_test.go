package control

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func handshakeUserEventsConn(t *testing.T, ctx context.Context, conn *websocket.Conn) {
	t.Helper()
	if err := conn.Write(ctx, websocket.MessageText, []byte("ping")); err != nil {
		t.Fatalf("realtime handshake ping: %v", err)
	}
	for {
		messageType, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("realtime handshake read: %v", err)
		}
		if messageType == websocket.MessageText && string(data) == "pong" {
			return
		}
	}
}

func handshakeControlConn(t *testing.T, ctx context.Context, conn *websocket.Conn) {
	t.Helper()
	if err := conn.Write(ctx, websocket.MessageText, []byte(`{"type":"ping"}`)); err != nil {
		t.Fatalf("control handshake ping: %v", err)
	}
	_, data, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("control handshake read: %v", err)
	}
	var pong struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(data, &pong); err != nil || pong.Type != "pong" {
		t.Fatalf("control handshake data=%q err=%v", data, err)
	}
}

func TestRealtimeUserEventsPingRespondsPong(t *testing.T) {
	server, opaqueToken := newTestControlServer(t)
	req, err := http.NewRequest(http.MethodGet, server.URL+"/api/auth/token", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+opaqueToken)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var tokenBody struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(res.Body).Decode(&tokenBody); err != nil {
		t.Fatal(err)
	}
	wsURL := strings.Replace(server.URL, "http://", "ws://", 1) + "/v2/user/events?token=" + tokenBody.Token
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "done")
	if err := conn.Write(ctx, websocket.MessageText, []byte("ping")); err != nil {
		t.Fatal(err)
	}
	messageType, data, err := conn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if messageType != websocket.MessageText || string(data) != "pong" {
		t.Fatalf("type=%v data=%q", messageType, data)
	}
}
