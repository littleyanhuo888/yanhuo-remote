package control

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestPasswordHashMigrationAndEnvInitialPassword(t *testing.T) {
	t.Setenv(adminPasswordEnv, "test-admin-password")
	store, err := OpenAuthStore(context.Background(), filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if _, err := store.VerifyPassword(context.Background(), defaultUserEmail, "test-admin-password"); err != nil {
		t.Fatalf("env configured initial password did not verify: %v", err)
	}
	var hash string
	if err := store.db.QueryRow(`SELECT password_hash FROM users WHERE email=?`, defaultUserEmail).Scan(&hash); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(hash, "pbkdf2$") {
		t.Fatalf("new password is not salted pbkdf2: %q", hash)
	}
	legacy := legacyPasswordHash("legacy-pass")
	if _, err := store.db.Exec(`UPDATE users SET password_hash=? WHERE email=?`, legacy, defaultUserEmail); err != nil {
		t.Fatal(err)
	}
	if _, err := store.VerifyPassword(context.Background(), defaultUserEmail, "legacy-pass"); err != nil {
		t.Fatalf("legacy password did not verify: %v", err)
	}
	if err := store.db.QueryRow(`SELECT password_hash FROM users WHERE email=?`, defaultUserEmail).Scan(&hash); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(hash, "pbkdf2$") {
		t.Fatalf("legacy password was not transparently upgraded: %q", hash)
	}
}

func TestCORSTrustedOriginsOnly(t *testing.T) {
	store, err := OpenAuthStore(context.Background(), filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	server := NewServer(store, nil, "test", "http://control.test")
	for _, tc := range []struct {
		origin string
		want   bool
	}{
		{"http://localhost:5173", true}, {"http://127.0.0.1:4881", true}, {"app://yanhuo", true}, {"https://evil.example", false},
	} {
		req := httptest.NewRequest(http.MethodGet, "/api/auth/get-session", nil)
		req.Header.Set("Origin", tc.origin)
		rec := httptest.NewRecorder()
		server.Handler().ServeHTTP(rec, req)
		got := rec.Header().Get("Access-Control-Allow-Origin") != ""
		if got != tc.want {
			t.Fatalf("origin %s allow=%v want %v", tc.origin, got, tc.want)
		}
		if !tc.want && rec.Header().Get("Access-Control-Allow-Credentials") != "" {
			t.Fatalf("untrusted origin got credentials header")
		}
	}
}

func TestDesktopConnectRequiresSessionAndSafeProtocol(t *testing.T) {
	store, err := OpenAuthStore(context.Background(), filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	server := NewServer(store, nil, "test", "http://control.test")
	handler := server.Handler()
	for _, path := range []string{"/api/auth/desktop/connect?protocol=yanhuoremote&state=test-state", "/api/auth/desktop/connect?protocol=javascript&state=test-state"} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if strings.Contains(path, "javascript") && rec.Code != http.StatusBadRequest {
			t.Fatalf("javascript protocol got %d", rec.Code)
		}
		if strings.Contains(path, "yanhuoremote") && rec.Code != http.StatusUnauthorized {
			t.Fatalf("unauthenticated connect got %d", rec.Code)
		}
	}
}
