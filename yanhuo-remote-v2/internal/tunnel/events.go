package tunnel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/hashicorp/yamux"

	"yanhuo-remote-v2/internal/protocol"
	hostruntime "yanhuo-remote-v2/internal/runtime"
	"yanhuo-remote-v2/internal/store"
)

const (
	eventsStreamDefaultHeartbeatInterval = 20 * time.Second
	eventsStreamMinHeartbeatInterval     = time.Second
	eventsStreamMaxHeartbeatInterval     = time.Minute
	// Thirty-two rows keep a normal catch-up page far below the 4 MiB JSONL
	// frame cap even when inline payloads approach store.InlinePayloadLimit and
	// JSON escaping expands them. Oversized legacy inline payloads can still be
	// large, but new runtime writes spill those payloads to blob storage.
	eventsStreamCatchUpPageSize = 32
	eventsStreamWriteTimeout    = 10 * time.Second
)

// EventsJournal is the durable journal query surface needed by the events
// stream. *store.Store implements it directly. JournalBefore is used rather
// than JournalSince because JournalSince transparently reads large blob files
// into memory, while JournalBefore keeps blob-backed catch-up frames in the
// bounded metadata form required by the mobile journal contract.
type EventsJournal interface {
	GetSession(ctx context.Context, id string) (*store.Session, error)
	JournalBefore(ctx context.Context, sessionID string, beforeSeq int64, limit int) (*store.JournalPage, error)
}

// EventsHub is the live notification surface needed by the events stream.
// *runtime.EventHub implements it directly.
type EventsHub interface {
	Subscribe(sessionID string) (*hostruntime.EventHubSubscription, error)
}

// EventsLiveSnapshotProvider is an optional extension a hub wrapper may
// implement when the runtime owns a transient coalesced-text overlay. The base
// journal EventHub deliberately does not implement it: durable journal streaming
// remains correct without an overlay, and a snapshot is emitted only when this
// provider reports that one exists.
type EventsLiveSnapshotProvider interface {
	EventsStreamLiveSnapshot(ctx context.Context, sessionID string) (*protocol.EventStreamLiveSnapshot, bool)
}

// ParseEventsSubscribeHead decodes the raw one-line events head. It does not
// reject unknown fields so a newer browser/relay can add optional fields
// without breaking older hostd builds; HandleEventsStream performs the actual
// validation of the fields understood by this version.
func ParseEventsSubscribeHead(raw json.RawMessage) (protocol.EventsSubscribeHead, error) {
	var head protocol.EventsSubscribeHead
	if len(raw) == 0 {
		return head, fmt.Errorf("empty events subscribe head")
	}
	if err := json.Unmarshal(raw, &head); err != nil {
		return head, err
	}
	return head, nil
}

// EventsSubscribeHeadFromRPC adapts the RPC-shaped transport envelope used by
// the existing tunnel stream multiplexer. relayd/hostd wiring should prefer
// decoding the original line with ParseEventsSubscribeHead because the Wave 0
// contract puts sessionId/sinceSeq at the top level of EventsSubscribeHead;
// RPCRequest does not retain unknown top-level fields. This adapter is still
// useful when the relay embeds the complete head in RPCRequest.Params.
func EventsSubscribeHeadFromRPC(req protocol.RPCRequest) (protocol.EventsSubscribeHead, error) {
	var head protocol.EventsSubscribeHead
	if len(req.Params) != 0 {
		if err := json.Unmarshal(req.Params, &head); err != nil {
			return head, err
		}
	}
	if head.Kind == "" {
		head.Kind = req.Kind
	}
	return head, nil
}

// HandleRawEventsStream is the production-shaped entry point for the Wave 0
// wire contract: the first yamux line is the EventsSubscribeHead object itself,
// not an RPCRequest envelope. The caller must consume that line exactly once
// (normally into json.RawMessage) and pass the original bytes here. Parse
// failures are answered with a terminal bad_params event-stream frame.
func HandleRawEventsStream(ctx context.Context, stream *yamux.Stream, raw json.RawMessage, journal EventsJournal, hub EventsHub) error {
	if ctx == nil {
		return fmt.Errorf("events stream context is nil")
	}
	if stream == nil {
		return fmt.Errorf("events stream is nil")
	}
	head, err := ParseEventsSubscribeHead(raw)
	if err != nil {
		return eventsStreamWriteErrorFrame(ctx, stream, "", "bad_params", "invalid events subscribe head", true)
	}
	return HandleEventsStream(ctx, stream, head, journal, hub)
}

// HandleEventsStreamRPC is the compatibility entry point for a stream whose
// first line was decoded as protocol.RPCRequest. See the warning in
// EventsSubscribeHeadFromRPC: top-level sessionId/sinceSeq are lost by that
// decoding unless the sender also embedded the complete head in Params.
func HandleEventsStreamRPC(ctx context.Context, stream *yamux.Stream, req protocol.RPCRequest, journal EventsJournal, hub EventsHub) error {
	if ctx == nil {
		return fmt.Errorf("events stream context is nil")
	}
	if stream == nil {
		return fmt.Errorf("events stream is nil")
	}
	if req.Kind != protocol.StreamKindEvents {
		return fmt.Errorf("events stream rpc kind=%q, want %q", req.Kind, protocol.StreamKindEvents)
	}
	head, err := EventsSubscribeHeadFromRPC(req)
	if err != nil {
		return eventsStreamWriteErrorFrame(ctx, stream, "", "bad_params", "invalid events subscribe params", true)
	}
	return HandleEventsStream(ctx, stream, head, journal, hub)
}

// HandleEventsStream serves one yamux StreamKindEvents stream as JSONL.
//
// Ordering race avoidance follows the Wave 0 contract: subscribe to the live
// hub first, then read the durable journal. Live notifications with seq <= the
// catch-up barrier are discarded as duplicates; if a live seq jumps ahead, the
// stream synchronously fills the gap from SQLite before continuing. Thus a
// commit/publish race cannot create either a hole or a duplicate on the wire.
//
// The function closes stream before returning so its close monitor cannot
// leak. The caller may still defer stream.Close: yamux stream Close is
// idempotent. Protocol/validation/store errors are reported with a terminal
// error frame and normally make this function return nil; a non-nil return is
// reserved for transport failure, context cancellation, or invalid host-side
// wiring (nil dependencies). Error strings and frames deliberately omit event
// payloads.
func HandleEventsStream(ctx context.Context, stream *yamux.Stream, head protocol.EventsSubscribeHead, journal EventsJournal, hub EventsHub) (retErr error) {
	// The internal close monitor also uses cancellation as its signal. Treat
	// that peer-close cancellation as a clean EOF, while preserving cancellation
	// of the caller-owned parent context as an error.
	defer func() {
		if errors.Is(retErr, context.Canceled) && ctx != nil && ctx.Err() == nil {
			retErr = nil
		}
	}()
	if ctx == nil {
		return fmt.Errorf("events stream context is nil")
	}
	if stream == nil {
		return fmt.Errorf("events stream is nil")
	}
	if journal == nil {
		return fmt.Errorf("events stream journal is nil")
	}
	if hub == nil {
		return fmt.Errorf("events stream hub is nil")
	}
	// Events streams are long-lived. Clear any deadline installed by the generic
	// RPC stream preamble; this handler manages read/write deadlines itself.
	_ = stream.SetDeadline(time.Time{})
	if err := eventsStreamValidateHead(head); err != nil {
		return eventsStreamWriteErrorFrame(ctx, stream, head.SessionID, "bad_params", err.Error(), true)
	}

	// Consume and discard the input side while the subscription is active. The
	// events protocol currently has no post-subscribe client frames; the copy is
	// a close detector, not a parser, so stray bytes are never interpreted as
	// event content and are never logged. When the peer closes or resets the
	// stream, streamCtx is cancelled and long catch-up queries stop as well.
	streamCtx, stopCloseMonitor := eventsStreamStartCloseMonitor(ctx, stream)
	defer stopCloseMonitor()

	sub, err := hub.Subscribe(head.SessionID)
	if err != nil {
		return eventsStreamWriteErrorFrame(streamCtx, stream, head.SessionID, "subscribe_failed", "live event subscription is unavailable", true)
	}
	defer sub.Close()

	sess, err := journal.GetSession(streamCtx, head.SessionID)
	if err != nil {
		if streamCtx.Err() != nil {
			return streamCtx.Err()
		}
		if errors.Is(err, store.ErrSessionNotFound) {
			return eventsStreamWriteErrorFrame(streamCtx, stream, head.SessionID, "session_not_found", "session not found", true)
		}
		return eventsStreamWriteErrorFrame(streamCtx, stream, head.SessionID, "store_error", "session query failed", true)
	}
	catchUpBarrier := sess.LastSeq
	effectiveSinceSeq := head.SinceSeq
	if effectiveSinceSeq < 0 {
		// Wave 0 treats a negative cursor the same as zero: replay the durable
		// journal from the beginning, subject to normal paging.
		effectiveSinceSeq = 0
	}
	if effectiveSinceSeq > catchUpBarrier {
		// Session last_seq is monotonic for an existing session. A cursor in the
		// future cannot be honored without silently skipping host events, so the
		// client must rebuild its cursor (normally by resubscribing from 0 or an
		// older trusted checkpoint).
		return eventsStreamWriteErrorFrame(streamCtx, stream, head.SessionID, "invalid_cursor", "sinceSeq is ahead of the durable journal; resynchronize", true)
	}

	if _, err := eventsStreamCatchUpThrough(streamCtx, stream, journal, head.SessionID, effectiveSinceSeq, catchUpBarrier); err != nil {
		if streamCtx.Err() != nil {
			return streamCtx.Err()
		}
		return eventsStreamWriteErrorFrame(streamCtx, stream, head.SessionID, "journal_incomplete", "durable journal catch-up failed", true)
	}
	heartbeatInterval := eventsStreamHeartbeatInterval(head)
	if err := eventsStreamWriteFrame(streamCtx, stream, protocol.EventStreamFrame{
		Type:                protocol.EventStreamFrameTypeCatchUpDone,
		SessionID:           head.SessionID,
		SinceSeq:            effectiveSinceSeq,
		LastSeq:             catchUpBarrier,
		ServerTime:          time.Now().UnixMilli(),
		HeartbeatIntervalMs: heartbeatInterval.Milliseconds(),
	}); err != nil {
		return err
	}
	if head.IncludeSnapshot {
		if provider, ok := hub.(EventsLiveSnapshotProvider); ok {
			if live, exists := provider.EventsStreamLiveSnapshot(streamCtx, head.SessionID); exists && live != nil {
				if err := eventsStreamWriteFrame(streamCtx, stream, protocol.EventStreamFrame{
					Type:       protocol.EventStreamFrameTypeSnapshot,
					SessionID:  head.SessionID,
					Live:       live,
					ServerTime: time.Now().UnixMilli(),
				}); err != nil {
					return err
				}
			}
		}
	}
	return eventsStreamLiveLoop(streamCtx, stream, journal, sub, head.SessionID, catchUpBarrier, heartbeatInterval)
}

func eventsStreamValidateHead(head protocol.EventsSubscribeHead) error {
	if head.Kind != protocol.StreamKindEvents {
		return fmt.Errorf("kind must be %q", protocol.StreamKindEvents)
	}
	if head.Type != "" && head.Type != protocol.EventStreamFrameTypeSubscribe {
		return fmt.Errorf("type must be %q when present", protocol.EventStreamFrameTypeSubscribe)
	}
	if head.SessionID == "" {
		return fmt.Errorf("sessionId is required")
	}
	if head.HeartbeatIntervalMs < 0 {
		return fmt.Errorf("heartbeatIntervalMs must be non-negative")
	}
	return nil
}

func eventsStreamHeartbeatInterval(head protocol.EventsSubscribeHead) time.Duration {
	interval := eventsStreamDefaultHeartbeatInterval
	if head.HeartbeatIntervalMs > 0 {
		interval = time.Duration(head.HeartbeatIntervalMs) * time.Millisecond
	}
	if interval < eventsStreamMinHeartbeatInterval {
		interval = eventsStreamMinHeartbeatInterval
	}
	if interval > eventsStreamMaxHeartbeatInterval {
		interval = eventsStreamMaxHeartbeatInterval
	}
	return interval
}

func eventsStreamStartCloseMonitor(ctx context.Context, stream *yamux.Stream) (context.Context, func()) {
	streamCtx, cancel := context.WithCancel(ctx)
	stopAfterCancel := context.AfterFunc(streamCtx, func() { _ = stream.Close() })
	exited := make(chan struct{})
	go func() {
		defer close(exited)
		defer cancel()
		buf := make([]byte, 32*1024)
		for {
			if streamCtx.Err() != nil {
				return
			}
			// yamux Close is half-close and does not guarantee that a blocked Read
			// wakes immediately. A short read deadline bounds cleanup while still
			// letting a remote close/reset terminate the monitor right away.
			_ = stream.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
			_, err := stream.Read(buf)
			if err == nil {
				continue // bytes are discarded; they are never logged or persisted
			}
			if errors.Is(err, yamux.ErrTimeout) {
				continue
			}
			return
		}
	}()
	cleanup := func() {
		cancel()
		stopAfterCancel()
		_ = stream.Close()
		<-exited
	}
	return streamCtx, cleanup
}

func eventsStreamCatchUpThrough(ctx context.Context, stream *yamux.Stream, journal EventsJournal, sessionID string, sinceSeq, throughSeq int64) (int64, error) {
	cursor := sinceSeq
	for cursor < throughSeq {
		if err := ctx.Err(); err != nil {
			return cursor, err
		}
		pageEnd := cursor + int64(eventsStreamCatchUpPageSize)
		if pageEnd > throughSeq || pageEnd < cursor {
			pageEnd = throughSeq
		}
		// Journal seq is contiguous, so the newest pageSize rows before
		// pageEnd+1 are exactly the next forward page. JournalBefore returns
		// them ascending and, unlike JournalSince, does not read large blob
		// bodies into memory merely to have eventsStreamWireEvent redact them.
		page, err := journal.JournalBefore(ctx, sessionID, pageEnd+1, eventsStreamCatchUpPageSize)
		if err != nil {
			return cursor, err
		}
		if page == nil {
			return cursor, fmt.Errorf("journal page query returned nil")
		}

		wireEvents := make([]protocol.JournalEvent, 0, len(page.Events))
		for _, ev := range page.Events {
			if ev.SessionID != sessionID {
				return cursor, fmt.Errorf("journal returned event for a different session")
			}
			if ev.Seq <= cursor {
				continue
			}
			if ev.Seq > pageEnd {
				break
			}
			if ev.Seq != cursor+1 {
				return cursor, fmt.Errorf("journal seq gap: next=%d have=%d", cursor+1, ev.Seq)
			}
			wireEvents = append(wireEvents, eventsStreamWireEvent(ev))
			cursor = ev.Seq
		}
		if cursor != pageEnd {
			return cursor, fmt.Errorf("journal ended at seq %d before page barrier %d", cursor, pageEnd)
		}
		// Durable catch-up is always emitted as journal frames. In the current
		// Wave 0 frame contract, snapshot is reserved for the ephemeral live
		// overlay (includeSnapshot), never a replacement for durable journal rows.
		for i := range wireEvents {
			ev := wireEvents[i]
			if err := eventsStreamWriteFrame(ctx, stream, protocol.EventStreamFrame{
				Type:       protocol.EventStreamFrameTypeJournal,
				SessionID:  sessionID,
				Event:      &ev,
				LastSeq:    ev.Seq,
				ServerTime: time.Now().UnixMilli(),
			}); err != nil {
				return cursor, err
			}
		}
	}
	return cursor, nil
}

func eventsStreamLiveLoop(ctx context.Context, stream *yamux.Stream, journal EventsJournal, sub *hostruntime.EventHubSubscription, sessionID string, initialCursor int64, heartbeatInterval time.Duration) error {
	cursor := initialCursor
	ticker := time.NewTicker(heartbeatInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			if err := eventsStreamWriteFrame(ctx, stream, protocol.EventStreamFrame{
				Type:                protocol.EventStreamFrameTypeHeartbeat,
				SessionID:           sessionID,
				LastSeq:             cursor,
				ServerTime:          time.Now().UnixMilli(),
				HeartbeatIntervalMs: heartbeatInterval.Milliseconds(),
			}); err != nil {
				return err
			}
		case batch, ok := <-sub.C():
			if !ok {
				if err := sub.Err(); err != nil {
					if errors.Is(err, hostruntime.ErrEventHubSlowConsumer) {
						return eventsStreamWriteErrorFrame(ctx, stream, sessionID, "resync_required", "event stream fell behind; resubscribe from the last durable seq", true)
					}
					return eventsStreamWriteErrorFrame(ctx, stream, sessionID, "subscription_closed", "live event subscription closed", true)
				}
				// A nil error means an orderly host/hub shutdown.
				return nil
			}
			if batch.ResyncRequired || batch.Err != nil {
				return eventsStreamWriteErrorFrame(ctx, stream, sessionID, "resync_required", "event stream fell behind; resubscribe from the last durable seq", true)
			}
			for _, ev := range batch.Events {
				if ev.SessionID != sessionID || ev.Seq <= cursor {
					continue
				}
				if ev.Seq > cursor+1 {
					// Publish notifications are after commit, but scheduler ordering can
					// still make a later notification arrive first. SQLite is the source
					// of truth: fill every missing seq before accepting the later live
					// event. Events already present in later hub batches are then skipped
					// as duplicates by the seq check above.
					next, err := eventsStreamCatchUpThrough(ctx, stream, journal, sessionID, cursor, ev.Seq)
					if err != nil {
						if ctx.Err() != nil {
							return ctx.Err()
						}
						return eventsStreamWriteErrorFrame(ctx, stream, sessionID, "journal_incomplete", "durable journal resynchronization failed", true)
					}
					cursor = next
					continue
				}
				wire := eventsStreamWireEvent(ev)
				if err := eventsStreamWriteFrame(ctx, stream, protocol.EventStreamFrame{
					Type:       protocol.EventStreamFrameTypeJournal,
					SessionID:  sessionID,
					Event:      &wire,
					LastSeq:    wire.Seq,
					ServerTime: time.Now().UnixMilli(),
				}); err != nil {
					return err
				}
				cursor = wire.Seq
			}
		}
	}
}

func eventsStreamWireEvent(ev store.JournalEvent) protocol.JournalEvent {
	payload := ev.PayloadJSON
	if ev.HasBlob {
		// The mobile journal contract uses hasBlob as the signal to fetch the
		// complete payload through journal.blob. Keeping the stream frame as
		// metadata preserves that bounded-size contract and avoids putting a
		// potentially multi-megabyte blob into every live fan-out. The payload is
		// not lost: it remains durable in host-local blob storage, while
		// LargeBlobPath itself is never exposed here.
		payload = ""
	}
	return protocol.JournalEvent{
		SessionID:   ev.SessionID,
		Seq:         ev.Seq,
		TurnID:      ev.TurnID,
		EventType:   ev.EventType,
		PayloadJSON: payload,
		HasBlob:     ev.HasBlob,
		CreatedAt:   ev.CreatedAt,
	}
}

func eventsStreamWriteErrorFrame(ctx context.Context, stream *yamux.Stream, sessionID, code, message string, terminal bool) error {
	return eventsStreamWriteFrame(ctx, stream, protocol.EventStreamFrame{
		Type:       protocol.EventStreamFrameTypeError,
		SessionID:  sessionID,
		ServerTime: time.Now().UnixMilli(),
		Code:       code,
		Message:    message,
		Terminal:   terminal,
	})
}

func eventsStreamWriteFrame(ctx context.Context, stream *yamux.Stream, frame protocol.EventStreamFrame) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	deadline := time.Now().Add(eventsStreamWriteTimeout)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}
	_ = stream.SetWriteDeadline(deadline)
	if err := protocol.WriteJSONLine(stream, frame); err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		return err
	}
	return nil
}
