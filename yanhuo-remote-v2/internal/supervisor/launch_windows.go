//go:build windows

package supervisor

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

func resolveLaunchCommand(spec LaunchSpec) launchPlan {
	args := append([]string(nil), spec.Args...)
	path := lookupExecutablePath(spec.Path)
	if !isCommandShimPath(path) {
		return launchPlan{path: path, args: args}
	}

	if nativeExe := siblingNativeExecutable(path); nativeExe != "" {
		return launchPlan{path: nativeExe, args: args}
	}
	if resolution, err := ResolveNpmShim(path); err == nil {
		resolvedArgs := append(append([]string(nil), resolution.Args...), args...)
		return launchPlan{path: resolution.Executable, args: resolvedArgs, shim: resolution}
	}
	return launchPlan{path: path, args: args}
}

func lookupExecutablePath(path string) string {
	if resolved, err := exec.LookPath(path); err == nil {
		return absolutePath(resolved)
	}
	return path
}

func isCommandShimPath(path string) bool {
	ext := strings.ToLower(filepath.Ext(path))
	return ext == ".cmd" || ext == ".bat"
}

func siblingNativeExecutable(path string) string {
	ext := filepath.Ext(path)
	candidate := strings.TrimSuffix(path, ext) + ".exe"
	if stat, err := os.Stat(candidate); err == nil && !stat.IsDir() {
		return candidate
	}
	return ""
}

func startProcess(plan launchPlan, spec LaunchSpec) (*exec.Cmd, processTreeControl, error) {
	cmd := newExecCommand(plan, spec)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_SUSPENDED | windows.CREATE_NO_WINDOW,
	}

	job, err := createKillOnCloseJob()
	if err != nil {
		return nil, processTreeControl{}, fmt.Errorf("create job object: %w", err)
	}
	if err := cmd.Start(); err != nil {
		_ = windows.CloseHandle(job)
		return nil, processTreeControl{}, err
	}

	if err := assignProcessToJob(job, cmd.Process.Pid); err != nil {
		cleanupFailedWindowsLaunch(cmd, job)
		return nil, processTreeControl{}, fmt.Errorf("assign process to job object: %w", err)
	}
	if err := resumeProcessThreads(cmd.Process.Pid); err != nil {
		cleanupFailedWindowsLaunch(cmd, job)
		return nil, processTreeControl{}, fmt.Errorf("resume suspended process: %w", err)
	}
	return cmd, newWindowsJobControl(job), nil
}

func createKillOnCloseJob() (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, err
	}
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	_, err = windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	)
	if err != nil {
		_ = windows.CloseHandle(job)
		return 0, err
	}
	return job, nil
}

func assignProcessToJob(job windows.Handle, pid int) error {
	process, err := windows.OpenProcess(
		windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE,
		false,
		uint32(pid),
	)
	if err != nil {
		return fmt.Errorf("open process: %w", err)
	}
	defer windows.CloseHandle(process)
	if err := windows.AssignProcessToJobObject(job, process); err != nil {
		return fmt.Errorf("assign: %w", err)
	}
	return nil
}

func resumeProcessThreads(pid int) error {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPTHREAD, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(snapshot)

	entry := windows.ThreadEntry32{}
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Thread32First(snapshot, &entry); err != nil {
		return err
	}

	resumed := 0
	for {
		if entry.OwnerProcessID == uint32(pid) {
			if err := resumeThread(entry.ThreadID); err != nil {
				return err
			}
			resumed++
		}
		err = windows.Thread32Next(snapshot, &entry)
		if err != nil {
			if errors.Is(err, windows.ERROR_NO_MORE_FILES) {
				break
			}
			return err
		}
	}
	if resumed == 0 {
		return fmt.Errorf("no threads found for process %d", pid)
	}
	return nil
}

func resumeThread(threadID uint32) error {
	thread, err := windows.OpenThread(windows.THREAD_SUSPEND_RESUME, false, threadID)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(thread)

	for {
		previousSuspendCount, err := windows.ResumeThread(thread)
		if err != nil {
			return err
		}
		if previousSuspendCount <= 1 {
			return nil
		}
	}
}

func cleanupFailedWindowsLaunch(cmd *exec.Cmd, job windows.Handle) {
	if cmd.Process != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}
	_ = windows.CloseHandle(job)
}

type windowsJobControl struct {
	mu     sync.Mutex
	handle windows.Handle
	closed bool
	err    error
}

func newWindowsJobControl(handle windows.Handle) processTreeControl {
	control := &windowsJobControl{handle: handle}
	return processTreeControl{
		kill:  control.kill,
		close: control.close,
	}
}

func (control *windowsJobControl) kill() error {
	return control.close()
}

func (control *windowsJobControl) close() error {
	control.mu.Lock()
	defer control.mu.Unlock()
	if control.closed {
		return control.err
	}
	control.closed = true
	control.err = windows.CloseHandle(control.handle)
	control.handle = 0
	return control.err
}
