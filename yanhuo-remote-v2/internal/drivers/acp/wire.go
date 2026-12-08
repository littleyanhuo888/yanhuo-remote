package acp

import (
	"encoding/json"
)

// JSON-RPC 2.0 error codes, plus the ACP session-missing code.
// Reference: acpAdapter.ts:232-233, 240-248.
const (
	ErrCodeInvalidRequest = -32600
	ErrCodeMethodNotFound = -32601
	ErrCodeInvalidParams  = -32602
	ErrCodeInternal       = -32603
	ErrCodeSessionMissing = -32002
)

// ACP method names. Reference: acpAdapter.ts call sites.
const (
	MethodInitialize          = "initialize"
	MethodSessionNew          = "session/new"
	MethodSessionLoad         = "session/load"
	MethodSessionPrompt       = "session/prompt"
	MethodSessionCancel       = "session/cancel"
	MethodSessionSetMode      = "session/set_mode"
	MethodSessionSetConfigOpt = "session/set_config_option"

	// Agent-to-client traffic.
	MethodSessionUpdate            = "session/update"
	MethodSessionRequestPermission = "session/request_permission"
	MethodCancelRequest            = "$/cancel_request"
)

// DefaultProtocolVersion is the newest protocol version this skeleton asks
// for. ACP negotiates: the agent answers with the version it supports, and
// the reply — not the request — says what is being spoken
// (wire.ts:26-31). Version 1 is what the reference chat runtime is built
// and tested on (acpCatalogue.ts:35-38).
const DefaultProtocolVersion = 1

// Timeouts mirrored from acpAdapter.ts:225-227. session/prompt has no
// timeout: a turn runs as long as the agent runs.
const (
	DefaultStartupTimeoutMs = 120_000
	DefaultRequestTimeoutMs = 30_000
)

// rpcFrame is the union of every newline-delimited JSON-RPC 2.0 frame shape.
// Reference: rpcClient.ts:266-311 — a frame with a method is a notification
// (no id) or a server request (with id); anything else with an id is a
// response correlated by numeric id.
type rpcFrame struct {
	JSONRPC string          `json:"jsonrpc,omitempty"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

// Error is an error response the agent returned for one of our requests.
// Reference: AcpRpcError, rpcClient.ts:161-171.
type Error struct {
	Method  string
	Code    int
	Message string
}

func (e *Error) Error() string {
	return e.Method + ": " + e.Message
}

// SessionMissing reports whether the agent answered that it does not know
// the session, so a session/load failure can fall back to session/new.
// Reference: sessionMissing, acpAdapter.ts:240-248.
func SessionMissing(err error) bool {
	rpcErr, ok := err.(*Error)
	if !ok {
		return false
	}
	return rpcErr.Code == ErrCodeSessionMissing
}

// ContentBlock is one prompt content part. Shape reference: toAcpPrompt,
// acpAdapter.ts:2644-2690 — text blocks, base64 images, and resource links
// for any other file.
type ContentBlock struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	Data     string `json:"data,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
	URI      string `json:"uri,omitempty"`
	Name     string `json:"name,omitempty"`
}

func TextBlock(text string) ContentBlock {
	return ContentBlock{Type: "text", Text: text}
}

func ImageBlock(mimeType, base64Data string) ContentBlock {
	return ContentBlock{Type: "image", MimeType: mimeType, Data: base64Data}
}

func ResourceLinkBlock(uri, name, mimeType string) ContentBlock {
	return ContentBlock{Type: "resource_link", URI: uri, Name: name, MimeType: mimeType}
}

// InitializeParams is the v1/v2-tolerant union the reference adapter sends:
// v2 requires `info` and renamed clientCapabilities to capabilities, so both
// names go out and one request serves either side of the bump.
// Reference: acpAdapter.ts:1095-1113.
type InitializeParams struct {
	ProtocolVersion    int                `json:"protocolVersion"`
	Info               ClientInfo         `json:"info"`
	Capabilities       map[string]any     `json:"capabilities"`
	ClientCapabilities ClientCapabilities `json:"clientCapabilities"`
}

type ClientInfo struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

// ClientCapabilities mirrors clientCapabilitiesFor, acpAdapter.ts:122-136,
// minus the features this skeleton does not implement (elicitation, plan).
// fs and terminal stay false: the agent falls back to its own tools, which
// run headless in the workspace (acpAdapter.ts:1108-1110).
type ClientCapabilities struct {
	FS       FSCapabilities `json:"fs"`
	Terminal bool           `json:"terminal"`
}

type FSCapabilities struct {
	ReadTextFile  bool `json:"readTextFile"`
	WriteTextFile bool `json:"writeTextFile"`
}

// InitializeResult is a loose view over the initialize response.
// Reference: acpInitializeResponseSchema, wire.ts:32-44.
type InitializeResult struct {
	ProtocolVersion int `json:"protocolVersion"`
	AgentInfo       *struct {
		Name    string `json:"name"`
		Version string `json:"version"`
	} `json:"agentInfo"`
	Info *struct {
		Name    string `json:"name"`
		Version string `json:"version"`
	} `json:"info"`
	AgentCapabilities map[string]any `json:"agentCapabilities"`
	Capabilities      map[string]any `json:"capabilities"`
	AuthMethods       []any          `json:"authMethods"`
	Meta              map[string]any `json:"_meta"`

	// Raw is the untouched response object.
	Raw json.RawMessage `json:"-"`
}

// AgentName prefers v2's agentInfo and falls back to v1's info.
// Reference: acpAdapter.ts:1120-1121.
func (r *InitializeResult) AgentName() string {
	if r.AgentInfo != nil && r.AgentInfo.Name != "" {
		return r.AgentInfo.Name
	}
	if r.Info != nil {
		return r.Info.Name
	}
	return ""
}

// SessionNewParams — `{cwd, mcpServers: []}` at every call site.
// Reference: acpAdapter.ts:573-577, 1187-1191.
type SessionNewParams struct {
	Cwd        string `json:"cwd"`
	MCPServers []any  `json:"mcpServers"`
}

// SessionLoadParams. Reference: acpAdapter.ts:1145-1156.
type SessionLoadParams struct {
	SessionID  string `json:"sessionId"`
	Cwd        string `json:"cwd"`
	MCPServers []any  `json:"mcpServers"`
}

// SessionNewResult is a loose view over the session/new response.
// Reference: acpNewSessionResponseSchema, wire.ts:59-69. session/load
// returns null after replaying history (acpAdapter.ts:1194), so every
// field stays optional.
type SessionNewResult struct {
	SessionID string `json:"sessionId"`
	Modes     *struct {
		CurrentModeID  string `json:"currentModeId"`
		AvailableModes []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"availableModes"`
	} `json:"modes"`

	// Raw is the untouched response object, which v1 agents also use to
	// carry configOptions.
	Raw json.RawMessage `json:"-"`
}

// PromptParams. Reference: acpAdapter.ts:1291-1294.
type PromptParams struct {
	SessionID string         `json:"sessionId"`
	Prompt    []ContentBlock `json:"prompt"`
}

// PromptResult is a loose view over the session/prompt response.
// Reference: acpPromptResponseSchema, wire.ts:78-82.
type PromptResult struct {
	StopReason string       `json:"stopReason"`
	MessageID  string       `json:"messageId"`
	Usage      *PromptUsage `json:"usage"`

	Raw json.RawMessage `json:"-"`
}

// PromptUsage. Reference: acpPromptUsageSchema, wire.ts:71-75.
type PromptUsage struct {
	InputTokens      int64 `json:"inputTokens"`
	OutputTokens     int64 `json:"outputTokens"`
	CachedReadTokens int64 `json:"cachedReadTokens"`
}

// SetConfigOptionParams. Reference: acpAdapter.ts:837-850 — v1 sends the
// bare value, v2 adds `type: "id"`; boolean options send a bool value.
type SetConfigOptionParams struct {
	SessionID string `json:"sessionId"`
	ConfigID  string `json:"configId"`
	Value     any    `json:"value"`
	Type      string `json:"type,omitempty"`
}

// SetModeParams — v1 mode switching, dropped outright by v2.
// Reference: acpAdapter.ts:757-761.
type SetModeParams struct {
	SessionID string `json:"sessionId"`
	ModeID    string `json:"modeId"`
}

// PermissionOption. Reference: acpPermissionOptionSchema, wire.ts:407-412.
type PermissionOption struct {
	OptionID string `json:"optionId"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
}

// PermissionRequestParams is a loose view over what the agent sends with
// session/request_permission. Reference: wire.ts:414-429.
type PermissionRequestParams struct {
	SessionID   string             `json:"sessionId"`
	Title       string             `json:"title"`
	Description string             `json:"description"`
	Options     []PermissionOption `json:"options"`
	ToolCall    json.RawMessage    `json:"toolCall"`

	Raw json.RawMessage `json:"-"`
}

// PermissionOutcome is the result object for a session/request_permission
// response: `{outcome: {outcome: "selected", optionId}}` or
// `{outcome: {outcome: "cancelled"}}`. Reference: acpAdapter.ts:2591-2641.
type PermissionOutcome struct {
	Outcome permissionOutcomeInner `json:"outcome"`
}

type permissionOutcomeInner struct {
	Outcome  string `json:"outcome"`
	OptionID string `json:"optionId,omitempty"`
}

func SelectedOutcome(optionID string) PermissionOutcome {
	return PermissionOutcome{Outcome: permissionOutcomeInner{Outcome: "selected", OptionID: optionID}}
}

func CancelledOutcome() PermissionOutcome {
	return PermissionOutcome{Outcome: permissionOutcomeInner{Outcome: "cancelled"}}
}
