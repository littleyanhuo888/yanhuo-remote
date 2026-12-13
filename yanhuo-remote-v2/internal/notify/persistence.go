package notify

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// loadConfig reads one notify.json. A missing file deliberately returns the
// disabled default and nil error; malformed JSON is an error so a manual edit
// is not silently destroyed.
func loadConfig(path string) (Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return DefaultConfig(), nil
		}
		return Config{}, err
	}
	cfg := DefaultConfig()
	if err := json.Unmarshal(data, &cfg); err != nil {
		return Config{}, malformedConfigError(err)
	}
	// The protocol later standardized the client-facing spelling as
	// deepLinkBaseUrl, while the Wave 1 task and early files used
	// publicBaseUrl. Accept either spelling in a hand-written notify.json. If
	// both are present, the protocol spelling wins; the next atomic rewrite
	// canonicalizes the value back into the explicit publicBaseUrl field.
	var linkAlias struct {
		DeepLinkBaseURL *string `json:"deepLinkBaseUrl"`
	}
	if err := json.Unmarshal(data, &linkAlias); err != nil {
		return Config{}, malformedConfigError(err)
	}
	if linkAlias.DeepLinkBaseURL != nil {
		cfg.PublicBaseURL = strings.TrimSpace(*linkAlias.DeepLinkBaseURL)
	}
	// Tighten a pre-existing loose/copied file best-effort as well; all new
	// writes use owner-only permissions, and notification secrets should not
	// keep inherited group/other access merely because the file predates hostd.
	_ = restrictFileOwnerOnly(path)
	// PublicBaseURL is part of the canonical file schema even when an early
	// hand-written file omitted it; keeping the field explicit makes later
	// atomic rewrites self-describing.
	return cfg, nil
}

// malformedConfigError keeps syntax/type offsets useful to the host operator
// without echoing decoder fragments. The file is secret-bearing configuration;
// even a parse error must be safe to write to hostd logs verbatim.
func malformedConfigError(err error) error {
	var syntaxErr *json.SyntaxError
	if errors.As(err, &syntaxErr) {
		return fmt.Errorf("notify config is malformed near byte offset %d", syntaxErr.Offset)
	}
	var typeErr *json.UnmarshalTypeError
	if errors.As(err, &typeErr) {
		field := typeErr.Field
		if field == "" {
			field = typeErr.Struct
		}
		if field == "" {
			field = "config"
		}
		return fmt.Errorf("notify config is malformed at %s near byte offset %d", field, typeErr.Offset)
	}
	return errors.New("notify config is malformed")
}

// saveConfigAtomic writes the complete configuration through a same-directory
// temporary file, fsyncs it, then rename(2)s it over the old file. Readers
// therefore see either the complete old object or the complete new object,
// never a truncated JSON document. The temp file is restricted before secret
// bytes are written and the final replacement is restricted again after
// rename. On Unix this is exactly 0600; on Windows it is a protected
// current-owner-only NTFS DACL (the real equivalent of 0600), not merely Go's
// advisory mode-bit emulation.
func saveConfigAtomic(path string, cfg Config) error {
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')

	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".notify-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	closed := false
	defer func() {
		if !closed {
			_ = tmp.Close()
		}
		_ = os.Remove(tmpPath)
	}()

	if err := restrictFileOwnerOnly(tmpPath); err != nil {
		_ = tmp.Close()
		closed = true
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		closed = true
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		closed = true
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	closed = true
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	// The restriction is normally already owned by the renamed inode/file
	// object. Reapply it as a defense against odd filesystems that materialize
	// replacement entries with directory defaults, and surface failure rather
	// than silently leaving secrets broadly readable.
	if err := restrictFileOwnerOnly(path); err != nil {
		// The rename already committed, so still try to persist the directory
		// entry before surfacing the hardening failure.
		syncDirBestEffort(dir)
		return err
	}
	syncDirBestEffort(dir)
	return nil
}

func syncDirBestEffort(dir string) {
	d, err := os.Open(dir)
	if err != nil {
		return
	}
	_ = d.Sync()
	_ = d.Close()
}
