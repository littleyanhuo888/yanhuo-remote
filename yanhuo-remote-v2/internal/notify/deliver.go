package notify

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
)

// DeliverOptions controls outbound notification delivery guards.
type DeliverOptions struct {
	// BlockPrivateNetworks refuses loopback, private, link-local, CGNAT,
	// unspecified and multicast targets after DNS resolution and on redirects.
	BlockPrivateNetworks bool
}

var cgnatPrefix = netip.MustParsePrefix("100.64.0.0/10")

func isBlockedAddr(addr netip.Addr) bool {
	if !addr.IsValid() {
		return true
	}
	a := addr.Unmap()
	return a.IsLoopback() ||
		a.IsPrivate() ||
		a.IsLinkLocalUnicast() ||
		a.IsLinkLocalMulticast() ||
		a.IsMulticast() ||
		a.IsUnspecified() ||
		cgnatPrefix.Contains(a)
}

func resolveAllowedIP(ctx context.Context, host string) (net.IP, error) {
	host = strings.TrimSpace(strings.Trim(host, "[]"))
	if host == "" {
		return nil, errors.New("empty notification host")
	}
	if strings.EqualFold(host, "localhost") {
		return nil, errors.New("notification target resolves to a blocked local address")
	}
	if literal, err := netip.ParseAddr(host); err == nil {
		if isBlockedAddr(literal) {
			return nil, fmt.Errorf("notification target IP is blocked")
		}
		return net.IP(literal.AsSlice()), nil
	}
	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, fmt.Errorf("resolve notification host: %w", err)
	}
	if len(addrs) == 0 {
		return nil, errors.New("notification host resolved to no addresses")
	}
	for _, entry := range addrs {
		parsed, ok := netip.AddrFromSlice(entry.IP)
		if !ok || isBlockedAddr(parsed) {
			return nil, errors.New("notification target resolves to a blocked address")
		}
	}
	return addrs[0].IP, nil
}

// ValidatePublicWebhookURL checks that rawURL uses http(s) and does not resolve
// to a loopback, private, or link-local IP address.
func ValidatePublicWebhookURL(ctx context.Context, rawURL string) error {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return errors.New("bad_params: webhookUrl must be a valid http(s) URL")
	}
	_, err = resolveAllowedIP(ctx, parsed.Hostname())
	return err
}

func newRestrictedHTTPClient(timeout time.Duration) *http.Client {
	dialer := &net.Dialer{Timeout: timeout, KeepAlive: 30 * time.Second}
	transport := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			ip, err := resolveAllowedIP(ctx, host)
			if err != nil {
				return nil, err
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
		},
		TLSHandshakeTimeout: timeout,
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("too many redirects")
			}
			if req.URL.Scheme != "http" && req.URL.Scheme != "https" {
				return errors.New("redirect scheme is not allowed")
			}
			_, err := resolveAllowedIP(req.Context(), req.URL.Hostname())
			return err
		},
	}
}

// Deliver sends one already-sanitized message with the stored provider
// configuration. Cloud control uses DeliverWithOptions to enforce SSRF guards.
func Deliver(ctx context.Context, cfg Config, msg Message) error {
	return DeliverWithOptions(ctx, cfg, msg, DeliverOptions{})
}

// DeliverWithOptions sends one message using the requested network policy.
func DeliverWithOptions(ctx context.Context, cfg Config, msg Message, opts DeliverOptions) error {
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
	if opts.BlockPrivateNetworks {
		client = newRestrictedHTTPClient(maxSendTimeout)
	}
	if err := sender.Send(sendCtx, client, cfg, msg); err != nil {
		return errors.New(RedactError(err, cfg))
	}
	return nil
}

// ApplyConfigPatch applies a partial ConfigPatch onto base, preserving nil
// fields and clearing explicit empty strings.
func ApplyConfigPatch(base Config, patch ConfigPatch) (Config, error) {
	if !patch.hasAnyField() {
		return Config{}, errors.New("bad_params: config patch must contain at least one field")
	}
	deepLinkPatch, err := patch.resolvedDeepLinkBasePatch()
	if err != nil {
		return Config{}, err
	}
	patch.PublicBaseURL = deepLinkPatch
	patch.DeepLinkBaseURL = nil
	return applyConfigPatch(base, patch), nil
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
