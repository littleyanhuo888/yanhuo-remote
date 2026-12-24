package control

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// fakeChatHost simulates the desktop host-service: it registers on /v2/control
// and answers relayed chat-v3 HTTP and WebSocket streams. The test then acts as
// the phone, so the whole cloud path (auth -> relay -> host) is exercised.
func fakeChatHost(t *testing.T, ctx context.Context, control *Server, serverURL, hostID, jwt string) {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(serverURL, "http") + "/v2/control?hostId=" + url.QueryEscape(hostID) + "&token=" + url.QueryEscape(jwt)
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		<-ctx.Done()
		_ = conn.Close(websocket.StatusNormalClosure, "done")
	}()
	go func() {
		for {
			_, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			var message struct {
				Type   string `json:"type"`
				Ticket string `json:"ticket"`
				Kind   string `json:"kind"`
				Path   string `json:"path"`
			}
			if json.Unmarshal(data, &message) != nil || message.Type != "stream:dial" {
				continue
			}
			go func(ticket, kind string) {
				dialURL := "ws" + strings.TrimPrefix(serverURL, "http") + "/v2/dial?ticket=" + url.QueryEscape(ticket) + "&hostId=" + url.QueryEscape(hostID) + "&token=" + url.QueryEscape(jwt)
				dial, _, err := websocket.Dial(ctx, dialURL, nil)
				if err != nil {
					return
				}
				defer dial.Close(websocket.StatusNormalClosure, "done")
				switch kind {
				case "http":
					_, first, err := dial.Read(ctx)
					if err != nil {
						return
					}
					var request struct {
						Type   string `json:"type"`
						Method string `json:"method"`
						Path   string `json:"path"`
					}
					if json.Unmarshal(first, &request) != nil || request.Type != "http:request" {
						return
					}
					for {
						_, chunk, readErr := dial.Read(ctx)
						if readErr != nil {
							return
						}
						if string(chunk) == `{"type":"http:end"}` {
							break
						}
					}
					padding := ""
					if strings.Contains(request.Path, "large=1") {
						padding = strings.Repeat("x", relayBodyChunkBytes+40_000) + "tail"
					}
					body := `{"result":{"data":{"json":{"sessions":[{"id":"session-1","title":"from desktop","status":"running"}],"source":"` + request.Path + `","padding":"` + padding + `"}}}}`
					_ = dial.Write(ctx, websocket.MessageText, []byte(`{"type":"http:response","status":200,"headers":{"content-type":"application/json"}}`))
					for offset := 0; offset < len(body); offset += relayBodyChunkBytes {
						end := min(offset+relayBodyChunkBytes, len(body))
						_ = dial.Write(ctx, websocket.MessageBinary, []byte(body[offset:end]))
					}
					_ = dial.Write(ctx, websocket.MessageText, []byte(`{"type":"http:end"}`))
				case "ws":
					for {
						messageType, chunk, readErr := dial.Read(ctx)
						if readErr != nil {
							return
						}
						_ = dial.Write(ctx, messageType, append([]byte("host:"), chunk...))
					}
				}
			}(message.Ticket, message.Kind)
		}
	}()
	deadline := time.Now().Add(5 * time.Second)
	for !control.IsRelayHostOnline(strings.SplitN(hostID, ":", 2)[0], strings.SplitN(hostID, ":", 2)[1]) {
		if time.Now().After(deadline) {
			t.Fatal("fake host never registered")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestRelayChatV3EndToEnd(t *testing.T) {
	httpServer, control, key, auth, ownerID := relayAccessFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	user, err := auth.UserByID(ctx, ownerID)
	if err != nil {
		t.Fatal(err)
	}
	orgs, _ := auth.OrganizationsForUser(ctx, user.ID)
	orgID := orgs[0].ID
	const machineID = "desktop-1"
	if _, _, err := auth.EnsureHost(ctx, HostRegistration{OrganizationID: orgID, MachineID: machineID, Name: "Desktop"}, user.ID); err != nil {
		t.Fatal(err)
	}
	hostID := orgID + ":" + machineID
	jwt := mintControlJWT(t, key, "http://control.test", user.ID, []string{orgID})
	fakeChatHost(t, ctx, control, httpServer.URL, hostID, jwt)

	req, err := http.NewRequest(http.MethodGet,
		httpServer.URL+"/hosts/"+hostID+"/chat-v3/trpc/listSessions?input="+url.QueryEscape(`{"workspaceId":"ws-1"}`), nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+jwt)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 || !strings.Contains(string(body), "from desktop") || !strings.Contains(string(body), "/chat-v3/trpc/listSessions") {
		t.Fatalf("phone could not read chat-v3 through the cloud: %d %s", res.StatusCode, body)
	}

	largeReq, err := http.NewRequest(http.MethodGet,
		httpServer.URL+"/hosts/"+hostID+"/chat-v3/trpc/listSessions?large=1&input="+url.QueryEscape(`{"workspaceId":"ws-1"}`), nil)
	if err != nil {
		t.Fatal(err)
	}
	largeReq.Header.Set("Authorization", "Bearer "+jwt)
	largeRes, err := http.DefaultClient.Do(largeReq)
	if err != nil {
		t.Fatal(err)
	}
	largeBody, _ := io.ReadAll(largeRes.Body)
	largeRes.Body.Close()
	if largeRes.StatusCode != 200 || len(largeBody) <= relayBodyChunkBytes+30_000 || !strings.Contains(string(largeBody), "tail") {
		t.Fatalf("large relayed response was truncated: %d bytes=%d", largeRes.StatusCode, len(largeBody))
	}

	streamURL := "ws" + strings.TrimPrefix(httpServer.URL, "http") + "/hosts/" + hostID + "/chat-v3/sessions/session-1/stream?since=0&token=" + url.QueryEscape(jwt)
	stream, _, err := websocket.Dial(ctx, streamURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close(websocket.StatusNormalClosure, "done")
	if err := stream.Write(ctx, websocket.MessageText, []byte(`{"v":1,"sessionId":"session-1","ts":1,"event":{"type":"turn","turn":{"id":"t1","status":"running","startedAtMs":1}}}`)); err != nil {
		t.Fatal(err)
	}
	readCtx, readCancel := context.WithTimeout(ctx, 5*time.Second)
	defer readCancel()
	_, echoed, err := stream.Read(readCtx)
	if err != nil || !strings.HasPrefix(string(echoed), "host:") {
		t.Fatalf("desktop -> phone stream failed: %v %s", err, echoed)
	}

	// Another tenant cannot reach this desktop or its chat stream.
	other, err := auth.CreateUser(ctx, "other@example.com", "password-other", "Other")
	if err != nil {
		t.Fatal(err)
	}
	otherOrgs, _ := auth.OrganizationsForUser(ctx, other.ID)
	otherJWT := mintControlJWT(t, key, "http://control.test", other.ID, []string{otherOrgs[0].ID})
	badReq, _ := http.NewRequest(http.MethodGet, httpServer.URL+"/hosts/"+hostID+"/chat-v3/trpc/listSessions", nil)
	badReq.Header.Set("Authorization", "Bearer "+otherJWT)
	badRes, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatal(err)
	}
	badRes.Body.Close()
	if badRes.StatusCode != http.StatusUnauthorized {
		t.Errorf("other tenant must not read the desktop chat, got %d", badRes.StatusCode)
	}
	badStreamURL := "ws" + strings.TrimPrefix(httpServer.URL, "http") + "/hosts/" + hostID + "/chat-v3/sessions/session-1/stream?token=" + url.QueryEscape(otherJWT)
	if badStream, _, err := websocket.Dial(ctx, badStreamURL, nil); err == nil {
		badStream.Close(websocket.StatusNormalClosure, "done")
		t.Error("other tenant must not open the desktop chat stream")
	}
}

func TestRelayChatV3HTTPDoesNotReturnEmptySuccessOnTunnelDrop(t *testing.T) {
	httpServer, control, key, auth, ownerID := relayAccessFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	user, err := auth.UserByID(ctx, ownerID)
	if err != nil {
		t.Fatal(err)
	}
	orgs, _ := auth.OrganizationsForUser(ctx, user.ID)
	orgID := orgs[0].ID
	const machineID = "desktop-drop"
	if _, _, err := auth.EnsureHost(ctx, HostRegistration{OrganizationID: orgID, MachineID: machineID, Name: "Desktop"}, user.ID); err != nil {
		t.Fatal(err)
	}
	hostID := orgID + ":" + machineID
	jwt := mintControlJWT(t, key, "http://control.test", user.ID, []string{orgID})

	wsURL := "ws" + strings.TrimPrefix(httpServer.URL, "http") + "/v2/control?hostId=" + url.QueryEscape(hostID) + "&token=" + url.QueryEscape(jwt)
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "done")
	go func() {
		for {
			_, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			var message struct {
				Type   string `json:"type"`
				Ticket string `json:"ticket"`
				Kind   string `json:"kind"`
			}
			if json.Unmarshal(data, &message) != nil || message.Type != "stream:dial" || message.Kind != "http" {
				continue
			}
			go func(ticket string) {
				dialURL := "ws" + strings.TrimPrefix(httpServer.URL, "http") + "/v2/dial?ticket=" + url.QueryEscape(ticket) + "&hostId=" + url.QueryEscape(hostID) + "&token=" + url.QueryEscape(jwt)
				dial, _, err := websocket.Dial(ctx, dialURL, nil)
				if err != nil {
					return
				}
				_ = dial.Write(ctx, websocket.MessageText, []byte(`{"type":"http:response","status":200,"headers":{"content-type":"application/json"}}`))
				_ = dial.Write(ctx, websocket.MessageBinary, []byte(`{"partial":`))
				_ = dial.Close(websocket.StatusNormalClosure, "drop before body")
			}(message.Ticket)
		}
	}()
	deadline := time.Now().Add(5 * time.Second)
	for !control.IsRelayHostOnline(orgID, machineID) {
		if time.Now().After(deadline) {
			t.Fatal("fake host never registered")
		}
		time.Sleep(10 * time.Millisecond)
	}

	req, err := http.NewRequest(http.MethodGet,
		httpServer.URL+"/hosts/"+hostID+"/chat-v3/trpc/listSessions?input="+url.QueryEscape(`{"workspaceId":"ws-1"}`), nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+jwt)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != http.StatusBadGateway {
		t.Fatalf("dropped relayed response must not become a successful empty response: %d %s", res.StatusCode, body)
	}
}
