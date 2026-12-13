// Standalone stdio entry for the desktop IDE. No host daemon or web server.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"yanhuo-remote-v2/internal/islo"
)

func main() {
	dir := flag.String("dir", "", "absolute Islo configuration and session directory")
	info := flag.String("info", "", "one-shot desktop query: models or usage")
	flag.Parse()
	logger := log.New(os.Stderr, "islo-acp: ", 0)
	if !filepath.IsAbs(*dir) {
		logger.Fatal("--dir must be absolute")
	}
	// Never resolve project settings or commands relative to the open repository.
	cfg, err := islo.LoadConfig(filepath.Join(*dir, "config.json"))
	if err != nil {
		logger.Fatal(err)
	}
	if err := os.Chdir(*dir); err != nil {
		logger.Fatal(err)
	}
	cli, err := cfg.CLI()
	if err != nil {
		logger.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	api := &islo.CLICaller{CLI: cli, Dir: *dir}
	sessions := filepath.Join(*dir, "sessions")
	if *info != "" {
		data, err := islo.DesktopInfo(ctx, api, cfg, sessions, *info)
		if err != nil {
			logger.Fatal(err)
		}
		if err = json.NewEncoder(os.Stdout).Encode(data); err != nil {
			logger.Fatal(err)
		}
		return
	}
	out := bufio.NewWriterSize(os.Stdout, 64*1024)
	bridge := islo.NewBridge(api, islo.NewMappingStore(sessions), cfg, out, logger)
	bridge.Desktop = true
	bridge.ShareFactory = api
	err = bridge.Serve(ctx, os.Stdin)
	out.Flush()
	if err != nil && !errors.Is(err, io.EOF) {
		logger.Fatal(err)
	}
}
