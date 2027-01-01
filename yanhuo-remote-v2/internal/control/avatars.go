package control

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

const maxAvatarBytes = 2 * 1024 * 1024

var (
	localeTagRegex = regexp.MustCompile(`^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$`)
	avatarFileRe   = regexp.MustCompile(`^[a-zA-Z0-9_-]+\.(png|jpg|webp|gif)$`)
)

func validLocaleTag(locale string) bool {
	return localeTagRegex.MatchString(locale)
}

func allowedAvatarExt(mime string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(mime)) {
	case "image/png":
		return ".png", true
	case "image/jpeg", "image/jpg":
		return ".jpg", true
	case "image/webp":
		return ".webp", true
	case "image/gif":
		return ".gif", true
	default:
		return "", false
	}
}

func avatarContentTypeForExt(ext string) string {
	switch strings.ToLower(ext) {
	case ".png":
		return "image/png"
	case ".jpg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	default:
		return "application/octet-stream"
	}
}

func detectAvatarMagic(data []byte, ext string) bool {
	switch ext {
	case ".png":
		return len(data) >= 8 && bytes.Equal(data[:8], []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a})
	case ".jpg":
		return len(data) >= 3 && data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff
	case ".gif":
		return len(data) >= 6 && (string(data[:6]) == "GIF87a" || string(data[:6]) == "GIF89a")
	case ".webp":
		return len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP"
	default:
		return false
	}
}

func (s *Server) avatarsDir() string {
	return filepath.Join(filepath.Dir(s.auth.dbPath), "avatars")
}

func (s *Server) saveLocalAvatar(userID, mimeType, fileData string) (string, error) {
	declaredExt, ok := allowedAvatarExt(mimeType)
	if !ok {
		return "", newTRPCError("BAD_REQUEST", "unsupported avatar mimeType (allowed: png, jpeg, webp, gif)", 400)
	}
	raw := strings.TrimSpace(fileData)
	if strings.HasPrefix(strings.ToLower(raw), "data:") {
		comma := strings.IndexByte(raw, ',')
		if comma < 0 {
			return "", newTRPCError("BAD_REQUEST", "invalid avatar data URL", 400)
		}
		meta := strings.TrimPrefix(raw[:comma], "data:")
		meta = strings.TrimPrefix(meta, "DATA:")
		parts := strings.Split(meta, ";")
		dataMime := strings.TrimSpace(parts[0])
		dataExt, dataOK := allowedAvatarExt(dataMime)
		if !dataOK || dataExt != declaredExt {
			return "", newTRPCError("BAD_REQUEST", "avatar data URL mimeType does not match allowed image type", 400)
		}
		hasBase64 := false
		for _, p := range parts[1:] {
			if strings.EqualFold(strings.TrimSpace(p), "base64") {
				hasBase64 = true
				break
			}
		}
		if !hasBase64 {
			return "", newTRPCError("BAD_REQUEST", "avatar data URL must be base64-encoded", 400)
		}
		raw = raw[comma+1:]
	}
	// Reject oversized payloads before allocating a huge decoded buffer.
	maxEncoded := base64.StdEncoding.EncodedLen(maxAvatarBytes) + 64
	if len(raw) > maxEncoded {
		return "", newTRPCError("BAD_REQUEST", "avatar exceeds maximum size of 2 MiB", 400)
	}
	decoded, err := base64.StdEncoding.DecodeString(raw)
	if err != nil {
		return "", newTRPCError("BAD_REQUEST", "invalid base64 avatar payload", 400)
	}
	if len(decoded) == 0 || len(decoded) > maxAvatarBytes {
		return "", newTRPCError("BAD_REQUEST", "avatar must be between 1 byte and 2 MiB", 400)
	}
	if !detectAvatarMagic(decoded, declaredExt) {
		return "", newTRPCError("BAD_REQUEST", "avatar content does not match declared image type", 400)
	}

	dir := s.avatarsDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	nonce := make([]byte, 8)
	_, _ = rand.Read(nonce)
	safeUser := strings.ReplaceAll(userID, "-", "")
	if len(safeUser) > 16 {
		safeUser = safeUser[:16]
	}
	filename := safeUser + "-" + hex.EncodeToString(nonce) + declaredExt
	fullPath := filepath.Join(dir, filename)
	if !pathWithinRoot(dir, fullPath) {
		return "", newTRPCError("BAD_REQUEST", "invalid avatar path", 400)
	}
	if err := os.WriteFile(fullPath, decoded, 0o600); err != nil {
		return "", err
	}
	return strings.TrimRight(s.issuer, "/") + "/api/avatars/" + filename, nil
}

func (s *Server) handleAvatarFile(w http.ResponseWriter, r *http.Request) {
	if s.mode == ModeCloud {
		http.NotFound(w, r)
		return
	}
	name := strings.TrimPrefix(r.URL.Path, "/api/avatars/")
	if !avatarFileRe.MatchString(name) {
		http.NotFound(w, r)
		return
	}
	dir, err := filepath.Abs(s.avatarsDir())
	if err != nil {
		http.NotFound(w, r)
		return
	}
	fullPath := filepath.Join(dir, name)
	if !pathWithinRoot(dir, fullPath) {
		http.NotFound(w, r)
		return
	}
	info, err := os.Stat(fullPath)
	if err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", avatarContentTypeForExt(filepath.Ext(name)))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "public, max-age=3600")
	http.ServeFile(w, r, fullPath)
}
