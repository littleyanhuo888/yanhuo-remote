//go:build !windows

package supervisor

import (
	"errors"
	"os/exec"
	"syscall"
)

func resolveLaunchCommand(spec LaunchSpec) launchPlan {
	path := spec.Path
	if resolved, err := exec.LookPath(spec.Path); err == nil {
		path = absolutePath(resolved)
	}
	return launchPlan{
		path: path,
		args: append([]string(nil), spec.Args...),
	}
}

func startProcess(plan launchPlan, spec LaunchSpec) (*exec.Cmd, processTreeControl, error) {
	cmd := newExecCommand(plan, spec)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, processTreeControl{}, err
	}
	killGroup := func() error {
		err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		if errors.Is(err, syscall.ESRCH) {
			return nil
		}
		return err
	}
	return cmd, processTreeControl{
		kill:  killGroup,
		close: killGroup,
	}, nil
}
