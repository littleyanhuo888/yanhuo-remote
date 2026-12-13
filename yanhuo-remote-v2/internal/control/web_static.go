package control

import (
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
)

func cleanWebRequestPath(requestPath string) (string, bool) {
	if strings.ContainsRune(requestPath, 0) {
		return "", false
	}
	cleaned := path.Clean("/" + requestPath)
	if cleaned == "/" {
		return "index.html", true
	}
	trimmed := strings.TrimPrefix(cleaned, "/")
	if trimmed == "" || trimmed == "." || strings.HasPrefix(trimmed, "../") || strings.Contains(trimmed, "/../") {
		return "", false
	}
	return trimmed, true
}

func immutableWebAsset(requestPath string) bool {
	return strings.HasPrefix(requestPath, "/assets/")
}

// handleWebStatic serves the built mobile PWA when -web is configured. It is
// deliberately small rather than http.FileServer: index.html/sw.js always use
// no-cache, hashed assets are immutable, and unknown application routes fall
// back to the SPA shell without turning missing asset paths into HTML.
func (s *Server) handleWebStatic(w http.ResponseWriter, r *http.Request) {
	if strings.TrimSpace(s.webDir) == "" {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeJSON(w, 405, map[string]any{"error": "method not allowed"})
		return
	}
	name, ok := cleanWebRequestPath(r.URL.Path)
	if !ok {
		http.Error(w, "invalid path", 400)
		return
	}
	filename := filepath.Join(s.webDir, filepath.FromSlash(name))
	info, err := os.Stat(filename)
	if err != nil || info.IsDir() {
		// Hashed assets and downloads are real files. Everything else is a
		// client-side application route and receives the SPA shell.
		if path.Ext(name) != "" {
			http.NotFound(w, r)
			return
		}
		name = "index.html"
		filename = filepath.Join(s.webDir, "index.html")
		if _, err := os.Stat(filename); err != nil {
			http.NotFound(w, r)
			return
		}
	}
	if name == "index.html" || name == "sw.js" || name == "manifest.webmanifest" {
		w.Header().Set("Cache-Control", "no-cache")
	} else if immutableWebAsset(r.URL.Path) {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "no-cache")
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeFile(w, r, filename)
}
