//go:build !windows

package hostguard

type noopKeepAwakeBackend struct{}

func newPlatformKeepAwakeBackend() keepAwakeBackend { return noopKeepAwakeBackend{} }
func (noopKeepAwakeBackend) Set(bool) bool         { return true }
func (noopKeepAwakeBackend) Close()                {}
