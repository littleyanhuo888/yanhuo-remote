package tunnel

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"

	"yanhuo-remote-v2/internal/protocol"
)

func randInt63n(n int64) int64 {
	if n <= 0 {
		return 0
	}
	return rand.Int63n(n)
}

// RPCTimeoutForMethod is kept as a thin alias for the shared protocol tier
// table so existing callers keep compiling.
func RPCTimeoutForMethod(method string) time.Duration {
	return protocol.RPCTimeoutForMethod(method)
}

type RPCHandler func(context.Context, protocol.RPCRequest) protocol.RPCResponse

type Client struct {
	RelayURL    string
	DeviceToken string
	Handler     RPCHandler
	// EventsJournal and EventsHub are mandatory in production hostd wiring.
	// They back the long-lived StreamKindEvents fan-out protocol, which is a
	// bare JSONL stream rather than an RPC request/response exchange.
	EventsJournal EventsJournal
	EventsHub     EventsHub
}

func (c *Client) Run(ctx context.Context) error {
	const minBackoff = 500 * time.Millisecond
	const maxBackoff = 5 * time.Second
	// stableAfter: a connection that stayed up at least this long proves the
	// credentials are fine, so the retry backoff resets to its minimum.
	const stableAfter = 10 * time.Second
	backoff := minBackoff
	for {
		connectedAt := time.Now()
		err := c.connectOnce(ctx)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			// 4409 means a newer hostd instance took over this device token.
			// Reconnecting would kick that instance off in an endless
			// mutual-eviction loop, so this process must stop instead.
			if websocket.CloseStatus(err) == protocol.CloseReplaced {
				log.Printf("tunnel replaced by a newer connection with the same device token (close 4409); this hostd will not reconnect — stop the duplicate instance or re-pair")
				return err
			}
			log.Printf("tunnel disconnected: %v", err)
		}
		if time.Since(connectedAt) >= stableAfter {
			backoff = minBackoff
		}
		// ±20% jitter keeps duplicated restart storms from synchronizing.
		jittered := backoff
		if backoff > 0 {
			delta := time.Duration(randInt63n(int64(backoff) / 5))
			if randInt63n(2) == 0 {
				jittered = backoff - delta
			} else {
				jittered = backoff + delta
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(jittered):
		}
		backoff *= 2
		if backoff > maxBackoff {
			backoff = maxBackoff
		}
	}
}

func (c *Client) connectOnce(ctx context.Context) error {
	if c.RelayURL == "" || c.DeviceToken == "" || c.Handler == nil {
		return fmt.Errorf("relay url, device token and rpc handler are required")
	}
	wsURL := strings.TrimRight(c.RelayURL, "/") + protocol.TunnelPath
	if strings.HasPrefix(wsURL, "https://") {
		wsURL = "wss://" + strings.TrimPrefix(wsURL, "https://")
	} else if strings.HasPrefix(wsURL, "http://") {
		wsURL = "ws://" + strings.TrimPrefix(wsURL, "http://")
	}
	header := http.Header{}
	header.Set("Authorization", "Bearer "+c.DeviceToken)
	ws, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPHeader: header})
	if err != nil {
		return err
	}
	defer ws.Close(websocket.StatusNormalClosure, "client closing")
	ws.SetReadLimit(16 * 1024 * 1024)
	conn := websocket.NetConn(ctx, ws, websocket.MessageBinary)
	session, err := yamux.Server(conn, protocol.YamuxConfig())
	if err != nil {
		return err
	}
	defer session.Close()
	log.Printf("tunnel connected to %s", wsURL)
	for {
		stream, err := session.AcceptStream()
		if err != nil {
			return err
		}
		go c.handleStream(stream)
	}
}

func (c *Client) handleStream(stream *yamux.Stream) {
	defer stream.Close()
	reader := bufio.NewReader(stream)
	// The read of the request head is cheap; the execution budget below is
	// method-dependent, so only a small initial deadline is applied here.
	_ = stream.SetDeadline(time.Now().Add(30 * time.Second))
	var raw json.RawMessage
	if err := protocol.ReadJSONLine(reader, &raw); err != nil {
		_ = protocol.WriteJSONLine(stream, protocol.RPCResponse{Error: &protocol.RPCError{Code: "bad_request", Message: err.Error()}})
		return
	}
	// relayd writes StreamKindEvents as a bare EventsSubscribeHead object. It
	// is not an RPCRequest envelope, so decoding the first line into RPCRequest
	// would irretrievably drop top-level sessionId/sinceSeq. Inspect the raw
	// line first and hand the unchanged bytes to the events implementation.
	var head struct {
		Kind string `json:"kind"`
	}
	if err := json.Unmarshal(raw, &head); err != nil {
		_ = protocol.WriteJSONLine(stream, protocol.RPCResponse{Error: &protocol.RPCError{Code: "bad_request", Message: err.Error()}})
		return
	}
	if head.Kind == protocol.StreamKindEvents {
		if c.EventsJournal == nil || c.EventsHub == nil {
			log.Printf("events stream rejected: host event journal/hub is not configured")
			return
		}
		if err := HandleRawEventsStream(context.Background(), stream, raw, c.EventsJournal, c.EventsHub); err != nil && !errors.Is(err, context.Canceled) {
			// Event-stream errors are transport/store diagnostics only; event
			// payloads themselves are never included in this error path or log.
			log.Printf("events stream ended: %v", err)
		}
		return
	}

	var req protocol.RPCRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		_ = protocol.WriteJSONLine(stream, protocol.RPCResponse{Error: &protocol.RPCError{Code: "bad_request", Message: err.Error()}})
		return
	}
	timeout := RPCTimeoutForMethod(req.Method)
	// Extend the stream deadline to cover the whole execution plus the
	// response write, otherwise a 5-minute subagent run could never deliver
	// its result through this stream.
	_ = stream.SetDeadline(time.Now().Add(timeout + 10*time.Second))
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	resp := c.Handler(ctx, req)
	_ = protocol.WriteJSONLine(stream, resp)
}

type PairClient struct {
	RelayURL string
}

func (p PairClient) Pair(ctx context.Context, code, name string) (protocol.HostCredentials, error) {
	body, err := json.Marshal(protocol.PairRequest{Code: code, Name: name})
	if err != nil {
		return protocol.HostCredentials{}, err
	}
	url := strings.TrimRight(p.RelayURL, "/") + "/api/pair"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, strings.NewReader(string(body)))
	if err != nil {
		return protocol.HostCredentials{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return protocol.HostCredentials{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		var apiErr struct {
			Error string `json:"error"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&apiErr)
		if apiErr.Error == "" {
			apiErr.Error = resp.Status
		}
		return protocol.HostCredentials{}, fmt.Errorf("pair failed: %s", apiErr.Error)
	}
	var creds protocol.HostCredentials
	if err := json.NewDecoder(resp.Body).Decode(&creds); err != nil {
		return protocol.HostCredentials{}, err
	}
	creds.RelayURL = strings.TrimRight(p.RelayURL, "/")
	return creds, nil
}
