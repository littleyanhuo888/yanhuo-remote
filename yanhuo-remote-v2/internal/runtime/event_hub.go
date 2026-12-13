package runtime

import (
	"errors"
	"fmt"
	"sort"
	"sync"
	"time"

	"yanhuo-remote-v2/internal/store"
)

const (
	eventHubDefaultBatchWindow                = 33 * time.Millisecond
	eventHubDefaultSubscriberBufferBatches    = 64
	eventHubDefaultMaxPendingEventsPerSession = 1024
)

var (
	// ErrEventHubClosed is returned when publishing to or subscribing from a
	// closed hub.
	ErrEventHubClosed = errors.New("eventhub: closed")
	// ErrEventHubInvalidEvent is returned for events that cannot be ordered in a
	// durable journal stream.
	ErrEventHubInvalidEvent = errors.New("eventhub: invalid journal event")
	// ErrEventHubSlowConsumer is the terminal subscription error used when a
	// subscriber's bounded queue overflows. The journal remains the source of
	// truth, so the consumer must resubscribe from its last durable seq cursor.
	ErrEventHubSlowConsumer = errors.New("eventhub: slow consumer, journal resync required")
)

// EventHubOptions tunes EventHub. Zero values use the defaults: a roughly 33
// ms batching window, room for 64 undelivered batches per subscriber, and at
// most 1024 unpublished events per session.
type EventHubOptions struct {
	// BatchWindow is the periodic window in which high-frequency events are
	// grouped for broadcast. It is a latency/batching tradeoff, not a loss
	// mechanism: every accepted event remains an individual journal event.
	BatchWindow time.Duration
	// SubscriberBufferBatches bounds each subscriber channel in batches. A slow
	// consumer that fills this buffer is terminated with a resync error instead
	// of being allowed to grow memory without bound or block publishers.
	SubscriberBufferBatches int
	// MaxPendingEventsPerSession bounds the not-yet-broadcast queue held by the
	// hub for one session. Reaching the bound forces an immediate non-blocking
	// broadcast attempt; slow subscribers are dropped rather than backpressuring
	// journal publishers.
	MaxPendingEventsPerSession int
}

// EventHubBatch is one batch broadcast to a subscriber. Events are ordered by
// ascending seq within the batch.
//
// The hub deliberately batches instead of concatenating chunk text. Merging
// agent_message_chunk payloads into one synthetic event would make the durable
// seq cursor ambiguous (the first, last, and every intermediate seq would all
// have to be represented by one payload). Keeping every store.JournalEvent as
// an element preserves the body exactly and gives consumers an unambiguous
// cursor: after processing a complete batch, the durable cursor is the Seq of
// the last processed event (normally LastSeq).
type EventHubBatch struct {
	SessionID string
	Events    []store.JournalEvent
	FirstSeq  int64
	LastSeq   int64

	// ResyncRequired marks a terminal control batch emitted just before a slow
	// subscription is closed. It means one or more in-memory notifications were
	// dropped; consumers must resubscribe from their last durable journal seq.
	ResyncRequired bool
	Err            error
}

// EventHubSubscription is one session-scoped live-event subscription. Close is
// idempotent. The channel is closed by the hub after Close, hub shutdown, or a
// terminal slow-consumer error.
type EventHubSubscription struct {
	id        uint64
	sessionID string
	hub       *EventHub
	ch        chan EventHubBatch

	errMu sync.RWMutex
	err   error

	// closed is protected by EventHub.mu; all channel close operations are
	// serialized there so concurrent Close/overflow/shutdown cannot double-close.
	closed bool
}

// SessionID returns the subscribed session id.
func (s *EventHubSubscription) SessionID() string {
	if s == nil {
		return ""
	}
	return s.sessionID
}

// C returns the receive-only batch channel.
func (s *EventHubSubscription) C() <-chan EventHubBatch {
	if s == nil {
		return nil
	}
	return s.ch
}

// Err returns the terminal subscription error, if any. A nil error with a
// closed channel means an orderly unsubscribe or hub shutdown.
func (s *EventHubSubscription) Err() error {
	if s == nil {
		return nil
	}
	s.errMu.RLock()
	defer s.errMu.RUnlock()
	return s.err
}

// Close unsubscribes. It is safe to call multiple times and concurrent with
// publishing or hub shutdown.
func (s *EventHubSubscription) Close() {
	if s == nil || s.hub == nil {
		return
	}
	s.hub.Unsubscribe(s)
}

type eventHubSessionState struct {
	pending []store.JournalEvent
	subs    map[uint64]*EventHubSubscription
}

// EventHub is a session-scoped, in-memory broadcast hub for durable journal
// notifications. It is not the source of truth: SQLite is. Publishers must
// publish an event only after its journal transaction commits and should do so
// in journal commit order. The hub sorts each small batch by seq to tolerate
// scheduler reordering inside one batching window, and the events stream uses
// the durable journal to fill any larger ordering gap.
type EventHub struct {
	batchWindow                time.Duration
	subscriberBufferBatches    int
	maxPendingEventsPerSession int

	mu       sync.Mutex
	closed   bool
	nextID   uint64
	sessions map[string]*eventHubSessionState

	closeCh   chan struct{}
	closeOnce sync.Once
	wg        sync.WaitGroup
}

// NewEventHub creates a hub and starts its single batching goroutine. Call
// Close/Shutdown during host shutdown; Close waits for that goroutine to exit.
func NewEventHub(opts EventHubOptions) *EventHub {
	if opts.BatchWindow <= 0 {
		opts.BatchWindow = eventHubDefaultBatchWindow
	}
	if opts.SubscriberBufferBatches <= 0 {
		opts.SubscriberBufferBatches = eventHubDefaultSubscriberBufferBatches
	}
	if opts.MaxPendingEventsPerSession <= 0 {
		opts.MaxPendingEventsPerSession = eventHubDefaultMaxPendingEventsPerSession
	}
	h := &EventHub{
		batchWindow:                opts.BatchWindow,
		subscriberBufferBatches:    opts.SubscriberBufferBatches,
		maxPendingEventsPerSession: opts.MaxPendingEventsPerSession,
		sessions:                   make(map[string]*eventHubSessionState),
		closeCh:                    make(chan struct{}),
	}
	h.wg.Add(1)
	go h.eventHubLoop()
	return h
}

// Subscribe creates a bounded session subscription. It does not replay durable
// history; callers must use the journal for catch-up and then deduplicate by
// seq, as the tunnel events stream does.
func (h *EventHub) Subscribe(sessionID string) (*EventHubSubscription, error) {
	if sessionID == "" {
		return nil, fmt.Errorf("%w: session id is required", ErrEventHubInvalidEvent)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return nil, ErrEventHubClosed
	}
	state := h.sessions[sessionID]
	if state == nil {
		state = &eventHubSessionState{subs: make(map[uint64]*EventHubSubscription)}
		h.sessions[sessionID] = state
	}
	h.nextID++
	sub := &EventHubSubscription{
		id:        h.nextID,
		sessionID: sessionID,
		hub:       h,
		ch:        make(chan EventHubBatch, h.subscriberBufferBatches),
	}
	state.subs[sub.id] = sub
	return sub, nil
}

// Unsubscribe removes sub. It is idempotent and ignores subscriptions owned by
// a different hub.
func (h *EventHub) Unsubscribe(sub *EventHubSubscription) {
	if h == nil || sub == nil || sub.hub != h {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	state := h.sessions[sub.sessionID]
	if state == nil {
		return
	}
	h.eventHubCloseSubscriptionLocked(state, sub, nil)
	h.eventHubCleanupSessionLocked(sub.sessionID, state)
}

// Publish queues one durable journal event for broadcast. It never blocks on a
// subscriber. When there are no subscribers for the session the notification is
// a no-op because a future subscriber always performs durable journal catch-up.
func (h *EventHub) Publish(ev store.JournalEvent) error {
	if ev.SessionID == "" {
		return fmt.Errorf("%w: session id is required", ErrEventHubInvalidEvent)
	}
	if ev.Seq <= 0 {
		return fmt.Errorf("%w: seq must be positive", ErrEventHubInvalidEvent)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return ErrEventHubClosed
	}
	state := h.sessions[ev.SessionID]
	if state == nil || len(state.subs) == 0 {
		return nil
	}
	state.pending = append(state.pending, ev)
	if len(state.pending) >= h.maxPendingEventsPerSession {
		h.eventHubFlushSessionLocked(ev.SessionID, state)
	}
	return nil
}

// Close shuts the hub down, performs a final best-effort non-blocking flush,
// closes all subscriptions, and waits for the batching goroutine to exit. It is
// idempotent.
func (h *EventHub) Close() error {
	if h == nil {
		return nil
	}
	h.closeOnce.Do(func() {
		h.mu.Lock()
		h.closed = true
		h.mu.Unlock()
		close(h.closeCh)
		h.wg.Wait()
	})
	return nil
}

// Shutdown is an alias for Close, matching the runtime lifecycle vocabulary.
func (h *EventHub) Shutdown() {
	_ = h.Close()
}

func (h *EventHub) eventHubLoop() {
	defer h.wg.Done()
	ticker := time.NewTicker(h.batchWindow)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			h.eventHubFlushAll()
		case <-h.closeCh:
			h.eventHubShutdown()
			return
		}
	}
}

func (h *EventHub) eventHubFlushAll() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for sessionID, state := range h.sessions {
		h.eventHubFlushSessionLocked(sessionID, state)
		h.eventHubCleanupSessionLocked(sessionID, state)
	}
}

func (h *EventHub) eventHubShutdown() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for sessionID, state := range h.sessions {
		h.eventHubFlushSessionLocked(sessionID, state)
		for _, sub := range state.subs {
			h.eventHubCloseSubscriptionLocked(state, sub, nil)
		}
		delete(h.sessions, sessionID)
	}
}

func (h *EventHub) eventHubFlushSessionLocked(sessionID string, state *eventHubSessionState) {
	if len(state.pending) == 0 {
		return
	}
	events := append([]store.JournalEvent(nil), state.pending...)
	state.pending = nil
	// Journal commits are strictly ordered, but Publish calls can still be
	// reordered by the scheduler before they enter this mutex in future wiring.
	// Sorting the bounded batch by seq restores wire order without merging or
	// dropping any payload. Stable ordering keeps duplicate defensive inputs in
	// their original relative order.
	sort.SliceStable(events, func(i, j int) bool { return events[i].Seq < events[j].Seq })
	firstSeq := events[0].Seq
	lastSeq := events[len(events)-1].Seq

	for _, sub := range state.subs {
		if sub.closed {
			continue
		}
		// Copy the slice header for each subscriber so one consumer cannot
		// mutate another subscriber's view. Payload strings themselves are
		// immutable in Go and are intentionally shared.
		batch := EventHubBatch{
			SessionID: sessionID,
			Events:    append([]store.JournalEvent(nil), events...),
			FirstSeq:  firstSeq,
			LastSeq:   lastSeq,
		}
		select {
		case sub.ch <- batch:
		default:
			h.eventHubTerminateSlowSubscriberLocked(state, sub, lastSeq)
		}
	}
}

func (h *EventHub) eventHubTerminateSlowSubscriberLocked(state *eventHubSessionState, sub *EventHubSubscription, lastSeq int64) {
	if sub.closed {
		return
	}
	// The subscriber queue is full. Make one final control slot by discarding
	// the oldest undelivered batch, then try to enqueue an explicit resync
	// marker before closing. Even if a racing consumer makes that unnecessary
	// (or impossible), Subscription.Err carries the same terminal semantics.
	select {
	case <-sub.ch:
	default:
	}
	marker := EventHubBatch{
		SessionID:      sub.sessionID,
		LastSeq:        lastSeq,
		ResyncRequired: true,
		Err:            ErrEventHubSlowConsumer,
	}
	select {
	case sub.ch <- marker:
	default:
	}
	h.eventHubCloseSubscriptionLocked(state, sub, ErrEventHubSlowConsumer)
}

func (h *EventHub) eventHubCloseSubscriptionLocked(state *eventHubSessionState, sub *EventHubSubscription, err error) {
	if sub.closed {
		return
	}
	if err != nil {
		sub.errMu.Lock()
		sub.err = err
		sub.errMu.Unlock()
	}
	sub.closed = true
	delete(state.subs, sub.id)
	close(sub.ch)
}

func (h *EventHub) eventHubCleanupSessionLocked(sessionID string, state *eventHubSessionState) {
	if len(state.pending) == 0 && len(state.subs) == 0 {
		delete(h.sessions, sessionID)
	}
}
