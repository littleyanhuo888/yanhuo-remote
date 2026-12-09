package acp

import (
	"encoding/json"
)

// EventKind classifies a NormalizedEvent. For session/update traffic the
// kind is the wire variant itself so nothing needs a second lookup table;
// agent-initiated requests get kinds of their own.
type EventKind string

const (
	// Message chunks, whole messages and thoughts.
	// Reference: acpAdapter.ts:1536-1544, wire.ts:372-403.
	EventAgentMessageChunk EventKind = "agent_message_chunk"
	EventAgentThoughtChunk EventKind = "agent_thought_chunk"
	EventUserMessageChunk  EventKind = "user_message_chunk"
	EventAgentMessage      EventKind = "agent_message"
	EventAgentThought      EventKind = "agent_thought"
	EventUserMessage       EventKind = "user_message"

	// Tool calls. Reference: wire.ts:151-181.
	EventToolCall             EventKind = "tool_call"
	EventToolCallUpdate       EventKind = "tool_call_update"
	EventToolCallContentChunk EventKind = "tool_call_content_chunk"

	// Control-plane and session state updates.
	EventPlan             EventKind = "plan"
	EventPlanUpdate       EventKind = "plan_update"
	EventUsageUpdate      EventKind = "usage_update"
	EventCurrentMode      EventKind = "current_mode_update"
	EventConfigOption     EventKind = "config_option_update"
	EventAvailableCommand EventKind = "available_commands_update"
	EventSessionInfo      EventKind = "session_info_update"
	EventNotice           EventKind = "notice"

	// EventPermissionRequest is an agent-initiated
	// session/request_permission server request. It blocks the agent until
	// answered through RespondPermission or CancelPermission.
	EventPermissionRequest EventKind = "permission_request"

	// EventServerRequestCancelled is the `$/cancel_request` notification:
	// the agent withdrew a request it made earlier, so the matching
	// approval is stale. Reference: acpAdapter.ts:1418-1421.
	EventServerRequestCancelled EventKind = "server_request_cancelled"

	// EventUnknownUpdate is a session/update variant this skeleton does
	// not know. The raw payload is always preserved, so a consumer can
	// still mine it.
	EventUnknownUpdate EventKind = "unknown_update"
)

// NormalizedEvent is the single shape every agent message is funneled
// into. It is a prototype: fields are the loose union of what the wire
// variants carry, and Raw keeps the untouched payload so nothing an agent
// adds later is lost.
type NormalizedEvent struct {
	Kind      EventKind `json:"kind"`
	SessionID string    `json:"sessionId,omitempty"`

	// Message chunks and whole messages.
	MessageID string `json:"messageId,omitempty"`
	Text      string `json:"text,omitempty"`

	// Tool calls.
	ToolCall *ToolCallEvent `json:"toolCall,omitempty"`

	// Permission requests: the raw JSON-RPC id of the agent's request,
	// needed verbatim to answer it.
	Permission *PermissionEvent `json:"permission,omitempty"`

	// ServerRequestCancelled carries the raw id the agent withdrew.
	CancelledRequestID json.RawMessage `json:"cancelledRequestId,omitempty"`

	// Mode / session-info payloads.
	ModeID string `json:"modeId,omitempty"`
	Title  string `json:"title,omitempty"`

	// usage_update.
	Usage *UsageEvent `json:"usage,omitempty"`

	// Raw is the untouched update object (or notification params for
	// non-update events). Never nil for events that came off the wire.
	Raw json.RawMessage `json:"raw,omitempty"`

	// barrier is internal synchronization state for acp_event_barrier. It is
	// deliberately unexported and omitted from the wire/journal representation.
	barrier *eventBarrierState
}

// ToolCallEvent is a loose view over the tool_call / tool_call_update
// payload. Reference: acpToolCallUpdateSchema, wire.ts:151-175. Every
// patchable field stays optional because v2 gives null a third state.
type ToolCallEvent struct {
	ToolCallID string          `json:"toolCallId"`
	Title      string          `json:"title"`
	Name       string          `json:"name"`
	Kind       string          `json:"kind"`
	Status     string          `json:"status"`
	RawInput   json.RawMessage `json:"rawInput,omitempty"`
	RawOutput  json.RawMessage `json:"rawOutput,omitempty"`
}

// PermissionEvent is a session/request_permission server request lifted
// into the event stream.
type PermissionEvent struct {
	// RequestID is the raw JSON-RPC id; pass it back verbatim.
	RequestID   json.RawMessage    `json:"requestId"`
	SessionID   string             `json:"sessionId"`
	Title       string             `json:"title"`
	Description string             `json:"description,omitempty"`
	Options     []PermissionOption `json:"options"`
}

// UsageEvent. Reference: acpUsageUpdateSchema, wire.ts:84-95.
type UsageEvent struct {
	Used int64           `json:"used"`
	Size int64           `json:"size"`
	Cost json.RawMessage `json:"cost,omitempty"`
}

// sessionUpdateNotification is the envelope of a session/update
// notification. Reference: acpSessionNotificationSchema, wire.ts:396-399.
type sessionUpdateNotification struct {
	SessionID string          `json:"sessionId"`
	Update    json.RawMessage `json:"update"`
}

// updateDiscriminator — only the discriminator is validated up front; each
// variant carries different shapes, so per-variant fields parse loose.
// Reference: wire.ts:388-394.
type updateDiscriminator struct {
	SessionUpdate string `json:"sessionUpdate"`
}

// normalizeNotification converts one agent notification into a
// NormalizedEvent. The second return value is false for notifications the
// consumer does not need (still logged by the caller).
func normalizeNotification(method string, params json.RawMessage) (NormalizedEvent, bool) {
	switch method {
	case MethodSessionUpdate:
		return normalizeSessionUpdate(params)
	case MethodCancelRequest:
		var body struct {
			RequestID json.RawMessage `json:"requestId"`
		}
		_ = json.Unmarshal(params, &body)
		return NormalizedEvent{
			Kind:               EventServerRequestCancelled,
			CancelledRequestID: body.RequestID,
			Raw:                params,
		}, true
	default:
		return NormalizedEvent{}, false
	}
}

func normalizeSessionUpdate(params json.RawMessage) (NormalizedEvent, bool) {
	var outer sessionUpdateNotification
	if err := json.Unmarshal(params, &outer); err != nil || len(outer.Update) == 0 {
		return NormalizedEvent{}, false
	}
	var disc updateDiscriminator
	if err := json.Unmarshal(outer.Update, &disc); err != nil || disc.SessionUpdate == "" {
		return NormalizedEvent{}, false
	}

	event := NormalizedEvent{
		Kind:      EventKind(disc.SessionUpdate),
		SessionID: outer.SessionID,
		Raw:       outer.Update,
	}

	switch disc.SessionUpdate {
	case "agent_message_chunk", "agent_thought_chunk", "user_message_chunk":
		// Reference: messageChunkSchema, wire.ts:372-376, 401-403.
		var chunk struct {
			Content struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
			MessageID string `json:"messageId"`
		}
		if err := json.Unmarshal(outer.Update, &chunk); err == nil {
			event.MessageID = chunk.MessageID
			if chunk.Content.Type == "text" || chunk.Content.Type == "" {
				event.Text = chunk.Content.Text
			}
		}
	case "agent_message", "agent_thought", "user_message":
		// Whole-message variants keyed by messageId, wire.ts:378-386.
		var message struct {
			MessageID string `json:"messageId"`
			Content   []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		}
		if err := json.Unmarshal(outer.Update, &message); err == nil {
			event.MessageID = message.MessageID
			for _, block := range message.Content {
				if block.Type == "text" {
					event.Text += block.Text
				}
			}
		}
	case "tool_call", "tool_call_update", "tool_call_content_chunk":
		var call ToolCallEvent
		if err := json.Unmarshal(outer.Update, &call); err == nil {
			event.ToolCall = &call
		}
	case "usage_update":
		var usage UsageEvent
		if err := json.Unmarshal(outer.Update, &usage); err == nil {
			event.Usage = &usage
		}
	case "current_mode_update":
		var mode struct {
			CurrentModeID string `json:"currentModeId"`
		}
		if err := json.Unmarshal(outer.Update, &mode); err == nil {
			event.ModeID = mode.CurrentModeID
		}
	case "session_info_update":
		var info struct {
			Title string `json:"title"`
		}
		if err := json.Unmarshal(outer.Update, &info); err == nil {
			event.Title = info.Title
		}
	case "plan", "plan_update", "config_option_update", "available_commands_update", "notice":
		// Recognized but carried only in Raw for now.
	default:
		event.Kind = EventUnknownUpdate
	}
	return event, true
}

// normalizePermissionRequest parses the params of a
// session/request_permission server request. Reference:
// acpRequestPermissionParamsSchema, wire.ts:414-429.
func normalizePermissionRequest(id json.RawMessage, params json.RawMessage) (NormalizedEvent, error) {
	var body PermissionRequestParams
	if err := json.Unmarshal(params, &body); err != nil {
		return NormalizedEvent{}, err
	}
	title := body.Title
	return NormalizedEvent{
		Kind: EventPermissionRequest,
		Permission: &PermissionEvent{
			RequestID:   id,
			SessionID:   body.SessionID,
			Title:       title,
			Description: body.Description,
			Options:     body.Options,
		},
		Raw: params,
	}, nil
}
