package store

import (
	"crypto/rand"
	"fmt"
)

// newID returns a random RFC 4122 version 4 UUID. It is implemented locally so
// the store package stays free of direct external dependencies.
func newID() string {
	var b [16]byte
	// crypto/rand.Read never fails on supported platforms.
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}
