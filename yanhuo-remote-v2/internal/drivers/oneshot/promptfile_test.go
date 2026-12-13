package oneshot

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestPromptFileRoundtrip(t *testing.T) {
	dir := t.TempDir()
	content := "写一个完整的 fibonacci 实现,包含测试。" + strings.Repeat("长文本 ", 5000)
	pf, err := writePromptFile(dir, content)
	if err != nil {
		t.Fatalf("write: %v", err)
	}
	if !pf.exists() {
		t.Fatalf("prompt file missing after write")
	}
	data, err := os.ReadFile(pf.Path())
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	if string(data) != content {
		t.Fatalf("content mismatch: %d vs %d bytes", len(data), len(content))
	}
	// The tmp sibling must not survive the rename.
	if _, err := os.Stat(pf.tmpPath); !os.IsNotExist(err) {
		t.Errorf("tmp file still present after rename")
	}
	// The final name never ends in .tmp, so a scanner never picks up a
	// half-written prompt.
	if strings.HasSuffix(pf.Path(), ".tmp") {
		t.Errorf("final path ends in .tmp: %s", pf.Path())
	}
	pf.Cleanup()
	if pf.exists() {
		t.Errorf("prompt file survived cleanup")
	}
	// Cleanup is idempotent.
	pf.Cleanup()
}

func TestPromptFilePermissions(t *testing.T) {
	if runtime.GOOS == "windows" {
		// Windows ACLs do not map onto the unix mode bits Go reports; the
		// chmod still runs, but asserting bits is meaningless here.
		t.Skip("mode bits are not meaningful on Windows")
	}
	dir := t.TempDir()
	pf, err := writePromptFile(dir, "secret prompt")
	if err != nil {
		t.Fatalf("write: %v", err)
	}
	defer pf.Cleanup()
	info, err := os.Stat(pf.Path())
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Errorf("perm = %o, want 600", perm)
	}
}

func TestPromptFileUnicodeAndSpacePath(t *testing.T) {
	// Windows user profiles and project dirs in this workspace contain
	// CJK characters and spaces; prompt files must survive both.
	base := t.TempDir()
	dir := filepath.Join(base, "临时 目录 子夹")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	pf, err := writePromptFile(dir, "中文 prompt with spaces")
	if err != nil {
		t.Fatalf("write: %v", err)
	}
	defer pf.Cleanup()
	if !strings.Contains(pf.Path(), "临时 目录 子夹") {
		t.Errorf("path lost its unicode components: %q", pf.Path())
	}
	data, err := os.ReadFile(pf.Path())
	if err != nil {
		t.Fatalf("read back through unicode path: %v", err)
	}
	if string(data) != "中文 prompt with spaces" {
		t.Errorf("content mismatch: %q", data)
	}
}

func TestPromptFileNamesAreUnique(t *testing.T) {
	dir := t.TempDir()
	first, err := writePromptFile(dir, "a")
	if err != nil {
		t.Fatalf("write a: %v", err)
	}
	defer first.Cleanup()
	second, err := writePromptFile(dir, "b")
	if err != nil {
		t.Fatalf("write b: %v", err)
	}
	defer second.Cleanup()
	if first.Path() == second.Path() {
		t.Errorf("prompt file names collide")
	}
	// Both live side by side; cleanup of one does not touch the other.
	first.Cleanup()
	if !second.exists() {
		t.Errorf("cleanup of first removed second")
	}
}
