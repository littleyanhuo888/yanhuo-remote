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
	flag.Parse()

	rootCtx, stopRoot := context.WithCancel(context.Background())
	defer stopRoot()
	ctx := rootCtx
	auth, err := control.OpenAuthStore(ctx, filepath.Join(*dataDir, "control.db"))
	if err != nil {
		log.Fatalf("open auth store: %v", err)
	}
	defer auth.Close()
	key, kid, err := control.LoadKey(filepath.Join(*dataDir, "jwt-rsa.pem"))
	if err != nil {
		log.Fatalf("load jwt key: %v", err)
	}

	controlServer := control.NewServerWithRelayURL(auth, key, kid, *publicURL, *relayURL)
	if err := controlServer.ConfigureChatRelay(os.Getenv("YH_CHAT_RELAY_HOST_ID"), os.Getenv("YH_CHAT_RELAY_SECRET")); err != nil {
		log.Fatalf("configure chat relay: %v", err)
	}
	controlServer.StartRelayJanitor(rootCtx)
	srv := &http.Server{Addr: *addr, Handler: controlServer.Handler()}
	errCh := make(chan error, 1)
	go func() {
		log.Printf("[controld] listening on http://%s data=%s", *addr, *dataDir)
		errCh <- srv.ListenAndServe()
	}()
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	select {
	case <-sig:
		stopRoot()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	case err := <-errCh:
		if err != nil && err != http.ErrServerClosed {
			log.Fatalf("serve: %v", err)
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
