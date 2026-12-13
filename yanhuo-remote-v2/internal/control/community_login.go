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
	// communityRedirect is the historical loopback callback used by the desktop
	// integration tests and older local builds. Runtime redirect URIs are now
	// derived from -public-url; in the default local configuration they resolve
	// to exactly this value.
	communityRedirect = "http://127.0.0.1:4881" + communityCallbackPath

	communityMobileStartPath    = "/auth/yanhuo/start"
	communityMobileCallbackPath = "/auth/yanhuo/callback"
	communityLoginTTL           = 10 * time.Minute
	communityTicketTTL          = time.Minute
)

var desktopScheme = regexp.MustCompile(`^(paradev|superset|yanhuoremote|superset-[a-z0-9-]{1,32})$`)

type communityOAuthConfig struct {
	issuer       string
	clientID     string
	clientSecret string
}

type communityLogin struct {
	mu        sync.Mutex
	pending   map[string]communityAttempt
	tickets   map[string]communityTicket
	transport http.RoundTripper

	// Test/operator overrides. Empty values fall back to the environment and
	// then to the public community client constants above.
	issuer       string
	clientID     string
	clientSecret string
}

type communityAttempt struct {
	challenge, protocol, verifier, browser string
	redirectURI                            string
	audience                               string
	expires                                time.Time
}

type communityTicket struct {
	challenge, userID string
	audience          string
	expires           time.Time
}

func communityOAuthConfigFromEnv() communityOAuthConfig {
	issuer := strings.TrimRight(strings.TrimSpace(os.Getenv("YH_OAUTH_ISSUER")), "/")
	if issuer == "" {
		issuer = communityIssuer
	}
	clientID := strings.TrimSpace(os.Getenv("YH_OAUTH_CLIENT_ID"))
	if clientID == "" {
		clientID = communityClientID
	}
	return communityOAuthConfig{
		issuer: issuer, clientID: clientID,
		clientSecret: strings.TrimSpace(os.Getenv("YH_OAUTH_CLIENT_SECRET")),
	}
}

func (c *communityLogin) config() communityOAuthConfig {
	cfg := communityOAuthConfigFromEnv()
	if strings.TrimSpace(c.issuer) != "" {
		cfg.issuer = strings.TrimRight(strings.TrimSpace(c.issuer), "/")
	}
	if strings.TrimSpace(c.clientID) != "" {
		cfg.clientID = strings.TrimSpace(c.clientID)
	}
	if strings.TrimSpace(c.clientSecret) != "" {
		cfg.clientSecret = strings.TrimSpace(c.clientSecret)
	}
	return cfg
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

func communityRequest(w http.ResponseWriter, r *http.Request) bool {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	// Desktop OAuth is intentionally reachable through the configured public
	// cloud URL as well as a loopback local controld. Security comes from the
	// browser-bound state cookie plus two independent PKCE verifiers, not from
	// a hard-coded hostname: a desktop connected to cloud.example.com must use
	// the same flow. The one-time ticket remains useless without its verifier.
	return true
}

func communityHeaders(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
}

func (s *Server) communityCallbackURL() string {
	return strings.TrimRight(s.issuer, "/") + communityCallbackPath
}

func (s *Server) communityMobileCallbackURL() string {
	return strings.TrimRight(s.issuer, "/") + communityMobileCallbackPath
}

func secureCommunityCookie(publicURL string) bool {
	u, err := url.Parse(publicURL)
	return err == nil && u.Scheme == "https"
}

func (s *Server) rememberCommunityAttempt(audience string, attempt communityAttempt) (state string, ok bool) {
	now := time.Now()
	state = communityRandom()
	attempt.expires = now.Add(communityLoginTTL)
	attempt.audience = audience
	c := &s.community
	c.mu.Lock()
	c.sweep(now)
	if len(c.pending)+len(c.tickets) >= 128 {
		c.mu.Unlock()
		return "", false
	}
	if c.pending == nil {
		c.pending = make(map[string]communityAttempt)
	}
	c.pending[state] = attempt
	c.mu.Unlock()
	return state, true
}

func (s *Server) authorizationURL(cfg communityOAuthConfig, redirectURI, state, verifier string) string {
	params := url.Values{
		"client_id": {cfg.clientID}, "redirect_uri": {redirectURI},
		"response_type": {"code"}, "scope": {"openid profile"}, "state": {state},
		"code_challenge_method": {"S256"}, "code_challenge": {communityChallenge(verifier)},
	}
	return cfg.issuer + "/oauth/authorize?" + params.Encode()
}

func (s *Server) startCommunityLogin(w http.ResponseWriter, r *http.Request, challenge, protocol string) {
	if !communityRequest(w, r) {
		return
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(challenge)
	if err != nil || len(decoded) != 32 || len(challenge) != 43 {
		http.Error(w, "Invalid desktop login request", 400)
		return
	}
	redirectURI := s.communityCallbackURL()
	attempt := communityAttempt{challenge: challenge, protocol: protocol, verifier: communityRandom(), browser: communityRandom(), redirectURI: redirectURI}
	state, ok := s.rememberCommunityAttempt("desktop", attempt)
	if !ok {
		http.Error(w, "Too many pending sign-ins", 429)
		return
	}
	http.SetCookie(w, &http.Cookie{Name: "yh_desktop_" + state, Value: attempt.browser, Path: communityCallbackPath, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: int(communityLoginTTL.Seconds()), Secure: secureCommunityCookie(s.issuer)})
	cfg := s.community.config()
	http.Redirect(w, r, s.authorizationURL(cfg, redirectURI, state, attempt.verifier), http.StatusFound)
}

func (c *communityLogin) readJSON(req *http.Request, dst any) error {
	transport := c.transport
	if transport == nil {
		transport = http.DefaultTransport
	}
	client := http.Client{Transport: transport, Timeout: 12 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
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

func (c *communityLogin) profile(ctx context.Context, cfg communityOAuthConfig, redirectURI, code, verifier string) (communityProfile, error) {
	var profile communityProfile
	form := url.Values{"client_id": {cfg.clientID}, "redirect_uri": {redirectURI}, "grant_type": {"authorization_code"}, "code": {code}, "code_verifier": {verifier}}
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

func (s *Server) takeCommunityAttempt(state, audience, browser string) (communityAttempt, bool) {
	c := &s.community
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sweep(time.Now())
	a, ok := c.pending[state]
	if !ok || a.audience != audience || browser == "" || browser != a.browser {
		return communityAttempt{}, false
	}
	delete(c.pending, state)
	return a, true
}

func (s *Server) finishCommunityLogin(w http.ResponseWriter, r *http.Request) {
	if !communityRequest(w, r) {
		return
	}
	q := r.URL.Query()
	state := q.Get("state")
	cookie, err := r.Cookie("yh_desktop_" + state)
	browser := ""
	if err == nil {
		browser = cookie.Value
	}
	a, ok := s.takeCommunityAttempt(state, "desktop", browser)
	if !ok {
		http.Error(w, "Sign-in expired. Please start again from the desktop app.", 400)
		return
	}
	if cookie != nil {
		http.SetCookie(w, &http.Cookie{Name: cookie.Name, Path: communityCallbackPath, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: -1, Secure: secureCommunityCookie(s.issuer)})
	}
	if q.Has("error") || q.Get("code") == "" {
		http.Error(w, "Sign-in cancelled. Please return to the desktop app.", 400)
		return
	}
	cfg := s.community.config()
	profile, err := s.community.profile(r.Context(), cfg, a.redirectURI, q.Get("code"), a.verifier)
	if err != nil {
		http.Error(w, "Unable to verify community sign-in. Please try again.", 502)
		return
	}
	userID, err := s.auth.communityUser(r.Context(), cfg.issuer, profile)
	if err != nil {
		http.Error(w, "Could not save the local account.", 500)
		return
	}
	ticket := communityRandom()
	c := &s.community
	c.mu.Lock()
	if c.tickets == nil {
		c.tickets = make(map[string]communityTicket)
	}
	c.tickets[ticket] = communityTicket{challenge: a.challenge, userID: userID, audience: "desktop", expires: time.Now().Add(communityTicketTTL)}
	c.mu.Unlock()
	params := url.Values{"state": {a.challenge}, "ticket": {ticket}}
	http.Redirect(w, r, a.protocol+"://auth/callback?"+params.Encode(), http.StatusFound)
}

func (s *Server) consumeCommunityTicket(ticketID, audience, verifier string) (communityTicket, bool) {
	c := &s.community
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sweep(time.Now())
	ticket, ok := c.tickets[ticketID]
	if !ok {
		return communityTicket{}, false
	}
	ticketAudience := ticket.audience
	if ticketAudience == "" && audience == "desktop" {
		ticketAudience = "desktop"
	}
	if ticketAudience != audience {
		return communityTicket{}, false
	}
	if audience == "desktop" && communityChallenge(verifier) != ticket.challenge {
		return communityTicket{}, false
	}
	delete(c.tickets, ticketID)
	return ticket, true
}

func (s *Server) exchangeCommunityTicket(w http.ResponseWriter, r *http.Request) {
	if !communityRequest(w, r) {
		return
	}
	var body struct{ Ticket, Verifier string }
	if r.Header.Get("Origin") != "" || json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body) != nil || len(body.Verifier) != 43 {
		http.Error(w, "Invalid desktop request", 400)
		return
	}
	ticket, ok := s.consumeCommunityTicket(body.Ticket, "desktop", body.Verifier)
	if !ok {
		http.Error(w, "Expired or invalid sign-in", 401)
		return
	}
	sess, err := s.auth.CreateSession(r.Context(), ticket.userID, remoteIP(r), r.UserAgent())
	if err != nil {
		http.Error(w, "Could not create desktop session", 500)
		return
	}
	user, err := s.auth.UserByID(r.Context(), ticket.userID)
	if err != nil {
		http.Error(w, "Could not load desktop account", 500)
		return
	}
	controlJWT, err := s.mintJWT(r.Context(), sess, user)
	if err != nil {
		http.Error(w, "Could not create control token", 500)
		return
	}
	writeJSON(w, 200, map[string]any{
		"token": sess.Token, "expiresAt": sess.ExpiresAt,
		"controlToken": controlJWT, "controlJwt": controlJWT, "controlExpiresIn": int(time.Hour / time.Second),
	})
}

// ── Mobile/PWA browser OAuth ────────────────────────────────────────────────

func (s *Server) handleCommunityAuthConfig(w http.ResponseWriter, r *http.Request) {
	communityHeaders(w)
	cfg := s.community.config()
	writeJSON(w, 200, map[string]any{
		// Keyed for compatibility with the existing relayd probe in ConnectSheet.
		"yanhuoOAuth": true,
		"enabled":     true,
		"issuer":      cfg.issuer,
		"clientId":    cfg.clientID,
		"startUrl":    strings.TrimRight(s.issuer, "/") + communityMobileStartPath,
		"mode":        s.mode,
	})
}

func (s *Server) startMobileCommunityLogin(w http.ResponseWriter, r *http.Request) {
	communityHeaders(w)
	redirectURI := s.communityMobileCallbackURL()
	attempt := communityAttempt{verifier: communityRandom(), browser: communityRandom(), redirectURI: redirectURI}
	state, ok := s.rememberCommunityAttempt("mobile", attempt)
	if !ok {
		http.Error(w, "Too many pending sign-ins", 429)
		return
	}
	http.SetCookie(w, &http.Cookie{Name: "yh_mobile_" + state, Value: attempt.browser, Path: communityMobileCallbackPath, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: int(communityLoginTTL.Seconds()), Secure: secureCommunityCookie(s.issuer)})
	cfg := s.community.config()
	http.Redirect(w, r, s.authorizationURL(cfg, redirectURI, state, attempt.verifier), http.StatusFound)
}

func mobileOAuthErrorRedirect(w http.ResponseWriter, r *http.Request, code string) {
	params := url.Values{"oauth_error": {code}}
	http.Redirect(w, r, "/?"+params.Encode(), http.StatusFound)
}

func (s *Server) finishMobileCommunityLogin(w http.ResponseWriter, r *http.Request) {
	communityHeaders(w)
	q := r.URL.Query()
	state := q.Get("state")
	cookie, err := r.Cookie("yh_mobile_" + state)
	browser := ""
	if err == nil {
		browser = cookie.Value
	}
	a, ok := s.takeCommunityAttempt(state, "mobile", browser)
	if cookie != nil {
		http.SetCookie(w, &http.Cookie{Name: cookie.Name, Path: communityMobileCallbackPath, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: -1, Secure: secureCommunityCookie(s.issuer)})
	}
	if !ok {
		mobileOAuthErrorRedirect(w, r, "oauth_expired")
		return
	}
	if q.Has("error") {
		mobileOAuthErrorRedirect(w, r, "oauth_cancelled")
		return
	}
	if q.Get("code") == "" {
		mobileOAuthErrorRedirect(w, r, "oauth_failed")
		return
	}
	cfg := s.community.config()
	profile, err := s.community.profile(r.Context(), cfg, a.redirectURI, q.Get("code"), a.verifier)
	if err != nil {
		mobileOAuthErrorRedirect(w, r, "oauth_upstream")
		return
	}
	userID, err := s.auth.communityUser(r.Context(), cfg.issuer, profile)
	if err != nil {
		mobileOAuthErrorRedirect(w, r, "oauth_account")
		return
	}
	ticket := communityRandom()
	c := &s.community
	c.mu.Lock()
	if c.tickets == nil {
		c.tickets = make(map[string]communityTicket)
	}
	c.tickets[ticket] = communityTicket{userID: userID, audience: "mobile", expires: time.Now().Add(communityTicketTTL)}
	c.mu.Unlock()
	params := url.Values{"oauth_ticket": {ticket}}
	http.Redirect(w, r, "/?"+params.Encode(), http.StatusFound)
}

// Mobile/PWA session cookies exist solely so browser WebSocket connections can
// authenticate without putting a long-lived session token in the URL query.
// The token value is HttpOnly; API writes still require the bearer token.
func (s *Server) setMobileSessionCookie(w http.ResponseWriter, sess *Session) {
	secure := secureCommunityCookie(s.issuer)
	sameSite := http.SameSiteLaxMode
	if secure {
		// Capacitor's remote shell is cross-site from the cloud origin even when
		// the visible page is the hosted PWA. SameSite=None is therefore required;
		// it is only emitted together with Secure on HTTPS deployments.
		sameSite = http.SameSiteNoneMode
	}
	http.SetCookie(w, &http.Cookie{
		Name: "yh_token", Value: sess.Token, Path: "/", HttpOnly: true,
		Secure: secure, SameSite: sameSite, Expires: sess.ExpiresAt,
	})
}

func clearMobileSessionCookie(w http.ResponseWriter, secure bool) {
	sameSite := http.SameSiteLaxMode
	if secure {
		sameSite = http.SameSiteNoneMode
	}
	http.SetCookie(w, &http.Cookie{
		Name: "yh_token", Value: "", Path: "/", HttpOnly: true,
		Secure: secure, SameSite: sameSite, MaxAge: -1,
	})
}

func (s *Server) exchangeMobileCommunityTicket(w http.ResponseWriter, r *http.Request) {
	communityHeaders(w)
	var body struct {
		Ticket string `json:"ticket"`
	}
	if !strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "application/json") || json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body) != nil || body.Ticket == "" {
		writeJSON(w, 400, map[string]any{"error": "invalid_ticket"})
		return
	}
	ticket, ok := s.consumeCommunityTicket(body.Ticket, "mobile", "")
	if !ok {
		writeJSON(w, 401, map[string]any{"error": "expired_or_invalid_ticket"})
		return
	}
	sess, err := s.auth.CreateSession(r.Context(), ticket.userID, remoteIP(r), r.UserAgent())
	if err != nil {
		writeJSON(w, 500, map[string]any{"error": "session_create_failed"})
		return
	}
	user, err := s.auth.UserByID(r.Context(), ticket.userID)
	if err != nil {
		writeJSON(w, 500, map[string]any{"error": "user_load_failed"})
		return
	}
	controlJWT, err := s.mintJWT(r.Context(), sess, user)
	if err != nil {
		writeJSON(w, 500, map[string]any{"error": "control_token_failed"})
		return
	}
	s.setMobileSessionCookie(w, sess)
	organizationID := ""
	if len(sess.OrganizationIDs) > 0 {
		organizationID = sess.OrganizationIDs[0]
	}
	writeJSON(w, 200, map[string]any{
		"sessionToken":    sess.Token,
		"token":           sess.Token,
		"controlToken":    controlJWT,
		"controlJwt":      controlJWT,
		"expiresAt":       sess.ExpiresAt,
		"user":            user,
		"organizationId":  organizationID,
		"organizationIds": sess.OrganizationIDs,
	})
}

// Never link by display name or email. A community identity has its own local
// workspace and cannot inherit an existing password account's memberships.
func (s *AuthStore) communityUser(ctx context.Context, issuer string, p communityProfile) (string, error) {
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
