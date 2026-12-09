package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"yanhuo-remote-v2/internal/drivers/acp"
	"yanhuo-remote-v2/internal/store"
)

type promptParams struct {
	CommandID string             `json:"commandId"`
	SessionID string             `json:"sessionId"`
	Prompt    string             `json:"prompt"`
	Summary   string             `json:"summary"`
	Content   []acp.ContentBlock `json:"content"`
}

func decodeAnyJSON(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

func (rt *Runtime) Prompt(ctx context.Context, in promptParams) (map[string]string, error) {
	if in.SessionID == "" {
		return nil, errors.New("bad_params: sessionId is required")
	}
	if in.Prompt == "" && len(in.Content) == 0 {
		return nil, errors.New("bad_params: prompt or content is required")
	}
	content := in.Content
	if len(content) == 0 {
		content = []acp.ContentBlock{acp.TextBlock(in.Prompt)}
	}
	if in.Prompt != "" && len(in.Content) != 0 {
		// The simple mobile contract sends prompt; the richer design contract sends content.
		content = []acp.ContentBlock{acp.TextBlock(in.Prompt)}
	}
	sess, err := rt.store.GetSession(ctx, in.SessionID)
	if err != nil {
		return nil, fmt.Errorf("session_not_found")
	}
	if sess.Status == store.SessionStatusClosed {
		return nil, errors.New("session_not_running: session is closed")
	}
	proc, err := rt.ensureProcess(ctx, sess)
	if err != nil {
		rt.appendEvent(sess.ID, "", "spawn_failed", map[string]any{"kind": "spawn_failed", "raw": map[string]any{"message": err.Error(), "error": err.Error()}})
		return nil, err
	}

	proc.turnMu.Lock()
	if proc.activeTurn != nil {
		proc.turnMu.Unlock()
		return nil, errors.New("turn_in_progress")
	}
	summary := in.Summary
	if summary == "" {
		summary = in.Prompt
		runes := []rune(summary)
		if len(runes) > 100 {
			summary = string(runes[:100])
		}
	}
	turn, err := rt.store.StartTurn(ctx, store.StartTurnInput{SessionID: sess.ID, UserPromptSummary: summary})
	if err != nil {
		proc.turnMu.Unlock()
		return nil, err
	}
	state := &turnState{id: turn.ID}
	proc.activeTurn = state
	text := in.Prompt
	if text == "" {
		var parts []string
		for _, block := range content {
			if block.Text != "" {
				parts = append(parts, block.Text)
			}
		}
		text = strings.Join(parts, "\n")
	}
	rt.appendEvent(sess.ID, turn.ID, "user_prompt", map[string]any{"kind": "user_prompt", "text": text})
	proc.turnMu.Unlock()

	go rt.promptWorker(proc, state, content)
	return map[string]string{"turnId": turn.ID, "sessionId": sess.ID}, nil
}

func (rt *Runtime) promptWorker(proc *sessionProc, state *turnState, content []acp.ContentBlock) {
	sess, err := rt.store.GetSession(rt.ctx, proc.sessionID)
	if err != nil {
		return
	}
	res, promptErr := proc.client.Prompt(rt.ctx, sess.NativeSessionID, content)
	if res == nil {
		res = &acp.PromptResult{}
	}
	// The JSON-RPC response can overtake the asynchronous event pump by a few
	// goroutine scheduling quanta. Insert a barrier after every already queued
	// ACP event and wait until pumpEvents has journaled through it before the
	// terminal turn event; otherwise trailing chunks can land after
	// turn_completed or lose their active turn id. If the process died, its
	// Events channel close releases this wait instead of deadlocking.
	flushDone, barrierEnqueued := proc.client.InjectEventBarrier()
	if barrierEnqueued {
		select {
		case <-flushDone:
		case <-proc.eventsDone:
		case <-rt.ctx.Done():
		}
	} else {
		// The queue is already closed, so no new marker can ever observe the
		// tail. Wait for the pump to finish draining the events that were
		// accepted before close; this also covers process-exit ordering.
		select {
		case <-proc.eventsDone:
		case <-rt.ctx.Done():
		}
	}
	status, stopReason := store.TurnStatusCompleted, ""
	eventType := "turn_completed"
	payload := map[string]any{"kind": "turn_completed", "raw": map[string]any{}}
	raw := payload["raw"].(map[string]any)
	if promptErr == nil {
		stopReason = res.StopReason
		if stopReason == "cancelled" {
			status = store.TurnStatusCancelled
			eventType = "turn_cancelled"
			payload["kind"] = "turn_cancelled"
		}
		if res.Usage != nil {
			raw["usage"] = res.Usage
		}
	} else {
		if state.cancelRequested.Load() {
			status = store.TurnStatusCancelled
			eventType = "turn_cancelled"
			payload["kind"] = "turn_cancelled"
		} else {
			status = store.TurnStatusFailed
			eventType = "turn_failed"
			payload["kind"] = "turn_failed"
		}
		stopReason = promptErr.Error()
	}
	raw["stopReason"] = stopReason
	rt.appendEvent(proc.sessionID, state.id, eventType, payload)
	finish := store.FinishTurnInput{Status: status, StopReason: stopReason}
	if promptErr == nil && res != nil && res.Usage != nil {
		in, out := res.Usage.InputTokens, res.Usage.OutputTokens
		finish.InputTokens, finish.OutputTokens = &in, &out
	}
	_ = rt.store.FinishTurn(context.Background(), state.id, finish)
	proc.turnMu.Lock()
	if proc.activeTurn == state {
		proc.activeTurn = nil
	}
	proc.turnMu.Unlock()
	proc.apprMu.Lock()
	pending := proc.pending
	proc.pending = map[string]json.RawMessage{}
	proc.apprMu.Unlock()
	for _, requestID := range pending {
		_ = proc.client.CancelPermission(requestID)
		var id any
		_ = json.Unmarshal(requestID, &id)
		rt.appendEvent(proc.sessionID, "", "permission_cancelled", map[string]any{"kind": "permission_cancelled", "raw": map[string]any{"requestId": id, "reason": "turn_finished"}})
	}
}

func (rt *Runtime) CancelTurn(ctx context.Context, sessionID string) (map[string]any, error) {
	rt.mu.Lock()
	proc := rt.procs[sessionID]
	rt.mu.Unlock()
	if proc == nil {
		return map[string]any{"ok": true}, nil
	}
	proc.turnMu.Lock()
	active := proc.activeTurn
	proc.turnMu.Unlock()
	if active != nil {
		active.cancelRequested.Store(true)
		if sess, err := rt.store.GetSession(ctx, sessionID); err == nil {
			_ = proc.client.Cancel(sess.NativeSessionID)
		}
	}
	proc.apprMu.Lock()
	pending := proc.pending
	proc.pending = map[string]json.RawMessage{}
	proc.apprMu.Unlock()
	for _, raw := range pending {
		_ = proc.client.CancelPermission(raw)
		var id any
		_ = json.Unmarshal(raw, &id)
		rt.appendEvent(sessionID, "", "permission_cancelled", map[string]any{"kind": "permission_cancelled", "raw": map[string]any{"requestId": id, "reason": "cancelled"}})
	}
	out := map[string]any{"ok": true}
	if active != nil {
		out["turnId"] = active.id
	}
	return out, nil
}

func (rt *Runtime) RespondApproval(ctx context.Context, sessionID string, requestID any, optionID string) error {
	if optionID == "" {
		return errors.New("bad_params: optionId is required")
	}
	rt.mu.Lock()
	proc := rt.procs[sessionID]
	rt.mu.Unlock()
	if proc == nil {
		return errors.New("session_not_running")
	}
	raw := decodeAnyJSON(requestID)
	key := string(raw)
	proc.apprMu.Lock()
	pending, ok := proc.pending[key]
	proc.apprMu.Unlock()
	if !ok {
		return errors.New("approval_not_found")
	}
	if err := proc.client.RespondPermission(pending, optionID); err != nil {
		return fmt.Errorf("agent_error: %w", err)
	}
	proc.apprMu.Lock()
	delete(proc.pending, key)
	proc.apprMu.Unlock()
	rt.appendEvent(sessionID, "", "permission_resolved", map[string]any{"kind": "permission_resolved", "raw": map[string]any{"requestId": requestID, "optionId": optionID}})
	return nil
}

func (rt *Runtime) SetMode(ctx context.Context, sessionID, modeID string) error {
	if modeID == "" {
		return errors.New("bad_params: modeId is required")
	}
	sess, err := rt.store.GetSession(ctx, sessionID)
	if err != nil {
		return errors.New("session_not_found")
	}
	proc, err := rt.ensureProcess(ctx, sess)
	if err != nil {
		return err
	}
	if fresh, err := rt.store.GetSession(ctx, sessionID); err == nil {
		sess = fresh
	}
	observedBefore := proc.observationCursor()
	if err := proc.client.SetMode(ctx, sess.NativeSessionID, modeID); err != nil {
		return fmt.Errorf("agent_error: %w", err)
	}
	_ = rt.store.UpdateSessionConfig(ctx, sessionID, sess.ActiveModel, modeID, sess.ActiveEffort)
	if !waitForObservation(150*time.Millisecond, func() bool { return proc.sawModeSince(observedBefore, modeID) }) {
		rt.appendEvent(sessionID, "", "current_mode_update", map[string]any{"kind": "current_mode_update", "modeId": modeID})
	}
	return nil
}

func (rt *Runtime) SetConfig(ctx context.Context, sessionID, optionID string, value any) error {
	if optionID == "" {
		return errors.New("bad_params: optionId is required")
	}
	sess, err := rt.store.GetSession(ctx, sessionID)
	if err != nil {
		return errors.New("session_not_found")
	}
	proc, err := rt.ensureProcess(ctx, sess)
	if err != nil {
		return err
	}
	if fresh, err := rt.store.GetSession(ctx, sessionID); err == nil {
		sess = fresh
	}
	observedBefore := proc.observationCursor()
	if err := proc.client.SetConfigOption(ctx, sess.NativeSessionID, optionID, value); err != nil {
		return fmt.Errorf("agent_error: %w", err)
	}
	model, effort := sess.ActiveModel, sess.ActiveEffort
	if optionID == "model" {
		if v, ok := value.(string); ok {
			model = v
		}
	}
	if optionID == "effort" {
		if v, ok := value.(string); ok {
			effort = v
		}
	}
	_ = rt.store.UpdateSessionConfig(ctx, sessionID, model, sess.ActiveMode, effort)
	if !waitForObservation(150*time.Millisecond, func() bool { return proc.sawConfigSince(observedBefore, optionID, value) }) {
		rt.appendEvent(sessionID, "", "config_option_update", map[string]any{"kind": "config_option_update", "raw": map[string]any{"optionId": optionID, "current": value}})
	}
	return nil
}

func (rt *Runtime) Spawn(ctx context.Context, sess *store.Session) (map[string]any, error) {
	proc, err := rt.ensureProcess(ctx, sess)
	if err != nil {
		rt.appendEvent(sess.ID, "", "spawn_failed", map[string]any{"kind": "spawn_failed", "raw": map[string]any{"message": err.Error(), "error": err.Error()}})
		return nil, err
	}
	fresh, _ := rt.store.GetSession(ctx, sess.ID)
	return map[string]any{"session": fresh, "agent": map[string]any{"name": proc.agentName, "protocolVersion": proc.protocolVersion, "pid": proc.client.PID()}}, nil
}
