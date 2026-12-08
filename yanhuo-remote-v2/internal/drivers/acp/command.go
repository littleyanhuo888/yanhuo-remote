package acp

import (
	"context"
	"io"
	"os"

	"yanhuo-remote-v2/internal/supervisor"
)

// CommandSpec describes the agent process to launch: the ACP adapter
// binary plus its arguments, e.g. {"claude-agent-acp", nil} or
// {"gemini", ["--acp"]} or {"opencode", ["acp"]}.
// Reference for the per-agent commands: acpCatalogue.ts:27-71.
type CommandSpec struct {
	Path string
	Args []string
	// Dir is the session cwd the agent works in.
	Dir string
	// Env is the process environment. Entries override the inherited environment.
	Env []string
}

// Command is a running agent process with piped stdio.
type Command interface {
	// Stdin is the write end of the JSON-RPC channel.
	Stdin() io.WriteCloser
	// Stdout carries newline-delimited JSON-RPC frames.
	Stdout() io.ReadCloser
	// Stderr is the agent's own log output; it is drained, never parsed.
	Stderr() io.ReadCloser
	// PID is the OS process id, or 0 when unknown.
	PID() int
	// Wait blocks until the process exits and reaps it.
	Wait() error
	// Kill terminates the process immediately, its tree where the platform
	// abstraction allows it.
	Kill() error
}

// CommandFactory starts agent processes. hostd injects the implementation;
// tests can replace it with in-memory fake agents.
type CommandFactory interface {
	Start(ctx context.Context, spec CommandSpec) (Command, error)
}

// CommandFactoryFunc adapts a plain function, which is what tests use to
// inject in-memory fake agents.
type CommandFactoryFunc func(ctx context.Context, spec CommandSpec) (Command, error)

func (f CommandFactoryFunc) Start(ctx context.Context, spec CommandSpec) (Command, error) {
	return f(ctx, spec)
}

// ExecCommandFactory is the production factory. It delegates all platform
// process behavior to internal/supervisor: npm shim resolution, Windows Job
// Object process-tree ownership, hidden windows, and environment merging.
type ExecCommandFactory struct{}

func (ExecCommandFactory) Start(ctx context.Context, spec CommandSpec) (Command, error) {
	stdinRead, stdinWrite, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	stdoutRead, stdoutWrite, err := os.Pipe()
	if err != nil {
		_ = stdinRead.Close()
		_ = stdinWrite.Close()
		return nil, err
	}
	stderrRead, stderrWrite, err := os.Pipe()
	if err != nil {
		_ = stdinRead.Close()
		_ = stdinWrite.Close()
		_ = stdoutRead.Close()
		_ = stdoutWrite.Close()
		return nil, err
	}

	closeAll := func() {
		_ = stdinRead.Close()
		_ = stdinWrite.Close()
		_ = stdoutRead.Close()
		_ = stdoutWrite.Close()
		_ = stderrRead.Close()
		_ = stderrWrite.Close()
	}

	result, err := supervisor.Launch(ctx, supervisor.LaunchSpec{
		Path:   spec.Path,
		Args:   spec.Args,
		Dir:    spec.Dir,
		Env:    spec.Env,
		Stdin:  stdinRead,
		Stdout: stdoutWrite,
		Stderr: stderrWrite,
	})
	if err != nil {
		closeAll()
		return nil, err
	}

	// These ends belong to the child side of the pipes. The parent must not
	// keep them open, or stdout/stderr EOF and stdin lifetime are wrong.
	_ = stdinRead.Close()
	_ = stdoutWrite.Close()
	_ = stderrWrite.Close()

	return &supervisorCommand{
		result: result,
		stdin:  stdinWrite,
		stdout: stdoutRead,
		stderr: stderrRead,
	}, nil
}

type supervisorCommand struct {
	result *supervisor.LaunchResult
	stdin  io.WriteCloser
	stdout io.ReadCloser
	stderr io.ReadCloser
}

func (c *supervisorCommand) Stdin() io.WriteCloser { return c.stdin }
func (c *supervisorCommand) Stdout() io.ReadCloser { return c.stdout }
func (c *supervisorCommand) Stderr() io.ReadCloser { return c.stderr }
func (c *supervisorCommand) PID() int              { return c.result.PID }
func (c *supervisorCommand) Wait() error           { return c.result.Wait() }
func (c *supervisorCommand) Kill() error           { return c.result.Kill() }
