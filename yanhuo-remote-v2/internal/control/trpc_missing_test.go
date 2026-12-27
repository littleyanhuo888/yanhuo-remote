package control

import (
	"net/http/httptest"
	"testing"
)

func TestUnknownDesktopProcedure(t *testing.T) {
	_, err := (&Server{}).dispatchTRPC(httptest.NewRequest("GET", "/", nil), "example.unknown", nil, nil, nil)
	code, message, status := trpcErrorDetails(err)
	if code != "NOT_IMPLEMENTED" || status != 501 || message != `No procedure found on path "example.unknown"` {
		t.Fatal(code, message, status)
	}
}
