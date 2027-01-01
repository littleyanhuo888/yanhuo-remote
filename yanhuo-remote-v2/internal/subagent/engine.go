package subagent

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
	"time"

	"yanhuo-remote-v2/internal/providers"
	"yanhuo-remote-v2/internal/store"
)

const ProfilePrefix = "subagent:"

type Engine struct {
	store     *store.Store
	providers *providers.Manager
	blobDir   string

	mu        sync.Mutex
	runs      map[string]*runState
	approvals map[string]pendingApproval
}

// pendingApproval binds one outstanding approval request to the session and
// turn it belongs to, so a response can never be applied across sessions.
type pendingApproval struct {
	sessionID string
	turnID    string
	ch        chan approvalDecision
}

type RunResult struct {
	SessionID    string `json:"sessionId"`
	RoleID       string `json:"roleId"`
	Model        string `json:"model"`
	Status       string `json:"status"`
	Output       string `json:"output"`
	InputTokens  int64  `json:"inputTokens"`
	OutputTokens int64  `json:"outputTokens"`
	Error        string `json:"error,omitempty"`
}

type runState struct {
	cancel context.CancelFunc
	done   chan struct{}
	result RunResult
}

type approvalDecision struct {
	Approved bool
	OptionID string
}

func NewEngine(st *store.Store, pm *providers.Manager, blobDir string) *Engine {
	return &Engine{store: st, providers: pm, blobDir: blobDir, runs: map[string]*runState{}, approvals: map[string]pendingApproval{}}
}

// approvalKey namespaces approval request ids by session so a response
// addressed to session A can never resolve an approval pending in session B.
func approvalKey(sessionID, requestID string) string {
	return sessionID + "\x00" + requestID
}

// subagentRunTimeout caps one subagent execution so a stalled stream cannot
// pin the session forever. YH_SUBAGENT_RUN_TIMEOUT overrides the 5-minute
// default (aligned with the desktop MCP runtime).
func subagentRunTimeout() time.Duration {
	if raw := os.Getenv("YH_SUBAGENT_RUN_TIMEOUT"); raw != "" {
		if parsed, err := time.ParseDuration(raw); err == nil && parsed > 0 {
			return parsed
		}
	}
	return 5 * time.Minute
}

func randomID() string {
	buf := make([]byte, 12)
	_, _ = rand.Read(buf)
	return hex.EncodeToString(buf)
}

func (e *Engine) ResolveModel(ctx context.Context, role *store.SubagentRole, override string) (string, error) {
	if override != "" {
		if err := e.providers.ValidateUsableModelRef(override); err != nil {
			return "", err
		}
		return override, nil
	}
	if role.DefaultModel != "" {
		return role.DefaultModel, nil
	}
	if fallback, err := e.store.GetMeta(ctx, store.MetaKeySubagentFallbackModel); err == nil && fallback != "" {
		return fallback, nil
	}
	if first := e.providers.FirstKeyedDefaultModel(); first != "" {
		return first, nil
	}
	return "", errors.New("bad_params: no subagent model configured; set a role default model or fallback model")
}

// ValidateModelOverride rejects an explicitly requested model that cannot
// run: unknown or disabled provider, missing API key, or a model outside the
// provider's catalog. Shared by the new-session and resume paths.
func (e *Engine) ValidateModelOverride(ref string) error {
	return e.providers.ValidateUsableModelRef(ref)
}

func (e *Engine) CreateSession(ctx context.Context, roleID, cwd, title, parentSessionID, modelOverride string) (*store.Session, error) {
	role, err := e.store.GetSubagentRole(ctx, roleID)
	if err != nil {
		if err == store.ErrSubagentRoleNotFound {
			return nil, errors.New("subagent_role_not_found")
		}
		return nil, err
	}
	if !role.Enabled {
		return nil, errors.New("bad_params: subagent role is disabled")
	}
	if cwd == "" && parentSessionID != "" {
		if parent, err := e.store.GetSession(ctx, parentSessionID); err == nil {
			cwd = parent.Cwd
		}
	}
	if cwd == "" {
		// P1-8:UI 允许留空 cwd,空值回落宿主家目录(与 validateCwd 语义一致)。
		home, homeErr := os.UserHomeDir()
		if homeErr != nil || home == "" {
			return nil, errors.New("bad_params: cwd is required")
		}
		cwd = home
	}
	if info, err := os.Stat(cwd); err != nil || !info.IsDir() {
		return nil, errors.New("bad_params: cwd is not an existing directory")
	}
	model, err := e.ResolveModel(ctx, role, modelOverride)
	if err != nil {
		return nil, err
	}
	workspaceID, err := e.store.EnsureWorkspace(ctx, cwd)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(title) == "" {
		title = role.Name + " 子代理"
	}
	sess, err := e.store.CreateSession(ctx, store.CreateSessionInput{
		WorkspaceID:     workspaceID,
		ProfileID:       ProfilePrefix + role.ID,
		Title:           title,
		ActiveModel:     model,
		ActiveEffort:    role.DefaultEffort,
		ParentSessionID: parentSessionID,
		SubagentRoleID:  role.ID,
	})
	if err != nil {
		return nil, err
	}
	e.appendEvent(sess.ID, "", "session_started", map[string]any{"kind": "session_started", "agentName": role.Name, "roleId": role.ID, "model": model, "cwd": cwd, "raw": map[string]any{"subagent": true, "roleId": role.ID, "model": model}})
	if parentSessionID != "" {
		e.appendParentNotice(parentSessionID, sess.ID, role.ID, model, title, "started")
	}
	return sess, nil
}

func (e *Engine) appendParentNotice(parentID, childID, roleID, model, title, status string) {
	verb := map[string]string{"started": "已启动", "completed": "已完成", "failed": "失败", "cancelled": "已取消"}[status]
	if verb == "" {
		verb = status
	}
	text := fmt.Sprintf("[子代理 %s · %s] %s：%s", roleID, model, verb, title)
	e.appendEvent(parentID, "", "notice", map[string]any{"kind": "notice", "text": text, "raw": map[string]any{"level": "info", "text": text, "subagentSessionId": childID, "roleId": roleID, "model": model, "status": status}})
}

func (e *Engine) appendEvent(sessionID, turnID, eventType string, payload any) {
	data, err := json.Marshal(payload)
	if err != nil {
		return
	}
	in := store.AppendEventInput{SessionID: sessionID, TurnID: turnID, EventType: eventType, PayloadJSON: string(data)}
	if len(data) > store.InlinePayloadLimit && e.blobDir != "" {
		dir := filepath.Join(e.blobDir, sessionID)
		if os.MkdirAll(dir, 0o700) == nil {
			path := filepath.Join(dir, randomID()+".json")
			if os.WriteFile(path, data, 0o600) == nil {
				in.PayloadJSON = ""
				in.LargeBlobPath = path
			}
		}
	}
	_, _ = e.store.AppendJournalEvent(context.Background(), in)
}

func (e *Engine) Prompt(ctx context.Context, sessionID, text string) error {
	if strings.TrimSpace(text) == "" {
		return errors.New("bad_params: prompt is required")
	}
	sess, err := e.store.GetSession(ctx, sessionID)
	if err != nil {
		return errors.New("session_not_found")
	}
	if !strings.HasPrefix(sess.ProfileID, ProfilePrefix) {
		return errors.New("bad_params: session is not a subagent session")
	}
	e.mu.Lock()
	if existing, exists := e.runs[sessionID]; exists {
		select {
		case <-existing.done:
			// Terminal states are retained briefly for late Wait callers. A new
			// prompt may replace that completed state immediately; only a truly
			// active run blocks the next turn.
		default:
			e.mu.Unlock()
			return errors.New("turn_already_running")
		}
	}
	runCtx, cancel := context.WithTimeout(context.Background(), subagentRunTimeout())
	state := &runState{cancel: cancel, done: make(chan struct{})}
	e.runs[sessionID] = state
	e.mu.Unlock()
	go func() {
		defer close(state.done)
		defer cancel()
		state.result = e.execute(runCtx, sess, text)
		e.mu.Lock()
		if e.runs[sessionID] == state {
			time.AfterFunc(finishedRunRetainWindow, func() {
				e.mu.Lock()
				if e.runs[sessionID] == state {
					select {
					case <-state.done:
						delete(e.runs, sessionID)
					default:
					}
				}
				e.mu.Unlock()
			})
		}
		e.mu.Unlock()
	}()
	return nil
}

var ErrNotRunning = errors.New("subagent_not_running")

// finishedRunRetainWindow keeps a terminal result observable long enough for
// a waiter that was spawned just before cancellation but first scheduled just
// after the run finished. Without this grace window Wait can confuse a
// completed run with a never-started one. The entry is time-bounded rather
// than permanent, so large outputs cannot accumulate across idle sessions.
const finishedRunRetainWindow = 30 * time.Second

// interruptStatus maps a dead run context onto the turn outcome: the timeout
// watchdog is a failure, an explicit Cancel is a cancellation.
func interruptStatus(ctx context.Context) (string, string) {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return store.TurnStatusFailed, "timeout"
	}
	return store.TurnStatusCancelled, "cancelled"
}

func (e *Engine) Wait(ctx context.Context, sessionID string) (*RunResult, error) {
	e.mu.Lock()
	state := e.runs[sessionID]
	e.mu.Unlock()
	if state == nil {
		return nil, ErrNotRunning
	}
	select {
	case <-state.done:
		result := state.result
		return &result, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (e *Engine) PromptAndWait(ctx context.Context, sessionID, text string) (*RunResult, error) {
	if err := e.Prompt(ctx, sessionID, text); err != nil {
		return nil, err
	}
	return e.Wait(ctx, sessionID)
}

func (e *Engine) Cancel(sessionID string) error {
	e.mu.Lock()
	state := e.runs[sessionID]
	e.mu.Unlock()
	if state == nil {
		return errors.New("turn_not_running")
	}
	state.cancel()
	return nil
}

func (e *Engine) RespondApproval(sessionID string, requestID any, optionID string) error {
	key := approvalKey(sessionID, fmt.Sprint(requestID))
	// Atomically claim the approval before sending the decision: the delete
	// inside the lock makes a duplicate or cross-session response a
	// straightforward approval_not_found instead of a double journal write.
	e.mu.Lock()
	pending, ok := e.approvals[key]
	if ok {
		delete(e.approvals, key)
	}
	e.mu.Unlock()
	if !ok {
		return errors.New("approval_not_found")
	}
	approved := optionID == "allow" || optionID == "allow_once" || optionID == "approve" || strings.HasPrefix(optionID, "allow")
	select {
	case pending.ch <- approvalDecision{Approved: approved, OptionID: optionID}:
	default:
	}
	e.appendEvent(sessionID, pending.turnID, "permission_resolved", map[string]any{"kind": "permission_resolved", "approvalId": requestID, "raw": map[string]any{"requestId": requestID, "optionId": optionID}})
	return nil
}

type streamWriter struct {
	engine    *Engine
	sessionID string
	turnID    string
	mu        sync.Mutex
	textAt    time.Time
	thinkAt   time.Time
	textBuf   strings.Builder
	thinkBuf  strings.Builder
	textMsg   string
	thinkMsg  string
}

func newStreamWriter(e *Engine, sessionID, turnID string, step int) *streamWriter {
	return &streamWriter{engine: e, sessionID: sessionID, turnID: turnID, textMsg: fmt.Sprintf("%s-%d-message", turnID, step), thinkMsg: fmt.Sprintf("%s-%d-thought", turnID, step)}
}

func (w *streamWriter) write(delta providers.StreamDelta) {
	w.mu.Lock()
	defer w.mu.Unlock()
	now := time.Now()
	if delta.Text != "" {
		w.textBuf.WriteString(delta.Text)
		if now.Sub(w.textAt) >= 33*time.Millisecond {
			w.flushTextLocked()
			w.textAt = now
		}
	}
	if delta.Reasoning != "" {
		w.thinkBuf.WriteString(delta.Reasoning)
		if now.Sub(w.thinkAt) >= 33*time.Millisecond {
			w.flushThoughtLocked()
			w.thinkAt = now
		}
	}
}

func (w *streamWriter) flush() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.flushTextLocked()
	w.flushThoughtLocked()
}

func (w *streamWriter) flushTextLocked() {
	if w.textBuf.Len() == 0 {
		return
	}
	text := w.textBuf.String()
	w.textBuf.Reset()
	w.engine.appendEvent(w.sessionID, w.turnID, "agent_message_chunk", map[string]any{"kind": "agent_message_chunk", "messageId": w.textMsg, "text": text, "raw": map[string]any{"content": map[string]any{"type": "text", "text": text}}})
}

func (w *streamWriter) flushThoughtLocked() {
	if w.thinkBuf.Len() == 0 {
		return
	}
	text := w.thinkBuf.String()
	w.thinkBuf.Reset()
	w.engine.appendEvent(w.sessionID, w.turnID, "agent_thought_chunk", map[string]any{"kind": "agent_thought_chunk", "messageId": w.thinkMsg, "text": text, "raw": map[string]any{"content": map[string]any{"type": "text", "text": text}}})
}

func (e *Engine) execute(ctx context.Context, sess *store.Session, prompt string) (result RunResult) {
	result = RunResult{SessionID: sess.ID, RoleID: sess.SubagentRoleID, Model: sess.ActiveModel, Status: store.TurnStatusFailed}
	if ctx.Err() != nil {
		result.Status, result.Error = interruptStatus(ctx)
		return result
	}
	role, err := e.store.GetSubagentRole(ctx, sess.SubagentRoleID)
	if err != nil {
		if ctx.Err() != nil {
			result.Status, result.Error = interruptStatus(ctx)
		} else {
			result.Error = err.Error()
		}
		return result
	}
	turn, err := e.store.StartTurn(ctx, store.StartTurnInput{SessionID: sess.ID, UserPromptSummary: summarizePrompt(prompt)})
	if err != nil {
		if ctx.Err() != nil {
			result.Status, result.Error = interruptStatus(ctx)
		} else {
			result.Error = err.Error()
		}
		return result
	}
	e.appendEvent(sess.ID, turn.ID, "user_prompt", map[string]any{"kind": "user_prompt", "text": prompt})
	status, stopReason := store.TurnStatusCompleted, ""
	output := ""
	var inputTokens, outputTokens int64
	defer func() {
		_ = e.store.FinishTurn(context.Background(), turn.ID, store.FinishTurnInput{Status: status, StopReason: stopReason, InputTokens: &inputTokens, OutputTokens: &outputTokens})
		eventType := "turn_completed"
		if status == store.TurnStatusFailed {
			eventType = "turn_failed"
		} else if status == store.TurnStatusCancelled {
			eventType = "turn_cancelled"
		}
		e.appendEvent(sess.ID, turn.ID, eventType, map[string]any{"kind": eventType, "raw": map[string]any{"stopReason": stopReason}})
		result.Status = status
		result.Output = output
		result.InputTokens = inputTokens
		result.OutputTokens = outputTokens
		result.Error = stopReason
		if sess.ParentSessionID != "" {
			noticeStatus := "completed"
			if status == store.TurnStatusFailed {
				noticeStatus = "failed"
			} else if status == store.TurnStatusCancelled {
				noticeStatus = "cancelled"
			}
			e.appendParentNotice(sess.ParentSessionID, sess.ID, sess.SubagentRoleID, sess.ActiveModel, sess.Title, noticeStatus)
		}
	}()

	providerID, modelID, err := providers.ParseModelRef(sess.ActiveModel)
	if err != nil {
		status, stopReason = store.TurnStatusFailed, err.Error()
		return result
	}
	toolbox, err := newToolbox(sess.Cwd, role.ToolPolicy, role.AllowedTools, func(ctx context.Context, command, reason string) (bool, error) {
		return e.requestApproval(ctx, sess.ID, turn.ID, command, reason)
	})
	if err != nil {
		status, stopReason = store.TurnStatusFailed, err.Error()
		return result
	}
	messages := []providers.Message{{Role: "system", Content: role.SystemPrompt + "\n\n工作区根目录：" + sess.Cwd + "\n所有文件操作必须限制在该目录内。"}}
	messages = append(messages, e.conversationHistory(ctx, sess.ID, turn.ID)...)
	messages = append(messages, providers.Message{Role: "user", Content: prompt})
	tools := toolSchemas(role.AllowedTools)
	maxSteps := role.MaxSteps
	if maxSteps <= 0 {
		maxSteps = 20
	}
	finalText := strings.Builder{}
	for step := 1; step <= maxSteps; step++ {
		if ctx.Err() != nil {
			status, stopReason = interruptStatus(ctx)
			return result
		}
		writer := newStreamWriter(e, sess.ID, turn.ID, step)
		stepResult, err := e.providers.StreamStep(ctx, providers.StepRequest{
			ProviderID: providerID,
			Model:      modelID,
			Messages:   messages,
			Tools:      tools,
			Effort:     sess.ActiveEffort,
			MaxTokens:  8192,
		}, writer.write)
		writer.flush()
		if err != nil {
			if ctx.Err() != nil {
				status, stopReason = interruptStatus(ctx)
			} else {
				status, stopReason = store.TurnStatusFailed, err.Error()
			}
			return result
		}
		inputTokens += stepResult.InputTokens
		outputTokens += stepResult.OutputTokens
		e.appendEvent(sess.ID, turn.ID, "usage_update", map[string]any{"kind": "usage_update", "usage": map[string]any{"used": inputTokens + outputTokens, "size": 0}, "raw": map[string]any{"inputTokens": inputTokens, "outputTokens": outputTokens}})
		messages = append(messages, providers.Message{Role: "assistant", Content: stepResult.Text, ToolCalls: stepResult.ToolCalls, Thinking: stepResult.Reasoning, ThinkingSignature: stepResult.ThinkingSignature})
		if len(stepResult.ToolCalls) == 0 {
			finalText.WriteString(stepResult.Text)
			output = stepResult.Text
			return result
		}
		if stepResult.Text != "" {
			finalText.WriteString(stepResult.Text)
			finalText.WriteString("\n")
		}
		for _, call := range stepResult.ToolCalls {
			if ctx.Err() != nil {
				status, stopReason = interruptStatus(ctx)
				return result
			}
			title := toolTitleWithArgs(call)
			rawInput, _ := json.Marshal(map[string]any{"name": call.Name, "arguments": json.RawMessage(validJSON(call.ArgumentsJSON))})
			e.appendEvent(sess.ID, turn.ID, "tool_call", map[string]any{"kind": "tool_call", "toolCall": map[string]any{"toolCallId": call.ID, "title": title, "name": call.Name, "kind": "execute", "status": "in_progress", "rawInput": json.RawMessage(rawInput)}})
			toolOutput, toolErr := toolbox.call(ctx, call)
			callStatus := "completed"
			if toolErr != nil {
				callStatus = "failed"
				if toolOutput != "" {
					toolOutput += "\n"
				}
				toolOutput += "ERROR: " + toolErr.Error()
			}
			// rawOutput is plain text (JSON-encoded string), never a
			// {"output","error"} wrapper object: the chat UI renders it with
			// line breaks and diff colouring instead of escaped JSON noise.
			rawOutput, _ := json.Marshal(toolOutput)
			e.appendEvent(sess.ID, turn.ID, "tool_call_update", map[string]any{"kind": "tool_call_update", "toolCall": map[string]any{"toolCallId": call.ID, "title": title, "name": call.Name, "kind": "execute", "status": callStatus, "rawOutput": json.RawMessage(rawOutput)}})
			messages = append(messages, providers.Message{Role: "tool", ToolCallID: call.ID, Name: call.Name, Content: toolOutput})
		}
	}
	status, stopReason = store.TurnStatusFailed, fmt.Sprintf("maximum tool steps (%d) reached", maxSteps)
	output = strings.TrimSpace(finalText.String())
	return result
}

type conversationTurn struct {
	id           string
	prompt       string
	messages     map[string]string
	messageOrder []string
}

func (e *Engine) conversationHistory(ctx context.Context, sessionID, currentTurnID string) []providers.Message {
	events, err := e.store.JournalSince(ctx, sessionID, 0, 2000)
	if err != nil {
		return nil
	}
	turns := map[string]*conversationTurn{}
	order := []string{}
	turnFor := func(id string) *conversationTurn {
		if item := turns[id]; item != nil {
			return item
		}
		item := &conversationTurn{id: id, messages: map[string]string{}}
		turns[id] = item
		order = append(order, id)
		return item
	}
	for _, ev := range events {
		if ev.TurnID == "" || ev.TurnID == currentTurnID {
			continue
		}
		switch ev.EventType {
		case "user_prompt":
			var payload struct {
				Text string `json:"text"`
			}
			if json.Unmarshal([]byte(ev.PayloadJSON), &payload) == nil {
				turnFor(ev.TurnID).prompt = payload.Text
			}
		case "agent_message_chunk", "agent_message":
			var payload struct {
				MessageID string `json:"messageId"`
				Text      string `json:"text"`
			}
			if json.Unmarshal([]byte(ev.PayloadJSON), &payload) != nil {
				continue
			}
			if payload.MessageID == "" {
				payload.MessageID = "assistant"
			}
			turn := turnFor(ev.TurnID)
			if _, exists := turn.messages[payload.MessageID]; !exists {
				turn.messageOrder = append(turn.messageOrder, payload.MessageID)
			}
			turn.messages[payload.MessageID] += payload.Text
		}
	}
	out := []providers.Message{}
	for _, turnID := range order {
		turn := turns[turnID]
		if turn.prompt != "" {
			out = append(out, providers.Message{Role: "user", Content: turn.prompt})
		}
		assistant := ""
		for _, messageID := range turn.messageOrder {
			if text := strings.TrimSpace(turn.messages[messageID]); text != "" {
				assistant = turn.messages[messageID]
			}
		}
		if assistant != "" {
			out = append(out, providers.Message{Role: "assistant", Content: assistant})
		}
	}
	return out
}

func validJSON(input string) json.RawMessage {
	if json.Valid([]byte(input)) {
		return json.RawMessage(input)
	}
	encoded, _ := json.Marshal(input)
	return json.RawMessage(encoded)
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

// toolTitleWithArgs appends a short argument summary to a tool call title so
// the chat UI can show "read_file: hello.txt" instead of a bare tool name.
func toolTitleWithArgs(call providers.ToolCall) string {
	var args struct {
		Path       string `json:"path"`
		Command    string `json:"command"`
		Pattern    string `json:"pattern"`
		Query      string `json:"query"`
		Subcommand string `json:"subcommand"`
		URL        string `json:"url"`
	}
	if json.Unmarshal([]byte(call.ArgumentsJSON), &args) != nil {
		return call.Name
	}
	summary := args.Path
	if summary == "" {
		summary = args.Command
	}
	if summary == "" {
		summary = args.Pattern
	}
	if summary == "" {
		summary = args.Query
	}
	if summary == "" {
		summary = args.Subcommand
	}
	if summary == "" {
		summary = args.URL
	}
	summary = strings.Join(strings.Fields(summary), " ")
	if summary == "" {
		return call.Name
	}
	runes := []rune(summary)
	if len(runes) > 60 {
		summary = string(runes[:60]) + "…"
	}
	return call.Name + ": " + summary
}

func summarizePrompt(prompt string) string {
	prompt = strings.Join(strings.Fields(prompt), " ")
	if len(prompt) > 160 {
		return truncateUTF8(prompt, 160) + "…"
	}
	return prompt
}

func (e *Engine) requestApproval(ctx context.Context, sessionID, turnID, command, reason string) (bool, error) {
	requestID := "subagent-" + randomID()
	key := approvalKey(sessionID, requestID)
	ch := make(chan approvalDecision, 1)
	e.mu.Lock()
	e.approvals[key] = pendingApproval{sessionID: sessionID, turnID: turnID, ch: ch}
	e.mu.Unlock()
	defer func() {
		e.mu.Lock()
		delete(e.approvals, key)
		e.mu.Unlock()
	}()
	description := reason + "\n\n命令：\n" + command
	options := []map[string]any{{"optionId": "allow", "name": "允许执行", "kind": "allow_once"}, {"optionId": "deny", "name": "拒绝", "kind": "reject_once"}}
	e.appendEvent(sessionID, turnID, "permission_request", map[string]any{"kind": "permission_request", "approvalId": requestID, "permission": map[string]any{"requestId": requestID, "sessionId": sessionID, "title": "审批高危命令", "description": description, "options": options}, "raw": map[string]any{"requestId": requestID, "title": "审批高危命令", "description": description}})
	select {
	case decision := <-ch:
		return decision.Approved, nil
	case <-ctx.Done():
		e.appendEvent(sessionID, "", "permission_cancelled", map[string]any{"kind": "permission_cancelled", "approvalId": requestID, "raw": map[string]any{"requestId": requestID, "reason": "cancelled"}})
		return false, ctx.Err()
	}
}
