package notify

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	// FileName is the only notification configuration file name used by hostd.
	FileName = "notify.json"

	defaultDebounceWindow = 30 * time.Second
	maxSendTimeout        = 10 * time.Second
	queueCapacity         = 32
)

// Logger is the minimal logging surface used by Notifier. Every error passed
// to it has already been redacted; implementations must still avoid adding
// secrets of their own.
type Logger interface {
	Printf(format string, args ...any)
}

// Sender is the extensible outbound transport interface. Implementations must
// treat Config as secret-bearing memory, never log it, and never include
// provider secrets in returned error strings.
type Sender interface {
	Send(ctx context.Context, client *http.Client, cfg Config, msg Message) error
}

// Option customizes a Notifier.
type Option func(*Notifier)

// WithHTTPClient injects an HTTP client (useful for tests/proxies). Even when
// the client itself has no Timeout, every send context is capped at 10s.
func WithHTTPClient(client *http.Client) Option {
	return func(n *Notifier) {
		if client != nil {
			n.client = client
		}
	}
}

// WithLogger replaces the default standard-library logger. Passing nil
// disables notification delivery logs entirely.
func WithLogger(logger Logger) Option {
	return func(n *Notifier) { n.logger = logger }
}

// WithSender replaces the sender for one provider. It is intended for tests
// and for carefully audited transport extensions.
func WithSender(provider Provider, sender Sender) Option {
	return func(n *Notifier) {
		if sender != nil {
			n.senders[provider] = sender
		}
	}
}

// WithDebounceWindow changes the duplicate-notification suppression window.
// Values <= 0 restore the default.
func WithDebounceWindow(window time.Duration) Option {
	return func(n *Notifier) {
		if window <= 0 {
			window = defaultDebounceWindow
		}
		n.debounceWindow = window
	}
}

// WithClock injects a clock for deterministic tests. Nil keeps time.Now.
func WithClock(now func() time.Time) Option {
	return func(n *Notifier) {
		if now != nil {
			n.now = now
		}
	}
}

// WithDeepLinkBaseFallback supplies a relay-derived public PWA base used only
// when the stored deepLinkBaseUrl/publicBaseUrl override is empty. Invalid or
// credential-bearing values are ignored rather than ever weakening deep-link
// validation. The fallback is process-local runtime metadata: it is neither
// persisted nor exposed as if it were a user override.
func WithDeepLinkBaseFallback(base string) Option {
	return func(n *Notifier) {
		if normalized, err := normalizePublicBaseURL(base); err == nil {
			n.deepLinkBaseFallback = normalized
		}
	}
}

// WithTelegramAPIBase overrides the Telegram Bot API origin. Production uses
// https://api.telegram.org; the hook exists so httptest can exercise the real
// request serializer without external network access.
func WithTelegramAPIBase(base string) Option {
	return func(n *Notifier) {
		base = strings.TrimRight(strings.TrimSpace(base), "/")
		if base == "" {
			base = defaultTelegramAPIBase
		}
		n.senders[ProviderTelegram] = telegramSender{apiBase: base}
	}
}

// Notifier owns the notification configuration, debounce state and a small
// asynchronous delivery queue. All public methods are safe for concurrent
// use. Event delivery is best-effort and never blocks the runtime event loop.
type Notifier struct {
	path string

	client               *http.Client
	logger               Logger
	senders              map[Provider]Sender
	debounceWindow       time.Duration
	now                  func() time.Time
	deepLinkBaseFallback string

	cfgMu sync.RWMutex
	cfg   Config
	// saveMu serializes complete-file rewrites. It is deliberately separate
	// from cfgMu so slow disk I/O cannot block OnEvent/Config readers.
	saveMu sync.Mutex

	debounceMu sync.Mutex
	lastSent   map[string]time.Time

	queue     chan queuedNotification
	closed    chan struct{}
	closeOnce sync.Once
	wg        sync.WaitGroup
}

type queuedNotification struct {
	cfg Config
	msg Message
}

// DefaultConfig is the safe configuration used when notify.json is absent:
// notifications are disabled, sensitive previews are off, and the useful
// approval/terminal-event switches are ready for the user's first enable.
func DefaultConfig() Config {
	return Config{
		Enabled: false,
		Events: Events{
			ApprovalRequested: true,
			TurnCompleted:     true,
			TurnFailed:        true,
			TurnCancelled:     true,
			ProcessExit:       true,
			HostReconnected:   false,
		},
		MinTurnDurationMs: 0,
		IncludePreview:    false,
	}
}

// NewNotifier loads <configDir>/notify.json. A missing file is not an error
// and yields DefaultConfig. Malformed JSON is returned as an error so callers
// can choose the non-blocking NewDisabledNotifier fallback instead of
// silently destroying a manually edited file.
func NewNotifier(configDir string, opts ...Option) (*Notifier, error) {
	if strings.TrimSpace(configDir) == "" {
		return nil, errors.New("notify: configDir is required")
	}
	path := filepath.Join(configDir, FileName)
	cfg, err := loadConfig(path)
	if err != nil {
		return nil, err
	}
	return newNotifier(path, cfg, opts...), nil
}

// NewDisabledNotifier constructs an in-memory default notifier without
// reading the existing file. It is a useful fallback when a corrupt config
// must not prevent hostd startup; the first successful Save atomically
// replaces the bad file.
func NewDisabledNotifier(configDir string, opts ...Option) *Notifier {
	path := filepath.Join(configDir, FileName)
	return newNotifier(path, DefaultConfig(), opts...)
}

func newNotifier(path string, cfg Config, opts ...Option) *Notifier {
	n := &Notifier{
		path:           path,
		client:         &http.Client{Timeout: maxSendTimeout},
		logger:         log.Default(),
		senders:        defaultSenders(),
		debounceWindow: defaultDebounceWindow,
		now:            time.Now,
		cfg:            cfg,
		lastSent:       map[string]time.Time{},
		queue:          make(chan queuedNotification, queueCapacity),
		closed:         make(chan struct{}),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(n)
		}
	}
	n.wg.Add(1)
	go n.worker()
	return n
}

// Close stops accepting work and waits for the single worker to exit. An
// in-flight HTTP send is still bounded by the 10s send context.
func (n *Notifier) Close() {
	if n == nil {
		return
	}
	n.closeOnce.Do(func() { close(n.closed) })
	n.wg.Wait()
}

// Config returns the redacted RPC-safe configuration view.
func (n *Notifier) Config() RedactedConfig {
	n.cfgMu.RLock()
	cfg := n.cfg
	n.cfgMu.RUnlock()
	return cfg.Redacted()
}

// Configured reports whether the selected provider currently has all required
// secret fields. It does not depend on Enabled.
func (c Config) Configured() bool {
	return configConfigured(c)
}

// Save applies a partial patch and atomically persists the complete config.
// Nil patch fields preserve existing secrets; non-nil empty strings clear
// them. The in-memory config is replaced only after the file write succeeds.
func (n *Notifier) Save(ctx context.Context, patch ConfigPatch) (RedactedConfig, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return RedactedConfig{}, err
	}
	if !patch.hasAnyField() {
		return RedactedConfig{}, errors.New("bad_params: config patch must contain at least one field")
	}
	deepLinkPatch, err := patch.resolvedDeepLinkBasePatch()
	if err != nil {
		return RedactedConfig{}, err
	}
	patch.PublicBaseURL = deepLinkPatch
	patch.DeepLinkBaseURL = nil

	// Serialize complete-config writers with saveMu, not cfgMu. The disk fsync
	// may take milliseconds (or longer on a failing disk), and runtime event
	// readers must never queue behind that I/O just to snapshot the config.
	n.saveMu.Lock()
	defer n.saveMu.Unlock()

	n.cfgMu.RLock()
	base := n.cfg
	n.cfgMu.RUnlock()
	next := applyConfigPatch(base, patch)
	enabling := patch.Enabled != nil && *patch.Enabled
	if err := n.validateConfig(next, enabling); err != nil {
		return RedactedConfig{}, err
	}
	next.UpdatedAt = n.now().UnixMilli()
	if err := saveConfigAtomic(n.path, next); err != nil {
		// File-system errors can include a host-local path but never provider
		// secrets. The RPC-facing error is deliberately generic; the local log
		// retains enough detail for the host operator to fix permissions.
		n.logf("notify: config save failed: %s", redactString(err.Error(), next))
		return RedactedConfig{}, errors.New("notify_save_failed")
	}
	n.cfgMu.Lock()
	n.cfg = next
	n.cfgMu.Unlock()
	return next.Redacted(), nil
}

func (p ConfigPatch) hasAnyField() bool {
	return p.Enabled != nil ||
		p.Provider != nil ||
		p.WebhookURL != nil ||
		p.SigningSecret != nil ||
		p.BotToken != nil ||
		p.ChatID != nil ||
		p.WebPushEndpoint != nil ||
		p.WebPushAuth != nil ||
		p.WebPushP256DH != nil ||
		p.PublicBaseURL != nil ||
		p.DeepLinkBaseURL != nil ||
		p.MinTurnDurationMs != nil ||
		p.IncludePreview != nil ||
		eventsPatchHasAnyField(p.Events)
}

func eventsPatchHasAnyField(patch *EventsPatch) bool {
	return patch != nil && (patch.ApprovalRequested != nil ||
		patch.TurnCompleted != nil ||
		patch.TurnFailed != nil ||
		patch.TurnCancelled != nil ||
		patch.ProcessExit != nil ||
		patch.HostReconnected != nil)
}

func (p ConfigPatch) resolvedDeepLinkBasePatch() (*string, error) {
	if p.PublicBaseURL == nil {
		return p.DeepLinkBaseURL, nil
	}
	if p.DeepLinkBaseURL == nil {
		return p.PublicBaseURL, nil
	}
	publicValue := strings.TrimSpace(*p.PublicBaseURL)
	deepLinkValue := strings.TrimSpace(*p.DeepLinkBaseURL)
	if publicValue != deepLinkValue {
		return nil, errors.New("bad_params: publicBaseUrl and deepLinkBaseUrl are aliases and must not disagree")
	}
	return p.PublicBaseURL, nil
}

func applyConfigPatch(cfg Config, patch ConfigPatch) Config {
	if patch.Provider != nil {
		newProvider := Provider(strings.TrimSpace(string(*patch.Provider)))
		if newProvider == "" {
			clearProviderSecrets(&cfg)
		}
		cfg.Provider = newProvider
	}
	if patch.Enabled != nil {
		cfg.Enabled = *patch.Enabled
	}
	if patch.WebhookURL != nil {
		cfg.WebhookURL = strings.TrimSpace(*patch.WebhookURL)
	}
	if patch.SigningSecret != nil {
		cfg.SigningSecret = strings.TrimSpace(*patch.SigningSecret)
	}
	if patch.BotToken != nil {
		cfg.BotToken = strings.TrimSpace(*patch.BotToken)
	}
	if patch.ChatID != nil {
		cfg.ChatID = strings.TrimSpace(*patch.ChatID)
	}
	if patch.WebPushEndpoint != nil {
		cfg.WebPushEndpoint = strings.TrimSpace(*patch.WebPushEndpoint)
	}
	if patch.WebPushAuth != nil {
		cfg.WebPushAuth = strings.TrimSpace(*patch.WebPushAuth)
	}
	if patch.WebPushP256DH != nil {
		cfg.WebPushP256DH = strings.TrimSpace(*patch.WebPushP256DH)
	}
	if patch.PublicBaseURL != nil {
		cfg.PublicBaseURL = strings.TrimSpace(*patch.PublicBaseURL)
	}
	if patch.Events != nil {
		applyEventsPatch(&cfg.Events, patch.Events)
	}
	if patch.MinTurnDurationMs != nil {
		cfg.MinTurnDurationMs = *patch.MinTurnDurationMs
	}
	if patch.IncludePreview != nil {
		cfg.IncludePreview = *patch.IncludePreview
	}
	return cfg
}

func clearProviderSecrets(cfg *Config) {
	cfg.WebhookURL = ""
	cfg.SigningSecret = ""
	cfg.BotToken = ""
	cfg.ChatID = ""
	cfg.WebPushEndpoint = ""
	cfg.WebPushAuth = ""
	cfg.WebPushP256DH = ""
}

func applyEventsPatch(events *Events, patch *EventsPatch) {
	if patch.ApprovalRequested != nil {
		events.ApprovalRequested = *patch.ApprovalRequested
	}
	if patch.TurnCompleted != nil {
		events.TurnCompleted = *patch.TurnCompleted
	}
	if patch.TurnFailed != nil {
		events.TurnFailed = *patch.TurnFailed
	}
	if patch.TurnCancelled != nil {
		events.TurnCancelled = *patch.TurnCancelled
	}
	if patch.ProcessExit != nil {
		events.ProcessExit = *patch.ProcessExit
	}
	if patch.HostReconnected != nil {
		events.HostReconnected = *patch.HostReconnected
	}
}

func (n *Notifier) validateConfig(cfg Config, enabling bool) error {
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
	if _, ok := n.senders[cfg.Provider]; !ok {
		return fmt.Errorf("bad_params: unsupported notification provider %q", string(cfg.Provider))
	}
	if err := validateProviderSyntax(cfg); err != nil {
		return err
	}
	if enabling && !configConfigured(cfg) {
		return errors.New("bad_params: selected notification provider is missing required fields")
	}
	return nil
}

// Test sends the fixed, non-sensitive Chinese test notification using the
// saved provider configuration. Delivery errors are represented in TestResult
// (not as Go errors) so the RPC can return ok=false plus a redacted reason.
func (n *Notifier) Test(ctx context.Context) TestResult {
	started := n.now()
	cfg := n.snapshot()
	result := TestResult{Provider: cfg.Provider}

	var err error
	if cfg.Provider == "" || !configConfigured(cfg) {
		err = errors.New("notification provider is not configured")
	} else {
		msg := Message{
			Title:     "烟火远程测试通知",
			Body:      "这是一条来自烟火远程的测试通知。",
			EventType: "test",
		}
		err = n.deliver(ctx, cfg, msg)
	}

	finished := n.now()
	result.SentAt = finished.UnixMilli()
	result.LatencyMs = finished.Sub(started).Milliseconds()
	if result.LatencyMs < 0 {
		result.LatencyMs = 0
	}
	if err != nil {
		result.Error = RedactError(err, cfg)
		if result.Error == "" {
			result.Error = "notification delivery failed"
		}
	} else {
		result.OK = true
	}
	n.recordTestResult(result)
	return result
}

func (n *Notifier) recordTestResult(result TestResult) {
	n.saveMu.Lock()
	defer n.saveMu.Unlock()
	n.cfgMu.RLock()
	next := n.cfg
	n.cfgMu.RUnlock()
	next.LastTestAt = result.SentAt
	next.LastTestOK = result.OK
	next.LastTestError = result.Error
	if err := saveConfigAtomic(n.path, next); err != nil {
		n.logf("notify: test result save failed: %s", redactString(err.Error(), next))
		return
	}
	n.cfgMu.Lock()
	n.cfg = next
	n.cfgMu.Unlock()
}

func (n *Notifier) snapshot() Config {
	n.cfgMu.RLock()
	defer n.cfgMu.RUnlock()
	return n.cfg
}

func (n *Notifier) worker() {
	defer n.wg.Done()
	for {
		select {
		case <-n.closed:
			return
		case item := <-n.queue:
			if err := n.deliver(context.Background(), item.cfg, item.msg); err != nil {
				n.logf("notify: delivery failed provider=%s event=%s: %s", item.cfg.Provider, item.msg.EventType, RedactError(err, item.cfg))
			}
		}
	}
}

func (n *Notifier) deliver(ctx context.Context, cfg Config, msg Message) error {
	if cfg.Provider == "" || !configConfigured(cfg) {
		return errors.New("notification provider is not configured")
	}
	sender := n.senders[cfg.Provider]
	if sender == nil {
		return fmt.Errorf("unsupported notification provider %q", string(cfg.Provider))
	}
	sendCtx := ctx
	if sendCtx == nil {
		sendCtx = context.Background()
	}
	sendCtx, cancel := context.WithTimeout(sendCtx, maxSendTimeout)
	defer cancel()
	if err := n.invokeSender(sendCtx, sender, cfg, msg); err != nil {
		return errors.New(RedactError(err, cfg))
	}
	return nil
}

func (n *Notifier) invokeSender(ctx context.Context, sender Sender, cfg Config, msg Message) (err error) {
	defer func() {
		if recover() != nil {
			// Do not format the panic value: a broken third-party sender could
			// otherwise accidentally leak part of the secret-bearing config.
			err = errors.New("notification sender panic")
		}
	}()
	return sender.Send(ctx, n.client, cfg, msg)
}

func (n *Notifier) allowDebounced(key string) bool {
	if key == "" {
		return true
	}
	now := n.now()
	n.debounceMu.Lock()
	defer n.debounceMu.Unlock()
	if last, ok := n.lastSent[key]; ok && now.Sub(last) >= 0 && now.Sub(last) < n.debounceWindow {
		return false
	}
	n.lastSent[key] = now
	// Bound the map for long-lived hosts. The window is short, so entries
	// older than four windows can never affect future comparisons even if the
	// clock jumps slightly.
	cutoff := now.Add(-4 * n.debounceWindow)
	for k, at := range n.lastSent {
		if at.Before(cutoff) {
			delete(n.lastSent, k)
		}
	}
	return true
}

func (n *Notifier) logf(format string, args ...any) {
	if n == nil || n.logger == nil {
		return
	}
	defer func() { _ = recover() }()
	n.logger.Printf(format, args...)
}
