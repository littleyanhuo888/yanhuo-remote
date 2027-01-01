package control

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type realtimeClient struct {
	conn     *websocket.Conn
	writeMu  sync.Mutex
	userID   string
	status   string
	visible  bool
	lastSeen time.Time
}

type realtimeState struct {
	pingInterval time.Duration
	pingTimeout  time.Duration
	now          func() time.Time
	after        func(time.Duration, func()) *time.Timer
	reminders    map[[4]string]bool

	mu    sync.Mutex
	orgs  map[string]map[*realtimeClient]bool
	users map[string]map[*realtimeClient]bool
}

func newRealtimeState() *realtimeState {
	return &realtimeState{now: time.Now, after: time.AfterFunc, reminders: make(map[[4]string]bool),
		pingInterval: 30 * time.Second,
		pingTimeout:  15 * time.Second,
		orgs:         make(map[string]map[*realtimeClient]bool),
		users:        make(map[string]map[*realtimeClient]bool),
	}
}

func realtimeSocketToken(r *http.Request) string {
	if token := r.URL.Query().Get("token"); token != "" {
		return token
	}
	return bearerToken(r)
}

func writeRealtimeJSON(client *realtimeClient, value any) {
	data, err := json.Marshal(value)
	if err != nil {
		return
	}
	client.writeMu.Lock()
	defer client.writeMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = client.conn.Write(ctx, websocket.MessageText, data)
}

func (s *Server) orgClients(organizationID string) []*realtimeClient {
	s.realtime.mu.Lock()
	defer s.realtime.mu.Unlock()
	clients := make([]*realtimeClient, 0, len(s.realtime.orgs[organizationID]))
	for client := range s.realtime.orgs[organizationID] {
		clients = append(clients, client)
	}
	return clients
}

func (s *Server) broadcastOrgPresence(organizationID string) {
	clients := s.orgClients(organizationID)
	users := make(map[string]string)
	for _, client := range clients {
		if users[client.userID] != "active" {
			users[client.userID] = client.status
		}
	}
	for _, client := range clients {
		writeRealtimeJSON(client, map[string]any{"type": "presence", "users": users})
	}
}

func (s *Server) handleRealtimeOrgNudges(w http.ResponseWriter, r *http.Request) {
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/v2/org/"), "/")
	if len(parts) != 2 || parts[1] != "nudges" || parts[0] == "" {
		http.Error(w, "not found", 404)
		return
	}
	organizationID := parts[0]
	claims, err := s.verifyControlJWT(realtimeSocketToken(r))
	if err != nil {
		http.Error(w, "unauthorized", 401)
		return
	}
	allowed := false
	for _, claimed := range claims.OrganizationID {
		if claimed == organizationID {
			allowed = true
			break
		}
	}
	if !allowed {
		http.Error(w, "forbidden", 403)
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
	client := &realtimeClient{conn: conn, userID: claims.Subject, status: "active"}
	s.realtime.mu.Lock()
	if s.Draining() {
		// Re-checked under realtime.mu: the drain broadcast snapshots under the
		// same mutex, so this client either registered before the snapshot (and
		// received the notice) or is rejected now — never silently in between.
		s.realtime.mu.Unlock()
		_ = conn.Close(websocket.StatusGoingAway, "server draining")
		return
	}
	if s.realtime.orgs[organizationID] == nil {
		s.realtime.orgs[organizationID] = make(map[*realtimeClient]bool)
	}
	s.realtime.orgs[organizationID][client] = true
	s.realtime.mu.Unlock()
	s.broadcastOrgPresence(organizationID)
	defer func() {
		s.realtime.mu.Lock()
		delete(s.realtime.orgs[organizationID], client)
		if len(s.realtime.orgs[organizationID]) == 0 {
			delete(s.realtime.orgs, organizationID)
		}
		s.realtime.mu.Unlock()
		_ = conn.Close(websocket.StatusNormalClosure, "closed")
		s.broadcastOrgPresence(organizationID)
	}()

	for {
		messageType, data, err := conn.Read(context.Background())
		if err != nil {
			return
		}
		if messageType != websocket.MessageText {
			continue
		}
		text := string(data)
		if text == "ping" {
			client.writeMu.Lock()
			_ = client.conn.Write(context.Background(), websocket.MessageText, []byte("pong"))
			client.writeMu.Unlock()
			continue
		}
		var report struct {
			Type   string `json:"type"`
			Status string `json:"status"`
		}
		if json.Unmarshal(data, &report) == nil && report.Type == "presence" && (report.Status == "active" || report.Status == "away") {
			client.status = report.Status
			s.broadcastOrgPresence(organizationID)
		}
	}
}

func (s *Server) requireRealtimeOrg(w http.ResponseWriter, r *http.Request, organizationID string) bool {
	claims, err := s.verifyControlJWT(realtimeSocketToken(r))
	if err != nil {
		http.Error(w, "unauthorized", 401)
		return false
	}
	for _, claimed := range claims.OrganizationID {
		if claimed == organizationID {
			return true
		}
	}
	http.Error(w, "forbidden", 403)
	return false
}

func (s *Server) handleRealtimeNudge(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", 405)
		return
	}
	var body struct {
		OrganizationID string          `json:"organizationId"`
		Kind           string          `json:"kind"`
		Update         json.RawMessage `json:"update"`
	}
	if err := readJSON(r, &body); err != nil || body.OrganizationID == "" || body.Kind == "" {
		http.Error(w, "bad request", 400)
		return
	}
	if !s.requireRealtimeOrg(w, r, body.OrganizationID) {
		return
	}
	updates := []json.RawMessage{}
	if len(body.Update) != 0 && string(body.Update) != "null" {
		updates = append(updates, body.Update)
	}
	message := map[string]any{"type": "nudge", "kinds": []string{body.Kind}, "updates": updates}
	for _, client := range s.orgClients(body.OrganizationID) {
		writeRealtimeJSON(client, message)
	}
	writeJSON(w, 200, map[string]any{"ok": true})
}

func (s *Server) handleRealtimeUserEvents(w http.ResponseWriter, r *http.Request) {
	var userID string
	if ticket := r.URL.Query().Get("ticket"); ticket != "" {
		entry, ok := s.wsTickets.consume(ticket)
		if !ok {
			http.Error(w, "unauthorized", 401)
			return
		}
		userID = entry.userID
	} else {
		claims, err := s.verifyControlJWT(realtimeSocketToken(r))
		if err != nil {
			http.Error(w, "unauthorized", 401)
			return
		}
		userID = claims.Subject
	}
	if s.Draining() {
		http.Error(w, "server draining", http.StatusServiceUnavailable)
		return
	}
	conn, err := acceptRelayWebSocket(w, r)
	if err != nil {
		return
	}
	client := &realtimeClient{conn: conn, userID: userID}
	s.realtime.mu.Lock()
	if s.Draining() {
		s.realtime.mu.Unlock()
		_ = conn.Close(websocket.StatusGoingAway, "server draining")
		return
	}
	if s.realtime.users[client.userID] == nil {
		s.realtime.users[client.userID] = make(map[*realtimeClient]bool)
	}
	s.realtime.users[client.userID][client] = true
	s.realtime.mu.Unlock()
	defer func() {
		s.realtime.mu.Lock()
		delete(s.realtime.users[client.userID], client)
		if len(s.realtime.users[client.userID]) == 0 {
			delete(s.realtime.users, client.userID)
		}
		s.realtime.mu.Unlock()
		_ = conn.Close(websocket.StatusNormalClosure, "closed")
	}()
	ctx, stop := context.WithCancel(r.Context())
	defer stop()
	// Read processes control frames internally. Only application messages
	// below count towards foreground presence.
	go func() {
		ticker := time.NewTicker(s.realtime.pingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				probe, cancel := context.WithTimeout(ctx, s.realtime.pingTimeout)
				err := conn.Ping(probe)
				cancel()
				if err != nil {
					stop()
					_ = conn.CloseNow()
					return
				}
			}
		}
	}()
	for {
		messageType, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		s.realtime.observe(client, data)
		if messageType == websocket.MessageText && string(data) == "ping" {
			client.writeMu.Lock()
			_ = client.conn.Write(ctx, websocket.MessageText, []byte("pong"))
			client.writeMu.Unlock()
		}
	}
}

func (s *Server) handleRealtimeUsersPublish(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", 405)
		return
	}
	claims, err := s.verifyControlJWT(realtimeSocketToken(r))
	if err != nil {
		http.Error(w, "unauthorized", 401)
		return
	}
	var body struct {
		UserIDs []string        `json:"userIds"`
		Event   json.RawMessage `json:"event"`
	}
	if err := readJSON(r, &body); err != nil || len(body.Event) == 0 {
		http.Error(w, "bad request", 400)
		return
	}
	// An empty userIds list means "my own account", which is the only target a
	// host may publish to. Explicit foreign ids are rejected below.
	targets := body.UserIDs
	if len(targets) == 0 {
		targets = []string{claims.Subject}
	}
	// A host may publish only to its own account. Accepting caller-supplied
	// user ids would turn this endpoint into a cross-tenant event injector.
	for _, userID := range targets {
		if userID != claims.Subject {
			http.Error(w, "forbidden", 403)
			return
		}
	}
	var event any
	if err := json.Unmarshal(body.Event, &event); err != nil {
		http.Error(w, "bad event", 400)
		return
	}
	var sessionEvent publishedSessionEvent
	_ = json.Unmarshal(body.Event, &sessionEvent)
	if sessionEvent.HostID != "" {
		organizationID, machineID, ok := strings.Cut(sessionEvent.HostID, ":")
		if !ok || organizationID == "" || machineID == "" {
			http.Error(w, "bad host id", 400)
			return
		}
		owns, ownErr := s.auth.UserOwnsHost(r.Context(), claims.Subject, organizationID, machineID)
		if ownErr != nil || !owns {
			http.Error(w, "forbidden", 403)
			return
		}
	}
	delivered := 0
	s.realtime.mu.Lock()
	clients := make([]*realtimeClient, 0)
	for _, userID := range targets {
		for client := range s.realtime.users[userID] {
			clients = append(clients, client)
		}
	}
	s.realtime.mu.Unlock()
	for _, client := range clients {
		writeRealtimeJSON(client, event)
		delivered++
	}
	if sessionEvent.EventKind != "" {
		s.dispatchUserNotification(claims.Subject, sessionEvent)
	}
	writeJSON(w, 200, map[string]any{"ok": true, "delivered": delivered})
}

func (r *realtimeState) observe(c *realtimeClient, data []byte) {
	var msg struct {
		Type    string
		Visible *bool
	}
	valid := json.Unmarshal(data, &msg) == nil && msg.Type == "visibility" && msg.Visible != nil
	r.mu.Lock()
	defer r.mu.Unlock()
	c.lastSeen = r.now()
	if valid {
		c.visible = *msg.Visible
	}
}
