package control

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

// Mode selects the deployment contract. Local keeps the desktop-embedded
// behaviour byte-for-byte; cloud disables the default password account and
// requires community OAuth for every business request.
type Mode string

const (
	ModeLocal Mode = "local"
	ModeCloud Mode = "cloud"
)

// CloudOptions wires the cloud-only surfaces into the control server.
type CloudOptions struct {
	Mode         string
	WebDir       string
	DownloadsDir string
	ReleaseFile  string
}

func parseMode(raw string) (Mode, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "local":
		return ModeLocal, nil
	case "cloud":
		return ModeCloud, nil
	default:
		return "", fmt.Errorf("unsupported control mode %q", raw)
	}
}

func (s *Server) ConfigureCloud(options CloudOptions) error {
	mode, err := parseMode(options.Mode)
	if err != nil {
		return err
	}
	s.mode = mode
	s.webDir = strings.TrimSpace(options.WebDir)
	s.downloadsDir = strings.TrimSpace(options.DownloadsDir)
	s.releaseFile = strings.TrimSpace(options.ReleaseFile)
	if s.downloadsDir == "" && s.webDir != "" {
		s.downloadsDir = filepath.Join(filepath.Dir(s.webDir), "download")
	}
	if s.webDir != "" {
		s.mux.HandleFunc("/", s.handleStatic)
	}
	if s.mode == ModeCloud && s.webDir == "" {
		return errors.New("cloud mode requires -web pointing at the built mobile PWA")
	}
	return nil
}

func (s *Server) CloudMode() bool { return s.mode == ModeCloud }

func (s *Server) trustedOrigin(origin string, r *http.Request) bool {
	parsed, err := url.Parse(origin)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme == "capacitor" && strings.EqualFold(parsed.Hostname(), "localhost") {
		return true
	}
	if scheme == "app" {
		return s.mode != ModeCloud
	}
	if scheme != "http" && scheme != "https" {
		return false
	}
	requestScheme := "http"
	if r.TLS != nil || strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")), "https") {
		requestScheme = "https"
	}
	if scheme == requestScheme && strings.EqualFold(parsed.Host, r.Host) {
		return true
	}
	// Capacitor's default Android/iOS origin when the shell serves local files.
	if scheme == "https" && strings.EqualFold(parsed.Hostname(), "localhost") && parsed.Port() == "" {
		return true
	}
	trimmed := strings.TrimRight(origin, "/")
	for _, trusted := range strings.Split(os.Getenv("YH_CONTROLD_TRUSTED_ORIGINS"), ",") {
		if trusted = strings.TrimSpace(trusted); trusted != "" && strings.TrimRight(trusted, "/") == trimmed {
			return true
		}
	}
	if s.mode == ModeCloud {
		return false
	}
	host := strings.ToLower(parsed.Hostname())
	if host == "localhost" {
		return true
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

func (s *Server) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		allowed := origin != "" && s.trustedOrigin(origin, r)
		if allowed {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Credentials", "true")
		}
		if r.Method == http.MethodOptions {
			if origin != "" && !allowed {
				http.Error(w, "origin not allowed", http.StatusForbidden)
				return
			}
			if requestHeaders := r.Header.Get("Access-Control-Request-Headers"); requestHeaders != "" {
				w.Header().Set("Access-Control-Allow-Headers", requestHeaders)
			} else {
				w.Header().Set("Access-Control-Allow-Headers", "Authorization,Content-Type,trpc-accept,x-trpc-source,x-superset-client,x-superset-organization-id")
			}
			w.Header().Set("Access-Control-Allow-Methods", "GET,POST,PATCH,PUT,DELETE,OPTIONS")
			w.Header().Set("Access-Control-Max-Age", "600")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Access-Control-Allow-Headers", "Authorization,Content-Type,trpc-accept,x-trpc-source,x-superset-client,x-superset-organization-id")
		w.Header().Set("Access-Control-Allow-Methods", "GET,POST,PATCH,PUT,DELETE,OPTIONS")
		w.Header().Set("Access-Control-Expose-Headers", "set-auth-jwt")
		next.ServeHTTP(w, r)
	})
}

func staticCacheControlForPath(filePath string) string {
	normalized := strings.ReplaceAll(filePath, "\\", "/")
	lower := strings.ToLower(normalized)
	base := lower
	if index := strings.LastIndex(base, "/"); index >= 0 {
		base = base[index+1:]
	}
	if base == "index.html" || base == "sw.js" || base == "manifest.webmanifest" {
		return "no-cache"
	}
	if strings.Contains(lower, "/assets/") || strings.HasPrefix(lower, "assets/") {
		return "public, max-age=31536000, immutable"
	}
	return "public, max-age=300"
}

func pathWithinRoot(root, candidate string) bool {
	relative, err := filepath.Rel(root, candidate)
	if err != nil {
		return false
	}
	return relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) && !filepath.IsAbs(relative)
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	if s.webDir == "" || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
		http.NotFound(w, r)
		return
	}
	for _, reserved := range []string{"/api/", "/v2/", "/hosts/", "/presence", "/healthz", "/download/"} {
		if strings.HasPrefix(r.URL.Path, reserved) || r.URL.Path == strings.TrimSuffix(reserved, "/") {
			http.NotFound(w, r)
			return
		}
	}
	root, err := filepath.Abs(s.webDir)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	clean := path.Clean("/" + r.URL.Path)
	candidate := filepath.Join(root, filepath.FromSlash(clean))
	if !pathWithinRoot(root, candidate) {
		http.NotFound(w, r)
		return
	}
	if info, statErr := os.Stat(candidate); statErr == nil && !info.IsDir() {
		w.Header().Set("Cache-Control", staticCacheControlForPath(clean))
		http.ServeFile(w, r, candidate)
		return
	}
	if path.Ext(clean) != "" {
		http.NotFound(w, r)
		return
	}
	index := filepath.Join(root, "index.html")
	if !pathWithinRoot(root, index) {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeFile(w, r, index)
}

func (s *Server) handleDownload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.downloadsDir == "" {
		http.NotFound(w, r)
		return
	}
	name := strings.TrimPrefix(r.URL.Path, "/download/")
	if name == "" || strings.ContainsAny(name, `/\`) || name == "." || name == ".." {
		http.NotFound(w, r)
		return
	}
	root, err := filepath.Abs(s.downloadsDir)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	file := filepath.Join(root, name)
	if !pathWithinRoot(root, file) {
		http.NotFound(w, r)
		return
	}
	info, err := os.Stat(file)
	if err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	if strings.EqualFold(filepath.Ext(name), ".apk") {
		w.Header().Set("Content-Type", "application/vnd.android.package-archive")
		w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", name))
	}
	http.ServeFile(w, r, file)
}

// mobileHostsAPI is the cloud replacement for the owner-token host list. It
// never accepts a caller-supplied user id: the session decides whose hosts are
// returned, and every mutation re-checks ownership.
func (s *Server) handleMobileHosts(w http.ResponseWriter, r *http.Request) {
	sess, user, err := s.session(r)
	if err != nil {
		writeJSON(w, 401, map[string]any{"error": "UNAUTHORIZED"})
		return
	}
	switch {
	case r.URL.Path == "/api/mobile/hosts" && r.Method == http.MethodGet:
		organizationID := strings.TrimSpace(r.URL.Query().Get("organizationId"))
		if organizationID == "" {
			organizationID = sess.ActiveOrganizationID
		}
		member, memberErr := s.auth.IsOrganizationMember(r.Context(), user.ID, organizationID)
		if memberErr != nil {
			writeJSON(w, 500, map[string]any{"error": "could not verify membership"})
			return
		}
		if !member {
			writeJSON(w, 403, map[string]any{"error": "FORBIDDEN"})
			return
		}
		hosts, listErr := s.auth.ListHostsForUser(r.Context(), user.ID, organizationID)
		if listErr != nil {
			writeJSON(w, 500, map[string]any{"error": "could not list hosts"})
			return
		}
		rows := make([]map[string]any, 0, len(hosts))
		for _, host := range hosts {
			rows = append(rows, map[string]any{
				"id":             host.MachineID,
				"hostId":         host.OrganizationID + ":" + host.MachineID,
				"name":           host.Name,
				"online":         s.IsRelayHostOnline(host.OrganizationID, host.MachineID),
				"organizationId": host.OrganizationID,
				"version":        host.Version,
				"platform":       host.Platform,
				"installSource":  host.InstallSource,
			})
		}
		writeJSON(w, 200, map[string]any{"hosts": rows})
	case strings.HasPrefix(r.URL.Path, "/api/mobile/hosts/"):
		hostID := strings.TrimPrefix(r.URL.Path, "/api/mobile/hosts/")
		organizationID, machineID, ok := strings.Cut(hostID, ":")
		if !ok || organizationID == "" || machineID == "" {
			writeJSON(w, 400, map[string]any{"error": "hostId must be organization:machine"})
			return
		}
		owns, ownErr := s.auth.UserOwnsHost(r.Context(), user.ID, organizationID, machineID)
		if ownErr != nil {
			writeJSON(w, 500, map[string]any{"error": "could not verify ownership"})
			return
		}
		if !owns {
			writeJSON(w, 404, map[string]any{"error": "NOT_FOUND"})
			return
		}
		switch r.Method {
		case http.MethodPatch:
			var body struct {
				Name string `json:"name"`
			}
			if err := readJSON(r, &body); err != nil {
				writeJSON(w, 400, map[string]any{"error": "invalid json"})
				return
			}
			name := strings.TrimSpace(body.Name)
			if name == "" || len([]rune(name)) > 80 || strings.ContainsAny(name, "\r\n\x00") {
				writeJSON(w, 400, map[string]any{"error": "name must be 1-80 characters"})
				return
			}
			if err := s.auth.RenameHost(r.Context(), organizationID, machineID, name); err != nil {
				writeJSON(w, 500, map[string]any{"error": "could not rename host"})
				return
			}
			writeJSON(w, 200, map[string]any{"ok": true, "hostId": hostID, "name": name})
		case http.MethodDelete:
			if err := s.auth.DeleteHost(r.Context(), organizationID, machineID); err != nil {
				writeJSON(w, 500, map[string]any{"error": "could not delete host"})
				return
			}
			s.disconnectRelayHost(hostID)
			writeJSON(w, 200, map[string]any{"ok": true, "hostId": hostID, "deleted": true})
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	default:
		http.NotFound(w, r)
	}
}

func (s *Server) disconnectRelayHost(hostID string) {
	s.relay.mu.Lock()
	host := s.relay.hosts[hostID]
	if host != nil {
		delete(s.relay.hosts, hostID)
	}
	s.relay.mu.Unlock()
	if host != nil {
		_ = host.conn.Close(relayCloseReplaced, "host unbound")
		s.failHostStreams(hostID, errors.New("host unbound"))
	}
}

func isoNow() time.Time { return time.Now().UTC() }

func jsonString(value any) string {
	data, _ := json.Marshal(value)
	return string(data)
}
