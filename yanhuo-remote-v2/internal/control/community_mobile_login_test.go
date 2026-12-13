package control

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
)

func mobileCommunityCall(s *Server, method, target, body, contentType string, cookie *http.Cookie) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	req.RemoteAddr = "203.0.113.20:47822"
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	return rec
}

func TestCommunityMobileLoginPKCEConfidentialClientAndOneTimeTicket(t *testing.T) {
	ctx := context.Background()
	store, err := OpenAuthStoreWithOptions(ctx, filepath.Join(t.TempDir(), "control.db"), AuthStoreOptions{EnsureLocalIdentity: false})
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	publicURL := "https://cloud.yanhuo.test"
	s := NewServerWithOptions(store, testRSAKey(t), "test-key", publicURL, "", ServerOptions{Mode: ServerModeCloud})
	s.community.issuer = "https://community.example"
	s.community.clientID = "mobile-client"
	s.community.clientSecret = "server-only-secret"

	var pkce string
	s.community.transport = communityTransport(func(req *http.Request) (*http.Response, error) {
		var body string
		switch req.URL.String() {
		case "https://community.example/api/oauth/token":
			if err := req.ParseForm(); err != nil {
				t.Fatal(err)
			}
			if req.Method != http.MethodPost || req.Form.Get("code") != "mobile-code" || req.Form.Get("client_id") != "mobile-client" || req.Form.Get("client_secret") != "server-only-secret" || req.Form.Get("redirect_uri") != publicURL+communityMobileCallbackPath || communityChallenge(req.Form.Get("code_verifier")) != pkce {
				t.Fatal("invalid mobile token exchange")
			}
			body = `{"access_token":"mobile-access"}`
		case "https://community.example/api/oauth/userinfo":
			if req.Header.Get("Authorization") != "Bearer mobile-access" {
				t.Fatal("missing access token")
			}
			body = `{"sub":"mobile-community-1","preferred_username":"手机用户"}`
		default:
			t.Fatal("unexpected destination: " + req.URL.String())
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
	})

	start := mobileCommunityCall(s, http.MethodGet, publicURL+communityMobileStartPath, "", "", nil)
	if start.Code != 302 || start.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("start status=%d", start.Code)
	}
	authURL, err := url.Parse(start.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	q := authURL.Query()
	pkce = q.Get("code_challenge")
	if authURL.Scheme != "https" || authURL.Host != "community.example" || authURL.Path != "/oauth/authorize" || q.Get("client_id") != "mobile-client" || q.Get("redirect_uri") != publicURL+communityMobileCallbackPath || q.Get("code_challenge_method") != "S256" || len(pkce) != 43 {
		t.Fatalf("incorrect authorize redirect: %s", authURL)
	}
	if q.Has("client_secret") || strings.Contains(authURL.String(), "server-only-secret") {
		t.Fatal("client secret leaked into authorize redirect")
	}
	cookies := start.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].HttpOnly || !cookies[0].Secure {
		t.Fatalf("missing secure browser-binding cookie: %#v", cookies)
	}
	cookie := cookies[0]
	callbackPath := communityMobileCallbackPath + "?code=mobile-code&state=" + q.Get("state")
	if got := mobileCommunityCall(s, http.MethodGet, publicURL+callbackPath, "", "", nil); got.Code != 302 || !strings.Contains(got.Header().Get("Location"), "oauth_error=oauth_expired") {
		t.Fatalf("missing browser binding accepted: status=%d location=%q", got.Code, got.Header().Get("Location"))
	}
	callback := mobileCommunityCall(s, http.MethodGet, publicURL+callbackPath, "", "", cookie)
	if callback.Code != 302 {
		t.Fatalf("callback status=%d body=%s", callback.Code, callback.Body.String())
	}
	location := callback.Header().Get("Location")
	target, err := url.Parse(location)
	if err != nil {
		t.Fatal(err)
	}
	if target.Path != "/" || target.Query().Get("oauth_ticket") == "" || strings.Contains(location, "mobile-access") || strings.Contains(location, "server-only-secret") {
		t.Fatalf("unsafe callback redirect: %q", location)
	}
	if got := mobileCommunityCall(s, http.MethodGet, publicURL+callbackPath, "", "", cookie); !strings.Contains(got.Header().Get("Location"), "oauth_error=oauth_expired") {
		t.Fatal("callback state was reusable")
	}

	ticket := target.Query().Get("oauth_ticket")
	bad := mobileCommunityCall(s, http.MethodPost, publicURL+"/api/auth/mobile/yanhuo/exchange", `{"ticket":`+strconvQuote(ticket)+`}`, "", nil)
	if bad.Code != 400 {
		t.Fatalf("exchange without JSON content-type status=%d", bad.Code)
	}
	exchangeBody := `{"ticket":` + strconvQuote(ticket) + `}`
	exchange := mobileCommunityCall(s, http.MethodPost, publicURL+"/api/auth/mobile/yanhuo/exchange", exchangeBody, "application/json", nil)
	if exchange.Code != 200 {
		t.Fatalf("exchange status=%d body=%s", exchange.Code, exchange.Body.String())
	}
	var payload struct {
		SessionToken    string          `json:"sessionToken"`
		ControlToken    string          `json:"controlToken"`
		OrganizationID  string          `json:"organizationId"`
		OrganizationIDs []string        `json:"organizationIds"`
		User            json.RawMessage `json:"user"`
	}
	if err := json.Unmarshal(exchange.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.SessionToken == "" || strings.Count(payload.ControlToken, ".") != 2 || payload.OrganizationID == "" || len(payload.OrganizationIDs) == 0 || len(payload.User) == 0 {
		t.Fatalf("incomplete exchange payload: %s", exchange.Body.String())
	}
	if strings.Contains(exchange.Body.String(), ticket) || strings.Contains(exchange.Body.String(), "server-only-secret") || strings.Contains(exchange.Body.String(), "mobile-access") {
		t.Fatal("exchange response leaked oauth material")
	}
	var sessionCookie *http.Cookie
	for _, candidate := range exchange.Result().Cookies() {
		if candidate.Name == "yh_token" {
			sessionCookie = candidate
		}
	}
	if sessionCookie == nil || sessionCookie.Value != payload.SessionToken || !sessionCookie.HttpOnly || !sessionCookie.Secure || sessionCookie.SameSite != http.SameSiteNoneMode {
		t.Fatalf("missing secure websocket session cookie: %#v", sessionCookie)
	}
	sess, err := store.SessionByToken(ctx, payload.SessionToken)
	if err != nil || sess.OrganizationIDs[0] != payload.OrganizationID {
		t.Fatalf("session does not match response: %#v err=%v", sess, err)
	}
	replay := mobileCommunityCall(s, http.MethodPost, publicURL+"/api/auth/mobile/yanhuo/exchange", exchangeBody, "application/json", nil)
	if replay.Code != 401 {
		t.Fatalf("ticket replay status=%d", replay.Code)
	}
}

func strconvQuote(value string) string {
	data, _ := json.Marshal(value)
	return string(data)
}

func TestCommunityMobileOAuthErrorRedirectsAreStable(t *testing.T) {
	s := NewServerWithOptions(nil, testRSAKey(t), "test-key", "https://cloud.yanhuo.test", "", ServerOptions{Mode: ServerModeCloud})
	start := mobileCommunityCall(s, http.MethodGet, "https://cloud.yanhuo.test"+communityMobileStartPath, "", "", nil)
	if start.Code != 302 {
		t.Fatalf("start status=%d", start.Code)
	}
	authURL, err := url.Parse(start.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	cookie := start.Result().Cookies()[0]
	callbackPath := communityMobileCallbackPath + "?error=access_denied&state=" + authURL.Query().Get("state")
	callback := mobileCommunityCall(s, http.MethodGet, "https://cloud.yanhuo.test"+callbackPath, "", "", cookie)
	if callback.Code != 302 || callback.Header().Get("Location") != "/?oauth_error=oauth_cancelled" {
		t.Fatalf("cancel redirect=%q status=%d", callback.Header().Get("Location"), callback.Code)
	}
}
