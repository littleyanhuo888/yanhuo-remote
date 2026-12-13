package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"yanhuo-remote-v2/internal/notify"
	"yanhuo-remote-v2/internal/protocol"
)

// NotifyRPCHandler is the small surface Service.dispatch needs for the
// notification RPC family. handled=false means the method belongs to another
// RPC subsystem.
type NotifyRPCHandler interface {
	HandleRPC(ctx context.Context, method string, params json.RawMessage) (result any, handled bool, rpcErr *protocol.RPCError)
}

// NotifyOps adapts internal/notify to the JSON-RPC boundary. It deliberately
// does not perform commandId dedupe itself: Service owns the dedupe table and
// SA-26 should wrap SaveRPC/TestRPC at the dispatch call sites. Keeping dedupe
// outside this adapter avoids a second, inconsistent identity cache.
type NotifyOps struct {
	notifier *notify.Notifier
}

var _ NotifyRPCHandler = (*NotifyOps)(nil)

// NotifyRPCConfigGetResult is JSON-compatible with protocol.NotifyConfigGetResult.
// RedactedConfig echoes both the canonical deepLinkBaseUrl spelling and the
// task-required deprecated publicBaseUrl compatibility alias.
type NotifyRPCConfigGetResult struct {
	Config notify.RedactedConfig `json:"config"`
}

type NotifyRPCConfigSaveResult struct {
	OK     bool                  `json:"ok"`
	Config notify.RedactedConfig `json:"config"`
}

type notifyRPCSaveParams struct {
	CommandID string              `json:"commandId,omitempty"`
	Config    *notify.ConfigPatch `json:"config"`
}

// NewNotifyOps is the composition root SA-26 can store next to Service (or on
// an extended Service struct in the wiring wave).
func NewNotifyOps(notifier *notify.Notifier) *NotifyOps {
	return &NotifyOps{notifier: notifier}
}

// NewNotifyOpsFromConfigDir loads the standard <configDir>/notify.json and
// returns a ready RPC adapter. If startup must continue despite malformed
// JSON, fall back to NewNotifyOps(notify.NewDisabledNotifier(configDir)).
func NewNotifyOpsFromConfigDir(configDir string, opts ...notify.Option) (*NotifyOps, error) {
	notifier, err := notify.NewNotifier(configDir, opts...)
	if err != nil {
		return nil, err
	}
	return NewNotifyOps(notifier), nil
}

func (ops *NotifyOps) Notifier() *notify.Notifier {
	if ops == nil {
		return nil
	}
	return ops.notifier
}

func (ops *NotifyOps) Close() {
	if ops != nil && ops.notifier != nil {
		ops.notifier.Close()
	}
}

// OnEvent forwards an already normalized runtime event without exposing the
// concrete notify package to the event pump's call site.
func (ops *NotifyOps) OnEvent(ev notify.Event) {
	if ops != nil && ops.notifier != nil {
		ops.notifier.OnEvent(ev)
	}
}

// OnJournalEvent forwards one durable journal event. SA-26 can call this
// after appendEvent commits; malformed/unrecognized payloads are ignored.
func (ops *NotifyOps) OnJournalEvent(hostID, sessionID, turnID, eventType, payloadJSON string) {
	if ops != nil && ops.notifier != nil {
		ops.notifier.OnJournalEvent(hostID, sessionID, turnID, eventType, payloadJSON)
	}
}

// Get returns the redacted configuration. It never exposes webhook paths,
// query strings, signing secrets, bot tokens, chat ids or Web Push key
// material.
func (ops *NotifyOps) Get(ctx context.Context) notify.RedactedConfig {
	if ops == nil || ops.notifier == nil {
		return notify.DefaultConfig().Redacted()
	}
	return ops.notifier.Config()
}

// Save applies a partial patch through the notifier. Nil patch fields retain
// existing secrets; empty strings explicitly clear them.
func (ops *NotifyOps) Save(ctx context.Context, patch notify.ConfigPatch) (notify.RedactedConfig, error) {
	if ops == nil || ops.notifier == nil {
		return notify.RedactedConfig{}, errors.New("notify_unavailable")
	}
	return ops.notifier.Save(ctx, patch)
}

// Test sends the fixed test notification. Provider delivery failure is data
// in TestResult, not an RPC transport failure.
func (ops *NotifyOps) Test(ctx context.Context) notify.TestResult {
	if ops == nil || ops.notifier == nil {
		return notify.TestResult{Error: "notification runtime is unavailable"}
	}
	return ops.notifier.Test(ctx)
}

// NotifyRPCCommandID extracts the optional write command id without otherwise
// interpreting params. SA-26 can pass it to Service.dedupe and then invoke
// SaveRPC/TestRPC inside the deduped closure.
func NotifyRPCCommandID(params json.RawMessage) string {
	var meta protocol.CommandMeta
	_ = notifyRPCDecodeParams(params, &meta)
	return meta.CommandID
}

// GetRPC decodes notify.config.get params and returns the wire result.
func (ops *NotifyOps) GetRPC(ctx context.Context, params json.RawMessage) (*NotifyRPCConfigGetResult, error) {
	var empty struct{}
	if err := notifyRPCDecodeParams(params, &empty); err != nil {
		return nil, err
	}
	return &NotifyRPCConfigGetResult{Config: ops.Get(ctx)}, nil
}

// SaveRPC decodes notify.config.save params and returns the redacted saved
// view. in.CommandID is intentionally parsed but not used here; the Service
// dispatch layer must be the single command-dedupe owner.
func (ops *NotifyOps) SaveRPC(ctx context.Context, params json.RawMessage) (*NotifyRPCConfigSaveResult, error) {
	var in notifyRPCSaveParams
	if err := notifyRPCDecodeParams(params, &in); err != nil {
		return nil, err
	}
	if in.Config == nil {
		return nil, errors.New("bad_params: config is required")
	}
	cfg, err := ops.Save(ctx, *in.Config)
	if err != nil {
		return nil, err
	}
	return &NotifyRPCConfigSaveResult{OK: true, Config: cfg}, nil
}

// TestRPC decodes notify.test params. As with SaveRPC, commandId is left for
// Service.dedupe because only Service knows the persistent dedupe store.
func (ops *NotifyOps) TestRPC(ctx context.Context, params json.RawMessage) (*notify.TestResult, error) {
	var meta protocol.CommandMeta
	if err := notifyRPCDecodeParams(params, &meta); err != nil {
		return nil, err
	}
	result := ops.Test(ctx)
	return &result, nil
}

// HandleRPC implements NotifyRPCHandler. SA-26 may either call this directly
// for read-only methods or use the typed *RPC methods inside Service.dedupe
// for the two write-ish methods.
func (ops *NotifyOps) HandleRPC(ctx context.Context, method string, params json.RawMessage) (any, bool, *protocol.RPCError) {
	switch method {
	case string(protocol.RPCMethodNotifyConfigGet), string(protocol.RPCMethodNotifyConfigSave), string(protocol.RPCMethodNotifyTest):
	default:
		return nil, false, nil
	}
	if ops == nil || ops.notifier == nil {
		return nil, true, &protocol.RPCError{Code: "notify_unavailable", Message: "notification runtime is unavailable"}
	}
	var (
		result any
		err    error
	)
	switch method {
	case string(protocol.RPCMethodNotifyConfigGet):
		result, err = ops.GetRPC(ctx, params)
	case string(protocol.RPCMethodNotifyConfigSave):
		result, err = ops.SaveRPC(ctx, params)
	case string(protocol.RPCMethodNotifyTest):
		result, err = ops.TestRPC(ctx, params)
	}
	if err != nil {
		return nil, true, notifyRPCError(err)
	}
	return result, true, nil
}

func notifyRPCDecodeParams(params json.RawMessage, out any) error {
	if len(strings.TrimSpace(string(params))) == 0 || string(params) == "null" {
		params = json.RawMessage(`{}`)
	}
	if err := json.Unmarshal(params, out); err != nil {
		return errors.New("bad_params: " + err.Error())
	}
	return nil
}

func notifyRPCError(err error) *protocol.RPCError {
	if err == nil {
		return nil
	}
	msg := strings.TrimSpace(err.Error())
	if strings.HasPrefix(msg, "bad_params") {
		msg = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(strings.TrimPrefix(msg, "bad_params")), ":"))
		if msg == "" {
			msg = "invalid notification parameters"
		}
		return &protocol.RPCError{Code: "bad_params", Message: msg}
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return &protocol.RPCError{Code: "timeout", Message: msg}
	}
	if strings.HasPrefix(msg, "notify_unavailable") {
		return &protocol.RPCError{Code: "notify_unavailable", Message: "notification runtime is unavailable"}
	}
	if strings.HasPrefix(msg, "notify_save_failed") {
		return &protocol.RPCError{Code: "notify_save_failed", Message: "notification configuration could not be saved"}
	}
	// Validation and adapter errors are expected to be static/secret-free, but
	// do not rely on that invariant at the RPC boundary. File paths and provider
	// transport details are host-local diagnostics, not mobile RPC data.
	return &protocol.RPCError{Code: "notify_error", Message: "notification operation failed"}
}
