//go:build !windows

package supervisor

import (
	"os/exec"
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
	if err := cmd.Start(); err != nil {
		return nil, processTreeControl{}, err
	}
	return cmd, processTreeControl{}, nil
}
