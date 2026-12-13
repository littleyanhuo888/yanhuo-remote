package control

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

const redactedNotifySecret = "********"

var notifyEventTypes = map[string]bool{
	"approval.requested": true,
	"turn.completed":     true,
	"turn.failed":        true,
}

var notifyChannelTypes = map[string]bool{
	"bark": true, "feishu": true, "dingtalk": true, "telegram": true,
	"wecom": true, "webhook": true, "webpush": true,
}

type notifyChannelConfig struct {
	Enabled bool   `json:"enabled"`
	URL     string `json:"url,omitempty"`
	Token   string `json:"token,omitempty"`
	ChatID  string `json:"chatId,omitempty"`
	Secret  string `json:"secret,omitempty"`
}

type userNotifyConfig struct {
	Enabled  bool                           `json:"enabled"`
	Events   map[string]bool                `json:"events"`
	Channels map[string]notifyChannelConfig `json:"channels"`
}

func defaultUserNotifyConfig() userNotifyConfig {
	return userNotifyConfig{
		Enabled: false,
		Events: map[string]bool{
			"approval.requested": true,
			"turn.completed":     true,
			"turn.failed":        true,
		},
		Channels: map[string]notifyChannelConfig{},
	}
}

func (s *AuthStore) userNotifyConfigJSON(ctx context.Context, userID string) (string, bool, error) {
	var raw string
	err := s.db.QueryRowContext(ctx, `SELECT config_json FROM user_notify_configs WHERE user_id=?`, userID).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return raw, true, nil
}

func (s *AuthStore) saveUserNotifyConfig(ctx context.Context, userID string, raw string) error {
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO user_notify_configs(user_id,config_json,updated_at) VALUES(?,?,?)
		 ON CONFLICT(user_id) DO UPDATE SET config_json=excluded.config_json,updated_at=excluded.updated_at`,
		userID, raw, nowMillis())
	return err
}

func cleanNotifySecret(value string, maxLen int) (string, bool) {
	value = strings.TrimSpace(value)
	if len(value) > maxLen || strings.ContainsAny(value, "\x00\r\n") {
		return "", false
	}
	return value, true
}

func validateNotifyWebhookURL(value string, required bool) (string, bool) {
	value = strings.TrimSpace(value)
	if value == "" {
		return "", !required
	}
	if len(value) > 2048 || strings.ContainsAny(value, "\x00\r\n") {
		return "", false
	}
	u, err := url.Parse(value)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil {
		return "", false
	}
	return value, true
}

func validateUserNotifyConfig(config userNotifyConfig) (userNotifyConfig, error) {
	if config.Events == nil {
		config.Events = map[string]bool{}
	}
	for eventType := range config.Events {
		if !notifyEventTypes[eventType] {
			return config, fmt.Errorf("unsupported event type")
		}
	}
	for eventType := range notifyEventTypes {
		if _, exists := config.Events[eventType]; !exists {
			config.Events[eventType] = true
		}
	}
	if config.Channels == nil {
		config.Channels = map[string]notifyChannelConfig{}
	}
	for channelType, channel := range config.Channels {
		if !notifyChannelTypes[channelType] {
			return config, fmt.Errorf("unsupported channel type")
		}
		var ok bool
		requiredURL := channelType != "telegram" && channelType != "webpush"
		channel.URL, ok = validateNotifyWebhookURL(channel.URL, requiredURL && channel.Enabled)
		if !ok {
			return config, fmt.Errorf("invalid channel url")
		}
		if channel.Token, ok = cleanNotifySecret(channel.Token, 512); !ok {
			return config, fmt.Errorf("invalid channel token")
		}
		if channel.Secret, ok = cleanNotifySecret(channel.Secret, 512); !ok {
			return config, fmt.Errorf("invalid channel secret")
		}
		if channel.ChatID, ok = cleanNotifySecret(channel.ChatID, 128); !ok {
			return config, fmt.Errorf("invalid telegram chat id")
		}
		if channel.Enabled {
			switch channelType {
			case "telegram":
				if channel.Token == "" || channel.ChatID == "" {
					return config, fmt.Errorf("telegram channel is incomplete")
				}
			case "webpush":
				// Reserved: accepted so clients can feature-detect it, but no push
				// transport is attempted until WebPush keys/subscriptions are designed.
			default:
				if channel.URL == "" {
					return config, fmt.Errorf("channel url is required")
				}
			}
		}
		config.Channels[channelType] = channel
	}
	return config, nil
}

func decodeUserNotifyConfig(raw string) (userNotifyConfig, error) {
	config := defaultUserNotifyConfig()
	if strings.TrimSpace(raw) == "" {
		return config, nil
	}
	if err := json.Unmarshal([]byte(raw), &config); err != nil {
		return config, err
	}
	return validateUserNotifyConfig(config)
}

func redactUserNotifyConfig(config userNotifyConfig) userNotifyConfig {
	out := config
	out.Events = make(map[string]bool, len(config.Events))
	for key, value := range config.Events {
		out.Events[key] = value
	}
	out.Channels = make(map[string]notifyChannelConfig, len(config.Channels))
	for key, channel := range config.Channels {
		if channel.URL != "" {
			channel.URL = redactedNotifySecret
		}
		if channel.Token != "" {
			channel.Token = redactedNotifySecret
		}
		if channel.ChatID != "" {
			channel.ChatID = redactedNotifySecret
		}
		if channel.Secret != "" {
			channel.Secret = redactedNotifySecret
		}
		out.Channels[key] = channel
	}
	return out
}

// preserveRedactedNotifySecrets lets clients PUT the redacted representation
// they received back without accidentally destroying secrets. A newly written
// nonempty value always replaces the old one.
func preserveRedactedNotifySecrets(next, previous userNotifyConfig) userNotifyConfig {
	for channelType, channel := range next.Channels {
		old := previous.Channels[channelType]
		if channel.URL == redactedNotifySecret {
			channel.URL = old.URL
		}
		if channel.Token == redactedNotifySecret {
			channel.Token = old.Token
		}
		if channel.ChatID == redactedNotifySecret {
			channel.ChatID = old.ChatID
		}
		if channel.Secret == redactedNotifySecret {
			channel.Secret = old.Secret
		}
		next.Channels[channelType] = channel
	}
	return next
}

func (s *Server) loadUserNotifyConfig(ctx context.Context, userID string) (userNotifyConfig, error) {
	raw, found, err := s.auth.userNotifyConfigJSON(ctx, userID)
	if err != nil {
		return defaultUserNotifyConfig(), err
	}
	if !found {
		return defaultUserNotifyConfig(), nil
	}
	return decodeUserNotifyConfig(raw)
}

func (s *Server) handleMobileNotifyConfig(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	principal, err := s.mobilePrincipal(r)
	if err != nil {
		writeMobileUnauthorized(w)
		return
	}
	switch r.Method {
	case http.MethodGet:
		config, err := s.loadUserNotifyConfig(r.Context(), principal.userID)
		if err != nil {
			writeJSON(w, 500, map[string]any{"error": "notify config load failed"})
			return
		}
		writeJSON(w, 200, map[string]any{"config": redactUserNotifyConfig(config)})
	case http.MethodPut:
		var body struct {
			Config userNotifyConfig `json:"config"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&body); err != nil {
			writeJSON(w, 400, map[string]any{"error": "invalid body"})
			return
		}
		previous, err := s.loadUserNotifyConfig(r.Context(), principal.userID)
		if err != nil {
			writeJSON(w, 500, map[string]any{"error": "notify config load failed"})
			return
		}
		candidate := preserveRedactedNotifySecrets(body.Config, previous)
		config, err := validateUserNotifyConfig(candidate)
		if err != nil {
			writeJSON(w, 400, map[string]any{"error": "invalid notify config"})
			return
		}
		raw, err := json.Marshal(config)
		if err != nil {
			writeJSON(w, 500, map[string]any{"error": "notify config encode failed"})
			return
		}
		if err := s.auth.saveUserNotifyConfig(r.Context(), principal.userID, string(raw)); err != nil {
			writeJSON(w, 500, map[string]any{"error": "notify config save failed"})
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true, "config": redactUserNotifyConfig(config)})
	default:
		writeJSON(w, 405, map[string]any{"error": "method not allowed"})
	}
}

type outgoingNotification struct {
	Kind      string `json:"kind"`
	Title     string `json:"title"`
	Body      string `json:"body"`
	DeepLink  string `json:"deepLink,omitempty"`
	HostID    string `json:"hostId,omitempty"`
	SessionID string `json:"sessionId,omitempty"`
	Test      bool   `json:"test,omitempty"`
}

type notifyDeliveryResult struct {
	Channel string `json:"channel"`
	OK      bool   `json:"ok"`
	Error   string `json:"error,omitempty"`
}

func jsonStringField(record map[string]any, keys ...string) string {
	for _, key := range keys {
		if value, ok := record[key].(string); ok && value != "" {
			return value
		}
		if nested, ok := record["data"].(map[string]any); ok {
			if value, ok := nested[key].(string); ok && value != "" {
				return value
			}
		}
	}
	return ""
}

func offlineNotificationForEvent(event any, publicURL string) (outgoingNotification, string, bool) {
	record, ok := event.(map[string]any)
	if !ok {
		return outgoingNotification{}, "", false
	}
	kind, _ := record["type"].(string)
	if !notifyEventTypes[kind] {
		return outgoingNotification{}, "", false
	}
	hostID := jsonStringField(record, "hostId", "hostID")
	sessionID := jsonStringField(record, "sessionId", "sessionID")
	title := "烟火远程提醒"
	body := "桌面端会话有更新"
	switch kind {
	case "approval.requested":
		body = "桌面端有新的审批请求，等待你处理"
	case "turn.completed":
		body = "桌面端任务已完成"
	case "turn.failed":
		body = "桌面端任务失败，需要查看"
	}
	query := url.Values{}
	if hostID != "" {
		query.Set("hostId", hostID)
	}
	if sessionID != "" {
		query.Set("sessionId", sessionID)
	}
	deepLink := strings.TrimRight(publicURL, "/") + "/"
	if encoded := query.Encode(); encoded != "" {
		deepLink += "?" + encoded
	}
	return outgoingNotification{Kind: kind, Title: title, Body: body, DeepLink: deepLink, HostID: hostID, SessionID: sessionID}, kind, true
}

func dingTalkSignedURL(rawURL, secret string) string {
	if secret == "" {
		return rawURL
	}
	timestamp := fmt.Sprint(time.Now().UnixMilli())
	payload := timestamp + "\n" + secret
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(payload))
	signature := base64.StdEncoding.EncodeToString(mac.Sum(nil))
	u, err := url.Parse(rawURL)
	if err != nil {
		return rawURL
	}
	q := u.Query()
	q.Set("timestamp", timestamp)
	q.Set("sign", signature)
	u.RawQuery = q.Encode()
	return u.String()
}

func notificationRequest(ctx context.Context, channelType string, channel notifyChannelConfig, notification outgoingNotification) (*http.Request, error) {
	text := notification.Title + "\n" + notification.Body
	if notification.DeepLink != "" {
		text += "\n" + notification.DeepLink
	}
	var endpoint string
	var payload any
	switch channelType {
	case "bark":
		endpoint = channel.URL
		payload = map[string]any{"title": notification.Title, "body": notification.Body, "url": notification.DeepLink}
	case "feishu":
		endpoint = channel.URL
		payload = map[string]any{"msg_type": "text", "content": map[string]any{"text": text}}
	case "dingtalk":
		endpoint = dingTalkSignedURL(channel.URL, channel.Secret)
		payload = map[string]any{"msgtype": "text", "text": map[string]any{"content": text}}
	case "telegram":
		endpoint = "https://api.telegram.org/bot" + channel.Token + "/sendMessage"
		payload = map[string]any{"chat_id": channel.ChatID, "text": text, "disable_web_page_preview": true}
	case "wecom":
		endpoint = channel.URL
		payload = map[string]any{"msgtype": "text", "text": map[string]any{"content": text}}
	case "webhook":
		endpoint = channel.URL
		payload = notification
	default:
		return nil, fmt.Errorf("unsupported channel")
	}
	data, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	return req, nil
}

func validateNotifyEndpointNetwork(rawURL string, allowPrivate bool) error {
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" {
		return fmt.Errorf("invalid endpoint")
	}
	if allowPrivate {
		return nil
	}
	if u.Scheme != "https" {
		return fmt.Errorf("https endpoint required")
	}
	host := strings.ToLower(u.Hostname())
	if host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".internal") {
		return fmt.Errorf("private endpoint rejected")
	}
	if ip := net.ParseIP(host); ip != nil {
		if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
			return fmt.Errorf("private endpoint rejected")
		}
		return nil
	}
	addresses, err := net.DefaultResolver.LookupIPAddr(context.Background(), host)
	if err != nil || len(addresses) == 0 {
		return fmt.Errorf("endpoint lookup failed")
	}
	for _, address := range addresses {
		ip := address.IP
		if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
			return fmt.Errorf("private endpoint rejected")
		}
	}
	return nil
}

func (s *Server) sendOneNotification(ctx context.Context, channelType string, channel notifyChannelConfig, notification outgoingNotification) error {
	if channelType == "webpush" {
		return fmt.Errorf("webpush reserved")
	}
	req, err := notificationRequest(ctx, channelType, channel, notification)
	if err != nil {
		return err
	}
	if s.notifyEndpointValidator != nil {
		if err := s.notifyEndpointValidator(req.URL.String()); err != nil {
			return err
		}
	}
	transport := s.notifyTransport
	if transport == nil {
		transport = http.DefaultTransport
	}
	client := http.Client{
		Transport: transport, Timeout: 8 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	res, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("delivery failed")
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("delivery rejected")
	}
	return nil
}

func (s *Server) deliverUserNotification(ctx context.Context, config userNotifyConfig, notification outgoingNotification) []notifyDeliveryResult {
	results := make([]notifyDeliveryResult, 0, len(config.Channels))
	channelTypes := make([]string, 0, len(config.Channels))
	for channelType := range config.Channels {
		channelTypes = append(channelTypes, channelType)
	}
	sort.Strings(channelTypes)
	for _, channelType := range channelTypes {
		channel := config.Channels[channelType]
		if !channel.Enabled {
			continue
		}
		result := notifyDeliveryResult{Channel: channelType}
		if err := s.sendOneNotification(ctx, channelType, channel, notification); err != nil {
			result.Error = "send failed"
		} else {
			result.OK = true
		}
		results = append(results, result)
	}
	return results
}

func (s *Server) sendOfflineNotification(ctx context.Context, userID string, event any) []notifyDeliveryResult {
	notification, kind, ok := offlineNotificationForEvent(event, s.issuer)
	if !ok {
		return nil
	}
	config, err := s.loadUserNotifyConfig(ctx, userID)
	if err != nil || !config.Enabled || !config.Events[kind] {
		return nil
	}
	return s.deliverUserNotification(ctx, config, notification)
}

func (s *Server) maybeSendOfflineNotification(userID string, event any) {
	if s.auth == nil {
		return
	}
	record, ok := event.(map[string]any)
	if !ok {
		return
	}
	kind, _ := record["type"].(string)
	if !notifyEventTypes[kind] || s.userHasActiveConnection(userID) {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		s.sendOfflineNotification(ctx, userID, event)
	}()
}

func (s *Server) handleMobileNotifyTest(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodPost {
		writeJSON(w, 405, map[string]any{"error": "method not allowed"})
		return
	}
	principal, err := s.mobilePrincipal(r)
	if err != nil {
		writeMobileUnauthorized(w)
		return
	}
	config, err := s.loadUserNotifyConfig(r.Context(), principal.userID)
	if err != nil {
		writeJSON(w, 500, map[string]any{"error": "notify config load failed"})
		return
	}
	notification := outgoingNotification{
		Kind: "test", Title: "烟火远程提醒", Body: "这是一条测试通知",
		DeepLink: strings.TrimRight(s.issuer, "/") + "/", Test: true,
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	results := s.deliverUserNotification(ctx, config, notification)
	writeJSON(w, 200, map[string]any{"ok": true, "results": results})
}
