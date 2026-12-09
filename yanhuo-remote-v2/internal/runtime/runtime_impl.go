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
	"yanhuo-remote-v2/internal/store"
	"yanhuo-remote-v2/internal/supervisor"
)

type AgentLister func(context.Context) []supervisor.AgentStatus

type RuntimeOptions struct {
	BlobDir     string
	Factory     acp.CommandFactory
	AgentLister AgentLister
}

type Runtime struct {
	store       *store.Store
	blobDir     string
	factory     acp.CommandFactory
	agentLister AgentLister

	ctx    context.Context
	cancel context.CancelFunc

	mu        sync.Mutex
	procs     map[string]*sessionProc
	startMu   sync.Mutex
	dedupeMu  sync.Mutex
	journalMu sync.Mutex
	closing   atomic.Bool
}

type sessionProc struct {
	rt              *Runtime
	sessionID       string
	agentID         string
	agentName       string
	protocolVersion int
	cwd             string
	client          *acp.Client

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
	return &Runtime{store: st, blobDir: opts.BlobDir, factory: opts.Factory, agentLister: opts.AgentLister, ctx: ctx, cancel: cancel, procs: map[string]*sessionProc{}}
}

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
				return agent, fmt.Errorf("agent_not_installed")
			}
			return agent, nil
		}
	}
	return supervisor.AgentStatus{}, fmt.Errorf("agent_not_installed")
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
	client, err := acp.Start(ctx, acp.Options{Factory: rt.factory, Spec: acp.CommandSpec{Path: command[0], Args: command[1:], Dir: cwd}, StartupTimeoutMs: 15000})
	if err != nil {
		return nil, fmt.Errorf("spawn_failed: %w", err)
	}
	proc := &sessionProc{rt: rt, sessionID: sess.ID, agentID: sess.ProfileID, cwd: cwd, client: client, pending: map[string]json.RawMessage{}, eventsDone: make(chan struct{})}
	go rt.pumpEvents(proc)

	init, err := client.Initialize(ctx)
	if err != nil {
		_ = client.Close()
		return nil, fmt.Errorf("spawn_failed: initialize: %w", err)
	}
	proc.agentName = init.AgentName()
	proc.protocolVersion = init.ProtocolVersion

	resumed := sess.NativeSessionID != ""
	var nativeID string
	if resumed {
		proc.resuming.Store(true)
		loaded, loadErr := client.LoadSession(ctx, sess.NativeSessionID, cwd)
		if loadErr == nil {
			nativeID = loaded.SessionID
			if _, ok := client.InjectEventBarrier(); !ok {
				proc.resuming.Store(false)
			}
		} else {
			var acpErr *acp.Error
			if !errors.As(loadErr, &acpErr) || acpErr.Code != acp.ErrCodeSessionMissing {
				proc.resuming.Store(false)
				_ = client.Close()
				return nil, fmt.Errorf("spawn_failed: load session: %w", loadErr)
			}
			if _, ok := client.InjectEventBarrier(); !ok {
				proc.resuming.Store(false)
			}
		}
	}
	if nativeID == "" {
		created, err := client.NewSession(ctx, cwd)
		if err != nil {
			proc.resuming.Store(false)
			_ = client.Close()
			return nil, fmt.Errorf("spawn_failed: new session: %w", err)
		}
		nativeID = created.SessionID
		resumed = false
	}
	if nativeID != sess.NativeSessionID {
		_ = rt.store.UpdateSessionNativeID(ctx, sess.ID, nativeID)
	}
	proc.client = client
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

func (rt *Runtime) appendEvent(sessionID, turnID, eventType string, payload any) {
	// Runtime-generated journal writes are serialized. SQLite is already a
	// single-connection store; this extra ordering keeps last_seq optimistic
	// updates from needlessly colliding when the event pump and RPC workers finish
	// at the same instant.
	rt.journalMu.Lock()
	defer rt.journalMu.Unlock()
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
		var decoded any
		_ = json.Unmarshal(payload, &decoded)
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
		var id any
		_ = json.Unmarshal(raw, &id)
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
