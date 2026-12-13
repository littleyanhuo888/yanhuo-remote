package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func boolPtr(v bool) *bool       { return &v }
func stringPtr(v string) *string { return &v }

func TestLegacySessionsGainPinnedArchivedColumns(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "legacy.db")
	legacy, err := sql.Open("sqlite", "file:"+filepath.ToSlash(path))
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	_, err = legacy.ExecContext(ctx, `CREATE TABLE sessions (
		id TEXT PRIMARY KEY,
		workspace_id TEXT NOT NULL,
		profile_id TEXT NOT NULL,
		native_session_id TEXT,
		title TEXT,
		status TEXT NOT NULL,
		active_model TEXT,
		active_mode TEXT,
		active_effort TEXT,
		last_seq INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		closed_at INTEGER
	)`)
	if err != nil {
		t.Fatalf("create legacy sessions table: %v", err)
	}
	if _, err := legacy.ExecContext(ctx,
		`INSERT INTO sessions(id, workspace_id, profile_id, title, status, last_seq, created_at, updated_at)
		 VALUES('legacy-session', 'ws-legacy', 'claude', 'legacy', 'active', 0, 1, 1)`); err != nil {
		t.Fatalf("insert legacy session: %v", err)
	}
	if err := legacy.Close(); err != nil {
		t.Fatalf("close legacy db: %v", err)
	}

	st := openStoreAt(t, path)
	sess, err := st.GetSession(ctx, "legacy-session")
	if err != nil {
		t.Fatalf("get migrated session: %v", err)
	}
	if sess.Pinned {
		t.Fatal("legacy session should default to unpinned")
	}
	if sess.ArchivedAt != 0 {
		t.Fatalf("legacy session should default to unarchived, got %d", sess.ArchivedAt)
	}

	// Exercise the new columns and then reopen to prove the migration is idempotent.
	if _, err := st.UpdateSessionMeta(ctx, sess.ID, UpdateSessionMetaInput{Pinned: boolPtr(true), Archived: boolPtr(true)}); err != nil {
		t.Fatalf("update migrated metadata: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("close migrated store: %v", err)
	}
	reopened := openStoreAt(t, path)
	sess, err = reopened.GetSession(ctx, "legacy-session")
	if err != nil {
		t.Fatalf("get session after reopen: %v", err)
	}
	if !sess.Pinned || sess.ArchivedAt == 0 {
		t.Fatalf("metadata not preserved after reopen: %+v", sess)
	}
}

func TestJournalBeforePagination(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	sess := mustCreateSession(t, st, "ws-1")

	for i := 1; i <= 10; i++ {
		if _, err := st.AppendJournalEvent(ctx, AppendEventInput{
			SessionID:   sess.ID,
			EventType:   "agent_delta",
			PayloadJSON: fmt.Sprintf(`{"i":%d}`, i),
		}); err != nil {
			t.Fatalf("append %d: %v", i, err)
		}
	}

	page, err := st.JournalBefore(ctx, sess.ID, 0, 3)
	if err != nil {
		t.Fatalf("latest page: %v", err)
	}
	assertJournalSeqs(t, page.Events, []int64{8, 9, 10})
	if !page.HasMore {
		t.Fatal("latest page should report older events")
	}

	page, err = st.JournalBefore(ctx, sess.ID, page.Events[0].Seq, 3)
	if err != nil {
		t.Fatalf("second page: %v", err)
	}
	assertJournalSeqs(t, page.Events, []int64{5, 6, 7})
	if !page.HasMore {
		t.Fatal("second page should report older events")
	}

	page, err = st.JournalBefore(ctx, sess.ID, 5, 3)
	if err != nil {
		t.Fatalf("third page: %v", err)
	}
	assertJournalSeqs(t, page.Events, []int64{2, 3, 4})
	if !page.HasMore {
		t.Fatal("third page should report older events")
	}

	page, err = st.JournalBefore(ctx, sess.ID, 2, 3)
	if err != nil {
		t.Fatalf("oldest page: %v", err)
	}
	assertJournalSeqs(t, page.Events, []int64{1})
	if page.HasMore {
		t.Fatal("oldest page should not report more events")
	}

	page, err = st.JournalBefore(ctx, "missing", 0, 3)
	if err != nil {
		t.Fatalf("unknown session: %v", err)
	}
	if len(page.Events) != 0 || page.HasMore {
		t.Fatalf("unknown session should produce an empty page: %+v", page)
	}
	if _, err := st.JournalBefore(ctx, "", 0, 3); err == nil {
		t.Fatal("expected validation error for empty session id")
	}
}

func TestJournalBeforeLimitDefaultsAndCap(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	sess := mustCreateSession(t, st, "ws-1")

	// Insert directly: sequence paging does not depend on sessions.last_seq, and
	// avoiding 205 noisy append calls keeps this boundary test focused.
	for i := 1; i <= MaxJournalPageLimit+5; i++ {
		if _, err := st.db.ExecContext(ctx,
			`INSERT INTO journal_events(session_id, seq, event_type, payload_json, created_at) VALUES(?,?,?,?,?)`,
			sess.ID, i, "agent_delta", fmt.Sprintf(`{"i":%d}`, i), int64(i)); err != nil {
			t.Fatalf("insert event %d: %v", i, err)
		}
	}

	page, err := st.JournalBefore(ctx, sess.ID, 0, 0)
	if err != nil {
		t.Fatalf("default limit page: %v", err)
	}
	if len(page.Events) != DefaultJournalPageLimit {
		t.Fatalf("expected default limit %d, got %d", DefaultJournalPageLimit, len(page.Events))
	}
	if page.Events[0].Seq != int64(MaxJournalPageLimit+5-DefaultJournalPageLimit+1) {
		t.Fatalf("default page starts at wrong seq: %d", page.Events[0].Seq)
	}
	if !page.HasMore {
		t.Fatal("default page should have older events")
	}

	page, err = st.JournalBefore(ctx, sess.ID, 0, MaxJournalPageLimit+100)
	if err != nil {
		t.Fatalf("capped page: %v", err)
	}
	if len(page.Events) != MaxJournalPageLimit {
		t.Fatalf("expected capped limit %d, got %d", MaxJournalPageLimit, len(page.Events))
	}
	assertJournalSeqs(t, page.Events[:1], []int64{6})
	if !page.HasMore {
		t.Fatal("capped page should have older events")
	}
}

func assertJournalSeqs(t *testing.T, events []JournalEvent, want []int64) {
	t.Helper()
	if len(events) != len(want) {
		t.Fatalf("expected %d events, got %d: %+v", len(want), len(events), events)
	}
	for i, seq := range want {
		if events[i].Seq != seq {
			t.Fatalf("event %d: expected seq %d, got %d", i, seq, events[i].Seq)
		}
		if i > 0 && events[i].Seq <= events[i-1].Seq {
			t.Fatalf("events are not ascending at %d: %+v", i, events)
		}
	}
}

func TestJournalBlobRoundtripAndJSONShape(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	sess := mustCreateSession(t, st, "ws-1")
	blobRoot := t.TempDir()
	if err := os.MkdirAll(filepath.Join(blobRoot, sess.ID), 0o700); err != nil {
		t.Fatalf("create blob dir: %v", err)
	}
	content := `{"large":"payload","n":123}`
	blobPath := filepath.Join(blobRoot, sess.ID, "large.json")
	if err := os.WriteFile(blobPath, []byte(content), 0o600); err != nil {
		t.Fatalf("write blob: %v", err)
	}

	ev, err := st.AppendJournalEvent(ctx, AppendEventInput{
		SessionID:     sess.ID,
		EventType:     "tool_result",
		LargeBlobPath: blobPath,
	})
	if err != nil {
		t.Fatalf("append absolute blob event: %v", err)
	}
	got, err := st.JournalBlob(ctx, sess.ID, ev.Seq, blobRoot)
	if err != nil {
		t.Fatalf("read absolute blob: %v", err)
	}
	if got.PayloadJSON != content {
		t.Fatalf("blob content mismatch: %q", got.PayloadJSON)
	}
	if got.SizeBytes != int64(len(content)) {
		t.Fatalf("expected size %d, got %d", len(content), got.SizeBytes)
	}
	encoded, err := json.Marshal(got)
	if err != nil {
		t.Fatalf("marshal blob response: %v", err)
	}
	if strings.Contains(string(encoded), blobRoot) || strings.Contains(string(encoded), "largeBlobPath") {
		t.Fatalf("blob response leaks host path details: %s", encoded)
	}

	// Root-relative legacy paths remain readable, but only after the same
	// confinement checks.
	relEv, err := st.AppendJournalEvent(ctx, AppendEventInput{
		SessionID:     sess.ID,
		EventType:     "tool_result",
		LargeBlobPath: filepath.Join(sess.ID, "large.json"),
	})
	if err != nil {
		t.Fatalf("append relative blob event: %v", err)
	}
	got, err = st.JournalBlob(ctx, sess.ID, relEv.Seq, blobRoot)
	if err != nil {
		t.Fatalf("read relative blob: %v", err)
	}
	if got.PayloadJSON != content {
		t.Fatalf("relative blob content mismatch: %q", got.PayloadJSON)
	}

	page, err := st.JournalBefore(ctx, sess.ID, 0, 10)
	if err != nil {
		t.Fatalf("journal before blob events: %v", err)
	}
	if len(page.Events) != 2 || !page.Events[0].HasBlob || !page.Events[1].HasBlob {
		t.Fatalf("expected hasBlob markers on page: %+v", page.Events)
	}
	if page.Events[0].PayloadJSON != "" || page.Events[1].PayloadJSON != "" {
		t.Fatal("JournalBefore must not transparently hydrate blob payloads")
	}
}

func TestJournalBlobUsesConfiguredBlobDirSpelling(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	sess := mustCreateSession(t, st, "ws-1")
	realRoot := t.TempDir()
	aliasRoot := filepath.Join(t.TempDir(), "blob-root-alias")
	if !makeDirectoryLink(t, realRoot, aliasRoot) {
		t.Skip("symlink/junction creation unavailable")
	}
	if err := os.MkdirAll(filepath.Join(realRoot, sess.ID), 0o700); err != nil {
		t.Fatalf("create real blob dir: %v", err)
	}
	content := `{"alias":true}`
	canonicalPath := filepath.Join(realRoot, sess.ID, "blob.json")
	if err := os.WriteFile(canonicalPath, []byte(content), 0o600); err != nil {
		t.Fatalf("write blob: %v", err)
	}

	// A symlinked blobDir remains usable when both writer and reader use that
	// configured spelling, which is the production runtime contract.
	aliasPath := filepath.Join(aliasRoot, sess.ID, "blob.json")
	ev, err := st.AppendJournalEvent(ctx, AppendEventInput{SessionID: sess.ID, EventType: "tool_result", LargeBlobPath: aliasPath})
	if err != nil {
		t.Fatalf("append alias path: %v", err)
	}
	got, err := st.JournalBlob(ctx, sess.ID, ev.Seq, aliasRoot)
	if err != nil {
		t.Fatalf("read alias path through alias root: %v", err)
	}
	if got.PayloadJSON != content {
		t.Fatalf("alias blob content mismatch: %q", got.PayloadJSON)
	}

	// A different alias/canonical spelling is intentionally outside the narrow
	// lexical contract instead of being guessed by the store layer.
	ev, err = st.AppendJournalEvent(ctx, AppendEventInput{SessionID: sess.ID, EventType: "tool_result", LargeBlobPath: canonicalPath})
	if err != nil {
		t.Fatalf("append canonical path: %v", err)
	}
	if _, err := st.JournalBlob(ctx, sess.ID, ev.Seq, aliasRoot); !errors.Is(err, ErrUnsafeJournalBlobPath) {
		t.Fatalf("canonical alias spelling: expected ErrUnsafeJournalBlobPath, got %v", err)
	}
}

func TestJournalBlobSecurityAndErrors(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	sess := mustCreateSession(t, st, "ws-1")
	blobRoot := t.TempDir()
	outsideDir := t.TempDir()
	outsidePath := filepath.Join(outsideDir, "outside.json")
	if err := os.WriteFile(outsidePath, []byte(`{"secret":true}`), 0o600); err != nil {
		t.Fatalf("write outside blob: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(blobRoot, sess.ID), 0o700); err != nil {
		t.Fatalf("create blob dir: %v", err)
	}

	appendWithPath := func(path string) int64 {
		t.Helper()
		ev, err := st.AppendJournalEvent(ctx, AppendEventInput{
			SessionID:     sess.ID,
			EventType:     "tool_result",
			LargeBlobPath: path,
		})
		if err != nil {
			t.Fatalf("append blob path %q: %v", path, err)
		}
		return ev.Seq
	}

	outsideSeq := appendWithPath(outsidePath)
	if _, err := st.JournalBlob(ctx, sess.ID, outsideSeq, blobRoot); !errors.Is(err, ErrUnsafeJournalBlobPath) {
		t.Fatalf("absolute outside path: expected ErrUnsafeJournalBlobPath, got %v", err)
	}

	traversalSeq := appendWithPath("../outside.json")
	if _, err := st.JournalBlob(ctx, sess.ID, traversalSeq, blobRoot); !errors.Is(err, ErrUnsafeJournalBlobPath) {
		t.Fatalf("dot-dot traversal: expected ErrUnsafeJournalBlobPath, got %v", err)
	}

	rootedSeq := appendWithPath(filepath.Join(string(filepath.Separator), "outside.json"))
	if _, err := st.JournalBlob(ctx, sess.ID, rootedSeq, blobRoot); !errors.Is(err, ErrUnsafeJournalBlobPath) {
		t.Fatalf("drive-rooted path: expected ErrUnsafeJournalBlobPath, got %v", err)
	}

	linkDir := filepath.Join(blobRoot, sess.ID, "linked-outside")
	if makeDirectoryLink(t, outsideDir, linkDir) {
		linkSeq := appendWithPath(filepath.Join(linkDir, "outside.json"))
		if _, err := st.JournalBlob(ctx, sess.ID, linkSeq, blobRoot); !errors.Is(err, ErrUnsafeJournalBlobPath) {
			t.Fatalf("symlink escape: expected ErrUnsafeJournalBlobPath, got %v", err)
		}
	} else {
		t.Logf("symlink/junction creation unavailable; symlink escape case skipped")
	}

	if _, err := st.JournalBlob(ctx, sess.ID, 999, blobRoot); !errors.Is(err, ErrJournalEventNotFound) {
		t.Fatalf("missing event: expected ErrJournalEventNotFound, got %v", err)
	}
	inlineEv, err := st.AppendJournalEvent(ctx, AppendEventInput{SessionID: sess.ID, EventType: "agent_delta", PayloadJSON: `{"inline":true}`})
	if err != nil {
		t.Fatalf("append inline event: %v", err)
	}
	if _, err := st.JournalBlob(ctx, sess.ID, inlineEv.Seq, blobRoot); !errors.Is(err, ErrJournalBlobNotFound) {
		t.Fatalf("inline event: expected ErrJournalBlobNotFound, got %v", err)
	}

	smallPath := filepath.Join(blobRoot, sess.ID, "small.json")
	if err := os.WriteFile(smallPath, []byte("123456"), 0o600); err != nil {
		t.Fatalf("write small blob: %v", err)
	}
	if _, err := readJournalBlobWithinDir(blobRoot, smallPath, 3); !errors.Is(err, ErrJournalBlobTooLarge) {
		t.Fatalf("oversize blob: expected ErrJournalBlobTooLarge, got %v", err)
	}
}

func makeDirectoryLink(t *testing.T, target, link string) bool {
	t.Helper()
	if err := os.Symlink(target, link); err == nil {
		return true
	}
	if runtime.GOOS == "windows" {
		// NTFS directory junctions normally do not require the symlink privilege
		// and exercise the same reparse-point escape protection in os.Root.
		if err := exec.Command("cmd", "/c", "mklink", "/J", link, target).Run(); err == nil {
			return true
		}
	}
	return false
}

func TestUpdateSessionMeta(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	sess := mustCreateSession(t, st, "ws-1")
	if _, err := st.db.ExecContext(ctx, `UPDATE sessions SET updated_at = 1 WHERE id = ?`, sess.ID); err != nil {
		t.Fatalf("reset updated_at: %v", err)
	}

	updated, err := st.UpdateSessionMeta(ctx, sess.ID, UpdateSessionMetaInput{
		Title:    stringPtr("renamed session"),
		Pinned:   boolPtr(true),
		Archived: boolPtr(true),
	})
	if err != nil {
		t.Fatalf("update metadata: %v", err)
	}
	if updated.Title != "renamed session" || !updated.Pinned || updated.ArchivedAt == 0 {
		t.Fatalf("metadata not applied: %+v", updated)
	}
	if updated.UpdatedAt <= 1 {
		t.Fatalf("updated_at was not refreshed: %d", updated.UpdatedAt)
	}
	firstArchivedAt := updated.ArchivedAt

	// Archiving again is idempotent and preserves the original archive timestamp.
	updated, err = st.UpdateSessionMeta(ctx, sess.ID, UpdateSessionMetaInput{Archived: boolPtr(true)})
	if err != nil {
		t.Fatalf("archive twice: %v", err)
	}
	if updated.ArchivedAt != firstArchivedAt {
		t.Fatalf("archive timestamp changed: first=%d now=%d", firstArchivedAt, updated.ArchivedAt)
	}

	listed, err := st.ListSessions(ctx, ListSessionsFilter{})
	if err != nil {
		t.Fatalf("list sessions: %v", err)
	}
	if len(listed) != 1 || !listed[0].Pinned || listed[0].ArchivedAt == 0 {
		t.Fatalf("list does not expose pinned/archive metadata: %+v", listed)
	}

	updated, err = st.UpdateSessionMeta(ctx, sess.ID, UpdateSessionMetaInput{
		Title:    stringPtr(""),
		Pinned:   boolPtr(false),
		Archived: boolPtr(false),
	})
	if err != nil {
		t.Fatalf("clear metadata: %v", err)
	}
	if updated.Title != "" || updated.Pinned || updated.ArchivedAt != 0 {
		t.Fatalf("metadata not cleared: %+v", updated)
	}

	if _, err := st.UpdateSessionMeta(ctx, "missing", UpdateSessionMetaInput{Pinned: boolPtr(true)}); !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("expected ErrSessionNotFound, got %v", err)
	}
	if _, err := st.UpdateSessionMeta(ctx, sess.ID, UpdateSessionMetaInput{}); err == nil {
		t.Fatal("expected validation error for empty metadata update")
	}
}

func TestListWorkspaces(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()

	insertWorkspace := func(id, name string, archivedAt any) {
		t.Helper()
		_, err := st.db.ExecContext(ctx,
			`INSERT INTO workspaces(id, project_id, name, cwd_path, git_branch, is_worktree, policy_mode, archived_at)
			 VALUES(?,?,?,?,?,?,?,?)`,
			id, "project-local", name, `C:\work\`+name, "main", 1, "WorkspaceAuto", archivedAt)
		if err != nil {
			t.Fatalf("insert workspace %s: %v", id, err)
		}
	}
	insertWorkspace("ws-active-new", "z active", nil)
	insertWorkspace("ws-active-old", "a active", nil)
	insertWorkspace("ws-inactive-z", "zeta", nil)
	insertWorkspace("ws-inactive-a", "alpha", nil)
	insertWorkspace("ws-arch-recent", "archived recent", int64(9000))
	insertWorkspace("ws-arch-old", "archived old", int64(1000))

	activeNew := mustCreateSession(t, st, "ws-active-new")
	activeOld := mustCreateSession(t, st, "ws-active-old")
	for id, ts := range map[string]int64{activeNew.ID: 3000, activeOld.ID: 2000} {
		if _, err := st.db.ExecContext(ctx, `UPDATE sessions SET updated_at = ? WHERE id = ?`, ts, id); err != nil {
			t.Fatalf("set session updated_at: %v", err)
		}
	}

	workspaces, err := st.ListWorkspaces(ctx)
	if err != nil {
		t.Fatalf("list workspaces: %v", err)
	}
	gotIDs := make([]string, 0, len(workspaces))
	for _, ws := range workspaces {
		gotIDs = append(gotIDs, ws.ID)
	}
	wantIDs := []string{"ws-active-new", "ws-active-old", "ws-inactive-a", "ws-inactive-z", "ws-arch-recent", "ws-arch-old"}
	if strings.Join(gotIDs, ",") != strings.Join(wantIDs, ",") {
		t.Fatalf("workspace order mismatch:\nwant %v\ngot  %v", wantIDs, gotIDs)
	}

	first := workspaces[0]
	if first.ProjectID != "project-local" || first.Name != "z active" || first.CwdPath != `C:\work\z active` {
		t.Fatalf("workspace basic fields mismatch: %+v", first)
	}
	if first.GitBranch != "main" || !first.IsWorktree || first.PolicyMode != "WorkspaceAuto" {
		t.Fatalf("workspace optional fields mismatch: %+v", first)
	}
	if first.LastActiveAt != 3000 {
		t.Fatalf("expected last active 3000, got %d", first.LastActiveAt)
	}
	if workspaces[4].ArchivedAt != 9000 || workspaces[5].ArchivedAt != 1000 {
		t.Fatalf("archived timestamps mismatch: %+v", workspaces)
	}
}

func TestUsageStats(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()

	sessA, err := st.CreateSession(ctx, CreateSessionInput{WorkspaceID: "ws-1", ProfileID: "claude", ActiveModel: "model-a"})
	if err != nil {
		t.Fatalf("create model-a session: %v", err)
	}
	sessB, err := st.CreateSession(ctx, CreateSessionInput{WorkspaceID: "ws-1", ProfileID: "claude", ActiveModel: "model-b"})
	if err != nil {
		t.Fatalf("create model-b session: %v", err)
	}
	sessUnknown := mustCreateSession(t, st, "ws-1")

	now := time.Now().UTC()
	todayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	at := func(daysAgo int, hour int) int64 {
		return todayStart.AddDate(0, 0, -daysAgo).Add(time.Duration(hour) * time.Hour).UnixMilli()
	}
	insertTurn := func(id, sessionID string, startedAt int64, input, output int64, cost float64) {
		t.Helper()
		_, err := st.db.ExecContext(ctx,
			`INSERT INTO turns(id, session_id, status, input_tokens, output_tokens, cost_usd, started_at, ended_at)
			 VALUES(?,?,?,?,?,?,?,?)`,
			id, sessionID, TurnStatusCompleted, input, output, cost, startedAt, startedAt+1000)
		if err != nil {
			t.Fatalf("insert turn %s: %v", id, err)
		}
	}

	insertTurn("turn-a1", sessA.ID, at(0, 1), 100, 20, 0.10)
	insertTurn("turn-a2", sessA.ID, at(0, 2), 50, 10, 0.05)
	insertTurn("turn-b1", sessB.ID, at(0, 3), 200, 40, 0.20)
	insertTurn("turn-u1", sessUnknown.ID, at(0, 4), 10, 5, 0.01)
	insertTurn("turn-y1", sessA.ID, at(1, 1), 70, 30, 0.07)
	// A running turn contributes to turnCount but its NULL metrics aggregate as zero.
	if _, err := st.db.ExecContext(ctx,
		`INSERT INTO turns(id, session_id, status, started_at) VALUES(?,?,?,?)`,
		"turn-running", sessB.ID, TurnStatusRunning, at(0, 5)); err != nil {
		t.Fatalf("insert running turn: %v", err)
	}
	// Outside the requested three-day window and at the exclusive end boundary.
	insertTurn("turn-old", sessA.ID, at(10, 1), 999, 999, 9.99)
	insertTurn("turn-future", sessA.ID, todayStart.AddDate(0, 0, 1).UnixMilli(), 999, 999, 9.99)

	stats, err := st.UsageStats(ctx, 3)
	if err != nil {
		t.Fatalf("usage stats: %v", err)
	}
	if stats.Days != 3 || len(stats.Daily) != 3 {
		t.Fatalf("expected 3 daily buckets, got days=%d len=%d", stats.Days, len(stats.Daily))
	}
	if stats.Timezone != "UTC" || stats.StartDay != todayStart.AddDate(0, 0, -2).Format("2006-01-02") || stats.EndDay != todayStart.Format("2006-01-02") {
		t.Fatalf("stats window mismatch: %+v", stats)
	}

	today := stats.Daily[2]
	if today.Day != todayStart.Format("2006-01-02") {
		t.Fatalf("last bucket is not today: %+v", today)
	}
	if today.InputTokens != 360 || today.OutputTokens != 75 || today.TurnCount != 5 {
		t.Fatalf("today aggregate mismatch: %+v", today)
	}
	if math.Abs(today.CostUSD-0.36) > 1e-9 {
		t.Fatalf("today cost mismatch: %f", today.CostUSD)
	}
	if len(today.Models) != 3 {
		t.Fatalf("expected 3 model buckets today, got %+v", today.Models)
	}
	models := map[string]UsageModelStats{}
	for _, model := range today.Models {
		models[model.Model] = model
	}
	if models["model-a"].InputTokens != 150 || models["model-a"].TurnCount != 2 {
		t.Fatalf("model-a mismatch: %+v", models["model-a"])
	}
	if models["model-b"].InputTokens != 200 || models["model-b"].TurnCount != 2 {
		t.Fatalf("model-b mismatch: %+v", models["model-b"])
	}
	if models[UsageModelUnknown].InputTokens != 10 || models[UsageModelUnknown].TurnCount != 1 {
		t.Fatalf("unknown model mismatch: %+v", models[UsageModelUnknown])
	}

	yesterday := stats.Daily[1]
	if yesterday.InputTokens != 70 || yesterday.OutputTokens != 30 || yesterday.TurnCount != 1 {
		t.Fatalf("yesterday aggregate mismatch: %+v", yesterday)
	}
	empty := stats.Daily[0]
	if empty.TurnCount != 0 || len(empty.Models) != 0 {
		t.Fatalf("empty day was not preserved as an empty bucket: %+v", empty)
	}

	if stats.Totals.InputTokens != 430 || stats.Totals.OutputTokens != 105 || stats.Totals.TurnCount != 6 {
		t.Fatalf("totals mismatch: %+v", stats.Totals)
	}
	if math.Abs(stats.Totals.CostUSD-0.43) > 1e-9 {
		t.Fatalf("total cost mismatch: %f", stats.Totals.CostUSD)
	}

	defaultStats, err := st.UsageStats(ctx, 0)
	if err != nil {
		t.Fatalf("default usage stats: %v", err)
	}
	if defaultStats.Days != DefaultUsageStatsDays || len(defaultStats.Daily) != DefaultUsageStatsDays {
		t.Fatalf("default days mismatch: %+v", defaultStats)
	}
	cappedStats, err := st.UsageStats(ctx, MaxUsageStatsDays+100)
	if err != nil {
		t.Fatalf("capped usage stats: %v", err)
	}
	if cappedStats.Days != MaxUsageStatsDays || len(cappedStats.Daily) != MaxUsageStatsDays {
		t.Fatalf("capped days mismatch: %+v", cappedStats)
	}
}
