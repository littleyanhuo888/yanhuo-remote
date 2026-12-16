package control

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const mobileReleasePollInterval = 30 * time.Second

var serviceWorkerBuildHash = regexp.MustCompile(`BUILD_HASH\s*=\s*['"]([^'"]+)['"]`)

// MobileAPKRelease is the native shell update manifest. It contains no user
// data and no credentials, so it can be served before sign-in.
type MobileAPKRelease struct {
	VersionCode             int    `json:"versionCode"`
	VersionName             string `json:"versionName"`
	MinSupportedVersionCode int    `json:"minSupportedVersionCode"`
	Mandatory               bool   `json:"mandatory"`
	DownloadURL             string `json:"downloadUrl"`
	SHA256                  string `json:"sha256,omitempty"`
	Changelog               string `json:"changelog,omitempty"`
	PublishedAt             string `json:"publishedAt,omitempty"`
}

type mobileReleaseManifest struct {
	WebVersion string            `json:"webVersion"`
	APK        *MobileAPKRelease `json:"apk"`
	// Flat aliases keep hand-written manifests simple.
	VersionCode             int    `json:"versionCode"`
	VersionName             string `json:"versionName"`
	MinSupportedVersionCode int    `json:"minSupportedVersionCode"`
	Mandatory               bool   `json:"mandatory"`
	DownloadURL             string `json:"downloadUrl"`
	SHA256                  string `json:"sha256"`
	Changelog               string `json:"changelog"`
	PublishedAt             string `json:"publishedAt"`
}

func (m mobileReleaseManifest) apk() *MobileAPKRelease {
	if m.APK != nil {
		apk := *m.APK
		if apk.DownloadURL == "" {
			apk.DownloadURL = "/download/YanhuoRemote-latest.apk"
		}
		return &apk
	}
	if m.VersionCode == 0 && m.VersionName == "" {
		return nil
	}
	download := m.DownloadURL
	if download == "" {
		download = "/download/YanhuoRemote-latest.apk"
	}
	return &MobileAPKRelease{
		VersionCode: m.VersionCode, VersionName: m.VersionName,
		MinSupportedVersionCode: m.MinSupportedVersionCode, Mandatory: m.Mandatory,
		DownloadURL: download, SHA256: m.SHA256, Changelog: m.Changelog, PublishedAt: m.PublishedAt,
	}
}

type mobileReleaseState struct {
	mu          sync.Mutex
	webVersion  string
	apk         *MobileAPKRelease
	initialized bool
	lastWeb     string
	lastCode    int
}

func newMobileReleaseState() *mobileReleaseState {
	return &mobileReleaseState{webVersion: ControlPlaneVersion}
}

func (s *Server) releaseSnapshot() (string, *MobileAPKRelease) {
	s.release.mu.Lock()
	defer s.release.mu.Unlock()
	var apk *MobileAPKRelease
	if s.release.apk != nil {
		copy := *s.release.apk
		apk = &copy
	}
	return s.release.webVersion, apk
}

func (s *Server) webBuildVersion() string {
	if s.webDir == "" {
		return ""
	}
	data, err := os.ReadFile(filepath.Join(s.webDir, "sw.js"))
	if err != nil {
		return ""
	}
	match := serviceWorkerBuildHash.FindSubmatch(data)
	if len(match) != 2 {
		return ""
	}
	value := strings.TrimSpace(string(match[1]))
	if value == "" || strings.Contains(value, "__YH_") {
		return ""
	}
	return value
}

func (s *Server) reloadMobileRelease() (webVersion string, apk *MobileAPKRelease, changed bool) {
	webVersion = s.webBuildVersion()
	var manifest mobileReleaseManifest
	if s.releaseFile != "" {
		if data, err := os.ReadFile(s.releaseFile); err == nil {
			if err := json.Unmarshal(data, &manifest); err != nil {
				logRequest("mobile release manifest is invalid: %v", err)
			}
		}
	}
	if webVersion == "" {
		webVersion = strings.TrimSpace(manifest.WebVersion)
	}
	if webVersion == "" {
		webVersion = ControlPlaneVersion
	}
	apk = manifest.apk()

	s.release.mu.Lock()
	changed = !s.release.initialized || s.release.webVersion != webVersion
	if apk != nil {
		if s.release.apk == nil || s.release.apk.VersionCode != apk.VersionCode {
			changed = true
		}
	}
	s.release.webVersion = webVersion
	s.release.apk = apk
	s.release.initialized = true
	s.release.mu.Unlock()
	return webVersion, apk, changed
}

func (s *Server) handleMobileRelease(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	webVersion, apk := s.releaseSnapshot()
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, map[string]any{"webVersion": webVersion, "apk": apk})
}

// broadcastUpdateAvailable sends a lightweight version event to every online
// phone. It carries release metadata only: no user, host, session, prompt, or
// chat content.
func (s *Server) broadcastUpdateAvailable(webVersion string, apk *MobileAPKRelease) {
	event := map[string]any{"type": "app.update_available", "webVersion": webVersion}
	if apk != nil {
		event["apk"] = apk
	}
	s.realtime.mu.Lock()
	clients := make([]*realtimeClient, 0)
	for _, userClients := range s.realtime.users {
		for client := range userClients {
			clients = append(clients, client)
		}
	}
	s.realtime.mu.Unlock()
	for _, client := range clients {
		writeRealtimeJSON(client, event)
	}
	logRequest("mobile release broadcast web=%s apk=%d clients=%d", webVersion, apkVersionCode(apk), len(clients))
}

func apkVersionCode(apk *MobileAPKRelease) int {
	if apk == nil {
		return 0
	}
	return apk.VersionCode
}

func (s *Server) StartReleaseWatcher(ctx context.Context) {
	webVersion, apk, _ := s.reloadMobileRelease()
	s.release.mu.Lock()
	s.release.lastWeb = webVersion
	s.release.lastCode = apkVersionCode(apk)
	s.release.mu.Unlock()
	go func() {
		ticker := time.NewTicker(mobileReleasePollInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				s.checkMobileRelease()
			}
		}
	}()
}

func (s *Server) checkMobileRelease() {
	webVersion, apk, _ := s.reloadMobileRelease()
	code := apkVersionCode(apk)
	s.release.mu.Lock()
	webChanged := s.release.lastWeb != "" && s.release.lastWeb != webVersion
	codeChanged := s.release.lastCode != 0 && s.release.lastCode != code
	s.release.lastWeb = webVersion
	s.release.lastCode = code
	s.release.mu.Unlock()
	if webChanged || codeChanged {
		s.broadcastUpdateAvailable(webVersion, apk)
	}
}

// ReloadMobileRelease is the SIGHUP entry point.
func (s *Server) ReloadMobileRelease() {
	webVersion, apk, changed := s.reloadMobileRelease()
	if changed {
		s.broadcastUpdateAvailable(webVersion, apk)
	}
}
