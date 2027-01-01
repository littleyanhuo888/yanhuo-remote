package main

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

// fakeDrainController records the exact call sequence of the drain stages and
// lets the test control when the relay plane drains.
type fakeDrainController struct {
	mu           sync.Mutex
	calls        []string
	releaseWait  chan struct{}
	waitObserved time.Duration
}

func (f *fakeDrainController) record(call string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, call)
}

func (f *fakeDrainController) BeginDrain() bool {
	f.record("begin")
	return true
}

func (f *fakeDrainController) WaitForRelayStreams(ctx context.Context) bool {
	f.record("wait")
	deadline := time.Now()
	select {
	case <-f.releaseWait:
		return true
	case <-ctx.Done():
		f.mu.Lock()
		f.waitObserved = time.Since(deadline)
		f.mu.Unlock()
		return false
	}
}

func (f *fakeDrainController) CloseRelayForShutdown(reason string) {
	f.record("close-relay")
}

func (f *fakeDrainController) sequence() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.calls...)
}

type fakeHTTPShutdowner struct {
	mu     sync.Mutex
	called bool
	err    error
}

func (f *fakeHTTPShutdowner) Shutdown(ctx context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.called = true
	return f.err
}

func (f *fakeHTTPShutdowner) wasCalled() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.called
}

func drainTestLogf(string, ...any) {}

func TestGracefulDrainFastPathSkipsForceCloseWait(t *testing.T) {
	dc := &fakeDrainController{releaseWait: make(chan struct{})}
	close(dc.releaseWait) // relay plane already idle: the wait releases instantly
	srv := &fakeHTTPShutdowner{}
	backgroundCancelled := false
	cancelBackground := func() { backgroundCancelled = true }

	started := time.Now()
	runGracefulDrain(dc, srv, 2*time.Second, context.CancelFunc(cancelBackground), drainTestLogf)
	elapsed := time.Since(started)

	seq := dc.sequence()
	want := []string{"begin", "wait", "close-relay"}
	if len(seq) != len(want) {
		t.Fatalf("call sequence %v want %v", seq, want)
	}
	for i := range want {
		if seq[i] != want[i] {
			t.Fatalf("call sequence %v want %v", seq, want)
		}
	}
	if !srv.wasCalled() {
		t.Fatal("http Shutdown was never called")
	}
	if !backgroundCancelled {
		t.Fatal("background context was never cancelled")
	}
	// The clean path must not burn the window: everything is already settled.
	if elapsed > time.Second {
		t.Fatalf("clean drain took %s; the window must not be wasted when streams are settled", elapsed)
	}
}

func TestGracefulDrainTimeoutPathBoundsTotalTime(t *testing.T) {
	dc := &fakeDrainController{releaseWait: make(chan struct{})} // never released
	srv := &fakeHTTPShutdowner{}
	backgroundCancelled := false
	cancelBackground := func() { backgroundCancelled = true }

	window := 400 * time.Millisecond
	started := time.Now()
	runGracefulDrain(dc, srv, window, context.CancelFunc(cancelBackground), drainTestLogf)
	elapsed := time.Since(started)

	// The relay wait must observe roughly the reserved natural window
	// (window - shutdownBudget), and the whole sequence must stay bounded even
	// though the streams never drain.
	natural := window - window/4
	dc.mu.Lock()
	observed := dc.waitObserved
	dc.mu.Unlock()
	if observed < natural-80*time.Millisecond {
		t.Fatalf("relay wait released after %s, want close to the natural window %s", observed, natural)
	}
	if elapsed > window+time.Second {
		t.Fatalf("drain exceeded its budget: elapsed=%s window=%s", elapsed, window)
	}
	seq := dc.sequence()
	if len(seq) != 3 || seq[0] != "begin" || seq[1] != "wait" || seq[2] != "close-relay" {
		t.Fatalf("timeout path sequence %v", seq)
	}
	if !srv.wasCalled() || !backgroundCancelled {
		t.Fatal("shutdown or background cancel missing on the timeout path")
	}
}

func TestGracefulDrainWindowDefaultsPositive(t *testing.T) {
	dc := &fakeDrainController{releaseWait: make(chan struct{})}
	close(dc.releaseWait)
	srv := &fakeHTTPShutdowner{err: errors.New("shutdown failure tolerated")}
	// A zero/negative window must fall back to the default rather than
	// deadlocking or spinning.
	runGracefulDrain(dc, srv, 0, context.CancelFunc(func() {}), drainTestLogf)
	if !srv.wasCalled() {
		t.Fatal("zero window must still shut down the HTTP server")
	}
}

func TestControldDrainTimeoutEnvParsing(t *testing.T) {
	t.Setenv("YH_CONTROLD_DRAIN_TIMEOUT_MS", "2500")
	if got := controldDrainTimeout(); got != 2500*time.Millisecond {
		t.Fatalf("controldDrainTimeout=%s want 2.5s", got)
	}
	t.Setenv("YH_CONTROLD_DRAIN_TIMEOUT_MS", "garbage")
	if got := controldDrainTimeout(); got != 10*time.Second {
		t.Fatalf("garbage env controldDrainTimeout=%s want default 10s", got)
	}
	t.Setenv("YH_CONTROLD_DRAIN_TIMEOUT_MS", "-5")
	if got := controldDrainTimeout(); got != 10*time.Second {
		t.Fatalf("negative env controldDrainTimeout=%s want default 10s", got)
	}
}
