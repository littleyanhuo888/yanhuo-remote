package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"yanhuo-remote-v2/internal/control"
)

func main() {
	addr := flag.String("addr", "127.0.0.1:4881", "control plane listen address")
	dataDir := flag.String("data", defaultDataDir(), "data directory")
	publicURL := flag.String("public-url", "http://127.0.0.1:4881", "issuer/public base URL")
	relayURL := flag.String("relay-url", "", "relay endpoint advertised to host-services; defaults to public-url")
	mode := flag.String("mode", "local", "deployment mode: local|cloud")
	webDir := flag.String("web", "", "mobile PWA dist directory to serve (cloud mode)")
	downloadsDir := flag.String("downloads", "", "directory served at /download/ (defaults to sibling of -web)")
	releaseFile := flag.String("release", "", "mobile-release.json path (defaults to <data>/mobile-release.json)")
	flag.Parse()

	rootCtx, stopRoot := context.WithCancel(context.Background())
	defer stopRoot()
	ctx := rootCtx

	cloudMode := *mode == "cloud"
	var (
		auth *control.AuthStore
		err  error
	)
	if cloudMode {
		auth, err = control.OpenCloudAuthStore(ctx, filepath.Join(*dataDir, "control.db"))
	} else {
		auth, err = control.OpenAuthStore(ctx, filepath.Join(*dataDir, "control.db"))
	}
	if err != nil {
		log.Fatalf("open auth store: %v", err)
	}
	defer auth.Close()
	key, kid, err := control.LoadKey(filepath.Join(*dataDir, "jwt-rsa.pem"))
	if err != nil {
		log.Fatalf("load jwt key: %v", err)
	}

	controlServer := control.NewServerWithRelayURL(auth, key, kid, *publicURL, *relayURL)
	releasePath := *releaseFile
	if releasePath == "" {
		releasePath = filepath.Join(*dataDir, "mobile-release.json")
	}
	if err := controlServer.ConfigureCloud(control.CloudOptions{
		Mode:         *mode,
		WebDir:       *webDir,
		DownloadsDir: *downloadsDir,
		ReleaseFile:  releasePath,
	}); err != nil {
		log.Fatalf("configure control plane: %v", err)
	}
	if err := controlServer.ConfigureChatRelay(os.Getenv("YH_CHAT_RELAY_HOST_ID"), os.Getenv("YH_CHAT_RELAY_SECRET")); err != nil {
		log.Fatalf("configure chat relay: %v", err)
	}
	controlServer.StartRelayJanitor(rootCtx)
	controlServer.StartReleaseWatcher(rootCtx)
	controlServer.StartHostWorkspaceCancelJanitor(rootCtx)
	controlServer.StartAutomationScheduler(rootCtx)
	// The continuous reconciler strictly subsumes the legacy one-shot recovery:
	// it runs its first pass immediately on startup and then keeps mirroring,
	// dispatching inbox rows, and enforcing offline grace for the process lifetime.
	controlServer.StartBotReconciler(rootCtx)
	srv := &http.Server{Addr: *addr, Handler: controlServer.Handler()}
	errCh := make(chan error, 1)
	go func() {
		log.Printf("[controld] listening on http://%s data=%s mode=%s", *addr, *dataDir, *mode)
		errCh <- srv.ListenAndServe()
	}()
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	for {
		select {
		case received := <-sig:
			if received == syscall.SIGHUP {
				controlServer.ReloadMobileRelease()
				continue
			}
			runGracefulDrain(controlServer, srv, controldDrainTimeout(), stopRoot, log.Printf)
			return
		case err := <-errCh:
			if err != nil && err != http.ErrServerClosed {
				log.Fatalf("serve: %v", err)
			}
			return
		}
	}
}

// drainController is the control-plane seam the graceful drain sequence
// drives. *control.Server implements it; main_test uses a recording fake.
type drainController interface {
	// BeginDrain flips the server-wide draining flag (healthz reports
	// draining:true) and broadcasts server_draining to host control channels
	// and realtime sockets. Bot admission gates key off the same flag.
	BeginDrain() bool
	// WaitForRelayStreams blocks until every relay stream closed or ctx ends;
	// it reports whether the relay plane drained in time.
	WaitForRelayStreams(ctx context.Context) bool
	// CloseRelayForShutdown force-closes the websockets http.Server.Shutdown
	// cannot reclaim (they are hijacked): host control channels, realtime
	// sockets and every live stream.
	CloseRelayForShutdown(reason string)
}

type httpShutdowner interface {
	Shutdown(ctx context.Context) error
}

// controldDrainTimeout reads YH_CONTROLD_DRAIN_TIMEOUT_MS (default 10s): the
// stage-3 window for in-flight relay streams, short HTTP requests and bot
// turn persistence to finish before connections are closed forcefully.
func controldDrainTimeout() time.Duration {
	if raw := strings.TrimSpace(os.Getenv("YH_CONTROLD_DRAIN_TIMEOUT_MS")); raw != "" {
		if ms, err := strconv.Atoi(raw); err == nil && ms > 0 {
			return time.Duration(ms) * time.Millisecond
		}
	}
	return 10 * time.Second
}

// runGracefulDrain executes the RFC §3.2 staged shutdown:
//
//  1. draining=true (healthz body reports draining) and every connected
//     host/realtime websocket receives a server_draining notice; the relay
//     plane stops accepting new control registrations and stream derivations.
//  2. Wait for in-flight relay streams to close within the drain window.
//     Short HTTP requests complete on their own in the same window; bot turn
//     persistence is awaited through the lead-wired bot runner hook.
//  3. Whatever is still open after the window is closed forcefully —
//     hijacked websockets are invisible to http.Server.Shutdown, so the relay
//     plane must close them explicitly.
//  4. http.Server.Shutdown with the remaining budget, then the background
//     janitor/reconciler context is cancelled; main's deferred auth.Close
//     closes SQLite last.
func runGracefulDrain(dc drainController, srv httpShutdowner, window time.Duration, cancelBackground context.CancelFunc, logf func(string, ...any)) {
	if window <= 0 {
		window = 10 * time.Second
	}
	started := time.Now()
	logf("[controld] drain started (window=%s)", window)
	dc.BeginDrain()

	// Reserve a proportional slice of the window for the HTTP shutdown itself
	// so the whole sequence stays bounded even when streams ignore every
	// notice. The budget is strictly proportional — a fixed floor would invert
	// the split for small windows, letting the shutdown reserve eat the
	// natural-drain wait entirely. With the default 10s window the reserve is
	// 2.5s, ample for loopback HTTP shutdown.
	// The shutdown reserve is a floor, not a fixed slice: when streams drain
	// quickly the HTTP shutdown inherits the whole remaining window (RFC §3.2
	// grants in-flight short requests the full default window), while the
	// worst-case stream wait still leaves exactly window/4 for Shutdown.
	reserveFloor := window / 4
	naturalWait := window - reserveFloor

	waitCtx, waitCancel := context.WithTimeout(context.Background(), naturalWait)
	drained := dc.WaitForRelayStreams(waitCtx)
	waitCancel()
	shutdownBudget := window - time.Since(started)
	if shutdownBudget < reserveFloor {
		shutdownBudget = reserveFloor
	}
	if drained {
		logf("[controld] relay streams drained in %s", time.Since(started).Round(time.Millisecond))
	} else {
		logf("[controld] drain window expired with relay streams still open; closing relay plane")
	}
	// Whether or not the plane drained in time, closing it now is correct: on
	// the clean path this is a no-op, on the timeout path it unblocks the HTTP
	// handlers Shutdown waits for.
	dc.CloseRelayForShutdown("server shutting down")

	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), shutdownBudget)
	if err := srv.Shutdown(shutdownCtx); err != nil {
		logf("[controld] http shutdown: %v", err)
	}
	shutdownCancel()
	cancelBackground()
	logf("[controld] drain finished in %s", time.Since(started).Round(time.Millisecond))
}

func defaultDataDir() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ".yanhuo"
	}
	return filepath.Join(home, ".yanhuo", "control")
}
