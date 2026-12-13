package notify

import (
	"context"
	"errors"
	"net/http"
)

// Deliver sends one already-sanitized message with the stored provider
// configuration. Cloud control uses this per-user path instead of the
// host-local Notifier worker, because each tenant owns an independent config.
// Errors are redacted with the same helper the host-local notifier uses.
func Deliver(ctx context.Context, cfg Config, msg Message) error {
	if cfg.Provider == "" || !configConfigured(cfg) {
		return errors.New("notification provider is not configured")
	}
	sender := defaultSenders()[cfg.Provider]
	if sender == nil {
		return errors.New("unsupported notification provider")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	sendCtx, cancel := context.WithTimeout(ctx, maxSendTimeout)
	defer cancel()
	client := &http.Client{Timeout: maxSendTimeout}
	if err := sender.Send(sendCtx, client, cfg, msg); err != nil {
		return errors.New(RedactError(err, cfg))
	}
	return nil
}

// BuildMessage exposes the host-local message sanitizer to cloud delivery so
// titles, excerpts and deep links stay identical on both paths.
func BuildMessage(cfg Config, ev Event) Message {
	return buildEventMessage(cfg, ev)
}

// RedactedConfigFor returns the safe view used by the mobile config endpoint.
func RedactedConfigFor(cfg Config) RedactedConfig {
	return cfg.Redacted()
}

// Validate checks a cloud tenant's config with the same rules the host-local
// notifier applies on save.
func Validate(cfg Config, enabling bool) error {
	if cfg.MinTurnDurationMs < 0 {
		return errors.New("bad_params: minTurnDurationMs must be >= 0")
	}
	if cfg.PublicBaseURL != "" {
		if _, err := normalizePublicBaseURL(cfg.PublicBaseURL); err != nil {
			return errors.New("bad_params: deepLinkBaseUrl/publicBaseUrl must be an http(s) base URL without userinfo, query, fragment or token material")
		}
	}
	if cfg.Provider == "" {
		if enabling {
			return errors.New("bad_params: provider is required when notifications are enabled")
		}
		return nil
	}
	if _, ok := defaultSenders()[cfg.Provider]; !ok {
		return errors.New("bad_params: unsupported notification provider")
	}
	if err := validateProviderSyntax(cfg); err != nil {
		return err
	}
	if enabling && !configConfigured(cfg) {
		return errors.New("bad_params: selected notification provider is missing required fields")
	}
	return nil
}
