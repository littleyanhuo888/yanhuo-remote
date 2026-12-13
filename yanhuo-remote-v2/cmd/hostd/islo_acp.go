package main

import (
	"bufio"
	"context"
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

// runIsloACP is the ACP adapter for the Islo agent: `hostd islo-acp`. It is
// the same binary hostd launches through its own absolute path, so the
// bridge always follows the hostd build and install. stdout carries nothing
// but newline-delimited JSON-RPC; diagnostics go to stderr and carry no
// request bodies, credentials or host paths.
//
// Project directories are exposed only through the scoped workspace MCP
// endpoint when the client supplies a project cwd; client-provided MCP server
// configurations are still never trusted or forwarded.
func runIsloACP(args []string) {
	fs := flag.NewFlagSet("islo-acp", flag.ContinueOnError)
	dir := fs.String("dir", "", "Islo state directory inside the hostd config dir (config.json, sessions/)")
	cliPath := fs.String("islo", "", "path of the official islo executable; defaults to the config or the standard lookup")
	if err := fs.Parse(args); err != nil {
		os.Exit(2)
	}
	logger := log.New(os.Stderr, "islo-acp: ", log.LstdFlags|log.Lmicroseconds)
	if *dir == "" {
		logger.Print("usage: hostd islo-acp --dir <state dir> [--islo <islo.exe>]")
		os.Exit(2)
	}
	cfg, err := islo.LoadConfig(filepath.Join(*dir, "config.json"))
	if err != nil {
		logger.Print(err)
		os.Exit(1)
	}
	cli := *cliPath
	if cli == "" {
		cli, err = cfg.CLI()
		if err != nil {
			logger.Print(err)
			os.Exit(1)
		}
	}

	// The child CLI runs inside the state directory, not the ACP cwd: the
	// CLI reads project configuration from its working directory and the
	// chat must not pick up anything from a host repository.
	api := &islo.CLICaller{CLI: cli, Dir: *dir}
	store := islo.NewMappingStore(filepath.Join(*dir, "sessions"))
	stdout := bufio.NewWriterSize(os.Stdout, 64*1024)
	bridge := islo.NewBridge(api, store, cfg, stdout, logger)
	bridge.ShareFactory = api

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	logger.Printf("starting (factory %s, harness %s, model %s)", cfg.Factory, cfg.Harness, cfg.Model)
	err = bridge.Serve(ctx, os.Stdin)
	stdout.Flush()
	if err != nil && !errors.Is(err, io.EOF) {
		logger.Printf("stdin: %v", err)
		os.Exit(1)
	}
}
