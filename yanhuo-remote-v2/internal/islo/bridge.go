package islo

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"strings"
	"sync"
	"time"
)

// JSON-RPC error codes. The Islo-specific code deliberately differs from the
// ACP session-missing code (-32002): a lost mapping or a failed re-read must
// surface as an error and never let the client fall back to a fresh session.
const (
	codeInvalidParams  = -32602
	codeInternal       = -32603
	codeIslo           = -32003
	codeMethodNotFound = -32601
)

// MaxMessageChars is the control plane's limit on one message.
const MaxMessageChars = 20000

var (
	// ErrBusy means the previous turn is still running remotely; a new
	// message would interleave with it.
	ErrBusy = errors.New("islo_busy: Islo 上一轮回复仍在远端运行,请稍候再试")
	// ErrTurnTimedOut means the bridge stopped waiting; the remote turn may
	// still be running and is reconciled before the next message.
	ErrTurnTimedOut = errors.New("islo_timeout: 等待 Islo 回复超时,远端可能仍在运行;稍后可重试或先停止")
	// ErrUnsupported marks ACP capabilities this bridge does not offer.
	ErrUnsupported = errors.New("islo_unsupported")
	// ErrEmptyReply means Islo accepted the message but produced no turn.
	ErrEmptyReply = errors.New("islo_empty: Islo 没有受理或没有回复这条消息")
)

// isActiveStatus reports whether a manager_message status means the turn is
// still working. Anything else is terminal.
func isActiveStatus(status string) bool {
	switch status {
	case "working", "pending", "queued", "running", "in_progress":
		return true
	}
	return false
}

// ---------------------------------------------------------------- wire types

type conversation struct {
	Items    []convItem `json:"items"`
	Composer *struct {
		State  string `json:"state"`
		ItemID string `json:"item_id"`
	} `json:"composer"`
	ManagerRunning bool `json:"manager_running"`
	NeedsUserInput bool `json:"needs_user_input"`
	Version        int  `json:"version"`
}

type convItem struct {
	ID                string  `json:"id"`
	Kind              string  `json:"kind"`
	Status            string  `json:"status"`
	DisplayText       *string `json:"display_text"`
	UserError         *string `json:"user_error"`
	Text              string  `json:"text"`
	TranscriptSummary *struct {
		InputTokens  *int64 `json:"input_tokens"`
		OutputTokens *int64 `json:"output_tokens"`
	} `json:"transcript_summary"`
}

func (c *conversation) working() bool {
	return c.ManagerRunning || (c.Composer != nil && c.Composer.State == "working")
}

func (c *conversation) needsInput() bool {
	return c.NeedsUserInput || (c.Composer != nil && strings.HasPrefix(c.Composer.State, "awaiting_"))
}

// verdict is what one conversation snapshot says about the turn being waited
// on.
type verdict struct {
	boundary int // index of this turn's user item, -1 when not visible yet
	running  bool
	// settled is true once the conversation is idle and holds a manager
	// message after the boundary.
	settled    bool
	text       string
	cancelled  bool
	failed     bool
	errMsg     string
	needsInput bool
	input      int64
	output     int64
}

// judge classifies the turn that follows the user item userItemID — the item
// id the send call returned. Items before that boundary, older answers and
// the user's echo included, are never this turn's output.
func judge(c *conversation, userItemID string) verdict {
	v := verdict{boundary: -1}
	for i := len(c.Items) - 1; i >= 0; i-- {
		it := c.Items[i]
		if it.Kind == "user_message" && it.ID == userItemID {
			v.boundary = i
			break
		}
	}
	v.running = c.working()
	if v.boundary < 0 || v.running {
		return v
	}
	var last convItem
	var parts []string
	for _, it := range c.Items[v.boundary+1:] {
		// The turn ends where the next user message begins; anything after
		// it belongs to that later turn.
		if it.Kind == "user_message" {
			break
		}
		if it.Kind != "manager_message" {
			continue
		}
		v.settled = true
		last = it
		if it.Status == "succeeded" && it.DisplayText != nil && *it.DisplayText != "" {
			parts = append(parts, *it.DisplayText)
		}
		if it.TranscriptSummary != nil {
			if it.TranscriptSummary.InputTokens != nil {
				v.input += *it.TranscriptSummary.InputTokens
			}
			if it.TranscriptSummary.OutputTokens != nil {
				v.output += *it.TranscriptSummary.OutputTokens
			}
		}
	}
	if !v.settled {
		return v
	}
	v.text = strings.Join(parts, "\n\n")
	v.needsInput = c.needsInput()
	switch {
	case last.Status == "succeeded":
	case last.Status == "cancelled" || last.Status == "canceled":
		v.cancelled = true
	default:
		v.failed = true
		if last.UserError != nil && *last.UserError != "" {
			v.errMsg = *last.UserError
		} else {
			v.errMsg = "Islo 回复失败(" + last.Status + ")"
		}
	}
	return v
}

// ------------------------------------------------------------------- bridge

// Bridge is the ACP agent: it speaks JSON-RPC on stdio and turns each ACP
// session into one remote Islo conversation driven through the official CLI.
// Islo's model execution itself is cloud-side. For a project cwd the bridge
// gives that cloud session one scoped MCP endpoint back into the selected
// directory, so file and shell access still happen in the user's workspace.
type Bridge struct {
	Desktop      bool
	ShareFactory WorkspaceShareFactory
	models       []desktopModel
	modelsOnce   sync.Once
	api          Caller
	store        *MappingStore
	out          *jsonWriter
	log          *log.Logger
	cfg          Config

	// TurnTimeout bounds one wait-for-reply. ReconcileWait bounds how long a
	// restart waits for a turn that was still running when hostd stopped.
	// PollMin/PollMax are the bounds of the conversation poll backoff.
	TurnTimeout   time.Duration
	ReconcileWait time.Duration
	PollMin       time.Duration
	PollMax       time.Duration
	// EmptyAfter is how long an idle conversation without any reply ends the
	// turn as reply-less. Zero means 25s.
	EmptyAfter time.Duration

	mu       sync.Mutex
	sessions map[string]*bridgeSession
	handlers sync.WaitGroup

	clientMu      sync.Mutex
	clientSeq     int
	clientPending map[string]chan clientWireResponse
}

func NewBridge(api Caller, store *MappingStore, cfg Config, out io.Writer, logger *log.Logger) *Bridge {
	if logger == nil {
		logger = log.New(io.Discard, "", 0)
	}
	return &Bridge{
		api: api, store: store, out: &jsonWriter{w: out}, log: logger, cfg: cfg,
		TurnTimeout:   15 * time.Minute,
		ReconcileWait: 20 * time.Second,
		PollMin:       time.Second,
		PollMax:       3 * time.Second,
		sessions:      map[string]*bridgeSession{},
		clientPending: map[string]chan clientWireResponse{},
	}
}

// bridgeSession is one session known to this process.
type bridgeSession struct {
	turnMu    sync.Mutex
	cancelMu  sync.Mutex
	cancel    chan struct{} // closed by requestCancel while a turn waits
	workspace *workspaceMCPServer
}

func (b *Bridge) session(id string) *bridgeSession {
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.sessions[id]
	if s == nil {
		s = &bridgeSession{}
		b.sessions[id] = s
	}
	return s
}

func (s *bridgeSession) beginTurn() <-chan struct{} {
	s.cancelMu.Lock()
	defer s.cancelMu.Unlock()
	s.cancel = make(chan struct{})
	return s.cancel
}

func (s *bridgeSession) endTurn() {
	s.cancelMu.Lock()
	s.cancel = nil
	s.cancelMu.Unlock()
}

// requestCancel stops the turn that is currently waiting, if any. A cancel
// with no waiting turn is a no-op.
func (s *bridgeSession) requestCancel() {
	s.cancelMu.Lock()
	defer s.cancelMu.Unlock()
	if s.cancel != nil {
		close(s.cancel)
		s.cancel = nil
	}
}

// Serve reads newline-delimited JSON-RPC frames until stdin closes. Each
// request is handled on its own goroutine so a session/cancel notification
// is still processed while session/prompt is waiting for a reply. stdin EOF
// means the client is gone: ctx is cancelled, which fails every in-flight
// Islo call without creating a duplicate, and Serve then waits for the
// handlers to unwind.
func (b *Bridge) Serve(ctx context.Context, r io.Reader) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64*1024), 64*1024*1024)
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		var f struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
			Result json.RawMessage `json:"result"`
			Error  *rpcError       `json:"error"`
		}
		if err := json.Unmarshal(line, &f); err != nil {
			b.log.Printf("dropped an unparseable frame (%d bytes)", len(line))
			continue
		}
		if f.Method == "" {
			if len(f.ID) > 0 {
				b.resolveClientResponse(string(f.ID), f.Result, f.Error)
			}
			continue
		}
		if len(f.ID) == 0 || string(f.ID) == "null" {
			if f.Method == "session/cancel" {
				go b.handleCancel(f.Params)
			}
			continue
		}
		b.handlers.Add(1)
		go func() {
			defer b.handlers.Done()
			b.dispatch(ctx, f.ID, f.Method, f.Params)
		}()
	}
	scanErr := scanner.Err()
	cancel()
	b.handlers.Wait()
	b.closeWorkspaces()
	return scanErr
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (b *Bridge) reply(id json.RawMessage, result any, err error) {
	frame := map[string]any{"jsonrpc": "2.0", "id": id}
	if err != nil {
		frame["error"] = &rpcError{Code: errorCode(err), Message: err.Error()}
	} else {
		frame["result"] = result
	}
	if writeErr := b.out.write(frame); writeErr != nil && b.log != nil {
		b.log.Printf("stdout closed: %v", writeErr)
	}
}

// paramError is a malformed request; its code is the standard invalid-params.
type paramError struct{ msg string }

func (e *paramError) Error() string { return e.msg }

func param(format string, args ...any) error {
	return &paramError{msg: "bad params: " + fmt.Sprintf(format, args...)}
}

func errorCode(err error) int {
	var apiErr *APIError
	var pErr *paramError
	switch {
	case errors.As(err, &pErr):
		return codeInvalidParams
	case errors.Is(err, ErrUnsupported):
		return -32601
	case errors.As(err, &apiErr), errors.Is(err, ErrBusy), errors.Is(err, ErrTurnTimedOut), errors.Is(err, ErrEmptyReply), errors.Is(err, ErrMappingNotFound), errors.Is(err, ErrFactoryDenied), errors.Is(err, ErrWorkspaceBinding), errors.Is(err, ErrWorkspaceShareDenied):
		return codeIslo
	}
	return codeInternal
}

func (b *Bridge) notify(method string, params any) {
	_ = b.out.write(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
}

type clientWireResponse struct {
	result json.RawMessage
	err    *rpcError
}

func (b *Bridge) resolveClientResponse(key string, result json.RawMessage, rpcErr *rpcError) {
	b.clientMu.Lock()
	ch := b.clientPending[key]
	delete(b.clientPending, key)
	b.clientMu.Unlock()
	if ch != nil {
		ch <- clientWireResponse{result: result, err: rpcErr}
	}
}

// requestClient calls the ACP client and waits for its response. It is used
// only for decisions that must come from the user, never for model traffic.
func (b *Bridge) requestClient(ctx context.Context, method string, params any) (json.RawMessage, error) {
	b.clientMu.Lock()
	b.clientSeq++
	id := fmt.Sprintf("islo-client-%d", b.clientSeq)
	encodedID, _ := json.Marshal(id)
	key := string(encodedID)
	ch := make(chan clientWireResponse, 1)
	b.clientPending[key] = ch
	b.clientMu.Unlock()
	defer func() {
		b.clientMu.Lock()
		delete(b.clientPending, key)
		b.clientMu.Unlock()
	}()

	if err := b.out.write(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params}); err != nil {
		return nil, err
	}
	select {
	case response := <-ch:
		if response.err != nil {
			return nil, errors.New(response.err.Message)
		}
		return response.result, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (b *Bridge) closeWorkspaces() {
	b.mu.Lock()
	sessions := make(map[string]*bridgeSession, len(b.sessions))
	for id, session := range b.sessions {
		sessions[id] = session
	}
	b.mu.Unlock()
	for sessionID, session := range sessions {
		if session.workspace != nil {
			closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			session.workspace.close(closeCtx)
			cancel()
		}
		m, err := b.store.Load(sessionID)
		if err != nil || m.MCPShareID == "" {
			continue
		}
		deleteCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if b.ShareFactory != nil {
			_ = b.ShareFactory.DeleteShare(deleteCtx, m.MCPSandbox, m.MCPShareID)
		}
		cancel()
		m.MCPShareID, m.MCPShareURL, m.MCPShareExpiresAt = "", "", 0
		if err := b.store.Save(m); err != nil {
			b.log.Printf("session %s share cleanup could not be saved: %v", ShortID(sessionID), err)
		}
	}
}

func (b *Bridge) dispatch(ctx context.Context, id json.RawMessage, method string, params json.RawMessage) {
	switch method {
	case "initialize":
		b.reply(id, initializeResult, nil)
	case "session/new":
		b.handleSessionNew(ctx, id, params)
	case "session/load":
		b.handleSessionLoad(ctx, id, params)
	case "session/prompt":
		b.handlePrompt(ctx, id, params)
	case "session/set_config_option":
		b.setDesktopModel(ctx, id, params)
	default:
		b.reply(id, nil, fmt.Errorf("%w: Islo 桥不支持 %s", ErrUnsupported, method))
	}
}

var initializeResult = map[string]any{
	"protocolVersion": 1,
	"agentInfo":       map[string]any{"name": "Islo", "version": "hostd-islo-acp/1"},
	"agentCapabilities": map[string]any{
		"loadSession":        true,
		"promptCapabilities": map[string]any{"image": false, "audio": false, "embeddedContext": false},
	},
	"authMethods": []map[string]any{{"id": "islo-login", "name": "Islo login", "description": "在主机上运行 islo login"}},
}

// jsonWriter serializes frames onto stdout: the only thing ever written there
// is one JSON object per line.
type jsonWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (j *jsonWriter) write(frame any) error {
	encoded, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if _, err := j.w.Write(append(encoded, '\n')); err != nil {
		return err
	}
	if flusher, ok := j.w.(interface{ Flush() error }); ok {
		return flusher.Flush()
	}
	return nil
}

// ------------------------------------------------------------- session ops

func decode(params json.RawMessage, into any) error {
	if len(params) == 0 {
		return nil
	}
	if err := json.Unmarshal(params, into); err != nil {
		return fmt.Errorf("bad params: %v", err)
	}
	return nil
}

func (b *Bridge) handleSessionNew(ctx context.Context, id json.RawMessage, params json.RawMessage) {
	var in struct {
		Cwd        string `json:"cwd"`
		MCPServers []any  `json:"mcpServers"`
	}
	if err := decode(params, &in); err != nil {
		b.reply(id, nil, param("%v", err))
		return
	}
	workspaceRoot, err := workspaceRootForCwd(in.Cwd)
	if err != nil {
		b.reply(id, nil, err)
		return
	}
	// One authenticated read before the session exists, so an expired login
	// or a Factory this account cannot use is reported here instead of
	// after the user has typed a first message.
	if err := b.checkFactory(ctx); err != nil {
		b.reply(id, nil, err)
		return
	}
	m := &Mapping{
		SessionID:     NewSessionID(),
		Factory:       b.cfg.Factory,
		Harness:       b.cfg.Harness,
		Model:         b.cfg.Model,
		ModelProvider: b.cfg.ModelProvider,
		Effort:        b.cfg.Effort,
		NextSeq:       1,
		WorkspaceRoot: workspaceRoot,
	}
	m.CreateKey = StableKey(m.SessionID, "create")
	if err := b.store.Save(m); err != nil {
		b.reply(id, nil, err)
		return
	}
	b.log.Printf("session %s created (factory %s, no remote conversation yet)", ShortID(m.SessionID), m.Factory)
	b.reply(id, b.sessionResult(ctx, m), nil)
}

// ErrFactoryDenied reports that the logged-in account cannot see the
// configured Factory. It is distinct from an authentication failure: the CLI
// is logged in, but the Factory is missing from its list.
var ErrFactoryDenied = errors.New("islo_factory_denied")

// checkFactory tells an expired login (the list call itself fails with an
// auth error), an unreachable API, and a Factory the account has no access
// to apart. The list is only consulted when it parses; an unreadable one is
// left to the create call to reject.
func (b *Bridge) checkFactory(ctx context.Context) error {
	_, body, err := b.api.Call(ctx, "GET", "/factories", nil)
	if err != nil {
		return err
	}
	var factories []struct {
		ID  string `json:"id"`
		Key string `json:"key"`
	}
	if json.Unmarshal(body, &factories) != nil {
		return nil
	}
	for _, f := range factories {
		if f.ID == b.cfg.Factory || f.Key == b.cfg.Factory {
			return nil
		}
	}
	return fmt.Errorf("%w: 当前 Islo 账号看不到 factory「%s」(不存在或无权限),请核对 islo/config.json 的 factory,或运行 islo factory list 查看", ErrFactoryDenied, b.cfg.Factory)
}

func (b *Bridge) handleSessionLoad(ctx context.Context, id json.RawMessage, params json.RawMessage) {
	var in struct {
		SessionID string `json:"sessionId"`
		Cwd       string `json:"cwd"`
	}
	if err := decode(params, &in); err != nil {
		b.reply(id, nil, param("%v", err))
		return
	}
	if in.SessionID == "" {
		b.reply(id, nil, param("sessionId is required"))
		return
	}
	m, err := b.store.Load(in.SessionID)
	if err != nil {
		b.reply(id, nil, err)
		return
	}
	if err := b.checkWorkspaceCwd(m, in.Cwd); err != nil {
		b.reply(id, nil, err)
		return
	}
	// Re-read the original conversation before saying the session is back:
	// a mapping without a live conversation must not look restored.
	conv, err := b.readConversation(ctx, m)
	if err != nil {
		b.reply(id, nil, err)
		return
	}
	if m.InflightSeq != 0 {
		if conv.working() {
			b.log.Printf("session %s: turn %d was still running at restart; waiting", ShortID(m.SessionID), m.InflightSeq)
			settled, err := b.awaitIdle(ctx, m, b.ReconcileWait)
			if err != nil {
				b.reply(id, nil, err)
				return
			}
			if !settled {
				// The inflight record stays: the next prompt reconciles.
				b.reply(id, nil, fmt.Errorf("%w (上一轮在 hostd 重启时仍在远端运行)", ErrBusy))
				return
			}
		}
		if err := b.clearInflight(m); err != nil {
			b.reply(id, nil, err)
			return
		}
	}
	b.log.Printf("session %s loaded (run %s, %d items)", ShortID(m.SessionID), ShortID(m.RunID), len(conv.Items))
	b.reply(id, b.sessionResult(ctx, m), nil)
}

func (b *Bridge) handleCancel(params json.RawMessage) {
	var in struct {
		SessionID string `json:"sessionId"`
	}
	if err := decode(params, &in); err != nil || in.SessionID == "" {
		return
	}
	b.session(in.SessionID).requestCancel()
}

func (b *Bridge) handlePrompt(ctx context.Context, id json.RawMessage, params json.RawMessage) {
	var in struct {
		SessionID string `json:"sessionId"`
		Prompt    []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"prompt"`
	}
	if err := decode(params, &in); err != nil {
		b.reply(id, nil, param("%v", err))
		return
	}
	if in.SessionID == "" {
		b.reply(id, nil, param("sessionId is required"))
		return
	}
	var texts []string
	for _, block := range in.Prompt {
		if block.Type != "text" {
			b.reply(id, nil, fmt.Errorf("%w: Islo 对话只支持文本消息,不支持 %s 类型的内容块", ErrUnsupported, block.Type))
			return
		}
		texts = append(texts, block.Text)
	}
	text := strings.Join(texts, "\n")
	if strings.TrimSpace(text) == "" {
		b.reply(id, nil, param("prompt text is required"))
		return
	}
	if len([]rune(text)) > MaxMessageChars {
		b.reply(id, nil, param("消息超过 Islo 的 %d 字符上限", MaxMessageChars))
		return
	}
	m, err := b.store.Load(in.SessionID)
	if err != nil {
		b.reply(id, nil, err)
		return
	}
	s := b.session(m.SessionID)
	if !s.turnMu.TryLock() {
		b.reply(id, nil, ErrBusy)
		return
	}
	defer s.turnMu.Unlock()
	// A model selection may have completed while this request was waiting.
	if b.Desktop {
		m, err = b.store.Load(in.SessionID)
		if err != nil {
			b.reply(id, nil, err)
			return
		}
	}
	cancel := s.beginTurn()
	defer s.endTurn()

	// A crash or an unconfirmed stop can leave the previous turn running
	// remotely. Never stack a new message on it.
	if m.InflightSeq != 0 {
		if err := b.reconcile(ctx, m); err != nil {
			b.reply(id, nil, err)
			return
		}
	}
	seq := m.NextSeq
	m.NextSeq++
	m.InflightSeq = seq
	if err := b.store.Save(m); err != nil {
		b.reply(id, nil, err)
		return
	}
	key := StableKey(m.SessionID, fmt.Sprintf("turn/%d", seq))
	res, err := b.runTurn(ctx, m, text, key, cancel)
	if b.Desktop && seq == 1 && m.RunID != "" {
		b.notify("session/update", map[string]any{"sessionId": m.SessionID, "update": map[string]any{
			"sessionUpdate": "config_option_update", "configOptions": b.desktopOptions(ctx, m),
		}})
	}
	if err != nil {
		b.reply(id, nil, err)
		return
	}
	// The reply comes first; any remark about how the turn ended follows it.
	if res.text != "" {
		b.chunk(m.SessionID, res.text)
	}
	if res.note != "" {
		b.chunk(m.SessionID, res.note)
	}
	response := map[string]any{
		"stopReason": res.stopReason,
		"_meta": map[string]any{"islo": map[string]any{
			"runId": m.RunID, "turnSeq": seq, "cloudStopConfirmed": res.cloudStopConfirmed,
		}},
	}
	if res.usage != nil && res.usage.any() {
		response["usage"] = map[string]any{
			"inputTokens":       res.usage.input,
			"cachedReadTokens":  res.usage.cached,
			"cachedWriteTokens": res.usage.write,
			"outputTokens":      res.usage.output,
			"granularity":       "turn",
		}
	}
	b.reply(id, response, nil)
}

func (b *Bridge) chunk(sessionID, text string) {
	b.notify("session/update", map[string]any{
		"sessionId": sessionID,
		"update": map[string]any{
			"sessionUpdate": "agent_message_chunk",
			"content":       map[string]any{"type": "text", "text": text},
		},
	})
}

// turnResult is the outcome of one turn, before it is turned into a prompt
// response.
type turnResult struct {
	stopReason string
	// text is the assistant reply. Islo only publishes it with the completed
	// turn, so it always arrives as one chunk.
	text string
	// note is a user-facing remark about how the turn ended.
	note string
	// cloudStopConfirmed is false when the bridge gave up waiting without
	// the API confirming the remote turn was stopped.
	cloudStopConfirmed bool
	usage              *cloudUsageDelta
}

// reconcile waits for a turn left running by an earlier process to go idle.
// It stops the remote turn first when it is still working, because an
// inflight record only survives a cancel or a crash.
func (b *Bridge) reconcile(ctx context.Context, m *Mapping) error {
	conv, err := b.readConversation(ctx, m)
	if err != nil {
		return err
	}
	if conv.working() {
		if err := b.stop(ctx, m); err != nil {
			return fmt.Errorf("%v;停止上一轮失败: %w", ErrBusy, err)
		}
		settled, err := b.awaitIdle(ctx, m, b.ReconcileWait)
		if err != nil {
			return err
		}
		if !settled {
			return ErrBusy
		}
	}
	b.captureUsage(ctx, m, m.UsageSeq)
	return b.clearInflight(m)
}

// runTurn sends one message and waits for the reply of exactly that message.
func (b *Bridge) runTurn(ctx context.Context, m *Mapping, text, key string, cancel <-chan struct{}) (*turnResult, error) {
	usageSinceSeq := b.usageBaseline(ctx, m)
	userItemID, err := b.send(ctx, m, text, key)
	if err != nil {
		return nil, err
	}
	m.InflightUserItem = userItemID
	if err := b.store.Save(m); err != nil {
		return nil, err
	}
	delay := b.PollMin
	quiet := 0
	deadline := time.Now().Add(b.TurnTimeout)
	emptyAfter := b.EmptyAfter
	if emptyAfter <= 0 {
		emptyAfter = 25 * time.Second
	}
	quietSince := time.Now()
	for {
		v, err := b.poll(ctx, m, userItemID)
		if err != nil {
			return nil, err
		}
		if v.settled {
			return b.settledResult(ctx, m, v, usageSinceSeq)
		}
		// The echo can show up before the manager picks the turn up, so an
		// idle conversation is only declared reply-less after a sustained
		// quiet spell, never after a fixed number of reads.
		if v.running {
			quiet, quietSince = 0, time.Now()
		} else {
			quiet++
		}
		if quiet > 0 && time.Since(quietSince) >= emptyAfter {
			if err := b.clearInflight(m); err != nil {
				return nil, err
			}
			return nil, ErrEmptyReply
		}
		// The pause never reaches past the deadline, so the check below is
		// the single place a turn times out.
		pause := min(delay, time.Until(deadline))
		b.wait(ctx, cancel, pause)
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if cancelled(cancel) {
			return b.cancelledResult(ctx, m, usageSinceSeq)
		}
		if !time.Now().Before(deadline) {
			return nil, ErrTurnTimedOut
		}
		delay = min(time.Duration(float64(delay)*1.3), b.PollMax)
	}
}

func cancelled(cancel <-chan struct{}) bool {
	select {
	case <-cancel:
		return true
	default:
		return false
	}
}

func (b *Bridge) wait(ctx context.Context, cancel <-chan struct{}, d time.Duration) {
	if d <= 0 {
		return
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-cancel:
	case <-ctx.Done():
	}
}

// send delivers the message. The first one creates the remote conversation
// and records its run id before anything else happens.
func (b *Bridge) send(ctx context.Context, m *Mapping, text, key string) (string, error) {
	if m.RunID == "" {
		// The control plane requires non-empty `message` text on create. It
		// only seeds the conversation title; it is not stored as a message
		// item and starts no turn.
		create := map[string]any{
			"harness": m.Harness, "model": m.Model, "idempotency_key": m.CreateKey,
			"message": text, "model_provider": nil, "effort": nil,
		}
		if m.ModelProvider != "" {
			create["model_provider"] = m.ModelProvider
		}
		if m.Effort != "" {
			create["effort"] = m.Effort
		}
		body, _ := json.Marshal(create)
		_, resp, err := b.api.Call(ctx, "POST", "/factories/"+m.Factory+"/agent-chats", body)
		if err != nil {
			return "", fmt.Errorf("创建 Islo 对话失败: %w", err)
		}
		var created struct {
			LineRunID string `json:"line_run_id"`
		}
		if err := json.Unmarshal(resp, &created); err != nil || created.LineRunID == "" {
			return "", &APIError{Kind: ErrKindAPI, Message: "创建 Islo 对话的响应里没有 line_run_id"}
		}
		m.RunID = created.LineRunID
		if err := b.store.Save(m); err != nil {
			return "", err
		}
		b.log.Printf("run %s created for session %s", ShortID(m.RunID), ShortID(m.SessionID))
	}
	mcpURL, err := b.ensureWorkspaceMCP(ctx, m)
	if err != nil {
		return "", err
	}
	wireText := text
	if mcpURL != "" {
		wireText = workspaceBindingNotice(m.WorkspaceRoot) + "\n\n" + text
	}
	// Every turn, the first included, is a /messages call: creating the
	// conversation does not start one. A send that fails leaves the turn
	// inflight, because the request may still have been accepted; the next
	// prompt reconciles before it sends.
	message := map[string]any{"text": wireText, "idempotency_key": key}
	if mcpURL != "" {
		message["mcp"] = []map[string]any{{"key": "yanhuo-workspace", "url": mcpURL}}
	}
	body, _ := json.Marshal(message)
	_, resp, err := b.api.Call(ctx, "POST", b.runPath(m)+"/messages", body)
	if err != nil {
		return "", fmt.Errorf("发送消息到 Islo 失败: %w", err)
	}
	var accepted struct {
		Message struct {
			ID string `json:"id"`
		} `json:"message"`
	}
	if err := json.Unmarshal(resp, &accepted); err != nil || accepted.Message.ID == "" {
		return "", &APIError{Kind: ErrKindAPI, Message: "Islo 受理消息的响应里没有消息 ID"}
	}
	return accepted.Message.ID, nil
}

func (b *Bridge) runPath(m *Mapping) string {
	return "/factories/" + m.Factory + "/line-runs/" + m.RunID
}

func (b *Bridge) readConversation(ctx context.Context, m *Mapping) (*conversation, error) {
	if m.RunID == "" {
		return &conversation{}, nil
	}
	var lastErr error
	// A poll is read-only, so a transient failure is retried before it is
	// reported; auth and not-found errors are not retried.
	for attempt := 0; attempt < 3; attempt++ {
		_, resp, err := b.api.Call(ctx, "GET", b.runPath(m)+"/conversation", nil)
		if err == nil {
			var conv conversation
			if err := json.Unmarshal(resp, &conv); err != nil {
				return nil, &APIError{Kind: ErrKindAPI, Message: "Islo 对话内容无法解析"}
			}
			if b.Desktop {
				if tokens := reportedTokens(&conv); tokens != nil {
					m.Tokens = tokens
				}
			}
			return &conv, nil
		}
		lastErr = err
		var apiErr *APIError
		if !errors.As(err, &apiErr) || apiErr.Kind != ErrKindNetwork {
			break
		}
		time.Sleep(time.Duration(attempt+1) * time.Second)
	}
	return nil, fmt.Errorf("读取 Islo 对话失败: %w", lastErr)
}

func (b *Bridge) poll(ctx context.Context, m *Mapping, userItemID string) (verdict, error) {
	conv, err := b.readConversation(ctx, m)
	if err != nil {
		return verdict{}, err
	}
	return judge(conv, userItemID), nil
}

func (b *Bridge) stop(ctx context.Context, m *Mapping) error {
	_, _, err := b.api.Call(ctx, "POST", b.runPath(m)+"/manager-turn/stop", nil)
	return err
}

// awaitIdle polls until the manager stops working. settled is false when the
// wait ran out with the remote turn still running.
func (b *Bridge) awaitIdle(ctx context.Context, m *Mapping, limit time.Duration) (bool, error) {
	deadline := time.NewTimer(limit)
	defer deadline.Stop()
	for {
		conv, err := b.readConversation(ctx, m)
		if err != nil {
			return false, err
		}
		if !conv.working() {
			return true, nil
		}
		select {
		case <-deadline.C:
			return false, nil
		case <-ctx.Done():
			return false, ctx.Err()
		case <-time.After(b.PollMin):
		}
	}
}

func (b *Bridge) settledResult(ctx context.Context, m *Mapping, v verdict, usageSinceSeq int64) (*turnResult, error) {
	usage := b.captureUsage(ctx, m, usageSinceSeq)
	if err := b.clearInflight(m); err != nil {
		return nil, err
	}
	withUsage := func(result *turnResult) *turnResult {
		result.usage = usage
		return result
	}
	switch {
	case v.failed:
		return nil, &APIError{Kind: ErrKindAPI, Status: 200, Message: "Islo 本轮回复失败: " + v.errMsg}
	case v.cancelled:
		// Cancelled from another client, or a stop that arrived late.
		return withUsage(&turnResult{stopReason: "cancelled", note: "Islo 已取消本轮回复。"}), nil
	case v.needsInput:
		return withUsage(&turnResult{stopReason: "end_turn", text: v.text, note: "Islo 在等待你在 Islo 应用中回答它的提问;本客户端暂不支持代答。"}), nil
	case v.text == "":
		return withUsage(&turnResult{stopReason: "end_turn", note: "Islo 完成了本轮,但没有返回文本。"}), nil
	}
	return withUsage(&turnResult{stopReason: "end_turn", text: v.text}), nil
}

// cancelledResult runs after session/cancel. It asks the API to stop the
// remote turn, then waits for the conversation to show it. The stop is only
// confirmed by a cancelled manager message that follows this turn's own user
// message: an idle conversation without it proves nothing — it may be a
// stale snapshot, or the turn may simply have finished on its own — so the
// inflight record stays and the next message reconciles first.
func (b *Bridge) cancelledResult(ctx context.Context, m *Mapping, usageSinceSeq int64) (*turnResult, error) {
	unconfirmed := &turnResult{
		stopReason:         "cancelled",
		cloudStopConfirmed: false,
		note:               "本地已停止等待,但云端尚未确认停止;远端可能仍在运行,发送下一条消息前会先核对。",
	}
	stopErr := b.stop(ctx, m)
	if stopErr != nil {
		b.log.Printf("run %s: stop request failed (%s)", ShortID(m.RunID), errorKind(stopErr))
		return unconfirmed, nil
	}
	v, err := b.awaitTurnEnd(ctx, m, b.ReconcileWait)
	if err != nil {
		return nil, err
	}
	if !v.settled {
		return unconfirmed, nil
	}
	if !v.cancelled {
		// The reply had already reached its own end when the stop landed.
		if v.failed {
			return nil, &APIError{Kind: ErrKindAPI, Status: 200, Message: "Islo 本轮回复失败: " + v.errMsg}
		}
		res, err := b.settledResult(ctx, m, v, usageSinceSeq)
		if res != nil {
			res.note = "停止生效前本轮回复已经完成。"
		}
		return res, err
	}
	usage := b.captureUsage(ctx, m, usageSinceSeq)
	if err := b.clearInflight(m); err != nil {
		return nil, err
	}
	b.log.Printf("run %s: remote stop confirmed for this turn", ShortID(m.RunID))
	return &turnResult{stopReason: "cancelled", cloudStopConfirmed: true, usage: usage}, nil
}

// awaitTurnEnd polls until the inflight turn has a manager message in a
// terminal state, or the wait runs out (settled is false then).
func (b *Bridge) awaitTurnEnd(ctx context.Context, m *Mapping, limit time.Duration) (verdict, error) {
	deadline := time.NewTimer(limit)
	defer deadline.Stop()
	for {
		v, err := b.poll(ctx, m, m.InflightUserItem)
		if err != nil {
			return verdict{}, err
		}
		if v.settled {
			return v, nil
		}
		select {
		case <-deadline.C:
			return v, nil
		case <-ctx.Done():
			return verdict{}, ctx.Err()
		case <-time.After(b.PollMin):
		}
	}
}

// clearInflight ends the inflight turn in the persisted mapping.
func (b *Bridge) clearInflight(m *Mapping) error {
	m.InflightSeq, m.InflightUserItem = 0, ""
	return b.store.Save(m)
}

func errorKind(err error) string {
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		return apiErr.Kind
	}
	return "error"
}
