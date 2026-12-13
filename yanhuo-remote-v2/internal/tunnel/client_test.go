package tunnel

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"testing"
	"time"

	"github.com/hashicorp/yamux"
	"yanhuo-remote-v2/internal/protocol"
)

func TestHandleStreamDispatchesRPC(t *testing.T) {
	left, right := net.Pipe()
	server, err := yamux.Server(right, protocol.YamuxConfig())
	if err != nil {
		t.Fatal(err)
	}
	client, err := yamux.Client(left, protocol.YamuxConfig())
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	defer client.Close()
	incoming := make(chan *yamux.Stream, 1)
	go func() {
		s, err := server.AcceptStream()
		if err == nil {
			incoming <- s
		}
	}()
	stream, err := client.OpenStream()
	if err != nil {
		t.Fatal(err)
	}
	accepted := <-incoming
	c := &Client{Handler: func(ctx context.Context, req protocol.RPCRequest) protocol.RPCResponse {
		result, _ := json.Marshal(map[string]string{"method": req.Method})
		return protocol.RPCResponse{ID: req.ID, Result: result}
	}}
	done := make(chan struct{})
	go func() { defer close(done); c.handleStream(accepted) }()
	if err := protocol.WriteJSONLine(stream, protocol.RPCRequest{ID: "1", Method: "ping"}); err != nil {
		t.Fatal(err)
	}
	_ = stream.SetReadDeadline(time.Now().Add(2 * time.Second))
	var resp protocol.RPCResponse
	if err := protocol.ReadJSONLine(bufio.NewReader(stream), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Error != nil || !json.Valid(resp.Result) {
		t.Fatalf("bad response: %+v", resp)
	}
	_ = stream.Close()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("handler did not finish")
	}
}
