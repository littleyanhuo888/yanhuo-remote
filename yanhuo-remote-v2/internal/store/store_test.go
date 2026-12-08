package store

import (
	"context"
	"path/filepath"
	"testing"
)

func openTestStore(t *testing.T) *Store {
	t.Helper()
	path := filepath.Join(t.TempDir(), "test.db")
	st, err := Open(context.Background(), path)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { st.Close() })
	return st
}

func openStoreAt(t *testing.T, path string) *Store {
	t.Helper()
	st, err := Open(context.Background(), path)
	if err != nil {
		t.Fatalf("open store at %s: %v", path, err)
	}
	t.Cleanup(func() { st.Close() })
	return st
}

func mustCreateSession(t *testing.T, st *Store, workspaceID string) *Session {
	t.Helper()
	sess, err := st.CreateSession(context.Background(), CreateSessionInput{
		WorkspaceID: workspaceID,
		ProfileID:   "claude",
		Title:       "test session",
	})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	return sess
}

func int64Ptr(v int64) *int64       { return &v }
func float64Ptr(v float64) *float64 { return &v }
