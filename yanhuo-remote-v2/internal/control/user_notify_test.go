package control

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"yanhuo-remote-v2/internal/notify"
)

func newNotifyTestServer(t *testing.T, mode Mode) (*Server, string, string) {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()
	auth, err := OpenAuthStore(ctx, filepath.Join(dir, "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = auth.Close() })
	key, kid, err := LoadKey(filepath.Join(dir, "key.pem"))
	if err != nil {
		t.Fatal(err)
	}
	user, err := auth.CreateUser(ctx, "notify@local.test", "secret-pass", "Notify User")
	if err != nil {
		t.Fatal(err)
	}
	sess, err := auth.CreateSession(ctx, user.ID, "127.0.0.1", "test")
	if err != nil {
		t.Fatal(err)
	}
	srv := NewServer(auth, key, kid, "http://127.0.0.1:4881")
	srv.mode = mode
	return srv, sess.Token, user.ID
}

func doNotifyReq(t *testing.T, srv *Server, method, path, token string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	req := httptest.NewRequest(method, path, &buf)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	return rec
}

func TestUserNotifyConfigPatchSemantics(t *testing.T) {
	srv, token, _ := newNotifyTestServer(t, ModeLocal)

	// Initial full config save.
	rec := doNotifyReq(t, srv, http.MethodPut, "/api/mobile/notify/config", token, map[string]any{
		"enabled":       true,
		"provider":      "feishu",
		"webhookUrl":    "https://open.feishu.cn/open-apis/bot/v2/hook/secret-1234",
		"signingSecret": "sign-secret-9999",
	})
	if rec.Code != 200 {
		t.Fatalf("initial save failed: %d %s", rec.Code, rec.Body.String())
	}

	// Patch only enabled=false: secrets MUST remain intact.
	rec = doNotifyReq(t, srv, http.MethodPut, "/api/mobile/notify/config", token, map[string]any{
		"enabled": false,
	})
	if rec.Code != 200 {
		t.Fatalf("toggle patch failed: %d %s", rec.Code, rec.Body.String())
	}
	var cfg notify.RedactedConfig
	if err := json.Unmarshal(rec.Body.Bytes(), &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg.Enabled {
		t.Fatalf("expected enabled=false")
	}
	if !cfg.HasWebhookURL || !cfg.HasSigningSecret {
		t.Fatalf("expected secrets preserved on partial patch, got %+v", cfg)
	}

	// Explicit empty string clears signingSecret while preserving webhookUrl.
	rec = doNotifyReq(t, srv, http.MethodPut, "/api/mobile/notify/config", token, map[string]any{
		"signingSecret": "",
	})
	if rec.Code != 200 {
		t.Fatalf("clear secret patch failed: %d %s", rec.Code, rec.Body.String())
	}
	cfg = notify.RedactedConfig{}
	if err := json.Unmarshal(rec.Body.Bytes(), &cfg); err != nil {
		t.Fatal(err)
	}
	if !cfg.HasWebhookURL || cfg.HasSigningSecret {
		t.Fatalf("expected webhook kept and signingSecret cleared, got %+v", cfg)
	}
}

func TestUserNotifyTestEndpointAndRateLimit(t *testing.T) {
	var hits atomic.Int64
	hook := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(200)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer hook.Close()

	srv, token, _ := newNotifyTestServer(t, ModeLocal)
	rec := doNotifyReq(t, srv, http.MethodPut, "/api/mobile/notify/config", token, map[string]any{
		"enabled":    true,
		"provider":   "webhook",
		"webhookUrl": hook.URL + "/super-secret-path",
	})
	if rec.Code != 200 {
		t.Fatalf("save failed: %d %s", rec.Code, rec.Body.String())
	}

	rec = doNotifyReq(t, srv, http.MethodPost, "/api/mobile/notify/test", token, nil)
	if rec.Code != 200 {
		t.Fatalf("test notify failed: %d %s", rec.Code, rec.Body.String())
	}
	var res notify.TestResult
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if !res.OK || res.Provider != notify.ProviderWebhook || hits.Load() != 1 {
		t.Fatalf("unexpected test result: %+v hits=%d", res, hits.Load())
	}
	if strings.Contains(rec.Body.String(), "super-secret-path") {
		t.Fatalf("response leaked secret URL path: %s", rec.Body.String())
	}

	// Second call within 10 seconds MUST be rate-limited.
	rec2 := doNotifyReq(t, srv, http.MethodPost, "/api/mobile/notify/test", token, nil)
	if rec2.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on immediate repeat test, got %d %s", rec2.Code, rec2.Body.String())
	}
}

func TestCloudModeBlocksPrivateAndLoopbackAndRedirect(t *testing.T) {
	var hits atomic.Int64
	localTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(200)
	}))
	defer localTarget.Close()

	srv, token, _ := newNotifyTestServer(t, ModeCloud)
	for _, blocked := range []string{
		localTarget.URL,
		"http://127.0.0.1:9999/hook",
		"http://10.0.0.1/hook",
		"http://192.168.1.1/hook",
		"http://169.254.169.254/latest/meta-data/",
	} {
		rec := doNotifyReq(t, srv, http.MethodPut, "/api/mobile/notify/config", token, map[string]any{
			"enabled":    true,
			"provider":   "webhook",
			"webhookUrl": blocked,
		})
		if rec.Code == 200 {
			// If saved, test delivery MUST reject it.
			testRec := doNotifyReq(t, srv, http.MethodPost, "/api/mobile/notify/test", token, nil)
			if testRec.Code == 200 {
				var tr notify.TestResult
				_ = json.Unmarshal(testRec.Body.Bytes(), &tr)
				if tr.OK {
					t.Fatalf("cloud mode allowed delivery to blocked address %s", blocked)
				}
			}
			// Reset rate limit between cases.
			srv.notify.mu.Lock()
			srv.notify.lastTest = nil
			srv.notify.mu.Unlock()
		}
	}
	if hits.Load() != 0 {
		t.Fatalf("cloud mode contacted loopback target (%d hits)", hits.Load())
	}

	// Direct DeliverWithOptions redirect check against a local redirector.
	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, localTarget.URL, http.StatusFound)
	}))
	defer redirector.Close()
	err := notify.DeliverWithOptions(context.Background(), notify.Config{
		Enabled:    true,
		Provider:   notify.ProviderWebhook,
		WebhookURL: redirector.URL,
	}, notify.Message{Title: "t", Body: "b"}, notify.DeliverOptions{BlockPrivateNetworks: true})
	if err == nil {
		t.Fatalf("expected error when redirecting to loopback in cloud mode")
	}
	if hits.Load() != 0 {
		t.Fatalf("redirect reached loopback target (%d hits)", hits.Load())
	}
	_ = time.Second
}
