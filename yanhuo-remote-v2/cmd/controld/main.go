package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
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
	if err := controlServer.RecoverBotTurns(rootCtx); err != nil {
		log.Fatalf("recover bot turns: %v", err)
	}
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
			stopRoot()
			shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = srv.Shutdown(shutdownCtx)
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
