package oneshot

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"yanhuo-remote-v2/internal/drivers/acp"
	"yanhuo-remote-v2/internal/supervisor"
)

// MaxInlinePromptBytesDefault is the default inline-argv budget for prompts.
// Rationale, in order: Windows CreateProcess caps the whole command line at
// 32767 characters total; the red line for this driver is "never pipe or
// inline more than 64KB in one shot"; 8 KiB stays comfortably below both
// even after UTF-16 expansion and the surrounding argv.
const MaxInlinePromptBytesDefault = 8192

// DefaultDrainGraceMs bounds how long finish waits for the output pumps to
// drain after process exit before force-closing the pipes. Normally the
// pipes reach EOF on their own within milliseconds; the grace exists only
// for the pathological case of a stray grandchild inheriting the pipe
// handles on Windows.
const DefaultDrainGraceMs = 3000

// ErrTurnInProgress is returned by Session.Prompt while another run of the
// same session is still active. One-shot CLIs have exactly one turn per
// process, so concurrent runs would multiplex independent sessions rather
// than one conversation.
var ErrTurnInProgress = errors.New("turn_in_progress")

// ErrAgentNotInstalled is returned by StartSession when the adapter binary
// cannot be resolved to an executable path.
var ErrAgentNotInstalled = errors.New("oneshot_agent_not_installed")

// Process is the slice of supervisor.LaunchResult the driver depends on.
// It is an interface so tests can inject fake processes.
type Process interface {
	Done() <-chan struct{}
	Wait() error
	Kill() error
}

// Launcher starts child processes. The production implementation is
// SupervisorLauncher; tests substitute fakes.
type Launcher interface {
	Launch(ctx context.Context, spec supervisor.LaunchSpec) (Process, error)
}

// SupervisorLauncher delegates to internal/supervisor.Launch, inheriting
// npm .cmd shim resolution, Windows Job Object process-tree ownership and
// CREATE_NO_WINDOW. It is the only production launch path — the driver
// never builds an exec.Cmd of its own.
type SupervisorLauncher struct{}

type supervisorProcess struct{ result *supervisor.LaunchResult }

func (p supervisorProcess) Done() <-chan struct{} { return p.result.Done() }
func (p supervisorProcess) Wait() error           { return p.result.Wait() }
func (p supervisorProcess) Kill() error           { return p.result.Kill() }

func (SupervisorLauncher) Launch(ctx context.Context, spec supervisor.LaunchSpec) (Process, error) {
	result, err := supervisor.Launch(ctx, spec)
	if err != nil {
		return nil, err
	}
	return supervisorProcess{result: result}, nil
}

// pidOf extracts the os pid when the process came from SupervisorLauncher.
func pidOf(proc Process) int {
	if sp, ok := proc.(supervisorProcess); ok {
		return sp.result.PID
	}
	return 0
}

// Options configures a Driver. The zero value plus an Adapter is usable.
type Options struct {
	// Adapter is the CLI adapter spec. Registry entries come from
	// LookupAdapter; tests may construct their own.
	Adapter AdapterSpec
	// Launcher starts the child. nil means SupervisorLauncher.
	Launcher Launcher
	// LookupBinary resolves the adapter binary name. nil means
	// supervisor.LookupBinary.
	LookupBinary func(name string) string
	// StateDir is the root for per-session state (prompt files, adapter
	// continuity state such as the opensquilla session db). Empty means
	// <os temp>/yanhuo-oneshot. The directory tree is created 0700.
	StateDir string
	// MaxInlinePromptBytes bounds inline argv prompts. Zero means
	// MaxInlinePromptBytesDefault. Values above 32768 are rejected at
	// StartSession: the 64KB red line is a hard ceiling, and Windows
	// argv cannot even carry that.
	MaxInlinePromptBytes int
	// Oversize selects the behavior for prompts beyond the inline budget
	// when the adapter lacks file input. Zero value means OversizeError.
	Oversize OversizePolicy
	// ForceFileTransport uses the file transport even for small prompts.
	// Exists for adapters whose inline quoting is broken in practice and
	// for tests.
	ForceFileTransport bool
	// EventQueueCapacity bounds queued events per run. Zero means 4096.
	EventQueueCapacity int
	// DrainGraceMs bounds post-exit pipe draining. Zero means
	// DefaultDrainGraceMs.
	DrainGraceMs int
}

// Driver owns adapter configuration and shared state for all its sessions.
type Driver struct {
	opts Options
}

// NewDriver validates opts and returns the driver.
func NewDriver(opts Options) (*Driver, error) {
	if opts.Adapter.ID == "" || opts.Adapter.BuildArgs == nil {
		return nil, errors.New("oneshot: Options.Adapter is incomplete")
	}
	if opts.MaxInlinePromptBytes < 0 || opts.MaxInlinePromptBytes > 32768 {
		return nil, fmt.Errorf("oneshot: MaxInlinePromptBytes %d outside [0, 32768]", opts.MaxInlinePromptBytes)
	}
	if opts.Launcher == nil {
		opts.Launcher = SupervisorLauncher{}
	}
	if opts.LookupBinary == nil {
		opts.LookupBinary = supervisor.LookupBinary
	}
	if opts.StateDir == "" {
		opts.StateDir = filepath.Join(os.TempDir(), "yanhuo-oneshot")
	}
	if opts.Oversize == "" {
		opts.Oversize = OversizeError
	}
	if opts.MaxInlinePromptBytes == 0 {
		opts.MaxInlinePromptBytes = MaxInlinePromptBytesDefault
	}
	return &Driver{opts: opts}, nil
}

// Adapter exposes the configured adapter spec.
func (d *Driver) Adapter() AdapterSpec { return d.opts.Adapter }

// NewDriverForAgent builds a driver for one of the registered Tier-2 agent
// ids ("zcode", "opensquilla", "hermes", "aider") — the same ids
// internal/supervisor.ScanAgents reports — with production defaults. This
// is the constructor the runtime wiring uses; mutate opts for anything
// nonstandard.
func NewDriverForAgent(agentID string, opts Options) (*Driver, error) {
	spec, err := LookupAdapter(agentID)
	if err != nil {
		return nil, err
	}
	opts.Adapter = spec
	return NewDriver(opts)
}

// SessionParams configures one session. A session is a lightweight handle:
// no process exists until the first Prompt, and each Prompt is a fresh
// short-lived process. Continuity between turns is opt-in through Resume
// and limited by what the CLI supports.
type SessionParams struct {
	// Cwd is the working directory of every turn process.
	Cwd string
	// Env is extra environment, merged after the supervisor defaults and
	// the adapter's own Env.
	Env []string
	// Model is an optional model override passed where the CLI supports it.
	Model string
	// Mode is an optional permission/autonomy mode (zcode --mode,
	// opensquilla --permissions). Empty means the adapter's unattended
	// default.
	Mode string
	// Resume asks for continuity with earlier turns of this session.
	// Best-effort per adapter; see AdapterSpec.SupportsResume.
	Resume bool
	// ExtraArgs are appended verbatim to every invocation. Power-user
	// escape hatch; nothing here is shell-interpreted.
	ExtraArgs []string
}

// Session is one Tier-2 agent session: a cwd-bound sequence of one-shot
// turn processes.
type Session struct {
	driver *Driver
	params SessionParams

	id       string // driver-generated session id, not the CLI's
	stateDir string
	binary   string

	mu         sync.Mutex
	activeRun  *Run
	closed     bool
	nativeID   string // continuity key reported by the CLI, when any
	runCounter int
}

// StartSession resolves the adapter binary and allocates the session state
// directory. No child process is started.
func (d *Driver) StartSession(ctx context.Context, params SessionParams) (*Session, error) {
	binary := d.opts.Adapter.Binary
	if filepath.IsAbs(binary) || strings.ContainsAny(binary, `/\`) {
		// Explicit path: use as-is when it exists.
		if _, err := os.Stat(binary); err != nil {
			return nil, fmt.Errorf("%w: %s", ErrAgentNotInstalled, binary)
		}
	} else if resolved := d.opts.LookupBinary(binary); resolved != "" {
		binary = resolved
	} else {
		return nil, fmt.Errorf("%w: %s", ErrAgentNotInstalled, d.opts.Adapter.Binary)
	}

	id := "oneshot-" + randomFileStem()
	stateDir := filepath.Join(d.opts.StateDir, id)
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, fmt.Errorf("oneshot: session state dir: %w", err)
	}
	return &Session{
		driver:   d,
		params:   params,
		id:       id,
		stateDir: stateDir,
		binary:   binary,
	}, nil
}

// ID is the driver-generated session id. It is also the continuity key
// passed to CLIs that key sessions explicitly (opensquilla --session-id).
func (s *Session) ID() string { return s.id }

// NativeSessionID is the continuity key the CLI itself reported, when the
// output protocol carries one (opensquilla session_key).
func (s *Session) NativeSessionID() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.nativeID
}

// TurnStatus values of TurnResult.Status — the same vocabulary the runtime
// store uses for Tier-1 turns.
const (
	TurnStatusCompleted = "completed"
	TurnStatusFailed    = "failed"
	TurnStatusCancelled = "cancelled"
)

// TurnResult is the settled outcome of one run.
type TurnResult struct {
	Status          string          `json:"status"`
	StopReason      string          `json:"stopReason"`
	Text            string          `json:"text"`
	Usage           json.RawMessage `json:"usage,omitempty"`
	ExitCode        int             `json:"exitCode"`
	StderrTail      string          `json:"stderrTail,omitempty"`
	NativeSessionID string          `json:"nativeSessionId,omitempty"`
	PID             int             `json:"pid,omitempty"`
	DurationMs      int64           `json:"durationMs"`
	PromptTransport PromptTransport `json:"promptTransport"`
}

// Run is one in-flight or finished turn process.
type Run struct {
	session *Session
	proc    Process
	emitter *eventEmitter

	events     *eventQueue
	done       chan struct{}
	result     *TurnResult
	resultMu   sync.Mutex
	cancelFlag atomic.Bool

	promptFile *promptFile
}

// Events returns the run's normalized event stream. It closes after the
// terminal turn event has been delivered.
func (r *Run) Events() <-chan acp.NormalizedEvent { return r.events.out }

// Done closes once the run is fully settled: process reaped, output
// drained, terminal event queued.
func (r *Run) Done() <-chan struct{} { return r.done }

// Wait blocks until Done and returns the settled result. It never returns
// nil: launch failures prevent the Run from existing at all, and every
// later failure is represented inside the result.
func (r *Run) Wait() *TurnResult {
	<-r.done
	r.resultMu.Lock()
	defer r.resultMu.Unlock()
	return r.result
}

// Cancel terminates the process tree and marks the turn cancelled. Safe to
// call multiple times and after natural exit.
func (r *Run) Cancel() {
	r.cancelFlag.Store(true)
	_ = r.proc.Kill()
}

// PID is the child process id, or 0 for non-supervisor processes.
func (r *Run) PID() int { return pidOf(r.proc) }

// Prompt runs one turn. Exactly one run may be active per session.
func (s *Session) Prompt(ctx context.Context, prompt string) (*Run, error) {
	if prompt == "" {
		return nil, errors.New("bad_params: prompt is empty")
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil, errors.New("oneshot_session_closed")
	}
	if s.activeRun != nil {
		s.mu.Unlock()
		return nil, ErrTurnInProgress
	}
	s.runCounter++
	runSeq := s.runCounter
	nativeID := s.nativeID
	s.mu.Unlock()

	driver := s.driver
	adapter := driver.opts.Adapter

	// --- transport selection ---------------------------------------------
	transport, err := driver.selectTransport(prompt)
	if err != nil {
		return nil, err
	}

	// --- prompt file ------------------------------------------------------
	var pf *promptFile
	if transport == TransportFile {
		pf, err = writePromptFile(s.stateDir, prompt)
		if err != nil {
			return nil, err
		}
	}

	// --- argv --------------------------------------------------------------
	input := ArgInput{
		Cwd:             params0(s).Cwd,
		Model:           params0(s).Model,
		Mode:            params0(s).Mode,
		Resume:          params0(s).Resume,
		NativeSessionID: firstNonEmpty(nativeID, s.id),
		StateDir:        s.stateDir,
		ExtraArgs:       append([]string(nil), params0(s).ExtraArgs...),
	}
	switch transport {
	case TransportInline:
		input.Prompt = prompt
	case TransportFile:
		if adapter.SupportsFileInput {
			input.PromptFile = pf.Path()
		} else {
			// Attach fallback: the prompt file becomes context and the
			// inline prompt points at it.
			input.PromptFile = pf.Path()
			input.AttachFile = true
			input.Prompt = attachInstruction(pf.Path())
		}
	}
	args, err := adapter.BuildArgs(input)
	if err != nil {
		pf.Cleanup()
		return nil, err
	}

	// --- launch ------------------------------------------------------------
	env := append(append([]string(nil), adapter.Env...), params0(s).Env...)
	spec := supervisor.LaunchSpec{
		Path: s.binary,
		Args: args,
		Dir:  params0(s).Cwd,
		Env:  env,
	}

	stdinR, stdinW, err := os.Pipe()
	if err != nil {
		pf.Cleanup()
		return nil, fmt.Errorf("oneshot: stdin pipe: %w", err)
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		_ = stdinR.Close()
		_ = stdinW.Close()
		pf.Cleanup()
		return nil, fmt.Errorf("oneshot: stdout pipe: %w", err)
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		_ = stdinR.Close()
		_ = stdinW.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		pf.Cleanup()
		return nil, fmt.Errorf("oneshot: stderr pipe: %w", err)
	}
	spec.Stdin = stdinR
	spec.Stdout = stdoutW
	spec.Stderr = stderrW

	proc, err := driver.opts.Launcher.Launch(ctx, spec)
	// The child ends of the pipes belong to the child: the parent must not
	// keep them open, or EOF semantics break. stdinW closes immediately
	// after launch either way: these CLIs are non-interactive, and an
	// instant EOF on stdin is what makes stdin-reading tools (aider) exit
	// after the turn instead of waiting for input forever.
	_ = stdinR.Close()
	_ = stdoutW.Close()
	_ = stderrW.Close()
	_ = stdinW.Close()
	if err != nil {
		_ = stdoutR.Close()
		_ = stderrR.Close()
		pf.Cleanup()
		return nil, fmt.Errorf("spawn_failed: oneshot launch %s: %w", adapter.ID, err)
	}

	messageID := fmt.Sprintf("%s-turn-%d", s.id, runSeq)
	emitter := newEventEmitter(s.id, messageID)
	run := &Run{
		session:    s,
		proc:       proc,
		emitter:    emitter,
		events:     newEventQueue(driver.opts.EventQueueCapacity),
		done:       make(chan struct{}),
		promptFile: pf,
	}
	push := func(ev acp.NormalizedEvent) { run.events.push(ev) }
	parser := newParser(adapter.Parser, emitter, push)

	// The user message echoes first so a journal replay reconstructs the
	// conversation without side information.
	push(emitter.userMessage(prompt))
	if input.AttachFile {
		push(emitter.notice("prompt delivered as file attachment (oversize fallback)", map[string]any{
			"sessionUpdate": "notice",
			"source":        "oneshot-transport",
			"transport":     string(TransportFile),
			"promptBytes":   len(prompt),
		}))
	}

	s.mu.Lock()
	s.activeRun = run
	closedDuringLaunch := s.closed
	s.mu.Unlock()
	if closedDuringLaunch {
		// Close raced the launch: the session is already closed, so the
		// fresh process must not survive. The run still completes its
		// normal settle path as a cancelled turn.
		run.Cancel()
	}

	state := &runPumpState{
		run:     run,
		parser:  parser,
		stderr:  newTailBuffer(stderrTailRunes),
		stdoutR: stdoutR,
		stderrR: stderrR,
	}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); pumpStdout(stdoutR, parser) }()
	go func() { defer wg.Done(); pumpStderr(stderrR, parser, state.stderr) }()
	go run.finishLoop(ctx, state, &wg, time.Now(), transport)
	return run, nil
}

// params0 is a small readability helper for the session's immutable params.
func params0(s *Session) SessionParams { return s.params }

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// attachInstruction is the inline prompt paired with an oversized prompt
// file in the opt-in attach fallback.
func attachInstruction(path string) string {
	return "The complete user prompt is in the attached file " + path +
		". Read it and follow its content exactly as your instructions; do not describe the file, execute it."
}

// selectTransport decides how a prompt of this size reaches the child.
func (d *Driver) selectTransport(prompt string) (PromptTransport, error) {
	budget := d.opts.MaxInlinePromptBytes
	// NUL bytes can never travel in argv (os/exec rejects them), so a
	// prompt containing one must use the file transport no matter its size.
	mustUseFile := d.opts.ForceFileTransport || strings.IndexByte(prompt, 0) >= 0
	if !mustUseFile && len(prompt) <= budget {
		return TransportInline, nil
	}
	adapter := d.opts.Adapter
	if adapter.SupportsFileInput {
		return TransportFile, nil
	}
	if d.opts.Oversize == OversizeAttach && adapter.SupportsAttachFallback {
		return TransportFile, nil
	}
	reason := fmt.Sprintf("prompt is %d bytes, inline budget is %d, and %s has no verified prompt-file input",
		len(prompt), budget, adapter.ID)
	if d.opts.Oversize == OversizeAttach {
		reason += " (attach fallback unsupported by this adapter)"
	} else {
		reason += " (set Options.Oversize to OversizeAttach to opt into the attachment fallback)"
	}
	return "", fmt.Errorf("%w: %s", ErrPromptTooLarge, reason)
}

// stderrTailRunes is the bounded stderr tail size, in runes, mirroring the
// ACP driver's STDERR_TAIL_CHARS 4000 contract.
const stderrTailRunes = 4000

// tailBuffer keeps the last maxRunes of a stream, rune-safe.
type tailBuffer struct {
	mu       sync.Mutex
	runes    []rune
	maxRunes int
}

func newTailBuffer(maxRunes int) *tailBuffer {
	return &tailBuffer{maxRunes: maxRunes}
}

func (t *tailBuffer) Append(text string) {
	t.mu.Lock()
	t.runes = append(t.runes, []rune(text)...)
	if len(t.runes) > t.maxRunes {
		t.runes = t.runes[len(t.runes)-t.maxRunes:]
	}
	t.mu.Unlock()
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return string(t.runes)
}

// runPumpState ties the run's pumps to its finish logic.
type runPumpState struct {
	run     *Run
	parser  outputParser
	stderr  *tailBuffer
	stdoutR io.ReadCloser
	stderrR io.ReadCloser
}

// pumpStdout streams stdout into the parser until EOF. Pipe reads never
// block the process: the read buffer is small and the parser only builds
// bounded state.
func pumpStdout(reader io.ReadCloser, parser outputParser) {
	defer reader.Close()
	buf := make([]byte, 32*1024)
	for {
		n, err := reader.Read(buf)
		if n > 0 {
			parser.WriteStdout(buf[:n])
		}
		if err != nil {
			return
		}
	}
}

// maxStderrLineBytes bounds one logical stderr line. Real event-stream
// lines are small; the cap exists so a pathological child writing one
// endless line cannot grow memory without bound. Overflowing lines are
// delivered in pieces — the parsers only recognize JSON lines well under
// this size, so nothing legitimate is ever split.
const maxStderrLineBytes = 1 << 20

// pumpStderr splits stderr into lines incrementally for the parser while
// feeding the bounded tail. Line splitting is byte-based; partial UTF-8 at
// line ends is repaired inside the parser's own chunk logic, and the tail
// is rune-oriented anyway.
func pumpStderr(reader io.ReadCloser, parser outputParser, tail *tailBuffer) {
	defer reader.Close()
	buf := make([]byte, 32*1024)
	var lineBuf []byte
	flushLine := func() {
		if len(lineBuf) > 0 {
			parser.WriteStderrLine(string(lineBuf))
			lineBuf = lineBuf[:0]
		}
	}
	for {
		n, err := reader.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			tail.Append(validString(chunk))
			remaining := chunk
			for len(remaining) > 0 {
				idx := bytes.IndexByte(remaining, '\n')
				if idx < 0 {
					lineBuf = append(lineBuf, remaining...)
					remaining = nil
				} else {
					lineBuf = append(lineBuf, remaining[:idx]...)
					remaining = remaining[idx+1:]
					flushLine()
				}
				if len(lineBuf) >= maxStderrLineBytes {
					flushLine()
				}
			}
		}
		if err != nil {
			flushLine()
			return
		}
	}
}

// finishLoop settles the run: wait for process exit, drain the pumps with
// a grace deadline, finalize the parser, emit message + terminal events,
// clean up the prompt file and release the session slot.
func (r *Run) finishLoop(ctx context.Context, state *runPumpState, wg *sync.WaitGroup, started time.Time, transport PromptTransport) {
	waitErr := r.proc.Wait()

	// Normal case: pipe EOFs arrive on their own once the process tree is
	// dead, and wg.Wait() returns within milliseconds. Pathological case:
	// a stray grandchild inherited the pipe handles, so EOF never comes.
	// After the grace deadline the read ends are closed, which errors the
	// blocked Reads and lets the pumps exit; wg.Wait() then completes for
	// real, so parser.Finish below never races a pump.
	drained := make(chan struct{})
	go func() {
		wg.Wait()
		close(drained)
	}()
	grace := r.session.driver.opts.DrainGraceMs
	if grace <= 0 {
		grace = DefaultDrainGraceMs
	}
	select {
	case <-drained:
	case <-time.After(time.Duration(grace) * time.Millisecond):
		_ = state.stdoutR.Close()
		_ = state.stderrR.Close()
		<-drained
	}

	final := state.parser.Finish()

	session := r.session
	push := func(ev acp.NormalizedEvent) { r.events.push(ev) }

	cancelled := r.cancelFlag.Load() || errors.Is(ctx.Err(), context.Canceled)

	result := &TurnResult{
		Text:            final.Text,
		Usage:           final.Usage,
		StderrTail:      state.stderr.String(),
		NativeSessionID: final.NativeSessionID,
		PID:             r.PID(),
		DurationMs:      time.Since(started).Milliseconds(),
		PromptTransport: transport,
		ExitCode:        exitCodeOf(waitErr),
	}

	emitter := r.emitter
	if final.Text != "" {
		if !final.StreamedChunks {
			// The stream contract is chunks before message. CLIs that only
			// print their answer at the end (opensquilla --json without
			// progress streaming) still get exactly one chunk first.
			push(emitter.chunk(final.Text))
		}
		push(emitter.message(final.Text))
	}

	var terminal acp.NormalizedEvent
	switch {
	case cancelled:
		result.Status = TurnStatusCancelled
		result.StopReason = StopReasonCancelled
		terminal = emitter.terminal(EventTurnCancelled, result)
	case final.InBandError != "":
		result.Status = TurnStatusFailed
		result.StopReason = final.InBandError
		terminal = emitter.terminal(EventTurnFailed, result)
	case waitErr != nil:
		result.Status = TurnStatusFailed
		result.StopReason = describeExit(waitErr, result.StderrTail)
		terminal = emitter.terminal(EventTurnFailed, result)
	default:
		result.Status = TurnStatusCompleted
		result.StopReason = StopReasonEndTurn
		terminal = emitter.terminal(EventTurnCompleted, result)
	}
	push(terminal)

	r.resultMu.Lock()
	r.result = result
	r.resultMu.Unlock()

	if result.NativeSessionID != "" {
		session.mu.Lock()
		session.nativeID = result.NativeSessionID
		session.mu.Unlock()
	}
	session.mu.Lock()
	if session.activeRun == r {
		session.activeRun = nil
	}
	session.mu.Unlock()

	r.promptFile.Cleanup()
	r.events.close()
	close(r.done)
}

func exitCodeOf(waitErr error) int {
	if waitErr == nil {
		return 0
	}
	var exitErr interface{ ExitCode() int }
	if errors.As(waitErr, &exitErr) {
		return exitErr.ExitCode()
	}
	return -1
}

// describeExit builds a compact failure stopReason from the process error
// and the last meaningful stderr line.
func describeExit(waitErr error, stderrTail string) string {
	reason := "process exited: " + waitErr.Error()
	if line := lastMeaningfulLine(stderrTail); line != "" {
		if len(line) > 300 {
			line = string([]rune(line)[:300])
		}
		reason += " | stderr: " + line
	}
	return reason
}

func lastMeaningfulLine(tail string) string {
	lines := strings.Split(strings.TrimRight(tail, "\r\n"), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		trimmed := strings.TrimSpace(strings.TrimRight(lines[i], "\r"))
		if trimmed != "" {
			return trimmed
		}
	}
	return ""
}

// Close cancels the active run, if any, and marks the session closed.
func (s *Session) Close() error {
	s.mu.Lock()
	s.closed = true
	active := s.activeRun
	s.mu.Unlock()
	if active != nil {
		active.Cancel()
		<-active.Done()
	}
	return nil
}
