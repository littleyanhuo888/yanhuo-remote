package protocol

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"time"
)

const (
	TunnelPath          = "/v3/tunnel"
	StreamKindRPC       = "rpc"
	StreamKindEvents    = "events"
	StreamKindPTY       = "pty"
	CloseBadRequest     = 4400
	CloseAuthExpired    = 4401
	CloseForbidden      = 4403
	CloseUnknownTicket  = 4404
	CloseStaleHost      = 4408
	CloseReplaced       = 4409
	CloseTunnelGone     = 4410
	DefaultRelayPort    = 4735
	DefaultHostHTTPPort = 4880
)

type PairingCode struct {
	Code      string    `json:"code"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type PairRequest struct {
	Code string `json:"code"`
	Name string `json:"name"`
}

type HostCredentials struct {
	HostID      string `json:"hostId"`
	DeviceToken string `json:"deviceToken"`
	RelayURL    string `json:"relayUrl"`
}

type HostSummary struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Online    bool      `json:"online"`
	Connected time.Time `json:"connectedAt,omitempty"`
	LastSeen  time.Time `json:"lastSeen,omitempty"`
}

type RPCRequest struct {
	ID     string          `json:"id"`
	Kind   string          `json:"kind"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params,omitempty"`
}

type RPCError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type RPCResponse struct {
	ID     string          `json:"id"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *RPCError       `json:"error,omitempty"`
}

type HostInfo struct {
	Version   string    `json:"version"`
	HostID    string    `json:"hostId,omitempty"`
	Name      string    `json:"name"`
	StartedAt time.Time `json:"startedAt"`
	OS        string    `json:"os"`
	Arch      string    `json:"arch"`
}

func WriteJSONLine(w io.Writer, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	_, err = w.Write(b)
	return err
}

func ReadJSONLine(r *bufio.Reader, v any) error {
	line, err := r.ReadBytes('\n')
	if err != nil {
		return err
	}
	if len(line) > 4*1024*1024 {
		return fmt.Errorf("json line too large")
	}
	return json.Unmarshal(line, v)
}
