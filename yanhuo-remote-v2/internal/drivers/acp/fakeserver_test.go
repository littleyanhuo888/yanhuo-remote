package acp

import (
	"context"
	"encoding/json"
	"io"
	"sync"
	"testing"
	"time"
)

const testTimeout = 10 * time.Second

func timeAfter(d time.Duration) <-chan time.Time { return time.After(d) }

type atomicBool struct{ ch chan struct{} }

func newAtomicBool() atomicBool { return atomicBool{ch: make(chan struct{})} }

func (b *atomicBool) set() {
	select {
	case <-b.ch:
	default:
		close(b.ch)
	}
}

func (b *atomicBool) isSet() bool {
	select {
	case <-b.ch:
		return true
	default:
		return false
	}
}

// fakeTransport is an in-memory Command: three io.Pipe pairs connect the
// client under test to a fakeServer goroutine. It exercises everything in
// the client except the os/exec spawn itself, which TestHelperProcess
// covers through the real ExecCommandFactory.
type fakeTransport struct {
	stdin  io.WriteCloser
	stdout io.ReadCloser
	stderr io.ReadCloser

	server *fakeServer

	exited   chan struct{}
	exitOnce sync.Once
	killed   atomicBool
}

func (c *fakeTransport) Stdin() io.WriteCloser { return c.stdin }
func (c *fakeTransport) Stdout() io.ReadCloser { return c.stdout }
func (c *fakeTransport) Stderr() io.ReadCloser { return c.stderr }
func (c *fakeTransport) PID() int              { return 4242 }

func (c *fakeTransport) Wait() error {
	<-c.exited
	return nil
}

func (c *fakeTransport) Kill() error {
	c.killed.set()
	c.server.kill()
	c.exitOnce.Do(func() { close(c.exited) })
	return nil
}

func (c *fakeTransport) markExited() {
	c.exitOnce.Do(func() { close(c.exited) })
}

// fakeServer is a scriptable in-memory ACP agent. It reuses the client's
// own rpcConn for framing and correlation — the protocol is symmetric —
// and runs method handlers the test installs.
type fakeServer struct {
	t *testing.T

	rpc *rpcConn

	// stdinR is the server's read end of the client's stdin pipe.
	stdinR io.ReadCloser
	// stdoutW is the server's write end of the client's stdout pipe.
	stdoutW io.WriteCloser

	// handleMethod answers a client request. It runs on the server's read
	// goroutine, so a handler that waits for anything the client sends
	// later (a permission response) must do that in another goroutine.
	handleMethod func(s *fakeServer, id json.RawMessage, method string, params json.RawMessage)
	// handleNotification observes client notifications (session/cancel).
	handleNotification func(s *fakeServer, method string, params json.RawMessage)

	// writeChunkSize splits every outgoing frame into chunks of this size
	// when non-zero, to prove the client's framing does not depend on how
	// bytes arrive.
	writeChunkSize int

	// stayAliveOnEOF simulates an agent that ignores stdin closing, so the
	// client's kill path after the close grace can be tested.
	stayAliveOnEOF bool

	mu           sync.Mutex
	notifsSeen   []recordedNotification
	requestsSeen []recordedRequest
	errs         []error
}

type recordedRequest struct {
	method string
	params json.RawMessage
}

type recordedNotification struct {
	method string
	params json.RawMessage
}

func newFakeAgent(t *testing.T) (*fakeTransport, *fakeServer) {
	t.Helper()

	serverStdinR, clientStdinW := io.Pipe()
	clientStdoutR, serverStdoutW := io.Pipe()
	clientStderrR, serverStderrW := io.Pipe()
	_ = serverStderrW

	server := &fakeServer{
		t:       t,
		stdinR:  serverStdinR,
		stdoutW: serverStdoutW,
	}

	transport := &fakeTransport{
		stdin:  clientStdinW,
		stdout: clientStdoutR,
		stderr: clientStderrR,
		server: server,
		exited: make(chan struct{}),
		killed: newAtomicBool(),
	}

	server.rpc = newRPCConn(serverRPCWriter{server}, rpcHandlers{
		onNotification: func(method string, params json.RawMessage) {
			server.mu.Lock()
			server.notifsSeen = append(server.notifsSeen, recordedNotification{method, params})
			server.mu.Unlock()
			if server.handleNotification != nil {
				server.handleNotification(server, method, params)
			}
		},
		onServerRequest: func(id json.RawMessage, method string, params json.RawMessage) {
			server.mu.Lock()
			server.requestsSeen = append(server.requestsSeen, recordedRequest{method, params})
			server.mu.Unlock()
			if server.handleMethod != nil {
				server.handleMethod(server, id, method, params)
				return
			}
			_ = server.rpc.respondError(id, ErrCodeMethodNotFound, "fake: unhandled "+method)
		},
	})

	go func() {
		server.rpc.readPump(serverStdinR)
		if server.stayAliveOnEOF {
			return
		}
		// stdin EOF: the client closed its side, so the agent exits — its
		// stdout closes and Wait unblocks, mirroring a real agent quitting
		// on stdin EOF.
		_ = serverStdoutW.Close()
		transport.markExited()
	}()

	return transport, server
}

// serverRPCWriter routes the server's frame writes through the chunking hook.
type serverRPCWriter struct {
	server *fakeServer
}

func (w serverRPCWriter) Write(p []byte) (int, error) {
	chunk := w.server.writeChunkSize
	if chunk <= 0 {
		return w.server.stdoutW.Write(p)
	}
	// Write in small pieces so the client must reassemble the line before
	// parsing, exactly like a pipe that flushes mid-frame.
	total := 0
	for total < len(p) {
		end := total + chunk
		if end > len(p) {
			end = len(p)
		}
		n, err := w.server.stdoutW.Write(p[total:end])
		total += n
		if err != nil {
			return total, err
		}
	}
	return total, nil
}

func (s *fakeServer) kill() {
	_ = s.stdinR.Close()
	_ = s.stdoutW.Close()
}

func (s *fakeServer) respond(id json.RawMessage, result any) {
	if err := s.rpc.respond(id, result); err != nil {
		s.recordError(err)
	}
}

func (s *fakeServer) notify(method string, params any) {
	if err := s.rpc.notify(method, params); err != nil {
		s.recordError(err)
	}
}

// recordError collects write failures instead of failing the test:
// handlers run on background goroutines, and a write that loses the race
// with the test-end Close is expected noise, not a bug. Tests that care
// about exact server behavior observe it through the client.
func (s *fakeServer) recordError(err error) {
	s.mu.Lock()
	s.errs = append(s.errs, err)
	s.mu.Unlock()
}

// askClient sends an agent-initiated request (session/request_permission)
// and waits for the client's answer. Must run off the read goroutine.
func (s *fakeServer) askClient(ctx context.Context, method string, params any) (json.RawMessage, error) {
	return s.rpc.request(ctx, method, params)
}

func (s *fakeServer) notifications() []recordedNotification {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]recordedNotification, len(s.notifsSeen))
	copy(out, s.notifsSeen)
	return out
}

func (s *fakeServer) requests() []recordedRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]recordedRequest, len(s.requestsSeen))
	copy(out, s.requestsSeen)
	return out
}

// startFakeClient wires a fake agent into a Client through the factory seam.
func startFakeClient(t *testing.T, transport *fakeTransport, mutate func(*Options)) *Client {
	t.Helper()
	opts := Options{
		Factory: CommandFactoryFunc(func(ctx context.Context, spec CommandSpec) (Command, error) {
			return transport, nil
		}),
		Spec: CommandSpec{Path: "fake-agent-acp"},
	}
	if mutate != nil {
		mutate(&opts)
	}
	client, err := Start(context.Background(), opts)
	if err != nil {
		t.Fatalf("start client: %v", err)
	}
	t.Cleanup(func() { _ = client.Close() })
	return client
}

// sessionUpdateParams builds the params of a session/update notification.
func sessionUpdateParams(sessionID string, update map[string]any) map[string]any {
	return map[string]any{"sessionId": sessionID, "update": update}
}

// readEvents collects n events or fails after the timeout.
func readEvents(t *testing.T, client *Client, n int) []NormalizedEvent {
	t.Helper()
	out := make([]NormalizedEvent, 0, n)
	for len(out) < n {
		select {
		case event, ok := <-client.Events():
			if !ok {
				t.Fatalf("events channel closed after %d/%d events", len(out), n)
			}
			out = append(out, event)
		case <-timeAfter(testTimeout):
			t.Fatalf("timed out waiting for event %d/%d; have %+v", len(out)+1, n, out)
		}
	}
	return out
}
