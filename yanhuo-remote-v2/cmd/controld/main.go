package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"yanhuo-remote-v2/internal/control"
)

func envFlagEnabled(name string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(name))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func main() {
	addr := flag.String("addr", "127.0.0.1:4881", "control plane listen address")
	dataDir := flag.String("data", defaultDataDir(), "data directory")
	publicURL := flag.String("public-url", "http://127.0.0.1:4881", "issuer/public base URL")
	relayURL := flag.String("relay-url", "", "relay endpoint advertised to host-services; defaults to public-url")
	mode := flag.String("mode", control.ServerModeLocal, "operating mode: local or cloud")
	webDir := flag.String("web", "", "built web/PWA directory to serve")
	downloadDir := flag.String("download", "", "directory containing public APK downloads")
	releaseFile := flag.String("release-file", "", "mobile-release.json path")
	flag.Parse()

	if *mode != control.ServerModeLocal && *mode != control.ServerModeCloud {
		log.Fatalf("invalid -mode %q (want local or cloud)", *mode)
	}
	allowLocalPasswordAuth := true
	if *mode == control.ServerModeCloud {
		allowLocalPasswordAuth = envFlagEnabled("YH_CONTROLD_ALLOW_LOCAL_AUTH")
	}

	rootCtx, stopRoot := context.WithCancel(context.Background())
	defer stopRoot()
	ctx := rootCtx
	auth, err := control.OpenAuthStoreWithOptions(ctx, filepath.Join(*dataDir, "control.db"), control.AuthStoreOptions{EnsureLocalIdentity: allowLocalPasswordAuth})
	if err != nil {
		log.Fatalf("open auth store: %v", err)
	}
	defer auth.Close()
	key, kid, err := control.LoadKey(filepath.Join(*dataDir, "jwt-rsa.pem"))
	if err != nil {
		log.Fatalf("load jwt key: %v", err)
	}

	controlServer := control.NewServerWithOptions(auth, key, kid, *publicURL, *relayURL, control.ServerOptions{
		Mode: *mode, WebDir: *webDir, DownloadDir: *downloadDir, ReleaseFile: *releaseFile,
		AllowLocalPasswordAuth: allowLocalPasswordAuth,
	})
	if err := controlServer.ConfigureChatRelay(os.Getenv("YH_CHAT_RELAY_HOST_ID"), os.Getenv("YH_CHAT_RELAY_SECRET")); err != nil {
		log.Fatalf("configure chat relay: %v", err)
	}
	controlServer.StartRelayJanitor(rootCtx)
	controlServer.StartMobileReleaseWatcher(rootCtx)
	srv := &http.Server{Addr: *addr, Handler: controlServer.Handler()}
	errCh := make(chan error, 1)
	go func() {
		log.Printf("[controld] listening on http://%s data=%s mode=%s", *addr, *dataDir, *mode)
		errCh <- srv.ListenAndServe()
	}()
	sig := make(chan os.Signal, 2)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	for {
		select {
		case received := <-sig:
			if received == syscall.SIGHUP {
				controlServer.CheckMobileReleaseUpdate()
				controlServer.BroadcastMobileReleaseNow()
				continue
			}
			stopRoot()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = srv.Shutdown(ctx)
			cancel()
			return
		case err := <-errCh:
			if err != nil && err != http.ErrServerClosed {
				log.Fatalf("serve: %v", err)
			}
			return
		}
	}
}

func defaultDataDir() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ".yanhuo"
	}
	return filepath.Join(home, ".yanhuo", "control")
}
