package notify

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const defaultTelegramAPIBase = "https://api.telegram.org"

func defaultSenders() map[Provider]Sender {
	return map[Provider]Sender{
		ProviderBark:     barkSender{},
		ProviderFeishu:   feishuSender{},
		ProviderDingTalk: dingTalkSender{},
		ProviderTelegram: telegramSender{apiBase: defaultTelegramAPIBase},
		ProviderWeCom:    weComSender{},
		ProviderWebhook:  webhookSender{},
	}
}

type barkSender struct{}

func (barkSender) Send(ctx context.Context, client *http.Client, cfg Config, msg Message) error {
	if !validWebhookURL(cfg.WebhookURL) {
		return errors.New("bark webhook is not configured")
	}
	payload := map[string]any{
		"title": msg.Title,
		"body":  msg.Body,
		"group": "Yanhuo Remote",
	}
	if msg.URL != "" {
		payload["url"] = msg.URL
	}
	data, err := postJSON(ctx, client, cfg.WebhookURL, payload)
	if err != nil {
		return err
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return nil
	}
	var response struct {
		Code *int `json:"code"`
	}
	if err := json.Unmarshal(data, &response); err != nil {
		return errors.New("bark returned an unreadable response")
	}
	if response.Code != nil && *response.Code != http.StatusOK {
		return errors.New("bark rejected the notification")
	}
	return nil
}

type feishuSender struct{}

func (feishuSender) Send(ctx context.Context, client *http.Client, cfg Config, msg Message) error {
	if !validWebhookURL(cfg.WebhookURL) {
		return errors.New("feishu webhook is not configured")
	}
	payload := map[string]any{
		"msg_type": "text",
		"content": map[string]string{
			"text": notificationText(msg),
		},
	}
	if secret := strings.TrimSpace(cfg.SigningSecret); secret != "" {
		// Feishu's custom-bot signature uses a second-precision timestamp in
		// the body. Its unusual HMAC key is timestamp+"\n"+secret and the
		// signed message is empty; see feishuSignature.
		timestamp := strconv.FormatInt(time.Now().Unix(), 10)
		payload["timestamp"] = timestamp
		payload["sign"] = feishuSignature(timestamp, secret)
	}
	data, err := postJSON(ctx, client, cfg.WebhookURL, payload)
	if err != nil {
		return err
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return nil
	}
	var response struct {
		Code       *int `json:"code"`
		StatusCode *int `json:"StatusCode"`
	}
	if err := json.Unmarshal(data, &response); err != nil {
		return errors.New("feishu returned an unreadable response")
	}
	if response.Code != nil && *response.Code != 0 {
		return errors.New("feishu rejected the notification")
	}
	if response.StatusCode != nil && *response.StatusCode != 0 {
		return errors.New("feishu rejected the notification")
	}
	return nil
}

type dingTalkSender struct{}

func (dingTalkSender) Send(ctx context.Context, client *http.Client, cfg Config, msg Message) error {
	if !validWebhookURL(cfg.WebhookURL) {
		return errors.New("dingtalk webhook is not configured")
	}
	payload := map[string]any{
		"msgtype": "text",
		"text": map[string]string{
			"content": notificationText(msg),
		},
	}
	endpoint := cfg.WebhookURL
	if secret := strings.TrimSpace(cfg.SigningSecret); secret != "" {
		signed, err := signDingTalkURL(endpoint, secret, time.Now())
		if err != nil {
			return err
		}
		endpoint = signed
	}
	return requireZeroErrCode(ctx, client, endpoint, payload, "dingtalk")
}

type telegramSender struct {
	apiBase string
}

func (s telegramSender) Send(ctx context.Context, client *http.Client, cfg Config, msg Message) error {
	if !configConfigured(Config{Provider: ProviderTelegram, BotToken: cfg.BotToken, ChatID: cfg.ChatID}) {
		return errors.New("telegram bot is not configured")
	}
	base := strings.TrimRight(strings.TrimSpace(s.apiBase), "/")
	if base == "" {
		base = defaultTelegramAPIBase
	}
	// The bot token is necessarily part of Telegram's bot API path. It is sent
	// only to the configured API origin over the outbound HTTPS request; all
	// local error/log/RPC surfaces strip complete URLs before display.
	endpoint := base + "/bot" + cfg.BotToken + "/sendMessage"
	payload := map[string]any{
		"chat_id": cfg.ChatID,
		"text":    notificationText(msg),
		// Current Bot API spelling; the legacy disable_web_page_preview field
		// has been removed upstream.
		"link_preview_options": map[string]bool{"is_disabled": true},
	}
	if msg.URL != "" {
		payload["reply_markup"] = map[string]any{
			"inline_keyboard": [][]map[string]string{{{"text": "打开会话", "url": msg.URL}}},
		}
	}
	data, err := postJSON(ctx, client, endpoint, payload)
	if err != nil {
		return err
	}
	var response struct {
		OK bool `json:"ok"`
	}
	if err := json.Unmarshal(data, &response); err != nil {
		return errors.New("telegram returned an unreadable response")
	}
	if !response.OK {
		return errors.New("telegram rejected the notification")
	}
	return nil
}

type weComSender struct{}

func (weComSender) Send(ctx context.Context, client *http.Client, cfg Config, msg Message) error {
	if !validWebhookURL(cfg.WebhookURL) {
		return errors.New("wecom webhook is not configured")
	}
	payload := map[string]any{
		"msgtype": "text",
		"text": map[string]string{
			"content": notificationText(msg),
		},
	}
	return requireZeroErrCode(ctx, client, cfg.WebhookURL, payload, "wecom")
}

type webhookSender struct{}

func (webhookSender) Send(ctx context.Context, client *http.Client, cfg Config, msg Message) error {
	if !validWebhookURL(cfg.WebhookURL) {
		return errors.New("generic webhook is not configured")
	}
	payload := map[string]any{
		"title":     msg.Title,
		"body":      msg.Body,
		"eventType": string(msg.EventType),
		"sentAt":    time.Now().UnixMilli(),
	}
	if msg.URL != "" {
		payload["url"] = msg.URL
	}
	if msg.HostID != "" {
		payload["hostId"] = msg.HostID
	}
	if msg.SessionID != "" {
		payload["sessionId"] = msg.SessionID
	}
	if msg.ApprovalID != "" {
		payload["approvalId"] = msg.ApprovalID
	}
	if msg.TurnID != "" {
		payload["turnId"] = msg.TurnID
	}
	_, err := postJSON(ctx, client, cfg.WebhookURL, payload)
	return err
}

// feishuSignature implements the Feishu/Lark custom-bot signing scheme:
// base64(HMAC-SHA256(key=timestamp+"\n"+secret, message=empty)). The scheme is
// intentionally kept separate from DingTalk because the two providers use the
// secret differently.
func feishuSignature(timestamp, secret string) string {
	mac := hmac.New(sha256.New, []byte(timestamp+"\n"+secret))
	_, _ = mac.Write(nil)
	return base64.StdEncoding.EncodeToString(mac.Sum(nil))
}

// dingTalkSignature implements DingTalk custom-bot signing:
// base64(HMAC-SHA256(key=secret, message=timestamp+"\n"+secret)).
func dingTalkSignature(timestamp, secret string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(timestamp + "\n" + secret))
	return base64.StdEncoding.EncodeToString(mac.Sum(nil))
}

func signDingTalkURL(rawEndpoint, secret string, now time.Time) (string, error) {
	u, err := url.Parse(strings.TrimSpace(rawEndpoint))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", errors.New("dingtalk webhook is not configured")
	}
	timestamp := strconv.FormatInt(now.UnixMilli(), 10)
	query := u.Query()
	query.Set("timestamp", timestamp)
	query.Set("sign", dingTalkSignature(timestamp, secret))
	u.RawQuery = query.Encode()
	return u.String(), nil
}

func requireZeroErrCode(ctx context.Context, client *http.Client, endpoint string, payload any, provider string) error {
	data, err := postJSON(ctx, client, endpoint, payload)
	if err != nil {
		return err
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return nil
	}
	var response struct {
		ErrCode *int `json:"errcode"`
	}
	if err := json.Unmarshal(data, &response); err != nil {
		return errors.New(provider + " returned an unreadable response")
	}
	if response.ErrCode != nil && *response.ErrCode != 0 {
		return errors.New(provider + " rejected the notification")
	}
	return nil
}

func notificationText(msg Message) string {
	parts := []string{msg.Title}
	if strings.TrimSpace(msg.Body) != "" {
		parts = append(parts, msg.Body)
	}
	if msg.URL != "" {
		parts = append(parts, msg.URL)
	}
	return strings.Join(parts, "\n")
}

// postJSON posts one small JSON object and treats every non-2xx status as a
// transport failure. Response bodies are capped and never copied into errors:
// provider error bodies can echo user-controlled webhook paths or tokens.
func postJSON(ctx context.Context, client *http.Client, endpoint string, payload any) ([]byte, error) {
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, errors.New("notification payload could not be encoded")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, errors.New("notification endpoint is invalid")
	}
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	req.Header.Set("Accept", "application/json, text/plain, */*")
	if client == nil {
		client = http.DefaultClient
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, errors.New(redactString(err.Error(), Config{}))
	}
	defer resp.Body.Close()
	data, readErr := io.ReadAll(io.LimitReader(resp.Body, 8*1024))
	if readErr != nil {
		return nil, errors.New("notification provider response could not be read")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("http status %d", resp.StatusCode)
	}
	return data, nil
}
