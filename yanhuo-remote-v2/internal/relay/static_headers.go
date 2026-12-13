package relay

import (
	"net/http"
	"regexp"
	"strings"
)

const (
	staticCacheNoCache       = "no-cache"
	staticCacheImmutableYear = "public, max-age=31536000, immutable"
	staticCacheShort         = "public, max-age=300"
)

var staticCacheHashPattern = regexp.MustCompile(`[.-][A-Za-z0-9_-]{8,}\.`)

// staticCacheControlForPath implements the mobile/PWA cache tiers:
//   - index.html and sw.js are never cached, so deployments and service-worker
//     updates are picked up immediately;
//   - /assets/* and filename-hashed resources are immutable for one year;
//   - other static files receive a short five-minute cache.
//
// The helper accepts either URL paths or host filesystem paths because
// handleStatic resolves files before serving them.
func staticCacheControlForPath(filePath string) string {
	normalized := strings.ReplaceAll(filePath, "\\", "/")
	lower := strings.ToLower(normalized)
	base := lower
	if index := strings.LastIndex(base, "/"); index >= 0 {
		base = base[index+1:]
	}
	if base == "index.html" || base == "sw.js" {
		return staticCacheNoCache
	}
	if strings.Contains(lower, "/assets/") || strings.HasPrefix(lower, "assets/") || staticCacheHashPattern.MatchString(lower) {
		return staticCacheImmutableYear
	}
	return staticCacheShort
}

// staticCacheApplyHeaders is the single call SA-26 needs in handleStatic before
// http.ServeFile, using the exact filesystem path that is about to be served.
func staticCacheApplyHeaders(w http.ResponseWriter, filePath string) {
	w.Header().Set("Cache-Control", staticCacheControlForPath(filePath))
}
