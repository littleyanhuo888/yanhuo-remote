package control

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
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

func TestAgentSessionJournalRepairsMissingTerminalEvents(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	turnID := "journal-repair-turn"
	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,response_text,created_at,updated_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
		turnID, fixture.orgID, fixture.agentID, fixture.sessionID, turnID, fixture.userID, "completed", "repair me", "repaired answer", now-1000, now, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.server.appendAgentSessionEvent(context.Background(), fixture.sessionID, botUserMessageEvent(turnID, turnID, "repair me", now-1000, false), now-1000, false); err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.server.appendAgentSessionEvent(context.Background(), fixture.sessionID, botTurnEvent(turnID, "running", now-1000, 0, nil), now-1000, false); err != nil {
		t.Fatal(err)
	}

	if err := fixture.server.ensureAgentSessionJournal(context.Background(), fixture.sessionID); err != nil {
		t.Fatal(err)
	}
	if err := fixture.server.ensureAgentSessionJournal(context.Background(), fixture.sessionID); err != nil {
		t.Fatal(err)
	}
	rows, err := fixture.auth.db.Query(`SELECT payload FROM agent_session_events WHERE session_id=? AND epoch=? ORDER BY seq ASC`, fixture.sessionID, agentSessionEpoch)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	completedTurns := 0
	finalAnswers := 0
	lastStatus := ""
	for rows.Next() {
		var payload string
		if err := rows.Scan(&payload); err != nil {
			t.Fatal(err)
		}
		var event struct {
			Type string `json:"type"`
			Turn struct {
				ID     string `json:"id"`
				Status string `json:"status"`
			} `json:"turn"`
			Item struct {
				ID   string `json:"id"`
				Text string `json:"text"`
			} `json:"item"`
		}
		if err := json.Unmarshal([]byte(payload), &event); err != nil {
			t.Fatal(err)
		}
		if event.Type == "turn" && event.Turn.ID == turnID {
			lastStatus = event.Turn.Status
			if event.Turn.Status == "completed" {
				completedTurns++
			}
		}
		if event.Item.ID == "agent-"+turnID && event.Item.Text == "repaired answer" {
			finalAnswers++
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if completedTurns != 1 || finalAnswers != 1 || lastStatus != "completed" {
		t.Fatalf("repair completedTurns=%d finalAnswers=%d lastStatus=%q", completedTurns, finalAnswers, lastStatus)
	}
}

func TestAgentSessionEventDedupeKeySurvivesReplay(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	item := map[string]any{"id": "host-item-1", "kind": "tool_call", "status": "completed"}
	event := map[string]any{"type": "item", "item": item, "turnId": "turn-1"}
	dedupeKey := hostMirrorDedupeKey(fixture.sessionID, "host-item-1", item)
	if dedupeKey == "" {
		t.Fatal("empty host mirror dedupe key")
	}
	if _, err := fixture.server.appendAgentSessionEvent(context.Background(), fixture.sessionID, event, nowMillis(), false, dedupeKey); err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.server.appendAgentSessionEvent(context.Background(), fixture.sessionID, event, nowMillis(), false, dedupeKey); !errors.Is(err, errAgentSessionEventDuplicate) {
		t.Fatalf("duplicate append err=%v", err)
	}
	var count int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_session_events WHERE session_id=? AND dedupe_key=?`, fixture.sessionID, dedupeKey).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("mirrored rows=%d want 1", count)
	}
}

func TestAgentSessionEventDedupeIsAtomicAcrossContendingWriters(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	dsn := fmt.Sprintf("file:%s?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)", filepath.ToSlash(fixture.auth.dbPath))
	secondDB, err := sql.Open("sqlite", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer secondDB.Close()
	secondDB.SetMaxOpenConns(1)
	secondServer := &Server{auth: &AuthStore{db: secondDB}}

	item := map[string]any{"id": "host-item-contended", "kind": "tool_call", "status": "completed"}
	event := map[string]any{"type": "item", "item": item, "turnId": "turn-contended"}
	dedupeKey := hostMirrorDedupeKey(fixture.sessionID, "host-item-contended", item)
	if dedupeKey == "" {
		t.Fatal("empty host mirror dedupe key")
	}

	const writers = 16
	errs := make(chan error, writers)
	var wg sync.WaitGroup
	for i := 0; i < writers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			server := fixture.server
			if i%2 == 1 {
				server = secondServer
			}
			_, err := server.appendAgentSessionEvent(context.Background(), fixture.sessionID, event, nowMillis(), false, dedupeKey)
			errs <- err
		}(i)
	}
	wg.Wait()
	close(errs)

	successes := 0
	duplicates := 0
	for err := range errs {
		switch {
		case err == nil:
			successes++
		case errors.Is(err, errAgentSessionEventDuplicate):
			duplicates++
		default:
			t.Fatalf("contended append returned unexpected error: %v", err)
		}
	}
	if successes != 1 || duplicates != writers-1 {
		t.Fatalf("contended append successes=%d duplicates=%d want 1/%d", successes, duplicates, writers-1)
	}
	var count int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_session_events WHERE session_id=? AND dedupe_key=?`, fixture.sessionID, dedupeKey).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("mirrored rows=%d want 1", count)
	}
}

func TestAgentSessionEventSequencesSurviveContendedWriters(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	dsn := fmt.Sprintf("file:%s?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)", filepath.ToSlash(fixture.auth.dbPath))
	secondDB, err := sql.Open("sqlite", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer secondDB.Close()
	secondDB.SetMaxOpenConns(1)
	secondServer := &Server{auth: &AuthStore{db: secondDB}}

	var before int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_session_events WHERE session_id=? AND epoch=?`, fixture.sessionID, agentSessionEpoch).Scan(&before); err != nil {
		t.Fatal(err)
	}
	event := map[string]any{"type": "item", "item": map[string]any{"kind": "agent_message", "text": "contended without dedupe"}, "turnId": "turn-sequence-contended"}
	const writers = 16
	errs := make(chan error, writers)
	var wg sync.WaitGroup
	for i := 0; i < writers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			server := fixture.server
			if i%2 == 1 {
				server = secondServer
			}
			_, err := server.appendAgentSessionEvent(context.Background(), fixture.sessionID, event, nowMillis(), false)
			errs <- err
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("contended sequence append returned error: %v", err)
		}
	}

	rows, err := fixture.auth.db.Query(`SELECT seq FROM agent_session_events WHERE session_id=? AND epoch=? ORDER BY seq ASC`, fixture.sessionID, agentSessionEpoch)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	seen := map[int64]bool{}
	count := 0
	var previous int64
	for rows.Next() {
		var seq int64
		if err := rows.Scan(&seq); err != nil {
			t.Fatal(err)
		}
		if seen[seq] {
			t.Fatalf("duplicate sequence %d", seq)
		}
		if count > 0 && seq <= previous {
			t.Fatalf("sequences out of order: %d then %d", previous, seq)
		}
		seen[seq] = true
		previous = seq
		count++
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if count != before+writers {
		t.Fatalf("event rows=%d want before=%d + writers=%d", count, before, writers)
	}
}
