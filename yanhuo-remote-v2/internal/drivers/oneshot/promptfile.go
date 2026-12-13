package oneshot

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
)

// promptFile is one atomic 0600 temporary prompt file. The write protocol:
// create `<name>.tmp` with 0600, write the full content, close, chmod 0600
// again for platforms where the create mode is advisory, then rename onto
// the final path. Nothing ever sees a partially written prompt, and the
// random names make collisions impossible. Cleanup deletes both the final
// path and any leftover .tmp sibling.
type promptFile struct {
	path    string
	tmpPath string
}

func randomFileStem() string {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		panic("oneshot: crypto/rand unavailable: " + err.Error())
	}
	return hex.EncodeToString(buf)
}

// writePromptFile writes text into dir as an atomic 0600 prompt file. dir
// may itself contain spaces and non-ASCII characters — the path only ever
// travels as one argv element or inside Go APIs, never through a shell.
func writePromptFile(dir, text string) (*promptFile, error) {
	if dir == "" {
		dir = os.TempDir()
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("oneshot: prompt file dir: %w", err)
	}
	stem := "yanhuo-oneshot-" + randomFileStem()
	pf := &promptFile{
		path:    filepath.Join(dir, stem+".prompt"),
		tmpPath: filepath.Join(dir, stem+".prompt.tmp"),
	}
	// os.CreateTemp is not used here because the protocol needs a stable,
	// renameable target name: write the tmp side first, then atomically
	// rename onto the path the CLI will read.
	handle, err := os.OpenFile(pf.tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, fmt.Errorf("oneshot: create prompt file: %w", err)
	}
	if _, err := handle.WriteString(text); err != nil {
		_ = handle.Close()
		_ = os.Remove(pf.tmpPath)
		return nil, fmt.Errorf("oneshot: write prompt file: %w", err)
	}
	if err := handle.Close(); err != nil {
		_ = os.Remove(pf.tmpPath)
		return nil, fmt.Errorf("oneshot: close prompt file: %w", err)
	}
	// Create mode is advisory on some platforms (Windows ACLs mostly ignore
	// it); chmod anyway so the permission contract holds where it is
	// meaningful.
	_ = os.Chmod(pf.tmpPath, 0o600)
	if err := os.Rename(pf.tmpPath, pf.path); err != nil {
		_ = os.Remove(pf.tmpPath)
		return nil, fmt.Errorf("oneshot: rename prompt file: %w", err)
	}
	_ = os.Chmod(pf.path, 0o600)
	return pf, nil
}

// Path is the final absolute path handed to the CLI.
func (pf *promptFile) Path() string {
	if pf == nil {
		return ""
	}
	return pf.path
}

// Cleanup removes the prompt file and any leftover tmp sibling. It is
// idempotent and safe to call on a nil receiver.
func (pf *promptFile) Cleanup() {
	if pf == nil {
		return
	}
	_ = os.Remove(pf.path)
	_ = os.Remove(pf.tmpPath)
}

// promptFileExists is a test/support helper reporting whether the final
// prompt file is still on disk.
func (pf *promptFile) exists() bool {
	if pf == nil {
		return false
	}
	_, err := os.Stat(pf.path)
	return err == nil
}
