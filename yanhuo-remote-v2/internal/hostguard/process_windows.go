//go:build windows

package hostguard

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"unsafe"
)

const (
	createNewProcessGroup = 0x00000200
	createNoWindow        = 0x08000000
	processQueryLimited   = 0x1000
	stillActiveExitCode   = 259
)

var procGetExitCodeProcess = kernel32DLL.NewProc("GetExitCodeProcess")

type osManagedProcess struct {
	cmd *exec.Cmd
	log *os.File
}

func (p *osManagedProcess) PID() int { return p.cmd.Process.Pid }
func (p *osManagedProcess) Wait() error {
	err := p.cmd.Wait()
	if p.log != nil {
		_ = p.log.Close()
	}
	return err
}
func (p *osManagedProcess) Kill() error { return killProcess(p.cmd.Process.Pid) }

// spawnDetached starts host-service WITHOUT a Job Object so that:
// 1. pty-daemon survives host-service restarts, and
// 2. host-service survives hostd guard crashes/restarts.
func spawnDetached(cfg LaunchConfig) (ManagedProcess, error) {
	logFile, err := openRotatingLog(cfg.LogFile, DefaultMaxLogBytes)
	if err != nil {
		return nil, fmt.Errorf("open log: %w", err)
	}
	cmd := exec.Command(cfg.Program, cfg.Script)
	if cfg.Cwd != "" {
		cmd.Dir = cfg.Cwd
	} else {
		cmd.Dir = filepath.Dir(cfg.Program)
	}
	cmd.Env = buildChildEnv(cfg)
	cmd.Stdin = nil
	if logFile != nil {
		cmd.Stdout = logFile
		cmd.Stderr = logFile
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: createNewProcessGroup | createNoWindow,
	}
	if err := cmd.Start(); err != nil {
		if logFile != nil {
			_ = logFile.Close()
		}
		return nil, err
	}
	return &osManagedProcess{cmd: cmd, log: logFile}, nil
}

func isProcessAlive(pid int) bool {
	if pid <= 1 {
		return false
	}
	h, err := syscall.OpenProcess(processQueryLimited, false, uint32(pid))
	if err != nil {
		return false
	}
	defer syscall.CloseHandle(h)
	var code uint32
	r, _, _ := procGetExitCodeProcess.Call(uintptr(h), uintptr(unsafe.Pointer(&code)))
	if r == 0 {
		return false
	}
	return code == stillActiveExitCode
}

func killProcess(pid int) error {
	if pid <= 1 {
		return fmt.Errorf("refusing to kill invalid pid %d", pid)
	}
	proc, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	return proc.Kill()
}
