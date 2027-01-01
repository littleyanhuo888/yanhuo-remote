package control

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	sqlite "modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"
)

const (
	agentSessionEpoch          = "control-v1"
	agentSessionTicketLifetime = 15 * time.Minute
	agentSessionPageLimit      = 200
)

type agentSessionTicket struct {
	SessionID string
	UserID    string
	ExpiresAt time.Time
}

type agentSessionTicketStore struct {
	mu      sync.Mutex
	tickets map[string]agentSessionTicket
}

func newAgentSessionTicketStore() *agentSessionTicketStore {
	return &agentSessionTicketStore{tickets: make(map[string]agentSessionTicket)}
}

func (s *agentSessionTicketStore) issue(sessionID, userID string, lifetime time.Duration) (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	token := hex.EncodeToString(raw)
	now := time.Now()
	s.mu.Lock()
	for token, ticket := range s.tickets {
		if now.After(ticket.ExpiresAt) {
			delete(s.tickets, token)
		}
	}
	s.tickets[token] = agentSessionTicket{SessionID: sessionID, UserID: userID, ExpiresAt: now.Add(lifetime)}
	s.mu.Unlock()
	return token, nil
}

func (s *agentSessionTicketStore) validate(token, sessionID string) (agentSessionTicket, bool) {
	s.mu.Lock()
	ticket, ok := s.tickets[token]
	if ok && time.Now().After(ticket.ExpiresAt) {
		delete(s.tickets, token)
		ok = false
	}
	s.mu.Unlock()
	if !ok || ticket.SessionID != sessionID {
		return agentSessionTicket{}, false
	}
	return ticket, true
}

type agentSessionHub struct {
	mu          sync.Mutex
	subscribers map[string]map[*realtimeClient]bool
}

func newAgentSessionHub() *agentSessionHub {
	return &agentSessionHub{subscribers: make(map[string]map[*realtimeClient]bool)}
}

func (h *agentSessionHub) add(sessionID string, client *realtimeClient) {
	h.mu.Lock()
	if h.subscribers[sessionID] == nil {
		h.subscribers[sessionID] = make(map[*realtimeClient]bool)
	}
	h.subscribers[sessionID][client] = true
	h.mu.Unlock()
}

func (h *agentSessionHub) remove(sessionID string, client *realtimeClient) {
	h.mu.Lock()
	delete(h.subscribers[sessionID], client)
	if len(h.subscribers[sessionID]) == 0 {
		delete(h.subscribers, sessionID)
	}
	h.mu.Unlock()
}

// allClients snapshots every subscriber across all sessions. Drain and
// shutdown paths use it: agent-session streams are user realtime sockets and
// must receive the same server_draining notice / close as /v2 realtime clients.
func (h *agentSessionHub) allClients() []*realtimeClient {
	if h == nil {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	clients := make([]*realtimeClient, 0)
	seen := make(map[*realtimeClient]bool)
	for _, set := range h.subscribers {
		for client := range set {
			if !seen[client] {
				seen[client] = true
				clients = append(clients, client)
			}
		}
	}
	return clients
}

func (h *agentSessionHub) broadcast(sessionID string, envelope map[string]any) {
	if h == nil {
		return
	}
	h.mu.Lock()
	clients := make([]*realtimeClient, 0, len(h.subscribers[sessionID]))
	for client := range h.subscribers[sessionID] {
		clients = append(clients, client)
	}
	h.mu.Unlock()
	for _, client := range clients {
		writeRealtimeJSON(client, envelope)
	}
}

type agentSessionCursor struct {
	Epoch string `json:"epoch"`
	Seq   int64  `json:"seq"`
}

var errAgentSessionEventDuplicate = errors.New("agent session event already mirrored")

func agentEventEnvelope(sessionID string, seq, ts int64, event any) map[string]any {
	return map[string]any{
		"v":         1,
		"sessionId": sessionID,
		"ts":        ts,
		"cursor":    agentSessionCursor{Epoch: agentSessionEpoch, Seq: seq},
		"event":     event,
	}
}

func isSQLiteSequenceConflict(err error) bool {
	var sqliteErr *sqlite.Error
	if !errors.As(err, &sqliteErr) {
		return false
	}
	code := sqliteErr.Code()
	return code == sqlite3.SQLITE_CONSTRAINT_PRIMARYKEY || code == sqlite3.SQLITE_CONSTRAINT_UNIQUE
}

func (s *Server) existingAgentSessionEventSeq(ctx context.Context, sessionID, dedupeKey string) (int64, error) {
	var seq int64
	err := s.auth.db.QueryRowContext(ctx, `SELECT seq FROM agent_session_events WHERE session_id=? AND epoch=? AND dedupe_key=?`, sessionID, agentSessionEpoch, dedupeKey).Scan(&seq)
	return seq, err
}

func (s *Server) insertAgentSessionEvent(ctx context.Context, sessionID string, payload string, ts int64, dedupeKey string) (int64, error) {
	const dedupedInsert = `INSERT INTO agent_session_events(session_id,epoch,seq,ts,payload,dedupe_key)
SELECT ?,?,(
  SELECT COALESCE(MAX(seq),0)+1 FROM agent_session_events WHERE session_id=? AND epoch=?
),?,?,?
WHERE NOT EXISTS (
  SELECT 1 FROM agent_session_events WHERE session_id=? AND epoch=? AND dedupe_key=?
)
RETURNING seq`
	const plainInsert = `INSERT INTO agent_session_events(session_id,epoch,seq,ts,payload,dedupe_key)
SELECT ?,?,(
  SELECT COALESCE(MAX(seq),0)+1 FROM agent_session_events WHERE session_id=? AND epoch=?
),?,?,NULL
RETURNING seq`
	for attempt := 0; attempt < 8; attempt++ {
		var seq int64
		var err error
		if dedupeKey == "" {
			err = s.auth.db.QueryRowContext(ctx, plainInsert, sessionID, agentSessionEpoch, sessionID, agentSessionEpoch, ts, payload).Scan(&seq)
		} else {
			err = s.auth.db.QueryRowContext(ctx, dedupedInsert, sessionID, agentSessionEpoch, sessionID, agentSessionEpoch, ts, payload, dedupeKey, sessionID, agentSessionEpoch, dedupeKey).Scan(&seq)
		}
		if err == nil {
			return seq, nil
		}
		if dedupeKey != "" && errors.Is(err, sql.ErrNoRows) {
			return 0, errAgentSessionEventDuplicate
		}
		if !isSQLiteSequenceConflict(err) {
			return 0, err
		}
		if dedupeKey != "" {
			_, lookupErr := s.existingAgentSessionEventSeq(ctx, sessionID, dedupeKey)
			if lookupErr == nil {
				return 0, errAgentSessionEventDuplicate
			}
			if !errors.Is(lookupErr, sql.ErrNoRows) {
				return 0, lookupErr
			}
		}
	}
	return 0, fmt.Errorf("agent session event sequence remained contended after retries")
}

func (s *Server) appendAgentSessionEventAtomic(ctx context.Context, sessionID string, event map[string]any, ts int64, dedupeKeys ...string) (map[string]any, error) {
	payload, err := json.Marshal(event)
	if err != nil {
		return nil, err
	}
	dedupeKey := ""
	if len(dedupeKeys) > 0 {
		dedupeKey = dedupeKeys[0]
	}
	seq, err := s.insertAgentSessionEvent(ctx, sessionID, string(payload), ts, dedupeKey)
	if err != nil {
		return nil, err
	}
	var decoded any
	if err := json.Unmarshal(payload, &decoded); err != nil {
		return nil, err
	}
	return agentEventEnvelope(sessionID, seq, ts, decoded), nil
}

func (s *Server) appendAgentSessionEvent(ctx context.Context, sessionID string, event map[string]any, ts int64, broadcast bool, dedupeKeys ...string) (map[string]any, error) {
	envelope, err := s.appendAgentSessionEventAtomic(ctx, sessionID, event, ts, dedupeKeys...)
	if err != nil {
		return nil, err
	}
	if broadcast {
		s.agentHub.broadcast(sessionID, envelope)
	}
	return envelope, nil
}

func (s *Server) latestAgentSessionCursor(ctx context.Context, sessionID string) (agentSessionCursor, bool, error) {
	var seq int64
	err := s.auth.db.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq),0) FROM agent_session_events WHERE session_id=? AND epoch=?`, sessionID, agentSessionEpoch).Scan(&seq)
	if err != nil {
		return agentSessionCursor{}, false, err
	}
	return agentSessionCursor{Epoch: agentSessionEpoch, Seq: seq}, seq > 0, nil
}

func parseAgentSessionCursor(raw string) (agentSessionCursor, error) {
	if raw == "" {
		return agentSessionCursor{}, errors.New("empty cursor")
	}
	split := strings.LastIndex(raw, ":")
	if split <= 0 || split == len(raw)-1 {
		return agentSessionCursor{}, errors.New("invalid cursor")
	}
	seq, err := strconv.ParseInt(raw[split+1:], 10, 64)
	if err != nil || seq < 0 {
		return agentSessionCursor{}, errors.New("invalid cursor")
	}
	return agentSessionCursor{Epoch: raw[:split], Seq: seq}, nil
}

func (s *Server) readAgentSessionEvents(ctx context.Context, sessionID string, before *agentSessionCursor, after *agentSessionCursor, limit int) ([]map[string]any, agentSessionCursor, bool, error) {
	args := []any{sessionID, agentSessionEpoch}
	query := `SELECT seq,ts,payload FROM agent_session_events WHERE session_id=? AND epoch=?`
	if before != nil {
		query += ` AND seq<?`
		args = append(args, before.Seq)
	}
	if after != nil {
		query += ` AND seq>?`
		args = append(args, after.Seq)
	}
	query += ` ORDER BY seq DESC LIMIT ?`
	args = append(args, limit+1)
	rows, err := s.auth.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, agentSessionCursor{}, false, err
	}
	defer rows.Close()
	type eventRow struct {
		seq     int64
		ts      int64
		payload string
	}
	scanned := []eventRow{}
	for rows.Next() {
		var row eventRow
		if err := rows.Scan(&row.seq, &row.ts, &row.payload); err != nil {
			return nil, agentSessionCursor{}, false, err
		}
		scanned = append(scanned, row)
	}
	if err := rows.Err(); err != nil {
		return nil, agentSessionCursor{}, false, err
	}
	hasMore := len(scanned) > limit
	if hasMore {
		scanned = scanned[:limit]
	}
	for left, right := 0, len(scanned)-1; left < right; left, right = left+1, right-1 {
		scanned[left], scanned[right] = scanned[right], scanned[left]
	}
	envelopes := make([]map[string]any, 0, len(scanned))
	var nextBefore agentSessionCursor
	for index, row := range scanned {
		var event any
		if err := json.Unmarshal([]byte(row.payload), &event); err != nil {
			return nil, agentSessionCursor{}, false, err
		}
		if index == 0 {
			nextBefore = agentSessionCursor{Epoch: agentSessionEpoch, Seq: row.seq}
		}
		envelopes = append(envelopes, agentEventEnvelope(sessionID, row.seq, row.ts, event))
	}
	return envelopes, nextBefore, hasMore, nil
}

func (s *Server) readAgentSessionEventsSince(ctx context.Context, sessionID string, after agentSessionCursor) ([]map[string]any, error) {
	rows, err := s.auth.db.QueryContext(ctx, `SELECT seq,ts,payload FROM agent_session_events WHERE session_id=? AND epoch=? AND seq>? ORDER BY seq ASC`, sessionID, agentSessionEpoch, after.Seq)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	envelopes := []map[string]any{}
	for rows.Next() {
		var seq, ts int64
		var payload string
		if err := rows.Scan(&seq, &ts, &payload); err != nil {
			return nil, err
		}
		var event any
		if err := json.Unmarshal([]byte(payload), &event); err != nil {
			return nil, err
		}
		envelopes = append(envelopes, agentEventEnvelope(sessionID, seq, ts, event))
	}
	return envelopes, rows.Err()
}

func botUserMessageEvent(turnID, promptID, text string, startedAt int64, queued bool) map[string]any {
	return map[string]any{
		"type": "item",
		"item": map[string]any{
			"id":          "user-" + promptID,
			"kind":        "user_message",
			"clientId":    promptID,
			"queued":      queued,
			"content":     []map[string]any{{"type": "text", "text": text}},
			"startedAtMs": startedAt,
		},
		"turnId": turnID,
	}
}

func botTurnEvent(turnID, status string, startedAt int64, completedAt int64, runErr error) map[string]any {
	turn := map[string]any{
		"id":          turnID,
		"status":      status,
		"startedAtMs": startedAt,
	}
	if completedAt > 0 {
		turn["completedAtMs"] = completedAt
	}
	if runErr != nil {
		kind := "unknown"
		if errors.Is(runErr, context.Canceled) {
			kind = "host_stopped"
		}
		turn["error"] = map[string]any{"message": runErr.Error(), "kind": kind}
	}
	return map[string]any{"type": "turn", "turn": turn}
}

func botAgentMessageEvent(turnID, text string, startedAt int64, completedAt int64) map[string]any {
	item := map[string]any{
		"id":          "agent-" + turnID,
		"kind":        "agent_message",
		"text":        text,
		"startedAtMs": startedAt,
	}
	if completedAt > 0 {
		item["completedAtMs"] = completedAt
	}
	return map[string]any{"type": "item", "item": item, "turnId": turnID}
}

func botReasoningEvent(turnID, text string, startedAt int64, completedAt int64) map[string]any {
	item := map[string]any{
		"id":          "reasoning-" + turnID,
		"kind":        "reasoning",
		"text":        text,
		"startedAtMs": startedAt,
	}
	if completedAt > 0 {
		item["completedAtMs"] = completedAt
	}
	return map[string]any{"type": "item", "item": item, "turnId": turnID}
}

func (s *Server) recordBotPromptEvent(ctx context.Context, sessionID, turnID, promptID, text string, ts int64) {
	_, _ = s.appendAgentSessionEvent(ctx, sessionID, botUserMessageEvent(turnID, promptID, text, ts, true), ts, true)
}

func (s *Server) recordBotTurnStarted(ctx context.Context, sessionID, turnID, promptID, input string, ts int64) {
	_, _ = s.appendAgentSessionEvent(ctx, sessionID, botUserMessageEvent(turnID, promptID, input, ts, false), ts, true)
	_, _ = s.appendAgentSessionEvent(ctx, sessionID, botTurnEvent(turnID, "running", ts, 0, nil), ts, true)
	_, _ = s.appendAgentSessionEvent(ctx, sessionID, botAgentMessageEvent(turnID, "", ts, 0), ts, true)
}

func (s *Server) recordBotTurnFinished(ctx context.Context, sessionID, turnID, status, answer, thinking string, startedAt, finishedAt int64, runErr error) {
	if thinking != "" {
		_, _ = s.appendAgentSessionEvent(ctx, sessionID, botReasoningEvent(turnID, thinking, startedAt, finishedAt), finishedAt, true)
	}
	_, _ = s.appendAgentSessionEvent(ctx, sessionID, botAgentMessageEvent(turnID, answer, startedAt, finishedAt), finishedAt, true)
	_, _ = s.appendAgentSessionEvent(ctx, sessionID, botTurnEvent(turnID, status, startedAt, finishedAt, runErr), finishedAt, true)
}

func (s *Server) broadcastBotTextDelta(sessionID, turnID, appendText string) {
	if appendText == "" {
		return
	}
	s.agentHub.broadcast(sessionID, map[string]any{
		"v":         1,
		"sessionId": sessionID,
		"ts":        nowMillis(),
		"delta": map[string]any{
			"type":   "text",
			"itemId": "agent-" + turnID,
			"append": appendText,
		},
	})
}

func (s *Server) ensureAgentSessionJournal(ctx context.Context, sessionID string) error {
	rows, err := s.auth.db.QueryContext(ctx, `SELECT id,prompt_id,status,input_text,COALESCE(response_text,''),COALESCE(error,''),created_at,COALESCE(finished_at,0) FROM agent_turns WHERE session_id=? ORDER BY created_at ASC,id ASC`, sessionID)
	if err != nil {
		return fmt.Errorf("load agent turns for journal repair: %w", err)
	}
	type turnRow struct {
		id, promptID, status, input, response, errorText string
		created, finished                                int64
	}
	turns := []turnRow{}
	for rows.Next() {
		var row turnRow
		var promptID sql.NullString
		if err := rows.Scan(&row.id, &promptID, &row.status, &row.input, &row.response, &row.errorText, &row.created, &row.finished); err != nil {
			rows.Close()
			return err
		}
		row.promptID = promptID.String
		if row.promptID == "" {
			row.promptID = row.id
		}
		turns = append(turns, row)
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if err := rows.Err(); err != nil {
		return err
	}

	eventRows, err := s.auth.db.QueryContext(ctx, `SELECT payload FROM agent_session_events WHERE session_id=? AND epoch=? ORDER BY seq ASC`, sessionID, agentSessionEpoch)
	if err != nil {
		return fmt.Errorf("load events for journal repair: %w", err)
	}
	itemPresent := map[string]bool{}
	agentCompleted := map[string]bool{}
	turnStatuses := map[string]string{}
	for eventRows.Next() {
		var payload string
		if err := eventRows.Scan(&payload); err != nil {
			eventRows.Close()
			return err
		}
		var event struct {
			Type string `json:"type"`
			Turn struct {
				ID     string `json:"id"`
				Status string `json:"status"`
			} `json:"turn"`
			Item struct {
				ID            string `json:"id"`
				CompletedAtMs int64  `json:"completedAtMs"`
			} `json:"item"`
		}
		if json.Unmarshal([]byte(payload), &event) != nil {
			continue
		}
		if event.Item.ID != "" {
			itemPresent[event.Item.ID] = true
			if strings.HasPrefix(event.Item.ID, "agent-") && event.Item.CompletedAtMs > 0 {
				agentCompleted[strings.TrimPrefix(event.Item.ID, "agent-")] = true
			}
		}
		if event.Type == "turn" && event.Turn.ID != "" {
			turnStatuses[event.Turn.ID] = event.Turn.Status
		}
	}
	if err := eventRows.Close(); err != nil {
		return err
	}
	if err := eventRows.Err(); err != nil {
		return err
	}

	appendRepair := func(event map[string]any, ts int64, dedupeKey string) error {
		_, err := s.appendAgentSessionEventAtomic(ctx, sessionID, event, ts, dedupeKey)
		if errors.Is(err, errAgentSessionEventDuplicate) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("append journal repair %s: %w", dedupeKey, err)
		}
		return nil
	}
	for _, turn := range turns {
		if !itemPresent["user-"+turn.promptID] {
			if err := appendRepair(botUserMessageEvent(turn.id, turn.promptID, turn.input, turn.created, turn.status == "queued"), turn.created, "control-repair:user:"+turn.id); err != nil {
				return err
			}
		}
		status := turn.status
		if status == "queued" {
			continue
		}
		if status != "running" && status != "completed" && status != "failed" && status != "interrupted" {
			status = "failed"
		}
		completed := turn.finished
		if status == "running" {
			completed = 0
		} else if completed == 0 {
			completed = turn.created
		}
		terminal := status != "running"
		if terminal && turn.response != "" && !agentCompleted[turn.id] {
			if err := appendRepair(botAgentMessageEvent(turn.id, turn.response, turn.created, completed), completed, "control-repair:agent:"+turn.id); err != nil {
				return err
			}
		}
		existingStatus := turnStatuses[turn.id]
		if terminal {
			if existingStatus == status {
				continue
			}
		} else if existingStatus != "" {
			continue
		}
		var turnErr error
		if status == "failed" {
			if turn.errorText != "" {
				turnErr = errors.New(turn.errorText)
			} else {
				turnErr = errors.New("bot turn failed")
			}
		}
		if err := appendRepair(botTurnEvent(turn.id, status, turn.created, completed, turnErr), completed, "control-repair:turn:"+turn.id+":"+status); err != nil {
			return err
		}
	}
	return nil
}

func (s *Server) agentSessionState(ctx context.Context, session *agentSessionRow) map[string]any {
	status := "idle"
	var active int64
	if err := s.auth.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM agent_turns WHERE session_id=? AND status IN ('queued','running')`, session.ID).Scan(&active); err == nil && active > 0 {
		status = "running"
	}
	return map[string]any{
		"status":  status,
		"harness": "agent-harness",
	}
}

func (s *Server) issueAgentSessionStreamAccess(ctx context.Context, userID, sessionID string) (map[string]any, error) {
	if _, err := s.sessionForUser(ctx, userID, sessionID); err != nil {
		return nil, err
	}
	ticket, err := s.agentTickets.issue(sessionID, userID, agentSessionTicketLifetime)
	if err != nil {
		return nil, err
	}
	baseURL := s.issuer + "/v2/agent-runtime"
	return map[string]any{
		"url":              baseURL + "/sessions/" + sessionID + "/stream",
		"baseUrl":          baseURL,
		"ticket":           ticket,
		"expiresInSeconds": int(agentSessionTicketLifetime / time.Second),
	}, nil
}

func (s *Server) agentSessionTicketAuth(w http.ResponseWriter, r *http.Request, sessionID string) (agentSessionTicket, bool) {
	token := r.URL.Query().Get("ticket")
	if token == "" {
		token = bearerToken(r)
	}
	ticket, ok := s.agentTickets.validate(token, sessionID)
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return agentSessionTicket{}, false
	}
	if _, err := s.sessionForUser(r.Context(), ticket.UserID, sessionID); err != nil {
		http.Error(w, "forbidden", http.StatusForbidden)
		return agentSessionTicket{}, false
	}
	return ticket, true
}

func (s *Server) handleAgentSessionHead(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sessionID := r.PathValue("sessionId")
	ticket, ok := s.agentSessionTicketAuth(w, r, sessionID)
	if !ok {
		return
	}
	session, err := s.sessionForUser(r.Context(), ticket.UserID, sessionID)
	if err != nil {
		http.Error(w, "session not found", http.StatusNotFound)
		return
	}
	if err := s.ensureAgentSessionJournal(r.Context(), sessionID); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	cursor, hasCursor, err := s.latestAgentSessionCursor(r.Context(), sessionID)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	var cursorValue any
	if hasCursor {
		cursorValue = cursor
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"cursor":    cursorValue,
		"session":   s.agentSessionState(r.Context(), session),
		"updatedAt": session.LastActivityAt,
	})
}

func (s *Server) handleAgentSessionEvents(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sessionID := r.PathValue("sessionId")
	if _, ok := s.agentSessionTicketAuth(w, r, sessionID); !ok {
		return
	}
	if err := s.ensureAgentSessionJournal(r.Context(), sessionID); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	var before *agentSessionCursor
	if raw := r.URL.Query().Get("before"); raw != "" {
		cursor, err := parseAgentSessionCursor(raw)
		if err != nil || cursor.Epoch != agentSessionEpoch {
			writeJSON(w, http.StatusOK, map[string]any{"reset": "invalid_cursor"})
			return
		}
		before = &cursor
	}
	limit := agentSessionPageLimit
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed > 0 {
			limit = min(parsed, 500)
		}
	}
	envelopes, nextBefore, hasMore, err := s.readAgentSessionEvents(r.Context(), sessionID, before, nil, limit)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	var next any
	if hasMore {
		next = nextBefore
	}
	writeJSON(w, http.StatusOK, map[string]any{"envelopes": envelopes, "nextBefore": next})
}

func (s *Server) handleAgentSessionStream(w http.ResponseWriter, r *http.Request) {
	sessionID := r.PathValue("sessionId")
	if _, ok := s.agentSessionTicketAuth(w, r, sessionID); !ok {
		return
	}
	if err := s.ensureAgentSessionJournal(r.Context(), sessionID); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if s.Draining() {
		http.Error(w, "server draining", http.StatusServiceUnavailable)
		return
	}
	conn, err := acceptRelayWebSocket(w, r)
	if err != nil {
		return
	}
	client := &realtimeClient{conn: conn}
	if s.Draining() {
		_ = conn.Close(websocket.StatusGoingAway, "server draining")
		return
	}
	s.agentHub.add(sessionID, client)
	defer func() {
		s.agentHub.remove(sessionID, client)
		_ = conn.Close(websocket.StatusNormalClosure, "closed")
	}()

	var replay []map[string]any
	if raw := r.URL.Query().Get("since"); raw != "" {
		since, err := parseAgentSessionCursor(raw)
		if err != nil {
			writeRealtimeJSON(client, map[string]any{"v": 1, "sessionId": sessionID, "ts": nowMillis(), "reset": map[string]any{"reason": "invalid_cursor"}})
		} else if since.Epoch != agentSessionEpoch {
			writeRealtimeJSON(client, map[string]any{"v": 1, "sessionId": sessionID, "ts": nowMillis(), "reset": map[string]any{"reason": "epoch_changed"}})
		} else {
			replay, err = s.readAgentSessionEventsSince(r.Context(), sessionID, since)
			if err != nil {
				writeRealtimeJSON(client, map[string]any{"v": 1, "sessionId": sessionID, "ts": nowMillis(), "reset": map[string]any{"reason": "journal_missing"}})
			}
		}
	} else {
		replay, _, _, err = s.readAgentSessionEvents(r.Context(), sessionID, nil, nil, agentSessionPageLimit)
		if err != nil {
			writeRealtimeJSON(client, map[string]any{"v": 1, "sessionId": sessionID, "ts": nowMillis(), "reset": map[string]any{"reason": "journal_missing"}})
		}
	}
	for _, envelope := range replay {
		writeRealtimeJSON(client, envelope)
	}
	for {
		messageType, data, err := conn.Read(context.Background())
		if err != nil {
			return
		}
		if messageType == websocket.MessageText && string(data) == "ping" {
			client.writeMu.Lock()
			_ = client.conn.Write(context.Background(), websocket.MessageText, []byte("pong"))
			client.writeMu.Unlock()
		}
	}
}
