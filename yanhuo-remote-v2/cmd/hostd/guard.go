package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"

	"yanhuo-remote-v2/internal/hostguard"
)

func runGuard(args []string) {
	action := "run"
	if len(args) > 0 && args[0] != "" && args[0][0] != '-' {
		action = args[0]
		args = args[1:]
	}
	fs := flag.NewFlagSet("hostd guard "+action, flag.ExitOnError)
	homeDir := fs.String("home", hostguard.DefaultHomeDir(), "desktop home directory (contains host/<orgId>/launch.json and guard.json)")
	hostDir := fs.String("host-dir", hostguard.DefaultHostDir(), "directory holding the installed hostd.exe copy")
	taskName := fs.String("task-name", hostguard.DefaultTaskName, "Windows scheduled task name")
	sourceExe := fs.String("source-exe", "", "source hostd.exe path for install (defaults to current executable)")
	healthInterval := fs.Duration("health-interval", hostguard.DefaultHealthInterval, "health check interval")
	healthTimeout := fs.Duration("health-timeout", hostguard.DefaultHealthTimeout, "health check timeout")
	disableKeepAwake := fs.Bool("disable-keep-awake", false, "disable OS keep-awake inhibitor")
	_ = fs.Parse(args)

	switch action {
	case "run":
		if logWriter, err := hostguard.NewRotatingLogWriter(hostguard.GuardLogPath(*homeDir), hostguard.DefaultMaxLogBytes); err == nil {
			log.SetOutput(logWriter)
			defer logWriter.Close()
		} else {
			log.Printf("[hostguard] could not open log file: %v", err)
		}
		g, err := hostguard.NewGuard(hostguard.Options{
			HomeDir:          *homeDir,
			HealthInterval:   *healthInterval,
			HealthTimeout:    *healthTimeout,
			DisableKeepAwake: *disableKeepAwake,
		})
		if err != nil {
			log.Fatalf("[hostguard] init failed: %v", err)
		}
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		if err := g.Run(ctx); err != nil {
			log.Fatalf("[hostguard] exited with error: %v", err)
		}
	case "install":
		st, err := hostguard.InstallTask(*taskName, *hostDir, *homeDir, *sourceExe)
		if err != nil {
			log.Fatalf("[hostguard] install failed: %v", err)
		}
		printJSON(st)
	case "uninstall":
		if err := hostguard.UninstallTask(*taskName, *hostDir); err != nil {
			log.Fatalf("[hostguard] uninstall failed: %v", err)
		}
		printJSON(map[string]any{"ok": true, "taskName": *taskName})
	case "status":
		st := hostguard.QueryTaskStatus(*taskName, *hostDir, *homeDir)
		printJSON(st)
	default:
		fmt.Fprintf(os.Stderr, "unknown guard action %q (expected run, install, uninstall, status)\n", action)
		os.Exit(2)
	}
	_ = time.Second
}

func printJSON(v any) {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v)
}
