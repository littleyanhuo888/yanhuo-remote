package control

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestLocalIssuerEquivalentAllowsLoopbackLANAliases(t *testing.T) {
	for _, pair := range [][2]string{
		{"http://127.0.0.1:4881", "http://192.168.1.20:4881"},
		{"http://localhost:4881", "http://10.0.0.8:4881"},
		{"http://127.0.0.1:4881/", "http://127.0.0.1:4881"},
	} {
		if !localIssuerEquivalent(pair[0], pair[1]) {
			t.Fatalf("expected equivalent issuers: %q vs %q", pair[0], pair[1])
		}
	}
	for _, pair := range [][2]string{
		{"http://127.0.0.1:4881", "http://192.168.1.20:4882"},
		{"http://127.0.0.1:4881", "https://192.168.1.20:4881"},
		{"http://127.0.0.1:4881", "http://example.com:4881"},
	} {
		if localIssuerEquivalent(pair[0], pair[1]) {
			t.Fatalf("expected distinct issuers: %q vs %q", pair[0], pair[1])
		}
	}
}

func TestRelayEndpointUsesConfiguredRelayURL(t *testing.T) {
	dir := t.TempDir()
	auth, err := OpenAuthStore(context.Background(), filepath.Join(dir, "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer auth.Close()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	server := NewServerWithRelayURL(auth, key, "test-key", "http://control.test", "https://relay.example.com")
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	user, err := auth.DefaultUser(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	sess, err := auth.CreateSession(context.Background(), user.ID, "127.0.0.1", "go-test")
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodGet, httpServer.URL+"/api/trpc/host.relayEndpoint?batch=1", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+sess.Token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != 200 {
		t.Fatalf("status=%d body=%s", res.StatusCode, body)
	}
	if !strings.Contains(string(body), "https://relay.example.com") {
		t.Fatalf("configured relay URL missing: %s", body)
	}
}
