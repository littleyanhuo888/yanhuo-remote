package notify

import (
	"errors"
	"net/url"
	"regexp"
	"strings"
	"unicode"
)

var httpURLInErrorRE = regexp.MustCompile(`https?://[^\s"'<>]+`)

// Redacted converts the secret-bearing local config into the only shape that
// may cross an RPC boundary. Hints are intentionally narrow: URLs expose only
// scheme+host and token-like values expose at most their final four runes.
func (c Config) Redacted() RedactedConfig {
	// Even a hand-written/legacy notify.json must not turn the redacted RPC
	// view into a credential disclosure channel. Invalid bases are already
	// unusable for deep links; hide them here as well until the operator saves
	// a corrected value.
	publicBase := ""
	if normalized, err := normalizePublicBaseURL(c.PublicBaseURL); err == nil {
		publicBase = normalized
	}
	out := RedactedConfig{
		Enabled:             c.Enabled,
		Provider:            c.Provider,
		Configured:          configConfigured(c),
		HasWebhookURL:       c.WebhookURL != "",
		WebhookURLHint:      urlHint(c.WebhookURL),
		HasSigningSecret:    c.SigningSecret != "",
		SigningSecretHint:   secretTailHint(c.SigningSecret),
		HasBotToken:         c.BotToken != "",
		BotTokenHint:        secretTailHint(c.BotToken),
		HasChatID:           c.ChatID != "",
		ChatIDHint:          secretTailHint(c.ChatID),
		HasWebPushEndpoint:  c.WebPushEndpoint != "",
		WebPushEndpointHint: urlHint(c.WebPushEndpoint),
		HasWebPushAuth:      c.WebPushAuth != "",
		HasWebPushP256DH:    c.WebPushP256DH != "",
		PublicBaseURL:       publicBase,
		DeepLinkBaseURL:     publicBase,
		Events:              c.Events,
		MinTurnDurationMs:   c.MinTurnDurationMs,
		IncludePreview:      c.IncludePreview,
		UpdatedAt:           c.UpdatedAt,
		LastTestAt:          c.LastTestAt,
		LastTestOK:          c.LastTestOK,
		LastTestError:       redactString(c.LastTestError, c),
	}
	return out
}

func urlHint(raw string) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

func secretTailHint(secret string) string {
	runes := []rune(secret)
	if len(runes) == 0 {
		return ""
	}
	// A secret of four characters or fewer contributes zero characters to the
	// hint; otherwise "at most the final four" would accidentally expose the
	// complete short secret.
	if len(runes) <= 4 {
		return "…"
	}
	return "…" + string(runes[len(runes)-4:])
}

// RedactError converts an arbitrary delivery error into a short one-line
// string safe for RPC results, persisted lastTestError and host logs. Exact
// configured secrets, their percent-encoded forms and complete HTTP URLs are
// removed before generic punctuation-safe truncation.
func RedactError(err error, cfg Config) string {
	if err == nil {
		return ""
	}
	return redactString(err.Error(), cfg)
}

func redactString(msg string, cfg Config) string {
	if msg == "" {
		return ""
	}
	secrets := []string{
		cfg.WebhookURL,
		cfg.SigningSecret,
		cfg.BotToken,
		cfg.ChatID,
		cfg.WebPushEndpoint,
		cfg.WebPushAuth,
		cfg.WebPushP256DH,
	}
	for _, secret := range secrets {
		if secret == "" {
			continue
		}
		msg = strings.ReplaceAll(msg, secret, "<redacted>")
		if escaped := url.QueryEscape(secret); escaped != secret {
			msg = strings.ReplaceAll(msg, escaped, "<redacted>")
		}
		if escaped := url.PathEscape(secret); escaped != secret && escaped != url.QueryEscape(secret) {
			msg = strings.ReplaceAll(msg, escaped, "<redacted>")
		}
	}
	msg = httpURLInErrorRE.ReplaceAllString(msg, "<redacted-url>")
	msg = strings.Map(func(r rune) rune {
		switch {
		case r == '\n' || r == '\r' || r == '\t':
			return ' '
		case unicode.IsControl(r):
			return -1
		default:
			return r
		}
	}, msg)
	msg = strings.Join(strings.Fields(msg), " ")
	const maxRunes = 180
	runes := []rune(msg)
	if len(runes) > maxRunes {
		msg = string(runes[:maxRunes]) + "…"
	}
	if msg == "" {
		return "notification delivery failed"
	}
	return msg
}

func configConfigured(cfg Config) bool {
	switch cfg.Provider {
	case ProviderBark, ProviderFeishu, ProviderDingTalk, ProviderWeCom, ProviderWebhook:
		return validWebhookURL(cfg.WebhookURL)
	case ProviderTelegram:
		return validCompactSecret(cfg.BotToken) && validCompactSecret(cfg.ChatID)
	default:
		return false
	}
}

func validateProviderSyntax(cfg Config) error {
	// Validate every nonempty secret field, not only the fields used by the
	// currently selected provider. The patch contract deliberately preserves
	// inactive provider secrets across a non-empty provider switch, so inactive
	// values must not become a validation bypass.
	if cfg.WebhookURL != "" && !validWebhookURL(cfg.WebhookURL) {
		return errors.New("bad_params: webhookUrl must be an http(s) URL without userinfo")
	}
	if cfg.WebPushEndpoint != "" && !validWebhookURL(cfg.WebPushEndpoint) {
		return errors.New("bad_params: webPushEndpoint must be an http(s) URL without userinfo")
	}
	for _, item := range []struct {
		field  string
		secret string
	}{
		{"signingSecret", cfg.SigningSecret},
		{"botToken", cfg.BotToken},
		{"chatId", cfg.ChatID},
		{"webPushAuth", cfg.WebPushAuth},
		{"webPushP256dh", cfg.WebPushP256DH},
	} {
		if item.secret != "" && !validCompactSecret(item.secret) {
			return errors.New("bad_params: " + item.field + " must not contain whitespace or control characters")
		}
	}
	return nil
}

func validWebhookURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u == nil {
		return false
	}
	if u.Scheme != "https" && u.Scheme != "http" {
		return false
	}
	return u.Host != "" && u.User == nil
}

func validCompactSecret(secret string) bool {
	if secret == "" || strings.TrimSpace(secret) != secret {
		return false
	}
	for _, r := range secret {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func normalizePublicBaseURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	u, err := url.Parse(raw)
	if err != nil || u == nil {
		return "", errors.New("invalid URL")
	}
	if u.Scheme != "https" && u.Scheme != "http" {
		return "", errors.New("publicBaseUrl must use http or https")
	}
	if u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("publicBaseUrl must not contain credentials, query or fragment")
	}
	// There is no perfect way to recognize an unlabeled random token in a path,
	// but a public PWA mount path never needs an owner/device/access-token
	// component. Reject explicitly token-labelled path material rather than
	// silently propagating it into notification links.
	if strings.Contains(strings.ToLower(u.Path), "token") {
		return "", errors.New("publicBaseUrl must not contain token material")
	}
	return raw, nil
}
