package control

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type communityTransport func(*http.Request) (*http.Response, error)

func (f communityTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func communityCall(s *Server, path, body string, cookie *http.Cookie) *httptest.ResponseRecorder {
	method := "GET"
	if body != "" {
		method = "POST"
	}
	req := httptest.NewRequest(method, "http://127.0.0.1:4881"+path, strings.NewReader(body))
	req.RemoteAddr = "127.0.0.1:55776"
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	return rec
}

func TestCommunityDesktopStartUsesConfiguredPublicURL(t *testing.T) {
	store, err := OpenAuthStore(context.Background(), filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	s := NewServer(store, testRSAKey(t), "test", "https://cloud.yanhuo.test")
	proof := communityRandom()
	req := httptest.NewRequest(http.MethodGet, "https://cloud.yanhuo.test/api/auth/desktop/connect?provider=yanhuo&protocol=yanhuoremote&state="+communityChallenge(proof), nil)
	req.RemoteAddr = "203.0.113.10:50100"
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != 302 {
		t.Fatalf("desktop start through public cloud host status=%d", rec.Code)
	}
	location, err := url.Parse(rec.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	if got := location.Query().Get("redirect_uri"); got != "https://cloud.yanhuo.test"+communityCallbackPath {
		t.Fatalf("redirect_uri=%q", got)
	}
}

func TestCommunityDesktopLogin(t *testing.T) {
	ctx := context.Background()
	store, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	s := NewServer(store, testRSAKey(t), "test", "http://127.0.0.1:4881")
	admin, err := store.DefaultUser(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var originalID, orgID, pkce string
	s.community.transport = communityTransport(func(req *http.Request) (*http.Response, error) {
		var body string
		switch req.URL.String() {
		case communityIssuer + "/api/oauth/token":
			if err := req.ParseForm(); err != nil {
				t.Fatal(err)
			}
			if req.Method != "POST" || req.Form.Get("code") != "test-code" || req.Form.Get("redirect_uri") != communityRedirect || req.Form.Has("client_secret") || req.Form.Get("client_id") != communityClientID || communityChallenge(req.Form.Get("code_verifier")) != pkce {
				t.Fatal("invalid token exchange")
			}
			body = `{"access_token":"test-access"}`
		case communityIssuer + "/api/oauth/userinfo":
			if req.Header.Get("Authorization") != "Bearer test-access" {
				t.Fatal("missing access token")
			}
			body = `{"sub":"community-123","preferred_username":"Local Admin","email":"admin@local.test"}`
		default:
			t.Fatal("unexpected destination")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
	})
	for i := 0; i < 2; i++ {
		proof := communityRandom()
		challenge := communityChallenge(proof)
		start := communityCall(s, "/api/auth/desktop/connect?provider=yanhuo&protocol=paradev&state="+challenge, "", nil)
		if start.Code != 302 || start.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("start status %d", start.Code)
		}
		authURL, err := url.Parse(start.Header().Get("Location"))
		if err != nil {
			t.Fatal(err)
		}
		q := authURL.Query()
		pkce = q.Get("code_challenge")
		if authURL.Scheme != "https" || authURL.Host != "yanhuo888.top" || authURL.Path != "/oauth/authorize" || q.Get("client_id") != communityClientID || q.Get("redirect_uri") != communityRedirect || q.Get("state") == challenge || q.Get("code_challenge_method") != "S256" || len(pkce) != 43 {
			t.Fatal("incorrect community redirect")
		}
		cookie := start.Result().Cookies()[0]
		path := communityCallbackPath + "?code=test-code&state=" + q.Get("state")
		if got := communityCall(s, path, "", nil); got.Code != 400 {
			t.Fatal("missing browser binding accepted")
		}
		callback := communityCall(s, path, "", cookie)
		if callback.Code != 302 {
			t.Fatalf("callback status %d", callback.Code)
		}
		if got := communityCall(s, path, "", cookie); got.Code != 400 {
			t.Fatal("reused callback")
		}
		target, err := url.Parse(callback.Header().Get("Location"))
		if err != nil {
			t.Fatal(err)
		}
		if target.Scheme != "paradev" || target.Host != "auth" || target.Path != "/callback" || target.Query().Get("state") != challenge || target.Query().Has("token") || target.Query().Has("expiresAt") {
			t.Fatal("invalid deep link")
		}
		exchange := func(v string) *httptest.ResponseRecorder {
			return communityCall(s, "/api/auth/desktop/yanhuo/exchange", fmt.Sprintf(`{"ticket":%q,"verifier":%q}`, target.Query().Get("ticket"), v), nil)
		}
		if exchange(communityRandom()).Code != 401 {
			t.Fatal("accepted invalid desktop proof")
		}
		res := exchange(proof)
		if res.Code != 200 || exchange(proof).Code != 401 {
			t.Fatal("ticket must be redeemable exactly once")
		}
		var auth struct {
			Token     string
			ExpiresAt time.Time
		}
		if err := json.Unmarshal(res.Body.Bytes(), &auth); err != nil || !auth.ExpiresAt.After(time.Now()) {
			t.Fatal("missing session")
		}
		session, err := store.SessionByToken(ctx, auth.Token)
		if err != nil || session.UserID == admin.ID || session.ActiveOrganizationID == "" {
			t.Fatal("expected isolated user and org")
		}
		if i == 0 {
			originalID, orgID = session.UserID, session.ActiveOrganizationID
		} else if session.UserID != originalID || session.ActiveOrganizationID != orgID {
			t.Fatal("returning account changed")
		}
	}
}

func TestCommunityDesktopRestrictions(t *testing.T) {
	s := NewServer(nil, nil, "test", "http://127.0.0.1:4881")
	proof := communityRandom()
	start := "/api/auth/desktop/connect?provider=yanhuo&protocol=paradev&state=" + communityChallenge(proof)
	for _, bad := range []string{strings.Replace(start, "paradev", "javascript", 1), strings.Replace(start, "yanhuo", "other", 1), start + "x"} {
		if communityCall(s, bad, "", nil).Code != 400 {
			t.Fatal("invalid request accepted")
		}
	}
	for _, scenario := range []string{"expired", "denied", "failed"} {
		rec := communityCall(s, start, "", nil)
		loc, _ := url.Parse(rec.Header().Get("Location"))
		state := loc.Query().Get("state")
		cookie := rec.Result().Cookies()[0]
		path := communityCallbackPath + "?state=" + state + "&code=test"
		status := 400
		switch scenario {
		case "expired":
			s.community.pending[state] = communityAttempt{browser: cookie.Value, expires: time.Now().Add(-time.Second)}
		case "denied":
			path += "&error=access_denied"
		case "failed":
			status = 502
			s.community.transport = communityTransport(func(*http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: 401, Body: io.NopCloser(strings.NewReader("upstream message"))}, nil
			})
		}
		result := communityCall(s, path, "", cookie)
		if result.Code != status || result.Header().Get("Location") != "" || strings.Contains(result.Body.String(), "upstream message") {
			t.Errorf("%s: %d", scenario, result.Code)
		}
	}
	s.community.tickets = map[string]communityTicket{"expired": {challenge: communityChallenge(proof), expires: time.Now().Add(-time.Second)}}
	res := communityCall(s, "/api/auth/desktop/yanhuo/exchange", fmt.Sprintf(`{"ticket":"expired","verifier":%q}`, proof), nil)
	if res.Code != 401 {
		t.Fatal("expired ticket accepted")
	}
}
