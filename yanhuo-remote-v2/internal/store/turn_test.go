package store

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestStartAndFinishTurn(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	sess := mustCreateSession(t, st, "ws-1")

	turn, err := st.StartTurn(ctx, StartTurnInput{SessionID: sess.ID, UserPromptSummary: "fix the tests"})
	if err != nil {
		t.Fatalf("start turn: %v", err)
	}
	if turn.ID == "" {
		t.Fatal("expected generated turn id")
	}
	if turn.Status != TurnStatusRunning {
		t.Fatalf("expected running, got %q", turn.Status)
	}
	if turn.StartedAt == 0 {
		t.Fatal("expected started_at to be set")
	}
	if turn.EndedAt != 0 {
		t.Fatalf("expected no ended_at, got %d", turn.EndedAt)
	}
	if turn.InputTokens != nil || turn.OutputTokens != nil || turn.CostUSD != nil {
		t.Fatalf("expected nil metrics, got %+v", turn)
	}

	err = st.FinishTurn(ctx, turn.ID, FinishTurnInput{
		Status:       TurnStatusCompleted,
		StopReason:   "end_turn",
		InputTokens:  int64Ptr(1200),
		OutputTokens: int64Ptr(340),
		CostUSD:      float64Ptr(0.042),
	})
	if err != nil {
		t.Fatalf("finish turn: %v", err)
	}

	got, err := st.GetTurn(ctx, turn.ID)
	if err != nil {
		t.Fatalf("get turn: %v", err)
	}
	if got.Status != TurnStatusCompleted {
		t.Fatalf("expected completed, got %q", got.Status)
	}
	if got.StopReason != "end_turn" {
		t.Fatalf("expected stop reason, got %q", got.StopReason)
	}
	if got.InputTokens == nil || *got.InputTokens != 1200 {
		t.Fatalf("input tokens mismatch: %+v", got.InputTokens)
	}
	if got.OutputTokens == nil || *got.OutputTokens != 340 {
		t.Fatalf("output tokens mismatch: %+v", got.OutputTokens)
	}
	if got.CostUSD == nil || *got.CostUSD != 0.042 {
		t.Fatalf("cost mismatch: %+v", got.CostUSD)
	}
	if got.EndedAt == 0 {
		t.Fatal("expected ended_at to be set")
	}
	if got.UserPromptSummary != "fix the tests" {
		t.Fatalf("summary mismatch: %q", got.UserPromptSummary)
	}
}

func TestStartTurnMissingSession(t *testing.T) {
	st := openTestStore(t)
	_, err := st.StartTurn(context.Background(), StartTurnInput{SessionID: "missing"})
	if !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("expected ErrSessionNotFound, got %v", err)
	}
}

func TestFinishTurnErrors(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	sess := mustCreateSession(t, st, "ws-1")

	err := st.FinishTurn(ctx, "missing", FinishTurnInput{Status: TurnStatusCompleted})
	if !errors.Is(err, ErrTurnNotFound) {
		t.Fatalf("expected ErrTurnNotFound, got %v", err)
	}

	turn, err := st.StartTurn(ctx, StartTurnInput{SessionID: sess.ID})
	if err != nil {
		t.Fatalf("start turn: %v", err)
	}
	if err := st.FinishTurn(ctx, turn.ID, FinishTurnInput{}); err == nil {
		t.Fatal("expected error for empty status")
	}
	if err := st.FinishTurn(ctx, turn.ID, FinishTurnInput{Status: TurnStatusRunning}); err == nil {
		t.Fatal("expected error for running finish status")
	}

	// Failed validation above must leave the turn running and finishable.
	if err := st.FinishTurn(ctx, turn.ID, FinishTurnInput{Status: TurnStatusCompleted}); err != nil {
		t.Fatalf("finish turn: %v", err)
	}

	// A finished turn cannot be finished again.
	err = st.FinishTurn(ctx, turn.ID, FinishTurnInput{Status: TurnStatusCompleted})
	if !errors.Is(err, ErrTurnNotRunning) {
		t.Fatalf("expected ErrTurnNotRunning, got %v", err)
	}
}

func TestMarkInterruptedTurns(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	sessA := mustCreateSession(t, st, "ws-1")
	sessB := mustCreateSession(t, st, "ws-2")

	runningA, err := st.StartTurn(ctx, StartTurnInput{SessionID: sessA.ID})
	if err != nil {
		t.Fatalf("start turn a: %v", err)
	}
	runningB, err := st.StartTurn(ctx, StartTurnInput{SessionID: sessB.ID})
	if err != nil {
		t.Fatalf("start turn b: %v", err)
	}
	finished, err := st.StartTurn(ctx, StartTurnInput{SessionID: sessA.ID})
	if err != nil {
		t.Fatalf("start turn finished: %v", err)
	}
	if err := st.FinishTurn(ctx, finished.ID, FinishTurnInput{Status: TurnStatusCompleted}); err != nil {
		t.Fatalf("finish turn: %v", err)
	}

	n, err := st.MarkInterruptedTurns(ctx)
	if err != nil {
		t.Fatalf("mark interrupted: %v", err)
	}
	if n != 2 {
		t.Fatalf("expected 2 interrupted turns, got %d", n)
	}

	for _, id := range []string{runningA.ID, runningB.ID} {
		turn, err := st.GetTurn(ctx, id)
		if err != nil {
			t.Fatalf("get turn: %v", err)
		}
		if turn.Status != TurnStatusInterrupted {
			t.Fatalf("expected interrupted, got %q", turn.Status)
		}
		if turn.StopReason != StopReasonHostRestart {
			t.Fatalf("expected stop reason %q, got %q", StopReasonHostRestart, turn.StopReason)
		}
		if turn.EndedAt == 0 {
			t.Fatal("expected ended_at set by recovery")
		}
	}

	turn, err := st.GetTurn(ctx, finished.ID)
	if err != nil {
		t.Fatalf("get finished turn: %v", err)
	}
	if turn.Status != TurnStatusCompleted {
		t.Fatalf("finished turn was modified: %q", turn.Status)
	}

	// Recovery is idempotent: nothing running anymore.
	n, err = st.MarkInterruptedTurns(ctx)
	if err != nil {
		t.Fatalf("second mark interrupted: %v", err)
	}
	if n != 0 {
		t.Fatalf("expected 0 on second pass, got %d", n)
	}
}

func TestMarkInterruptedTurnsAfterRestart(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "restart.db")

	st, err := Open(ctx, path)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	sess, err := st.CreateSession(ctx, CreateSessionInput{WorkspaceID: "ws-1", ProfileID: "claude"})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	turn, err := st.StartTurn(ctx, StartTurnInput{SessionID: sess.ID})
	if err != nil {
		t.Fatalf("start turn: %v", err)
	}
	if _, err := st.AppendJournalEvent(ctx, AppendEventInput{
		SessionID: sess.ID, TurnID: turn.ID, EventType: "agent_delta", PayloadJSON: `{"text":"partial"}`,
	}); err != nil {
		t.Fatalf("append event: %v", err)
	}
	if _, err := st.AppendJournalEvent(ctx, AppendEventInput{SessionID: sess.ID, TurnID: turn.ID, EventType: "permission_request", PayloadJSON: `{"permission":{"requestId":77}}`}); err != nil {
		t.Fatal(err)
	}
	// Simulate the host process stopping without finishing the turn.
	if err := st.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}

	// Restart: reopen the same database file and run recovery.
	reopened, err := Open(ctx, path)
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}
	defer reopened.Close()

	n, err := reopened.MarkInterruptedTurns(ctx)
	if err != nil {
		t.Fatalf("mark interrupted: %v", err)
	}
	if n != 1 {
		t.Fatalf("expected 1 interrupted turn after restart, got %d", n)
	}

	got, err := reopened.GetTurn(ctx, turn.ID)
	if err != nil {
		t.Fatalf("get turn: %v", err)
	}
	if got.Status != TurnStatusInterrupted || got.StopReason != StopReasonHostRestart {
		t.Fatalf("unexpected turn after restart: %+v", got)
	}

	// The journal written before the restart survives intact.
	events, err := reopened.JournalSince(ctx, sess.ID, 0, 0)
	if err != nil {
		t.Fatalf("replay after restart: %v", err)
	}
	if len(events) != 4 || events[2].EventType != "permission_cancelled" || events[3].EventType != "turn_failed" {
		t.Fatalf("journal lost after restart: %+v", events)
	}

	// The recovered session keeps its sequence counter monotonic.
	ev, err := reopened.AppendJournalEvent(ctx, AppendEventInput{
		SessionID: sess.ID, EventType: "turn_interrupted", PayloadJSON: `{"reason":"host_restart"}`,
	})
	if err != nil {
		t.Fatalf("append after restart: %v", err)
	}
	if ev.Seq != 5 {
		t.Fatalf("expected seq 5 after restart, got %d", ev.Seq)
	}

	// An interrupted turn can no longer be finished.
	err = reopened.FinishTurn(ctx, turn.ID, FinishTurnInput{Status: TurnStatusCompleted})
	if !errors.Is(err, ErrTurnNotRunning) {
		t.Fatalf("expected ErrTurnNotRunning for interrupted turn, got %v", err)
	}
}

func TestRecoveryLegacyAndBlobApprovals(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)
	sess := mustCreateSession(t, st, "ws-1")
	turn, err := st.StartTurn(ctx, StartTurnInput{SessionID: sess.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = st.db.Exec("UPDATE turns SET status=?,stop_reason=? WHERE id=?", TurnStatusInterrupted, StopReasonHostRestart, turn.ID); err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(st.blobDir, 0700); err != nil {
		t.Fatal(err)
	}
	blob := filepath.Join(st.blobDir, "approval.json")
	if err = os.WriteFile(blob, []byte(`{"approvalId":"ap_blob","permission":{"requestId":77,"title":"`+strings.Repeat("x", 5000)+`"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	for _, in := range []AppendEventInput{
		{EventType: "permission_request", PayloadJSON: `{"approvalId":"sub_old","permission":{"requestId":"sub_old"}}`},
		{EventType: "permission_resolved", PayloadJSON: `{"raw":{"requestId":"sub_old"}}`},
		{EventType: "permission_request", LargeBlobPath: blob},
		{EventType: "permission_request", PayloadJSON: `{"approvalId":"sub_pending","permission":{"requestId":"sub_pending"}}`},
	} {
		in.SessionID = sess.ID
		if _, err = st.AppendJournalEvent(ctx, in); err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		if _, err = st.MarkInterruptedTurns(ctx); err != nil {
			t.Fatal(err)
		}
	}
	events, err := st.JournalSince(ctx, sess.ID, 4, 100)
	if err != nil || len(events) != 3 || events[2].EventType != "turn_failed" {
		t.Fatalf("%v %+v", err, events)
	}
	for _, id := range []string{"ap_blob", "sub_pending"} {
		if !strings.Contains(events[0].PayloadJSON+events[1].PayloadJSON, id) {
			t.Fatal(id)
		}
	}
}
