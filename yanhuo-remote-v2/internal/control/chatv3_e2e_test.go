package control

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

type chatV3RPCResponse struct {
	Status int
	Body   []byte
}

func chatV3TRPC(t *testing.T, client *http.Client, baseURL, token, hostID, method, procedure string, input any) chatV3RPCResponse {
	t.Helper()
	endpoint := fmt.Sprintf("%s/hosts/%s/chat-v3/trpc/%s", baseURL, hostID, procedure)
	var body io.Reader
	if method == http.MethodGet {
		if input != nil {
			encoded, err := json.Marshal(input)
			if err != nil {
				t.Fatal(err)
			}
			endpoint += "?input=" + url.QueryEscape(string(encoded))
		}
	} else {
		encoded, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		body = bytes.NewReader(encoded)
	}
	req, err := http.NewRequest(method, endpoint, body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if method != http.MethodGet {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	return chatV3RPCResponse{Status: res.StatusCode, Body: data}
}

func trpcData(t *testing.T, response chatV3RPCResponse) map[string]any {
	t.Helper()
	if response.Status != 200 {
		t.Fatalf("trpc status=%d body=%s", response.Status, response.Body)
	}
	var envelope struct {
		Result struct {
			Data json.RawMessage `json:"data"`
		} `json:"result"`
		Error any `json:"error"`
	}
	if err := json.Unmarshal(response.Body, &envelope); err != nil {
		t.Fatalf("decode trpc envelope: %v body=%s", err, response.Body)
	}
	if envelope.Error != nil {
		t.Fatalf("trpc error: %s", response.Body)
	}
	var data map[string]any
	if len(envelope.Result.Data) != 0 && string(envelope.Result.Data) != "null" {
		if err := json.Unmarshal(envelope.Result.Data, &data); err != nil {
			t.Fatalf("decode trpc data: %v body=%s", err, response.Body)
		}
	}
	if data == nil {
		data = map[string]any{}
	}
	return data
}

func readChatEnvelope(t *testing.T, conn *websocket.Conn) map[string]any {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, data, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("read chat stream: %v", err)
	}
	var envelope map[string]any
	if err := json.Unmarshal(data, &envelope); err != nil {
		t.Fatalf("chat stream frame is not json: %q", data)
	}
	return envelope
}

func envelopeSeq(envelope map[string]any) float64 {
	cursor, _ := envelope["cursor"].(map[string]any)
	seq, _ := cursor["seq"].(float64)
	return seq
}

func envelopeEvent(envelope map[string]any) map[string]any {
	event, _ := envelope["event"].(map[string]any)
	return event
}

func waitForFakeHostReady(t *testing.T, fixture *tenantFixture, token, hostID string, stdout *bytes.Buffer) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		res := tenantRequest(t, fixture.server.Client(), http.MethodGet, fixture.server.URL+"/presence?hostIds="+hostID, token, "")
		var payload struct {
			Hosts map[string]struct {
				Online bool `json:"online"`
			} `json:"hosts"`
		}
		if res.StatusCode == 200 {
			readAndCloseJSON(t, res, &payload)
			if payload.Hosts[hostID].Online {
				return
			}
		} else {
			_ = res.Body.Close()
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("fake host did not come online; stdout=%q", stdout.String())
}

func TestChatV3CloudRelayEndToEndWithFakeHostService(t *testing.T) {
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is required for the fake desktop host-service")
	}
	fixture := newTenantFixture(t, ServerModeCloud)
	user := fixture.createUser(t, "e2e@example.test", "E2E User")
	hostID := fixture.ensureHost(t, user, "machine-e2e", "E2E Desktop")

	controlToken, err := fixture.app.mintJWT(context.Background(), user.session, user.user)
	if err != nil {
		t.Fatal(err)
	}
	wsBase := strings.Replace(fixture.server.URL, "http://", "ws://", 1)
	controlURL := wsBase + "/v2/control?hostId=" + url.QueryEscape(hostID) + "&token=" + url.QueryEscape(controlToken)
	dialBase := wsBase + "/v2/dial"
	script, err := filepath.Abs(filepath.Join("..", "..", "scripts", "testing", "fake-host-service.mjs"))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cmd := exec.CommandContext(ctx, nodePath, script)
	cmd.Env = append(os.Environ(), "CONTROL_URL="+controlURL, "DIAL_BASE_URL="+dialBase)
	var stdout bytes.Buffer
	var stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatalf("start fake host: %v", err)
	}
	t.Cleanup(func() {
		cancel()
		_ = cmd.Wait()
		if t.Failed() {
			t.Logf("fake host stdout:\n%s\nstderr:\n%s", stdout.String(), stderr.String())
		}
	})
	waitForFakeHostReady(t, fixture, user.token, hostID, &stdout)

	client := fixture.server.Client()
	created := chatV3TRPC(t, client, fixture.server.URL, user.token, hostID, http.MethodPost, "createSession", map[string]any{
		"commandId":     "11111111-1111-4111-8111-111111111111",
		"workspaceId":   "workspace-e2e",
		"harness":       "claude-acp",
		"agentConfigId": "agent-e2e",
	})
	createdData := trpcData(t, created)
	sessionID, _ := createdData["sessionId"].(string)
	if sessionID == "" {
		t.Fatalf("createSession missing sessionId: %s", created.Body)
	}

	streamURL := wsBase + "/hosts/" + hostID + "/chat-v3/sessions/" + sessionID + "/stream?deltas=&token=" + url.QueryEscape(user.token)
	dialCtx, dialCancel := context.WithTimeout(context.Background(), 2*time.Second)
	stream, _, err := websocket.Dial(dialCtx, streamURL, nil)
	dialCancel()
	if err != nil {
		t.Fatalf("mobile chat stream dial: %v stderr=%s", err, stderr.String())
	}
	defer stream.Close(websocket.StatusNormalClosure, "done")

	first := readChatEnvelope(t, stream)
	if envelopeSeq(first) != 1 || envelopeEvent(first)["type"] != "session" {
		t.Fatalf("initial stream frame = %#v, want session snapshot seq1", first)
	}

	prompt := chatV3TRPC(t, client, fixture.server.URL, user.token, hostID, http.MethodPost, "prompt", map[string]any{
		"commandId": "22222222-2222-4222-8222-222222222222",
		"sessionId": sessionID,
		"clientId":  "mobile-client-1",
		"content":   []map[string]any{{"type": "text", "text": "请修改 README 并等待审批"}},
	})
	_ = trpcData(t, prompt)

	var approvalID string
	for seq := 2; seq <= 4; seq++ {
		envelope := readChatEnvelope(t, stream)
		if envelopeSeq(envelope) != float64(seq) {
			t.Fatalf("stream seq=%v, want %d envelope=%#v", envelopeSeq(envelope), seq, envelope)
		}
		event := envelopeEvent(envelope)
		if seq == 4 {
			item, _ := event["item"].(map[string]any)
			if event["type"] != "item" || item["kind"] != "approval_request" || item["status"] != "pending" {
				t.Fatalf("seq4 is not pending approval: %#v", envelope)
			}
			approvalID, _ = item["id"].(string)
		}
	}
	if approvalID == "" {
		t.Fatal("approval id missing")
	}

	respond := chatV3TRPC(t, client, fixture.server.URL, user.token, hostID, http.MethodPost, "respondToApproval", map[string]any{
		"commandId":  "33333333-3333-4333-8333-333333333333",
		"sessionId":  sessionID,
		"approvalId": approvalID,
		"decision":   map[string]any{"type": "option", "optionId": "accept"},
	})
	_ = trpcData(t, respond)

	answered := readChatEnvelope(t, stream)
	answeredItem, _ := envelopeEvent(answered)["item"].(map[string]any)
	if envelopeSeq(answered) != 5 || answeredItem["status"] != "answered" {
		t.Fatalf("answered frame mismatch: %#v", answered)
	}
	completed := readChatEnvelope(t, stream)
	turn, _ := envelopeEvent(completed)["turn"].(map[string]any)
	if envelopeSeq(completed) != 6 || turn["status"] != "completed" {
		t.Fatalf("turn completion frame mismatch: %#v", completed)
	}

	debug := chatV3TRPC(t, client, fixture.server.URL, user.token, hostID, http.MethodGet, "debugState", nil)
	debugBody := string(debug.Body)
	if debug.Status != 200 || !strings.Contains(debugBody, `"optionId":"accept"`) || !strings.Contains(debugBody, approvalID) {
		t.Fatalf("desktop fake did not receive approval decision: status=%d body=%s", debug.Status, debug.Body)
	}

	page := chatV3TRPC(t, client, fixture.server.URL, user.token, hostID, http.MethodGet, "getItems", map[string]any{"sessionId": sessionID, "limit": 20})
	pageData := trpcData(t, page)
	if pageData["ok"] != true {
		t.Fatalf("getItems not ok: %s", page.Body)
	}
	envelopes, _ := pageData["envelopes"].([]any)
	if len(envelopes) != 6 {
		t.Fatalf("getItems len=%d, want 6 body=%s", len(envelopes), page.Body)
	}
}
