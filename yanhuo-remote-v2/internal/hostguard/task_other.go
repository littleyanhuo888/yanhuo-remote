//go:build !windows

package hostguard

import (
	"fmt"
	"path/filepath"
)

func InstallTask(taskName, hostDir, homeDir, _ string) (*TaskStatus, error) {
	return nil, fmt.Errorf("scheduled task install is only supported on Windows")
}

func UninstallTask(_, _ string) error {
	return fmt.Errorf("scheduled task uninstall is only supported on Windows")
}

func QueryTaskStatus(taskName, hostDir, homeDir string) *TaskStatus {
	taskName, hostDir, homeDir, _ = validateTaskOptions(taskName, hostDir, homeDir)
	status := &TaskStatus{
		TaskName: taskName,
		HostDir:  hostDir,
		HostdExe: filepath.Join(hostDir, "hostd"),
		HomeDir:  homeDir,
	}
	if info, err := ReadGuardInfo(homeDir); err == nil && isProcessAlive(info.PID) {
		status.Guard = info
		if snap, err := FetchGuardStatus(info); err == nil {
			status.Snapshot = snap
		}
	}
	return status
}
