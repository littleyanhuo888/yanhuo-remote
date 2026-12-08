package store

import (
	"context"
	"errors"
	"testing"
)

func TestCreateAndGetSession(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()

	sess, err := st.CreateSession(ctx, CreateSessionInput{
		WorkspaceID:     "ws-1",
		ProfileID:       "claude",
		NativeSessionID: "native-abc",
		Title:           "fix the bug",
		ActiveModel:     "claude-opus-4",
		ActiveMode:      "code",
		ActiveEffort:    "max",
	})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	if sess.ID == "" {
		t.Fatal("expected generated session id")
	}
	if sess.Status != SessionStatusActive {
		t.Fatalf("expected status active, got %q", sess.Status)
	}
	if sess.LastSeq != 0 {
		t.Fatalf("expected last seq 0, got %d", sess.LastSeq)
	}
	if sess.CreatedAt == 0 || sess.UpdatedAt == 0 {
		t.Fatal("expected timestamps to be set")
	}
	if sess.ClosedAt != 0 {
		t.Fatalf("expected no closed_at, got %d", sess.ClosedAt)
	}

	got, err := st.GetSession(ctx, sess.ID)
	if err != nil {
		t.Fatalf("get session: %v", err)
	}
	if got.ID != sess.ID || got.WorkspaceID != "ws-1" || got.ProfileID != "claude" {
		t.Fatalf("roundtrip mismatch: %+v", got)
	}
	if got.NativeSessionID != "native-abc" || got.Title != "fix the bug" {
		t.Fatalf("optional fields mismatch: %+v", got)
	}
	if got.ActiveModel != "claude-opus-4" || got.ActiveMode != "code" || got.ActiveEffort != "max" {
		t.Fatalf("active fields mismatch: %+v", got)
	}
}

func TestCreateSessionValidation(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()

	if _, err := st.CreateSession(ctx, CreateSessionInput{ProfileID: "claude"}); err == nil {
		t.Fatal("expected error for missing workspace id")
	}
	if _, err := st.CreateSession(ctx, CreateSessionInput{WorkspaceID: "ws-1"}); err == nil {
		t.Fatal("expected error for missing profile id")
	}
}

func TestCreateSessionExplicitIDAndDuplicate(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()

	in := CreateSessionInput{ID: "sess-fixed", WorkspaceID: "ws-1", ProfileID: "claude"}
	sess, err := st.CreateSession(ctx, in)
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	if sess.ID != "sess-fixed" {
		t.Fatalf("expected explicit id, got %q", sess.ID)
	}
	if _, err := st.CreateSession(ctx, in); err == nil {
		t.Fatal("expected error for duplicate id")
	}
}

func TestGetSessionNotFound(t *testing.T) {
	st := openTestStore(t)
	_, err := st.GetSession(context.Background(), "missing")
	if !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("expected ErrSessionNotFound, got %v", err)
	}
}

func TestListSessions(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()

	a := mustCreateSession(t, st, "ws-1")
	b := mustCreateSession(t, st, "ws-1")
	c := mustCreateSession(t, st, "ws-2")
	if err := st.UpdateSessionStatus(ctx, c.ID, SessionStatusClosed); err != nil {
		t.Fatalf("close session: %v", err)
	}

	all, err := st.ListSessions(ctx, ListSessionsFilter{})
	if err != nil {
		t.Fatalf("list all: %v", err)
	}
	if len(all) != 3 {
		t.Fatalf("expected 3 sessions, got %d", len(all))
	}

	ws1, err := st.ListSessions(ctx, ListSessionsFilter{WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatalf("list ws-1: %v", err)
	}
	if len(ws1) != 2 {
		t.Fatalf("expected 2 sessions in ws-1, got %d", len(ws1))
	}
	for _, sess := range ws1 {
		if sess.WorkspaceID != "ws-1" {
			t.Fatalf("unexpected workspace %q", sess.WorkspaceID)
		}
	}

	closed, err := st.ListSessions(ctx, ListSessionsFilter{Status: SessionStatusClosed})
	if err != nil {
		t.Fatalf("list closed: %v", err)
	}
	if len(closed) != 1 || closed[0].ID != c.ID {
		t.Fatalf("expected only session c closed, got %+v", closed)
	}

	limited, err := st.ListSessions(ctx, ListSessionsFilter{Limit: 1})
	if err != nil {
		t.Fatalf("list limited: %v", err)
	}
	if len(limited) != 1 {
		t.Fatalf("expected 1 session with limit, got %d", len(limited))
	}

	// Ordering is by updated_at descending. Timestamps are controlled directly
	// because creation and closing can share the same millisecond.
	for id, ts := range map[string]int64{a.ID: 1000, b.ID: 3000, c.ID: 2000} {
		if _, err := st.db.ExecContext(ctx, `UPDATE sessions SET updated_at = ? WHERE id = ?`, ts, id); err != nil {
			t.Fatalf("set updated_at: %v", err)
		}
	}
	ordered, err := st.ListSessions(ctx, ListSessionsFilter{})
	if err != nil {
		t.Fatalf("list ordered: %v", err)
	}
	want := []string{b.ID, c.ID, a.ID}
	for i, id := range want {
		if ordered[i].ID != id {
			t.Fatalf("position %d: expected %q, got %q", i, id, ordered[i].ID)
		}
	}
}

func TestUpdateSessionStatus(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()

	sess := mustCreateSession(t, st, "ws-1")
	if err := st.UpdateSessionStatus(ctx, sess.ID, SessionStatusClosed); err != nil {
		t.Fatalf("close session: %v", err)
	}
	got, err := st.GetSession(ctx, sess.ID)
	if err != nil {
		t.Fatalf("get session: %v", err)
	}
	if got.Status != SessionStatusClosed {
		t.Fatalf("expected closed, got %q", got.Status)
	}
	if got.ClosedAt == 0 {
		t.Fatal("expected closed_at to be set")
	}

	if err := st.UpdateSessionStatus(ctx, sess.ID, SessionStatusActive); err != nil {
		t.Fatalf("reopen session: %v", err)
	}
	got, err = st.GetSession(ctx, sess.ID)
	if err != nil {
		t.Fatalf("get session: %v", err)
	}
	if got.ClosedAt != 0 {
		t.Fatalf("expected closed_at cleared on reopen, got %d", got.ClosedAt)
	}

	if err := st.UpdateSessionStatus(ctx, "missing", SessionStatusClosed); !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("expected ErrSessionNotFound, got %v", err)
	}
	if err := st.UpdateSessionStatus(ctx, sess.ID, ""); err == nil {
		t.Fatal("expected error for empty status")
	}
}
