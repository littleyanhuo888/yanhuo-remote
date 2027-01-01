//go:build windows

package hostguard

import (
	"runtime"
	"syscall"
)

const (
	esContinuous     uintptr = 0x80000000
	esSystemRequired uintptr = 0x00000001
)

var (
	kernel32DLL              = syscall.NewLazyDLL("kernel32.dll")
	procSetThreadExecState   = kernel32DLL.NewProc("SetThreadExecutionState")
)

type keepAwakeReq struct {
	hold  bool
	reply chan bool
}

type windowsKeepAwakeBackend struct {
	requests chan keepAwakeReq
	done     chan struct{}
}

func newPlatformKeepAwakeBackend() keepAwakeBackend {
	b := &windowsKeepAwakeBackend{
		requests: make(chan keepAwakeReq, 1),
		done:     make(chan struct{}),
	}
	go b.loop()
	return b
}

func (b *windowsKeepAwakeBackend) loop() {
	// SetThreadExecutionState is per-OS-thread, so pin this goroutine to one thread.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer close(b.done)
	defer func() {
		_, _, _ = procSetThreadExecState.Call(esContinuous)
	}()
	for req := range b.requests {
		flags := esContinuous
		if req.hold {
			flags |= esSystemRequired
		}
		prev, _, _ := procSetThreadExecState.Call(flags)
		req.reply <- prev != 0
	}
}

func (b *windowsKeepAwakeBackend) Set(hold bool) bool {
	reply := make(chan bool, 1)
	b.requests <- keepAwakeReq{hold: hold, reply: reply}
	return <-reply
}

func (b *windowsKeepAwakeBackend) Close() {
	close(b.requests)
	<-b.done
}
