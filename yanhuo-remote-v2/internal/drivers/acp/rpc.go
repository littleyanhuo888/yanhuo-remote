package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
)

// rpcHandlers receives the frames the agent initiates. Reference for the
// classification: rpcClient.ts:281-298.
type rpcHandlers struct {
	// onNotification is a method frame without an id.
	onNotification func(method string, params json.RawMessage)
	// onServerRequest is a method frame with an id; the caller must answer
	// it through respond/respondError. The id is the raw JSON token because
	// agents may use string ids.
	onServerRequest func(id json.RawMessage, method string, params json.RawMessage)
	// onBadLine reports input that is not JSON at all; the reference client
	// appends it to the stderr tail instead of failing.
	// Reference: rpcClient.ts:274-279.
	onBadLine func(line string)
	// onClose runs once when the stdout stream ends or fails.
	onClose func(err error)
}

// rpcConn is a newline-delimited JSON-RPC 2.0 connection. One goroutine
// reads frames; any number of goroutines may call request, notify and
// respond concurrently.
//
// Framing reference: rpcClient.ts — write side appends a single `\n`
// (line 125), read side splits stdout on `\n` and skips blank lines
// (lines 103-114). There is no Content-Length header anywhere in ACP.
type rpcConn struct {
	mu       sync.Mutex
	w        io.Writer
	pending  map[int64]*pendingRequest
	nextID   int64
	closed   bool
	closeErr error

	handlers rpcHandlers
}

type pendingRequest struct {
	method string
	ch     chan rpcOutcome
}

type rpcOutcome struct {
	result json.RawMessage
	err    error
}

func newRPCConn(w io.Writer, handlers rpcHandlers) *rpcConn {
	return &rpcConn{
		w:        w,
		pending:  make(map[int64]*pendingRequest),
		nextID:   1,
		handlers: handlers,
	}
}

// readPump consumes stdout until EOF or a read error, then fails every
// pending request. Reference: rpcClient.ts:103-114, 313-326.
func (c *rpcConn) readPump(stdout io.Reader) {
	reader := bufio.NewReaderSize(stdout, 64*1024)
	var err error
	for {
		var line []byte
		line, err = reader.ReadBytes('\n')
		if len(line) > 0 {
			trimmed := trimLine(line)
			if len(trimmed) > 0 {
				c.receive(trimmed)
			}
		}
		if err != nil {
			break
		}
	}
	if errors.Is(err, io.EOF) {
		err = fmt.Errorf("acp: agent closed stdout")
	} else if err != nil {
		err = fmt.Errorf("acp: stdout read: %w", err)
	}
	c.failAll(err)
	if c.handlers.onClose != nil {
		c.handlers.onClose(err)
	}
}

func trimLine(line []byte) []byte {
	for len(line) > 0 {
		last := line[len(line)-1]
		if last != '\n' && last != '\r' && last != ' ' && last != '\t' {
			break
		}
		line = line[:len(line)-1]
	}
	return line
}

func (c *rpcConn) receive(line []byte) {
	var frame rpcFrame
	if err := json.Unmarshal(line, &frame); err != nil {
		if c.handlers.onBadLine != nil {
			c.handlers.onBadLine(string(line))
		}
		return
	}

	if frame.Method != "" {
		if len(frame.ID) == 0 {
			if c.handlers.onNotification != nil {
				c.handlers.onNotification(frame.Method, frame.Params)
			}
			return
		}
		if c.handlers.onServerRequest != nil {
			c.handlers.onServerRequest(frame.ID, frame.Method, frame.Params)
		}
		return
	}

	// A response: correlated by numeric id. Reference: rpcClient.ts:299-310.
	if len(frame.ID) == 0 {
		return
	}
	id, err := numericID(frame.ID)
	if err != nil {
		return
	}
	c.mu.Lock()
	pending, ok := c.pending[id]
	if ok {
		delete(c.pending, id)
	}
	c.mu.Unlock()
	if !ok {
		return
	}
	outcome := rpcOutcome{result: frame.Result}
	if frame.Error != nil {
		outcome.err = &Error{Method: pending.method, Code: frame.Error.Code, Message: frame.Error.Message}
	}
	// Buffered channel: the write can never block even if the caller gave up.
	pending.ch <- outcome
}

func numericID(raw json.RawMessage) (int64, error) {
	var id int64
	if err := json.Unmarshal(raw, &id); err != nil {
		return 0, err
	}
	return id, nil
}

// request sends one request frame and waits for the matching response or
// for ctx. Params default to `{}`, matching rpcClient.ts:238. Cancelling
// ctx abandons the wait; the agent may still apply the request, which is
// the same caveat the reference client documents for timeouts.
func (c *rpcConn) request(ctx context.Context, method string, params any) (json.RawMessage, error) {
	c.mu.Lock()
	if c.closed {
		err := c.closeErr
		c.mu.Unlock()
		return nil, fmt.Errorf("%s: %w", method, err)
	}
	id := c.nextID
	c.nextID++
	pending := &pendingRequest{method: method, ch: make(chan rpcOutcome, 1)}
	c.pending[id] = pending
	c.mu.Unlock()

	if params == nil {
		params = map[string]any{}
	}
	frame := map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  params,
	}
	if err := c.writeFrame(frame); err != nil {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return nil, fmt.Errorf("%s: %w", method, err)
	}

	select {
	case outcome := <-pending.ch:
		return outcome.result, outcome.err
	case <-ctx.Done():
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return nil, fmt.Errorf("%s: %w", method, ctx.Err())
	}
}

// notify sends a method frame without an id. Reference: rpcClient.ts:242-245.
func (c *rpcConn) notify(method string, params any) error {
	frame := map[string]any{
		"jsonrpc": "2.0",
		"method":  method,
	}
	if params != nil {
		frame["params"] = params
	}
	return c.writeFrame(frame)
}

// respond answers an agent-initiated request. The id is echoed back as the
// exact raw JSON token it arrived as. Reference: rpcClient.ts:247-253.
func (c *rpcConn) respond(id json.RawMessage, result any) error {
	return c.writeResponse(id, result, nil)
}

func (c *rpcConn) respondError(id json.RawMessage, code int, message string) error {
	return c.writeResponse(id, nil, &rpcError{Code: code, Message: message})
}

func (c *rpcConn) writeResponse(id json.RawMessage, result any, rpcErr *rpcError) error {
	frame := map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
	}
	if rpcErr != nil {
		frame["error"] = rpcErr
	} else {
		frame["result"] = result
	}
	return c.writeFrame(frame)
}

func (c *rpcConn) writeFrame(frame map[string]any) error {
	// The id of a response must round-trip verbatim; rawMessage.MarshalJSON
	// already emits the original token.
	encoded, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')

	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return c.closeErr
	}
	_, err = c.w.Write(encoded)
	return err
}

// failAll fails every pending request and seals the write side: once
// stdout closes the agent cannot read another frame, so later writes are
// errors instead of silent drops.
func (c *rpcConn) failAll(err error) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	c.closeErr = err
	pending := c.pending
	c.pending = make(map[int64]*pendingRequest)
	c.mu.Unlock()
	for _, p := range pending {
		p.ch <- rpcOutcome{err: fmt.Errorf("%s: %w", p.method, err)}
	}
}
