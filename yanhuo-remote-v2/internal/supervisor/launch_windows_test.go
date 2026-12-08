//go:build windows

package supervisor

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestWindowsLaunchHelperProcess(t *testing.T) {
	switch os.Getenv("YH_SUPERVISOR_TEST_HELPER") {
	case "":
		return
	case "env":
		for _, key := range []string{"PYTHONUTF8", "PYTHONIOENCODING", "LANG", "NO_COLOR"} {
			fmt.Printf("%s=%s\n", key, os.Getenv(key))
		}
		os.Exit(0)
	case "sleep":
		time.Sleep(time.Hour)
	case "spawn-sleep":
		child := exec.Command(os.Args[0], "-test.run=^TestWindowsLaunchHelperProcess$")
		child.Env = helperEnvironment("sleep")
		if err := child.Start(); err != nil {
			fmt.Fprintf(os.Stderr, "start child: %v\n", err)
			os.Exit(2)
		}
		fmt.Printf("child=%d\n", child.Process.Pid)
		time.Sleep(time.Hour)
	}
}

func helperEnvironment(mode string) []string {
	const key = "YH_SUPERVISOR_TEST_HELPER"
	env := make([]string, 0, len(os.Environ())+1)
	for _, item := range os.Environ() {
		name, _, _ := strings.Cut(item, "=")
		if strings.EqualFold(name, key) {
			continue
		}
		env = append(env, item)
	}
	return append(env, key+"="+mode)
}

func TestLaunchWindowsJobObjectAndEnvironment(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	result, err := Launch(context.Background(), LaunchSpec{
		Path:   executable,
		Args:   []string{"-test.run=^TestWindowsLaunchHelperProcess$"},
		Env:    []string{"YH_SUPERVISOR_TEST_HELPER=env"},
		Stdout: &output,
		Stderr: &output,
	})
	if err != nil {
		t.Fatalf("Launch: %v", err)
	}
	if result.PID <= 0 {
		t.Fatalf("PID = %d, want positive", result.PID)
	}
	if err := result.Wait(); err != nil {
		t.Fatalf("Wait: %v", err)
	}
	for _, want := range []string{
		"PYTHONUTF8=1",
		"PYTHONIOENCODING=utf-8",
		"LANG=C.UTF-8",
		"NO_COLOR=1",
	} {
		if !strings.Contains(output.String(), want) {
			t.Errorf("helper output does not contain %q: %q", want, output.String())
		}
	}
}

func TestLaunchWindowsKill(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	result, err := Launch(context.Background(), LaunchSpec{
		Path: executable,
		Args: []string{"-test.run=^TestWindowsLaunchHelperProcess$"},
		Env:  []string{"YH_SUPERVISOR_TEST_HELPER=sleep"},
	})
	if err != nil {
		t.Fatalf("Launch: %v", err)
	}
	if err := result.Kill(); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	select {
	case <-result.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("process did not exit after Kill")
	}
	if err := result.Wait(); err == nil {
		t.Fatal("Wait after Kill returned nil error")
	}
}

func TestLaunchWindowsContextCancel(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	result, err := Launch(ctx, LaunchSpec{
		Path: executable,
		Args: []string{"-test.run=^TestWindowsLaunchHelperProcess$"},
		Env:  []string{"YH_SUPERVISOR_TEST_HELPER=sleep"},
	})
	if err != nil {
		cancel()
		t.Fatalf("Launch: %v", err)
	}
	cancel()
	select {
	case <-result.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("process did not exit after context cancellation")
	}
	if err := result.Wait(); err == nil {
		t.Fatal("Wait after cancellation returned nil error")
	}
}

func TestLaunchWindowsJobObjectKillsProcessTree(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	stdoutReader, stdoutWriter := io.Pipe()
	defer stdoutReader.Close()
	defer stdoutWriter.Close()
	lines := make(chan string, 1)
	go func() {
		scanner := bufio.NewScanner(stdoutReader)
		if scanner.Scan() {
			lines <- scanner.Text()
		}
	}()

	result, err := Launch(context.Background(), LaunchSpec{
		Path:   executable,
		Args:   []string{"-test.run=^TestWindowsLaunchHelperProcess$"},
		Env:    []string{"YH_SUPERVISOR_TEST_HELPER=spawn-sleep"},
		Stdout: stdoutWriter,
		Stderr: io.Discard,
	})
	if err != nil {
		t.Fatalf("Launch: %v", err)
	}

	var childPID int
	select {
	case line := <-lines:
		pid, err := strconv.Atoi(strings.TrimPrefix(line, "child="))
		if err != nil || pid <= 0 || !strings.HasPrefix(line, "child=") {
			t.Fatalf("invalid child announcement %q", line)
		}
		childPID = pid
	case <-time.After(2 * time.Second):
		_ = result.Kill()
		t.Fatal("timed out waiting for helper child PID")
	}

	if err := result.Kill(); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	select {
	case <-result.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("process did not exit after Kill")
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if !windowsProcessActive(childPID) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("grandchild process %d is still active after job kill", childPID)
}

func windowsProcessActive(pid int) bool {
	process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(process)
	var exitCode uint32
	if err := windows.GetExitCodeProcess(process, &exitCode); err != nil {
		return false
	}
	const stillActive = 259
	return exitCode == stillActive
}

func TestResolveLaunchCommandParsesNpmShim(t *testing.T) {
	shimPath := writeTestShim(t, renderShim(modernNodeShimTemplate, `%dp0%\node_modules\pkg\cli.js`, "--stdio"))
	nodePath := filepath.Join(filepath.Dir(shimPath), "node.exe")
	if err := os.WriteFile(nodePath, []byte("not a real node"), 0o644); err != nil {
		t.Fatal(err)
	}

	plan := resolveLaunchCommand(LaunchSpec{Path: shimPath, Args: []string{"--user-arg"}})
	wantScript := filepath.Join(filepath.Dir(shimPath), "node_modules", "pkg", "cli.js")
	if plan.path != nodePath {
		t.Fatalf("plan.path = %q, want sibling node %q", plan.path, nodePath)
	}
	if !reflect.DeepEqual(plan.args, []string{wantScript, "--stdio", "--user-arg"}) {
		t.Fatalf("plan.args = %#v", plan.args)
	}
	if plan.shim == nil || plan.shim.Kind != ShimKindNode {
		t.Fatalf("plan.shim = %#v, want node shim metadata", plan.shim)
	}
}

func TestResolveLaunchCommandFallsBackForUnrecognizedShim(t *testing.T) {
	shimPath := writeTestShim(t, `@echo off
set "CUSTOM=1"
"%CUSTOM%" %*
`)
	plan := resolveLaunchCommand(LaunchSpec{Path: shimPath, Args: []string{"a b", "&"}})
	if plan.path != shimPath {
		t.Fatalf("plan.path = %q, want original shim %q", plan.path, shimPath)
	}
	if !reflect.DeepEqual(plan.args, []string{"a b", "&"}) {
		t.Fatalf("plan.args = %#v, want caller args unchanged", plan.args)
	}
	if plan.shim != nil {
		t.Fatalf("plan.shim = %#v, want nil", plan.shim)
	}
}

func TestResolveLaunchCommandPrefersSiblingExecutable(t *testing.T) {
	shimPath := writeTestShim(t, renderShim(modernNodeShimTemplate, `%dp0%\node_modules\pkg\cli.js`, ""))
	nativePath := strings.TrimSuffix(shimPath, filepath.Ext(shimPath)) + ".exe"
	if err := os.WriteFile(nativePath, []byte("not a real exe"), 0o644); err != nil {
		t.Fatal(err)
	}

	plan := resolveLaunchCommand(LaunchSpec{Path: shimPath})
	if plan.path != nativePath {
		t.Fatalf("plan.path = %q, want sibling native executable %q", plan.path, nativePath)
	}
	if plan.shim != nil {
		t.Fatalf("plan.shim = %#v, want nil for sibling executable", plan.shim)
	}
}
