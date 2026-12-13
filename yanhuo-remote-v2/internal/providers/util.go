package providers

import (
	"net/url"
	"strings"
)

// normalizeVersionedBaseURL appends /v1 only when the configured endpoint does
// not already end in a version-looking path segment (v1, v2, v1beta, ...).
func normalizeVersionedBaseURL(baseURL string) string {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		return base
	}
	parsed, err := url.Parse(base)
	if err != nil {
		return base
	}
	path := strings.TrimRight(parsed.Path, "/")
	last := path
	if index := strings.LastIndex(path, "/"); index >= 0 {
		last = path[index+1:]
	}
	if len(last) >= 2 && (last[0] == 'v' || last[0] == 'V') && last[1] >= '0' && last[1] <= '9' {
		return base
	}
	return base + "/v1"
}

func clampMaxTokens(value, fallback int) int {
	if value > 0 {
		return value
	}
	return fallback
}
