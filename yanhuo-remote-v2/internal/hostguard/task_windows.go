//go:build windows

package hostguard

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"syscall"
)

func InstallTask(taskName, hostDir, homeDir, sourceExe string) (*TaskStatus, error) {
	taskName, hostDir, homeDir, err := validateTaskOptions(taskName, hostDir, homeDir)
	if err != nil {
		return nil, err
	}
	if sourceExe == "" {
		sourceExe, err = os.Executable()
		if err != nil {
			return nil, fmt.Errorf("resolve executable: %w", err)
		}
	}
	if err := os.MkdirAll(hostDir, 0o700); err != nil {
		return nil, fmt.Errorf("create host dir: %w", err)
	}
	if err := os.MkdirAll(homeDir, 0o700); err != nil {
		return nil, fmt.Errorf("create home dir: %w", err)
	}
	targetExe := filepath.Join(hostDir, "hostd.exe")
	if !samePath(sourceExe, targetExe) {
		if err := copyFileAtomic(sourceExe, targetExe); err != nil {
			return nil, fmt.Errorf("copy hostd.exe to %s: %w", targetExe, err)
		}
	}
	if matches, err := filepath.Glob(filepath.Join(hostDir, "hostd.exe.old.*")); err == nil {
		for _, stale := range matches {
			_ = os.Remove(stale)
		}
	}
	userID := currentWindowsUserID()
	xml := RenderTaskXML(TaskSpec{
		TaskName:    taskName,
		HostdExe:    targetExe,
		HomeDir:     homeDir,
		ConhostPath: filepath.Join(os.Getenv("SystemRoot"), "System32", "conhost.exe"),
		UserID:      userID,
	})
	if !strings.HasPrefix(strings.ToLower(os.Getenv("SystemRoot")), "c:") && os.Getenv("SystemRoot") == "" {
		xml = RenderTaskXML(TaskSpec{
			TaskName:    taskName,
			HostdExe:    targetExe,
			HomeDir:     homeDir,
			ConhostPath: `C:\Windows\System32\conhost.exe`,
			UserID:      userID,
		})
	}
	xmlPath := filepath.Join(hostDir, sanitizeFileName(taskName)+".xml")
	if err := writeFileAtomic(xmlPath, EncodeUTF16LEBOM(xml), 0o600); err != nil {
		return nil, fmt.Errorf("write task xml: %w", err)
	}
	cmd := exec.Command("schtasks", "/Create", "/TN", taskName, "/XML", xmlPath, "/F")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("schtasks /Create failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return QueryTaskStatus(taskName, hostDir, homeDir), nil
}

func UninstallTask(taskName, hostDir string) error {
	taskName, hostDir, _, err := validateTaskOptions(taskName, hostDir, "")
	if err != nil {
		return err
	}
	cmd := exec.Command("schtasks", "/Delete", "/TN", taskName, "/F")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		// Ignore "not found" on repeated uninstalls.
		if !strings.Contains(strings.ToLower(msg), "cannot find") && !strings.Contains(msg, "找不到") {
			return fmt.Errorf("schtasks /Delete failed: %w: %s", err, msg)
		}
	}
	_ = os.Remove(filepath.Join(hostDir, sanitizeFileName(taskName)+".xml"))
	return nil
}

func QueryTaskStatus(taskName, hostDir, homeDir string) *TaskStatus {
	taskName, hostDir, homeDir, _ = validateTaskOptions(taskName, hostDir, homeDir)
	status := &TaskStatus{
		TaskName: taskName,
		HostDir:  hostDir,
		HostdExe: filepath.Join(hostDir, "hostd.exe"),
		HomeDir:  homeDir,
	}
	cmd := exec.Command("schtasks", "/Query", "/TN", taskName, "/FO", "LIST")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
	out, err := cmd.CombinedOutput()
	if err == nil {
		status.Installed = true
		status.TaskInfo = strings.TrimSpace(string(out))
	}
	if info, err := ReadGuardInfo(homeDir); err == nil && isProcessAlive(info.PID) {
		status.Guard = info
		if snap, err := FetchGuardStatus(info); err == nil {
			status.Snapshot = snap
		}
	}
	return status
}

func currentWindowsUserID() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		return u.Username
	}
	domain := os.Getenv("USERDOMAIN")
	name := os.Getenv("USERNAME")
	if domain != "" && name != "" {
		return domain + `\` + name
	}
	return name
}

func samePath(a, b string) bool {
	absA, errA := filepath.Abs(a)
	absB, errB := filepath.Abs(b)
	if errA != nil || errB != nil {
		return strings.EqualFold(a, b)
	}
	return strings.EqualFold(filepath.Clean(absA), filepath.Clean(absB))
}

func copyFileAtomic(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", dst, os.Getpid())
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o700)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		// On Windows, replacing a running executable fails directly; rename the
		// running image aside first so the new binary lands cleanly.
		old := fmt.Sprintf("%s.old.%d", dst, os.Getpid())
		if renErr := os.Rename(dst, old); renErr == nil {
			if renErr2 := os.Rename(tmp, dst); renErr2 == nil {
				_ = os.Remove(old)
				return nil
			}
			_ = os.Rename(old, dst)
		}
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func sanitizeFileName(name string) string {
	return strings.Map(func(r rune) rune {
		switch r {
		case '\\', '/', ':', '*', '?', '"', '<', '>', '|':
			return '_'
		default:
			return r
		}
	}, name)
}
