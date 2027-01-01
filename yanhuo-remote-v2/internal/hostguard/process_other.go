//go:build !windows

package hostguard

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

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
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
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
	proc, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	return proc.Signal(syscall.Signal(0)) == nil
}

func killProcess(pid int) error {
	if pid <= 1 {
		return fmt.Errorf("refusing to kill invalid pid %d", pid)
	}
	return syscall.Kill(pid, syscall.SIGKILL)
}
