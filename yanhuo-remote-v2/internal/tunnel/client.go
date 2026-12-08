package tunnel

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"

	"yanhuo-remote-v2/internal/protocol"
)

type RPCHandler func(context.Context, protocol.RPCRequest) protocol.RPCResponse

type Client struct {
	RelayURL    string
	DeviceToken string
	Handler     RPCHandler
}

func (c *Client) Run(ctx context.Context) error {
	backoff := 500 * time.Millisecond
	for {
		err := c.connectOnce(ctx)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			log.Printf("tunnel disconnected: %v", err)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(backoff):
		}
		backoff *= 2
		if backoff > 5*time.Second {
			backoff = 5 * time.Second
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
	_ = stream.SetDeadline(time.Now().Add(30 * time.Second))
	reader := bufio.NewReader(stream)
	var req protocol.RPCRequest
	if err := protocol.ReadJSONLine(reader, &req); err != nil {
		_ = protocol.WriteJSONLine(stream, protocol.RPCResponse{Error: &protocol.RPCError{Code: "bad_request", Message: err.Error()}})
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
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
