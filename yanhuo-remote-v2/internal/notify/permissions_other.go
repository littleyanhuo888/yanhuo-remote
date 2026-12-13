//go:build !windows

package notify

import "os"

// restrictFileOwnerOnly is exact owner read/write access on Unix-like systems.
func restrictFileOwnerOnly(path string) error {
	return os.Chmod(path, 0o600)
}
