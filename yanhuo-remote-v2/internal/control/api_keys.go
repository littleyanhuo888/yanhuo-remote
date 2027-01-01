package control

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"

	"github.com/google/uuid"
)

const apiKeyTokenPrefix = "yhr_"

type apiKeyRow struct {
	ID             string
	OrganizationID string
	UserID         string
	Name           *string
	Prefix         string
	KeyHash        string
	Scopes         []string
	ExpiresAt      *int64
	LastUsedAt     *int64
	RevokedAt      *int64
	CreatedAt      int64
	UpdatedAt      int64
}

func hashAPIKey(plaintext string) []byte {
	sum := sha256.Sum256([]byte(plaintext))
	return sum[:]
}

func hashAPIKeyHex(plaintext string) string {
	return hex.EncodeToString(hashAPIKey(plaintext))
}

func generateAPIKeyPlaintext() (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return apiKeyTokenPrefix + base64.RawURLEncoding.EncodeToString(raw), nil
}

func scanAPIKey(scanner interface{ Scan(...any) error }) (*apiKeyRow, error) {
	var row apiKeyRow
	var name sql.NullString
	var scopesRaw string
	var expiresAt, lastUsedAt, revokedAt sql.NullInt64
	if err := scanner.Scan(&row.ID, &row.OrganizationID, &row.UserID, &name, &row.Prefix, &row.KeyHash, &scopesRaw, &expiresAt, &lastUsedAt, &revokedAt, &row.CreatedAt, &row.UpdatedAt); err != nil {
		return nil, err
	}
	row.Name = nullString(name)
	row.ExpiresAt = nullInt(expiresAt)
	row.LastUsedAt = nullInt(lastUsedAt)
	row.RevokedAt = nullInt(revokedAt)
	row.Scopes = []string{}
	if strings.TrimSpace(scopesRaw) != "" {
		_ = json.Unmarshal([]byte(scopesRaw), &row.Scopes)
	}
	return &row, nil
}

const apiKeySelect = `SELECT id,organization_id,user_id,name,prefix,key_hash,scopes,expires_at,last_used_at,revoked_at,created_at,updated_at FROM api_keys`

func normalizeAPIKeyScopes(raw any) ([]string, error) {
	if raw == nil {
		return []string{"*"}, nil
	}
	items, ok := raw.([]any)
	if !ok {
		return nil, newTRPCError("BAD_REQUEST", "scopes must be an array of strings", 400)
	}
	if len(items) > 32 {
		return nil, newTRPCError("BAD_REQUEST", "at most 32 scopes are allowed", 400)
	}
	seen := map[string]bool{}
	out := []string{}
	for _, item := range items {
		scope, ok := item.(string)
		scope = strings.TrimSpace(scope)
		if !ok || scope == "" || len(scope) > 80 || strings.ContainsAny(scope, "\x00\r\n") {
			return nil, newTRPCError("BAD_REQUEST", "scopes must be non-empty strings of at most 80 characters", 400)
		}
		if seen[scope] {
			continue
		}
		seen[scope] = true
		out = append(out, scope)
	}
	if len(out) == 0 {
		return nil, newTRPCError("BAD_REQUEST", "at least one scope is required", 400)
	}
	return out, nil
}

func requiredAPIKeyName(input map[string]any) (string, error) {
	raw, exists := input["name"]
	if !exists || raw == nil {
		return "", newTRPCError("BAD_REQUEST", "name is required", 400)
	}
	name, ok := raw.(string)
	if !ok || len(name) < 1 {
		return "", newTRPCError("BAD_REQUEST", "name is required", 400)
	}
	// zod only enforces min(1), but better-auth's createApiKey endpoint rejects
	// names over 32 UTF-16 code units; routers surface that as this exact
	// BAD_REQUEST contract.
	if cloudChatZStringLength(name) > 32 {
		return "", newTRPCError("BAD_REQUEST", "The name length is either too large or too small.", 400)
	}
	return name, nil
}

func (s *Server) apiKeyCreateAPI(ctx context.Context, user *User, activeOrganizationID string, input map[string]any) (any, error) {
	organizationID := strings.TrimSpace(activeOrganizationID)
	if organizationID == "" {
		return nil, newTRPCError("BAD_REQUEST", "Active organization required to create an API key", 400)
	}
	name, err := requiredAPIKeyName(input)
	if err != nil {
		return nil, err
	}
	scopes, err := normalizeAPIKeyScopes(input["scopes"])
	if err != nil {
		return nil, err
	}
	plaintext, err := generateAPIKeyPlaintext()
	if err != nil {
		return nil, err
	}
	scopesJSON, _ := json.Marshal(scopes)
	now := nowMillis()
	id := uuid.NewString()
	prefix := plaintext
	if len(prefix) > 12 {
		prefix = prefix[:12]
	}
	_, err = s.auth.db.ExecContext(ctx, `INSERT INTO api_keys(id,organization_id,user_id,name,prefix,key_hash,scopes,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
		id, organizationID, user.ID, name, prefix, hashAPIKeyHex(plaintext), string(scopesJSON), now, now)
	if err != nil {
		return nil, err
	}
	// Upstream returns the plaintext exactly once. Listing never includes it.
	return map[string]any{"key": plaintext}, nil
}

func (s *Server) apiKeyListAPI(ctx context.Context, user *User, _ string) (any, error) {
	// API keys are personal credentials upstream: list is scoped to the user,
	// not the currently active organization.
	rows, err := s.auth.db.QueryContext(ctx, apiKeySelect+` WHERE user_id=? ORDER BY created_at DESC,id DESC`, user.ID)
	if err != nil {
		return nil, err
	}
	keys := []*apiKeyRow{}
	for rows.Next() {
		row, scanErr := scanAPIKey(rows)
		if scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		keys = append(keys, row)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(keys))
	for _, row := range keys {
		lastUsed := msTime(row.LastUsedAt)
		out = append(out, map[string]any{
			"id":          row.ID,
			"name":        row.Name,
			"start":       row.Prefix,
			"createdAt":   isoTime(row.CreatedAt),
			"lastRequest": lastUsed,
		})
	}
	return out, nil
}

func (s *Server) apiKeyRevokeAPI(ctx context.Context, user *User, _ string, input map[string]any) (any, error) {
	id, err := requireUUIDString(input, "id")
	if err != nil {
		return nil, err
	}
	// Upstream revocation is a hard delete scoped only by the owning user.
	// In particular it is independent of whichever organization is active.
	result, err := s.auth.db.ExecContext(ctx, `DELETE FROM api_keys WHERE id=? AND user_id=?`, id, user.ID)
	if err != nil {
		return nil, err
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return nil, err
	}
	if affected == 0 {
		return nil, newTRPCError("NOT_FOUND", "API key not found", 404)
	}
	return nil, nil
}

type apiKeyVerification struct {
	ID             string
	OrganizationID string
	UserID         string
	Scopes         []string
	Prefix         string
}

func apiKeyScopesAllow(scopes []string, required string) bool {
	required = strings.TrimSpace(required)
	if required == "" {
		return true
	}
	for _, scope := range scopes {
		if scope == "*" || scope == required {
			return true
		}
		if strings.HasSuffix(scope, ":*") && strings.HasPrefix(required, strings.TrimSuffix(scope, "*")) {
			return true
		}
	}
	return false
}

// VerifyAPIKey authenticates a plaintext personal API key without ever storing
// or logging it. It is deliberately separate from session-cookie auth so the
// HTTP auth integration can adopt it without changing the tRPC procedure layer.
func (s *AuthStore) VerifyAPIKey(ctx context.Context, plaintext, requiredScope string) (*apiKeyVerification, error) {
	plaintext = strings.TrimSpace(plaintext)
	if plaintext == "" || len(plaintext) > 256 {
		return nil, newTRPCError("UNAUTHORIZED", "Invalid API key", 401)
	}
	candidateHash := hashAPIKey(plaintext)
	candidateHex := hex.EncodeToString(candidateHash)
	row, err := scanAPIKey(s.db.QueryRowContext(ctx, apiKeySelect+` WHERE key_hash=?`, candidateHex))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, newTRPCError("UNAUTHORIZED", "Invalid API key", 401)
	}
	if err != nil {
		return nil, err
	}
	storedHash, decodeErr := hex.DecodeString(row.KeyHash)
	if decodeErr != nil || len(storedHash) != sha256.Size || subtle.ConstantTimeCompare(storedHash, candidateHash) != 1 {
		return nil, newTRPCError("UNAUTHORIZED", "Invalid API key", 401)
	}
	now := nowMillis()
	if row.RevokedAt != nil {
		return nil, newTRPCError("UNAUTHORIZED", "API key has been revoked", 401)
	}
	if row.ExpiresAt != nil && *row.ExpiresAt <= now {
		return nil, newTRPCError("UNAUTHORIZED", "API key has expired", 401)
	}
	if !apiKeyScopesAllow(row.Scopes, requiredScope) {
		return nil, newTRPCError("FORBIDDEN", "API key does not include the required scope", 403)
	}
	// Last-use is observational and must never turn a valid authentication into
	// a failure because of a transient write conflict.
	_, _ = s.db.ExecContext(ctx, `UPDATE api_keys SET last_used_at=? WHERE id=?`, now, row.ID)
	return &apiKeyVerification{ID: row.ID, OrganizationID: row.OrganizationID, UserID: row.UserID, Scopes: append([]string(nil), row.Scopes...), Prefix: row.Prefix}, nil
}
