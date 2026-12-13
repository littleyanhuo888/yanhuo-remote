package runtime

import (
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"yanhuo-remote-v2/internal/store"
)

func eventHubTestEvent(sessionID string, seq int64, payload string) store.JournalEvent {
	return store.JournalEvent{
		SessionID:   sessionID,
		Seq:         seq,
		EventType:   "agent_message_chunk",
		PayloadJSON: payload,
		CreatedAt:   1000 + seq,
	}
}

func eventHubReceiveBatch(t *testing.T, sub *EventHubSubscription) EventHubBatch {
	t.Helper()
	select {
	case batch, ok := <-sub.C():
		if !ok {
			t.Fatalf("subscription closed before batch; err=%v", sub.Err())
		}
		return batch
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for event batch")
		return EventHubBatch{}
	}
}

func eventHubAssertBatchEvents(t *testing.T, batch EventHubBatch, wantPayloads []string) {
	t.Helper()
	if len(batch.Events) != len(wantPayloads) {
		t.Fatalf("batch length=%d, want %d: %+v", len(batch.Events), len(wantPayloads), batch)
	}
	for i, ev := range batch.Events {
		if ev.PayloadJSON != wantPayloads[i] {
			t.Fatalf("event %d payload=%q, want %q", i, ev.PayloadJSON, wantPayloads[i])
		}
		if ev.Seq != int64(i+1) {
			t.Fatalf("event %d seq=%d, want %d", i, ev.Seq, i+1)
		}
	}
	if batch.FirstSeq != 1 || batch.LastSeq != int64(len(wantPayloads)) {
		t.Fatalf("batch cursors first=%d last=%d", batch.FirstSeq, batch.LastSeq)
	}
}

func TestEventHubBatchesToMultipleSubscribers(t *testing.T) {
	hub := NewEventHub(EventHubOptions{BatchWindow: time.Hour})
	defer hub.Shutdown()

	sub1, err := hub.Subscribe("s1")
	if err != nil {
		t.Fatal(err)
	}
	sub2, err := hub.Subscribe("s1")
	if err != nil {
		t.Fatal(err)
	}
	for seq := int64(1); seq <= 3; seq++ {
		if err := hub.Publish(eventHubTestEvent("s1", seq, fmt.Sprintf("chunk-%d", seq))); err != nil {
			t.Fatal(err)
		}
	}
	hub.eventHubFlushAll()

	want := []string{"chunk-1", "chunk-2", "chunk-3"}
	for name, sub := range map[string]*EventHubSubscription{"sub1": sub1, "sub2": sub2} {
		batch := eventHubReceiveBatch(t, sub)
		if batch.SessionID != "s1" {
			t.Fatalf("%s session=%q", name, batch.SessionID)
		}
		eventHubAssertBatchEvents(t, batch, want)
		// Each payload is still a separate journal event. The hub must batch
		// transport delivery, not concatenate chunks into one synthetic body.
		if batch.Events[0].PayloadJSON == "chunk-1chunk-2chunk-3" || len(batch.Events) == 1 {
			t.Fatalf("%s payloads were textually merged: %+v", name, batch.Events)
		}
	}
}

func TestEventHubSortsSeqWithinBatch(t *testing.T) {
	hub := NewEventHub(EventHubOptions{BatchWindow: time.Hour})
	defer hub.Shutdown()
	sub, err := hub.Subscribe("s")
	if err != nil {
		t.Fatal(err)
	}
	// Correct wiring publishes in journal commit order. This defensive input
	// verifies that scheduler reordering inside one batching window cannot put
	// seq backwards on the subscriber-visible batch.
	for _, seq := range []int64{2, 1, 3} {
		if err := hub.Publish(eventHubTestEvent("s", seq, fmt.Sprintf("p%d", seq))); err != nil {
			t.Fatal(err)
		}
	}
	hub.eventHubFlushAll()
	batch := eventHubReceiveBatch(t, sub)
	for i, want := range []int64{1, 2, 3} {
		if batch.Events[i].Seq != want {
			t.Fatalf("seq order=%d,%d,%d", batch.Events[0].Seq, batch.Events[1].Seq, batch.Events[2].Seq)
		}
	}
}

func TestEventHubSessionIsolationAndUnsubscribe(t *testing.T) {
	hub := NewEventHub(EventHubOptions{BatchWindow: time.Hour})
	defer hub.Shutdown()
	subA, err := hub.Subscribe("a")
	if err != nil {
		t.Fatal(err)
	}
	subB, err := hub.Subscribe("b")
	if err != nil {
		t.Fatal(err)
	}

	if err := hub.Publish(eventHubTestEvent("a", 1, "for-a")); err != nil {
		t.Fatal(err)
	}
	hub.eventHubFlushAll()
	batchA := eventHubReceiveBatch(t, subA)
	if len(batchA.Events) != 1 || batchA.Events[0].PayloadJSON != "for-a" {
		t.Fatalf("unexpected batch for a: %+v", batchA)
	}
	select {
	case batch, ok := <-subB.C():
		t.Fatalf("session b received foreign batch %+v (open=%v)", batch, ok)
	default:
	}

	subB.Close()
	select {
	case _, ok := <-subB.C():
		if ok {
			t.Fatal("unsubscribed channel yielded another batch")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("unsubscribe did not close channel")
	}
	if err := hub.Publish(eventHubTestEvent("b", 1, "not-delivered")); err != nil {
		t.Fatal(err)
	}
	hub.eventHubFlushAll()
	select {
	case batch, ok := <-subB.C():
		if ok {
			t.Fatalf("closed subscription yielded %+v", batch)
		}
	default:
	}
}

func TestEventHubSlowConsumerDoesNotBlockPublisher(t *testing.T) {
	hub := NewEventHub(EventHubOptions{
		BatchWindow:                time.Hour,
		SubscriberBufferBatches:    1,
		MaxPendingEventsPerSession: 2,
	})
	defer hub.Shutdown()
	sub, err := hub.Subscribe("s")
	if err != nil {
		t.Fatal(err)
	}
	if err := hub.Publish(eventHubTestEvent("s", 1, "p1")); err != nil {
		t.Fatal(err)
	}
	if err := hub.Publish(eventHubTestEvent("s", 2, "p2")); err != nil {
		t.Fatal(err)
	}
	// The first forced flush occupies the only subscriber slot. The second
	// forced flush must terminate that subscriber instead of backpressuring the
	// journal publisher.
	done := make(chan error, 1)
	go func() {
		if err := hub.Publish(eventHubTestEvent("s", 3, "p3")); err != nil {
			done <- err
			return
		}
		done <- hub.Publish(eventHubTestEvent("s", 4, "p4"))
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("publisher blocked behind a slow consumer")
	}

	batch := eventHubReceiveBatch(t, sub)
	if !batch.ResyncRequired {
		t.Fatalf("overflow batch is not an explicit resync marker: %+v", batch)
	}
	if !errors.Is(batch.Err, ErrEventHubSlowConsumer) {
		t.Fatalf("overflow batch err=%v, want slow-consumer error", batch.Err)
	}
	if batch.LastSeq != 4 {
		t.Fatalf("resync marker lastSeq=%d, want 4", batch.LastSeq)
	}
	if !errors.Is(sub.Err(), ErrEventHubSlowConsumer) {
		t.Fatalf("subscription err=%v, want slow-consumer error", sub.Err())
	}
	select {
	case _, ok := <-sub.C():
		if ok {
			t.Fatal("terminated subscription yielded data after resync marker")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("terminated subscription channel was not closed")
	}
}

func TestEventHubCloseCleanup(t *testing.T) {
	hub := NewEventHub(EventHubOptions{BatchWindow: time.Hour})
	sub1, err := hub.Subscribe("s1")
	if err != nil {
		t.Fatal(err)
	}
	sub2, err := hub.Subscribe("s2")
	if err != nil {
		t.Fatal(err)
	}
	if err := hub.Close(); err != nil {
		t.Fatal(err)
	}
	if err := hub.Close(); err != nil {
		t.Fatal("second close", err)
	}
	for name, sub := range map[string]*EventHubSubscription{"s1": sub1, "s2": sub2} {
		select {
		case _, ok := <-sub.C():
			if ok {
				t.Fatalf("%s channel yielded after shutdown", name)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("%s channel was not closed during shutdown", name)
		}
		if sub.Err() != nil {
			t.Fatalf("%s orderly shutdown err=%v", name, sub.Err())
		}
	}
	if _, err := hub.Subscribe("late"); !errors.Is(err, ErrEventHubClosed) {
		t.Fatalf("subscribe after close err=%v", err)
	}
	if err := hub.Publish(eventHubTestEvent("s1", 1, "late")); !errors.Is(err, ErrEventHubClosed) {
		t.Fatalf("publish after close err=%v", err)
	}
}

func TestEventHubConcurrentPublishSubscribe(t *testing.T) {
	hub := NewEventHub(EventHubOptions{
		BatchWindow:                2 * time.Millisecond,
		SubscriberBufferBatches:    128,
		MaxPendingEventsPerSession: 16,
	})
	defer hub.Shutdown()

	const sessions = 3
	const eventsPerSession = 40
	type consumerResult struct {
		count   int
		inOrder bool
		err     error
	}
	results := make(chan consumerResult, sessions)
	var consumers sync.WaitGroup

	for sessionIndex := 0; sessionIndex < sessions; sessionIndex++ {
		sessionID := fmt.Sprintf("s%d", sessionIndex)
		sub, err := hub.Subscribe(sessionID)
		if err != nil {
			t.Fatal(err)
		}
		consumers.Add(1)
		go func(sub *EventHubSubscription) {
			defer consumers.Done()
			count := 0
			lastSeq := int64(0)
			inOrder := true
			for count < eventsPerSession {
				select {
				case batch, ok := <-sub.C():
					if !ok {
						results <- consumerResult{count: count, inOrder: inOrder, err: fmt.Errorf("closed after %d events: %w", count, sub.Err())}
						return
					}
					for _, ev := range batch.Events {
						if ev.Seq <= lastSeq {
							inOrder = false
						}
						lastSeq = ev.Seq
						count++
					}
				case <-time.After(3 * time.Second):
					results <- consumerResult{count: count, inOrder: inOrder, err: fmt.Errorf("timeout after %d events", count)}
					return
				}
			}
			results <- consumerResult{count: count, inOrder: inOrder}
		}(sub)
	}

	var publishers sync.WaitGroup
	for sessionIndex := 0; sessionIndex < sessions; sessionIndex++ {
		sessionID := fmt.Sprintf("s%d", sessionIndex)
		publishers.Add(1)
		go func() {
			defer publishers.Done()
			for seq := int64(1); seq <= eventsPerSession; seq++ {
				_ = hub.Publish(eventHubTestEvent(sessionID, seq, fmt.Sprintf("%s/%d", sessionID, seq)))
			}
		}()
		// Concurrently create and discard subscribers while publishing. They are
		// deliberately not read; overflow must terminate only them and must not
		// disturb the active consumer or block publishers.
		publishers.Add(1)
		go func() {
			defer publishers.Done()
			for i := 0; i < 4; i++ {
				extra, err := hub.Subscribe(sessionID)
				if err == nil {
					extra.Close()
				}
			}
		}()
	}
	publishers.Wait()
	consumers.Wait()
	for i := 0; i < sessions; i++ {
		result := <-results
		if result.err != nil {
			t.Fatal(result.err)
		}
		if result.count != eventsPerSession || !result.inOrder {
			t.Fatalf("consumer result count=%d inOrder=%v", result.count, result.inOrder)
		}
	}
}
