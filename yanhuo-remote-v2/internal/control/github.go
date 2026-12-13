package control

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
)

type githubConnectState struct {
	UserID    string
	ExpiresAt time.Time
}

type githubDiscoveryCacheEntry struct {
	Identity  *githubIdentity
	ExpiresAt time.Time
}

type githubIdentity struct {
	Login        string
	Name         string
	Token        string
	Source       string
	Stored       bool
	LastSyncedAt *time.Time
}

var githubHTTPClient = &http.Client{Timeout: 20 * time.Second}

func (s *Server) githubStateInit() {
	s.githubMu.Lock()
	defer s.githubMu.Unlock()
	if s.githubStates == nil {
		s.githubStates = map[string]githubConnectState{}
	}
}

func (s *Server) githubSecretKey() ([]byte, error) {
	path := filepath.Join(filepath.Dir(s.auth.dbPath), "github-token.key")
	if data, err := os.ReadFile(path); err == nil {
		trimmed := strings.TrimSpace(string(data))
		if decoded, decodeErr := base64.RawStdEncoding.DecodeString(trimmed); decodeErr == nil && len(decoded) == 32 {
			return decoded, nil
		}
		if len(trimmed) == 32 {
			return []byte(trimmed), nil
		}
		return nil, fmt.Errorf("invalid github token key")
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, []byte(base64.RawStdEncoding.EncodeToString(key)), 0o600); err != nil {
		return nil, err
	}
	return key, nil
}

func encryptGithubToken(key []byte, token string) (string, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nonce, nonce, []byte(token), nil)
	return base64.RawStdEncoding.EncodeToString(sealed), nil
}

func decryptGithubToken(key []byte, encoded string) (string, error) {
	data, err := base64.RawStdEncoding.DecodeString(encoded)
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	if len(data) < gcm.NonceSize()+gcm.Overhead() {
		return "", errors.New("encrypted token is too short")
	}
	plain, err := gcm.Open(nil, data[:gcm.NonceSize()], data[gcm.NonceSize():], nil)
	if err != nil {
		return "", err
	}
	return string(plain), nil
}

func githubAPI(ctx context.Context, token, method, endpoint string, out any) error {
	req, err := http.NewRequestWithContext(ctx, method, endpoint, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("User-Agent", "yanhuo-control-local")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	res, err := githubHTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(res.Body, 512))
		return fmt.Errorf("github api status %d: %s", res.StatusCode, strings.TrimSpace(string(body)))
	}
	return json.NewDecoder(res.Body).Decode(out)
}

func validateGithubToken(ctx context.Context, token string) (login, name string, err error) {
	var user struct {
		Login string `json:"login"`
		Name  string `json:"name"`
	}
	if err = githubAPI(ctx, token, http.MethodGet, "https://api.github.com/user", &user); err != nil {
		return "", "", err
	}
	return user.Login, user.Name, nil
}

func (s *Server) storedGithubIdentity(ctx context.Context, userID string) (*githubIdentity, error) {
	key, err := s.githubSecretKey()
	if err != nil {
		return nil, err
	}
	row := s.auth.db.QueryRowContext(ctx, `SELECT login,name,token_encrypted,source,last_synced_at FROM github_connections WHERE user_id=?`, userID)
	var login, encrypted, source string
	var name sql.NullString
	var synced sql.NullInt64
	if err := row.Scan(&login, &name, &encrypted, &source, &synced); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	token, err := decryptGithubToken(key, encrypted)
	if err != nil {
		return nil, err
	}
	identity := &githubIdentity{Login: login, Token: token, Source: source, Stored: true}
	if name.Valid {
		identity.Name = name.String
	}
	if synced.Valid {
		t := time.UnixMilli(synced.Int64)
		identity.LastSyncedAt = &t
	}
	return identity, nil
}

func environmentGithubToken() string {
	for _, key := range []string{"GH_TOKEN", "GITHUB_TOKEN"} {
		if token := strings.TrimSpace(os.Getenv(key)); token != "" {
			return token
		}
	}
	return ""
}

func (s *Server) resolveGithubIdentity(ctx context.Context, userID string) (*githubIdentity, error) {
	if stored, err := s.storedGithubIdentity(ctx, userID); err != nil {
		return nil, err
	} else if stored != nil {
		return stored, nil
	}
	var tombstone int
	if err := s.auth.db.QueryRowContext(ctx, `SELECT 1 FROM github_disconnects WHERE user_id=?`, userID).Scan(&tombstone); err == nil {
		return nil, nil
	}
	s.githubStateInit()
	s.githubMu.Lock()
	cached, hasCached := s.githubDiscoveryCache[userID]
	s.githubMu.Unlock()
	if hasCached && time.Now().Before(cached.ExpiresAt) {
		return cached.Identity, nil
	}
	if token := environmentGithubToken(); token != "" {
		login, name, err := validateGithubToken(ctx, token)
		if err == nil {
			identity := &githubIdentity{Login: login, Name: name, Token: token, Source: "environment"}
			s.githubMu.Lock()
			if s.githubDiscoveryCache == nil {
				s.githubDiscoveryCache = map[string]githubDiscoveryCacheEntry{}
			}
			s.githubDiscoveryCache[userID] = githubDiscoveryCacheEntry{Identity: identity, ExpiresAt: time.Now().Add(2 * time.Minute)}
			s.githubMu.Unlock()
			return identity, nil
		}
	}
	s.githubMu.Lock()
	if s.githubDiscoveryCache == nil {
		s.githubDiscoveryCache = map[string]githubDiscoveryCacheEntry{}
	}
	s.githubDiscoveryCache[userID] = githubDiscoveryCacheEntry{ExpiresAt: time.Now().Add(30 * time.Second)}
	s.githubMu.Unlock()
	return nil, nil
}

func storeGithubCredentialInGit(ctx context.Context, login, token string) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", "-c", "credential.interactive=never", "credential", "approve")
	configureHiddenWindow(cmd)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GCM_INTERACTIVE=never", "GCM_GUI_PROMPT=false", "GIT_ASKPASS=")
	cmd.Stdin = strings.NewReader("protocol=https\nhost=github.com\nusername=" + login + "\npassword=" + token + "\n\n")
	_ = cmd.Run()
}

var githubCredentialReject = rejectGithubCredentialInGit

func rejectGithubCredentialInGit(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", "-c", "credential.interactive=never", "credential", "reject")
	configureHiddenWindow(cmd)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GCM_INTERACTIVE=never", "GCM_GUI_PROMPT=false", "GIT_ASKPASS=")
	cmd.Stdin = strings.NewReader("protocol=https\nhost=github.com\n\n")
	_ = cmd.Run()
}

func (s *Server) saveGithubIdentity(ctx context.Context, userID, token string) (*githubIdentity, error) {
	login, name, err := validateGithubToken(ctx, token)
	if err != nil {
		return nil, err
	}
	key, err := s.githubSecretKey()
	if err != nil {
		return nil, err
	}
	encrypted, err := encryptGithubToken(key, token)
	if err != nil {
		return nil, err
	}
	now := nowMillis()
	_, err = s.auth.db.ExecContext(ctx, `INSERT INTO github_connections(user_id,login,name,token_encrypted,source,created_at,updated_at)
		VALUES(?,?,?,?,?,?,?)
		ON CONFLICT(user_id) DO UPDATE SET login=excluded.login,name=excluded.name,token_encrypted=excluded.token_encrypted,source=excluded.source,updated_at=excluded.updated_at`, userID, login, nullableGithubString(name), encrypted, "pat", now, now)
	if err != nil {
		return nil, err
	}
	if _, err := s.auth.db.ExecContext(ctx, `DELETE FROM github_disconnects WHERE user_id=?`, userID); err != nil {
		return nil, err
	}
	s.githubMu.Lock()
	if s.githubDiscoveryCache != nil {
		delete(s.githubDiscoveryCache, userID)
	}
	s.githubMu.Unlock()
	storeGithubCredentialInGit(ctx, login, token)
	return &githubIdentity{Login: login, Name: name, Token: token, Source: "pat", Stored: true}, nil
}

func nullableGithubString(value string) any {
	if value == "" {
		return nil
	}
	return value
}

func deterministicGithubRepoUUID(repoID string) string {
	return uuid.NewSHA1(uuid.NameSpaceURL, []byte("github-repo:"+repoID)).String()
}

func (s *Server) syncGithubRepositories(ctx context.Context, userID string, identity *githubIdentity) error {
	type repo struct {
		ID            int64  `json:"id"`
		Name          string `json:"name"`
		FullName      string `json:"full_name"`
		DefaultBranch string `json:"default_branch"`
		Private       bool   `json:"private"`
		UpdatedAt     string `json:"updated_at"`
		Owner         struct {
			Login string `json:"login"`
		} `json:"owner"`
	}
	var allRepos []repo
	for page := 1; page <= 5; page++ {
		values := url.Values{}
		values.Set("per_page", "100")
		values.Set("page", fmt.Sprint(page))
		values.Set("sort", "updated")
		values.Set("affiliation", "owner,collaborator,organization_member")
		var repos []repo
		if err := githubAPI(ctx, identity.Token, http.MethodGet, "https://api.github.com/user/repos?"+values.Encode(), &repos); err != nil {
			return err
		}
		allRepos = append(allRepos, repos...)
		if len(repos) < 100 {
			break
		}
	}

	s.githubSyncMu.Lock()
	defer s.githubSyncMu.Unlock()
	tx, err := s.auth.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := nowMillis()
	for _, repo := range allRepos {
		remoteUpdated := now
		if parsed, err := time.Parse(time.RFC3339, repo.UpdatedAt); err == nil {
			remoteUpdated = parsed.UnixMilli()
		}
		defaultBranch := repo.DefaultBranch
		if defaultBranch == "" {
			defaultBranch = "main"
		}
		isPrivate := 0
		if repo.Private {
			isPrivate = 1
		}
		repoID := fmt.Sprint(repo.ID)
		if _, err := tx.ExecContext(ctx, `INSERT INTO github_repositories(id,user_id,github_repo_id,owner_login,name,full_name,default_branch,is_private,updated_at_remote,created_at,updated_at)
			VALUES(?,?,?,?,?,?,?,?,?,?,?)
			ON CONFLICT(user_id,github_repo_id) DO UPDATE SET owner_login=excluded.owner_login,name=excluded.name,full_name=excluded.full_name,default_branch=excluded.default_branch,is_private=excluded.is_private,updated_at_remote=excluded.updated_at_remote,updated_at=excluded.updated_at`,
			deterministicGithubRepoUUID(repoID), userID, repoID, repo.Owner.Login, repo.Name, repo.FullName, defaultBranch, isPrivate, remoteUpdated, now, now); err != nil {
			return err
		}
	}
	if identity.Stored {
		if _, err := tx.ExecContext(ctx, `UPDATE github_connections SET last_synced_at=?,updated_at=? WHERE user_id=?`, now, now, userID); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Server) createGithubConnectState(userID string) string {
	s.githubStateInit()
	state := uuid.NewString()
	s.githubMu.Lock()
	s.githubStates[state] = githubConnectState{UserID: userID, ExpiresAt: time.Now().Add(10 * time.Minute)}
	for key, value := range s.githubStates {
		if time.Now().After(value.ExpiresAt) {
			delete(s.githubStates, key)
		}
	}
	s.githubMu.Unlock()
	return state
}

func (s *Server) validGithubConnectState(state string) (string, bool) {
	s.githubStateInit()
	s.githubMu.Lock()
	defer s.githubMu.Unlock()
	value, ok := s.githubStates[state]
	if !ok || time.Now().After(value.ExpiresAt) {
		return "", false
	}
	return value.UserID, true
}

func (s *Server) consumeGithubConnectState(state string) {
	s.githubMu.Lock()
	delete(s.githubStates, state)
	s.githubMu.Unlock()
}

func githubConnectPage(state, message string) string {
	notice := ""
	if message != "" {
		notice = `<p class="error">` + html.EscapeString(message) + `</p>`
	}
	return `<!doctype html><html><head><meta charset="utf-8"><title>Connect GitHub</title><style>body{font-family:system-ui;background:#111;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0}main{width:min(520px,92vw);background:#1b1b1b;border:1px solid #333;border-radius:12px;padding:28px;box-sizing:border-box}input{width:100%;box-sizing:border-box;padding:10px;border-radius:7px;border:1px solid #555;background:#111;color:#eee;margin:8px 0 16px}button{padding:10px 16px;border:0;border-radius:7px;background:#3b82f6;color:white;font-weight:650}a{color:#93c5fd}.error{color:#fca5a5}.muted{color:#aaa;font-size:14px;line-height:1.55}</style></head><body><main><h1>Connect GitHub</h1><p class="muted">Paste a GitHub Personal Access Token with the repo scope. It is encrypted and stored only in this computer's local Yanhuo control database.<br>粘贴带 repo 权限的 GitHub PAT；只会加密保存到本机控制数据库。</p>` + notice + `<form method="post"><input type="hidden" name="state" value="` + html.EscapeString(state) + `"><label>Personal Access Token</label><input name="token" type="password" autocomplete="off" required autofocus><button type="submit">Connect GitHub</button></form><p class="muted"><a href="https://github.com/settings/tokens/new?scopes=repo&description=YanhuoRemote%20local" target="_blank" rel="noreferrer">Create a token on GitHub</a></p></main></body></html>`
}

func (s *Server) handleLocalGithubConnect(w http.ResponseWriter, r *http.Request) {
	if s.mode == ServerModeCloud {
		http.Error(w, "github credential storage is disabled on cloud controld", http.StatusPreconditionFailed)
		return
	}
	if r.Method == http.MethodGet {
		state := r.URL.Query().Get("state")
		if _, ok := s.validGithubConnectState(state); !ok {
			http.Error(w, "connect link expired; start again from YanhuoRemote settings", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(githubConnectPage(state, "")))
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if err := r.ParseForm(); err != nil {
		http.Error(w, "invalid form", http.StatusBadRequest)
		return
	}
	state := r.Form.Get("state")
	userID, ok := s.validGithubConnectState(state)
	if !ok {
		http.Error(w, "connect link expired; start again from YanhuoRemote settings", http.StatusForbidden)
		return
	}
	token := strings.TrimSpace(r.Form.Get("token"))
	if token == "" {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(githubConnectPage(state, "Token is required")))
		return
	}
	identity, err := s.saveGithubIdentity(r.Context(), userID, token)
	if err != nil {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(githubConnectPage(state, "GitHub rejected this token. Check that it is valid and has the repo scope.")))
		return
	}
	s.consumeGithubConnectState(state)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = s.syncGithubRepositories(ctx, userID, identity)
	}()
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write([]byte(`<!doctype html><meta charset="utf-8"><title>GitHub connected</title><body style="font-family:system-ui;background:#111;color:#eee"><h1>GitHub connected</h1><p>Connected as @` + html.EscapeString(identity.Login) + `</p><p>你可以关闭这个窗口，回到 YanhuoRemote。</p><script>setTimeout(function(){window.close()},1200)</script>`))
}

func (s *Server) githubUserGet(ctx context.Context, sess *Session) (any, error) {
	identity, err := s.resolveGithubIdentity(ctx, sess.UserID)
	if err != nil {
		return nil, err
	}
	if identity == nil {
		return map[string]any{"available": true, "connection": nil}, nil
	}
	return map[string]any{"available": true, "connection": map[string]any{"login": identity.Login, "name": identity.Name}}, nil
}

func (s *Server) githubUserConnect(sess *Session) any {
	state := s.createGithubConnectState(sess.UserID)
	return map[string]any{"url": s.issuer + "/auth/github/local?state=" + url.QueryEscape(state)}
}

func (s *Server) githubUserDisconnect(ctx context.Context, sess *Session) (any, error) {
	if _, err := s.auth.db.ExecContext(ctx, `DELETE FROM github_connections WHERE user_id=?`, sess.UserID); err != nil {
		return nil, err
	}
	if _, err := s.auth.db.ExecContext(ctx, `DELETE FROM github_repositories WHERE user_id=?`, sess.UserID); err != nil {
		return nil, err
	}
	if _, err := s.auth.db.ExecContext(ctx, `INSERT INTO github_disconnects(user_id,disconnected_at) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET disconnected_at=excluded.disconnected_at`, sess.UserID, nowMillis()); err != nil {
		return nil, err
	}
	s.githubMu.Lock()
	if s.githubDiscoveryCache != nil {
		delete(s.githubDiscoveryCache, sess.UserID)
	}
	s.githubMu.Unlock()
	githubCredentialReject(ctx)
	return map[string]any{"disconnected": true}, nil
}

func (s *Server) githubInstallation(ctx context.Context, sess *Session) (any, error) {
	identity, err := s.resolveGithubIdentity(ctx, sess.UserID)
	if err != nil || identity == nil {
		return nil, err
	}
	var lastSynced any
	if identity.LastSyncedAt != nil {
		lastSynced = *identity.LastSyncedAt
	}
	return map[string]any{"id": sess.UserID, "installationId": "pat:" + identity.Login, "accountLogin": identity.Login, "accountType": "User", "suspended": false, "lastSyncedAt": lastSynced, "createdAt": time.Now()}, nil
}

func (s *Server) githubInstallations(ctx context.Context, sess *Session) (any, error) {
	installation, err := s.githubInstallation(ctx, sess)
	if err != nil || installation == nil {
		return []any{}, err
	}
	return []any{installation}, nil
}

func (s *Server) githubRepositories(ctx context.Context, sess *Session) (any, error) {
	identity, err := s.resolveGithubIdentity(ctx, sess.UserID)
	if err != nil || identity == nil {
		return []any{}, err
	}
	stale := identity.LastSyncedAt == nil || time.Since(*identity.LastSyncedAt) > 5*time.Minute
	if stale {
		_ = s.syncGithubRepositories(ctx, sess.UserID, identity)
	}
	rows, err := s.auth.db.QueryContext(ctx, `SELECT id,github_repo_id,owner_login,name,full_name,default_branch,is_private,created_at,updated_at FROM github_repositories WHERE user_id=? ORDER BY updated_at_remote DESC,full_name ASC`, sess.UserID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []any{}
	for rows.Next() {
		var id, repoID, owner, name, fullName, defaultBranch string
		var private int
		var created, updated int64
		if err := rows.Scan(&id, &repoID, &owner, &name, &fullName, &defaultBranch, &private, &created, &updated); err != nil {
			return nil, err
		}
		result = append(result, map[string]any{"id": id, "installationId": sess.UserID, "organizationId": sess.ActiveOrganizationID, "repoId": repoID, "owner": owner, "name": name, "fullName": fullName, "defaultBranch": defaultBranch, "isPrivate": private != 0, "createdAt": time.UnixMilli(created), "updatedAt": time.UnixMilli(updated)})
	}
	return result, rows.Err()
}

func (s *Server) triggerGithubSync(ctx context.Context, sess *Session) (any, error) {
	identity, err := s.resolveGithubIdentity(ctx, sess.UserID)
	if err != nil {
		return nil, err
	}
	if identity == nil {
		return map[string]any{"success": false, "error": "GitHub is not connected"}, nil
	}
	if err := s.syncGithubRepositories(ctx, sess.UserID, identity); err != nil {
		return nil, err
	}
	return map[string]any{"success": true}, nil
}
