package hostguard

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf16"
)

type fakeHealthServer struct {
	srv        *httptest.Server
	secret     string
	pid        atomic.Int64
	healthy    atomic.Bool
	running    atomic.Int64
	awaiting   atomic.Int64
	mu         sync.Mutex
	shutHit    int
	onShutdown func()
}

func newFakeHealthServer(t *testing.T, secret string, pid int) *fakeHealthServer {
	t.Helper()
	f := &fakeHealthServer{secret: secret}
	f.pid.Store(int64(pid))
	f.healthy.Store(true)
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+f.secret {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/trpc/health.check":
			if !f.healthy.Load() {
				http.Error(w, "unhealthy", http.StatusServiceUnavailable)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"data": map[string]any{
						"json": map[string]any{
							"status":                   "ok",
							"pid":                      f.pid.Load(),
							"runningSessions":          f.running.Load(),
							"awaitingApprovalSessions": f.awaiting.Load(),
						},
					},
				},
			})
		case "/trpc/host.shutdown":
			f.mu.Lock()
			f.shutHit++
			cb := f.onShutdown
			f.mu.Unlock()
			if cb != nil {
				cb()
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{"data": map[string]any{"json": map[string]any{"ok": true, "pid": f.pid.Load()}}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeHealthServer) port() int {
	var p int
	_, _ = fmt.Sscanf(f.srv.Listener.Addr().String(), "127.0.0.1:%d", &p)
	return p
}

func (f *fakeHealthServer) shutdownCalls() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.shutHit
}

func writeTestLaunch(t *testing.T, home, orgID string, port int, secret string) string {
	t.Helper()
	dir := filepath.Join(home, "host", orgID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := LaunchConfig{
		Version:        1,
		OrganizationID: orgID,
		Program:        "fake-node",
		Script:         "fake-host-service.js",
		Port:           port,
		Secret:         secret,
		Env: map[string]string{
			"ELECTRON_RUN_AS_NODE": "1",
			"NODE_OPTIONS":         "--require C:/tmp/hide.js",
			"HOST_SERVICE_PORT":    fmt.Sprintf("%d", port),
			"HOST_SERVICE_SECRET":  secret,
		},
		LogFile:          filepath.Join(dir, "host-service.log"),
		ResumeMarkerFile: filepath.Join(dir, "chat-resume-marker.json"),
		UpdatedAt:        time.Now().UnixMilli(),
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(dir, LaunchFileName)
	if err := os.WriteFile(p, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func writeTestManifest(t *testing.T, home, orgID string, pid, port int, secret string) {
	t.Helper()
	dir := filepath.Join(home, "host", orgID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	m := Manifest{
		PID:            pid,
		Endpoint:       fmt.Sprintf("http://127.0.0.1:%d", port),
		AuthToken:      secret,
		StartedAt:      time.Now().UnixMilli(),
		OrganizationID: orgID,
	}
	data, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ManifestFileName), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

type fakeProc struct {
	pid   int
	alive atomic.Bool
	done  chan struct{}
	once  sync.Once
}

func (p *fakeProc) PID() int       { return p.pid }
func (p *fakeProc) Wait() error    { <-p.done; return nil }
func (p *fakeProc) Kill() error    { p.stop(); return nil }
func (p *fakeProc) stop()          { p.alive.Store(false); p.once.Do(func() { close(p.done) }) }
func newFakeProc(pid int) *fakeProc { p := &fakeProc{pid: pid, done: make(chan struct{})}; p.alive.Store(true); return p }

func guardReq(t *testing.T, g *Guard, method, path, token string, body any) *http.Response {
	t.Helper()
	var r io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, g.Endpoint()+path, r)
	if err != nil {
		t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func TestAdoptsHealthyManifestWithoutSpawning(t *testing.T) {
	home := t.TempDir()
	srv := newFakeHealthServer(t, "sec-1", 4242)
	writeTestLaunch(t, home, "org-1", srv.port(), "sec-1")
	writeTestManifest(t, home, "org-1", 4242, srv.port(), "sec-1")

	var spawned atomic.Int64
	g, err := NewGuard(Options{
		HomeDir:        home,
		HealthInterval: 50 * time.Millisecond,
		HealthTimeout:  500 * time.Millisecond,
		Spawner: func(cfg LaunchConfig) (ManagedProcess, error) {
			spawned.Add(1)
			return newFakeProc(9999), nil
		},
		IsAlive: func(pid int) bool { return pid == 4242 },
		Kill:    func(int) error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = g.Run(ctx) }()
	waitFor(t, 2*time.Second, func() bool { return g.Endpoint() != "" && g.Snapshot().Orgs["org-1"].State == "running" })

	st := g.Snapshot()
	if spawned.Load() != 0 {
		t.Fatalf("expected 0 spawns when healthy manifest exists, got %d", spawned.Load())
	}
	org, ok := st.Orgs["org-1"]
	if !ok || org.PID != 4242 || !org.Adopted || org.State != "running" {
		t.Fatalf("unexpected org status: %+v", org)
	}
}

func TestRestartsAfterThreeHealthFailuresAndPreservesPortSecret(t *testing.T) {
	home := t.TempDir()
	srv := newFakeHealthServer(t, "stable-secret", 1001)
	writeTestLaunch(t, home, "org-1", srv.port(), "stable-secret")

	var mu sync.Mutex
	var configs []LaunchConfig
	var procs []*fakeProc
	nextPID := 1000
	g, err := NewGuard(Options{
		HomeDir:        home,
		HealthInterval: 30 * time.Millisecond,
		HealthTimeout:  200 * time.Millisecond,
		BackoffBase:    10 * time.Millisecond,
		BackoffMax:     50 * time.Millisecond,
		Rand:           func() float64 { return 0.5 },
		Spawner: func(cfg LaunchConfig) (ManagedProcess, error) {
			mu.Lock()
			defer mu.Unlock()
			nextPID++
			srv.pid.Store(int64(nextPID))
			srv.healthy.Store(true)
			configs = append(configs, cfg)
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
		n := len(configs)
		mu.Unlock()
		return n == 1 && g.Snapshot().Orgs["org-1"].State == "running"
	})
	// Force 3 consecutive health failures.
	srv.healthy.Store(false)
	waitFor(t, 3*time.Second, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(configs) >= 2
	})
	mu.Lock()
	c0, c1 := configs[0], configs[1]
	mu.Unlock()
	if c0.Port != c1.Port || c0.Secret != c1.Secret {
		t.Fatalf("port/secret changed on restart: %+v vs %+v", c0, c1)
	}
}

func TestGivesUpAfterFiveFailuresInTenMinutes(t *testing.T) {
	home := t.TempDir()
	srv := newFakeHealthServer(t, "sec-fail", 2001)
	writeTestLaunch(t, home, "org-1", srv.port(), "sec-fail")
	srv.healthy.Store(false)

	var spawned atomic.Int64
	g, err := NewGuard(Options{
		HomeDir:        home,
		HealthInterval: 20 * time.Millisecond,
		HealthTimeout:  150 * time.Millisecond,
		BackoffBase:    5 * time.Millisecond,
		BackoffMax:     10 * time.Millisecond,
		Rand:           func() float64 { return 0.5 },
		Spawner: func(cfg LaunchConfig) (ManagedProcess, error) {
			n := int(spawned.Add(1))
			p := newFakeProc(2000 + n)
			p.stop() // immediate crash
			return p, nil
		},
		IsAlive: func(int) bool { return false },
		Kill:    func(int) error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = g.Run(ctx) }()

	waitFor(t, 3*time.Second, func() bool {
		st := g.Snapshot()
		return st.Orgs["org-1"].GivenUp
	})
	after := spawned.Load()
	if after != maxFailuresInWindow {
		t.Fatalf("expected exactly %d attempts before giving up, got %d", maxFailuresInWindow, after)
	}
	if g.Snapshot().Orgs["org-1"].LastError == "" {
		t.Fatalf("expected LastError to record failure reason")
	}
	time.Sleep(100 * time.Millisecond)
	if spawned.Load() != after {
		t.Fatalf("expected no further spawns after giving up, got %d", spawned.Load())
	}
}

func TestLoopbackAuthAndPauseResumeAndStop(t *testing.T) {
	home := t.TempDir()
	srv := newFakeHealthServer(t, "sec-api", 3001)
	launchPath := writeTestLaunch(t, home, "org-1", srv.port(), "sec-api")

	var mu sync.Mutex
	var procs []*fakeProc
	nextPID := 3000
	srv.onShutdown = func() {
		mu.Lock()
		defer mu.Unlock()
		for _, p := range procs {
			p.stop()
		}
	}
	g, err := NewGuard(Options{
		HomeDir:        home,
		HealthInterval: 30 * time.Millisecond,
		HealthTimeout:  200 * time.Millisecond,
		BackoffBase:    10 * time.Millisecond,
		BackoffMax:     20 * time.Millisecond,
		MaxPause:       250 * time.Millisecond, // fast auto-resume test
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

	// Unauthorized request rejected.
	resp := guardReq(t, g, http.MethodGet, "/v1/status", "wrong-token", nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for bad token, got %d", resp.StatusCode)
	}

	// Pause with stopServices + resumeChats writes marker and calls shutdown.
	resp = guardReq(t, g, http.MethodPost, "/v1/pause", g.Token(), map[string]any{
		"reason":       "upgrade",
		"ttlSeconds":   99999, // must be clamped to MaxPause
		"stopServices": true,
		"resumeChats":  true,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("pause status = %d", resp.StatusCode)
	}
	if !g.Snapshot().Paused {
		t.Fatalf("expected paused=true")
	}
	markerPath := filepath.Join(home, "host", "org-1", "chat-resume-marker.json")
	if _, err := os.Stat(markerPath); err != nil {
		t.Fatalf("expected resume marker written during pause, err=%v", err)
	}
	if srv.shutdownCalls() == 0 {
		t.Fatalf("expected graceful host.shutdown called on pause")
	}
	// Auto-resume fires after clamped MaxPause.
	waitFor(t, 2*time.Second, func() bool { return !g.Snapshot().Paused && g.Snapshot().Orgs["org-1"].State == "running" })

	// Stop with removeLaunch deletes launch.json and calls shutdown.
	resp = guardReq(t, g, http.MethodPost, "/v1/orgs/org-1/stop", g.Token(), map[string]any{"removeLaunch": true})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("stop status = %d", resp.StatusCode)
	}
	if _, err := os.Stat(launchPath); !os.IsNotExist(err) {
		t.Fatalf("expected launch.json removed, stat err=%v", err)
	}
}

func TestKeepAwakePolicy(t *testing.T) {
	p := newKeepAwakePolicy(2 * time.Hour)
	t0 := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)

	if p.shouldHold(0, 0, t0) {
		t.Fatalf("idle must not hold keep-awake")
	}
	if !p.shouldHold(1, 0, t0) {
		t.Fatalf("running session must hold keep-awake")
	}
	if !p.shouldHold(0, 1, t0) {
		t.Fatalf("awaiting approval must hold keep-awake initially")
	}
	if !p.shouldHold(0, 1, t0.Add(2*time.Hour-time.Second)) {
		t.Fatalf("awaiting approval must still hold just before 2h")
	}
	if p.shouldHold(0, 1, t0.Add(2*time.Hour)) {
		t.Fatalf("awaiting approval must release at 2h")
	}
	if !p.shouldHold(1, 1, t0.Add(2*time.Hour+time.Minute)) {
		t.Fatalf("running session must hold even after approval timed out")
	}
	// Reset after running clears awaiting timer.
	if !p.shouldHold(0, 1, t0.Add(2*time.Hour+2*time.Minute)) {
		t.Fatalf("awaiting approval timer should reset after running")
	}
}

func TestRenderTaskXML(t *testing.T) {
	xmlStr := RenderTaskXML(TaskSpec{
		TaskName:    "YanhuoRemoteHostGuard-Test",
		HostdExe:    `C:\Users\华为\AppData\Local\YanhuoHost\hostd.exe`,
		HomeDir:     `D:\我下载的\vibe coding\.yanhuo-desktop`,
		ConhostPath: `C:\Windows\System32\conhost.exe`,
		UserID:      `DESKTOP\华为`,
	})
	for _, want := range []string{
		`<LogonTrigger>`,
		`<Interval>PT1M</Interval>`,
		`<RunLevel>LeastPrivilege</RunLevel>`,
		`<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>`,
		`<Command>C:\Windows\System32\conhost.exe</Command>`,
		`--headless`,
		`hostd.exe`,
		`guard`,
		`--home`,
	} {
		if !strings.Contains(xmlStr, want) {
			t.Fatalf("task XML missing %q:\n%s", want, xmlStr)
		}
	}
	encoded := EncodeUTF16LEBOM(xmlStr)
	if len(encoded) < 2 || encoded[0] != 0xFF || encoded[1] != 0xFE {
		t.Fatalf("expected UTF-16LE BOM")
	}
	if runtime.GOOS == "windows" {
		// Round-trip decode verifies valid UTF-16LE for Chinese characters.
		words := make([]uint16, (len(encoded)-2)/2)
		for i := range words {
			words[i] = uint16(encoded[2+2*i]) | uint16(encoded[2+2*i+1])<<8
		}
		if string(utf16.Decode(words)) != xmlStr {
			t.Fatalf("UTF-16LE round-trip mismatch")
		}
	}
}

func TestConcurrentReconcileAndEnsureSpawnOnlyOnce(t *testing.T) {
	home := t.TempDir()
	srv := newFakeHealthServer(t, "sec-race", 5001)
	writeTestLaunch(t, home, "org-race", srv.port(), "sec-race")

	var spawns atomic.Int64
	g, err := NewGuard(Options{
		HomeDir:        home,
		HealthInterval: 100 * time.Millisecond,
		HealthTimeout:  500 * time.Millisecond,
		Spawner: func(cfg LaunchConfig) (ManagedProcess, error) {
			n := spawns.Add(1)
			// Slow spawn exposes missing per-org locking between reconcileAll and ensure.
			time.Sleep(150 * time.Millisecond)
			p := newFakeProc(int(5000 + n))
			srv.pid.Store(int64(p.pid))
			srv.healthy.Store(true)
			return p, nil
		},
		IsAlive: func(pid int) bool { return pid >= 5001 },
		Kill:    func(int) error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Fire concurrent reconcileAll + ensure HTTP calls for the same org.
	var infoBytes []byte
	go func() { _ = g.Run(ctx) }()
	waitFor(t, 2*time.Second, func() bool {
		var err error
		infoBytes, err = os.ReadFile(GuardInfoPath(home))
		return err == nil && len(infoBytes) > 0
	})
	var info GuardInfo
	if err := json.Unmarshal(infoBytes, &info); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req, _ := http.NewRequest(http.MethodPost, info.Endpoint+"/v1/orgs/org-race/ensure", bytes.NewReader([]byte("{}")))
			req.Header.Set("Authorization", "Bearer "+info.Token)
			req.Header.Set("Content-Type", "application/json")
			resp, err := http.DefaultClient.Do(req)
			if err == nil {
				resp.Body.Close()
			}
		}()
	}
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			g.reconcileAll(ctx)
		}()
	}
	wg.Wait()
	if got := spawns.Load(); got != 1 {
		t.Fatalf("expected exactly 1 spawn under concurrent reconcile/ensure, got %d", got)
	}
}

func TestRotatingLogWriterRotatesAtLimit(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "guard.log")
	w, err := NewRotatingLogWriter(logPath, 64)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	for i := 0; i < 6; i++ {
		if _, err := w.Write([]byte("0123456789abcdef\n")); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(logPath); err != nil {
		t.Fatalf("expected active log file: %v", err)
	}
	if _, err := os.Stat(logPath + ".1"); err != nil {
		t.Fatalf("expected rotated log file .1: %v", err)
	}
}

func waitFor(t *testing.T, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("condition not met within %s", timeout)
}
