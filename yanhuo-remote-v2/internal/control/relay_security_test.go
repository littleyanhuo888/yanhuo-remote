package control

import (
	"net/http/httptest"
	"testing"
)

func TestRelayRequestHeadersDoNotForwardCloudCredentials(t *testing.T) {
	req := httptest.NewRequest("POST", "http://control.test/hosts/org.machine/chat-v3/trpc/listSessions", nil)
	req.Header.Set("Authorization", "Bearer cloud-session-token")
	req.Header.Set("Cookie", "yh_token=cloud-session-token")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-TRPC-Source", "test")
	headers := relayRequestHeaders(req, "user-1")
	for _, key := range []string{"authorization", "cookie", "proxy-authorization", "host", "content-length", "connection", "upgrade"} {
		if _, exists := headers[key]; exists {
			t.Fatalf("sensitive/hop-by-hop header %q forwarded", key)
		}
	}
	if headers["x-superset-user-id"] != "user-1" || headers["x-trpc-source"] != "test" {
		t.Fatalf("expected headers missing: %#v", headers)
	}
}
