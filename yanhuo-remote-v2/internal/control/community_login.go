package control

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

const (
	communityIssuer = "https://yanhuo888.top"
	// Public native client, registered with token_endpoint_auth_method=none.
	communityClientID     = "yh_ef73e21e074b537cd8bd88c1"
	communityCallbackPath = "/api/auth/oauth2/callback/yanhuo"
	communityRedirect     = "http://127.0.0.1:4881" + communityCallbackPath
	communityLoginTTL     = 10 * time.Minute
	// Public web/mobile callback used by cloud deployments. Local desktop
	// keeps the historical redirect URI so existing OAuth clients keep working.
	communityMobileCallbackPath = "/auth/yanhuo/callback"
	communityMobileStartPath    = "/auth/yanhuo/start"
)

var desktopScheme = regexp.MustCompile(`^(paradev|superset|yanhuoremote|superset-[a-z0-9-]{1,32})$`)

type communityOAuthConfig struct {
	issuer       string
	clientID     string
	clientSecret string
	redirectURI  string
}

func communityEnv(name, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	return fallback
}

// communityCallbackRoute keeps the local desktop redirect stable while cloud
// deployments use the public /auth/yanhuo/callback route. Both routes are
// registered below, so a deployment can override the path without a rebuild.
func (s *Server) communityCallbackRoute() string {
	if configured := strings.TrimSpace(os.Getenv("YH_OAUTH_REDIRECT_PATH")); configured != "" {
		return configured
	}
	if s.mode == ModeCloud {
		return communityMobileCallbackPath
	}
	return communityCallbackPath
}

func (s *Server) communityOAuth() communityOAuthConfig {
	callbackPath := s.communityCallbackRoute()
	return communityOAuthConfig{
		issuer:       strings.TrimRight(communityEnv("YH_OAUTH_ISSUER", communityIssuer), "/"),
		clientID:     communityEnv("YH_OAUTH_CLIENT_ID", communityClientID),
		clientSecret: strings.TrimSpace(os.Getenv("YH_OAUTH_CLIENT_SECRET")),
		redirectURI:  strings.TrimRight(s.issuer, "/") + callbackPath,
	}
}

type communityLogin struct {
	mu        sync.Mutex
	pending   map[string]communityAttempt
	tickets   map[string]communityTicket
	transport http.RoundTripper
}

type communityAttempt struct {
	challenge, protocol, verifier, browser string
	kind, redirect                         string
	expires                                time.Time
}

type communityTicket struct {
	challenge, userID string
	kind              string
	expires           time.Time
}

func (c *communityLogin) sweep(now time.Time) {
	for k, v := range c.pending {
		if !now.Before(v.expires) {
			delete(c.pending, k)
		}
	}
	for k, v := range c.tickets {
		if !now.Before(v.expires) {
			delete(c.tickets, k)
		}
	}
}

func communityRandom() string {
	var b [32]byte
	rand.Read(b[:])
	return base64.RawURLEncoding.EncodeToString(b[:])
}

func communityChallenge(proof string) string {
	sum := sha256.Sum256([]byte(proof))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func communityLoopbackRequest(r *http.Request) bool {
	return r.Host == "127.0.0.1:4881" && strings.HasPrefix(remoteIP(r), "127.")
}

func (s *Server) communityRequestAllowed(r *http.Request) bool {
	if s.mode != ModeCloud {
		return communityLoopbackRequest(r)
	}
	expected, err := url.Parse(s.issuer)
	if err != nil || expected.Host == "" {
		return false
	}
	if !strings.EqualFold(r.Host, expected.Host) {
		return false
	}
	if r.TLS != nil || strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")), "https") {
		return true
	}
	// Loopback testing exemption: only when the issuer itself is a loopback
	// URL (never true for a production deployment) and the peer is loopback
	// too, so plain-HTTP OAuth stays confined to the local machine.
	issuerLoopback, _ := localOrPrivateHost(expected.Hostname())
	return issuerLoopback && net.ParseIP(remoteIP(r)).IsLoopback()
}

func (s *Server) communityRequest(w http.ResponseWriter, r *http.Request) bool {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	if !s.communityRequestAllowed(r) {
		http.Error(w, "Sign-in is only available on the configured control service", http.StatusForbidden)
		return false
	}
	return true
}

func communitySafeRedirect(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || !strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "//") || strings.Contains(raw, "\\") {
		return "/"
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.IsAbs() || parsed.Host != "" || !strings.HasPrefix(parsed.Path, "/") {
		return "/"
	}
	return parsed.String()
}

func (s *Server) storeCommunityAttempt(state string, attempt communityAttempt) bool {
	c := &s.community
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now()
	c.sweep(now)
	if len(c.pending)+len(c.tickets) >= 128 {
		return false
	}
	if c.pending == nil {
		c.pending = make(map[string]communityAttempt)
	}
	c.pending[state] = attempt
	return true
}

func (s *Server) communityAttemptCookie(w http.ResponseWriter, state, browser string, ttl time.Duration) {
	http.SetCookie(w, &http.Cookie{Name: "yh_desktop_" + state, Value: browser, Path: s.communityCallbackRoute(), HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: int(ttl.Seconds()), Secure: s.mode == ModeCloud})
}

func (s *Server) communityAuthorizeRedirect(w http.ResponseWriter, r *http.Request, state, verifier string) {
	cfg := s.communityOAuth()
	params := url.Values{
		"client_id": {cfg.clientID}, "redirect_uri": {cfg.redirectURI},
		"response_type": {"code"}, "scope": {"openid profile"}, "state": {state},
		"code_challenge_method": {"S256"}, "code_challenge": {communityChallenge(verifier)},
	}
	http.Redirect(w, r, cfg.issuer+"/oauth/authorize?"+params.Encode(), http.StatusFound)
}

func (s *Server) startCommunityLogin(w http.ResponseWriter, r *http.Request, challenge, protocol string) {
	if !s.communityRequest(w, r) {
		return
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(challenge)
	if err != nil || len(decoded) != 32 || len(challenge) != 43 {
		http.Error(w, "Invalid desktop login request", 400)
		return
	}
	now := time.Now()
	state := communityRandom()
	attempt := communityAttempt{challenge: challenge, protocol: protocol, verifier: communityRandom(), browser: communityRandom(), kind: "desktop", expires: now.Add(communityLoginTTL)}
	if !s.storeCommunityAttempt(state, attempt) {
		http.Error(w, "Too many pending sign-ins", 429)
		return
	}
	s.communityAttemptCookie(w, state, attempt.browser, communityLoginTTL)
	s.communityAuthorizeRedirect(w, r, state, attempt.verifier)
}

func (s *Server) startMobileCommunityLogin(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet || !s.communityRequest(w, r) {
		return
	}
	state := communityRandom()
	attempt := communityAttempt{
		verifier: communityRandom(), browser: communityRandom(), kind: "mobile",
		redirect: communitySafeRedirect(r.URL.Query().Get("redirect")),
		expires:  time.Now().Add(communityLoginTTL),
	}
	if !s.storeCommunityAttempt(state, attempt) {
		http.Error(w, "Too many pending sign-ins", 429)
		return
	}
	s.communityAttemptCookie(w, state, attempt.browser, communityLoginTTL)
	s.communityAuthorizeRedirect(w, r, state, attempt.verifier)
}

func (c *communityLogin) readJSON(req *http.Request, dst any) error {
	client := http.Client{Transport: c.transport, Timeout: 12 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return errors.New("community request failed")
	}
	return json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(dst)
}

type communityProfile struct {
	Sub      string `json:"sub"`
	Name     string `json:"name"`
	Username string `json:"preferred_username"`
}

func (c *communityLogin) profile(ctx context.Context, cfg communityOAuthConfig, code, verifier string) (communityProfile, error) {
	var profile communityProfile
	form := url.Values{"client_id": {cfg.clientID}, "redirect_uri": {cfg.redirectURI}, "grant_type": {"authorization_code"}, "code": {code}, "code_verifier": {verifier}}
	if cfg.clientSecret != "" {
		form.Set("client_secret", cfg.clientSecret)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.issuer+"/api/oauth/token", strings.NewReader(form.Encode()))
	if err != nil {
		return profile, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	var token struct {
		Access string `json:"access_token"`
	}
	if err := c.readJSON(req, &token); err != nil || token.Access == "" {
		return profile, errors.New("community code exchange failed")
	}
	req, err = http.NewRequestWithContext(ctx, http.MethodGet, cfg.issuer+"/api/oauth/userinfo", nil)
	if err != nil {
		return profile, err
	}
	req.Header.Set("Authorization", "Bearer "+token.Access)
	if err := c.readJSON(req, &profile); err != nil || len(profile.Sub) > 255 || strings.TrimSpace(profile.Sub) == "" {
		return profile, errors.New("invalid community identity")
	}
	return profile, nil
}

func (s *Server) communityRedirectError(w http.ResponseWriter, r *http.Request, attempt communityAttempt, code string) {
	if attempt.kind == "mobile" {
		target := attempt.redirect
		if target == "" {
			target = "/"
		}
		parsed, err := url.Parse(target)
		if err != nil {
			parsed = &url.URL{Path: "/"}
		}
		query := parsed.Query()
		query.Set("oauth_error", code)
		parsed.RawQuery = query.Encode()
		http.Redirect(w, r, parsed.String(), http.StatusFound)
		return
	}
	status := http.StatusBadRequest
	switch code {
	case "exchange_failed":
		status = http.StatusBadGateway
	case "server_error":
		status = http.StatusInternalServerError
	}
	http.Error(w, "Sign-in failed. Please return to the desktop app.", status)
}

func (s *Server) finishCommunityLogin(w http.ResponseWriter, r *http.Request) {
	if !s.communityRequest(w, r) {
		return
	}
	q := r.URL.Query()
	state := q.Get("state")
	cookie, err := r.Cookie("yh_desktop_" + state)
	c := &s.community
	c.mu.Lock()
	c.sweep(time.Now())
	a, ok := c.pending[state]
	if !ok || err != nil || cookie.Value != a.browser {
		c.mu.Unlock()
		http.Error(w, "Sign-in expired. Please start again from the desktop app.", 400)
		return
	}
	delete(c.pending, state)
	c.mu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: cookie.Name, Path: s.communityCallbackRoute(), HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: -1, Secure: s.mode == ModeCloud})
	if q.Has("error") || q.Get("code") == "" {
		s.communityRedirectError(w, r, a, "access_denied")
		return
	}
	cfg := s.communityOAuth()
	profile, err := c.profile(r.Context(), cfg, q.Get("code"), a.verifier)
	if err != nil {
		s.communityRedirectError(w, r, a, "exchange_failed")
		return
	}
	userID, err := s.auth.communityUser(r.Context(), cfg.issuer, profile)
	if err != nil {
		s.communityRedirectError(w, r, a, "server_error")
		return
	}
	ticket := communityRandom()
	c.mu.Lock()
	if c.tickets == nil {
		c.tickets = make(map[string]communityTicket)
	}
	c.tickets[ticket] = communityTicket{challenge: a.challenge, userID: userID, kind: a.kind, expires: time.Now().Add(time.Minute)}
	c.mu.Unlock()
	if a.kind == "mobile" {
		target := a.redirect
		if target == "" {
			target = "/"
		}
		parsed, err := url.Parse(target)
		if err != nil {
			parsed = &url.URL{Path: "/"}
		}
		query := parsed.Query()
		query.Set("oauth_ticket", ticket)
		parsed.RawQuery = query.Encode()
		http.Redirect(w, r, parsed.String(), http.StatusFound)
		return
	}
	params := url.Values{"state": {a.challenge}, "ticket": {ticket}}
	http.Redirect(w, r, a.protocol+"://auth/callback?"+params.Encode(), http.StatusFound)
}

func (s *Server) exchangeCommunityTicket(w http.ResponseWriter, r *http.Request) {
	if !s.communityRequest(w, r) {
		return
	}
	var body struct{ Ticket, Verifier string }
	if r.Header.Get("Origin") != "" || json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body) != nil || len(body.Verifier) != 43 {
		http.Error(w, "Invalid desktop request", 400)
		return
	}
	c := &s.community
	c.mu.Lock()
	c.sweep(time.Now())
	ticket, ok := c.tickets[body.Ticket]
	if !ok || ticket.kind == "mobile" || communityChallenge(body.Verifier) != ticket.challenge {
		c.mu.Unlock()
		http.Error(w, "Expired or invalid sign-in", 401)
		return
	}
	delete(c.tickets, body.Ticket)
	c.mu.Unlock()
	sess, err := s.auth.CreateSession(r.Context(), ticket.userID, remoteIP(r), r.UserAgent())
	if err != nil {
		http.Error(w, "Could not create desktop session", 500)
		return
	}
	writeJSON(w, 200, map[string]any{"token": sess.Token, "expiresAt": sess.ExpiresAt})
}

// exchangeMobileCommunityTicket redeems the 60-second ticket issued by the
// browser callback. The ticket is single-use and is consumed before any
// validation so a replay cannot keep probing it.
func (s *Server) exchangeMobileCommunityTicket(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	origin := r.Header.Get("Origin")
	if origin != "" && !s.trustedOrigin(origin, r) {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	var body struct {
		Ticket string `json:"ticket"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil || strings.TrimSpace(body.Ticket) == "" || len(body.Ticket) > 512 {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	c := &s.community
	c.mu.Lock()
	c.sweep(time.Now())
	ticket, ok := c.tickets[body.Ticket]
	delete(c.tickets, body.Ticket)
	c.mu.Unlock()
	if !ok || ticket.kind != "mobile" || !time.Now().Before(ticket.expires) {
		http.Error(w, "expired or invalid ticket", http.StatusUnauthorized)
		return
	}
	sess, err := s.auth.CreateSession(r.Context(), ticket.userID, remoteIP(r), r.UserAgent())
	if err != nil {
		http.Error(w, "could not create session", http.StatusInternalServerError)
		return
	}
	user, err := s.auth.UserByID(r.Context(), ticket.userID)
	if err != nil {
		http.Error(w, "could not load account", http.StatusInternalServerError)
		return
	}
	jwt, err := s.mintJWT(r.Context(), sess, user)
	if err != nil {
		http.Error(w, "could not mint token", http.StatusInternalServerError)
		return
	}
	http.SetCookie(w, &http.Cookie{Name: "better-auth.session_token", Value: sess.Token, Path: "/", Expires: sess.ExpiresAt, HttpOnly: true, SameSite: http.SameSiteLaxMode, Secure: s.mode == ModeCloud})
	writeJSON(w, 200, map[string]any{
		"token": sess.Token, "jwt": jwt, "expiresAt": sess.ExpiresAt,
		"user": user, "session": sess,
	})
}

// Never link by display name or email. A community identity has its own local
// workspace and cannot inherit an existing password account's memberships.
func (s *AuthStore) communityUser(ctx context.Context, issuer string, p communityProfile) (string, error) {
	if strings.TrimSpace(issuer) == "" {
		issuer = communityIssuer
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var id string
	err = tx.QueryRowContext(ctx, "SELECT user_id FROM community_identities WHERE issuer=? AND subject=?", issuer, p.Sub).Scan(&id)
	if err == nil {
		return id, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	id = uuid.NewString()
	name := strings.TrimSpace(p.Username)
	if name == "" {
		name = strings.TrimSpace(p.Name)
	}
	if name == "" || len(name) > 256 {
		name = "Yanhuo"
	}
	if err = createAccount(ctx, tx, id, id+"@community.invalid", name, "!oauth"); err != nil {
		return "", err
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO community_identities(issuer,subject,user_id) VALUES(?,?,?)", issuer, p.Sub, id); err != nil {
		return "", err
	}
	return id, tx.Commit()
}
