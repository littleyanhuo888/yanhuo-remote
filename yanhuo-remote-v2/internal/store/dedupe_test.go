package store

import (
	"context"
	"testing"
	"time"
)

func TestCommandDedupeRoundtrip(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()

	if err := st.RememberCommand(ctx, "cmd-1", "sess-1", `{"ok":true}`); err != nil {
		t.Fatalf("remember: %v", err)
	}

	resp, found, err := st.LookupCommand(ctx, "cmd-1", "sess-1")
	if err != nil {
		t.Fatalf("lookup: %v", err)
	}
	if !found {
		t.Fatal("expected command to be found")
	}
	if resp != `{"ok":true}` {
		t.Fatalf("response mismatch: %q", resp)
	}
}

func TestCommandDedupeMiss(t *testing.T) {
	st := openTestStore(t)
	resp, found, err := st.LookupCommand(context.Background(), "never-seen", "sess-1")
	if err != nil {
		t.Fatalf("lookup: %v", err)
	}
	if found {
		t.Fatalf("expected miss, got %q", resp)
	}
}

func TestCommandDedupeOverwrite(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()

	if err := st.RememberCommand(ctx, "cmd-1", "sess-1", `{"v":1}`); err != nil {
		t.Fatalf("remember first: %v", err)
	}
	if err := st.RememberCommand(ctx, "cmd-1", "sess-1", `{"v":2}`); err != nil {
		t.Fatalf("remember second: %v", err)
	}

	resp, found, err := st.LookupCommand(ctx, "cmd-1", "sess-1")
	if err != nil {
		t.Fatalf("lookup: %v", err)
	}
	if !found || resp != `{"v":2}` {
		t.Fatalf("expected overwritten response, got found=%v resp=%q", found, resp)
	}
}

func TestCommandDedupeExpiry(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()

	// Insert a record older than the 24h dedupe window directly.
	old := time.Now().Add(-25 * time.Hour).UnixMilli()
	_, err := st.db.ExecContext(ctx,
		`INSERT INTO command_dedupe(command_id, session_id, response_json, created_at) VALUES(?,?,?,?)`,
		"cmd-old", "sess-1", `{"stale":true}`, old)
	if err != nil {
		t.Fatalf("insert old record: %v", err)
	}

	if _, found, err := st.LookupCommand(ctx, "cmd-old", "sess-1"); err != nil {
		t.Fatalf("lookup old: %v", err)
	} else if found {
		t.Fatal("expected expired command to be treated as unknown")
	}

	// A record inside the window is still valid.
	recent := time.Now().Add(-23 * time.Hour).UnixMilli()
	_, err = st.db.ExecContext(ctx,
		`INSERT INTO command_dedupe(command_id, session_id, response_json, created_at) VALUES(?,?,?,?)`,
		"cmd-recent", "sess-1", `{"fresh":true}`, recent)
	if err != nil {
		t.Fatalf("insert recent record: %v", err)
	}
	if _, found, err := st.LookupCommand(ctx, "cmd-recent", "sess-1"); err != nil {
		t.Fatalf("lookup recent: %v", err)
	} else if !found {
		t.Fatal("expected recent command to be found")
	}
}

func TestCommandDedupeRejectsDifferentSession(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if err := st.RememberCommand(ctx, "cmd-shared", "sess-1", `{"ok":true}`); err != nil {
		t.Fatalf("remember: %v", err)
	}
	if _, found, err := st.LookupCommand(ctx, "cmd-shared", "sess-2"); err == nil {
		t.Fatal("expected a cross-session command id conflict")
	} else if found {
		t.Fatal("cross-session conflict must not replay the cached response")
	}
	if _, found, err := st.LookupCommand(ctx, "cmd-shared", "sess-1"); err != nil || !found {
		t.Fatalf("same-session replay failed: found=%v err=%v", found, err)
	}
}
