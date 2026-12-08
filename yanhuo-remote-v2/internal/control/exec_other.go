//go:build !windows

package control

import "os/exec"

func configureHiddenWindow(cmd *exec.Cmd) {}
