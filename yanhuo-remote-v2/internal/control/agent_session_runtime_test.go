package control

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestAgentSessionRuntimeServesHistoryAndStreamAccess(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	turnID := promptHostWorkspaceTurn(t, fixture, "runtime-history", "hello")
	waitTurnStatus(t, fixture.server, turnID, "completed")

	access, err := fixture.server.issueAgentSessionStreamAccess(context.Background(), fixture.userID, fixture.sessionID)
	if err != nil {
		t.Fatal(err)
	}
	ticket, _ := access["ticket"].(string)
	if ticket == "" {
		t.Fatalf("access=%v", access)
	}
	baseURL, _ := access["baseUrl"].(string)
	if !strings.HasPrefix(baseURL, "http://control.test/v2/agent-runtime") {
		t.Fatalf("baseUrl=%q", baseURL)
	}

	runtimeURL := fixture.server.relayURL + "/v2/agent-runtime/sessions/" + fixture.sessionID
	req, err := http.NewRequest(http.MethodGet, runtimeURL+"/head", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+ticket)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(res.Body)
		t.Fatalf("head status=%d body=%s", res.StatusCode, body)
	}
	var head struct {
		Cursor struct {
			Epoch string `json:"epoch"`
			Seq   int64  `json:"seq"`
		} `json:"cursor"`
		Session struct {
			Status  string `json:"status"`
			Harness string `json:"harness"`
		} `json:"session"`
		UpdatedAt int64 `json:"updatedAt"`
	}
	if err := json.NewDecoder(res.Body).Decode(&head); err != nil {
		t.Fatal(err)
	}
	if head.Cursor.Epoch != agentSessionEpoch || head.Cursor.Seq == 0 {
		t.Fatalf("head cursor=%+v", head.Cursor)
	}
	if head.Session.Status != "idle" || head.Session.Harness != "agent-harness" {
		t.Fatalf("head session=%+v", head.Session)
	}

	req, err = http.NewRequest(http.MethodGet, runtimeURL+"/events?limit=200", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+ticket)
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(res.Body)
		t.Fatalf("events status=%d body=%s", res.StatusCode, body)
	}
	var page struct {
		Envelopes []struct {
			Cursor struct {
				Seq int64 `json:"seq"`
			} `json:"cursor"`
			Event struct {
				Type string `json:"type"`
				Item struct {
					Kind string `json:"kind"`
					Text string `json:"text"`
				} `json:"item"`
				Turn struct {
					ID     string `json:"id"`
					Status string `json:"status"`
				} `json:"turn"`
			} `json:"event"`
		} `json:"envelopes"`
	}
	if err := json.NewDecoder(res.Body).Decode(&page); err != nil {
		t.Fatal(err)
	}
	if len(page.Envelopes) < 4 {
		t.Fatalf("envelopes=%d", len(page.Envelopes))
	}
	var sawUser, sawRunning, sawAnswer, sawCompleted bool
	var lastSeq int64
	for _, envelope := range page.Envelopes {
		if envelope.Cursor.Seq <= lastSeq {
			t.Fatalf("events are not ordered: %d then %d", lastSeq, envelope.Cursor.Seq)
		}
		lastSeq = envelope.Cursor.Seq
		switch envelope.Event.Type {
		case "item":
			if envelope.Event.Item.Kind == "user_message" {
				sawUser = true
			}
			if envelope.Event.Item.Kind == "agent_message" && strings.Contains(envelope.Event.Item.Text, "host answer") {
				sawAnswer = true
			}
		case "turn":
			if envelope.Event.Turn.ID != turnID {
				t.Fatalf("turn id=%q want %q", envelope.Event.Turn.ID, turnID)
			}
			if envelope.Event.Turn.Status == "running" {
				sawRunning = true
			}
			if envelope.Event.Turn.Status == "completed" {
				sawCompleted = true
			}
		}
	}
	if !sawUser || !sawRunning || !sawAnswer || !sawCompleted {
		t.Fatalf("events user=%v running=%v answer=%v completed=%v", sawUser, sawRunning, sawAnswer, sawCompleted)
	}
	if lastSeq != head.Cursor.Seq {
		t.Fatalf("last event seq=%d head seq=%d", lastSeq, head.Cursor.Seq)
	}

	streamURL := strings.Replace(runtimeURL, "http://", "ws://", 1) + "/stream?ticket=" + ticket
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, streamURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "done")
	for seen := int64(0); seen < lastSeq; {
		_, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var envelope struct {
			Cursor struct {
				Seq int64 `json:"seq"`
			} `json:"cursor"`
		}
		if err := json.Unmarshal(data, &envelope); err != nil {
			t.Fatal(err)
		}
		seen = envelope.Cursor.Seq
	}

	unauthorized, err := http.Get(runtimeURL + "/events")
	if err != nil {
		t.Fatal(err)
	}
	unauthorized.Body.Close()
	if unauthorized.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthorized status=%d", unauthorized.StatusCode)
	}
}
