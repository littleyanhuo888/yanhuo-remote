package runtime

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"yanhuo-remote-v2/internal/drivers/acp"
	"yanhuo-remote-v2/internal/providers"
	"yanhuo-remote-v2/internal/store"
	"yanhuo-remote-v2/internal/subagent"
	"yanhuo-remote-v2/internal/supervisor"
)

type AgentLister func(context.Context) []supervisor.AgentStatus

type MCPBridgeOptions struct {
	Command  string
	LocalURL string
}

type RuntimeOptions struct {
	BlobDir             string
	Factory             acp.CommandFactory
	AgentLister         AgentLister
	Providers           *providers.Manager
	MCPServers          []any
	MCPBridge           *MCPBridgeOptions
	SubagentEng         *subagent.Engine
	gitOperationTimeout time.Duration
}

type Runtime struct {
	store       *store.Store
	blobDir     string
	factory     acp.CommandFactory
	agentLister AgentLister
	providers   *providers.Manager
	mcpServers  []any
	mcpBridge   *MCPBridgeOptions
	subagents   *subagent.Engine

	ctx    context.Context
	cancel context.CancelFunc

	mu                  sync.Mutex
	procs               map[string]*sessionProc
	mcpLeases           sync.Map // token -> *sessionProc
	startMu             sync.Mutex
	dedupeMu            sync.Mutex
	dedupeInFlight      map[string]chan struct{}
	journalMu           sync.Mutex
	closing             atomic.Bool
	gitOperationTimeout time.Duration
}

type sessionProc struct {
	rt              *Runtime
	sessionID       string
	agentID         string
	agentName       string
	protocolVersion int
	cwd             string
	mcpToken        string
	client          *acp.Client
	// lifecycleCancel terminates the per-process context the agent was
	// launched with. It is derived from rt.ctx — never from a single-RPC
	// context — so an RPC returning cannot kill the agent process tree.
	lifecycleCancel context.CancelFunc

	turnMu     sync.Mutex
	activeTurn *turnState

	apprMu  sync.Mutex
	pending map[string]json.RawMessage

	resuming   atomic.Bool
	dead       atomic.Bool
	eventsDone chan struct{}

	obsMu         sync.Mutex
	observedSeq   uint64
	lastModeSeq   uint64
	lastModeID    string
	lastConfigSeq uint64
	lastConfigID  string
	lastConfigRaw string
}

type turnState struct {
	id              string
	cancelRequested atomic.Bool
}

func NewRuntime(st *store.Store, opts RuntimeOptions) *Runtime {
	ctx, cancel := context.WithCancel(context.Background())
	if opts.AgentLister == nil {
		opts.AgentLister = supervisor.ScanAgents
	}
	rt := &Runtime{store: st, blobDir: opts.BlobDir, factory: opts.Factory, agentLister: opts.AgentLister, providers: opts.Providers, mcpServers: append([]any(nil), opts.MCPServers...), mcpBridge: opts.MCPBridge, subagents: opts.SubagentEng, ctx: ctx, cancel: cancel, procs: map[string]*sessionProc{}, gitOperationTimeout: opts.gitOperationTimeout}
	if rt.subagents == nil && rt.providers != nil {
		rt.subagents = subagent.NewEngine(st, rt.providers, opts.BlobDir)
	}
	return rt
}

func (rt *Runtime) Subagents() *subagent.Engine { return rt.subagents }

func (rt *Runtime) Providers() *providers.Manager { return rt.providers }

func (rt *Runtime) Shutdown() {
	rt.closing.Store(true)
	rt.cancel()
	rt.mu.Lock()
	procs := make([]*sessionProc, 0, len(rt.procs))
	for _, proc := range rt.procs {
		procs = append(procs, proc)
	}
	rt.mu.Unlock()
	for _, proc := range procs {
		if proc.lifecycleCancel != nil {
			proc.lifecycleCancel()
		}
		_ = proc.client.Close()
	}
}

func validateCwd(cwd string) (string, error) {
	if strings.TrimSpace(cwd) == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		cwd = home
	}
	abs, err := filepath.Abs(filepath.Clean(cwd))
	if err != nil {
		return "", err
	}
	st, err := os.Stat(abs)
	if err != nil {
		return "", err
	}
	if !st.IsDir() {
		return "", fmt.Errorf("cwd is not a directory: %s", abs)
	}
	return abs, nil
}

func (rt *Runtime) findAgent(ctx context.Context, agentID string) (supervisor.AgentStatus, error) {
	for _, agent := range rt.agentLister(ctx) {
		if agent.ID == agentID {
			if !agent.Installed || len(agent.ACPCommand) == 0 {
				reason := agent.UnavailableReason
				if reason == "" {
					reason = "agent is not installed or has no ACP command"
				}
				return agent, fmt.Errorf("agent_not_installed: %s", reason)
			}
			if !agent.Launchable {
				reason := agent.UnavailableReason
				if reason == "" {
					reason = "agent cannot be launched"
				}
				return agent, fmt.Errorf("agent_not_installed: %s", reason)
			}
			return agent, nil
		}
	}
	return supervisor.AgentStatus{}, fmt.Errorf("agent_not_installed")
}

func (rt *Runtime) sessionMCPServers(proc *sessionProc) ([]any, error) {
	out := append([]any(nil), rt.mcpServers...)
	if rt.mcpBridge == nil || rt.mcpBridge.Command == "" {
		return out, nil
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	proc.mcpToken = hex.EncodeToString(key)
	rt.mcpLeases.Store(proc.mcpToken, proc)
	args := []string{"mcp-subagent", "--local", rt.mcpBridge.LocalURL}
	env := []map[string]string{{"name": "YH_SUBAGENT_TOKEN", "value": proc.mcpToken}}
	out = append(out, map[string]any{"name": "yanhuo-subagent", "command": rt.mcpBridge.Command, "args": args, "env": env})
	return out, nil
}

func (rt *Runtime) ensureProcess(ctx context.Context, sess *store.Session) (*sessionProc, error) {
	rt.mu.Lock()
	if proc := rt.procs[sess.ID]; proc != nil && !proc.dead.Load() {
		rt.mu.Unlock()
		return proc, nil
	}
	rt.mu.Unlock()

	rt.startMu.Lock()
	defer rt.startMu.Unlock()
	rt.mu.Lock()
	if proc := rt.procs[sess.ID]; proc != nil && !proc.dead.Load() {
		rt.mu.Unlock()
		return proc, nil
	}
	rt.mu.Unlock()

	cwd, err := validateCwd(sess.Cwd)
	if err != nil {
		return nil, err
	}
	agent, err := rt.findAgent(ctx, sess.ProfileID)
	if err != nil {
		return nil, err
	}
	command := append([]string(nil), agent.ACPCommand...)
	// Resolve the adapter binary through the extended Windows lookup
	// (%USERPROFILE%\.local\bin, npm-global, %APPDATA%\npm, .bun\bin). When the
	// binary cannot be resolved the original name is kept so exec reports its
	// own "not found" error — and test factories still see the raw spec.
	if resolved := supervisor.LookupBinary(command[0]); resolved != "" {
		command[0] = resolved
	}

	// P0-1: the process lifetime is bound to a per-process context derived
	// from the long-lived runtime context, NEVER to the single-RPC ctx. The
	// RPC ctx (tunnel 25s timeout or http request context) is only used for
	// the handshake below; when the RPC returns and its ctx is cancelled, the
	// agent process tree must keep running.
	processCtx, lifecycleCancel := context.WithCancel(rt.ctx)
	client, err := acp.Start(processCtx, acp.Options{Factory: rt.factory, Spec: acp.CommandSpec{Path: command[0], Args: command[1:], Dir: cwd}, StartupTimeoutMs: 30000})
	if err != nil {
		lifecycleCancel()
		return nil, fmt.Errorf("spawn_failed: %w", err)
	}
	proc := &sessionProc{rt: rt, sessionID: sess.ID, agentID: sess.ProfileID, cwd: cwd, client: client, lifecycleCancel: lifecycleCancel, pending: map[string]json.RawMessage{}, eventsDone: make(chan struct{})}
	// closeOnFailure tears down both the client and the lifecycle context when
	// the handshake cannot complete; stderr is appended so timeout/opaque ACP
	// errors (e.g. gemini initialize) remain debuggable.
	closeOnFailure := func(stage string, cause error) error {
		tail := strings.TrimSpace(client.StderrTail())
		proc.resuming.Store(false)
		lifecycleCancel()
		_ = client.Close()
		if tail != "" {
			runes := []rune(tail)
			if len(runes) > 1200 {
				tail = string(runes[len(runes)-1200:])
			}
			return fmt.Errorf("spawn_failed: %s: %v | stderr tail: %s", stage, cause, tail)
		}
		return fmt.Errorf("spawn_failed: %s: %w", stage, cause)
	}
	mcpServers, err := rt.sessionMCPServers(proc)
	if err != nil {
		lifecycleCancel()
		_ = client.Close()
		return nil, fmt.Errorf("spawn_failed: subagent MCP: %w", err)
	}
	go rt.pumpEvents(proc)

	init, err := client.Initialize(ctx)
	if err != nil {
		return nil, closeOnFailure("initialize", err)
	}
	proc.agentName = init.AgentName()
	proc.protocolVersion = init.ProtocolVersion

	resumed := sess.NativeSessionID != ""
	var nativeID string
	if resumed {
		proc.resuming.Store(true)
		loaded, loadErr := client.LoadSessionWithMCP(ctx, sess.NativeSessionID, cwd, mcpServers)
		if loadErr == nil {
			nativeID = loaded.SessionID
			if _, ok := client.InjectEventBarrier(); !ok {
				proc.resuming.Store(false)
			}
		} else {
			var acpErr *acp.Error
			if !errors.As(loadErr, &acpErr) || acpErr.Code != acp.ErrCodeSessionMissing {
				return nil, closeOnFailure("load session", loadErr)
			}
			if _, ok := client.InjectEventBarrier(); !ok {
				proc.resuming.Store(false)
			}
		}
	}
	if nativeID == "" {
		created, err := client.NewSessionWithMCP(ctx, cwd, mcpServers)
		if err != nil {
			return nil, closeOnFailure("new session", err)
		}
		nativeID = created.SessionID
		resumed = false
	}
	if nativeID != sess.NativeSessionID {
		_ = rt.store.UpdateSessionNativeID(ctx, sess.ID, nativeID)
	}
	rt.mu.Lock()
	rt.procs[sess.ID] = proc
	rt.mu.Unlock()
	kind, payload := "session_started", map[string]any{"kind": "session_started", "agentName": proc.agentName, "pid": client.PID(), "protocolVersion": proc.protocolVersion, "cwd": cwd}
	if resumed {
		kind = "session_resumed"
		payload["kind"] = "session_resumed"
	}
	rt.appendEvent(sess.ID, "", kind, payload)
	return proc, nil
}

func randomBlobName() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b) + ".json"
}

func decodeJSONPreserveNumbers(data []byte) (any, error) {
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	return value, nil
}

func approvalPayloadRequestID(root map[string]any) (any, bool) {
	for _, objectKey := range []string{"permission", "raw"} {
		if nested, ok := root[objectKey].(map[string]any); ok {
			if value, exists := nested["requestId"]; exists && value != nil {
				return value, true
			}
		}
	}
	if value, exists := root["requestId"]; exists && value != nil {
		return value, true
	}
	return nil, false
}

// normalizeApprovalEventPayload adds the contract-level approvalId correlation
// field without removing any legacy requestId data. ACP approval ids are the
// canonical JSON encoding of the raw JSON-RPC id; subagent approval ids must
// remain the plain opaque strings understood by the subagent engine.
func (rt *Runtime) normalizeApprovalEventPayload(sessionID, eventType string, payload any) any {
	switch eventType {
	case "permission_request", "permission_resolved", "permission_cancelled":
	default:
		return payload
	}
	data, err := json.Marshal(payload)
	if err != nil {
		return payload
	}
	decoded, err := decodeJSONPreserveNumbers(data)
	if err != nil {
		return payload
	}
	root, ok := decoded.(map[string]any)
	if !ok {
		return payload
	}

	approvalID, _ := root["approvalId"].(string)
	if approvalID == "" {
		rawID, ok := approvalPayloadRequestID(root)
		if !ok {
			return payload
		}
		isSubagent := false
		if rt != nil && rt.store != nil {
			// Approval events are rare, so one session lookup is an acceptable
			// price for keeping the two engine families' incompatible id rules
			// straight without pushing session knowledge into every producer.
			if sess, sessErr := rt.store.GetSession(context.Background(), sessionID); sessErr == nil {
				isSubagent = mobileIsSubagent(sess)
			}
		}
		switch value := rawID.(type) {
		case string:
			if isSubagent {
				approvalID = value
			} else if encoded, marshalErr := json.Marshal(value); marshalErr == nil {
				approvalID = string(encoded)
			}
		case json.Number:
			if isSubagent {
				approvalID = value.String()
			} else if encoded, marshalErr := json.Marshal(value); marshalErr == nil {
				approvalID = string(encoded)
			}
		default:
			// Legacy request ids outside string/number are invalid under the
			// mobile contract; leave the legacy payload untouched rather than
			// inventing a correlation identifier.
			return payload
		}
		if approvalID == "" {
			return payload
		}
		root["approvalId"] = approvalID
	}
	// Mirror the winning identifier into existing compatibility objects. This
	// is additive only: requestId stays in place for old clients and for the
	// underlying agent bridge.
	if nested, ok := root["permission"].(map[string]any); ok {
		nested["approvalId"] = approvalID
	}
	if nested, ok := root["raw"].(map[string]any); ok {
		nested["approvalId"] = approvalID
	}
	return root
}

func (rt *Runtime) appendEvent(sessionID, turnID, eventType string, payload any) {
	// Runtime-generated journal writes are serialized. SQLite is already a
	// single-connection store; this extra ordering keeps last_seq optimistic
	// updates from needlessly colliding when the event pump and RPC workers finish
	// at the same instant.
	rt.journalMu.Lock()
	defer rt.journalMu.Unlock()
	payload = rt.normalizeApprovalEventPayload(sessionID, eventType, payload)
	data, err := json.Marshal(payload)
	if err != nil {
		return
	}
	in := store.AppendEventInput{SessionID: sessionID, TurnID: turnID, EventType: eventType, PayloadJSON: string(data)}
	if len(data) > store.InlinePayloadLimit && rt.blobDir != "" {
		dir := filepath.Join(rt.blobDir, sessionID)
		if os.MkdirAll(dir, 0o700) == nil {
			path := filepath.Join(dir, randomBlobName())
			if os.WriteFile(path, data, 0o600) == nil {
				in.PayloadJSON = ""
				in.LargeBlobPath = path
			}
		}
	}
	for attempt := 0; attempt < 3; attempt++ {
		if _, err := rt.store.AppendJournalEvent(context.Background(), in); err == nil {
			// Live fan-out and notification delivery are intentionally not
			// performed here. Store.AppendJournalEvent invokes the centralized
			// post-commit hook installed by cmd/hostd, which is the single
			// publication path for runtime, subagent and manual journal writes.
			return
		}
		time.Sleep(time.Duration(25*(attempt+1)) * time.Millisecond)
	}
	_, _ = rt.store.AppendJournalEvent(context.Background(), in)
}

func rawKey(raw json.RawMessage) string { return string(raw) }

func (rt *Runtime) pumpEvents(proc *sessionProc) {
	defer close(proc.eventsDone)
	for ev := range proc.client.Events() {
		if acp.IsEventBarrier(ev) {
			acp.CompleteEventBarrier(ev)
			proc.resuming.Store(false)
			continue
		}
		if proc.resuming.Load() {
			continue
		}
		turnID := proc.currentTurnID()
		payload, _ := json.Marshal(ev)
		decoded, _ := decodeJSONPreserveNumbers(payload)
		proc.noteObservedEvent(ev)
		// Register/clear the approval before publishing the journal event so a
		// fast client response can never race the pending-approval table.
		switch ev.Kind {
		case acp.EventPermissionRequest:
			if ev.Permission != nil {
				proc.apprMu.Lock()
				proc.pending[rawKey(ev.Permission.RequestID)] = ev.Permission.RequestID
				proc.apprMu.Unlock()
			}
		case acp.EventServerRequestCancelled:
			proc.apprMu.Lock()
			delete(proc.pending, rawKey(ev.CancelledRequestID))
			proc.apprMu.Unlock()
		}
		rt.appendEvent(proc.sessionID, turnID, string(ev.Kind), decoded)
	}
	proc.dead.Store(true)
	rt.mcpLeases.Delete(proc.mcpToken)
	if proc.lifecycleCancel != nil {
		proc.lifecycleCancel()
	}
	rt.mu.Lock()
	if rt.procs[proc.sessionID] == proc {
		delete(rt.procs, proc.sessionID)
	}
	rt.mu.Unlock()
	if rt.closing.Load() {
		return
	}
	proc.apprMu.Lock()
	pending := proc.pending
	proc.pending = map[string]json.RawMessage{}
	proc.apprMu.Unlock()
	for _, raw := range pending {
		id, _ := decodeJSONPreserveNumbers(raw)
		rt.appendEvent(proc.sessionID, "", "permission_cancelled", map[string]any{"kind": "permission_cancelled", "raw": map[string]any{"requestId": id, "reason": "process_exit"}})
	}
	rt.appendEvent(proc.sessionID, "", "process_exit", map[string]any{"kind": "process_exit", "raw": map[string]any{"pid": proc.client.PID(), "stderrTail": proc.client.StderrTail()}})
}

func (proc *sessionProc) noteObservedEvent(ev acp.NormalizedEvent) {
	proc.obsMu.Lock()
	proc.observedSeq++
	seq := proc.observedSeq
	if ev.Kind == acp.EventCurrentMode {
		proc.lastModeSeq = seq
		proc.lastModeID = ev.ModeID
	}
	if ev.Kind == acp.EventConfigOption {
		proc.lastConfigSeq = seq
		var raw struct {
			ConfigID string `json:"configId"`
			OptionID string `json:"optionId"`
			ID       string `json:"id"`
		}
		_ = json.Unmarshal(ev.Raw, &raw)
		proc.lastConfigID = raw.ConfigID
		if proc.lastConfigID == "" {
			proc.lastConfigID = raw.OptionID
		}
		if proc.lastConfigID == "" {
			proc.lastConfigID = raw.ID
		}
		proc.lastConfigRaw = string(ev.Raw)
	}
	proc.obsMu.Unlock()
}

func (proc *sessionProc) observationCursor() uint64 {
	proc.obsMu.Lock()
	defer proc.obsMu.Unlock()
	return proc.observedSeq
}

func (proc *sessionProc) sawModeSince(seq uint64, modeID string) bool {
	proc.obsMu.Lock()
	defer proc.obsMu.Unlock()
	return proc.lastModeSeq > seq && proc.lastModeID == modeID
}

func (proc *sessionProc) sawConfigSince(seq uint64, optionID string, value any) bool {
	proc.obsMu.Lock()
	defer proc.obsMu.Unlock()
	if proc.lastConfigSeq <= seq || (proc.lastConfigID != "" && proc.lastConfigID != optionID) {
		return false
	}
	if proc.lastConfigID == "" && !strings.Contains(proc.lastConfigRaw, optionID) {
		return false
	}
	encoded, _ := json.Marshal(value)
	return strings.Contains(proc.lastConfigRaw, string(encoded))
}

func waitForObservation(timeout time.Duration, matched func() bool) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if matched() {
			return true
		}
		time.Sleep(10 * time.Millisecond)
	}
	return matched()
}

func (proc *sessionProc) currentTurnID() string {
	proc.turnMu.Lock()
	defer proc.turnMu.Unlock()
	if proc.activeTurn == nil {
		return ""
	}
	return proc.activeTurn.id
}
