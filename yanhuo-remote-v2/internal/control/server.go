package control

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

const ControlPlaneVersion = "0.1.0"

const (
	ServerModeLocal = "local"
	ServerModeCloud = "cloud"
)

type ServerOptions struct {
	Mode                   string
	WebDir                 string
	DownloadDir            string
	ReleaseFile            string
	AllowLocalPasswordAuth bool
}

type Server struct {
	auth            *AuthStore
	key             *rsa.PrivateKey
	keyID           string
	issuer          string
	mux             *http.ServeMux
	relay           *relayState
	realtime        *realtimeState
	relayURL        string
	chatRelayHostID string
	chatRelaySecret []byte
	botTurns        *botTurnRunner
	community       communityLogin

	mode                    string
	allowLocalPWAuth        bool
	webDir                  string
	downloadDir             string
	releaseFile             string
	releaseMu               sync.Mutex
	releaseSnapshot         string
	notifyTransport         http.RoundTripper
	notifyEndpointValidator func(string) error

	githubMu             sync.Mutex
	githubSyncMu         sync.Mutex
	githubStates         map[string]githubConnectState
	githubDiscoveryCache map[string]githubDiscoveryCacheEntry
}

func NewServer(auth *AuthStore, key *rsa.PrivateKey, kid, issuer string) *Server {
	return NewServerWithOptions(auth, key, kid, issuer, issuer, ServerOptions{})
}

func NewServerWithRelayURL(auth *AuthStore, key *rsa.PrivateKey, kid, issuer, relayURL string) *Server {
	return NewServerWithOptions(auth, key, kid, issuer, relayURL, ServerOptions{})
}

func NewServerWithOptions(auth *AuthStore, key *rsa.PrivateKey, kid, issuer, relayURL string, options ServerOptions) *Server {
	issuer = strings.TrimRight(issuer, "/")
	relayURL = strings.TrimRight(relayURL, "/")
	if relayURL == "" {
		relayURL = issuer
	}
	mode := strings.ToLower(strings.TrimSpace(options.Mode))
	if mode == "" {
		mode = ServerModeLocal
	}
	allowLocalPW := true
	if mode == ServerModeCloud {
		allowLocalPW = options.AllowLocalPasswordAuth
	}
	s := &Server{
		auth: auth, key: key, keyID: kid, issuer: issuer, mux: http.NewServeMux(), relay: newRelayState(), realtime: newRealtimeState(), relayURL: relayURL, botTurns: newBotTurnRunner(),
		mode: mode, allowLocalPWAuth: allowLocalPW, webDir: options.WebDir, downloadDir: options.DownloadDir, releaseFile: options.ReleaseFile,
		notifyTransport: http.DefaultTransport,
	}
	allowPrivateNotifyEndpoints := mode != ServerModeCloud
	s.notifyEndpointValidator = func(rawURL string) error {
		return validateNotifyEndpointNetwork(rawURL, allowPrivateNotifyEndpoints)
	}
	s.routes()
	return s
}

func LoadKey(path string) (*rsa.PrivateKey, string, error) { return loadOrCreateRSAKey(path) }

func (s *Server) Handler() http.Handler { return s.cors(s.mux) }

// The standalone chat relay is opt-in and cannot claim an IDE device namespace.
func (s *Server) ConfigureChatRelay(hostID, secret string) error {
	if hostID == "" && secret == "" {
		return nil
	}
	organization, machine, ok := strings.Cut(hostID, ":")
	if !ok || organization != "local" || machine == "" || len(secret) < 32 {
		return fmt.Errorf("chat relay requires a local:<host> ID and a secret of at least 32 bytes")
	}
	s.chatRelayHostID = hostID
	s.chatRelaySecret = []byte(secret)
	return nil
}

func (s *Server) routes() {
	s.mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"ok": true, "service": "yanhuo-control", "version": ControlPlaneVersion})
	})
	s.mux.HandleFunc("/api/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"ok": true, "database": "ok", "latencyMs": 1})
	})
	s.mux.HandleFunc("/api/auth/jwks", s.handleJWKS)
	s.mux.HandleFunc("/api/auth/get-session", s.handleGetSession)
	s.mux.HandleFunc("/api/auth/token", s.handleToken)
	s.mux.HandleFunc("/api/auth/sign-in/email", s.handleSignInEmail)
	s.mux.HandleFunc("/api/auth/sign-up/email", s.handleSignUpEmail)
	s.mux.HandleFunc("/api/auth/sign-out", s.handleSignOut)
	s.mux.HandleFunc("/api/auth/desktop/connect", s.handleDesktopConnect)
	s.mux.HandleFunc("GET "+communityCallbackPath, s.finishCommunityLogin)
	s.mux.HandleFunc("POST /api/auth/desktop/yanhuo/exchange", s.exchangeCommunityTicket)
	s.mux.HandleFunc("POST /api/auth/control-token/refresh", s.handleControlTokenRefresh)
	s.mux.HandleFunc("GET /api/auth-config", s.handleCommunityAuthConfig)
	s.mux.HandleFunc("GET "+communityMobileStartPath, s.startMobileCommunityLogin)
	s.mux.HandleFunc("GET "+communityMobileCallbackPath, s.finishMobileCommunityLogin)
	s.mux.HandleFunc("POST /api/auth/mobile/yanhuo/exchange", s.exchangeMobileCommunityTicket)
	s.mux.HandleFunc("/api/mobile/me", s.handleMobileMe)
	s.mux.HandleFunc("/api/mobile/hosts", s.handleMobileHosts)
	s.mux.HandleFunc("/api/mobile/hosts/", s.handleMobileHostByID)
	s.mux.HandleFunc("/api/mobile/release", s.handleMobileRelease)
	s.mux.HandleFunc("/api/mobile/notify/config", s.handleMobileNotifyConfig)
	s.mux.HandleFunc("/api/mobile/notify/test", s.handleMobileNotifyTest)
	s.mux.HandleFunc("/api/auth/organization/list", s.handleAuthOrganizationList)
	s.mux.HandleFunc("/api/auth/organization/get-full-organization", s.handleGetFullOrganization)
	s.mux.HandleFunc("/api/auth/organization/get-active-member", s.handleGetActiveMember)
	s.mux.HandleFunc("/api/auth/organization/get-active-member-role", s.handleGetActiveMemberRole)
	s.mux.HandleFunc("/api/auth/organization/set-active", s.handleSetActiveOrganization)
	s.mux.HandleFunc("/api/trpc/", s.handleTRPC)
	s.mux.HandleFunc("/auth/github/local", s.handleLocalGithubConnect)
	s.mux.HandleFunc("/v2/control", s.handleRelayControl)
	s.mux.HandleFunc("/v2/dial", s.handleRelayDial)
	s.mux.HandleFunc("/v2/org/", s.handleRealtimeOrgNudges)
	s.mux.HandleFunc("/v2/nudge", s.handleRealtimeNudge)
	s.mux.HandleFunc("/v2/user/events", s.handleRealtimeUserEvents)
	s.mux.HandleFunc("/v2/users/publish", s.handleRealtimeUsersPublish)
	s.mux.HandleFunc("/presence", s.handleRelayPresence)
	s.mux.HandleFunc("/hosts/", s.handleRelayHosts)
	s.mux.HandleFunc("/download/", s.handleMobileDownload)
	s.mux.HandleFunc("/", s.handleWebStatic)
}

func exactTrustedControlOrigin(origin string) bool {
	trimmed := strings.TrimRight(origin, "/")
	for _, trusted := range strings.Split(os.Getenv("YH_CONTROLD_TRUSTED_ORIGINS"), ",") {
		if trusted = strings.TrimSpace(trusted); trusted != "" && strings.TrimRight(trusted, "/") == trimmed {
			return true
		}
	}
	return false
}

func capacitorControlOrigin(u *url.URL) bool {
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Host)
	return (scheme == "capacitor" && host == "localhost") || (scheme == "https" && host == "localhost")
}

func trustedControlOrigin(origin string) bool {
	return trustedControlOriginForMode(origin, ServerModeLocal, "")
}

func trustedControlOriginForMode(origin, mode, issuer string) bool {
	u, err := url.Parse(origin)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return false
	}
	if exactTrustedControlOrigin(origin) {
		return true
	}
	if issuer != "" && strings.TrimRight(issuer, "/") == strings.TrimRight(origin, "/") {
		return true
	}
	if capacitorControlOrigin(u) {
		return true
	}
	scheme := strings.ToLower(u.Scheme)
	if mode == ServerModeCloud {
		return false
	}
	if scheme == "app" {
		return true
	}
	if scheme == "http" || scheme == "https" {
		host := strings.ToLower(u.Hostname())
		if host == "localhost" {
			return true
		}
		if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
			return true
		}
	}
	return false
}

func (s *Server) trustedOrigin(origin string) bool {
	return trustedControlOriginForMode(origin, s.mode, s.issuer)
}

func (s *Server) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		trusted := origin != "" && s.trustedOrigin(origin)
		if trusted {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Credentials", "true")
		}
		requestHeaders := r.Header.Get("Access-Control-Request-Headers")
		if requestHeaders != "" && trusted {
			w.Header().Set("Access-Control-Allow-Headers", requestHeaders)
		} else if trusted {
			w.Header().Set("Access-Control-Allow-Headers", "Authorization,Content-Type,trpc-accept,x-trpc-source,x-superset-client,x-superset-organization-id")
		}
		if trusted {
			w.Header().Set("Access-Control-Allow-Methods", "GET,POST,PATCH,PUT,DELETE,OPTIONS")
			w.Header().Set("Access-Control-Expose-Headers", "set-auth-jwt")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(204)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func readJSON(r *http.Request, out any) error {
	defer r.Body.Close()
	return json.NewDecoder(r.Body).Decode(out)
}

func bearerToken(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if strings.HasPrefix(strings.ToLower(h), "bearer ") {
		return strings.TrimSpace(h[7:])
	}
	for _, name := range []string{"better-auth.session_token", "superset.session_token", "paradev.session_token", "yanhuo.session_token"} {
		if cookie, err := r.Cookie(name); err == nil && cookie.Value != "" {
			return cookie.Value
		}
	}
	return ""
}

type controlJWTClaims struct {
	Issuer         string          `json:"iss"`
	Audience       json.RawMessage `json:"aud"`
	ExpiresAt      int64           `json:"exp"`
	Subject        string          `json:"sub"`
	OrganizationID []string        `json:"organizationIds"`
}

func localOrPrivateHost(host string) (loopback, private bool) {
	host = strings.ToLower(strings.Trim(host, "[]"))
	if host == "localhost" {
		return true, false
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return false, false
	}
	return ip.IsLoopback(), ip.IsPrivate()
}

func issuerURLPort(value *url.URL) string {
	if port := value.Port(); port != "" {
		return port
	}
	if value.Scheme == "https" || value.Scheme == "wss" {
		return "443"
	}
	if value.Scheme == "http" || value.Scheme == "ws" {
		return "80"
	}
	return ""
}

func localIssuerEquivalent(expected, actual string) bool {
	expected = strings.TrimRight(expected, "/")
	actual = strings.TrimRight(actual, "/")
	if expected == actual {
		return true
	}
	expectedURL, expectedErr := url.Parse(expected)
	actualURL, actualErr := url.Parse(actual)
	if expectedErr != nil || actualErr != nil {
		return false
	}
	if expectedURL.Scheme != actualURL.Scheme || issuerURLPort(expectedURL) != issuerURLPort(actualURL) {
		return false
	}
	expectedLoopback, expectedPrivate := localOrPrivateHost(expectedURL.Hostname())
	actualLoopback, actualPrivate := localOrPrivateHost(actualURL.Hostname())
	return (expectedLoopback || expectedPrivate) && (actualLoopback || actualPrivate)
}

func jwtAudienceIncludes(raw json.RawMessage, issuer string) bool {
	var single string
	if err := json.Unmarshal(raw, &single); err == nil {
		return localIssuerEquivalent(issuer, single)
	}
	var multiple []string
	if err := json.Unmarshal(raw, &multiple); err == nil {
		for _, audience := range multiple {
			if localIssuerEquivalent(issuer, audience) {
				return true
			}
		}
	}
	return false
}

func (s *Server) verifyControlJWT(token string) (*controlJWTClaims, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, fmt.Errorf("jwt must have three segments")
	}
	headerBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, fmt.Errorf("invalid jwt header")
	}
	var header struct {
		Algorithm string `json:"alg"`
		KeyID     string `json:"kid"`
	}
	if err := json.Unmarshal(headerBytes, &header); err != nil {
		return nil, fmt.Errorf("invalid jwt header")
	}
	if header.Algorithm != "RS256" {
		return nil, fmt.Errorf("unsupported jwt algorithm")
	}
	if header.KeyID != "" && header.KeyID != s.keyID {
		return nil, fmt.Errorf("unknown jwt key id")
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil, fmt.Errorf("invalid jwt signature")
	}
	unsigned := parts[0] + "." + parts[1]
	digest := sha256.Sum256([]byte(unsigned))
	if err := rsa.VerifyPKCS1v15(&s.key.PublicKey, crypto.SHA256, digest[:], signature); err != nil {
		return nil, fmt.Errorf("invalid jwt signature")
	}
	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, fmt.Errorf("invalid jwt payload")
	}
	var claims controlJWTClaims
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return nil, fmt.Errorf("invalid jwt payload")
	}
	if !localIssuerEquivalent(s.issuer, claims.Issuer) || !jwtAudienceIncludes(claims.Audience, s.issuer) {
		return nil, fmt.Errorf("jwt issuer or audience mismatch")
	}
	if claims.ExpiresAt <= time.Now().Unix() {
		return nil, fmt.Errorf("jwt expired")
	}
	if claims.Subject == "" || len(claims.OrganizationID) == 0 {
		return nil, fmt.Errorf("jwt missing subject or organizations")
	}
	return &claims, nil
}

func (s *Server) sessionFromControlJWT(r *http.Request, token string) (*Session, *User, error) {
	claims, err := s.verifyControlJWT(token)
	if err != nil {
		return nil, nil, err
	}
	user, err := s.auth.UserByID(r.Context(), claims.Subject)
	if err != nil {
		return nil, nil, err
	}
	claimedOrganizations := make(map[string]bool, len(claims.OrganizationID))
	for _, organizationID := range claims.OrganizationID {
		claimedOrganizations[organizationID] = true
	}
	organizations, err := s.auth.OrganizationsForUser(r.Context(), user.ID)
	if err != nil {
		return nil, nil, err
	}
	organizationIDs := make([]string, 0, len(organizations))
	activeOrganizationID := ""
	requestedOrganizationID := r.Header.Get("x-superset-organization-id")
	for _, organization := range organizations {
		if !claimedOrganizations[organization.ID] {
			continue
		}
		organizationIDs = append(organizationIDs, organization.ID)
		if organization.ID == requestedOrganizationID {
			activeOrganizationID = organization.ID
		}
	}
	if len(organizationIDs) == 0 {
		return nil, nil, fmt.Errorf("jwt organizations no longer valid")
	}
	if activeOrganizationID == "" {
		activeOrganizationID = organizationIDs[0]
	}
	expiresAt := time.Unix(claims.ExpiresAt, 0).UTC()
	return &Session{
		ID: "jwt", Token: token, UserID: user.ID,
		ActiveOrganizationID: activeOrganizationID,
		ExpiresAt:            expiresAt, CreatedAt: expiresAt, UpdatedAt: expiresAt,
		OrganizationIDs: organizationIDs, Role: "owner", Plan: "pro",
	}, user, nil
}

// claimsFromToken accepts either a short-lived Control JWT or the opaque
// session token minted by the OAuth/mobile exchange. The resulting claims are
// always rehydrated from the database, so organization membership changes take
// effect without waiting for a JWT to expire.
func (s *Server) claimsFromToken(ctx context.Context, token string) (*controlJWTClaims, error) {
	if token == "" {
		return nil, fmt.Errorf("missing bearer token")
	}
	if strings.Count(token, ".") == 2 {
		if claims, err := s.verifyControlJWT(token); err == nil {
			return claims, nil
		}
	}
	if s.auth == nil {
		return nil, fmt.Errorf("invalid bearer token")
	}
	sess, err := s.auth.SessionByToken(ctx, token)
	if err != nil {
		return nil, err
	}
	organizationIDs := append([]string(nil), sess.OrganizationIDs...)
	if organizations, orgErr := s.auth.OrganizationsForUser(ctx, sess.UserID); orgErr == nil && len(organizations) > 0 {
		organizationIDs = organizationIDs[:0]
		for _, organization := range organizations {
			organizationIDs = append(organizationIDs, organization.ID)
		}
	}
	return &controlJWTClaims{
		Issuer: s.issuer, Audience: mustMarshalJSONString(s.issuer), ExpiresAt: sess.ExpiresAt.Unix(),
		Subject: sess.UserID, OrganizationID: organizationIDs,
	}, nil
}

func mustMarshalJSONString(value string) json.RawMessage {
	data, _ := json.Marshal(value)
	return data
}

func (s *Server) session(r *http.Request) (*Session, *User, error) {
	token := bearerToken(r)
	if token == "" {
		return nil, nil, fmt.Errorf("missing bearer token")
	}
	sess, err := s.auth.SessionByToken(r.Context(), token)
	if err == nil {
		user, userErr := s.auth.UserByID(r.Context(), sess.UserID)
		if userErr != nil {
			return nil, nil, userErr
		}
		return sess, user, nil
	}
	if strings.Count(token, ".") == 2 {
		if jwtSession, user, jwtErr := s.sessionFromControlJWT(r, token); jwtErr == nil {
			return jwtSession, user, nil
		}
	}
	return nil, nil, err
}

func remoteIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func (s *Server) handleJWKS(w http.ResponseWriter, r *http.Request) {
	body, err := jwksJSON(&s.key.PublicKey, s.keyID)
	if err != nil {
		writeJSON(w, 500, map[string]any{"error": err.Error()})
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_, _ = w.Write(body)
}

// handleControlTokenRefresh exchanges the long-lived opaque session token for
// a fresh short-lived Control JWT. Desktop tunnels re-call this from their auth
// provider before every reconnect; browsers may keep using the opaque token for
// same-origin control-plane APIs. A JWT alone cannot mint another JWT.
func (s *Server) handleControlTokenRefresh(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, 405, map[string]any{"error": "method not allowed"})
		return
	}
	token := bearerToken(r)
	if token == "" || s.auth == nil {
		writeJSON(w, 401, map[string]any{"error": "UNAUTHORIZED"})
		return
	}
	sess, err := s.auth.SessionByToken(r.Context(), token)
	if err != nil {
		writeJSON(w, 401, map[string]any{"error": "UNAUTHORIZED"})
		return
	}
	user, err := s.auth.UserByID(r.Context(), sess.UserID)
	if err != nil {
		writeJSON(w, 500, map[string]any{"error": "user_load_failed"})
		return
	}
	controlJWT, err := s.mintJWT(r.Context(), sess, user)
	if err != nil {
		writeJSON(w, 500, map[string]any{"error": "control_token_failed"})
		return
	}
	writeJSON(w, 200, map[string]any{
		"controlToken": controlJWT, "controlJwt": controlJWT, "controlExpiresIn": int(time.Hour / time.Second),
	})
}

func (s *Server) handleGetSession(w http.ResponseWriter, r *http.Request) {
	sess, user, err := s.session(r)
	if err != nil {
		writeJSON(w, 401, map[string]any{"error": "UNAUTHORIZED"})
		return
	}
	writeJSON(w, 200, map[string]any{"user": user, "session": sess})
}

func (s *Server) mintJWT(ctx context.Context, sess *Session, user *User) (string, error) {
	now := time.Now()
	header := map[string]any{"alg": "RS256", "kid": s.keyID, "typ": "JWT"}
	payload := map[string]any{
		"iat": now.Unix(), "exp": now.Add(time.Hour).Unix(), "iss": s.issuer, "aud": s.issuer,
		"sub": user.ID, "organizationIds": sess.OrganizationIDs, "teamIds": []string{},
		"name": user.Name, "image": user.Image,
	}
	encode := func(v any) (string, error) {
		data, err := json.Marshal(v)
		if err != nil {
			return "", err
		}
		return base64.RawURLEncoding.EncodeToString(data), nil
	}
	h, err := encode(header)
	if err != nil {
		return "", err
	}
	p, err := encode(payload)
	if err != nil {
		return "", err
	}
	unsigned := h + "." + p
	digest := sha256.Sum256([]byte(unsigned))
	sig, err := rsa.SignPKCS1v15(rand.Reader, s.key, crypto.SHA256, digest[:])
	if err != nil {
		return "", err
	}
	return unsigned + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

func (s *Server) handleToken(w http.ResponseWriter, r *http.Request) {
	// This endpoint is a one-way opaque-session → Control JWT exchange. Unlike
	// ordinary resource access it deliberately does not accept a Control JWT:
	// otherwise a stolen one-hour JWT could mint successors forever after its
	// backing session was revoked.
	opaque := bearerToken(r)
	sess, err := s.auth.SessionByToken(r.Context(), opaque)
	if err != nil {
		writeJSON(w, 401, map[string]any{"error": "UNAUTHORIZED"})
		return
	}
	user, err := s.auth.UserByID(r.Context(), sess.UserID)
	if err != nil {
		writeJSON(w, 500, map[string]any{"error": err.Error()})
		return
	}
	token, err := s.mintJWT(r.Context(), sess, user)
	if err != nil {
		writeJSON(w, 500, map[string]any{"error": err.Error()})
		return
	}
	w.Header().Set("set-auth-jwt", token)
	writeJSON(w, 200, map[string]any{"token": token})
}

func (s *Server) signInResponse(w http.ResponseWriter, r *http.Request, user *User) {
	sess, err := s.auth.CreateSession(r.Context(), user.ID, remoteIP(r), r.UserAgent())
	if err != nil {
		writeJSON(w, 500, map[string]any{"message": err.Error()})
		return
	}
	http.SetCookie(w, &http.Cookie{Name: "better-auth.session_token", Value: sess.Token, Path: "/", Expires: sess.ExpiresAt, HttpOnly: true, SameSite: http.SameSiteLaxMode})
	writeJSON(w, 200, map[string]any{"redirect": false, "token": sess.Token, "user": user})
}

func (s *Server) handleSignInEmail(w http.ResponseWriter, r *http.Request) {
	if !s.allowLocalPWAuth {
		writeJSON(w, 403, map[string]any{"code": "LOCAL_AUTH_DISABLED", "message": "Local password sign-in is disabled on this control plane"})
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, 405, map[string]any{"message": "method not allowed"})
		return
	}
	var body struct{ Email, Password string }
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, 400, map[string]any{"message": "invalid json"})
		return
	}
	user, err := s.auth.VerifyPassword(r.Context(), body.Email, body.Password)
	if err != nil {
		writeJSON(w, 401, map[string]any{"code": "INVALID_EMAIL_OR_PASSWORD", "message": "Invalid email or password"})
		return
	}
	s.signInResponse(w, r, user)
}

func (s *Server) handleSignUpEmail(w http.ResponseWriter, r *http.Request) {
	if !s.allowLocalPWAuth {
		writeJSON(w, 403, map[string]any{"code": "LOCAL_AUTH_DISABLED", "message": "Local password sign-up is disabled on this control plane"})
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, 405, map[string]any{"message": "method not allowed"})
		return
	}
	var body struct{ Email, Password, Name string }
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, 400, map[string]any{"message": "invalid json"})
		return
	}
	user, err := s.auth.CreateUser(r.Context(), body.Email, body.Password, body.Name)
	if err != nil {
		writeJSON(w, 422, map[string]any{"message": err.Error()})
		return
	}
	writeJSON(w, 200, map[string]any{"redirect": false, "user": user})
}

func (s *Server) handleSignOut(w http.ResponseWriter, r *http.Request) {
	if token := bearerToken(r); token != "" {
		_ = s.auth.DeleteSession(r.Context(), token)
	}
	clearMobileSessionCookie(w, secureCommunityCookie(s.issuer))
	writeJSON(w, 200, map[string]any{"success": true})
}

func (s *Server) handleDesktopConnect(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	state, protocol := q.Get("state"), q.Get("protocol")
	if state == "" || protocol == "" {
		writeJSON(w, 400, map[string]any{"message": "state and protocol are required"})
		return
	}
	protocol = strings.ToLower(strings.TrimSpace(protocol))
	if q.Has("provider") {
		if q.Get("provider") != "yanhuo" || r.Method != http.MethodGet || !desktopScheme.MatchString(protocol) {
			http.Error(w, "Unsupported desktop login", http.StatusBadRequest)
			return
		}
		s.startCommunityLogin(w, r, state, protocol)
		return
	}
	switch protocol {
	case "yanhuoremote", "paradev", "superset":
	default:
		writeJSON(w, 400, map[string]any{"message": "unsupported desktop protocol"})
		return
	}
	sess, _, err := s.session(r)
	if err != nil {
		writeJSON(w, 401, map[string]any{"error": "UNAUTHORIZED", "message": "sign in before connecting the desktop app"})
		return
	}
	target := fmt.Sprintf("%s://auth/callback?token=%s&expiresAt=%s&state=%s", protocol, sess.Token, urlQueryEscape(sess.ExpiresAt.Format(time.RFC3339Nano)), urlQueryEscape(state))
	http.Redirect(w, r, target, http.StatusTemporaryRedirect)
}

func urlQueryEscape(v string) string {
	r := strings.NewReplacer("%", "%25", "+", "%2B", " ", "%20", "?", "%3F", "&", "%26", "=", "%3D", "#", "%23", ":", "%3A", "/", "%2F")
	return r.Replace(v)
}

func (s *Server) handleAuthOrganizationList(w http.ResponseWriter, r *http.Request) {
	_, user, err := s.session(r)
	if err != nil {
		writeJSON(w, 401, map[string]any{"error": "UNAUTHORIZED"})
		return
	}
	orgs, err := s.auth.OrganizationsForUser(r.Context(), user.ID)
	if err != nil {
		writeJSON(w, 500, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, 200, orgs)
}

func (s *Server) activeOrganization(ctx context.Context, sess *Session, user *User) (*Organization, error) {
	orgs, err := s.auth.OrganizationsForUser(ctx, user.ID)
	if err != nil {
		return nil, err
	}
	for i := range orgs {
		if orgs[i].ID == sess.ActiveOrganizationID {
			return &orgs[i], nil
		}
	}
	if len(orgs) > 0 {
		return &orgs[0], nil
	}
	return nil, nil
}

func organizationMember(org *Organization, user *User) map[string]any {
	return map[string]any{
		"organizationId": org.ID,
		"userId":         user.ID,
		"role":           "owner",
		"createdAt":      org.CreatedAt,
		"id":             org.ID + "-" + user.ID,
		"user":           map[string]any{"id": user.ID, "name": user.Name, "email": user.Email, "image": user.Image},
	}
}

func (s *Server) handleGetFullOrganization(w http.ResponseWriter, r *http.Request) {
	sess, user, err := s.session(r)
	if err != nil {
		writeJSON(w, 401, map[string]any{"error": "UNAUTHORIZED"})
		return
	}
	org, err := s.activeOrganization(r.Context(), sess, user)
	if err != nil {
		writeJSON(w, 500, map[string]any{"error": err.Error()})
		return
	}
	if org == nil {
		writeJSON(w, 200, nil)
		return
	}
	writeJSON(w, 200, map[string]any{
		"id": org.ID, "name": org.Name, "slug": org.Slug, "logo": org.Logo,
		"createdAt": org.CreatedAt, "metadata": nil,
		"invitations": []any{},
		"members":     []any{organizationMember(org, user)},
		"teams":       []any{},
	})
}

func (s *Server) handleGetActiveMember(w http.ResponseWriter, r *http.Request) {
	sess, user, err := s.session(r)
	if err != nil {
		writeJSON(w, 401, map[string]any{"error": "UNAUTHORIZED"})
		return
	}
	org, err := s.activeOrganization(r.Context(), sess, user)
	if err != nil {
		writeJSON(w, 500, map[string]any{"error": err.Error()})
		return
	}
	if org == nil {
		writeJSON(w, 200, nil)
		return
	}
	writeJSON(w, 200, organizationMember(org, user))
}

func (s *Server) handleGetActiveMemberRole(w http.ResponseWriter, r *http.Request) {
	_, _, err := s.session(r)
	if err != nil {
		writeJSON(w, 401, map[string]any{"error": "UNAUTHORIZED"})
		return
	}
	writeJSON(w, 200, map[string]any{"role": "owner"})
}

func (s *Server) handleSetActiveOrganization(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, 405, map[string]any{"message": "method not allowed"})
		return
	}
	token := bearerToken(r)
	var body struct {
		OrganizationID string `json:"organizationId"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, 400, map[string]any{"message": "invalid json"})
		return
	}
	if err := s.auth.SetActiveOrganization(r.Context(), token, body.OrganizationID); err != nil {
		writeJSON(w, 500, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, 200, map[string]any{"success": true})
}

func logRequest(format string, args ...any) { log.Printf("[control] "+format, args...) }
