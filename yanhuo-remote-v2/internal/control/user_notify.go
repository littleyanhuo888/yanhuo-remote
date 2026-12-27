package control

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"yanhuo-remote-v2/internal/notify"
)

// userNotifyStore keeps each tenant's notification provider configuration
// encrypted at rest in control.db. The cloud never stores chat bodies, diffs,
// prompts or attachments; only the provider secrets a user voluntarily saves.
type userNotifyStore struct {
	auth *AuthStore
	mu   sync.Mutex
	key  []byte
}

func newUserNotifyStore(auth *AuthStore) *userNotifyStore {
	return &userNotifyStore{auth: auth}
}

func (n *userNotifyStore) encryptionKey() ([]byte, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if len(n.key) == 32 {
		return n.key, nil
	}
	if n.auth == nil || n.auth.dbPath == "" {
		return nil, errors.New("notify store is not configured")
	}
	path := filepath.Join(filepath.Dir(n.auth.dbPath), "user-notify.key")
	if data, err := os.ReadFile(path); err == nil && len(data) == 32 {
		n.key = data
		return n.key, nil
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, key, 0o600); err != nil {
		return nil, err
	}
	n.key = key
	return key, nil
}

func (n *userNotifyStore) seal(cfg notify.Config) (string, error) {
	key, err := n.encryptionKey()
	if err != nil {
		return "", err
	}
	plain, err := json.Marshal(cfg)
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(gcm.Seal(nonce, nonce, plain, nil)), nil
}

func (n *userNotifyStore) open(encoded string) (notify.Config, error) {
	var cfg notify.Config
	if encoded == "" {
		return cfg, sql.ErrNoRows
	}
	key, err := n.encryptionKey()
	if err != nil {
		return cfg, err
	}
	data, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return cfg, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return cfg, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return cfg, err
	}
	if len(data) < gcm.NonceSize() {
		return cfg, errors.New("notify config is truncated")
	}
	plain, err := gcm.Open(nil, data[:gcm.NonceSize()], data[gcm.NonceSize():], nil)
	if err != nil {
		return cfg, err
	}
	if err := json.Unmarshal(plain, &cfg); err != nil {
		return cfg, err
	}
	return cfg, nil
}

func (n *userNotifyStore) load(userID string) (notify.Config, bool, error) {
	var enabled int
	var encoded string
	err := n.auth.db.QueryRowContext(context.Background(),
		`SELECT enabled,config_encrypted FROM user_notify_configs WHERE user_id=?`, userID).Scan(&enabled, &encoded)
	if errors.Is(err, sql.ErrNoRows) {
		return notify.Config{}, false, nil
	}
	if err != nil {
		return notify.Config{}, false, err
	}
	cfg, err := n.open(encoded)
	if err != nil {
		return notify.Config{}, false, err
	}
	cfg.Enabled = enabled != 0
	return cfg, true, nil
}

func (n *userNotifyStore) save(userID string, cfg notify.Config) error {
	encoded, err := n.seal(cfg)
	if err != nil {
		return err
	}
	enabled := 0
	if cfg.Enabled {
		enabled = 1
	}
	_, err = n.auth.db.ExecContext(context.Background(),
		`INSERT INTO user_notify_configs(user_id,enabled,provider,config_encrypted,updated_at) VALUES(?,?,?,?,?)
		 ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled,provider=excluded.provider,config_encrypted=excluded.config_encrypted,updated_at=excluded.updated_at`,
		userID, enabled, string(cfg.Provider), encoded, nowMillis())
	return err
}

func defaultNotifyEvents() notify.Events {
	return notify.Events{ApprovalRequested: true, TurnCompleted: true, TurnFailed: true}
}

func (s *Server) handleUserNotifyConfig(w http.ResponseWriter, r *http.Request) {
	_, user, err := s.session(r)
	if err != nil {
		writeJSON(w, 401, map[string]any{"error": "UNAUTHORIZED"})
		return
	}
	if s.notify == nil {
		writeJSON(w, 503, map[string]any{"error": "notifications are unavailable"})
		return
	}
	switch r.Method {
	case http.MethodGet:
		cfg, found, loadErr := s.notify.load(user.ID)
		if loadErr != nil {
			writeJSON(w, 500, map[string]any{"error": "could not load notification config"})
			return
		}
		if !found {
			writeJSON(w, 200, map[string]any{"enabled": false, "configured": false, "events": defaultNotifyEvents()})
			return
		}
		writeJSON(w, 200, notify.RedactedConfigFor(cfg))
	case http.MethodPut:
		var body struct {
			Enabled           *bool          `json:"enabled"`
			Provider          string         `json:"provider"`
			WebhookURL        string         `json:"webhookUrl"`
			SigningSecret     string         `json:"signingSecret"`
			BotToken          string         `json:"botToken"`
			ChatID            string         `json:"chatId"`
			WebPushEndpoint   string         `json:"webPushEndpoint"`
			WebPushAuth       string         `json:"webPushAuth"`
			WebPushP256DH     string         `json:"webPushP256dh"`
			Events            *notify.Events `json:"events"`
			MinTurnDurationMs int64          `json:"minTurnDurationMs"`
			IncludePreview    bool           `json:"includePreview"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&body); err != nil {
			writeJSON(w, 400, map[string]any{"error": "invalid json"})
			return
		}
		cfg := notify.Config{
			Enabled:           body.Enabled != nil && *body.Enabled,
			Provider:          notify.Provider(strings.TrimSpace(body.Provider)),
			WebhookURL:        strings.TrimSpace(body.WebhookURL),
			SigningSecret:     body.SigningSecret,
			BotToken:          body.BotToken,
			ChatID:            body.ChatID,
			WebPushEndpoint:   body.WebPushEndpoint,
			WebPushAuth:       body.WebPushAuth,
			WebPushP256DH:     body.WebPushP256DH,
			PublicBaseURL:     s.issuer,
			Events:            defaultNotifyEvents(),
			MinTurnDurationMs: body.MinTurnDurationMs,
			IncludePreview:    body.IncludePreview,
		}
		if body.Events != nil {
			cfg.Events = *body.Events
		}
		if err := notify.Validate(cfg, cfg.Enabled); err != nil {
			writeJSON(w, 400, map[string]any{"error": err.Error()})
			return
		}
		if err := s.notify.save(user.ID, cfg); err != nil {
			writeJSON(w, 500, map[string]any{"error": "could not save notification config"})
			return
		}
		writeJSON(w, 200, notify.RedactedConfigFor(cfg))
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

type publishedSessionEvent struct {
	Type          string `json:"type"`
	EventKind     string `json:"eventKind"`
	HostID        string `json:"hostId"`
	SessionID     string `json:"sessionId"`
	SessionTitle  string `json:"sessionTitle"`
	ApprovalID    string `json:"approvalId"`
	ApprovalTitle string `json:"approvalTitle"`
	TurnID        string `json:"turnId"`
}

func (s *Server) hasForegroundUser(userID string) bool {
	s.realtime.mu.Lock()
	defer s.realtime.mu.Unlock()
	now := s.realtime.now()
	for c := range s.realtime.users[userID] {
		if c.visible && now.Sub(c.lastSeen) < 40*time.Second {
			return true
		}
	}
	return false
}

func notificationEventType(kind string) (notify.EventType, bool) {
	switch kind {
	case "approval.requested":
		return notify.EventPermissionRequest, true
	case "turn.completed":
		return notify.EventTurnCompleted, true
	case "turn.failed":
		return notify.EventTurnFailed, true
	default:
		return "", false
	}
}

// dispatchUserNotification runs asynchronously: a slow Bark/Telegram/Webhook
// endpoint must never hold the publishing host's HTTP request open.
func (s *Server) dispatchUserNotification(userID string, event publishedSessionEvent) {
	if s.notify == nil {
		return
	}
	if event.EventKind == "approval.requested" && event.ApprovalID != "" && event.SessionID != "" {
		org, machine, ok := strings.Cut(event.HostID, ":")
		if ok {
			s.scheduleReminder(userID, event, func() bool {
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				owns, err := s.auth.UserOwnsHost(ctx, userID, org, machine)
				if err != nil || !owns {
					return false
				}
				state, err := s.newHostAgentClient(org, machine, userID).approvalState(ctx, event.SessionID, event.ApprovalID)
				return err == nil && state != nil && state.Status == "pending"
			}, func() { s.sendUserNotification(userID, event) })
		}
	}
	s.sendUserNotification(userID, event)
}

func (s *Server) scheduleReminder(user string, event publishedSessionEvent, pending func() bool, send func()) {
	key := [4]string{user, event.HostID, event.SessionID, event.ApprovalID}
	r := s.realtime
	r.mu.Lock()
	if r.reminders[key] {
		r.mu.Unlock()
		return
	}
	r.reminders[key] = true
	r.mu.Unlock()
	r.after(2*time.Minute, func() {
		defer func() { r.mu.Lock(); delete(r.reminders, key); r.mu.Unlock() }()
		if !s.hasForegroundUser(user) && pending() {
			send()
		}
	})
}

func (s *Server) sendUserNotification(userID string, event publishedSessionEvent) {
	if s.hasForegroundUser(userID) {
		return
	}
	eventType, ok := notificationEventType(event.EventKind)
	if !ok {
		return
	}
	cfg, found, err := s.notify.load(userID)
	if err != nil || !found || !cfg.Enabled {
		return
	}
	if cfg.PublicBaseURL == "" {
		cfg.PublicBaseURL = s.issuer
	}
	msg := notify.BuildMessage(cfg, notify.Event{
		Type: eventType, HostID: event.HostID, SessionID: event.SessionID,
		SessionTitle: event.SessionTitle, ApprovalID: event.ApprovalID,
		ApprovalTitle: event.ApprovalTitle, TurnID: event.TurnID,
	})
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := notify.Deliver(ctx, cfg, msg); err != nil {
			logRequest("user notification failed user=%s event=%s", userID, event.EventKind)
		}
	}()
}
