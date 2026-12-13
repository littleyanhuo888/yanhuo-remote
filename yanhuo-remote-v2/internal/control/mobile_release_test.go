package control

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func writeReleaseFixture(t *testing.T, versionCode int, webHash string) (string, string, string) {
	t.Helper()
	root := t.TempDir()
	webDir := filepath.Join(root, "web")
	downloadDir := filepath.Join(root, "download")
	if err := os.MkdirAll(webDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(downloadDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sw := "const BUILD_HASH = '" + webHash + "';\nconst CACHE_NAME = `yanhuo-${BUILD_HASH}`;\n"
	if err := os.WriteFile(filepath.Join(webDir, "sw.js"), []byte(sw), 0o644); err != nil {
		t.Fatal(err)
	}
	releaseFile := filepath.Join(root, "mobile-release.json")
	writeMobileReleaseFile(t, releaseFile, versionCode)
	if err := os.WriteFile(filepath.Join(downloadDir, "yanhuo.apk"), []byte("apk-bytes"), 0o644); err != nil {
		t.Fatal(err)
	}
	return webDir, downloadDir, releaseFile
}

func writeMobileReleaseFile(t *testing.T, path string, versionCode int) {
	t.Helper()
	payload := map[string]any{
		"versionCode": versionCode, "versionName": "1.0." + string(rune('0'+versionCode)),
		"minSupportedVersionCode": 1, "mandatory": versionCode >= 2,
		"downloadUrl": "/download/yanhuo.apk", "sha256": strings.Repeat("a", 64),
		"changelog": "修复若干问题", "publishedAt": "2026-01-02T03:04:05Z",
	}
	data, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestMobileReleaseEndpointAndChangeBroadcast(t *testing.T) {
	webDir, downloadDir, releaseFile := writeReleaseFixture(t, 1, "web-a")
	fixture := newTenantFixture(t, ServerModeCloud)
	fixture.app.webDir = webDir
	fixture.app.downloadDir = downloadDir
	fixture.app.releaseFile = releaseFile
	userA := fixture.createUser(t, "release-a@example.test", "Release A")
	userB := fixture.createUser(t, "release-b@example.test", "Release B")

	res := tenantRequest(t, fixture.server.Client(), http.MethodGet, fixture.server.URL+"/api/mobile/release", "", "")
	if res.StatusCode != 200 || res.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("release status=%d cache=%q", res.StatusCode, res.Header.Get("Cache-Control"))
	}
	var release mobileReleasePayload
	readAndCloseJSON(t, res, &release)
	if release.WebVersion != "web-a" || release.APK == nil || release.APK.VersionCode != 1 || release.APK.DownloadURL != "/download/yanhuo.apk" {
		t.Fatalf("unexpected release payload: %#v", release)
	}

	wsBase := strings.Replace(fixture.server.URL, "http://", "ws://", 1) + "/v2/user/events?token="
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	connA, _, err := websocket.Dial(ctx, wsBase+userA.token, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer connA.Close(websocket.StatusNormalClosure, "done")
	connB, _, err := websocket.Dial(ctx, wsBase+userB.token, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer connB.Close(websocket.StatusNormalClosure, "done")
	// websocket.Dial returns when the upgrade response is written; registration
	// happens immediately afterwards inside the handler. A ping/pong round trip
	// is the deterministic handshake that both sockets have entered that read
	// loop before the broadcast is triggered.
	for name, conn := range map[string]*websocket.Conn{"A": connA, "B": connB} {
		if err := conn.Write(ctx, websocket.MessageText, []byte("ping")); err != nil {
			t.Fatalf("user %s ping: %v", name, err)
		}
		_, pong, err := conn.Read(ctx)
		if err != nil || string(pong) != "pong" {
			t.Fatalf("user %s handshake pong=%q err=%v", name, pong, err)
		}
	}

	fixture.app.CheckMobileReleaseUpdate()
	if err := os.WriteFile(filepath.Join(webDir, "sw.js"), []byte("const BUILD_HASH = 'web-b';\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	writeMobileReleaseFile(t, releaseFile, 2)
	_, changed := fixture.app.CheckMobileReleaseUpdate()
	if !changed {
		t.Fatal("release change was not detected")
	}
	for name, conn := range map[string]*websocket.Conn{"A": connA, "B": connB} {
		readCtx, readCancel := context.WithTimeout(context.Background(), time.Second)
		_, data, err := conn.Read(readCtx)
		readCancel()
		if err != nil {
			t.Fatalf("user %s did not receive update broadcast: %v", name, err)
		}
		var event struct {
			Type       string           `json:"type"`
			WebVersion string           `json:"webVersion"`
			APK        mobileAPKRelease `json:"apk"`
			ServerTime string           `json:"serverTime"`
		}
		if err := json.Unmarshal(data, &event); err != nil {
			t.Fatal(err)
		}
		if event.Type != "app.update_available" || event.WebVersion != "web-b" || event.APK.VersionCode != 2 || event.ServerTime == "" {
			t.Fatalf("user %s received wrong update event: %s", name, data)
		}
	}
}

func TestMobileDownloadRejectsTraversalAndServesAPK(t *testing.T) {
	_, downloadDir, _ := writeReleaseFixture(t, 1, "web-a")
	fixture := newTenantFixture(t, ServerModeCloud)
	fixture.app.downloadDir = downloadDir

	res := tenantRequest(t, fixture.server.Client(), http.MethodGet, fixture.server.URL+"/download/yanhuo.apk", "", "")
	if res.StatusCode != 200 || res.Header.Get("Content-Type") != "application/vnd.android.package-archive" {
		t.Fatalf("apk status=%d type=%q", res.StatusCode, res.Header.Get("Content-Type"))
	}
	_ = res.Body.Close()

	for _, name := range []string{"../secret.apk", "subdir/yanhuo.apk", `..\\secret.apk`, "yanhuo.txt", ".hidden.apk", ""} {
		req := httptest.NewRequest(http.MethodGet, "/download/"+name, nil)
		rec := httptest.NewRecorder()
		fixture.app.handleMobileDownload(rec, req)
		if rec.Code == 200 {
			t.Fatalf("unsafe download path %q served", name)
		}
	}
}

func TestWebStaticCacheContract(t *testing.T) {
	webDir, _, _ := writeReleaseFixture(t, 1, "web-a")
	if err := os.WriteFile(filepath.Join(webDir, "index.html"), []byte("<html>app</html>"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(webDir, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "assets", "app.hash.js"), []byte("console.log(1)"), 0o644); err != nil {
		t.Fatal(err)
	}
	fixture := newTenantFixture(t, ServerModeCloud)
	fixture.app.webDir = webDir
	for path, want := range map[string]string{
		"/":                    "no-cache",
		"/sw.js":               "no-cache",
		"/assets/app.hash.js":  "public, max-age=31536000, immutable",
		"/chat/session-mobile": "no-cache",
	} {
		res := tenantRequest(t, fixture.server.Client(), http.MethodGet, fixture.server.URL+path, "", "")
		if res.StatusCode != 200 {
			t.Fatalf("%s status=%d", path, res.StatusCode)
		}
		if got := res.Header.Get("Cache-Control"); got != want {
			t.Fatalf("%s cache=%q want %q", path, got, want)
		}
		_ = res.Body.Close()
	}
}
