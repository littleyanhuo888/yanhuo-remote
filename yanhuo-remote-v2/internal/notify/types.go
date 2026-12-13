package notify

// Provider identifies one outbound notification transport. The string values
// intentionally match the mobile RPC contract in internal/protocol.
type Provider string

const (
	ProviderBark     Provider = "bark"
	ProviderFeishu   Provider = "feishu"
	ProviderDingTalk Provider = "dingtalk"
	ProviderTelegram Provider = "telegram"
	ProviderWeCom    Provider = "wecom"
	ProviderWebPush  Provider = "webpush"
	ProviderWebhook  Provider = "webhook"
)

// EventType is the runtime/journal event vocabulary understood by Notifier.
type EventType string

const (
	EventPermissionRequest EventType = "permission_request"
	EventTurnCompleted     EventType = "turn_completed"
	EventTurnFailed        EventType = "turn_failed"
	EventTurnCancelled     EventType = "turn_cancelled"
	EventProcessExit       EventType = "process_exit"
	EventHostReconnected   EventType = "host_reconnected"
)

// Events selects which host events trigger outbound notifications.
// TurnCancelled is deliberately separate from TurnFailed so a user-initiated
// cancellation can be muted without suppressing genuine failures. Older JSON
// decoders that do not know this newer boolean simply ignore it.
type Events struct {
	ApprovalRequested bool `json:"approvalRequested"`
	TurnCompleted     bool `json:"turnCompleted"`
	TurnFailed        bool `json:"turnFailed"`
	TurnCancelled     bool `json:"turnCancelled"`
	ProcessExit       bool `json:"processExit"`
	HostReconnected   bool `json:"hostReconnected"`
}

// EventsPatch is the partial-update form of Events. Nil means keep the stored
// value; a non-nil false explicitly disables that event.
type EventsPatch struct {
	ApprovalRequested *bool `json:"approvalRequested,omitempty"`
	TurnCompleted     *bool `json:"turnCompleted,omitempty"`
	TurnFailed        *bool `json:"turnFailed,omitempty"`
	TurnCancelled     *bool `json:"turnCancelled,omitempty"`
	ProcessExit       *bool `json:"processExit,omitempty"`
	HostReconnected   *bool `json:"hostReconnected,omitempty"`
}

// Config is the complete local configuration, including provider secrets. It
// is persisted only in <configDir>/notify.json with owner-only file
// permissions and must never be returned over RPC or written to logs.
//
// PublicBaseURL is the task-required compatibility spelling of the public PWA
// origin/base used to build notification deep links; the protocol-facing
// canonical alias is deepLinkBaseUrl. Neither spelling is a credential. The
// canonical file format keeps publicBaseUrl explicit, while RPC responses
// expose both aliases for interoperability.
type Config struct {
	Enabled           bool     `json:"enabled"`
	Provider          Provider `json:"provider,omitempty"`
	WebhookURL        string   `json:"webhookUrl,omitempty"`
	SigningSecret     string   `json:"signingSecret,omitempty"`
	BotToken          string   `json:"botToken,omitempty"`
	ChatID            string   `json:"chatId,omitempty"`
	WebPushEndpoint   string   `json:"webPushEndpoint,omitempty"`
	WebPushAuth       string   `json:"webPushAuth,omitempty"`
	WebPushP256DH     string   `json:"webPushP256dh,omitempty"`
	PublicBaseURL     string   `json:"publicBaseUrl"`
	Events            Events   `json:"events"`
	MinTurnDurationMs int64    `json:"minTurnDurationMs"`
	IncludePreview    bool     `json:"includePreview"`
	UpdatedAt         int64    `json:"updatedAt,omitempty"`
	LastTestAt        int64    `json:"lastTestAt,omitempty"`
	LastTestOK        bool     `json:"lastTestOk"`
	LastTestError     string   `json:"lastTestError,omitempty"`
}

// ConfigPatch is write-only input. Nil pointer fields preserve the stored
// value; a non-nil empty string explicitly clears that value. Only provider:""
// clears provider-specific secrets (before any secret fields present in the
// same patch are applied); switching to another non-empty provider preserves
// secrets so an accidental provider change cannot cause credential loss.
type ConfigPatch struct {
	Enabled         *bool     `json:"enabled,omitempty"`
	Provider        *Provider `json:"provider,omitempty"`
	WebhookURL      *string   `json:"webhookUrl,omitempty"`
	SigningSecret   *string   `json:"signingSecret,omitempty"`
	BotToken        *string   `json:"botToken,omitempty"`
	ChatID          *string   `json:"chatId,omitempty"`
	WebPushEndpoint *string   `json:"webPushEndpoint,omitempty"`
	WebPushAuth     *string   `json:"webPushAuth,omitempty"`
	WebPushP256DH   *string   `json:"webPushP256dh,omitempty"`
	PublicBaseURL   *string   `json:"publicBaseUrl,omitempty"`
	// DeepLinkBaseURL is the canonical Wave protocol spelling of the same
	// non-secret deep-link base override. PublicBaseURL remains accepted as a
	// compatibility alias because the Wave 1 task explicitly required that
	// field before the protocol spelling landed. If both are supplied they
	// must agree after whitespace trimming.
	DeepLinkBaseURL   *string      `json:"deepLinkBaseUrl,omitempty"`
	Events            *EventsPatch `json:"events,omitempty"`
	MinTurnDurationMs *int64       `json:"minTurnDurationMs,omitempty"`
	IncludePreview    *bool        `json:"includePreview,omitempty"`
}

// RedactedConfig is the only configuration view allowed to cross RPC. URL
// hints contain only scheme+host; token/chat/signing-secret hints contain at
// most the final four characters. PublicBaseURL/DeepLinkBaseURL are not secret
// and are returned in full so the client can show/verify where deep links
// will point.
type RedactedConfig struct {
	Enabled             bool     `json:"enabled"`
	Provider            Provider `json:"provider,omitempty"`
	Configured          bool     `json:"configured"`
	HasWebhookURL       bool     `json:"hasWebhookUrl"`
	WebhookURLHint      string   `json:"webhookUrlHint,omitempty"`
	HasSigningSecret    bool     `json:"hasSigningSecret"`
	SigningSecretHint   string   `json:"signingSecretHint,omitempty"`
	HasBotToken         bool     `json:"hasBotToken"`
	BotTokenHint        string   `json:"botTokenHint,omitempty"`
	HasChatID           bool     `json:"hasChatId"`
	ChatIDHint          string   `json:"chatIdHint,omitempty"`
	HasWebPushEndpoint  bool     `json:"hasWebPushEndpoint"`
	WebPushEndpointHint string   `json:"webPushEndpointHint,omitempty"`
	HasWebPushAuth      bool     `json:"hasWebPushAuth"`
	HasWebPushP256DH    bool     `json:"hasWebPushP256dh"`
	// Web Push VAPID transport is reserved by the mobile protocol but is not
	// implemented by this Wave 1 webhook/bot notifier. The explicit false/empty
	// fields keep the wire shape compatible with clients generated from the
	// broader protocol instead of leaving undefined keys.
	WebPushVapidPublicKey  string `json:"webPushVapidPublicKey,omitempty"`
	HasWebPushVapidKeyPair bool   `json:"hasWebPushVapidKeyPair"`
	PublicBaseURL          string `json:"publicBaseUrl"`
	DeepLinkBaseURL        string `json:"deepLinkBaseUrl,omitempty"`
	Events                 Events `json:"events"`
	MinTurnDurationMs      int64  `json:"minTurnDurationMs"`
	IncludePreview         bool   `json:"includePreview"`
	UpdatedAt              int64  `json:"updatedAt,omitempty"`
	LastTestAt             int64  `json:"lastTestAt,omitempty"`
	LastTestOK             bool   `json:"lastTestOk"`
	LastTestError          string `json:"lastTestError,omitempty"`
}

// TestResult is the fixed test-notification delivery outcome. Error is always
// redacted before it is returned or persisted.
type TestResult struct {
	OK        bool     `json:"ok"`
	Provider  Provider `json:"provider"`
	SentAt    int64    `json:"sentAt"`
	LatencyMs int64    `json:"latencyMs"`
	Error     string   `json:"error,omitempty"`
}

// Event is the normalized notification input. SessionTitle is safe display
// metadata. Preview is optional prompt/chat/error text and is emitted only
// when Config.IncludePreview is true, and even then only as a very short
// truncated excerpt.
type Event struct {
	Type          EventType
	HostID        string
	SessionID     string
	SessionTitle  string
	ApprovalID    string
	ApprovalTitle string
	TurnID        string
	// EventKey is an optional dedupe-only opaque identity (for example the
	// legacy raw ACP request id). It is never placed in a deep link or sender
	// payload; ApprovalID remains the only approval identity exposed to clients.
	EventKey   string
	Preview    string
	DurationMs int64
}

// Message is the sanitized outbound notification passed to senders. URL is a
// credential-free deep link; senders must not add owner/device tokens to it.
type Message struct {
	Title      string
	Body       string
	URL        string
	EventType  EventType
	HostID     string
	SessionID  string
	ApprovalID string
	TurnID     string
}
