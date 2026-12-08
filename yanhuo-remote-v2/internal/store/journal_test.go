package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
)

func TestAppendJournalEventSeqContiguous(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	sess := mustCreateSession(t, st, "ws-1")

	const count = 50
	for i := 1; i <= count; i++ {
		ev, err := st.AppendJournalEvent(ctx, AppendEventInput{
			SessionID:   sess.ID,
			EventType:   "agent_delta",
			PayloadJSON: fmt.Sprintf(`{"i":%d}`, i),
		})
		if err != nil {
			t.Fatalf("append event %d: %v", i, err)
		}
		if ev.Seq != int64(i) {
			t.Fatalf("expected seq %d, got %d", i, ev.Seq)
		}
		if ev.CreatedAt == 0 {
			t.Fatal("expected created_at to be set")
		}
	}

	got, err := st.GetSession(ctx, sess.ID)
	if err != nil {
		t.Fatalf("get session: %v", err)
	}
	if got.LastSeq != count {
		t.Fatalf("expected last_seq %d, got %d", count, got.LastSeq)
	}

	events, err := st.JournalSince(ctx, sess.ID, 0, 0)
	if err != nil {
		t.Fatalf("replay: %v", err)
	}
	if len(events) != count {
		t.Fatalf("expected %d events, got %d", count, len(events))
	}
	for i, ev := range events {
		if ev.Seq != int64(i+1) {
			t.Fatalf("gap or reorder at index %d: seq %d", i, ev.Seq)
		}
	}
}

func TestJournalSeqIndependentPerSession(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	a := mustCreateSession(t, st, "ws-1")
	b := mustCreateSession(t, st, "ws-1")

	for i := 1; i <= 3; i++ {
		evA, err := st.AppendJournalEvent(ctx, AppendEventInput{SessionID: a.ID, EventType: "x", PayloadJSON: "{}"})
		if err != nil {
			t.Fatalf("append a: %v", err)
		}
		evB, err := st.AppendJournalEvent(ctx, AppendEventInput{SessionID: b.ID, EventType: "x", PayloadJSON: "{}"})
		if err != nil {
			t.Fatalf("append b: %v", err)
		}
		if evA.Seq != int64(i) || evB.Seq != int64(i) {
			t.Fatalf("expected independent seqs %d, got a=%d b=%d", i, evA.Seq, evB.Seq)
		}
	}
}

func TestAppendJournalEventConcurrent(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	sess := mustCreateSession(t, st, "ws-1")

	const workers = 4
	const perWorker = 25
	var wg sync.WaitGroup
	errCh := make(chan error, workers*perWorker)
	seqCh := make(chan int64, workers*perWorker)
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := 0; i < perWorker; i++ {
				ev, err := st.AppendJournalEvent(ctx, AppendEventInput{
					SessionID:   sess.ID,
					EventType:   "agent_delta",
					PayloadJSON: fmt.Sprintf(`{"worker":%d,"i":%d}`, worker, i),
				})
				if err != nil {
					errCh <- err
					return
				}
				seqCh <- ev.Seq
			}
		}(w)
	}
	wg.Wait()
	close(errCh)
	close(seqCh)

	for err := range errCh {
		t.Fatalf("concurrent append: %v", err)
	}
	seen := map[int64]bool{}
	for seq := range seqCh {
		if seen[seq] {
			t.Fatalf("duplicate seq %d", seq)
		}
		seen[seq] = true
	}
	for seq := int64(1); seq <= workers*perWorker; seq++ {
		if !seen[seq] {
			t.Fatalf("missing seq %d", seq)
		}
	}
}

func TestJournalSinceCursorReplay(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	sess := mustCreateSession(t, st, "ws-1")

	const count = 10
	for i := 0; i < count; i++ {
		if _, err := st.AppendJournalEvent(ctx, AppendEventInput{
			SessionID:   sess.ID,
			EventType:   "agent_delta",
			PayloadJSON: fmt.Sprintf(`{"i":%d}`, i),
		}); err != nil {
			t.Fatalf("append: %v", err)
		}
	}

	// Replay from the middle.
	events, err := st.JournalSince(ctx, sess.ID, 6, 0)
	if err != nil {
		t.Fatalf("since 6: %v", err)
	}
	if len(events) != 4 {
		t.Fatalf("expected 4 events after seq 6, got %d", len(events))
	}
	if events[0].Seq != 7 || events[3].Seq != 10 {
		t.Fatalf("unexpected cursor window: first=%d last=%d", events[0].Seq, events[3].Seq)
	}

	// Paged replay reconstructs the full stream.
	var replayed []JournalEvent
	var cursor int64
	for {
		page, err := st.JournalSince(ctx, sess.ID, cursor, 3)
		if err != nil {
			t.Fatalf("page replay: %v", err)
		}
		if len(page) == 0 {
			break
		}
		replayed = append(replayed, page...)
		cursor = page[len(page)-1].Seq
	}
	if len(replayed) != count {
		t.Fatalf("expected %d replayed events, got %d", count, len(replayed))
	}
	for i, ev := range replayed {
		if ev.Seq != int64(i+1) {
			t.Fatalf("paged replay broken at index %d: seq %d", i, ev.Seq)
		}
	}

	// Cursor past the end replays nothing.
	events, err = st.JournalSince(ctx, sess.ID, 999, 0)
	if err != nil {
		t.Fatalf("since 999: %v", err)
	}
	if len(events) != 0 {
		t.Fatalf("expected empty replay, got %d events", len(events))
	}

	// Unknown session replays empty without error.
	events, err = st.JournalSince(ctx, "missing", 0, 0)
	if err != nil {
		t.Fatalf("since unknown: %v", err)
	}
	if len(events) != 0 {
		t.Fatalf("expected empty replay for unknown session, got %d", len(events))
	}
}

func TestAppendJournalEventMissingSession(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()

	_, err := st.AppendJournalEvent(ctx, AppendEventInput{
		SessionID:   "missing",
		EventType:   "agent_delta",
		PayloadJSON: "{}",
	})
	if !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("expected ErrSessionNotFound, got %v", err)
	}
}

func TestAppendJournalEventValidation(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	sess := mustCreateSession(t, st, "ws-1")

	cases := []AppendEventInput{
		{SessionID: "", EventType: "x", PayloadJSON: "{}"},
		{SessionID: sess.ID, EventType: "", PayloadJSON: "{}"},
		{SessionID: sess.ID, EventType: "x"},
	}
	for i, in := range cases {
		if _, err := st.AppendJournalEvent(ctx, in); err == nil {
			t.Fatalf("case %d: expected validation error", i)
		}
	}

	// Validation failures must not consume sequence numbers.
	ev, err := st.AppendJournalEvent(ctx, AppendEventInput{SessionID: sess.ID, EventType: "x", PayloadJSON: "{}"})
	if err != nil {
		t.Fatalf("append after validation failures: %v", err)
	}
	if ev.Seq != 1 {
		t.Fatalf("validation failures consumed seqs, first valid seq is %d", ev.Seq)
	}
}

func TestJournalEventLargeBlobPath(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	sess := mustCreateSession(t, st, "ws-1")

	bigPayload := `{"data":"` + strings.Repeat("x", InlinePayloadLimit) + `"}`
	if len(bigPayload) <= InlinePayloadLimit {
		t.Fatalf("test payload not large enough: %d bytes", len(bigPayload))
	}

	// Oversized payload with a blob path: both are persisted.
	ev, err := st.AppendJournalEvent(ctx, AppendEventInput{
		SessionID:     sess.ID,
		EventType:     "tool_result",
		PayloadJSON:   `{"preview":"..."}`,
		LargeBlobPath: "blobs/sha256-abc123",
	})
	if err != nil {
		t.Fatalf("append blobbed event: %v", err)
	}
	if ev.LargeBlobPath != "blobs/sha256-abc123" {
		t.Fatalf("expected blob path in returned event, got %q", ev.LargeBlobPath)
	}

	// An oversized inline payload is still accepted so events are never lost.
	if _, err := st.AppendJournalEvent(ctx, AppendEventInput{
		SessionID:   sess.ID,
		EventType:   "tool_result",
		PayloadJSON: bigPayload,
	}); err != nil {
		t.Fatalf("append oversized inline payload: %v", err)
	}

	events, err := st.JournalSince(ctx, sess.ID, 0, 0)
	if err != nil {
		t.Fatalf("replay: %v", err)
	}
	if len(events) != 2 {
		t.Fatalf("expected 2 events, got %d", len(events))
	}
	if events[0].LargeBlobPath != "blobs/sha256-abc123" {
		t.Fatalf("blob path not persisted: %q", events[0].LargeBlobPath)
	}
	if events[0].PayloadJSON != `{"preview":"..."}` {
		t.Fatalf("inline preview not persisted: %q", events[0].PayloadJSON)
	}
	if events[1].LargeBlobPath != "" {
		t.Fatalf("expected empty blob path, got %q", events[1].LargeBlobPath)
	}
	if events[1].PayloadJSON != bigPayload {
		t.Fatalf("oversized payload not round-tripped: %d bytes", len(events[1].PayloadJSON))
	}
}

func TestJournalEventTurnAssociation(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	sess := mustCreateSession(t, st, "ws-1")

	turn, err := st.StartTurn(ctx, StartTurnInput{SessionID: sess.ID, UserPromptSummary: "hello"})
	if err != nil {
		t.Fatalf("start turn: %v", err)
	}
	if _, err := st.AppendJournalEvent(ctx, AppendEventInput{
		SessionID:   sess.ID,
		TurnID:      turn.ID,
		EventType:   "user_prompt",
		PayloadJSON: `{"text":"hello"}`,
	}); err != nil {
		t.Fatalf("append: %v", err)
	}

	events, err := st.JournalSince(ctx, sess.ID, 0, 0)
	if err != nil {
		t.Fatalf("replay: %v", err)
	}
	if len(events) != 1 || events[0].TurnID != turn.ID {
		t.Fatalf("expected turn id %q on event, got %+v", turn.ID, events)
	}
}
