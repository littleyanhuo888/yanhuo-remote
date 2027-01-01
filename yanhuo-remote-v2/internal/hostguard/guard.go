package hostguard

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	mathrand "math/rand/v2"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	GuardAPIVersion          = "1"
	DefaultHealthInterval    = 5 * time.Second
	DefaultHealthTimeout     = 2 * time.Second
	DefaultBackoffBase       = 1 * time.Second
	DefaultBackoffMax        = 30 * time.Second
	DefaultMaxPause          = 15 * time.Minute
	failureWindowDuration    = 10 * time.Minute
	consecutiveFailThreshold = 3
	maxFailuresInWindow      = 5
	gracefulShutdownWait     = 6 * time.Second
	DefaultStartupGrace      = 30 * time.Second
)

// ManagedProcess abstracts a spawned host-service process for unit tests.
type ManagedProcess interface {
	PID() int
	Wait() error
	Kill() error
}

// Options configures a Guard supervisor instance.
type Options struct {
	HomeDir          string
	HealthInterval   time.Duration
	HealthTimeout    time.Duration
	BackoffBase      time.Duration
	BackoffMax       time.Duration
	MaxPause         time.Duration
	StartupGrace     time.Duration
	DisableKeepAwake bool
	Spawner          func(cfg LaunchConfig) (ManagedProcess, error)
	IsAlive          func(pid int) bool
	Kill             func(pid int) error
	Rand             func() float64
}

// OrgSnapshot reports live supervision status for one organization.
type OrgSnapshot struct {
	OrganizationID           string `json:"organizationId"`
	State                    string `json:"state"`
	PID                      int    `json:"pid"`
	Port                     int    `json:"port"`
	Adopted                  bool   `json:"adopted"`
	ConsecutiveFailures      int    `json:"consecutiveFailures"`
	FailuresInWindow         int    `json:"failuresInWindow"`
	GivenUp                  bool   `json:"givenUp"`
	LastError                string `json:"lastError,omitempty"`
	RunningSessions          int    `json:"runningSessions"`
	AwaitingApprovalSessions int    `json:"awaitingApprovalSessions"`
	UpdatedAt                int64  `json:"updatedAt"`
}

// GuardSnapshot is returned by GET /v1/status.
type GuardSnapshot struct {
	PID             int                    `json:"pid"`
	Version         string                 `json:"version"`
	HomeDir         string                 `json:"homeDir"`
	Endpoint        string                 `json:"endpoint"`
	Paused          bool                   `json:"paused"`
	PausedUntil     int64                  `json:"pausedUntil,omitempty"`
	PauseReason     string                 `json:"pauseReason,omitempty"`
	KeepAwakeActive bool                   `json:"keepAwakeActive"`
	Orgs            map[string]OrgSnapshot `json:"orgs"`
}

type managedOrg struct {
	cfg                 LaunchConfig
	proc                ManagedProcess
	pid                 int
	adopted             bool
	state               string
	consecutiveFailures int
	failureTimes        []time.Time
	givenUp             bool
	nextRetryAt         time.Time
	lastError           string
	runningSessions     int
	awaitingSessions    int
	startedAt           time.Time
	everHealthy         bool
	updatedAt           time.Time
	exitedCh            chan struct{}
	stopping            bool
}

type healthResult struct {
	PID                      int `json:"pid"`
	RunningSessions          int `json:"runningSessions"`
	AwaitingApprovalSessions int `json:"awaitingApprovalSessions"`
}

// Guard supervises host-service processes across organizations using launch.json
// manifests, without opening state.db or connecting to relayd.
type Guard struct {
	opts       Options
	token      string
	httpClient *http.Client
	keepAwake  *KeepAwake

	mu          sync.Mutex
	orgLocks    map[string]*sync.Mutex
	endpoint    string
	port        int
	orgs        map[string]*managedOrg
	paused      bool
	pausedUntil time.Time
	pauseReason string
	pauseTimer  *time.Timer
	wakeCh      chan struct{}
	server      *http.Server
}

func NewGuard(opts Options) (*Guard, error) {
	if strings.TrimSpace(opts.HomeDir) == "" {
		opts.HomeDir = DefaultHomeDir()
	}
	absHome, err := filepath.Abs(opts.HomeDir)
	if err == nil {
		opts.HomeDir = absHome
	}
	if opts.HealthInterval <= 0 {
		opts.HealthInterval = DefaultHealthInterval
	}
	if opts.HealthTimeout <= 0 {
		opts.HealthTimeout = DefaultHealthTimeout
	}
	if opts.BackoffBase <= 0 {
		opts.BackoffBase = DefaultBackoffBase
	}
	if opts.BackoffMax <= 0 {
		opts.BackoffMax = DefaultBackoffMax
	}
	if opts.MaxPause <= 0 {
		opts.MaxPause = DefaultMaxPause
	}
	if opts.StartupGrace < 0 {
		opts.StartupGrace = 0
	} else if opts.StartupGrace == 0 {
		opts.StartupGrace = DefaultStartupGrace
	}
	if opts.Spawner == nil {
		opts.Spawner = spawnDetached
	}
	if opts.IsAlive == nil {
		opts.IsAlive = isProcessAlive
	}
	if opts.Kill == nil {
		opts.Kill = killProcess
	}
	if opts.Rand == nil {
		opts.Rand = mathrand.Float64
	}
	token, err := randomHex(32)
	if err != nil {
		return nil, fmt.Errorf("generate guard token: %w", err)
	}
	return &Guard{
		opts:       opts,
		token:      token,
		httpClient: &http.Client{Timeout: opts.HealthTimeout},
		keepAwake:  NewKeepAwake(opts.DisableKeepAwake),
		orgs:       make(map[string]*managedOrg),
		orgLocks:   make(map[string]*sync.Mutex),
		wakeCh:     make(chan struct{}, 1),
	}, nil
}

func (g *Guard) Endpoint() string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.endpoint
}

func (g *Guard) Token() string { return g.token }

func (g *Guard) triggerReconcile() {
	select {
	case g.wakeCh <- struct{}{}:
	default:
	}
}

// Run acquires the loopback listener, writes guard.json, adopts healthy existing
// host-service instances, and supervises launch.json configs until ctx is cancelled.
// On exit it intentionally leaves running host-service processes alive.
func (g *Guard) Run(ctx context.Context) error {
	if err := os.MkdirAll(g.opts.HomeDir, 0o700); err != nil {
		return fmt.Errorf("create home dir: %w", err)
	}
	if existing, err := ReadGuardInfo(g.opts.HomeDir); err == nil && existing.PID != os.Getpid() && g.opts.IsAlive(existing.PID) {
		if _, err := FetchGuardStatus(existing); err == nil {
			log.Printf("[hostguard] healthy guard already running (pid=%d endpoint=%s); exiting", existing.PID, existing.Endpoint)
			return nil
		}
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("listen loopback: %w", err)
	}
	tcpAddr := ln.Addr().(*net.TCPAddr)
	g.mu.Lock()
	g.port = tcpAddr.Port
	g.endpoint = fmt.Sprintf("http://127.0.0.1:%d", tcpAddr.Port)
	g.mu.Unlock()

	srv := &http.Server{Handler: g.handler()}
	g.mu.Lock()
	g.server = srv
	g.mu.Unlock()

	info := GuardInfo{
		PID:       os.Getpid(),
		Port:      tcpAddr.Port,
		Endpoint:  g.endpoint,
		Token:     g.token,
		StartedAt: time.Now().UnixMilli(),
		Version:   GuardAPIVersion,
		HomeDir:   g.opts.HomeDir,
	}
	infoBytes, err := json.MarshalIndent(info, "", "  ")
	if err != nil {
		_ = ln.Close()
		return err
	}
	if err := writeFileAtomic(GuardInfoPath(g.opts.HomeDir), infoBytes, 0o600); err != nil {
		_ = ln.Close()
		return fmt.Errorf("write guard.json: %w", err)
	}
	defer func() {
		g.keepAwake.Close()
		g.mu.Lock()
		if g.pauseTimer != nil {
			g.pauseTimer.Stop()
			g.pauseTimer = nil
		}
		g.mu.Unlock()
		if cur, err := ReadGuardInfo(g.opts.HomeDir); err == nil && cur.PID == os.Getpid() {
			_ = os.Remove(GuardInfoPath(g.opts.HomeDir))
		}
	}()

	errCh := make(chan error, 1)
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	log.Printf("[hostguard] listening on %s (home=%s)", g.endpoint, g.opts.HomeDir)
	g.reconcileAll(ctx)

	ticker := time.NewTicker(g.opts.HealthInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = srv.Shutdown(shutCtx)
			cancel()
			return nil
		case serveErr := <-errCh:
			return serveErr
		case <-ticker.C:
			g.reconcileAll(ctx)
		case <-g.wakeCh:
			g.reconcileAll(ctx)
		}
	}
}

func (g *Guard) Snapshot() GuardSnapshot {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now()
	orgs := make(map[string]OrgSnapshot, len(g.orgs))
	for id, m := range g.orgs {
		orgs[id] = OrgSnapshot{
			OrganizationID:           id,
			State:                    m.state,
			PID:                      m.pid,
			Port:                     m.cfg.Port,
			Adopted:                  m.adopted,
			ConsecutiveFailures:      m.consecutiveFailures,
			FailuresInWindow:         countRecent(m.failureTimes, now.Add(-failureWindowDuration)),
			GivenUp:                  m.givenUp,
			LastError:                m.lastError,
			RunningSessions:          m.runningSessions,
			AwaitingApprovalSessions: m.awaitingSessions,
			UpdatedAt:                m.updatedAt.UnixMilli(),
		}
	}
	var pausedUntil int64
	if g.paused && !g.pausedUntil.IsZero() {
		pausedUntil = g.pausedUntil.UnixMilli()
	}
	return GuardSnapshot{
		PID:             os.Getpid(),
		Version:         GuardAPIVersion,
		HomeDir:         g.opts.HomeDir,
		Endpoint:        g.endpoint,
		Paused:          g.paused,
		PausedUntil:     pausedUntil,
		PauseReason:     g.pauseReason,
		KeepAwakeActive: g.keepAwake.Active(),
		Orgs:            orgs,
	}
}

func (g *Guard) lockOrg(orgID string) func() {
	g.mu.Lock()
	if g.orgLocks == nil {
		g.orgLocks = make(map[string]*sync.Mutex)
	}
	lk, ok := g.orgLocks[orgID]
	if !ok {
		lk = &sync.Mutex{}
		g.orgLocks[orgID] = lk
	}
	g.mu.Unlock()
	lk.Lock()
	return lk.Unlock
}

func (g *Guard) reconcileAll(ctx context.Context) {
	configs, err := DiscoverLaunchConfigs(g.opts.HomeDir)
	if err != nil {
		log.Printf("[hostguard] discover launch configs failed: %v", err)
		return
	}

	g.mu.Lock()
	paused := g.paused
	if paused && !g.pausedUntil.IsZero() && time.Now().After(g.pausedUntil) {
		g.paused = false
		g.pausedUntil = time.Time{}
		g.pauseReason = ""
		if g.pauseTimer != nil {
			g.pauseTimer.Stop()
			g.pauseTimer = nil
		}
		paused = false
		log.Printf("[hostguard] pause expired; auto-resuming")
	}
	g.mu.Unlock()

	if paused {
		g.keepAwake.Update(0, 0)
		return
	}

	orgIDs := make([]string, 0, len(configs))
	for id := range configs {
		orgIDs = append(orgIDs, id)
	}

	totalRunning := 0
	totalAwaiting := 0
	for _, id := range orgIDs {
		unlock := g.lockOrg(id)
		g.mu.Lock()
		if g.paused {
			g.mu.Unlock()
			unlock()
			continue
		}
		// Re-read launch.json under the org lock so concurrent stop/remove
		// cannot be undone by a stale snapshot from DiscoverLaunchConfigs.
		cfg, err := ReadLaunchConfig(LaunchPath(g.opts.HomeDir, id))
		if err != nil {
			g.mu.Unlock()
			unlock()
			continue
		}
		g.ensureOrgEntryLocked(id, cfg)
		g.mu.Unlock()
		running, awaiting := g.checkOrg(ctx, id)
		unlock()
		totalRunning += running
		totalAwaiting += awaiting
	}
	g.keepAwake.Update(totalRunning, totalAwaiting)
}

func (g *Guard) checkOrg(ctx context.Context, orgID string) (int, int) {
	g.mu.Lock()
	m, ok := g.orgs[orgID]
	if !ok {
		g.mu.Unlock()
		return 0, 0
	}
	cfg := m.cfg
	pid := m.pid
	givenUp := m.givenUp
	nextRetry := m.nextRetryAt
	stopping := m.stopping
	g.mu.Unlock()

	if stopping || givenUp {
		return 0, 0
	}

	// Check current tracked process.
	if pid > 1 {
		// Check if the process died before its waiter cleared pid.
		if !g.opts.IsAlive(pid) {
			g.mu.Lock()
			stillOurs := m.pid == pid
			if stillOurs {
				m.pid = 0
				m.proc = nil
				m.adopted = false
				m.runningSessions = 0
				m.awaitingSessions = 0
				m.state = "stopped"
				m.updatedAt = time.Now()
			}
			g.mu.Unlock()
			if stillOurs {
				g.recordFailure(orgID, fmt.Sprintf("host-service pid %d exited unexpectedly", pid))
			}
			g.mu.Lock()
			givenUp = m.givenUp
			nextRetry = m.nextRetryAt
			g.mu.Unlock()
			if !givenUp && !time.Now().Before(nextRetry) {
				g.startOrAdoptLockedOrg(ctx, orgID, cfg)
			}
			return 0, 0
		}
		res, err := g.probeHealth(ctx, cfg.Port, cfg.Secret, pid)
		if err == nil {
			g.mu.Lock()
			m.state = "running"
			m.everHealthy = true
			m.consecutiveFailures = 0
			m.runningSessions = res.RunningSessions
			m.awaitingSessions = res.AwaitingApprovalSessions
			m.updatedAt = time.Now()
			g.mu.Unlock()
			return res.RunningSessions, res.AwaitingApprovalSessions
		}
		// Do not penalize a freshly spawned process while it runs DB migrations
		// and bootstraps pty-daemon within the startup grace window.
		g.mu.Lock()
		inGrace := !m.everHealthy && !m.startedAt.IsZero() && time.Since(m.startedAt) < g.opts.StartupGrace
		g.mu.Unlock()
		if inGrace {
			return 0, 0
		}
		g.mu.Lock()
		m.consecutiveFailures++
		fails := m.consecutiveFailures
		m.lastError = fmt.Sprintf("health check failed (%d/%d): %v", fails, consecutiveFailThreshold, err)
		m.updatedAt = time.Now()
		g.mu.Unlock()
		if fails >= consecutiveFailThreshold {
			log.Printf("[hostguard:%s] %d consecutive health failures; restarting", orgID, fails)
			g.killUnhealthy(orgID, pid, cfg)
			g.recordFailure(orgID, fmt.Sprintf("%d consecutive health check failures: %v", fails, err))
			// The stopping flag and the pid zeroing must become visible in one
			// atomic lock section: if the waiter goroutine could observe
			// stopping=false while pid still matches, it would record a
			// spurious "exited unexpectedly" failure for a deliberate kill.
			g.mu.Lock()
			m.stopping = false
			m.consecutiveFailures = 0
			m.pid = 0
			m.proc = nil
			m.adopted = false
			m.runningSessions = 0
			m.awaitingSessions = 0
			m.state = "stopped"
			givenUp = m.givenUp
			nextRetry = m.nextRetryAt
			g.mu.Unlock()
			if !givenUp && !time.Now().Before(nextRetry) {
				g.startOrAdoptLockedOrg(ctx, orgID, cfg)
			}
		}
		return 0, 0
	}

	if time.Now().Before(nextRetry) {
		return 0, 0
	}
	res := g.startOrAdoptLockedOrg(ctx, orgID, cfg)
	if res == nil {
		return 0, 0
	}
	return res.RunningSessions, res.AwaitingApprovalSessions
}

func (g *Guard) startOrAdoptLockedOrg(ctx context.Context, orgID string, cfg LaunchConfig) *healthResult {
	// Always attempt to adopt a healthy manifest instance first so we never
	// launch a duplicate host-service for the same organization.
	if manifest, err := ReadManifest(g.opts.HomeDir, orgID); err == nil && g.opts.IsAlive(manifest.PID) {
		port := parsePortFromURL(manifest.Endpoint)
		if port > 0 {
			if res, err := g.probeHealth(ctx, port, manifest.AuthToken, manifest.PID); err == nil {
				g.mu.Lock()
				m := g.ensureOrgEntryLocked(orgID, cfg)
				m.pid = manifest.PID
				m.adopted = true
				m.everHealthy = true
				m.state = "running"
				m.consecutiveFailures = 0
				m.runningSessions = res.RunningSessions
				m.awaitingSessions = res.AwaitingApprovalSessions
				m.updatedAt = time.Now()
				g.mu.Unlock()
				log.Printf("[hostguard:%s] adopted healthy host-service pid=%d port=%d", orgID, manifest.PID, port)
				return res
			}
			// The manifest process is alive but unhealthy. Spawning now would
			// launch a duplicate host-service for the same organization (and
			// race it for the port), so track the existing process instead and
			// let the standard health-failure path restart it: it receives the
			// same startup grace a fresh spawn would, and only after grace plus
			// consecutive failed probes is it killed and replaced.
			g.mu.Lock()
			m := g.ensureOrgEntryLocked(orgID, cfg)
			if m.pid <= 1 {
				m.pid = manifest.PID
				m.proc = nil
				m.adopted = true
				m.everHealthy = false
				m.startedAt = time.Now()
				m.consecutiveFailures = 0
				m.state = "starting"
				m.updatedAt = time.Now()
				g.mu.Unlock()
				log.Printf("[hostguard:%s] manifest pid=%d alive but unhealthy; tracking for supervised restart instead of spawning a duplicate", orgID, manifest.PID)
				return nil
			}
			g.mu.Unlock()
			return nil
		}
	}

	g.mu.Lock()
	if g.paused {
		g.mu.Unlock()
		return nil
	}
	m := g.ensureOrgEntryLocked(orgID, cfg)
	m.state = "starting"
	m.updatedAt = time.Now()
	g.mu.Unlock()

	proc, err := g.opts.Spawner(cfg)
	if err != nil {
		g.recordFailure(orgID, fmt.Sprintf("spawn failed: %v", err))
		g.mu.Lock()
		m.state = "stopped"
		m.updatedAt = time.Now()
		g.mu.Unlock()
		return nil
	}

	exitedCh := make(chan struct{})
	g.mu.Lock()
	m.proc = proc
	m.pid = proc.PID()
	m.adopted = false
	m.everHealthy = false
	m.startedAt = time.Now()
	m.exitedCh = exitedCh
	m.consecutiveFailures = 0
	m.updatedAt = time.Now()
	g.mu.Unlock()

	go func(pid int) {
		waitErr := proc.Wait()
		close(exitedCh)
		g.mu.Lock()
		cur, ok := g.orgs[orgID]
		if ok && cur.pid == pid {
			wasStopping := cur.stopping || g.paused
			cur.proc = nil
			cur.pid = 0
			cur.adopted = false
			cur.runningSessions = 0
			cur.awaitingSessions = 0
			cur.state = "stopped"
			cur.updatedAt = time.Now()
			g.mu.Unlock()
			if !wasStopping {
				reason := fmt.Sprintf("host-service pid %d exited unexpectedly", pid)
				if waitErr != nil {
					reason = fmt.Sprintf("%s: %v", reason, waitErr)
				}
				g.recordFailure(orgID, reason)
				g.triggerReconcile()
			}
			return
		}
		g.mu.Unlock()
	}(proc.PID())

	// Give a freshly spawned host-service a quick initial probe; if it's still
	// booting, the next health tick picks it up without counting against budget.
	if res, err := g.probeHealth(ctx, cfg.Port, cfg.Secret, proc.PID()); err == nil {
		g.mu.Lock()
		if m.pid == proc.PID() {
			m.state = "running"
			m.everHealthy = true
			m.runningSessions = res.RunningSessions
			m.awaitingSessions = res.AwaitingApprovalSessions
			m.updatedAt = time.Now()
		}
		g.mu.Unlock()
		return res
	}
	return nil
}

func (g *Guard) ensureOrgEntryLocked(orgID string, cfg LaunchConfig) *managedOrg {
	m, ok := g.orgs[orgID]
	if !ok {
		m = &managedOrg{cfg: cfg, state: "stopped", updatedAt: time.Now()}
		g.orgs[orgID] = m
	} else {
		m.cfg = cfg
	}
	return m
}

func (g *Guard) recordFailure(orgID, reason string) {
	now := time.Now()
	g.mu.Lock()
	defer g.mu.Unlock()
	m, ok := g.orgs[orgID]
	if !ok {
		return
	}
	cutoff := now.Add(-failureWindowDuration)
	kept := m.failureTimes[:0]
	for _, ts := range m.failureTimes {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	kept = append(kept, now)
	m.failureTimes = kept
	m.lastError = reason
	m.updatedAt = now
	if len(kept) >= maxFailuresInWindow {
		m.givenUp = true
		m.nextRetryAt = time.Time{}
		m.lastError = fmt.Sprintf("gave up after %d failures in 10m: %s", len(kept), reason)
		log.Printf("[hostguard:%s] %s", orgID, m.lastError)
		return
	}
	delay := backoffDelay(len(kept), g.opts.BackoffBase, g.opts.BackoffMax, g.opts.Rand())
	m.nextRetryAt = now.Add(delay)
	log.Printf("[hostguard:%s] failure %d/%d (%s); retry in %s", orgID, len(kept), maxFailuresInWindow, reason, delay.Round(time.Millisecond))
}

func backoffDelay(attempt int, base, maxDelay time.Duration, r float64) time.Duration {
	if attempt < 1 {
		attempt = 1
	}
	mult := math.Pow(2, float64(attempt-1))
	d := time.Duration(float64(base) * mult)
	if d > maxDelay || d <= 0 {
		d = maxDelay
	}
	jitter := 0.5 + r
	if jitter < 0.5 {
		jitter = 0.5
	}
	if jitter > 1.5 {
		jitter = 1.5
	}
	res := time.Duration(float64(d) * jitter)
	if res > maxDelay {
		return maxDelay
	}
	return res
}

func countRecent(times []time.Time, cutoff time.Time) int {
	n := 0
	for _, t := range times {
		if t.After(cutoff) {
			n++
		}
	}
	return n
}

func (g *Guard) probeHealth(ctx context.Context, port int, secret string, expectedPID int) (*healthResult, error) {
	url := fmt.Sprintf("http://127.0.0.1:%d/trpc/health.check", port)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+secret)
	resp, err := g.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("status %d", resp.StatusCode)
	}
	var payload struct {
		Result struct {
			Data struct {
				JSON healthResult `json:"json"`
			} `json:"data"`
		} `json:"result"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return nil, fmt.Errorf("decode health response: %w", err)
	}
	res := payload.Result.Data.JSON
	if expectedPID > 0 && res.PID != expectedPID {
		return nil, fmt.Errorf("pid mismatch: want %d got %d", expectedPID, res.PID)
	}
	return &res, nil
}

func (g *Guard) callHostShutdown(ctx context.Context, port int, secret string, resumeChats bool) error {
	body, _ := json.Marshal(map[string]any{
		"json": map[string]any{"resumeChats": resumeChats},
	})
	url := fmt.Sprintf("http://127.0.0.1:%d/trpc/host.shutdown", port)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+secret)
	req.Header.Set("Content-Type", "application/json")
	resp, err := g.httpClient.Do(req)
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("host.shutdown status %d", resp.StatusCode)
	}
	return nil
}

func (g *Guard) writeResumeMarker(orgID string, cfg LaunchConfig) {
	markerPath := cfg.ResumeMarkerFile
	if markerPath == "" {
		markerPath = filepath.Join(OrgDir(g.opts.HomeDir, orgID), ResumeMarkerFileName)
	}
	data, _ := json.Marshal(map[string]any{"requestedAt": time.Now().UnixMilli()})
	if err := writeFileAtomic(markerPath, data, 0o600); err != nil {
		log.Printf("[hostguard:%s] write resume marker failed: %v", orgID, err)
	}
}

// killUnhealthy marks the org as stopping and tears the process down. It
// deliberately does NOT clear the stopping flag on return: the caller must
// clear it in the same atomic lock section that zeroes the tracked pid, or
// the waiter goroutine can observe stopping=false with a matching pid and
// count a deliberate kill as a crash.
func (g *Guard) killUnhealthy(orgID string, pid int, cfg LaunchConfig) {
	g.mu.Lock()
	if m, ok := g.orgs[orgID]; ok {
		m.stopping = true
	}
	g.mu.Unlock()
	_ = g.callHostShutdown(context.Background(), cfg.Port, cfg.Secret, false)
	deadline := time.Now().Add(2 * time.Second)
	for g.opts.IsAlive(pid) && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	if g.opts.IsAlive(pid) {
		_ = g.opts.Kill(pid)
	}
}

func (g *Guard) stopOrg(ctx context.Context, orgID string, removeLaunch bool, resumeChats bool, forceKill bool) error {
	if !IsSafeOrgID(orgID) {
		return fmt.Errorf("invalid organizationId")
	}
	// Note: clearing m.pid before Wait completes avoids racing a crash failure count.
	g.mu.Lock()
	m := g.orgs[orgID]
	var cfg LaunchConfig
	var pid int
	var port int
	var secret string
	if m != nil {
		m.stopping = true
		cfg = m.cfg
		pid = m.pid
		port = m.cfg.Port
		secret = m.cfg.Secret
	}
	g.mu.Unlock()

	if cfg.OrganizationID == "" {
		if loaded, err := ReadLaunchConfig(LaunchPath(g.opts.HomeDir, orgID)); err == nil {
			cfg = loaded
			port = loaded.Port
			secret = loaded.Secret
		}
	}
	if manifest, err := ReadManifest(g.opts.HomeDir, orgID); err == nil {
		if pid <= 1 {
			pid = manifest.PID
		}
		if port <= 0 {
			port = parsePortFromURL(manifest.Endpoint)
		}
		if secret == "" {
			secret = manifest.AuthToken
		}
	}

	if resumeChats && cfg.OrganizationID != "" {
		g.writeResumeMarker(orgID, cfg)
	}
	if pid > 1 && g.opts.IsAlive(pid) {
		if forceKill {
			_ = g.opts.Kill(pid)
		} else {
			if port > 0 && secret != "" {
				_ = g.callHostShutdown(ctx, port, secret, resumeChats)
			}
			deadline := time.Now().Add(gracefulShutdownWait)
			for g.opts.IsAlive(pid) && time.Now().Before(deadline) {
				time.Sleep(50 * time.Millisecond)
			}
			if g.opts.IsAlive(pid) {
				_ = g.opts.Kill(pid)
			}
		}
	}

	if manifest, err := ReadManifest(g.opts.HomeDir, orgID); err == nil && (manifest.PID == pid || !g.opts.IsAlive(manifest.PID)) {
		_ = os.Remove(ManifestPath(g.opts.HomeDir, orgID))
	}
	if removeLaunch {
		_ = os.Remove(LaunchPath(g.opts.HomeDir, orgID))
	}

	g.mu.Lock()
	if m != nil {
		m.stopping = false
		m.pid = 0
		m.proc = nil
		m.adopted = false
		m.state = "stopped"
		m.runningSessions = 0
		m.awaitingSessions = 0
		m.updatedAt = time.Now()
		if removeLaunch {
			delete(g.orgs, orgID)
		}
	}
	g.mu.Unlock()
	return nil
}

func (g *Guard) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/status", g.withAuth(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, g.Snapshot())
	}))
	mux.HandleFunc("POST /v1/orgs/{orgId}/ensure", g.withAuth(func(w http.ResponseWriter, r *http.Request) {
		orgID := r.PathValue("orgId")
		if !IsSafeOrgID(orgID) {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid organizationId"})
			return
		}
		unlock := g.lockOrg(orgID)
		defer unlock()
		cfg, err := ReadLaunchConfig(LaunchPath(g.opts.HomeDir, orgID))
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
			return
		}
		g.mu.Lock()
		m := g.ensureOrgEntryLocked(orgID, cfg)
		m.givenUp = false
		m.failureTimes = nil
		m.nextRetryAt = time.Time{}
		m.lastError = ""
		paused := g.paused
		g.mu.Unlock()
		if !paused {
			g.checkOrg(r.Context(), orgID)
		}
		snap := g.Snapshot().Orgs[orgID]
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "org": snap, "paused": paused})
	}))
	mux.HandleFunc("POST /v1/orgs/{orgId}/restart", g.withAuth(func(w http.ResponseWriter, r *http.Request) {
		orgID := r.PathValue("orgId")
		if !IsSafeOrgID(orgID) {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid organizationId"})
			return
		}
		var body struct {
			ResumeChats bool `json:"resumeChats"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		unlock := g.lockOrg(orgID)
		defer unlock()
		if err := g.stopOrg(r.Context(), orgID, false, body.ResumeChats, false); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		cfg, err := ReadLaunchConfig(LaunchPath(g.opts.HomeDir, orgID))
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
			return
		}
		g.mu.Lock()
		m := g.ensureOrgEntryLocked(orgID, cfg)
		m.givenUp = false
		m.failureTimes = nil
		m.nextRetryAt = time.Time{}
		m.lastError = ""
		paused := g.paused
		g.mu.Unlock()
		if !paused {
			g.startOrAdoptLockedOrg(r.Context(), orgID, cfg)
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "org": g.Snapshot().Orgs[orgID]})
	}))
	mux.HandleFunc("POST /v1/orgs/{orgId}/reset", g.withAuth(func(w http.ResponseWriter, r *http.Request) {
		orgID := r.PathValue("orgId")
		if !IsSafeOrgID(orgID) {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid organizationId"})
			return
		}
		unlock := g.lockOrg(orgID)
		defer unlock()
		if err := g.stopOrg(r.Context(), orgID, false, false, true); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		cfg, err := ReadLaunchConfig(LaunchPath(g.opts.HomeDir, orgID))
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
			return
		}
		g.mu.Lock()
		m := g.ensureOrgEntryLocked(orgID, cfg)
		m.givenUp = false
		m.failureTimes = nil
		m.nextRetryAt = time.Time{}
		m.lastError = ""
		paused := g.paused
		g.mu.Unlock()
		if !paused {
			g.startOrAdoptLockedOrg(r.Context(), orgID, cfg)
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "org": g.Snapshot().Orgs[orgID]})
	}))
	mux.HandleFunc("POST /v1/orgs/{orgId}/stop", g.withAuth(func(w http.ResponseWriter, r *http.Request) {
		orgID := r.PathValue("orgId")
		if !IsSafeOrgID(orgID) {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid organizationId"})
			return
		}
		var body struct {
			RemoveLaunch bool `json:"removeLaunch"`
			ResumeChats  bool `json:"resumeChats"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		unlock := g.lockOrg(orgID)
		defer unlock()
		if err := g.stopOrg(r.Context(), orgID, body.RemoveLaunch, body.ResumeChats, false); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	}))
	mux.HandleFunc("POST /v1/pause", g.withAuth(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Reason       string `json:"reason"`
			TTLSeconds   int    `json:"ttlSeconds"`
			StopServices bool   `json:"stopServices"`
			ResumeChats  bool   `json:"resumeChats"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		ttl := g.opts.MaxPause
		if body.TTLSeconds > 0 {
			reqTTL := time.Duration(body.TTLSeconds) * time.Second
			if reqTTL < ttl {
				ttl = reqTTL
			}
		}
		if ttl > DefaultMaxPause {
			ttl = DefaultMaxPause
		}
		g.mu.Lock()
		g.paused = true
		g.pausedUntil = time.Now().Add(ttl)
		g.pauseReason = body.Reason
		if g.pauseTimer != nil {
			g.pauseTimer.Stop()
		}
		g.pauseTimer = time.AfterFunc(ttl, func() {
			g.mu.Lock()
			if g.paused && time.Now().After(g.pausedUntil.Add(-5*time.Millisecond)) {
				g.paused = false
				g.pausedUntil = time.Time{}
				g.pauseReason = ""
				g.pauseTimer = nil
				log.Printf("[hostguard] pause TTL elapsed; auto-resuming")
			}
			g.mu.Unlock()
			g.triggerReconcile()
		})
		orgIDs := make([]string, 0, len(g.orgs))
		for id := range g.orgs {
			orgIDs = append(orgIDs, id)
		}
		g.mu.Unlock()

		g.keepAwake.Update(0, 0)
		if body.StopServices {
			if configs, err := DiscoverLaunchConfigs(g.opts.HomeDir); err == nil {
				seen := make(map[string]struct{}, len(orgIDs)+len(configs))
				for _, id := range orgIDs {
					seen[id] = struct{}{}
				}
				for id := range configs {
					if _, ok := seen[id]; !ok {
						orgIDs = append(orgIDs, id)
					}
				}
			}
			for _, id := range orgIDs {
				unlock := g.lockOrg(id)
				_ = g.stopOrg(r.Context(), id, false, body.ResumeChats, false)
				unlock()
			}
		}
		writeJSON(w, http.StatusOK, g.Snapshot())
	}))
	mux.HandleFunc("POST /v1/resume", g.withAuth(func(w http.ResponseWriter, r *http.Request) {
		g.mu.Lock()
		g.paused = false
		g.pausedUntil = time.Time{}
		g.pauseReason = ""
		if g.pauseTimer != nil {
			g.pauseTimer.Stop()
			g.pauseTimer = nil
		}
		g.mu.Unlock()
		g.reconcileAll(r.Context())
		writeJSON(w, http.StatusOK, g.Snapshot())
	}))
	return mux
}

func (g *Guard) withAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil {
			host = r.RemoteAddr
		}
		ip := net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "loopback only"})
			return
		}
		authz := r.Header.Get("Authorization")
		if !strings.HasPrefix(authz, "Bearer ") {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
			return
		}
		got := strings.TrimPrefix(authz, "Bearer ")
		if subtle.ConstantTimeCompare([]byte(got), []byte(g.token)) != 1 {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
			return
		}
		next(w, r)
	}
}

func FetchGuardStatus(info *GuardInfo) (*GuardSnapshot, error) {
	req, err := http.NewRequest(http.MethodGet, strings.TrimRight(info.Endpoint, "/")+"/v1/status", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+info.Token)
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("guard status returned %d", resp.StatusCode)
	}
	var snap GuardSnapshot
	if err := json.NewDecoder(resp.Body).Decode(&snap); err != nil {
		return nil, err
	}
	return &snap, nil
}

func buildChildEnv(cfg LaunchConfig) []string {
	merged := make(map[string]string, len(cfg.Env)+4)
	for k, v := range cfg.Env {
		if k == "AUTH_TOKEN" || k == "HOST_PARENT_PID" || k == "BROWSER_BRIDGE_URL" || k == "BROWSER_BRIDGE_SECRET" {
			continue
		}
		merged[k] = v
	}
	merged["ORGANIZATION_ID"] = cfg.OrganizationID
	merged["HOST_SERVICE_PORT"] = fmt.Sprintf("%d", cfg.Port)
	merged["HOST_SERVICE_SECRET"] = cfg.Secret
	out := make([]string, 0, len(merged))
	for k, v := range merged {
		out = append(out, k+"="+v)
	}
	return out
}

// RotatingLogWriter is a thread-safe file writer that rotates <path> to <path>.1
// once the active file reaches maxBytes (default 10 MB).
type RotatingLogWriter struct {
	mu       sync.Mutex
	path     string
	maxBytes int64
	file     *os.File
	size     int64
}

func NewRotatingLogWriter(logPath string, maxBytes int64) (*RotatingLogWriter, error) {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxLogBytes
	}
	f, err := openRotatingLog(logPath, maxBytes)
	if err != nil {
		return nil, err
	}
	var size int64
	if st, err := f.Stat(); err == nil {
		size = st.Size()
	}
	return &RotatingLogWriter{path: logPath, maxBytes: maxBytes, file: f, size: size}, nil
}

func (w *RotatingLogWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.file != nil && w.size+int64(len(p)) > w.maxBytes && w.size > 0 {
		_ = w.file.Close()
		_ = os.Remove(w.path + ".1")
		_ = os.Rename(w.path, w.path+".1")
		f, err := os.OpenFile(w.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			w.file = nil
			w.size = 0
			return 0, err
		}
		w.file = f
		w.size = 0
	}
	if w.file == nil {
		return 0, errors.New("rotating log writer is closed")
	}
	n, err := w.file.Write(p)
	w.size += int64(n)
	return n, err
}

func (w *RotatingLogWriter) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.file == nil {
		return nil
	}
	err := w.file.Close()
	w.file = nil
	return err
}

func openRotatingLog(logPath string, maxBytes int64) (*os.File, error) {
	if strings.TrimSpace(logPath) == "" {
		return nil, nil
	}
	if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err != nil {
		return nil, err
	}
	if st, err := os.Stat(logPath); err == nil && st.Size() >= maxBytes {
		_ = os.Remove(logPath + ".1")
		_ = os.Rename(logPath, logPath+".1")
	}
	return os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
}

func parsePortFromURL(raw string) int {
	var scheme, host string
	if i := strings.Index(raw, "://"); i >= 0 {
		scheme = raw[:i]
		host = raw[i+3:]
	} else {
		host = raw
	}
	if i := strings.IndexByte(host, '/'); i >= 0 {
		host = host[:i]
	}
	_, portStr, err := net.SplitHostPort(host)
	if err != nil {
		if scheme == "https" {
			return 443
		}
		return 80
	}
	var p int
	_, _ = fmt.Sscanf(portStr, "%d", &p)
	return p
}

func randomHex(bytesLen int) (string, error) {
	b := make([]byte, bytesLen)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
