//go:build windows

package control

import (
	"os/exec"
	"syscall"
)

func configureHiddenWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}
