package control

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func newTestControlServer(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	dir := t.TempDir()
	auth, err := OpenAuthStore(context.Background(), filepath.Join(dir, "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	server := NewServer(auth, key, "test-key", "http://control.test")
	httpServer := httptest.NewServer(server.Handler())
	t.Cleanup(func() {
		httpServer.Close()
		auth.Close()
	})
	user, err := auth.DefaultUser(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	sess, err := auth.CreateSession(context.Background(), user.ID, "127.0.0.1", "go-test")
	if err != nil {
		t.Fatal(err)
	}
	return httpServer, sess.Token
}

func TestTRPCBatchLinkResponse(t *testing.T) {
	server, token := newTestControlServer(t)
	req, err := http.NewRequest(http.MethodGet, server.URL+"/api/trpc/organization.list,user.me,channel.list?batch=1", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("status=%d", res.StatusCode)
	}
	var rows []struct {
		Result struct {
			Data struct {
				JSON json.RawMessage `json:"json"`
				Meta struct {
					Values map[string][]string `json:"values"`
				} `json:"meta"`
			} `json:"data"`
		} `json:"result"`
	}
	if err := json.NewDecoder(res.Body).Decode(&rows); err != nil {
		t.Fatal(err)
	}
	if len(rows) != 3 {
		t.Fatalf("len(rows)=%d", len(rows))
	}
	var orgs []map[string]any
	if err := json.Unmarshal(rows[0].Result.Data.JSON, &orgs); err != nil || len(orgs) != 1 {
		t.Fatalf("orgs=%v err=%v", orgs, err)
	}
	if rows[1].Result.Data.Meta.Values["createdAt"][0] != "Date" {
		t.Fatalf("user.me Date meta missing: %#v", rows[1].Result.Data.Meta.Values)
	}
	var channels []any
	if err := json.Unmarshal(rows[2].Result.Data.JSON, &channels); err != nil || len(channels) != 0 {
		t.Fatalf("channels=%v err=%v", channels, err)
	}
}

func TestTRPCBatchStreamResponse(t *testing.T) {
	server, token := newTestControlServer(t)
	req, err := http.NewRequest(http.MethodGet, server.URL+"/api/trpc/organization.list,user.me,channel.list?batch=1", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("trpc-accept", "application/jsonl")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("status=%d", res.StatusCode)
	}
	var lines []map[string]json.RawMessage
	decoder := json.NewDecoder(res.Body)
	for decoder.More() {
		var line map[string]json.RawMessage
		if err := decoder.Decode(&line); err != nil {
			t.Fatal(err)
		}
		lines = append(lines, line)
	}
	if len(lines) != 10 {
		t.Fatalf("stream lines=%d", len(lines))
	}
	var head map[string]json.RawMessage
	if err := json.Unmarshal(lines[0]["json"], &head); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"0", "1", "2"} {
		if head[key] == nil {
			t.Fatalf("head missing operation %s", key)
		}
	}
	foundDateMeta := false
	for _, line := range lines {
		var meta struct {
			Values map[string][]string `json:"values"`
		}
		if len(line["meta"]) > 0 {
			_ = json.Unmarshal(line["meta"], &meta)
		}
		if kinds := meta.Values["2.0.0.createdAt"]; len(kinds) > 0 && kinds[0] == "Date" {
			foundDateMeta = true
		}
	}
	if !foundDateMeta {
		t.Fatalf("stream Date meta missing")
	}
}

func TestParseTRPCInputsAlignsBatchIndexes(t *testing.T) {
	body := `{"0":{"json":{"organizationId":"org-a"}},"2":{"json":{"organizationId":"org-c"}},"1":{"json":{"organizationId":"org-b"}}}`
	req := httptest.NewRequest(http.MethodPost, "/api/trpc/a,b,c?batch=1", strings.NewReader(body))
	inputs, err := parseTRPCInputs(req, 3)
	if err != nil {
		t.Fatal(err)
	}
	for i, want := range []string{"org-a", "org-b", "org-c"} {
		var input struct {
			OrganizationID string `json:"organizationId"`
		}
		if err := json.Unmarshal(inputs[i], &input); err != nil {
			t.Fatal(err)
		}
		if input.OrganizationID != want {
			t.Fatalf("input[%d]=%q want %q", i, input.OrganizationID, want)
		}
	}
}

func TestControlJWTAuthenticatesHostEnsureAndList(t *testing.T) {
	server, opaqueToken := newTestControlServer(t)

	sessionReq, err := http.NewRequest(http.MethodGet, server.URL+"/api/auth/get-session", nil)
	if err != nil {
		t.Fatal(err)
	}
	sessionReq.Header.Set("Authorization", "Bearer "+opaqueToken)
	sessionRes, err := http.DefaultClient.Do(sessionReq)
	if err != nil {
		t.Fatal(err)
	}
	defer sessionRes.Body.Close()
	var sessionBody struct {
		Session struct {
			ActiveOrganizationID string `json:"activeOrganizationId"`
		} `json:"session"`
	}
	if err := json.NewDecoder(sessionRes.Body).Decode(&sessionBody); err != nil {
		t.Fatal(err)
	}
	organizationID := sessionBody.Session.ActiveOrganizationID
	if organizationID == "" {
		t.Fatal("missing active organization")
	}

	tokenReq, err := http.NewRequest(http.MethodGet, server.URL+"/api/auth/token", nil)
	if err != nil {
		t.Fatal(err)
	}
	tokenReq.Header.Set("Authorization", "Bearer "+opaqueToken)
	tokenRes, err := http.DefaultClient.Do(tokenReq)
	if err != nil {
		t.Fatal(err)
	}
	defer tokenRes.Body.Close()
	var tokenBody struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(tokenRes.Body).Decode(&tokenBody); err != nil {
		t.Fatal(err)
	}
	if strings.Count(tokenBody.Token, ".") != 2 {
		t.Fatalf("token is not a jwt: %q", tokenBody.Token)
	}

	postBatch := func(procedure string, input map[string]any) []map[string]any {
		t.Helper()
		payload, err := json.Marshal(map[string]any{
			"0": map[string]any{"json": input},
		})
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequest(http.MethodPost, server.URL+"/api/trpc/"+procedure+"?batch=1", bytes.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+tokenBody.Token)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("x-superset-organization-id", organizationID)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatalf("%s status=%d", procedure, res.StatusCode)
		}
		var envelopes []map[string]any
		if err := json.NewDecoder(res.Body).Decode(&envelopes); err != nil {
			t.Fatal(err)
		}
		if len(envelopes) != 1 {
			t.Fatalf("%s envelopes=%d", procedure, len(envelopes))
		}
		if errValue, ok := envelopes[0]["error"]; ok {
			t.Fatalf("%s error=%v", procedure, errValue)
		}
		return envelopes
	}

	ensureEnvelopes := postBatch("host.ensure", map[string]any{
		"organizationId": organizationID,
		"machineId":      "machine-test",
		"name":           "Machine Test",
		"version":        "0.1.0",
		"platform":       "windows-amd64",
		"installSource":  "desktop",
	})
	ensureResult := ensureEnvelopes[0]["result"].(map[string]any)["data"].(map[string]any)["json"].(map[string]any)
	if ensureResult["machineId"] != "machine-test" || ensureResult["organizationId"] != organizationID {
		t.Fatalf("unexpected host.ensure result: %#v", ensureResult)
	}

	listEnvelopes := postBatch("host.list", map[string]any{"organizationId": organizationID})
	listResult := listEnvelopes[0]["result"].(map[string]any)["data"].(map[string]any)["json"].([]any)
	if len(listResult) != 1 {
		t.Fatalf("host.list len=%d", len(listResult))
	}
	host := listResult[0].(map[string]any)
	if host["id"] != "machine-test" || host["version"] != "0.1.0" || host["installSource"] != "desktop" {
		t.Fatalf("unexpected host.list row: %#v", host)
	}
}

func TestTRPCBatchUnauthorizedReturnsArray(t *testing.T) {
	server, _ := newTestControlServer(t)
	req, err := http.NewRequest(http.MethodGet, server.URL+"/api/trpc/user.me,organization.list?batch=1", nil)
	if err != nil {
		t.Fatal(err)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 401 {
		t.Fatalf("status=%d", res.StatusCode)
	}
	var envelopes []struct {
		Error struct {
			JSON struct {
				Data struct {
					Code       string `json:"code"`
					HTTPStatus int    `json:"httpStatus"`
				} `json:"data"`
			} `json:"json"`
		} `json:"error"`
	}
	if err := json.NewDecoder(res.Body).Decode(&envelopes); err != nil {
		t.Fatal(err)
	}
	if len(envelopes) != 2 {
		t.Fatalf("len(envelopes)=%d", len(envelopes))
	}
	for i, envelope := range envelopes {
		if envelope.Error.JSON.Data.Code != "UNAUTHORIZED" || envelope.Error.JSON.Data.HTTPStatus != 401 {
			t.Fatalf("envelope[%d]=%#v", i, envelope)
		}
	}
}

func TestHostEnsureRejectsInvalidOrganizationID(t *testing.T) {
	server, token := newTestControlServer(t)
	payload := []byte(`{"0":{"json":{"organizationId":"mock-org-id","machineId":"machine","name":"Machine"}}}`)
	req, err := http.NewRequest(http.MethodPost, server.URL+"/api/trpc/host.ensure?batch=1", bytes.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("status=%d", res.StatusCode)
	}
	var envelopes []map[string]any
	if err := json.NewDecoder(res.Body).Decode(&envelopes); err != nil {
		t.Fatal(err)
	}
	errorText := fmt.Sprint(envelopes[0]["error"])
	if !strings.Contains(errorText, "BAD_REQUEST") {
		t.Fatalf("error=%s", errorText)
	}
}
