package relay

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	oauthTestClientID     = "test-client"
	oauthTestClientSecret = "test-client-secret-32bytes"
	oauthTestAccessToken  = "test-access-token-do-not-persist"
)

type oauthTestIssuerState struct {
	mu             sync.Mutex
	challenge      string
	redirectURI    string
	nonce          string
	sub            string
	name           string
	accessToken    string
	failToken      bool
	failUserinfo   bool
	authorizeCalls int
	tokenCalls     int
	userinfoCalls  int
}

func oauthTestNewIssuer(t *testing.T, sub, name string) (*oauthTestIssuerState, *httptest.Server) {
	t.Helper()
	state := &oauthTestIssuerState{sub: sub, name: name, accessToken: oauthTestAccessToken}
	mux := http.NewServeMux()
	mux.HandleFunc("/oauth/authorize", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "method", http.StatusMethodNotAllowed)
			return
		}
		query := r.URL.Query()
		if query.Get("client_id") != oauthTestClientID || query.Get("response_type") != "code" ||
			query.Get("code_challenge") == "" || query.Get("code_challenge_method") != "S256" ||
			query.Get("redirect_uri") == "" || query.Get("state") == "" || query.Get("nonce") == "" {
			http.Error(w, "bad authorize request", http.StatusBadRequest)
			return
		}
		state.mu.Lock()
		state.authorizeCalls++
		state.challenge = query.Get("code_challenge")
		state.redirectURI = query.Get("redirect_uri")
		state.nonce = query.Get("nonce")
		state.mu.Unlock()

		target, err := url.Parse(query.Get("redirect_uri"))
		if err != nil {
			http.Error(w, "bad redirect uri", http.StatusBadRequest)
			return
		}
		targetQuery := target.Query()
		targetQuery.Set("code", "test-authorization-code")
		targetQuery.Set("state", query.Get("state"))
		target.RawQuery = targetQuery.Encode()
		w.Header().Set("Location", target.String())
		w.WriteHeader(http.StatusFound)
	})
	mux.HandleFunc("/api/oauth/token", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method", http.StatusMethodNotAllowed)
			return
		}
		if err := r.ParseForm(); err != nil {
			http.Error(w, "bad form", http.StatusBadRequest)
			return
		}
		state.mu.Lock()
		state.tokenCalls++
		challenge := state.challenge
		failToken := state.failToken
		state.mu.Unlock()
		if failToken {
			http.Error(w, "upstream deliberately echoes "+oauthTestClientSecret+" "+oauthTestAccessToken, http.StatusBadRequest)
			return
		}
		if r.PostForm.Get("grant_type") != "authorization_code" ||
			r.PostForm.Get("client_id") != oauthTestClientID ||
			r.PostForm.Get("client_secret") != oauthTestClientSecret ||
			r.PostForm.Get("code") != "test-authorization-code" ||
			r.PostForm.Get("redirect_uri") == "" ||
			oauthTestPKCEChallenge(r.PostForm.Get("code_verifier")) != challenge {
			http.Error(w, "bad token request", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"access_token": state.accessToken, "token_type": "Bearer"})
	})
	mux.HandleFunc("/api/oauth/userinfo", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "method", http.StatusMethodNotAllowed)
			return
		}
		state.mu.Lock()
		state.userinfoCalls++
		accessToken := state.accessToken
		failUserinfo := state.failUserinfo
		state.mu.Unlock()
		if failUserinfo {
			http.Error(w, "upstream deliberately echoes "+oauthTestClientSecret+" "+oauthTestAccessToken, http.StatusBadGateway)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+accessToken {
			http.Error(w, "bad bearer", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"sub":                state.sub,
			"preferred_username": state.name,
			"name":               "Fallback Display Name",
		})
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return state, server
}

func oauthTestPKCEChallenge(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func oauthTestIssuerCounts(state *oauthTestIssuerState) (authorize, token, userinfo int) {
	state.mu.Lock()
	defer state.mu.Unlock()
	return state.authorizeCalls, state.tokenCalls, state.userinfoCalls
}

func oauthTestSetIssuerFailures(state *oauthTestIssuerState, failToken, failUserinfo bool) {
	state.mu.Lock()
	defer state.mu.Unlock()
	state.failToken = failToken
	state.failUserinfo = failUserinfo
}

func oauthTestSetEnv(t *testing.T, issuerURL, publicURL, allowedSubs, allowAll string) {
	t.Helper()
	t.Setenv("YH_PUBLIC_URL", publicURL)
	t.Setenv("YH_OAUTH_CLIENT_ID", oauthTestClientID)
	t.Setenv("YH_OAUTH_CLIENT_SECRET", oauthTestClientSecret)
	t.Setenv("YH_OAUTH_ISSUER", issuerURL)
	t.Setenv("YH_OAUTH_ALLOWED_SUBS", allowedSubs)
	t.Setenv("YH_OAUTH_ALLOW_ALL", allowAll)
}

func oauthTestClearEnv(t *testing.T) {
	t.Helper()
	t.Setenv("YH_PUBLIC_URL", "")
	t.Setenv("YH_OAUTH_CLIENT_ID", "")
	t.Setenv("YH_OAUTH_CLIENT_SECRET", "")
	t.Setenv("YH_OAUTH_ISSUER", "")
	t.Setenv("YH_OAUTH_ALLOWED_SUBS", "")
	t.Setenv("YH_OAUTH_ALLOW_ALL", "")
}

func oauthTestNewRelay(t *testing.T) (*Server, *httptest.Server, string) {
	t.Helper()
	statePath := filepath.Join(t.TempDir(), "relay-state.json")
	server, err := NewServer(statePath, "")
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	server.RegisterOAuthRoutes(mux)
	httpServer := httptest.NewServer(mux)
	t.Cleanup(httpServer.Close)
	return server, httpServer, statePath
}

func oauthTestNoRedirectClient() *http.Client {
	return &http.Client{
		Timeout: 5 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func oauthTestRedirectLocation(t *testing.T, client *http.Client, rawURL string) string {
	t.Helper()
	resp, err := client.Get(rawURL)
	if err != nil {
		t.Fatalf("GET %s: %v", rawURL, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusFound {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("GET %s status=%d body=%s", rawURL, resp.StatusCode, body)
	}
	location := resp.Header.Get("Location")
	if location == "" {
		t.Fatalf("GET %s returned 302 without Location", rawURL)
	}
	return location
}

func oauthTestRunLoginFlow(t *testing.T, relayURL string) (authorizeLocation, callbackLocation, finalLocation string) {
	t.Helper()
	client := oauthTestNoRedirectClient()
	startURL := relayURL + "/auth/yanhuo/start?redirect=" + url.QueryEscape("/done?x=1")
	authorizeLocation = oauthTestRedirectLocation(t, client, startURL)
	callbackLocation = oauthTestRedirectLocation(t, client, authorizeLocation)
	finalLocation = oauthTestRedirectLocation(t, client, callbackLocation)
	return authorizeLocation, callbackLocation, finalLocation
}

func oauthTestExchange(t *testing.T, client *http.Client, relayURL, ticket string) (int, []byte) {
	t.Helper()
	body, err := json.Marshal(map[string]string{"ticket": ticket})
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodPost, relayURL+"/api/oauth/exchange", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("exchange POST: %v", err)
	}
	defer resp.Body.Close()
	responseBody, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, responseBody
}

func oauthTestMintSession(t *testing.T, server *Server, relayURL, sub, name string) string {
	t.Helper()
	ticket, err := oauthRandomToken("")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	oauthState := oauthStateForServer(server)
	oauthState.mu.Lock()
	oauthState.tickets[ticket] = oauthLoginTicket{sub: sub, name: name, createdAt: now, expiresAt: now.Add(oauthLoginTicketTTL)}
	oauthState.mu.Unlock()
	status, body := oauthTestExchange(t, oauthTestNoRedirectClient(), relayURL, ticket)
	if status != http.StatusOK {
		t.Fatalf("mint session exchange status=%d body=%s", status, body)
	}
	var payload struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Token == "" {
		t.Fatal("mint session returned an empty token")
	}
	return payload.Token
}

func oauthTestAuthConfig(t *testing.T, client *http.Client, relayURL string) bool {
	t.Helper()
	resp, err := client.Get(relayURL + "/api/auth-config")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("auth-config status=%d", resp.StatusCode)
	}
	var payload struct {
		YanhuoOAuth bool `json:"yanhuoOAuth"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	return payload.YanhuoOAuth
}

func TestOAuthStartCallbackExchangeSuccess(t *testing.T) {
	issuerState, issuer := oauthTestNewIssuer(t, "community-sub", "community-user")
	server, relayServer, statePath := oauthTestNewRelay(t)
	oauthTestSetEnv(t, issuer.URL, relayServer.URL, "community-sub", "false")
	client := oauthTestNoRedirectClient()

	if !server.OAuthEnabled() || !oauthTestAuthConfig(t, client, relayServer.URL) {
		t.Fatal("OAuth should be enabled when all required env vars are present")
	}

	authorizeLocation, callbackLocation, finalLocation := oauthTestRunLoginFlow(t, relayServer.URL)
	authorizeURL, err := url.Parse(authorizeLocation)
	if err != nil {
		t.Fatal(err)
	}
	authorizeQuery := authorizeURL.Query()
	if authorizeQuery.Get("client_id") != oauthTestClientID || authorizeQuery.Get("response_type") != "code" ||
		authorizeQuery.Get("scope") != "openid profile email" || authorizeQuery.Get("state") == "" ||
		authorizeQuery.Get("nonce") == "" || authorizeQuery.Get("code_challenge") == "" ||
		authorizeQuery.Get("code_challenge_method") != "S256" {
		t.Fatalf("bad authorize redirect query: %s", authorizeLocation)
	}
	if got, want := authorizeQuery.Get("redirect_uri"), relayServer.URL+oauthCallbackPath; got != want {
		t.Fatalf("redirect_uri=%q want %q", got, want)
	}

	finalURL, err := url.Parse(finalLocation)
	if err != nil {
		t.Fatal(err)
	}
	if finalURL.Path != "/done" || finalURL.Query().Get("x") != "1" {
		t.Fatalf("final redirect did not preserve safe relative target: %q", finalLocation)
	}
	ticket := finalURL.Query().Get("oauth_ticket")
	if ticket == "" {
		t.Fatalf("final redirect missing oauth_ticket: %q", finalLocation)
	}
	for _, forbidden := range []string{oauthTestClientSecret, oauthTestAccessToken} {
		if strings.Contains(finalLocation, forbidden) || strings.Contains(callbackLocation, forbidden) {
			t.Fatalf("redirect leaked secret material: callback=%q final=%q", callbackLocation, finalLocation)
		}
	}

	status, body := oauthTestExchange(t, client, relayServer.URL, ticket)
	if status != http.StatusOK {
		t.Fatalf("exchange status=%d body=%s", status, body)
	}
	var exchangePayload struct {
		Token string `json:"token"`
		Name  string `json:"name"`
	}
	if err := json.Unmarshal(body, &exchangePayload); err != nil {
		t.Fatal(err)
	}
	if exchangePayload.Name != "community-user" {
		t.Fatalf("exchange name=%q", exchangePayload.Name)
	}
	if !strings.HasPrefix(exchangePayload.Token, "yh_oauth_") {
		t.Fatalf("OAuth session token has unexpected shape")
	}
	randomPart := strings.TrimPrefix(exchangePayload.Token, "yh_oauth_")
	randomBytes, err := base64.RawURLEncoding.DecodeString(randomPart)
	if err != nil || len(randomBytes) < 24 {
		t.Fatalf("OAuth session token carries insufficient randomness: len=%d err=%v", len(randomBytes), err)
	}

	status, body = oauthTestExchange(t, client, relayServer.URL, ticket)
	if status != http.StatusUnauthorized {
		t.Fatalf("replayed ticket status=%d body=%s", status, body)
	}

	if !server.AuthenticateOAuthToken(exchangePayload.Token) {
		t.Fatal("AuthenticateOAuthToken rejected a fresh session token")
	}
	req := httptest.NewRequest(http.MethodGet, "/api/hosts", nil)
	req.Header.Set("Authorization", "Bearer "+exchangePayload.Token)
	if !server.IsOAuthAuthorized(req) {
		t.Fatal("IsOAuthAuthorized rejected bearer session token")
	}
	if server.AuthenticateOAuthToken("yh_oauth_invalid") {
		t.Fatal("AuthenticateOAuthToken accepted an unknown token")
	}

	// A second exchange rewrites the session file atomically and must not drop the first session.
	secondToken := oauthTestMintSession(t, server, relayServer.URL, "community-sub", "community-user")
	if !server.AuthenticateOAuthToken(exchangePayload.Token) || !server.AuthenticateOAuthToken(secondToken) {
		t.Fatal("rewriting the OAuth session file dropped an existing session")
	}

	// Replaying the callback state must fail closed and must not hit the token endpoint again.
	replayLocation := oauthTestRedirectLocation(t, client, callbackLocation)
	replayURL, err := url.Parse(replayLocation)
	if err != nil {
		t.Fatal(err)
	}
	if got := replayURL.Query().Get("oauth_error"); got != "invalid_state" {
		t.Fatalf("state replay oauth_error=%q location=%q", got, replayLocation)
	}

	persistedPath := statePath + ".oauth.json"
	persisted, err := os.ReadFile(persistedPath)
	if err != nil {
		t.Fatalf("OAuth session file missing: %v", err)
	}
	for _, forbidden := range []string{exchangePayload.Token, oauthTestAccessToken, oauthTestClientSecret, "community-user"} {
		if bytes.Contains(persisted, []byte(forbidden)) {
			t.Fatalf("OAuth persistence contains forbidden plaintext material %q: %s", forbidden, persisted)
		}
	}
	if !bytes.Contains(persisted, []byte(hashToken(exchangePayload.Token))) {
		t.Fatal("OAuth persistence does not contain the expected session token hash")
	}

	// Production restarts recreate the process-global OAuth state map. Delete the key here
	// so this test exercises the same disk recovery path instead of reusing in-memory state.
	oauthServerStates.Delete(statePath)
	restartedServer, err := NewServer(statePath, "")
	if err != nil {
		t.Fatal(err)
	}
	if !restartedServer.AuthenticateOAuthToken(exchangePayload.Token) {
		t.Fatal("OAuth session token did not survive relay restart")
	}

	authorizeCalls, tokenCalls, userinfoCalls := oauthTestIssuerCounts(issuerState)
	if authorizeCalls != 1 || tokenCalls != 1 || userinfoCalls != 1 {
		t.Fatalf("issuer calls authorize/token/userinfo=%d/%d/%d", authorizeCalls, tokenCalls, userinfoCalls)
	}
}

func TestOAuthUnconfiguredFallsBackToOwnerToken(t *testing.T) {
	oauthTestClearEnv(t)
	server, relayServer, _ := oauthTestNewRelay(t)
	client := oauthTestNoRedirectClient()

	if server.OAuthEnabled() {
		t.Fatal("OAuth enabled despite missing configuration")
	}
	if oauthTestAuthConfig(t, client, relayServer.URL) {
		t.Fatal("auth-config reports OAuth enabled despite missing configuration")
	}
	ownerReq := httptest.NewRequest(http.MethodGet, "/api/hosts", nil)
	ownerReq.Header.Set("Authorization", "Bearer "+server.BootstrapToken())
	if !server.ownerAuthorized(ownerReq) {
		t.Fatal("owner token fallback broke while OAuth is unconfigured")
	}
	oauthReq := httptest.NewRequest(http.MethodGet, "/api/hosts", nil)
	oauthReq.Header.Set("Authorization", "Bearer yh_oauth_invalid")
	if server.IsOAuthAuthorized(oauthReq) {
		t.Fatal("OAuth authorization accepted a token while unconfigured")
	}
	status, _ := oauthTestExchange(t, client, relayServer.URL, "anything")
	if status != http.StatusServiceUnavailable {
		t.Fatalf("unconfigured exchange status=%d", status)
	}
}

func TestOAuthCallbackBadStateRejected(t *testing.T) {
	issuerState, issuer := oauthTestNewIssuer(t, "community-sub", "community-user")
	_, relayServer, _ := oauthTestNewRelay(t)
	oauthTestSetEnv(t, issuer.URL, relayServer.URL, "", "true")
	client := oauthTestNoRedirectClient()

	location := oauthTestRedirectLocation(t, client, relayServer.URL+"/auth/yanhuo/callback?state=bad-state&code=bad-code")
	parsed, err := url.Parse(location)
	if err != nil {
		t.Fatal(err)
	}
	if got := parsed.Query().Get("oauth_error"); got != "invalid_state" {
		t.Fatalf("oauth_error=%q location=%q", got, location)
	}
	if strings.Contains(location, oauthTestClientSecret) || strings.Contains(location, oauthTestAccessToken) {
		t.Fatalf("bad-state redirect leaked secret material: %q", location)
	}
	_, tokenCalls, userinfoCalls := oauthTestIssuerCounts(issuerState)
	if tokenCalls != 0 || userinfoCalls != 0 {
		t.Fatalf("bad state reached issuer token/userinfo endpoints: %d/%d", tokenCalls, userinfoCalls)
	}
}

func TestOAuthCallbackUpstreamFailuresDoNotLeakSecrets(t *testing.T) {
	tests := []struct {
		name         string
		failToken    bool
		failUserinfo bool
		wantError    string
	}{
		{name: "token endpoint", failToken: true, wantError: "token_failed"},
		{name: "userinfo endpoint", failUserinfo: true, wantError: "userinfo_failed"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			issuerState, issuer := oauthTestNewIssuer(t, "community-sub", "community-user")
			server, relayServer, _ := oauthTestNewRelay(t)
			oauthTestSetEnv(t, issuer.URL, relayServer.URL, "", "true")
			oauthTestSetIssuerFailures(issuerState, tt.failToken, tt.failUserinfo)

			_, _, finalLocation := oauthTestRunLoginFlow(t, relayServer.URL)
			finalURL, err := url.Parse(finalLocation)
			if err != nil {
				t.Fatal(err)
			}
			if got := finalURL.Query().Get("oauth_error"); got != tt.wantError {
				t.Fatalf("oauth_error=%q want %q location=%q", got, tt.wantError, finalLocation)
			}
			if finalURL.Query().Get("oauth_ticket") != "" {
				t.Fatalf("failed upstream exchange still issued a ticket: %q", finalLocation)
			}
			for _, forbidden := range []string{oauthTestClientSecret, oauthTestAccessToken} {
				if strings.Contains(finalLocation, forbidden) {
					t.Fatalf("upstream failure redirect leaked %q in %q", forbidden, finalLocation)
				}
			}
			oauthState := oauthStateForServer(server)
			oauthState.mu.Lock()
			ticketCount := len(oauthState.tickets)
			oauthState.mu.Unlock()
			if ticketCount != 0 {
				t.Fatalf("failed upstream exchange left %d tickets behind", ticketCount)
			}
		})
	}
}

func TestOAuthLoopbackRedirect(t *testing.T) {
	_, issuer := oauthTestNewIssuer(t, "community-sub", "community-user")
	_, relayServer, _ := oauthTestNewRelay(t)
	oauthTestSetEnv(t, issuer.URL, relayServer.URL, "", "true")
	client := oauthTestNoRedirectClient()

	startURL := relayServer.URL + "/auth/yanhuo/start?redirect=" + url.QueryEscape("/done") + "&loopback=15000"
	authorizeLocation := oauthTestRedirectLocation(t, client, startURL)
	callbackLocation := oauthTestRedirectLocation(t, client, authorizeLocation)
	finalLocation := oauthTestRedirectLocation(t, client, callbackLocation)
	finalURL, err := url.Parse(finalLocation)
	if err != nil {
		t.Fatal(err)
	}
	if finalURL.Scheme != "http" || finalURL.Host != "127.0.0.1:15000" || finalURL.Path != "/oauth/callback" {
		t.Fatalf("bad loopback redirect: %q", finalLocation)
	}
	if finalURL.Query().Get("oauth_ticket") == "" {
		t.Fatalf("loopback redirect missing ticket: %q", finalLocation)
	}
}

func TestOAuthExchangeTicketExpiration(t *testing.T) {
	_, issuer := oauthTestNewIssuer(t, "community-sub", "community-user")
	server, relayServer, _ := oauthTestNewRelay(t)
	oauthTestSetEnv(t, issuer.URL, relayServer.URL, "", "true")
	client := oauthTestNoRedirectClient()

	now := time.Now()
	expiredTicket := "expired-test-ticket"
	oauthState := oauthStateForServer(server)
	oauthState.mu.Lock()
	oauthState.tickets[expiredTicket] = oauthLoginTicket{
		sub:       "community-sub",
		name:      "community-user",
		createdAt: now.Add(-2 * time.Minute),
		expiresAt: now.Add(-time.Second),
	}
	oauthState.mu.Unlock()

	status, body := oauthTestExchange(t, client, relayServer.URL, expiredTicket)
	if status != http.StatusUnauthorized {
		t.Fatalf("expired ticket status=%d body=%s", status, body)
	}
	oauthState.mu.Lock()
	_, stillPresent := oauthState.tickets[expiredTicket]
	oauthState.mu.Unlock()
	if stillPresent {
		t.Fatal("expired ticket remained in the ticket map after exchange")
	}
}

func TestOAuthAllowlistDeniesUnlistedSub(t *testing.T) {
	issuerState, issuer := oauthTestNewIssuer(t, "intruder-sub", "intruder")
	server, relayServer, _ := oauthTestNewRelay(t)
	oauthTestSetEnv(t, issuer.URL, relayServer.URL, "allowed-one, allowed-two", "false")

	_, _, finalLocation := oauthTestRunLoginFlow(t, relayServer.URL)
	finalURL, err := url.Parse(finalLocation)
	if err != nil {
		t.Fatal(err)
	}
	if got := finalURL.Query().Get("oauth_error"); got != "subject_not_allowed" {
		t.Fatalf("allowlisted denial oauth_error=%q location=%q", got, finalLocation)
	}
	if finalURL.Query().Get("oauth_ticket") != "" {
		t.Fatalf("unlisted subject received a ticket: %q", finalLocation)
	}
	if strings.Contains(finalLocation, oauthTestClientSecret) || strings.Contains(finalLocation, oauthTestAccessToken) {
		t.Fatalf("allowlist denial leaked secret material: %q", finalLocation)
	}
	authorizeCalls, tokenCalls, userinfoCalls := oauthTestIssuerCounts(issuerState)
	if authorizeCalls != 1 || tokenCalls != 1 || userinfoCalls != 1 {
		t.Fatalf("issuer calls authorize/token/userinfo=%d/%d/%d", authorizeCalls, tokenCalls, userinfoCalls)
	}

	oauthState := oauthStateForServer(server)
	oauthState.mu.Lock()
	ticketCount := len(oauthState.tickets)
	oauthState.mu.Unlock()
	if ticketCount != 0 {
		t.Fatalf("unlisted subject left %d tickets behind", ticketCount)
	}
}

func TestOAuthSessionRevalidatesIssuerAndAllowlist(t *testing.T) {
	_, issuer := oauthTestNewIssuer(t, "community-sub", "community-user")
	server, relayServer, _ := oauthTestNewRelay(t)
	oauthTestSetEnv(t, issuer.URL, relayServer.URL, "community-sub", "false")
	token := oauthTestMintSession(t, server, relayServer.URL, "community-sub", "community-user")

	if !server.AuthenticateOAuthToken(token) {
		t.Fatal("fresh session was rejected")
	}
	t.Setenv("YH_OAUTH_ALLOWED_SUBS", "somebody-else")
	if server.AuthenticateOAuthToken(token) {
		t.Fatal("session remained valid after its sub was removed from the allowlist")
	}
	t.Setenv("YH_OAUTH_ALLOWED_SUBS", "community-sub")
	if !server.AuthenticateOAuthToken(token) {
		t.Fatal("session was not restored after its sub returned to the allowlist")
	}
	t.Setenv("YH_OAUTH_ISSUER", "http://127.0.0.1:9")
	if server.AuthenticateOAuthToken(token) {
		t.Fatal("session remained valid after the issuer binding changed")
	}
}

func TestOAuthSafeRedirectRejectsOpenRedirects(t *testing.T) {
	valid := oauthSafeRedirect("/done?x=1#frag")
	if valid != "/done?x=1#frag" {
		t.Fatalf("safe relative redirect rewritten to %q", valid)
	}
	for _, raw := range []string{
		"//evil.example/path",
		`/\\evil.example\path`,
		"/%2f%2fevil.example/path",
		"/%5c%5cevil.example/path",
		"https://evil.example/path",
	} {
		if got := oauthSafeRedirect(raw); got != "/" {
			t.Fatalf("unsafe redirect %q became %q", raw, got)
		}
	}
}

func TestOAuthSubjectAuthorizationModes(t *testing.T) {
	cfg := oauthConfig{allowedSubs: map[string]struct{}{"allowed-sub": {}}}
	if !oauthSubjectAllowed(cfg, "allowed-sub") {
		t.Fatal("allowlisted sub was rejected")
	}
	if oauthSubjectAllowed(cfg, "other-sub") {
		t.Fatal("unlisted sub was accepted without YH_OAUTH_ALLOW_ALL=true")
	}
	if oauthSubjectAllowed(cfg, " allowed-sub") {
		t.Fatal("sub comparison was not exact; whitespace must not canonicalize identities")
	}
	if oauthSubjectAllowed(cfg, "") {
		t.Fatal("empty sub was accepted")
	}
	openCfg := oauthConfig{allowAll: true, allowedSubs: map[string]struct{}{}}
	if !oauthSubjectAllowed(openCfg, "other-sub") {
		t.Fatal("explicit allow-all mode did not accept an authenticated community sub")
	}
	if !oauthValidSubject("community-sub") {
		t.Fatal("ordinary ASCII sub rejected")
	}
	for _, invalid := range []string{"", "bad\nsub", "bad\tsub", "社区sub", strings.Repeat("x", 256)} {
		if oauthValidSubject(invalid) {
			t.Fatalf("invalid sub %q accepted", invalid)
		}
	}
}
