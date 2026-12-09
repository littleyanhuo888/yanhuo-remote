package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"yanhuo-remote-v2/internal/protocol"
	hostruntime "yanhuo-remote-v2/internal/runtime"
	"yanhuo-remote-v2/internal/store"
	"yanhuo-remote-v2/internal/tunnel"
)

type hostConfig struct {
	Name        string `json:"name"`
	RelayURL    string `json:"relayUrl,omitempty"`
	HostID      string `json:"hostId,omitempty"`
	DeviceToken string `json:"deviceToken,omitempty"`
	LocalToken  string `json:"localToken"`
}

func main() {
	configDir := flag.String("config-dir", defaultConfigDir(), "host config directory")
	localAddr := flag.String("local", "127.0.0.1:4880", "local loopback listen address")
	relayURL := flag.String("relay", "", "relay base URL used with --pair")
	pairCode := flag.String("pair", "", "pairing code from relayd")
	name := flag.String("name", "", "host display name")
	flag.Parse()

	if err := os.MkdirAll(*configDir, 0o700); err != nil {
		log.Fatalf("create config dir: %v", err)
	}
	cfgPath := filepath.Join(*configDir, "config.json")
	cfg, err := loadConfig(cfgPath)
	if err != nil {
		log.Fatalf("load config: %v", err)
	}
	if *name != "" {
		cfg.Name = *name
	}
	if cfg.Name == "" {
		cfg.Name, _ = os.Hostname()
	}
	if *relayURL != "" {
		cfg.RelayURL = *relayURL
	}
	if cfg.LocalToken == "" {
		cfg.LocalToken, err = randomToken("yh_local")
		if err != nil {
			log.Fatalf("generate local token: %v", err)
		}
	}

	if *pairCode != "" {
		if cfg.RelayURL == "" {
			log.Fatalf("--relay is required when using --pair")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		creds, err := tunnel.PairClient{RelayURL: cfg.RelayURL}.Pair(ctx, *pairCode, cfg.Name)
		cancel()
		if err != nil {
			log.Fatalf("pair host: %v", err)
		}
		cfg.HostID = creds.HostID
		cfg.DeviceToken = creds.DeviceToken
		log.Printf("paired as %s", cfg.HostID)
	}
	if err := saveConfig(cfgPath, cfg); err != nil {
		log.Fatalf("save config: %v", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	st, err := store.Open(ctx, filepath.Join(*configDir, "state.db"))
	if err != nil {
		log.Fatalf("open sqlite: %v", err)
	}
	defer st.Close()
	if interrupted, err := st.MarkInterruptedTurns(ctx); err != nil {
		log.Fatalf("recover interrupted turns: %v", err)
	} else if interrupted > 0 {
		log.Printf("marked %d interrupted turns after host restart", interrupted)
	}

	service := hostruntime.NewServiceWithOptions(st, cfg.Name, hostruntime.ServiceOptions{BlobDir: filepath.Join(*configDir, "blobs")})
	if cfg.HostID != "" {
		service.SetCredentials(&protocol.HostCredentials{HostID: cfg.HostID, DeviceToken: cfg.DeviceToken, RelayURL: cfg.RelayURL})
	}

	localServer := &http.Server{Addr: *localAddr, Handler: service.LocalHandler(cfg.LocalToken)}
	go func() {
		log.Printf("local api listening on http://%s (token in %s)", *localAddr, cfgPath)
		if err := localServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("local api: %v", err)
		}
	}()

	if cfg.RelayURL != "" && cfg.DeviceToken != "" {
		client := &tunnel.Client{
			RelayURL:    cfg.RelayURL,
			DeviceToken: cfg.DeviceToken,
			Handler:     service.HandleRPC,
		}
		go func() {
			if err := client.Run(ctx); err != nil && ctx.Err() == nil {
				log.Printf("tunnel exited: %v", err)
			}
		}()
	} else {
		log.Printf("relay not configured; running local-only mode")
	}

	<-ctx.Done()
	service.Shutdown()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = localServer.Shutdown(shutdownCtx)
}

func defaultConfigDir() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ".yanhuo-remote"
	}
	return filepath.Join(home, ".yanhuo-remote")
}

func loadConfig(path string) (hostConfig, error) {
	var cfg hostConfig
	b, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return cfg, nil
		}
		return cfg, err
	}
	return cfg, json.Unmarshal(b, &cfg)
}

func saveConfig(path string, cfg hostConfig) error {
	b, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func randomToken(prefix string) (string, error) {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return prefix + "_" + hex.EncodeToString(b[:]), nil
}
