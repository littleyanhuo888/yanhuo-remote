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
	conn    *websocket.Conn
	writeMu sync.Mutex
	userID  string
	status  string
}

type realtimeState struct {
	mu    sync.Mutex
	orgs  map[string]map[*realtimeClient]bool
	users map[string]map[*realtimeClient]bool
}

func newRealtimeState() *realtimeState {
	return &realtimeState{
		orgs:  make(map[string]map[*realtimeClient]bool),
		users: make(map[string]map[*realtimeClient]bool),
	}
}

func realtimeSocketToken(r *http.Request) string {
	if token := r.URL.Query().Get("token"); token != "" {
		return token
	}
	if token := bearerToken(r); token != "" {
		return token
	}
	if cookie, err := r.Cookie("yh_token"); err == nil {
		return cookie.Value
	}
	return ""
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
	claims, err := s.claimsFromToken(r.Context(), realtimeSocketToken(r))
	if err != nil {
		http.Error(w, "unauthorized", 401)
		return
	}
	member, memberErr := true, error(nil)
	if s.auth != nil {
		member, memberErr = s.auth.IsOrganizationMember(r.Context(), claims.Subject, organizationID)
	}
	allowed := false
	for _, claimed := range claims.OrganizationID {
		if claimed == organizationID {
			allowed = true
			break
		}
	}
	if !allowed || memberErr != nil || !member {
		http.Error(w, "forbidden", 403)
		return
	}
	conn, err := s.acceptRelayWebSocket(w, r)
	if err != nil {
		return
	}
	client := &realtimeClient{conn: conn, userID: claims.Subject, status: "active"}
	s.realtime.mu.Lock()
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
	claims, err := s.claimsFromToken(r.Context(), realtimeSocketToken(r))
	if err != nil {
		http.Error(w, "unauthorized", 401)
		return false
	}
	member := true
	if s.auth != nil {
		var memberErr error
		member, memberErr = s.auth.IsOrganizationMember(r.Context(), claims.Subject, organizationID)
		if memberErr != nil {
			member = false
		}
	}
	for _, claimed := range claims.OrganizationID {
		if claimed == organizationID && member {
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
	claims, err := s.claimsFromToken(r.Context(), realtimeSocketToken(r))
	if err != nil {
		http.Error(w, "unauthorized", 401)
		return
	}
	conn, err := s.acceptRelayWebSocket(w, r)
	if err != nil {
		return
	}
	client := &realtimeClient{conn: conn, userID: claims.Subject, status: "active"}
	s.realtime.mu.Lock()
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
	for {
		messageType, data, err := conn.Read(context.Background())
		if err != nil {
			return
		}
		if messageType != websocket.MessageText {
			continue
		}
		if string(data) == "ping" {
			client.writeMu.Lock()
			_ = client.conn.Write(context.Background(), websocket.MessageText, []byte("pong"))
			client.writeMu.Unlock()
			continue
		}
		var report struct {
			Type   string `json:"type"`
			Status string `json:"status"`
		}
		if json.Unmarshal(data, &report) == nil && report.Type == "presence" && (report.Status == "active" || report.Status == "background" || report.Status == "away") {
			client.status = report.Status
		}
	}
}

func (s *Server) userClients(userID string) []*realtimeClient {
	s.realtime.mu.Lock()
	defer s.realtime.mu.Unlock()
	clients := make([]*realtimeClient, 0, len(s.realtime.users[userID]))
	for client := range s.realtime.users[userID] {
		clients = append(clients, client)
	}
	return clients
}

func (s *Server) userHasActiveConnection(userID string) bool {
	for _, client := range s.userClients(userID) {
		if client.status == "active" {
			return true
		}
	}
	return false
}

// publishUserEvent is the only fan-out primitive for user-scoped events. It
// never performs authorization discovery or cross-user routing decisions here:
// the caller names exactly one already-authorized recipient.
func (s *Server) publishUserEvent(userID string, event any) int {
	delivered := 0
	for _, client := range s.userClients(userID) {
		writeRealtimeJSON(client, event)
		delivered++
	}
	return delivered
}

func (s *Server) publishUserEventWithOfflineNotify(userID string, event any) int {
	delivered := s.publishUserEvent(userID, event)
	s.maybeSendOfflineNotification(userID, event)
	return delivered
}

// canPublishUserEvent allows the normal self-publish path, plus the tightly
// scoped desktop-host path: a host owner may publish to another user only when
// the request names one host both accounts are bound to. The host credential is
// therefore never a cross-tenant broadcast capability.
func (s *Server) canPublishUserEvent(ctx context.Context, publisherUserID, targetUserID, hostID string) bool {
	if targetUserID == publisherUserID {
		return true
	}
	if hostID == "" || s.auth == nil {
		return false
	}
	organizationID, machineID, ok := splitCompositeHostID(hostID)
	if !ok {
		return false
	}
	publisherOwns, err := s.auth.UserOwnsHost(ctx, publisherUserID, organizationID, machineID)
	if err != nil || !publisherOwns {
		return false
	}
	targetMember, err := s.auth.IsOrganizationMember(ctx, targetUserID, organizationID)
	if err != nil || !targetMember {
		return false
	}
	targetHasHost, err := s.auth.UserHasHost(ctx, targetUserID, organizationID, machineID)
	return err == nil && targetHasHost
}

func (s *Server) handleRealtimeUsersPublish(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", 405)
		return
	}
	claims, err := s.claimsFromToken(r.Context(), realtimeSocketToken(r))
	if err != nil {
		http.Error(w, "unauthorized", 401)
		return
	}
	var body struct {
		UserIDs []string        `json:"userIds"`
		HostID  string          `json:"hostId"`
		Event   json.RawMessage `json:"event"`
	}
	if err := readJSON(r, &body); err != nil || len(body.UserIDs) == 0 || len(body.Event) == 0 {
		http.Error(w, "bad request", 400)
		return
	}
	var event any
	if err := json.Unmarshal(body.Event, &event); err != nil {
		http.Error(w, "bad event", 400)
		return
	}
	if body.HostID != "" {
		if record, ok := event.(map[string]any); ok {
			if eventHostID, _ := record["hostId"].(string); eventHostID != "" && eventHostID != body.HostID {
				http.Error(w, "forbidden", 403)
				return
			}
		}
	}
	for _, userID := range body.UserIDs {
		if !s.canPublishUserEvent(r.Context(), claims.Subject, userID, body.HostID) {
			http.Error(w, "forbidden", 403)
			return
		}
	}
	delivered := 0
	for _, userID := range body.UserIDs {
		delivered += s.publishUserEventWithOfflineNotify(userID, event)
	}
	writeJSON(w, 200, map[string]any{"ok": true, "delivered": delivered})
}
