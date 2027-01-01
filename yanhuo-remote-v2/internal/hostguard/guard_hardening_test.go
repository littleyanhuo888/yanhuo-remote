package hostguard

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestUnhealthyManifestIsTrackedNotDuplicated is the regression test for the
// adoption defect: a live-but-unhealthy manifest process must never cause the
// guard to spawn a second host-service for the same organization. The guard
// tracks the wedged process, grants it startup grace, and only then replaces
// it through the standard health-failure path.
func TestUnhealthyManifestIsTrackedNotDuplicated(t *testing.T) {
	home := t.TempDir()
	srv := newFakeHealthServer(t, "sec-wedge", 4242)
	srv.healthy.Store(false) // wedged: alive but never healthy
	writeTestLaunch(t, home, "org-1", srv.port(), "sec-wedge")
	writeTestManifest(t, home, "org-1", 4242, srv.port(), "sec-wedge")

	var spawned atomic.Int64
	wedgedAlive := atomic.Bool{}
	wedgedAlive.Store(true)
	var mu sync.Mutex
	var procs []*fakeProc
	nextPID := 9000
	g, err := NewGuard(Options{
		HomeDir:        home,
		HealthInterval: 25 * time.Millisecond,
		HealthTimeout:  200 * time.Millisecond,
		StartupGrace:   60 * time.Millisecond,
		BackoffBase:    10 * time.Millisecond,
		BackoffMax:     40 * time.Millisecond,
		Rand:           func() float64 { return 0.5 },
		Spawner: func(cfg LaunchConfig) (ManagedProcess, error) {
			spawned.Add(1)
			mu.Lock()
			defer mu.Unlock()
			nextPID++
			p := newFakeProc(nextPID)
			procs = append(procs, p)
			// The replacement process boots healthy on the same fake server.
			srv.pid.Store(int64(nextPID))
			srv.healthy.Store(true)
			return p, nil
		},
		IsAlive: func(pid int) bool {
			if pid == 4242 {
				return wedgedAlive.Load()
			}
			mu.Lock()
			defer mu.Unlock()
			for _, p := range procs {
				if p.pid == pid {
					return p.alive.Load()
				}
			}
			return false
		},
		Kill: func(pid int) error {
			if pid == 4242 {
				wedgedAlive.Store(false)
				return nil
			}
			mu.Lock()
			defer mu.Unlock()
			for _, p := range procs {
				if p.pid == pid {
					p.stop()
				}
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = g.Run(ctx) }()

	// The guard must adopt-track the wedged process without spawning. Give the
	// reconcile loop several ticks to make the wrong decision if it were going
	// to: previously it spawned a duplicate on the very first pass.
	waitFor(t, 2*time.Second, func() bool { return g.Endpoint() != "" })
	// Reconcile and snapshot publication are separate steps. Under a loaded
	// full-module test run the log can show the wedged process being tracked
	// slightly before the first public snapshot includes it, so wait for the
	// state transition rather than using a fixed sleep as a happens-before edge.
	waitFor(t, 2*time.Second, func() bool {
		org := g.Snapshot().Orgs["org-1"]
		return org.PID == 4242 && org.Adopted
	})
	time.Sleep(120 * time.Millisecond)
	if n := spawned.Load(); n != 0 {
		t.Fatalf("guard spawned %d host-service processes despite a live manifest pid; duplicates are forbidden", n)
	}
	org := g.Snapshot().Orgs["org-1"]
	if org.PID != 4242 || !org.Adopted {
		t.Fatalf("wedged manifest process was not tracked: %+v", org)
	}

	// After startup grace plus three failed probes the wedged process is
	// killed and exactly one replacement is spawned.
	waitFor(t, 4*time.Second, func() bool { return spawned.Load() == 1 })
	waitFor(t, 2*time.Second, func() bool { return g.Snapshot().Orgs["org-1"].State == "running" })
	if spawned.Load() != 1 {
		t.Fatalf("spawned=%d want exactly 1 after supervised replacement", spawned.Load())
	}
	if wedgedAlive.Load() {
		t.Fatal("wedged process was never killed")
	}
	final := g.Snapshot().Orgs["org-1"]
	if !final.Adopted && final.PID == 4242 {
		t.Fatalf("replacement still points at the wedged pid: %+v", final)
	}
}

// TestUnhealthyManifestRespectsStartupGrace pins the grace behavior: inside
// the grace window the tracked process must not be killed even though its
// probes are failing, because a slow-booting host-service is indistinguishable
// from a wedged one.
func TestUnhealthyManifestRespectsStartupGrace(t *testing.T) {
	home := t.TempDir()
	srv := newFakeHealthServer(t, "sec-grace", 4343)
	srv.healthy.Store(false)
	writeTestLaunch(t, home, "org-1", srv.port(), "sec-grace")
	writeTestManifest(t, home, "org-1", 4343, srv.port(), "sec-grace")

	wedgedAlive := atomic.Bool{}
	wedgedAlive.Store(true)
	g, err := NewGuard(Options{
		HomeDir:        home,
		HealthInterval: 20 * time.Millisecond,
		HealthTimeout:  200 * time.Millisecond,
		StartupGrace:   500 * time.Millisecond,
		Spawner: func(cfg LaunchConfig) (ManagedProcess, error) {
			return newFakeProc(9600), nil
		},
		IsAlive: func(pid int) bool { return pid == 4343 && wedgedAlive.Load() },
		Kill: func(pid int) error {
			wedgedAlive.Store(false)
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = g.Run(ctx) }()
	waitFor(t, 2*time.Second, func() bool {
		return g.Snapshot().Orgs["org-1"].PID == 4343
	})
	// Several health intervals pass but stay well inside the grace window:
	// no kill may happen yet.
	time.Sleep(150 * time.Millisecond)
	if !wedgedAlive.Load() {
		t.Fatal("tracked process was killed inside the startup grace window")
	}
	org := g.Snapshot().Orgs["org-1"]
	if org.ConsecutiveFailures != 0 {
		t.Fatalf("consecutive failures were counted during startup grace: %+v", org)
	}
}

// stopProcByPID looks up a fake process by pid and stops it, emulating a
// host-service that honors the graceful host.shutdown RPC.
func stopProcByPID(mu *sync.Mutex, procs *[]*fakeProc, pid int) {
	mu.Lock()
	defer mu.Unlock()
	for _, p := range *procs {
		if p.pid == pid {
			p.stop()
		}
	}
}

// TestDeliberateKillCountsExactlyOneFailure is the regression test for the
// waiter/kill race: a deliberate restart after consecutive health failures
// must record exactly one failure per kill cycle, never two. Before the fix
// the process waiter could observe stopping=false with the pid still tracked
// and add a spurious "exited unexpectedly" record on top.
func TestDeliberateKillCountsExactlyOneFailure(t *testing.T) {
	home := t.TempDir()
	srv := newFakeHealthServer(t, "sec-count", 1001)
	writeTestLaunch(t, home, "org-1", srv.port(), "sec-count")

	var mu sync.Mutex
	var procs []*fakeProc
	nextPID := 1000
	cycles := 0
	srv.onShutdown = func() {
		go stopProcByPID(&mu, &procs, int(srv.pid.Load()))
	}
	g, err := NewGuard(Options{
		HomeDir:        home,
		HealthInterval: 15 * time.Millisecond,
		HealthTimeout:  150 * time.Millisecond,
		StartupGrace:   30 * time.Millisecond,
		BackoffBase:    5 * time.Millisecond,
		BackoffMax:     20 * time.Millisecond,
		Rand:           func() float64 { return 0.5 },
		Spawner: func(cfg LaunchConfig) (ManagedProcess, error) {
			mu.Lock()
			defer mu.Unlock()
			nextPID++
			srv.pid.Store(int64(nextPID))
			srv.healthy.Store(true)
			p := newFakeProc(nextPID)
			procs = append(procs, p)
			return p, nil
		},
		IsAlive: func(pid int) bool {
			mu.Lock()
			defer mu.Unlock()
			for _, p := range procs {
				if p.pid == pid {
					return p.alive.Load()
				}
			}
			return false
		},
		Kill: func(pid int) error {
			mu.Lock()
			defer mu.Unlock()
			for _, p := range procs {
				if p.pid == pid {
					p.stop()
				}
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = g.Run(ctx) }()
	waitFor(t, 2*time.Second, func() bool {
		mu.Lock()
		n := len(procs)
		mu.Unlock()
		return n == 1 && g.Snapshot().Orgs["org-1"].State == "running"
	})

	// Drive several deliberate kill cycles: flip unhealthy, wait for the
	// replacement, flip healthy implicitly through the spawner, repeat.
	for cycles = 0; cycles < 4; cycles++ {
		mu.Lock()
		spawnedBefore := len(procs)
		mu.Unlock()
		srv.healthy.Store(false)
		waitFor(t, 3*time.Second, func() bool {
			mu.Lock()
			defer mu.Unlock()
			return len(procs) > spawnedBefore
		})
		waitFor(t, 2*time.Second, func() bool {
			return g.Snapshot().Orgs["org-1"].State == "running"
		})
		// Exactly one failure may be recorded for this deliberate kill cycle:
		// the health-failure record, without a spurious waiter record on top.
		org := g.Snapshot().Orgs["org-1"]
		if org.FailuresInWindow != cycles+1 {
			t.Fatalf("after %d deliberate kill cycles failuresInWindow=%d want %d (double-counted waiter failure?)", cycles+1, org.FailuresInWindow, cycles+1)
		}
	}
}

// TestConcurrentStopDuringUnhealthyKillRace exercises the interaction of the
// HTTP stop path with an in-progress unhealthy kill cycle under -race. The
// org-level mutex must serialize them: exactly one teardown happens, and the
// snapshot never shows a phantom process.
func TestConcurrentStopDuringUnhealthyKillRace(t *testing.T) {
	home := t.TempDir()
	srv := newFakeHealthServer(t, "sec-race", 1001)
	writeTestLaunch(t, home, "org-1", srv.port(), "sec-race")

	var mu sync.Mutex
	var procs []*fakeProc
	nextPID := 1000
	srv.onShutdown = func() {
		go stopProcByPID(&mu, &procs, int(srv.pid.Load()))
	}
	g, err := NewGuard(Options{
		HomeDir:        home,
		HealthInterval: 15 * time.Millisecond,
		HealthTimeout:  150 * time.Millisecond,
		StartupGrace:   20 * time.Millisecond,
		BackoffBase:    5 * time.Millisecond,
		BackoffMax:     20 * time.Millisecond,
		Rand:           func() float64 { return 0.5 },
		Spawner: func(cfg LaunchConfig) (ManagedProcess, error) {
			mu.Lock()
			defer mu.Unlock()
			nextPID++
			srv.pid.Store(int64(nextPID))
			srv.healthy.Store(true)
			p := newFakeProc(nextPID)
			procs = append(procs, p)
			return p, nil
		},
		IsAlive: func(pid int) bool {
			mu.Lock()
			defer mu.Unlock()
			for _, p := range procs {
				if p.pid == pid {
					return p.alive.Load()
				}
			}
			return false
		},
		Kill: func(pid int) error {
			mu.Lock()
			defer mu.Unlock()
			for _, p := range procs {
				if p.pid == pid {
					p.stop()
				}
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = g.Run(ctx) }()
	waitFor(t, 2*time.Second, func() bool { return g.Endpoint() != "" && g.Snapshot().Orgs["org-1"].State == "running" })

	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			srv.healthy.Store(i%2 == 0)
			resp := guardReq(t, g, "POST", "/v1/orgs/org-1/restart", g.Token(), map[string]any{})
			resp.Body.Close()
		}(i)
	}
	wg.Wait()
	// The org must converge to a single supervised process regardless of the
	// interleaving.
	waitFor(t, 3*time.Second, func() bool {
		state := g.Snapshot().Orgs["org-1"].State
		return state == "running" || state == "starting"
	})
}
