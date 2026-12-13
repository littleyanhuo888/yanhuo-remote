package relay_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"yanhuo-remote-v2/internal/protocol"
	"yanhuo-remote-v2/internal/relay"
	"yanhuo-remote-v2/internal/tunnel"
)

func postJSON(t *testing.T, client *http.Client, url, token string, body any) (int, []byte) {
	t.Helper()
	data, _ := json.Marshal(body)
	req, _ := http.NewRequest(http.MethodPost, url, bytes.NewReader(data))
	req.Header.Set("content-type", "application/json")
	if token != "" {
		req.Header.Set("authorization", "Bearer "+token)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	buf := new(bytes.Buffer)
	_, _ = buf.ReadFrom(resp.Body)
	return resp.StatusCode, buf.Bytes()
}

func TestPairTunnelRPCAndPairRateLimit(t *testing.T) {
	server, err := relay.NewServer(filepath.Join(t.TempDir(), "relay.json"), "")
	if err != nil {
		t.Fatal(err)
	}
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	owner := server.BootstrapToken()
	status, body := postJSON(t, httpServer.Client(), httpServer.URL+"/api/pairing-codes", owner, nil)
	if status != http.StatusOK {
		t.Fatalf("pairing code status %d %s", status, body)
	}
	var pairCode protocol.PairingCode
	_ = json.Unmarshal(body, &pairCode)
	status, body = postJSON(t, httpServer.Client(), httpServer.URL+"/api/pair", "", protocol.PairRequest{Code: pairCode.Code, Name: "test-host"})
	if status != http.StatusOK {
		t.Fatalf("pair status %d %s", status, body)
	}
	var creds protocol.HostCredentials
	_ = json.Unmarshal(body, &creds)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	client := &tunnel.Client{RelayURL: httpServer.URL, DeviceToken: creds.DeviceToken, Handler: func(ctx context.Context, req protocol.RPCRequest) protocol.RPCResponse {
		result, _ := json.Marshal(map[string]string{"echo": req.Method})
		return protocol.RPCResponse{ID: req.ID, Result: result}
	}}
	go func() { _ = client.Run(ctx) }()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		req, _ := http.NewRequest(http.MethodGet, httpServer.URL+"/api/hosts", nil)
		req.Header.Set("authorization", "Bearer "+owner)
		resp, err := httpServer.Client().Do(req)
		if err == nil {
			var hosts []protocol.HostSummary
			_ = json.NewDecoder(resp.Body).Decode(&hosts)
			resp.Body.Close()
			if len(hosts) == 1 && hosts[0].Online {
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	rpcBody, _ := json.Marshal(protocol.RPCRequest{ID: "r1", Kind: protocol.StreamKindRPC, Method: "host.info"})
	status, body = postJSON(t, httpServer.Client(), httpServer.URL+"/api/hosts/"+creds.HostID+"/rpc", owner, json.RawMessage(rpcBody))
	if status != http.StatusOK {
		t.Fatalf("rpc status %d %s", status, body)
	}
	var rpcResp protocol.RPCResponse
	_ = json.Unmarshal(body, &rpcResp)
	if rpcResp.Error != nil || !bytes.Contains(rpcResp.Result, []byte("host.info")) {
		t.Fatalf("bad rpc response %s", body)
	}

	// Disconnect and reconnect with the same device token; the relay must replace
	// the old tunnel outside its mutex and continue serving owner RPCs.
	cancel()
	time.Sleep(50 * time.Millisecond)
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()
	client.RelayURL = httpServer.URL
	go func() { _ = client.Run(ctx2) }()
	deadline = time.Now().Add(3 * time.Second)
	reconnected := false
	for time.Now().Before(deadline) {
		status, body = postJSON(t, httpServer.Client(), httpServer.URL+"/api/hosts/"+creds.HostID+"/rpc", owner, json.RawMessage(rpcBody))
		if status == http.StatusOK {
			reconnected = true
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if !reconnected {
		t.Fatalf("host did not serve RPC after reconnect: status %d body %s", status, body)
	}

	// Five bad pairing attempts from one client trigger the anti-bruteforce 429.
	for range 5 {
		_, _ = postJSON(t, httpServer.Client(), httpServer.URL+"/api/pair", "", protocol.PairRequest{Code: "bad", Name: "x"})
	}
	status, _ = postJSON(t, httpServer.Client(), httpServer.URL+"/api/pair", "", protocol.PairRequest{Code: "bad", Name: "x"})
	if status != http.StatusTooManyRequests {
		t.Fatalf("expected 429 after failures, got %d", status)
	}
}

// TestReplacedTunnelStopsReconnecting is the P1-5 regression test: when a
// second hostd connects with the same device token, the first connection is
// closed with 4409 and its Run loop must exit instead of kicking the newer
// connection off in an endless mutual-eviction loop.
func TestReplacedTunnelStopsReconnecting(t *testing.T) {
	server, err := relay.NewServer(filepath.Join(t.TempDir(), "relay.json"), "")
	if err != nil {
		t.Fatal(err)
	}
	httpServer := httptest.NewServer(server.Handler())
	defer httpServer.Close()
	owner := server.BootstrapToken()
	status, body := postJSON(t, httpServer.Client(), httpServer.URL+"/api/pairing-codes", owner, nil)
	if status != http.StatusOK {
		t.Fatalf("pairing code status %d %s", status, body)
	}
	var pairCode protocol.PairingCode
	_ = json.Unmarshal(body, &pairCode)
	status, body = postJSON(t, httpServer.Client(), httpServer.URL+"/api/pair", "", protocol.PairRequest{Code: pairCode.Code, Name: "dup-host"})
	if status != http.StatusOK {
		t.Fatalf("pair status %d %s", status, body)
	}
	var creds protocol.HostCredentials
	_ = json.Unmarshal(body, &creds)

	handler := func(ctx context.Context, req protocol.RPCRequest) protocol.RPCResponse {
		return protocol.RPCResponse{ID: req.ID, Result: json.RawMessage(`{}`)}
	}
	ctx1, cancel1 := context.WithCancel(context.Background())
	defer cancel1()
	first := &tunnel.Client{RelayURL: httpServer.URL, DeviceToken: creds.DeviceToken, Handler: handler}
	firstDone := make(chan error, 1)
	go func() { firstDone <- first.Run(ctx1) }()

	// Wait for the first client to connect, then start the duplicate.
	deadline := time.Now().Add(3 * time.Second)
	connected := false
	for time.Now().Before(deadline) {
		req, _ := http.NewRequest(http.MethodGet, httpServer.URL+"/api/hosts", nil)
		req.Header.Set("authorization", "Bearer "+owner)
		if resp, err := httpServer.Client().Do(req); err == nil {
			var hosts []protocol.HostSummary
			_ = json.NewDecoder(resp.Body).Decode(&hosts)
			resp.Body.Close()
			if len(hosts) == 1 && hosts[0].Online {
				connected = true
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !connected {
		t.Fatal("first tunnel never connected")
	}

	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()
	second := &tunnel.Client{RelayURL: httpServer.URL, DeviceToken: creds.DeviceToken, Handler: handler}
	secondDone := make(chan error, 1)
	go func() { secondDone <- second.Run(ctx2) }()

	// The first Run loop must exit promptly after being replaced.
	select {
	case err := <-firstDone:
		if err == nil {
			t.Log("first tunnel exited nil (acceptable: close surfaced asEOF)")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("replaced tunnel kept reconnecting — 4409 loop regression")
	}

	// The second connection must stay online and keep serving RPCs: no
	// mutual eviction. Give the first client time to (wrongly) retry; if it
	// did, the second client would have been kicked off.
	time.Sleep(1600 * time.Millisecond)
	rpcBody, _ := json.Marshal(protocol.RPCRequest{ID: "r1", Kind: protocol.StreamKindRPC, Method: "host.info"})
	status, body = postJSON(t, httpServer.Client(), httpServer.URL+"/api/hosts/"+creds.HostID+"/rpc", owner, json.RawMessage(rpcBody))
	if status != http.StatusOK {
		t.Fatalf("second tunnel not serving after eviction window: %d %s", status, body)
	}
	select {
	case err := <-secondDone:
		t.Fatalf("second tunnel exited — mutual eviction still happening: %v", err)
	default:
	}
}

// TestLongRunningRPCGetsExtendedBudget covers the tiered tunnel timeouts.
func TestLongRunningRPCGetsExtendedBudget(t *testing.T) {
	if got := protocol.RPCTimeoutForMethod("subagents.run"); got < 6*time.Minute {
		t.Fatalf("subagents.run budget=%v", got)
	}
	if got := protocol.RPCTimeoutForMethod("subagents.read"); got < 6*time.Minute {
		t.Fatalf("subagents.read budget=%v", got)
	}
	if got := protocol.RPCTimeoutForMethod("sessions.spawn"); got < 60*time.Second {
		t.Fatalf("sessions.spawn budget=%v", got)
	}
	if got := protocol.RPCTimeoutForMethod("host.info"); got != 25*time.Second {
		t.Fatalf("default budget=%v", got)
	}
}
