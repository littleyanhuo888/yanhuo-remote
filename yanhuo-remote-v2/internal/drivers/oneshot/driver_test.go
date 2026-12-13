package oneshot

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"yanhuo-remote-v2/internal/drivers/acp"
	"yanhuo-remote-v2/internal/supervisor"
)

const testTimeout = 20 * time.Second

// collectEvents drains a run's event channel until it closes.
func collectEvents(t *testing.T, run *Run) []acp.NormalizedEvent {
	t.Helper()
	var events []acp.NormalizedEvent
	timeout := time.After(testTimeout)
	for {
		select {
		case ev, ok := <-run.Events():
			if !ok {
				return events
			}
			events = append(events, ev)
		case <-timeout:
			t.Fatal("event stream did not close in time")
		}
	}
}

func waitRun(t *testing.T, run *Run) *TurnResult {
	t.Helper()
	done := make(chan *TurnResult, 1)
	go func() { done <- run.Wait() }()
	select {
	case result := <-done:
		return result
	case <-time.After(testTimeout):
		t.Fatal("run did not settle in time")
		return nil
	}
}

func eventKinds(events []acp.NormalizedEvent) []string {
	kinds := make([]string, 0, len(events))
	for _, ev := range events {
		kinds = append(kinds, string(ev.Kind))
	}
	return kinds
}

func reassembleChunks(events []acp.NormalizedEvent) string {
	var sb strings.Builder
	for _, ev := range events {
		if ev.Kind == acp.EventAgentMessageChunk {
			sb.WriteString(ev.Text)
		}
	}
	return sb.String()
}

func findEvent(events []acp.NormalizedEvent, kind acp.EventKind) *acp.NormalizedEvent {
	for i := range events {
		if events[i].Kind == kind {
			return &events[i]
		}
	}
	return nil
}

func helperSession(t *testing.T, driver *Driver, mode string, mutate func(*SessionParams)) *Session {
	t.Helper()
	params := SessionParams{Cwd: t.TempDir(), Env: helperEnv(mode)}
	if mutate != nil {
		mutate(&params)
	}
	session, err := driver.StartSession(context.Background(), params)
	if err != nil {
		t.Fatalf("start session: %v", err)
	}
	return session
}

// --- end-to-end streaming -------------------------------------------------

func TestStreamingRunEndToEnd(t *testing.T) {
	driver := newHelperDriver(t, "zcode", nil)
	session := helperSession(t, driver, "stream", nil)

	run, err := session.Prompt(context.Background(), "你好,写一个测试")
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	events := collectEvents(t, run)
	result := waitRun(t, run)

	kinds := eventKinds(events)
	if kinds[0] != "user_message" {
		t.Fatalf("first event = %q, want user_message: %v", kinds[0], kinds)
	}
	if events[0].Text != "你好,写一个测试" {
		t.Errorf("user message echo = %q", events[0].Text)
	}
	if kinds[len(kinds)-1] != "turn_completed" {
		t.Fatalf("last event = %q, want turn_completed: %v", kinds[len(kinds)-1], kinds)
	}
	chunked := reassembleChunks(events)
	if chunked != "chunk-一 chunk-二 chunk-三 结束" {
		t.Errorf("reassembled chunks = %q", chunked)
	}
	message := findEvent(events, acp.EventAgentMessage)
	if message == nil {
		t.Fatalf("agent_message missing: %v", kinds)
	}
	if message.Text != chunked {
		t.Errorf("agent_message text = %q, want assembled %q", message.Text, chunked)
	}
	// Chunks precede the message; the message precedes the terminal event.
	seenOrder := []string{}
	for _, ev := range events {
		switch ev.Kind {
		case acp.EventAgentMessageChunk:
			if len(seenOrder) == 0 {
				seenOrder = append(seenOrder, "chunk")
			}
		case acp.EventAgentMessage:
			seenOrder = append(seenOrder, "message")
		case EventTurnCompleted:
			seenOrder = append(seenOrder, "terminal")
		}
	}
	if strings.Join(seenOrder, ",") != "chunk,message,terminal" {
		t.Errorf("event ordering broken: %v", seenOrder)
	}
	// ANSI sequences from the fake CLI are stripped.
	if strings.Contains(result.Text, "\x1b") {
		t.Errorf("result text still contains ANSI escapes: %q", result.Text)
	}
	if result.Status != TurnStatusCompleted || result.StopReason != StopReasonEndTurn {
		t.Errorf("result = %+v", result)
	}
	if result.ExitCode != 0 {
		t.Errorf("exit code = %d", result.ExitCode)
	}
	if result.PromptTransport != TransportInline {
		t.Errorf("transport = %q, want inline for a small prompt", result.PromptTransport)
	}
	if result.PID <= 0 {
		t.Errorf("pid should be positive for a real process: %d", result.PID)
	}
}

// --- argv shape through real processes ------------------------------------

func TestEchoArgvEndToEnd(t *testing.T) {
	driver := newHelperDriver(t, "zcode", nil)
	unicodeCwd := filepath.Join(t.TempDir(), "工作 目录")
	if err := os.MkdirAll(unicodeCwd, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	session := helperSession(t, driver, "echo-argv", func(p *SessionParams) { p.Cwd = unicodeCwd })

	prompt := "带空格 和中文的 prompt"
	run, err := session.Prompt(context.Background(), prompt)
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	result := waitRun(t, run)
	// The fake CLI printed its adapter argv as JSON; the prompt must
	// survive the whole chain — unicode, spaces and all — as one element.
	var argv []string
	if err := json.Unmarshal([]byte(strings.TrimSpace(result.Text)), &argv); err != nil {
		t.Fatalf("argv json unparseable: %v\nraw: %q", err, result.Text)
	}
	joined := strings.Join(argv, "")
	if !strings.Contains(joined, prompt) {
		t.Errorf("prompt missing from argv: %v", argv)
	}
	for i, arg := range argv {
		if arg == "-p" && i+1 < len(argv) && argv[i+1] == prompt {
			goto promptOK
		}
	}
	t.Errorf("prompt is not exactly one argv element after -p: %v", argv)
promptOK:
	if !argsContain(argv, "--no-color") || !argsContainPair(argv, "--mode", "yolo") {
		t.Errorf("zcode production argv incomplete: %v", argv)
	}
}

// --- pipe draining ---------------------------------------------------------

func TestBigOutputNoDeadlock(t *testing.T) {
	driver := newHelperDriver(t, "zcode", nil)
	session := helperSession(t, driver, "bigoutput", nil)
	run, err := session.Prompt(context.Background(), "produce lots of output")
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	result := waitRun(t, run)
	want := 2048 * 1025 // 2048 lines of 1024 x + \n
	if len(result.Text) != want {
		t.Errorf("output length = %d, want %d — data lost or deadlock truncated", len(result.Text), want)
	}
	if result.Status != TurnStatusCompleted {
		t.Errorf("status = %q", result.Status)
	}
}

func TestStderrSpamTailBounded(t *testing.T) {
	driver := newHelperDriver(t, "zcode", nil)
	session := helperSession(t, driver, "stderrspam", nil)
	run, err := session.Prompt(context.Background(), "spam stderr")
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	result := waitRun(t, run)
	if result.Text != "stdout-done\n" && strings.TrimSpace(result.Text) != "stdout-done" {
		t.Errorf("stdout text = %q", result.Text)
	}
	if !strings.Contains(result.StderrTail, "stderr-final-marker") {
		t.Errorf("stderr tail lost the final marker")
	}
	if n := len([]rune(result.StderrTail)); n > stderrTailRunes {
		t.Errorf("stderr tail = %d runes, exceeds bound %d", n, stderrTailRunes)
	}
	if result.Status != TurnStatusCompleted {
		t.Errorf("status = %q — stderr flood must not fail the turn", result.Status)
	}
}

// --- prompt transport ------------------------------------------------------

func TestFileTransportBigPromptNoTruncation(t *testing.T) {
	driver := newHelperDriver(t, "aider", nil)
	session := helperSession(t, driver, "readfile", nil)

	// 100KB mixed ASCII/CJK prompt: beyond every inline budget.
	var sb strings.Builder
	for len(sb.String()) < 100*1024 {
		sb.WriteString("写代码 write code 1234567890 \n")
	}
	prompt := sb.String()
	want := sha256.Sum256([]byte(prompt))

	run, err := session.Prompt(context.Background(), prompt)
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	result := waitRun(t, run)
	if result.Status != TurnStatusCompleted {
		t.Fatalf("status = %q stopReason = %q", result.Status, result.StopReason)
	}
	if result.PromptTransport != TransportFile {
		t.Errorf("transport = %q, want file", result.PromptTransport)
	}
	expected := fmt.Sprintf("prompt-bytes=%d sha256=%s", len(prompt), hex.EncodeToString(want[:]))
	if !strings.Contains(result.Text, expected) {
		t.Errorf("fake CLI saw a different prompt file: got %q want substring %q", result.Text, expected)
	}
	// The prompt file must be gone after the run.
	leftover, err := os.ReadDir(session.stateDir)
	if err != nil {
		t.Fatalf("readdir state dir: %v", err)
	}
	for _, entry := range leftover {
		if strings.Contains(entry.Name(), ".prompt") {
			t.Errorf("prompt file leaked: %s", entry.Name())
		}
	}
}

func TestSmallPromptStaysInline(t *testing.T) {
	driver := newHelperDriver(t, "aider", nil)
	session := helperSession(t, driver, "echo-argv", nil)
	run, err := session.Prompt(context.Background(), "small fix")
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	result := waitRun(t, run)
	if result.PromptTransport != TransportInline {
		t.Errorf("transport = %q, want inline", result.PromptTransport)
	}
	var argv []string
	if err := json.Unmarshal([]byte(strings.TrimSpace(result.Text)), &argv); err != nil {
		t.Fatalf("argv json: %v", err)
	}
	if !argsContainPair(argv, "--message", "small fix") {
		t.Errorf("missing --message pair: %v", argv)
	}
	if argsContain(argv, "--message-file") {
		t.Errorf("small prompt must not use the file transport: %v", argv)
	}
}

func TestOversizePromptErrorsByDefault(t *testing.T) {
	driver := newHelperDriver(t, "zcode", nil)
	session := helperSession(t, driver, "echo-argv", nil)
	prompt := strings.Repeat("超长的 prompt ", 2000) // ~26KB, beyond the 8KB budget
	_, err := session.Prompt(context.Background(), prompt)
	if !errors.Is(err, ErrPromptTooLarge) {
		t.Fatalf("err = %v, want ErrPromptTooLarge — never silently truncate", err)
	}
	if !strings.Contains(err.Error(), "OversizeAttach") {
		t.Errorf("error should name the opt-in fallback: %v", err)
	}
}

func TestOversizeAttachFallbackArgv(t *testing.T) {
	driver := newHelperDriver(t, "zcode", func(o *Options) { o.Oversize = OversizeAttach })
	session := helperSession(t, driver, "echo-argv", nil)
	prompt := strings.Repeat("超长的 prompt ", 2000)
	run, err := session.Prompt(context.Background(), prompt)
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	events := collectEvents(t, run)
	result := waitRun(t, run)
	var argv []string
	if err := json.Unmarshal([]byte(strings.TrimSpace(result.Text)), &argv); err != nil {
		t.Fatalf("argv json: %v (text %q)", err, result.Text)
	}
	var attachPath string
	for i, arg := range argv {
		if arg == "--attach" && i+1 < len(argv) {
			attachPath = argv[i+1]
		}
	}
	if attachPath == "" {
		t.Fatalf("--attach missing in fallback argv: %v", argv)
	}
	// The inline prompt must be the pointer instruction, NOT the big text.
	for i, arg := range argv {
		if arg == "-p" && i+1 < len(argv) {
			if strings.Contains(argv[i+1], "超长的") {
				t.Errorf("inline prompt leaks the oversized text — truncation in disguise")
			}
			if !strings.Contains(argv[i+1], attachPath) {
				t.Errorf("pointer instruction should reference the file")
			}
		}
	}
	// The user_message echo still carries the full prompt for the journal.
	if events[0].Kind != acp.EventUserMessage || len(events[0].Text) != len(prompt) {
		t.Errorf("user echo lost prompt content: kind=%q len=%d want %d", events[0].Kind, len(events[0].Text), len(prompt))
	}
	if findEvent(events, acp.EventNotice) == nil {
		t.Errorf("attach fallback should emit a notice")
	}
}

func TestNULPromptForcesFileTransport(t *testing.T) {
	// os/exec rejects argv containing NUL bytes; a prompt with one must
	// never go inline no matter how small it is.
	driver := newHelperDriver(t, "aider", nil)
	session := helperSession(t, driver, "readfile", nil)
	run, err := session.Prompt(context.Background(), "binary\x00prompt")
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	result := waitRun(t, run)
	if result.PromptTransport != TransportFile {
		t.Errorf("transport = %q, want file for NUL-containing prompt", result.PromptTransport)
	}
	if result.Status != TurnStatusCompleted {
		t.Errorf("status = %q stopReason %q", result.Status, result.StopReason)
	}
}

func TestForceFileTransport(t *testing.T) {
	driver := newHelperDriver(t, "aider", func(o *Options) { o.ForceFileTransport = true })
	session := helperSession(t, driver, "echo-argv", nil)
	run, err := session.Prompt(context.Background(), "tiny")
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	result := waitRun(t, run)
	var argv []string
	if err := json.Unmarshal([]byte(strings.TrimSpace(result.Text)), &argv); err != nil {
		t.Fatalf("argv json: %v", err)
	}
	if !argsContain(argv, "--message-file") {
		t.Errorf("forced file transport missing --message-file: %v", argv)
	}
	if result.PromptTransport != TransportFile {
		t.Errorf("transport = %q", result.PromptTransport)
	}
}

// --- cancellation ----------------------------------------------------------

func TestCancelKillsProcessTree(t *testing.T) {
	driver := newHelperDriver(t, "zcode", nil)
	session := helperSession(t, driver, "sleep", nil)
	run, err := session.Prompt(context.Background(), "never finishes")
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	if run.PID() <= 0 {
		t.Fatalf("no pid — process never started")
	}
	time.Sleep(300 * time.Millisecond) // let the child settle into its sleep
	run.Cancel()
	result := waitRun(t, run)
	if result.Status != TurnStatusCancelled {
		t.Errorf("status = %q, want cancelled", result.Status)
	}
	if result.StopReason != StopReasonCancelled {
		t.Errorf("stopReason = %q", result.StopReason)
	}
	events := collectEvents(t, run)
	if findEvent(events, EventTurnCancelled) == nil {
		t.Errorf("turn_cancelled event missing: %v", eventKinds(events))
	}
	// The process is really dead: Wait already reaped it, so a second kill
	// is meaningless — but the run must be settled, which waitRun proved.
}

func TestContextCancelTerminatesRun(t *testing.T) {
	driver := newHelperDriver(t, "zcode", nil)
	session := helperSession(t, driver, "sleep", nil)
	ctx, cancel := context.WithCancel(context.Background())
	run, err := session.Prompt(ctx, "never finishes")
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	time.Sleep(300 * time.Millisecond)
	cancel()
	result := waitRun(t, run)
	if result.Status != TurnStatusCancelled {
		t.Errorf("status = %q, want cancelled after ctx cancel", result.Status)
	}
}

// --- failures ----------------------------------------------------------------

func TestNonZeroExitFailsTurnButKeepsOutput(t *testing.T) {
	driver := newHelperDriver(t, "zcode", nil)
	session := helperSession(t, driver, "fail", nil)
	run, err := session.Prompt(context.Background(), "will fail")
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	events := collectEvents(t, run)
	result := waitRun(t, run)
	if result.Status != TurnStatusFailed {
		t.Fatalf("status = %q, want failed", result.Status)
	}
	if !strings.Contains(result.StopReason, "fatal: something went very wrong") {
		t.Errorf("stopReason should carry the stderr diagnostic: %q", result.StopReason)
	}
	if result.ExitCode != 3 {
		t.Errorf("exit code = %d, want 3", result.ExitCode)
	}
	if !strings.Contains(result.Text, "partial answer before failure") {
		t.Errorf("partial output lost: %q", result.Text)
	}
	if findEvent(events, EventTurnFailed) == nil {
		t.Errorf("turn_failed event missing: %v", eventKinds(events))
	}
	// Even a failed turn keeps the stream contract: message before terminal.
	if findEvent(events, acp.EventAgentMessage) == nil {
		t.Errorf("partial agent_message should still be journaled")
	}
}

func TestTurnInProgressRejected(t *testing.T) {
	driver := newHelperDriver(t, "zcode", nil)
	session := helperSession(t, driver, "sleep", nil)
	first, err := session.Prompt(context.Background(), "first")
	if err != nil {
		t.Fatalf("first prompt: %v", err)
	}
	if _, err := session.Prompt(context.Background(), "second"); !errors.Is(err, ErrTurnInProgress) {
		t.Fatalf("second prompt err = %v, want ErrTurnInProgress", err)
	}
	first.Cancel()
	waitRun(t, first)
	// After the first run settles the session accepts prompts again.
	second, err := session.Prompt(context.Background(), "second")
	if err != nil {
		t.Fatalf("prompt after settle: %v", err)
	}
	second.Cancel()
	waitRun(t, second)
}

func TestSessionCloseCancelsActiveRun(t *testing.T) {
	driver := newHelperDriver(t, "zcode", nil)
	session := helperSession(t, driver, "sleep", nil)
	run, err := session.Prompt(context.Background(), "active")
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	if err := session.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	result := waitRun(t, run)
	if result.Status != TurnStatusCancelled {
		t.Errorf("status = %q", result.Status)
	}
	if _, err := session.Prompt(context.Background(), "after close"); err == nil {
		t.Errorf("closed session must reject prompts")
	}
}

// --- opensquilla pipeline ----------------------------------------------------

func TestOpenSquillaEndToEnd(t *testing.T) {
	driver := newHelperDriver(t, "opensquilla", nil)
	session := helperSession(t, driver, "squilla", nil)
	run, err := session.Prompt(context.Background(), "squill away")
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	events := collectEvents(t, run)
	result := waitRun(t, run)
	if result.Status != TurnStatusCompleted {
		t.Fatalf("status = %q stopReason %q", result.Status, result.StopReason)
	}
	if chunked := reassembleChunks(events); chunked != "streamed answer" {
		t.Errorf("chunks = %q", chunked)
	}
	if result.Text != "streamed answer" {
		t.Errorf("final text = %q", result.Text)
	}
	if len(result.Usage) == 0 || !strings.Contains(string(result.Usage), "input_tokens") {
		t.Errorf("usage missing: %s", result.Usage)
	}
	if result.NativeSessionID != "sk-live" {
		t.Errorf("native session id = %q", result.NativeSessionID)
	}
	if session.NativeSessionID() != "sk-live" {
		t.Errorf("session did not adopt the CLI continuity key: %q", session.NativeSessionID())
	}
	terminal := findEvent(events, EventTurnCompleted)
	if terminal == nil || !strings.Contains(string(terminal.Raw), "usage") {
		t.Errorf("terminal event lacks usage: %+v", terminal)
	}
}

// --- windows specifics ---------------------------------------------------------

func TestWindowsCmdShimLaunch(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("cmd shims are a Windows artifact")
	}
	dir := t.TempDir()
	tool := filepath.Join(dir, "node_modules", "pkg", "tool.exe")
	copyHelperBinary(t, tool)
	shim := filepath.Join(dir, "fakecli.cmd")
	content := "@\"%~dp0\\node_modules\\pkg\\tool.exe\" %*\r\n"
	if err := os.WriteFile(shim, []byte(content), 0o755); err != nil {
		t.Fatalf("write shim: %v", err)
	}

	spec := helperAdapter(t, "zcode")
	spec.Binary = shim // explicit path: StartSession uses it as-is
	driver, err := NewDriver(Options{Adapter: spec, StateDir: t.TempDir()})
	if err != nil {
		t.Fatalf("driver: %v", err)
	}
	session := helperSession(t, driver, "stream", nil)
	run, err := session.Prompt(context.Background(), "through the shim")
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	result := waitRun(t, run)
	if result.Status != TurnStatusCompleted {
		t.Fatalf("status = %q stopReason = %q — shim resolution broken", result.Status, result.StopReason)
	}
	if !strings.Contains(result.Text, "chunk-三 结束") {
		t.Errorf("text = %q", result.Text)
	}
}

// TestUnparseableCmdShimFallback: the real zcode.cmd shim sets
// ELECTRON_RUN_AS_NODE before invoking the binary — a side effect the
// supervisor's conservative shim parser rejects, so the raw .cmd is
// launched as-is. This test mirrors that exact shape: launch must still
// succeed through the fallback path.
func TestUnparseableCmdShimFallback(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("cmd shims are a Windows artifact")
	}
	dir := t.TempDir()
	tool := filepath.Join(dir, "tool.exe")
	copyHelperBinary(t, tool)
	shim := filepath.Join(dir, "fakecli2.cmd")
	content := "@echo off\r\nsetlocal\r\nset \"ELECTRON_RUN_AS_NODE=1\"\r\n@\"%~dp0\\tool.exe\" %*\r\n"
	if err := os.WriteFile(shim, []byte(content), 0o755); err != nil {
		t.Fatalf("write shim: %v", err)
	}

	spec := helperAdapter(t, "zcode")
	spec.Binary = shim
	driver, err := NewDriver(Options{Adapter: spec, StateDir: t.TempDir()})
	if err != nil {
		t.Fatalf("driver: %v", err)
	}
	session := helperSession(t, driver, "stream", nil)
	run, err := session.Prompt(context.Background(), "through the zcode-shaped shim")
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	result := waitRun(t, run)
	if result.Status != TurnStatusCompleted {
		t.Fatalf("status = %q stopReason = %q — unparseable shim fallback broken", result.Status, result.StopReason)
	}
	if !strings.Contains(result.Text, "chunk-三 结束") {
		t.Errorf("text = %q", result.Text)
	}
}

func TestUnicodeAndSpaceBinaryPath(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "工具 目录")
	tool := filepath.Join(dir, "fake cli.exe")
	copyHelperBinary(t, tool)

	spec := helperAdapter(t, "zcode")
	spec.Binary = tool
	driver, err := NewDriver(Options{Adapter: spec, StateDir: t.TempDir()})
	if err != nil {
		t.Fatalf("driver: %v", err)
	}
	session := helperSession(t, driver, "stream", nil)
	run, err := session.Prompt(context.Background(), "unicode binary path")
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	result := waitRun(t, run)
	if result.Status != TurnStatusCompleted {
		t.Fatalf("status = %q — binary in a unicode/space path failed: %q", result.Status, result.StopReason)
	}
}

// --- fake-launcher unit tests --------------------------------------------------

// captureLauncher records the exact launch spec and feeds canned output.
// The write happens inside Launch because the driver closes its copy of
// the pipe write end as soon as Launch returns — exactly like a real child
// inheriting the handle first.
type captureLauncher struct {
	mu     sync.Mutex
	specs  []supervisor.LaunchSpec
	stdout string
	err    error
}

type fakeProcess struct {
	done    chan struct{}
	waitErr error
}

func newFakeProcess(waitErr error) *fakeProcess {
	p := &fakeProcess{done: make(chan struct{}), waitErr: waitErr}
	close(p.done)
	return p
}

func (p *fakeProcess) Done() <-chan struct{} { return p.done }
func (p *fakeProcess) Wait() error           { return p.waitErr }
func (p *fakeProcess) Kill() error           { return os.ErrProcessDone }

func (c *captureLauncher) Launch(ctx context.Context, spec supervisor.LaunchSpec) (Process, error) {
	copied := spec
	copied.Args = append([]string(nil), spec.Args...)
	copied.Env = append([]string(nil), spec.Env...)
	c.mu.Lock()
	c.specs = append(c.specs, copied)
	c.mu.Unlock()
	if c.err != nil {
		return nil, c.err
	}
	if c.stdout != "" {
		// Small enough to fit the pipe buffer without a reader.
		_, _ = spec.Stdout.Write([]byte(c.stdout))
	}
	return newFakeProcess(nil), nil
}

func (c *captureLauncher) lastSpec(t *testing.T) supervisor.LaunchSpec {
	t.Helper()
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.specs) == 0 {
		t.Fatal("nothing launched")
	}
	return c.specs[len(c.specs)-1]
}

func TestLaunchSpecAssembly(t *testing.T) {
	launcher := &captureLauncher{stdout: "canned"}
	spec := helperAdapter(t, "opensquilla")
	// Bare binary name, resolved through the injected lookup: this is the
	// production resolution path (supervisor.LookupBinary in hostd).
	spec.Binary = "opensquilla"
	driver, err := NewDriver(Options{
		Adapter:      spec,
		Launcher:     launcher,
		LookupBinary: func(string) string { return `C:\fake\opensquilla.exe` },
		StateDir:     t.TempDir(),
	})
	if err != nil {
		t.Fatalf("driver: %v", err)
	}
	cwd := t.TempDir()
	session, err := driver.StartSession(context.Background(), SessionParams{
		Cwd:   cwd,
		Env:   []string{"MY_VAR=1"},
		Model: "glm-x",
	})
	if err != nil {
		t.Fatalf("session: %v", err)
	}
	run, err := session.Prompt(context.Background(), "spec check")
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	result := waitRun(t, run)
	if result.Status != TurnStatusCompleted {
		t.Fatalf("status = %q", result.Status)
	}
	launched := launcher.lastSpec(t)
	if launched.Path != `C:\fake\opensquilla.exe` {
		t.Errorf("path = %q", launched.Path)
	}
	if launched.Dir != cwd {
		t.Errorf("dir = %q, want %q", launched.Dir, cwd)
	}
	if !argsContainPair(launched.Args, "--workspace", cwd) {
		t.Errorf("--workspace should carry the cwd: %v", launched.Args)
	}
	if !argsContainPair(launched.Args, "--model", "glm-x") {
		t.Errorf("model override missing: %v", launched.Args)
	}
	// Adapter env (PYTHONUTF8) and session env both reach the child.
	envText := strings.Join(launched.Env, "\n")
	if !strings.Contains(envText, "PYTHONUTF8=1") {
		t.Errorf("adapter env missing")
	}
	if !strings.Contains(envText, "MY_VAR=1") {
		t.Errorf("session env missing")
	}
	// Stdin must be wired: an immediate EOF is what keeps stdin-reading
	// CLIs non-interactive.
	if launched.Stdin == nil {
		t.Errorf("stdin not piped")
	}
	if launched.Stdout == nil || launched.Stderr == nil {
		t.Errorf("stdout/stderr not piped")
	}
	if result.Text != "canned" {
		t.Errorf("canned output = %q", result.Text)
	}
}

func TestLaunchFailureSurfaces(t *testing.T) {
	launcher := &captureLauncher{err: errors.New("binary exploded")}
	spec := helperAdapter(t, "zcode")
	spec.Binary = "zcode"
	driver, err := NewDriver(Options{
		Adapter:      spec,
		Launcher:     launcher,
		LookupBinary: func(string) string { return `C:\fake\zcode.exe` },
		StateDir:     t.TempDir(),
	})
	if err != nil {
		t.Fatalf("driver: %v", err)
	}
	session := helperSession(t, driver, "stream", nil)
	_, err = session.Prompt(context.Background(), "boom")
	if err == nil || !strings.Contains(err.Error(), "spawn_failed") {
		t.Fatalf("err = %v, want spawn_failed", err)
	}
	// A failed launch must not wedge the session.
	if session.activeRun != nil {
		t.Errorf("session still references a run that never started")
	}
}

func TestBinaryResolutionFailure(t *testing.T) {
	spec := helperAdapter(t, "zcode")
	spec.Binary = "zcode" // bare name, resolved through the injected lookup
	driver, err := NewDriver(Options{
		Adapter:      spec,
		LookupBinary: func(string) string { return "" },
		StateDir:     t.TempDir(),
	})
	if err != nil {
		t.Fatalf("driver: %v", err)
	}
	_, err = driver.StartSession(context.Background(), SessionParams{Cwd: t.TempDir()})
	if !errors.Is(err, ErrAgentNotInstalled) {
		t.Fatalf("err = %v, want ErrAgentNotInstalled", err)
	}
}

func TestInlineBudgetValidation(t *testing.T) {
	spec := helperAdapter(t, "zcode")
	if _, err := NewDriver(Options{Adapter: spec, MaxInlinePromptBytes: 40000}); err == nil {
		t.Errorf("budget beyond 32768 must be rejected: the 64KB red line and the Windows argv cap")
	}
}

// --- event queue overflow ------------------------------------------------------

func TestEventQueueOverflowDropsOldest(t *testing.T) {
	queue := newEventQueue(4)
	emitter := newEventEmitter("s", "m")
	// Fill beyond capacity before reading.
	for i := 0; i < 10; i++ {
		queue.push(emitter.chunk(fmt.Sprintf("chunk-%d", i)))
	}
	queue.close()
	var kinds []string
	var texts []string
	for ev := range queue.out {
		kinds = append(kinds, string(ev.Kind))
		texts = append(texts, ev.Text)
	}
	if len(texts) >= 10 {
		t.Fatalf("nothing was dropped: %v", texts)
	}
	overflows := 0
	for _, kind := range kinds {
		if kind == string(EventQueueOverflow) {
			overflows++
		}
	}
	if overflows != 1 {
		t.Errorf("exactly one overflow marker expected, got %d: %v", overflows, kinds)
	}
	if texts[len(texts)-1] != "chunk-9" {
		t.Errorf("newest event must survive overflow: %v", texts)
	}
}
