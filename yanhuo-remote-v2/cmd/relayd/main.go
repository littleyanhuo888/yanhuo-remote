package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"yanhuo-remote-v2/internal/relay"
)

func main() {
	addr := flag.String("addr", ":4735", "public listen address")
	statePath := flag.String("state", "data/relay-state.json", "relay state file")
	webDir := flag.String("web", "web/dist", "built web directory")
	flag.Parse()

	srv, err := relay.NewServer(*statePath, *webDir)
	if err != nil {
		log.Fatalf("init relay: %v", err)
	}
	if token := srv.BootstrapToken(); token != "" {
		log.Printf("bootstrap owner token (shown once): %s", token)
	}
	log.Printf("relay state: %s", *statePath)

	httpServer := &http.Server{Addr: *addr, Handler: srv.Handler()}
	go func() {
		log.Printf("yanhuo-relayd listening on %s", *addr)
		if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("serve: %v", err)
		}
	}()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = httpServer.Shutdown(shutdownCtx)
}
