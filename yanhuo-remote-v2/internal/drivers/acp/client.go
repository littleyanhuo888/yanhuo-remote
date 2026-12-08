package acp

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"sync"
	"time"
)

// Options configures one agent subprocess and its client.
type Options struct {
	// Factory starts the process. nil means ExecCommandFactory.
	Factory CommandFactory
	// Spec is the agent command: {"claude-agent-acp"}, {"codex-acp"},
	// {"gemini", "--acp"}, {"opencode", "acp"} — acpCatalogue.ts:27-71.
	Spec CommandSpec

	// ProtocolVersion asked for in initialize. The agent answers with what
	// it actually speaks. Zero means DefaultProtocolVersion.
	ProtocolVersion int
	// ClientName/ClientVersion is who initialize says we are; v2 requires
	// both (acpAdapter.ts:119-120).
	ClientName    string
	ClientVersion string

	// StartupTimeoutMs bounds initialize, session/new and session/load.
	// RequestTimeoutMs bounds the control plane (set_config_option,
	// set_mode). session/prompt is never bounded: a turn runs as long as
	// the agent runs. Zero means the ACP defaults (120s / 30s,
	// acpAdapter.ts:225-227).
	StartupTimeoutMs int
	RequestTimeoutMs int
	// CloseGraceMs is how long Close waits after closing stdin before
	// killing the process. Zero means 2000, the reference CLOSE_GRACE_MS
	// (rpcClient.ts:27).
	CloseGraceMs int

	// OnStderr receives the agent's stderr output as it arrives. The
	// client always keeps a bounded tail for error messages either way.
	OnStderr func(chunk string)
}

// Client drives one ACP agent subprocess. The zero value is unusable;
// build one with Start.
type Client struct {
	opts Options

	cmd Command
	rpc *rpcConn

	events *eventQueue

	// configMu serializes the control plane: a mode or config option the
	// agent is still applying must never overlap the next one, so every
	// set_config_option / set_mode round trip holds it for the whole
	// exchange. Reference: enqueueConfigRpc, acpAdapter.ts:799-806.
	configMu sync.Mutex

	stderrMu   sync.Mutex
	stderrTail string

	closeOnce sync.Once
	waitDone  chan struct{}
	waitErr   error
	waitMu    sync.Mutex
}

// Start spawns the agent process and starts the read, stderr and event
// pumps. It does not initialize: call Initialize next.
func Start(ctx context.Context, opts Options) (*Client, error) {
	factory := opts.Factory
	if factory == nil {
		factory = ExecCommandFactory{}
	}
	cmd, err := factory.Start(ctx, opts.Spec)
	if err != nil {
		return nil, fmt.Errorf("acp: start %q: %w", opts.Spec.Path, err)
	}

	client := &Client{
		opts:     opts,
		cmd:      cmd,
		events:   newEventQueue(),
		waitDone: make(chan struct{}),
	}
	client.rpc = newRPCConn(cmd.Stdin(), rpcHandlers{
		onNotification:  client.handleNotification,
		onServerRequest: client.handleServerRequest,
		onBadLine: func(line string) {
			client.appendStderr("unparseable acp frame: " + line + "\n")
		},
		onClose: func(err error) {
			client.events.close()
		},
	})

	go client.rpc.readPump(cmd.Stdout())
	go client.stderrPump(cmd.Stderr())
	go client.waitPump()
	return client, nil
}

func (c *Client) waitPump() {
	err := c.cmd.Wait()
	c.waitMu.Lock()
	c.waitErr = err
	c.waitMu.Unlock()
	close(c.waitDone)
}

func (c *Client) stderrPump(stderr io.Reader) {
	buf := make([]byte, 32*1024)
	for {
		n, err := stderr.Read(buf)
		if n > 0 {
			chunk := string(buf[:n])
			c.appendStderr(chunk)
			if c.opts.OnStderr != nil {
				c.opts.OnStderr(chunk)
			}
		}
		if err != nil {
			return
		}
	}
}

// appendStderr keeps the bounded tail the reference adapter keeps for
// error messages: STDERR_TAIL_CHARS 4000, acpAdapter.ts:228.
func (c *Client) appendStderr(chunk string) {
	const tailChars = 4000
	c.stderrMu.Lock()
	c.stderrTail = (c.stderrTail + chunk)
	if len(c.stderrTail) > tailChars {
		c.stderrTail = c.stderrTail[len(c.stderrTail)-tailChars:]
	}
	c.stderrMu.Unlock()
}

// StderrTail is the last 4000 chars of agent stderr.
func (c *Client) StderrTail() string {
	c.stderrMu.Lock()
	defer c.stderrMu.Unlock()
	return c.stderrTail
}

// PID of the agent process, or 0.
func (c *Client) PID() int { return c.cmd.PID() }

// Events returns the channel every agent message is normalized into. It
// closes when the agent's stdout closes. Events are buffered unboundedly
// inside the client, so a slow consumer never blocks the read pump —
// memory is the trade-off, which a skeleton accepts.
func (c *Client) Events() <-chan NormalizedEvent { return c.events.out }

func (c *Client) startupTimeout() time.Duration {
	if c.opts.StartupTimeoutMs > 0 {
		return time.Duration(c.opts.StartupTimeoutMs) * time.Millisecond
	}
	return time.Duration(DefaultStartupTimeoutMs) * time.Millisecond
}

func (c *Client) requestTimeout() time.Duration {
	if c.opts.RequestTimeoutMs > 0 {
		return time.Duration(c.opts.RequestTimeoutMs) * time.Millisecond
	}
	return time.Duration(DefaultRequestTimeoutMs) * time.Millisecond
}

// Initialize runs the version negotiation. The params are the v1/v2
// tolerant union the reference adapter sends: v2 requires `info` and
// renamed clientCapabilities to capabilities, so both names go out and one
// request serves either side of the bump. fs and terminal stay false so
// the agent falls back to its own tools, which run headless in the
// workspace. Reference: acpAdapter.ts:1095-1113.
func (c *Client) Initialize(ctx context.Context) (*InitializeResult, error) {
	protocolVersion := c.opts.ProtocolVersion
	if protocolVersion == 0 {
		protocolVersion = DefaultProtocolVersion
	}
	name := c.opts.ClientName
	if name == "" {
		name = "yanhuo-remote"
	}
	version := c.opts.ClientVersion
	if version == "" {
		version = "0.1.0"
	}
	capabilities := ClientCapabilities{
		FS:       FSCapabilities{ReadTextFile: false, WriteTextFile: false},
		Terminal: false,
	}
	params := InitializeParams{
		ProtocolVersion:    protocolVersion,
		Info:               ClientInfo{Name: name, Version: version},
		Capabilities:       map[string]any{},
		ClientCapabilities: capabilities,
	}

	ctx, cancel := context.WithTimeout(ctx, c.startupTimeout())
	defer cancel()
	raw, err := c.rpc.request(ctx, MethodInitialize, params)
	if err != nil {
		return nil, err
	}
	result := &InitializeResult{}
	if err := json.Unmarshal(raw, result); err != nil {
		return nil, fmt.Errorf("initialize: unreadable response: %w", err)
	}
	result.Raw = raw
	return result, nil
}

// NewSession opens a fresh session and returns its id. Params are
// `{cwd, mcpServers: []}` at every reference call site.
// Reference: acpAdapter.ts:573-577, 1187-1191.
func (c *Client) NewSession(ctx context.Context, cwd string) (*SessionNewResult, error) {
	params := SessionNewParams{Cwd: cwd, MCPServers: []any{}}
	ctx, cancel := context.WithTimeout(ctx, c.startupTimeout())
	defer cancel()
	raw, err := c.rpc.request(ctx, MethodSessionNew, params)
	if err != nil {
		return nil, err
	}
	result := &SessionNewResult{}
	if err := json.Unmarshal(raw, result); err != nil {
		return nil, fmt.Errorf("session/new: unreadable response: %w", err)
	}
	result.Raw = raw
	return result, nil
}

// LoadSession reopens an earlier session. The agent replays history as
// session/update notifications and then answers null
// (acpAdapter.ts:1194-1198), so a null result is success here. A
// session-missing error is returned as-is; the caller decides whether to
// fall back to NewSession — SessionMissing classifies it.
// Reference: acpAdapter.ts:1142-1176.
func (c *Client) LoadSession(ctx context.Context, sessionID, cwd string) (*SessionNewResult, error) {
	params := SessionLoadParams{SessionID: sessionID, Cwd: cwd, MCPServers: []any{}}
	ctx, cancel := context.WithTimeout(ctx, c.startupTimeout())
	defer cancel()
	raw, err := c.rpc.request(ctx, MethodSessionLoad, params)
	if err != nil {
		return nil, err
	}
	result := &SessionNewResult{}
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, result); err != nil {
			return nil, fmt.Errorf("session/load: unreadable response: %w", err)
		}
		result.Raw = raw
	}
	if result.SessionID == "" {
		result.SessionID = sessionID
	}
	return result, nil
}

// Prompt runs one turn: one session/prompt round trip. It has no timeout
// of its own — the reference adapter awaits the response for as long as
// the agent runs (acpAdapter.ts:1291, no timeout argument) — so cancel it
// through the ctx or with Cancel.
func (c *Client) Prompt(ctx context.Context, sessionID string, content []ContentBlock) (*PromptResult, error) {
	params := PromptParams{SessionID: sessionID, Prompt: content}
	raw, err := c.rpc.request(ctx, MethodSessionPrompt, params)
	if err != nil {
		return nil, err
	}
	result := &PromptResult{}
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, result); err != nil {
			return nil, fmt.Errorf("session/prompt: unreadable response: %w", err)
		}
		result.Raw = raw
	}
	return result, nil
}

// Cancel interrupts the running turn. It is a notification, not a
// request: fire-and-forget, `{sessionId}`.
// Reference: acpAdapter.ts:663.
func (c *Client) Cancel(sessionID string) error {
	return c.rpc.notify(MethodSessionCancel, map[string]any{"sessionId": sessionID})
}

// RespondPermission answers a pending session/request_permission with the
// option the user picked: `{outcome: {outcome: "selected", optionId}}`.
// Reference: acpAdapter.ts:2606-2610.
func (c *Client) RespondPermission(requestID json.RawMessage, optionID string) error {
	return c.rpc.respond(requestID, SelectedOutcome(optionID))
}

// CancelPermission answers a pending session/request_permission with a
// cancellation: `{outcome: {outcome: "cancelled"}}`.
// Reference: acpAdapter.ts:2622-2624.
func (c *Client) CancelPermission(requestID json.RawMessage) error {
	return c.rpc.respond(requestID, CancelledOutcome())
}

// SetConfigOption changes one config option (a model, a mode in v2, a
// boolean toggle) through session/set_config_option. Control-plane RPCs
// are serialized: concurrent callers queue behind the round trip in
// flight, because an agent may misapply overlapping changes.
// Reference: acpAdapter.ts:815-880 for the params, 792-806 for the chain.
func (c *Client) SetConfigOption(ctx context.Context, sessionID, configID string, value any) error {
	params := SetConfigOptionParams{SessionID: sessionID, ConfigID: configID, Value: value}

	c.configMu.Lock()
	defer c.configMu.Unlock()

	ctx, cancel := context.WithTimeout(ctx, c.requestTimeout())
	defer cancel()
	// The response carries the post-change configOptions; the skeleton
	// leaves their interpretation to the session events and only surfaces
	// transport failures.
	_, err := c.rpc.request(ctx, MethodSessionSetConfigOpt, params)
	return err
}

// SetMode switches the session mode through v1's session/set_mode, which
// v2 dropped outright — a v2 mode is a config option and goes through
// SetConfigOption instead. Same serialization as SetConfigOption.
// Reference: acpAdapter.ts:740-761.
func (c *Client) SetMode(ctx context.Context, sessionID, modeID string) error {
	params := SetModeParams{SessionID: sessionID, ModeID: modeID}

	c.configMu.Lock()
	defer c.configMu.Unlock()

	ctx, cancel := context.WithTimeout(ctx, c.requestTimeout())
	defer cancel()
	_, err := c.rpc.request(ctx, MethodSessionSetMode, params)
	return err
}

func (c *Client) handleNotification(method string, params json.RawMessage) {
	event, ok := normalizeNotification(method, params)
	if !ok {
		return
	}
	c.events.push(event)
}

func (c *Client) handleServerRequest(id json.RawMessage, method string, params json.RawMessage) {
	if method != MethodSessionRequestPermission {
		// Anything else — fs, terminal, elicitation — this client did not
		// advertise, so the answer is method-not-found.
		// Reference: acpAdapter.ts:2404-2413.
		_ = c.rpc.respondError(id, ErrCodeMethodNotFound, "unsupported: "+method)
		return
	}
	event, err := normalizePermissionRequest(id, params)
	if err != nil {
		// Reference: acpAdapter.ts:2417-2425.
		_ = c.rpc.respondError(id, ErrCodeInvalidParams, "invalid permission request")
		return
	}
	c.events.push(event)
}

// Close ends the session: stdin closes first — agents quit on stdin EOF —
// then after the grace window the process is killed.
// Reference: rpcClient.ts:127-142.
func (c *Client) Close() error {
	var closeErr error
	c.closeOnce.Do(func() {
		_ = c.cmd.Stdin().Close()
		grace := c.opts.CloseGraceMs
		if grace <= 0 {
			grace = 2000
		}
		select {
		case <-c.waitDone:
		case <-time.After(time.Duration(grace) * time.Millisecond):
			_ = c.cmd.Kill()
			<-c.waitDone
		}
		c.waitMu.Lock()
		closeErr = c.waitErr
		c.waitMu.Unlock()
	})
	return closeErr
}

// eventQueue is an unbounded buffer between the read pump and the
// consumer's channel so a slow consumer can never stall frame parsing.
type eventQueue struct {
	mu     sync.Mutex
	cond   *sync.Cond
	queue  []NormalizedEvent
	closed bool
	out    chan NormalizedEvent
}

func newEventQueue() *eventQueue {
	q := &eventQueue{out: make(chan NormalizedEvent)}
	q.cond = sync.NewCond(&q.mu)
	go q.forward()
	return q
}

func (q *eventQueue) push(event NormalizedEvent) {
	q.mu.Lock()
	if !q.closed {
		q.queue = append(q.queue, event)
		q.cond.Signal()
	}
	q.mu.Unlock()
}

func (q *eventQueue) close() {
	q.mu.Lock()
	q.closed = true
	q.cond.Signal()
	q.mu.Unlock()
}

func (q *eventQueue) forward() {
	for {
		q.mu.Lock()
		for len(q.queue) == 0 && !q.closed {
			q.cond.Wait()
		}
		if len(q.queue) == 0 && q.closed {
			q.mu.Unlock()
			close(q.out)
			return
		}
		event := q.queue[0]
		q.queue = q.queue[1:]
		q.mu.Unlock()
		q.out <- event
	}
}
