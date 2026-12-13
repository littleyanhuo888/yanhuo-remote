package oneshot

import (
	"encoding/json"
	"sync"

	"yanhuo-remote-v2/internal/drivers/acp"
)

// Event kinds emitted by one-shot runs. The message-level kinds are the
// acp.EventKind constants themselves, so a consumer written for Tier-1 ACP
// agents reads Tier-2 output without translation. The terminal kinds reuse
// the exact event-type strings the runtime journal already writes for
// Tier-1 turns, which makes future wiring a drop-in.
const (
	// EventTurnCompleted: the child exited cleanly and the turn is done.
	// Raw carries {"kind":"turn_completed","stopReason":"end_turn",...}.
	EventTurnCompleted = acp.EventKind("turn_completed")
	// EventTurnFailed: the child exited non-zero, could not be launched
	// after the run started, or its output was unusable. Text carries a
	// short user-safe message; Raw carries stopReason, stderrTail, exitCode.
	EventTurnFailed = acp.EventKind("turn_failed")
	// EventTurnCancelled: the run was cancelled through Cancel or context.
	EventTurnCancelled = acp.EventKind("turn_cancelled")

	// EventQueueOverflow is pushed when a slow consumer let the bounded
	// queue overflow; identical semantics to the acp driver's marker.
	EventQueueOverflow = acp.EventKind("queue_overflow")
)

// StopReason values in terminal events, mirroring the ACP vocabulary.
const (
	StopReasonEndTurn   = "end_turn"
	StopReasonCancelled = "cancelled"
	StopReasonError     = "error"
)

// eventEmitter builds the NormalizedEvents of one run. It owns the message
// id so chunks and the final message correlate.
type eventEmitter struct {
	sessionID string
	messageID string
}

func newEventEmitter(sessionID, messageID string) *eventEmitter {
	return &eventEmitter{sessionID: sessionID, messageID: messageID}
}

func rawJSON(v any) json.RawMessage {
	encoded, err := json.Marshal(v)
	if err != nil {
		return json.RawMessage(`{}`)
	}
	return encoded
}

// userMessage echoes the prompt into the stream once, at run start. This is
// what lets a journal replay reconstruct the conversation without a
// side-channel.
func (e *eventEmitter) userMessage(text string) acp.NormalizedEvent {
	raw := rawJSON(map[string]any{
		"sessionUpdate": "user_message",
		"messageId":     e.messageID + "-user",
		"content":       []map[string]any{{"type": "text", "text": text}},
	})
	return acp.NormalizedEvent{
		Kind:      acp.EventUserMessage,
		SessionID: e.sessionID,
		MessageID: e.messageID + "-user",
		Text:      text,
		Raw:       raw,
	}
}

func (e *eventEmitter) chunk(text string) acp.NormalizedEvent {
	raw := rawJSON(map[string]any{
		"sessionUpdate": "agent_message_chunk",
		"messageId":     e.messageID,
		"content":       map[string]any{"type": "text", "text": text},
	})
	return acp.NormalizedEvent{
		Kind:      acp.EventAgentMessageChunk,
		SessionID: e.sessionID,
		MessageID: e.messageID,
		Text:      text,
		Raw:       raw,
	}
}

func (e *eventEmitter) message(text string) acp.NormalizedEvent {
	raw := rawJSON(map[string]any{
		"sessionUpdate": "agent_message",
		"messageId":     e.messageID,
		"content":       []map[string]any{{"type": "text", "text": text}},
	})
	return acp.NormalizedEvent{
		Kind:      acp.EventAgentMessage,
		SessionID: e.sessionID,
		MessageID: e.messageID,
		Text:      text,
		Raw:       raw,
	}
}

// notice carries diagnostics: stderr highlights, unrecognized CLI events,
// transport fallbacks. Raw always preserves the source payload.
func (e *eventEmitter) notice(text string, raw any) acp.NormalizedEvent {
	payload, ok := raw.(map[string]any)
	if !ok || payload == nil {
		payload = map[string]any{"text": text}
	}
	if _, has := payload["sessionUpdate"]; !has {
		payload["sessionUpdate"] = "notice"
	}
	return acp.NormalizedEvent{
		Kind:      acp.EventNotice,
		SessionID: e.sessionID,
		Text:      text,
		Raw:       rawJSON(payload),
	}
}

func (e *eventEmitter) terminal(kind acp.EventKind, result *TurnResult) acp.NormalizedEvent {
	raw := map[string]any{
		"kind":       string(kind),
		"stopReason": result.StopReason,
		"exitCode":   result.ExitCode,
	}
	if len(result.Usage) > 0 {
		raw["usage"] = json.RawMessage(result.Usage)
	}
	if result.StderrTail != "" {
		raw["stderrTail"] = result.StderrTail
	}
	if result.NativeSessionID != "" {
		raw["nativeSessionId"] = result.NativeSessionID
	}
	text := ""
	if kind == EventTurnFailed {
		text = result.StopReason
	}
	return acp.NormalizedEvent{
		Kind:      kind,
		SessionID: e.sessionID,
		Text:      text,
		Raw:       rawJSON(raw),
	}
}

func queueOverflowEvent() acp.NormalizedEvent {
	return acp.NormalizedEvent{
		Kind: EventQueueOverflow,
		Text: "oneshot event queue overflow: oldest event discarded",
	}
}

// eventQueue is a bounded multi-producer queue between the run's pumps
// (stdout/stderr/finish goroutines) and the consumer channel. Blocking a
// producer would eventually block the child's stdout pipe — the exact
// deadlock this driver must never have — so overflow discards the oldest
// ordinary event and posts one queue_overflow marker, the same contract
// the acp driver uses.
type eventQueue struct {
	mu              sync.Mutex
	cond            *sync.Cond
	queue           []acp.NormalizedEvent
	capacity        int
	closed          bool
	out             chan acp.NormalizedEvent
	overflowPending bool
}

func newEventQueue(capacity int) *eventQueue {
	if capacity <= 0 {
		capacity = 4096
	}
	if capacity < 2 {
		// Capacity must leave room for the overflow marker plus the newest
		// event; anything smaller cannot represent loss honestly.
		capacity = 2
	}
	q := &eventQueue{capacity: capacity, out: make(chan acp.NormalizedEvent)}
	q.cond = sync.NewCond(&q.mu)
	go q.forward()
	return q
}

func (q *eventQueue) push(event acp.NormalizedEvent) {
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		return
	}
	if len(q.queue) >= q.capacity {
		q.makeRoomLocked()
	}
	q.queue = append(q.queue, event)
	q.cond.Signal()
	q.mu.Unlock()
}

func (q *eventQueue) makeRoomLocked() {
	if len(q.queue) == 0 {
		return
	}
	if q.overflowPending {
		// Already degraded: drop the oldest ordinary event. The marker
		// itself is never dropped, so a consumer always learns that loss
		// happened; duplicate markers are suppressed by overflowPending.
		q.dropOldestOrdinaryLocked()
		return
	}
	// Two slots are needed: one for the marker, one for the incoming event.
	q.dropOldestOrdinaryLocked()
	q.dropOldestOrdinaryLocked()
	q.queue = append([]acp.NormalizedEvent{queueOverflowEvent()}, q.queue...)
	q.overflowPending = true
}

func (q *eventQueue) dropOldestOrdinaryLocked() {
	for i := range q.queue {
		if q.queue[i].Kind == EventQueueOverflow {
			continue
		}
		q.queue = append(q.queue[:i], q.queue[i+1:]...)
		return
	}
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
		if event.Kind == EventQueueOverflow {
			q.mu.Lock()
			q.overflowPending = false
			q.mu.Unlock()
		}
	}
}
