package control

import (
	"context"
	"path/filepath"
	"testing"
)

func TestGithubTokenEncryptionRoundTrip(t *testing.T) {
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 1)
	}
	encrypted, err := encryptGithubToken(key, "secret-token")
	if err != nil {
		t.Fatal(err)
	}
	if encrypted == "secret-token" {
		t.Fatal("token was not encrypted")
	}
	decrypted, err := decryptGithubToken(key, encrypted)
	if err != nil {
		t.Fatal(err)
	}
	if decrypted != "secret-token" {
		t.Fatalf("got %q", decrypted)
	}
	if _, err := decryptGithubToken([]byte("wrong-key-wrong-key-wrong-key-32"), encrypted); err == nil {
		t.Fatal("decrypt with wrong key succeeded")
	}
}

func TestGithubDisconnectTombstoneBlocksAutomaticRediscovery(t *testing.T) {
	ctx := t.Context()
	store, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	server := NewServerWithRelayURL(store, nil, "test", "http://127.0.0.1:4881", "")
	originalReject := githubCredentialReject
	githubCredentialReject = func(context.Context) {}
	defer func() { githubCredentialReject = originalReject }()
	userID := "user-disconnect-test"
	server.githubDiscoveryCache = map[string]githubDiscoveryCacheEntry{
		userID: {Identity: &githubIdentity{Login: "cached", Token: "cached-token"}},
	}
	if _, err := server.githubUserDisconnect(ctx, &Session{UserID: userID}); err != nil {
		t.Fatal(err)
	}
	server.githubMu.Lock()
	_, cached := server.githubDiscoveryCache[userID]
	server.githubMu.Unlock()
	if cached {
		t.Fatal("disconnect left discovery cache intact")
	}
	t.Setenv("GH_TOKEN", "fake-token-that-must-not-be-validated")
	identity, err := server.resolveGithubIdentity(ctx, userID)
	if err != nil {
		t.Fatal(err)
	}
	if identity != nil {
		t.Fatalf("tombstoned user was rediscovered as %q", identity.Login)
	}
}
