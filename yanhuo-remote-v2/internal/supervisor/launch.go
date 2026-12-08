package supervisor

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync/atomic"
)

// LaunchSpec describes one child process. Env entries use KEY=VALUE form and
// override the inherited environment after the supervisor defaults are applied.
type LaunchSpec struct {
	Path   string
	Args   []string
	Dir    string
	Env    []string
	Stdin  io.Reader
	Stdout io.Writer
	Stderr io.Writer
}

// LaunchResult is a started child process. Wait is safe to call more than
// once; the process is reaped even if the caller only uses Done.
type LaunchResult struct {
	PID        int
	Executable string
	Arguments  []string
	Shim       *ShimResolution

	cmd     *exec.Cmd
	tree    processTreeControl
	done    chan struct{}
	waitErr error
	killed  atomic.Bool
}

type launchPlan struct {
	path string
	args []string
	shim *ShimResolution
}

type processTreeControl struct {
	kill  func() error
	close func() error
}

var (
	errEmptyLaunchPath = errors.New("launch path is empty")
	errProcessKilled   = errors.New("process killed")
)

// Launch starts spec as a direct child process. On Windows the process is
// assigned to a kill-on-close Job Object before its first thread is resumed.
func Launch(ctx context.Context, spec LaunchSpec) (*LaunchResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if spec.Path == "" {
		return nil, errEmptyLaunchPath
	}
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	default:
	}

	plan := resolveLaunchCommand(spec)
	cmd, tree, err := startProcess(plan, spec)
	if err != nil {
		return nil, err
	}

	result := &LaunchResult{
		PID:        cmd.Process.Pid,
		Executable: plan.path,
		Arguments:  append([]string(nil), plan.args...),
		Shim:       plan.shim,
		cmd:        cmd,
		tree:       tree,
		done:       make(chan struct{}),
	}
	go result.waitAndClose()

	if ctx.Done() != nil {
		go func() {
			select {
			case <-ctx.Done():
				_ = result.Kill()
			case <-result.Done():
			}
		}()
	}
	return result, nil
}

// Done closes when the process exits and its process-tree resources are closed.
func (result *LaunchResult) Done() <-chan struct{} {
	return result.done
}

// Wait waits for the process to exit and reports the wait result. A process
// terminated through Kill never reports a nil success error here.
func (result *LaunchResult) Wait() error {
	<-result.done
	return result.waitErr
}

// Kill terminates the process. On Windows it closes the Job Object, which
// makes the kernel terminate the complete process tree.
func (result *LaunchResult) Kill() error {
	select {
	case <-result.done:
		return os.ErrProcessDone
	default:
	}
	result.killed.Store(true)
	var err error
	if result.tree.kill != nil {
		err = result.tree.kill()
	} else {
		err = result.cmd.Process.Kill()
	}
	if err != nil {
		result.killed.Store(false)
	}
	return err
}

func (result *LaunchResult) waitAndClose() {
	waitErr := result.cmd.Wait()
	if waitErr == nil && result.killed.Load() {
		waitErr = errProcessKilled
	}
	if result.tree.close != nil {
		if closeErr := result.tree.close(); waitErr == nil {
			waitErr = closeErr
		}
	}
	result.waitErr = waitErr
	close(result.done)
}

func newExecCommand(plan launchPlan, spec LaunchSpec) *exec.Cmd {
	cmd := exec.Command(plan.path, plan.args...)
	cmd.Dir = spec.Dir
	cmd.Env = buildLaunchEnvironment(spec.Env)
	cmd.Stdin = spec.Stdin
	cmd.Stdout = spec.Stdout
	cmd.Stderr = spec.Stderr
	return cmd
}

var defaultLaunchEnvironment = []string{
	"PYTHONUTF8=1",
	"PYTHONIOENCODING=utf-8",
	"LANG=C.UTF-8",
	"NO_COLOR=1",
}

func buildLaunchEnvironment(overrides []string) []string {
	return mergeEnvironment(os.Environ(), defaultLaunchEnvironment, overrides)
}

func mergeEnvironment(lists ...[]string) []string {
	order := make([]string, 0)
	values := make(map[string]string)
	for _, list := range lists {
		for _, item := range list {
			key, value, ok := strings.Cut(item, "=")
			if !ok || key == "" {
				continue
			}
			canonical := canonicalEnvironmentKey(key)
			if _, exists := values[canonical]; !exists {
				order = append(order, canonical)
			}
			values[canonical] = key + "=" + value
		}
	}

	out := make([]string, 0, len(order))
	for _, key := range order {
		out = append(out, values[key])
	}
	return out
}

func canonicalEnvironmentKey(key string) string {
	if runtime.GOOS == "windows" {
		return strings.ToUpper(key)
	}
	return key
}
