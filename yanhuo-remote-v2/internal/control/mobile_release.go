package control

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

type mobileAPKRelease struct {
	VersionCode             int    `json:"versionCode"`
	VersionName             string `json:"versionName"`
	MinSupportedVersionCode int    `json:"minSupportedVersionCode"`
	Mandatory               bool   `json:"mandatory"`
	DownloadURL             string `json:"downloadUrl"`
	SHA256                  string `json:"sha256"`
	Changelog               string `json:"changelog"`
	PublishedAt             string `json:"publishedAt"`
}

type mobileReleasePayload struct {
	WebVersion string            `json:"webVersion"`
	APK        *mobileAPKRelease `json:"apk"`
}

var buildHashPattern = regexp.MustCompile(`(?m)\bBUILD_HASH\s*=\s*['"]([^'"]+)['"]`)

func readWebVersion(webDir string) string {
	if strings.TrimSpace(webDir) == "" {
		return ""
	}
	data, err := os.ReadFile(filepath.Join(webDir, "sw.js"))
	if err != nil {
		return ""
	}
	match := buildHashPattern.FindSubmatch(data)
	if len(match) != 2 {
		return ""
	}
	version := strings.TrimSpace(string(match[1]))
	if version == "" || strings.HasPrefix(version, "__YH_") {
		return ""
	}
	return version
}

func readAPKRelease(path string) (*mobileAPKRelease, error) {
	if strings.TrimSpace(path) == "" {
		return nil, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var direct mobileAPKRelease
	if err := json.Unmarshal(data, &direct); err != nil {
		return nil, err
	}
	if direct.VersionCode == 0 {
		var nested struct {
			APK mobileAPKRelease `json:"apk"`
		}
		if err := json.Unmarshal(data, &nested); err == nil && nested.APK.VersionCode != 0 {
			direct = nested.APK
		}
	}
	if direct.VersionCode <= 0 || strings.TrimSpace(direct.VersionName) == "" || strings.TrimSpace(direct.DownloadURL) == "" {
		return nil, nil
	}
	return &direct, nil
}

func (s *Server) currentMobileRelease() mobileReleasePayload {
	apk, err := readAPKRelease(s.releaseFile)
	if err != nil {
		apk = nil
	}
	return mobileReleasePayload{WebVersion: readWebVersion(s.webDir), APK: apk}
}

func mobileReleaseFingerprint(release mobileReleasePayload) string {
	data, err := json.Marshal(release)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func (s *Server) handleMobileRelease(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, 405, map[string]any{"error": "method not allowed"})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, s.currentMobileRelease())
}

func validDownloadFilename(name string) bool {
	if name == "" || name != path.Base(name) || strings.Contains(name, `\`) || strings.ContainsRune(name, 0) {
		return false
	}
	if strings.HasPrefix(name, ".") || !strings.HasSuffix(strings.ToLower(name), ".apk") {
		return false
	}
	return true
}

func (s *Server) handleMobileDownload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", 405)
		return
	}
	if strings.TrimSpace(s.downloadDir) == "" {
		http.NotFound(w, r)
		return
	}
	name := strings.TrimPrefix(r.URL.Path, "/download/")
	if !validDownloadFilename(name) {
		http.Error(w, "invalid download path", 400)
		return
	}
	filename := filepath.Join(s.downloadDir, name)
	info, err := os.Stat(filename)
	if err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/vnd.android.package-archive")
	w.Header().Set("Content-Disposition", `attachment; filename="`+strings.ReplaceAll(name, `"`, "")+`"`)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "public, max-age=60")
	http.ServeFile(w, r, filename)
}

func (s *Server) realtimeUserIDs() []string {
	s.realtime.mu.Lock()
	defer s.realtime.mu.Unlock()
	ids := make([]string, 0, len(s.realtime.users))
	for userID := range s.realtime.users {
		ids = append(ids, userID)
	}
	return ids
}

func (s *Server) broadcastMobileRelease(release mobileReleasePayload) int {
	event := map[string]any{
		"type":       "app.update_available",
		"webVersion": release.WebVersion,
		"apk":        release.APK,
		"serverTime": time.Now().UTC().Format(time.RFC3339Nano),
	}
	delivered := 0
	for _, userID := range s.realtimeUserIDs() {
		delivered += s.publishUserEvent(userID, event)
	}
	return delivered
}

// CheckMobileReleaseUpdate records the current release fingerprint and, when
// it changed after a successful baseline scan, broadcasts app.update_available
// to every currently connected user-scoped realtime client. Missing/invalid
// release input is a valid payload too (webVersion or apk can be empty/null),
// because a rollback or uninstall must also reach clients.
// BroadcastMobileReleaseNow is the explicit operator trigger used after an
// atomic cloud deploy. The periodic watcher intentionally suppresses the
// process-start baseline, while a deploy hook still needs to wake already
// connected clients once the new binary/static tree is active.
func (s *Server) BroadcastMobileReleaseNow() int {
	return s.broadcastMobileRelease(s.currentMobileRelease())
}

func (s *Server) CheckMobileReleaseUpdate() (mobileReleasePayload, bool) {
	release := s.currentMobileRelease()
	fingerprint := mobileReleaseFingerprint(release)
	s.releaseMu.Lock()
	previous := s.releaseSnapshot
	changed := previous != "" && previous != fingerprint
	if previous == "" || previous != fingerprint {
		s.releaseSnapshot = fingerprint
	}
	s.releaseMu.Unlock()
	if changed {
		s.broadcastMobileRelease(release)
	}
	return release, changed
}

func (s *Server) StartMobileReleaseWatcher(ctx context.Context) {
	s.CheckMobileReleaseUpdate()
	ticker := time.NewTicker(15 * time.Second)
	go func() {
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				s.CheckMobileReleaseUpdate()
			}
		}
	}()
}
