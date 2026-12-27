package control

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"
)

func newRenewalTestServer(t *testing.T) (*Server, *AuthStore, *User, *Session) {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()
	auth, err := OpenAuthStore(ctx, filepath.Join(dir, "control.db"))
	if err != nil {
		t.Fatalf("open auth store: %v", err)
	}
	t.Cleanup(func() { _ = auth.Close() })
	key, kid, err := LoadKey(filepath.Join(dir, "key.pem"))
	if err != nil {
		t.Fatalf("load key: %v", err)
	}
	user, err := auth.CreateUser(ctx, "renew@local.test", "secret-pass", "Renew User")
	if err != nil {
		t.Fatalf("create user: %v", err)
	}
	sess, err := auth.CreateSession(ctx, user.ID, "127.0.0.1", "test-agent")
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	srv := NewServer(auth, key, kid, "http://127.0.0.1:4881")
	return srv, auth, user, sess
}

func TestSessionAutoRenewsWhenBelow15Days(t *testing.T) {
	_, auth, _, sess := newRenewalTestServer(t)
	ctx := context.Background()

	// Set remaining lifetime to 10 days (< 15 days threshold).
	tenDaysOut := time.Now().Add(10 * 24 * time.Hour).UnixMilli()
	if _, err := auth.db.ExecContext(ctx, `UPDATE auth_sessions SET expires_at=? WHERE id=?`, tenDaysOut, sess.ID); err != nil {
		t.Fatalf("backdate session: %v", err)
	}

	before := time.Now()
	got, err := auth.SessionByToken(ctx, sess.Token)
	if err != nil {
		t.Fatalf("SessionByToken: %v", err)
	}
	minExpected := before.Add(29*24*time.Hour + 23*time.Hour)
	if got.ExpiresAt.Before(minExpected) {
		t.Fatalf("expected renewed expiry >= %v, got %v", minExpected, got.ExpiresAt)
	}

	// Verify DB column was updated as well.
	var stored int64
	if err := auth.db.QueryRowContext(ctx, `SELECT expires_at FROM auth_sessions WHERE id=?`, sess.ID).Scan(&stored); err != nil {
		t.Fatalf("query stored expires_at: %v", err)
	}
	if time.UnixMilli(stored).Before(minExpected) {
		t.Fatalf("expected stored expires_at >= %v, got %v", minExpected, time.UnixMilli(stored))
	}
}

func TestSessionDoesNotRenewWhenAtLeast15DaysRemain(t *testing.T) {
	_, auth, _, sess := newRenewalTestServer(t)
	ctx := context.Background()

	twentyDaysOut := time.Now().Add(20 * 24 * time.Hour).Truncate(time.Millisecond)
	if _, err := auth.db.ExecContext(ctx, `UPDATE auth_sessions SET expires_at=? WHERE id=?`, twentyDaysOut.UnixMilli(), sess.ID); err != nil {
		t.Fatalf("set session expiry: %v", err)
	}

	got, err := auth.SessionByToken(ctx, sess.Token)
	if err != nil {
		t.Fatalf("SessionByToken: %v", err)
	}
	if !got.ExpiresAt.Equal(twentyDaysOut) {
		t.Fatalf("expected expiry unchanged at %v, got %v", twentyDaysOut, got.ExpiresAt)
	}
}

func TestExpiredSessionIsRejectedAndNotRenewed(t *testing.T) {
	_, auth, _, sess := newRenewalTestServer(t)
	ctx := context.Background()

	expired := time.Now().Add(-1 * time.Minute).UnixMilli()
	if _, err := auth.db.ExecContext(ctx, `UPDATE auth_sessions SET expires_at=? WHERE id=?`, expired, sess.ID); err != nil {
		t.Fatalf("expire session: %v", err)
	}
	if _, err := auth.SessionByToken(ctx, sess.Token); err == nil {
		t.Fatalf("expected expired session to be rejected")
	}
}

func TestSignOutInvalidatesSessionViaBearerAndCookie(t *testing.T) {
	srv, auth, user, sess := newRenewalTestServer(t)
	ctx := context.Background()
	handler := srv.Handler()

	// Bearer sign-out immediately invalidates session.
	req := httptest.NewRequest(http.MethodPost, "/api/auth/sign-out", nil)
	req.Header.Set("Authorization", "Bearer "+sess.Token)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("bearer sign-out status = %d, want 200", rec.Code)
	}
	if _, err := auth.SessionByToken(ctx, sess.Token); err == nil {
		t.Fatalf("expected session deleted after bearer sign-out")
	}

	// Cookie sign-out also immediately invalidates session.
	sess2, err := auth.CreateSession(ctx, user.ID, "127.0.0.1", "test-agent")
	if err != nil {
		t.Fatalf("create session 2: %v", err)
	}
	req2 := httptest.NewRequest(http.MethodPost, "/api/auth/sign-out", nil)
	req2.AddCookie(&http.Cookie{Name: "better-auth.session_token", Value: sess2.Token})
	rec2 := httptest.NewRecorder()
	handler.ServeHTTP(rec2, req2)
	if rec2.Code != 200 {
		t.Fatalf("cookie sign-out status = %d, want 200", rec2.Code)
	}
	if _, err := auth.SessionByToken(ctx, sess2.Token); err == nil {
		t.Fatalf("expected session deleted after cookie sign-out")
	}
}
