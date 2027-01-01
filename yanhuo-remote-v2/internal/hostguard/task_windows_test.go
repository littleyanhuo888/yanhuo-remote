//go:build windows

package hostguard

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestWindowsScheduledTaskInstallStatusUninstall(t *testing.T) {
	tmp := t.TempDir()
	hostDir := filepath.Join(tmp, "YanhuoHost")
	homeDir := filepath.Join(tmp, ".yanhuo-desktop-test")
	fakeExe := filepath.Join(tmp, "hostd.exe")
	if err := os.WriteFile(fakeExe, []byte("MZ-dummy"), 0o700); err != nil {
		t.Fatal(err)
	}
	taskName := fmt.Sprintf("YanhuoRemoteHostGuard-Test-%d", time.Now().UnixNano())
	t.Cleanup(func() {
		_ = UninstallTask(taskName, hostDir)
	})

	st, err := InstallTask(taskName, hostDir, homeDir, fakeExe)
	if err != nil {
		t.Fatalf("InstallTask failed: %v", err)
	}
	if !st.Installed {
		t.Fatalf("expected task installed=true, got %+v", st)
	}
	copiedExe := filepath.Join(hostDir, "hostd.exe")
	if _, err := os.Stat(copiedExe); err != nil {
		t.Fatalf("expected copied hostd.exe at %s: %v", copiedExe, err)
	}
	queried := QueryTaskStatus(taskName, hostDir, homeDir)
	if !queried.Installed {
		t.Fatalf("expected QueryTaskStatus installed=true")
	}
	if err := UninstallTask(taskName, hostDir); err != nil {
		t.Fatalf("UninstallTask failed: %v", err)
	}
	after := QueryTaskStatus(taskName, hostDir, homeDir)
	if after.Installed {
		t.Fatalf("expected task removed after uninstall")
	}
}
