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
)

var desktopScheme = regexp.MustCompile(`^(paradev|superset|yanhuoremote|superset-[a-z0-9-]{1,32})$`)

type communityLogin struct {
	mu        sync.Mutex
	pending   map[string]communityAttempt
	tickets   map[string]communityTicket
	transport http.RoundTripper
}

type communityAttempt struct {
	challenge, protocol, verifier, browser string
	expires                                time.Time
}

type communityTicket struct {
	challenge, userID string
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

func communityRequest(w http.ResponseWriter, r *http.Request) bool {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	if r.Host != "127.0.0.1:4881" || !strings.HasPrefix(remoteIP(r), "127.") {
		http.Error(w, "Desktop login requires the local control service", http.StatusForbidden)
		return false
	}
	return true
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
	now := time.Now()
	state := communityRandom()
	attempt := communityAttempt{challenge: challenge, protocol: protocol, verifier: communityRandom(), browser: communityRandom(), expires: now.Add(communityLoginTTL)}
	c := &s.community
	c.mu.Lock()
	c.sweep(now)
	if len(c.pending)+len(c.tickets) >= 128 {
		c.mu.Unlock()
		http.Error(w, "Too many pending sign-ins", 429)
		return
	}
	if c.pending == nil {
		c.pending = make(map[string]communityAttempt)
	}
	c.pending[state] = attempt
	c.mu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: "yh_desktop_" + state, Value: attempt.browser, Path: communityCallbackPath, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: int(communityLoginTTL.Seconds())})
	params := url.Values{
		"client_id": {communityClientID}, "redirect_uri": {communityRedirect},
		"response_type": {"code"}, "scope": {"openid profile"}, "state": {state},
		"code_challenge_method": {"S256"}, "code_challenge": {communityChallenge(attempt.verifier)},
	}
	http.Redirect(w, r, communityIssuer+"/oauth/authorize?"+params.Encode(), http.StatusFound)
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

func (c *communityLogin) profile(ctx context.Context, code, verifier string) (communityProfile, error) {
	var profile communityProfile
	form := url.Values{"client_id": {communityClientID}, "redirect_uri": {communityRedirect}, "grant_type": {"authorization_code"}, "code": {code}, "code_verifier": {verifier}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, communityIssuer+"/api/oauth/token", strings.NewReader(form.Encode()))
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
	req, err = http.NewRequestWithContext(ctx, http.MethodGet, communityIssuer+"/api/oauth/userinfo", nil)
	if err != nil {
		return profile, err
	}
	req.Header.Set("Authorization", "Bearer "+token.Access)
	if err := c.readJSON(req, &profile); err != nil || len(profile.Sub) > 255 || strings.TrimSpace(profile.Sub) == "" {
		return profile, errors.New("invalid community identity")
	}
	return profile, nil
}

func (s *Server) finishCommunityLogin(w http.ResponseWriter, r *http.Request) {
	if !communityRequest(w, r) {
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
	http.SetCookie(w, &http.Cookie{Name: cookie.Name, Path: communityCallbackPath, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: -1})
	if q.Has("error") || q.Get("code") == "" {
		http.Error(w, "Sign-in cancelled. Please return to the desktop app.", 400)
		return
	}
	profile, err := c.profile(r.Context(), q.Get("code"), a.verifier)
	if err != nil {
		http.Error(w, "Unable to verify community sign-in. Please try again.", 502)
		return
	}
	userID, err := s.auth.communityUser(r.Context(), profile)
	if err != nil {
		http.Error(w, "Could not save the local account.", 500)
		return
	}
	ticket := communityRandom()
	c.mu.Lock()
	if c.tickets == nil {
		c.tickets = make(map[string]communityTicket)
	}
	c.tickets[ticket] = communityTicket{challenge: a.challenge, userID: userID, expires: time.Now().Add(time.Minute)}
	c.mu.Unlock()
	params := url.Values{"state": {a.challenge}, "ticket": {ticket}}
	http.Redirect(w, r, a.protocol+"://auth/callback?"+params.Encode(), http.StatusFound)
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
	c := &s.community
	c.mu.Lock()
	c.sweep(time.Now())
	ticket, ok := c.tickets[body.Ticket]
	if !ok || communityChallenge(body.Verifier) != ticket.challenge {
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

// Never link by display name or email. A community identity has its own local
// workspace and cannot inherit an existing password account's memberships.
func (s *AuthStore) communityUser(ctx context.Context, p communityProfile) (string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var id string
	err = tx.QueryRowContext(ctx, "SELECT user_id FROM community_identities WHERE issuer=? AND subject=?", communityIssuer, p.Sub).Scan(&id)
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
	if _, err = tx.ExecContext(ctx, "INSERT INTO community_identities(issuer,subject,user_id) VALUES(?,?,?)", communityIssuer, p.Sub, id); err != nil {
		return "", err
	}
	return id, tx.Commit()
}
