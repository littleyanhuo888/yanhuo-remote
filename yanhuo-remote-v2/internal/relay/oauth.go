package relay

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

const (
	oauthCallbackPath       = "/auth/yanhuo/callback"
	oauthPendingLoginTTL    = 10 * time.Minute
	oauthLoginTicketTTL     = time.Minute
	oauthSessionTTL         = 30 * 24 * time.Hour
	oauthHTTPTimeout        = 15 * time.Second
	oauthStateSweepInterval = time.Minute
	oauthRandomBytes        = 32 // 256 bits for OAuth session tokens, tickets, state, nonce and PKCE verifier material
	oauthMaxRedirectLength  = 2048
	oauthMaxDisplayNameLen  = 32
	oauthMaxPendingLogins   = 4096
)

var (
	oauthServerStates sync.Map // map[statePath]*oauthServerState; keyed by the logical relay state file
	oauthSweeperOnce  sync.Once
	oauthHTTPClient   = &http.Client{
		Timeout: oauthHTTPTimeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			// OAuth endpoints must not replay the client secret or bearer token into a redirect.
			return http.ErrUseLastResponse
		},
	}
)

type oauthConfig struct {
	enabled      bool
	publicURL    string
	clientID     string
	clientSecret string
	issuer       string
	allowAll     bool
	allowedSubs  map[string]struct{}
}

type oauthPendingLogin struct {
	verifier     string
	nonce        string
	redirect     string
	loopbackPort int
	createdAt    time.Time
	expiresAt    time.Time
}

type oauthLoginTicket struct {
	sub       string
	name      string
	createdAt time.Time
	expiresAt time.Time
}

type oauthSession struct {
	TokenHash string    `json:"tokenHash"`
	Sub       string    `json:"sub"`
	Issuer    string    `json:"issuer"`
	ClientID  string    `json:"clientID"`
	CreatedAt time.Time `json:"createdAt"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type oauthPersistedSessions struct {
	Version  int            `json:"version"`
	Sessions []oauthSession `json:"sessions"`
}

type oauthServerState struct {
	mu        sync.Mutex
	statePath string
	loaded    bool
	pending   map[string]oauthPendingLogin
	tickets   map[string]oauthLoginTicket
	sessions  map[string]oauthSession
	lastSweep time.Time
}

type oauthUserinfo struct {
	Sub               string `json:"sub"`
	PreferredUsername string `json:"preferred_username"`
	Name              string `json:"name"`
}

// OAuthEnabled reports whether all mandatory Yanhuo community OAuth settings are present.
// It intentionally does not treat OAuth as a replacement for the owner token: when this
// is false every OAuth authentication entry point fails closed and the existing owner-token
// path remains the only administrator credential.
func (s *Server) OAuthEnabled() bool {
	return oauthLoadConfig().enabled
}

// RegisterOAuthRoutes registers all community OAuth endpoints on mux. The handlers are
// safe to register unconditionally: when the four required environment variables are not
// all present they fail closed and OAuth session authentication is disabled.
func (s *Server) RegisterOAuthRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/api/auth-config", s.HandleAuthConfig)
	mux.HandleFunc("/auth/yanhuo/start", s.HandleYanhuoOAuthStart)
	mux.HandleFunc("/auth/yanhuo/callback", s.HandleYanhuoOAuthCallback)
	mux.HandleFunc("/api/oauth/exchange", s.HandleOAuthExchange)
}

// HandleAuthConfig is suitable for mounting at /api/auth-config.
func (s *Server) HandleAuthConfig(w http.ResponseWriter, r *http.Request) {
	oauthSetNoStore(w)
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"yanhuoOAuth": oauthLoadConfig().enabled})
}

// HandleYanhuoOAuthStart is suitable for mounting at /auth/yanhuo/start.
func (s *Server) HandleYanhuoOAuthStart(w http.ResponseWriter, r *http.Request) {
	oauthSetNoStore(w)
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	cfg := oauthLoadConfig()
	if !cfg.enabled {
		oauthRedirectError(w, r, "oauth_not_configured")
		return
	}

	redirectTarget := oauthSafeRedirect(r.URL.Query().Get("redirect"))
	loopbackPort := 0
	if rawLoopback := strings.TrimSpace(r.URL.Query().Get("loopback")); rawLoopback != "" {
		port, err := strconv.Atoi(rawLoopback)
		if err != nil || port < 1024 || port > 65535 {
			oauthRedirectError(w, r, "invalid_loopback")
			return
		}
		loopbackPort = port
	}

	verifier, err := oauthRandomToken("")
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "random verifier failed"})
		return
	}
	state, err := oauthRandomToken("")
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "random state failed"})
		return
	}
	nonce, err := oauthRandomToken("")
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "random nonce failed"})
		return
	}

	now := time.Now()
	oauthState := oauthStateForServer(s)
	oauthState.mu.Lock()
	oauthState.oauthSweepLocked(now)
	if len(oauthState.pending) >= oauthMaxPendingLogins {
		oauthState.mu.Unlock()
		oauthRedirectError(w, r, "login_busy")
		return
	}
	oauthState.pending[state] = oauthPendingLogin{
		verifier:     verifier,
		nonce:        nonce,
		redirect:     redirectTarget,
		loopbackPort: loopbackPort,
		createdAt:    now,
		expiresAt:    now.Add(oauthPendingLoginTTL),
	}
	oauthState.mu.Unlock()

	authorizeURL, err := url.Parse(oauthEndpoint(cfg.issuer, "/oauth/authorize"))
	if err != nil {
		oauthRedirectError(w, r, "oauth_not_configured")
		return
	}
	query := authorizeURL.Query()
	query.Set("client_id", cfg.clientID)
	query.Set("redirect_uri", oauthEndpoint(cfg.publicURL, oauthCallbackPath))
	query.Set("response_type", "code")
	query.Set("scope", "openid profile email")
	query.Set("state", state)
	query.Set("nonce", nonce)
	query.Set("code_challenge", oauthPKCEChallenge(verifier))
	query.Set("code_challenge_method", "S256")
	authorizeURL.RawQuery = query.Encode()
	http.Redirect(w, r, authorizeURL.String(), http.StatusFound)
}

// HandleYanhuoOAuthCallback is suitable for mounting at /auth/yanhuo/callback.
func (s *Server) HandleYanhuoOAuthCallback(w http.ResponseWriter, r *http.Request) {
	oauthSetNoStore(w)
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	cfg := oauthLoadConfig()
	if !cfg.enabled {
		oauthRedirectError(w, r, "oauth_not_configured")
		return
	}

	query := r.URL.Query()
	state := query.Get("state")
	code := query.Get("code")
	providerErr := query.Get("error")

	// State is consumed before any other validation. This makes replaying a callback
	// impossible even if the original authorization-code exchange ultimately failed.
	now := time.Now()
	oauthState := oauthStateForServer(s)
	oauthState.mu.Lock()
	oauthState.oauthSweepLocked(now)
	pending, ok := oauthState.pending[state]
	if ok {
		delete(oauthState.pending, state)
	}
	oauthState.mu.Unlock()

	if providerErr != "" {
		oauthRedirectError(w, r, "access_denied")
		return
	}
	if state == "" || code == "" || !ok || now.After(pending.expiresAt) {
		oauthRedirectError(w, r, "invalid_state")
		return
	}

	accessToken, err := oauthExchangeAuthorizationCode(r.Context(), cfg, code, pending.verifier)
	if err != nil {
		oauthRedirectError(w, r, "token_failed")
		return
	}
	profile, err := oauthFetchUserinfo(r.Context(), cfg, accessToken)
	if err != nil || !oauthValidSubject(profile.Sub) {
		oauthRedirectError(w, r, "userinfo_failed")
		return
	}
	if !oauthSubjectAllowed(cfg, profile.Sub) {
		oauthRedirectError(w, r, "subject_not_allowed")
		return
	}

	ticket, err := oauthRandomToken("")
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "random ticket failed"})
		return
	}
	// The 60-second ticket lifetime starts at issuance, after the upstream token and
	// userinfo round trips, rather than at the beginning of the callback.
	issuedAt := time.Now()
	oauthState.mu.Lock()
	oauthState.oauthSweepLocked(issuedAt)
	oauthState.tickets[ticket] = oauthLoginTicket{
		sub:       profile.Sub,
		name:      oauthDisplayName(profile),
		createdAt: issuedAt,
		expiresAt: issuedAt.Add(oauthLoginTicketTTL),
	}
	oauthState.mu.Unlock()

	if pending.loopbackPort != 0 {
		target := fmt.Sprintf("http://127.0.0.1:%d/oauth/callback?oauth_ticket=%s", pending.loopbackPort, url.QueryEscape(ticket))
		http.Redirect(w, r, target, http.StatusFound)
		return
	}
	http.Redirect(w, r, oauthAppendQuery(pending.redirect, "oauth_ticket", ticket), http.StatusFound)
}

// HandleOAuthExchange is suitable for mounting at /api/oauth/exchange. A login ticket is
// always deleted before expiry validation, so neither a valid nor an expired ticket can be replayed.
func (s *Server) HandleOAuthExchange(w http.ResponseWriter, r *http.Request) {
	oauthSetNoStore(w)
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	cfg := oauthLoadConfig()
	if !cfg.enabled {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "oauth not configured"})
		return
	}
	var request struct {
		Ticket string `json:"ticket"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4*1024)).Decode(&request); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid json"})
		return
	}
	ticket := strings.TrimSpace(request.Ticket)
	if ticket == "" || len(ticket) > 512 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "missing ticket"})
		return
	}

	now := time.Now()
	oauthState := oauthStateForServer(s)
	oauthState.mu.Lock()
	oauthState.oauthSweepLocked(now)
	loginTicket, ok := oauthState.tickets[ticket]
	if ok {
		delete(oauthState.tickets, ticket)
	}
	oauthState.mu.Unlock()
	if !ok || now.After(loginTicket.expiresAt) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "ticket invalid or expired"})
		return
	}

	sessionToken, err := oauthRandomToken("yh_oauth")
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "random session token failed"})
		return
	}
	sessionHash := hashToken(sessionToken)
	session := oauthSession{
		TokenHash: sessionHash,
		Sub:       loginTicket.sub,
		Issuer:    cfg.issuer,
		ClientID:  cfg.clientID,
		CreatedAt: now,
		ExpiresAt: now.Add(oauthSessionTTL),
	}

	oauthState.mu.Lock()
	oauthState.oauthEnsureLoadedLocked()
	oauthState.sessions[sessionHash] = session
	err = oauthState.oauthSaveSessionsLocked(now)
	if err != nil {
		delete(oauthState.sessions, sessionHash)
	}
	oauthState.mu.Unlock()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "oauth session persistence failed"})
		return
	}

	writeJSON(w, http.StatusOK, map[string]string{"token": sessionToken, "name": loginTicket.name})
}

// AuthenticateOAuthToken validates an opaque OAuth session token without exposing or
// depending on the owner token. The plaintext session token is never stored by relayd.
func (s *Server) AuthenticateOAuthToken(token string) bool {
	cfg := oauthLoadConfig()
	if token == "" || !cfg.enabled {
		return false
	}
	now := time.Now()
	oauthState := oauthStateForServer(s)
	oauthState.mu.Lock()
	defer oauthState.mu.Unlock()
	oauthState.oauthEnsureLoadedLocked()
	oauthState.oauthSweepLocked(now)
	session, ok := oauthState.sessions[hashToken(token)]
	if !ok || !now.Before(session.ExpiresAt) {
		return false
	}
	// A session is bound to the exact issuer/client configuration and the subject is
	// reauthorized on every use. Removing a sub from YH_OAUTH_ALLOWED_SUBS therefore
	// revokes even a persisted, unexpired session at the next restart or config reload.
	if session.Issuer != cfg.issuer || session.ClientID != cfg.clientID {
		return false
	}
	return oauthSubjectAllowed(cfg, session.Sub)
}

// IsOAuthAuthorized extracts the bearer/X-Yanhuo-Token credential using relay's existing
// convention and validates it as an OAuth session. SA-26 can OR this into ownerAuthorized.
func (s *Server) IsOAuthAuthorized(r *http.Request) bool {
	if r == nil {
		return false
	}
	return s.AuthenticateOAuthToken(bearerToken(r))
}

func oauthLoadConfig() oauthConfig {
	cfg := oauthConfig{
		publicURL:    strings.TrimRight(strings.TrimSpace(os.Getenv("YH_PUBLIC_URL")), "/"),
		clientID:     strings.TrimSpace(os.Getenv("YH_OAUTH_CLIENT_ID")),
		clientSecret: strings.TrimSpace(os.Getenv("YH_OAUTH_CLIENT_SECRET")),
		issuer:       strings.TrimRight(strings.TrimSpace(os.Getenv("YH_OAUTH_ISSUER")), "/"),
		allowAll:     strings.EqualFold(strings.TrimSpace(os.Getenv("YH_OAUTH_ALLOW_ALL")), "true"),
		allowedSubs:  map[string]struct{}{},
	}
	for _, item := range strings.Split(os.Getenv("YH_OAUTH_ALLOWED_SUBS"), ",") {
		if sub := strings.TrimSpace(item); sub != "" {
			cfg.allowedSubs[sub] = struct{}{}
		}
	}
	cfg.enabled = cfg.publicURL != "" && cfg.clientID != "" && cfg.clientSecret != "" && cfg.issuer != "" &&
		oauthValidHTTPURL(cfg.publicURL) && oauthValidHTTPURL(cfg.issuer)
	return cfg
}

func oauthValidHTTPURL(raw string) bool {
	parsed, err := url.Parse(raw)
	return err == nil && parsed.Host != "" && (parsed.Scheme == "http" || parsed.Scheme == "https")
}

func oauthStateForServer(s *Server) *oauthServerState {
	oauthStartStateSweeper()
	stateKey := s.statePath
	if existing, ok := oauthServerStates.Load(stateKey); ok {
		return existing.(*oauthServerState)
	}
	created := &oauthServerState{
		statePath: s.statePath + ".oauth.json",
		pending:   map[string]oauthPendingLogin{},
		tickets:   map[string]oauthLoginTicket{},
		sessions:  map[string]oauthSession{},
	}
	actual, _ := oauthServerStates.LoadOrStore(stateKey, created)
	return actual.(*oauthServerState)
}

func (oauthState *oauthServerState) oauthEnsureLoadedLocked() {
	if oauthState.loaded {
		return
	}
	oauthState.loaded = true
	data, err := os.ReadFile(oauthState.statePath)
	if err != nil {
		return
	}
	var persisted oauthPersistedSessions
	if err := json.Unmarshal(data, &persisted); err != nil {
		return
	}
	now := time.Now()
	for _, session := range persisted.Sessions {
		if !oauthValidPersistedSession(session) || !now.Before(session.ExpiresAt) {
			continue
		}
		oauthState.sessions[session.TokenHash] = session
	}
}

func oauthValidPersistedSession(session oauthSession) bool {
	if len(session.TokenHash) != sha256.Size*2 || !oauthValidSubject(session.Sub) || session.Issuer == "" || session.ClientID == "" || session.ExpiresAt.IsZero() {
		return false
	}
	if _, err := hex.DecodeString(session.TokenHash); err != nil {
		return false
	}
	return true
}

func (oauthState *oauthServerState) oauthSaveSessionsLocked(now time.Time) error {
	if oauthState.statePath == "" {
		return nil
	}
	sessions := make([]oauthSession, 0, len(oauthState.sessions))
	for _, session := range oauthState.sessions {
		if now.Before(session.ExpiresAt) {
			sessions = append(sessions, session)
		}
	}
	sort.Slice(sessions, func(i, j int) bool { return sessions[i].TokenHash < sessions[j].TokenHash })
	data, err := json.MarshalIndent(oauthPersistedSessions{Version: 1, Sessions: sessions}, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(oauthState.statePath), 0o700); err != nil {
		return err
	}
	tmpPath := oauthState.statePath + ".tmp"
	if err := os.WriteFile(tmpPath, data, 0o600); err != nil {
		return err
	}
	// WriteFile does not tighten permissions when a stale temp file already exists.
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, oauthState.statePath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	// Best-effort chmod is useful on Unix and harmless on Windows, where ACLs ultimately
	// govern the file. The atomic temporary file itself is created with mode 0600.
	_ = os.Chmod(oauthState.statePath, 0o600)
	return nil
}

func oauthStartStateSweeper() {
	oauthSweeperOnce.Do(func() {
		// relayd is a single long-lived process and Server currently has no Close hook. One
		// process-level janitor is therefore sufficient and avoids a goroutine per test server.
		go func() {
			ticker := time.NewTicker(oauthStateSweepInterval)
			for now := range ticker.C {
				oauthServerStates.Range(func(_, value any) bool {
					oauthState, ok := value.(*oauthServerState)
					if !ok {
						return true
					}
					oauthState.mu.Lock()
					oauthState.lastSweep = now
					oauthState.oauthSweepExpiredLocked(now)
					oauthState.mu.Unlock()
					return true
				})
			}
		}()
	})
}

func (oauthState *oauthServerState) oauthSweepLocked(now time.Time) {
	if !oauthState.lastSweep.IsZero() && now.Sub(oauthState.lastSweep) < oauthStateSweepInterval {
		return
	}
	oauthState.lastSweep = now
	oauthState.oauthSweepExpiredLocked(now)
}

func (oauthState *oauthServerState) oauthSweepExpiredLocked(now time.Time) {
	for state, pending := range oauthState.pending {
		if now.After(pending.expiresAt) {
			delete(oauthState.pending, state)
		}
	}
	for ticket, loginTicket := range oauthState.tickets {
		if now.After(loginTicket.expiresAt) {
			delete(oauthState.tickets, ticket)
		}
	}
	for sessionHash, session := range oauthState.sessions {
		if now.After(session.ExpiresAt) {
			delete(oauthState.sessions, sessionHash)
		}
	}
}

func oauthRandomToken(prefix string) (string, error) {
	buf := make([]byte, oauthRandomBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	encoded := base64.RawURLEncoding.EncodeToString(buf)
	if prefix == "" {
		return encoded, nil
	}
	return prefix + "_" + encoded, nil
}

func oauthPKCEChallenge(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func oauthEndpoint(baseURL, route string) string {
	parsed, err := url.Parse(baseURL)
	if err != nil {
		return strings.TrimRight(baseURL, "/") + route
	}
	basePath := strings.TrimRight(parsed.Path, "/")
	if basePath == "" {
		parsed.Path = route
	} else {
		parsed.Path = basePath + route
	}
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed.String()
}

func oauthSafeRedirect(raw string) string {
	if raw == "" {
		return "/"
	}
	if len(raw) > oauthMaxRedirectLength || !strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "//") || strings.Contains(raw, "\\") {
		return "/"
	}
	for _, r := range raw {
		if unicode.IsControl(r) {
			return "/"
		}
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.IsAbs() || parsed.Host != "" || !strings.HasPrefix(parsed.Path, "/") {
		return "/"
	}
	// url.Parse decodes percent-encoded path bytes. Re-check the decoded path so
	// /%5c%5cevil.example or /%2f%2fevil.example cannot become a browser-level scheme-
	// relative redirect even though the raw input began with a single slash.
	if strings.HasPrefix(parsed.Path, "//") || strings.Contains(parsed.Path, "\\") {
		return "/"
	}
	for _, r := range parsed.Path {
		if unicode.IsControl(r) {
			return "/"
		}
	}
	return parsed.String()
}

func oauthAppendQuery(rawRedirect, key, value string) string {
	parsed, err := url.Parse(rawRedirect)
	if err != nil || parsed.IsAbs() || parsed.Host != "" {
		parsed = &url.URL{Path: "/"}
	}
	if parsed.Path == "" {
		parsed.Path = "/"
	}
	query := parsed.Query()
	query.Set(key, value)
	parsed.RawQuery = query.Encode()
	return parsed.String()
}

func oauthSetNoStore(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
}

func oauthRedirectError(w http.ResponseWriter, r *http.Request, code string) {
	// Only fixed machine-readable error codes are placed in the redirect. Upstream response
	// bodies, token endpoint details, access tokens and client secrets are never reflected.
	http.Redirect(w, r, oauthAppendQuery("/", "oauth_error", code), http.StatusFound)
}

func oauthExchangeAuthorizationCode(ctx context.Context, cfg oauthConfig, code, verifier string) (string, error) {
	form := url.Values{}
	form.Set("grant_type", "authorization_code")
	form.Set("code", code)
	form.Set("redirect_uri", oauthEndpoint(cfg.publicURL, oauthCallbackPath))
	form.Set("client_id", cfg.clientID)
	form.Set("client_secret", cfg.clientSecret)
	form.Set("code_verifier", verifier)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, oauthEndpoint(cfg.issuer, "/api/oauth/token"), strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := oauthHTTPClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", errors.New("oauth token endpoint returned non-success status")
	}
	var payload struct {
		AccessToken string `json:"access_token"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1024*1024)).Decode(&payload); err != nil {
		return "", err
	}
	if payload.AccessToken == "" {
		return "", errors.New("oauth token response missing access_token")
	}
	return payload.AccessToken, nil
}

func oauthFetchUserinfo(ctx context.Context, cfg oauthConfig, accessToken string) (oauthUserinfo, error) {
	var profile oauthUserinfo
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, oauthEndpoint(cfg.issuer, "/api/oauth/userinfo"), nil)
	if err != nil {
		return profile, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	resp, err := oauthHTTPClient.Do(req)
	if err != nil {
		return profile, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return profile, errors.New("oauth userinfo endpoint returned non-success status")
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1024*1024)).Decode(&profile); err != nil {
		return profile, err
	}
	return profile, nil
}

func oauthValidSubject(sub string) bool {
	// OpenID Connect sub values are case-sensitive ASCII strings of at most 255 bytes.
	if sub == "" || len(sub) > 255 {
		return false
	}
	for _, r := range sub {
		if r > 127 || unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func oauthSubjectAllowed(cfg oauthConfig, sub string) bool {
	if sub == "" {
		return false
	}
	if cfg.allowAll {
		return true
	}
	_, ok := cfg.allowedSubs[sub]
	return ok
}

func oauthDisplayName(profile oauthUserinfo) string {
	raw := strings.TrimSpace(profile.PreferredUsername)
	if raw == "" {
		raw = strings.TrimSpace(profile.Name)
	}
	raw = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, raw)
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "user"
	}
	runes := []rune(raw)
	if len(runes) > oauthMaxDisplayNameLen {
		raw = string(runes[:oauthMaxDisplayNameLen])
	}
	return raw
}
