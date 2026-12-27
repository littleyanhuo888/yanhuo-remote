package hostguard

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

const (
	LaunchFileName           = "launch.json"
	ManifestFileName         = "manifest.json"
	GuardFileName            = "guard.json"
	GuardLogFileName         = "guard.log"
	GuardLockFileName        = "guard.lock"
	ResumeMarkerFileName     = "chat-resume-marker.json"
	DefaultTaskName          = "YanhuoRemoteHostGuard"
	DefaultHostDirName       = "YanhuoHost"
	DefaultDesktopHomeName   = ".yanhuo-desktop"
	DefaultMaxLogBytes       = 10 * 1024 * 1024
)

var safeOrgIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)

// IsSafeOrgID validates that an organization ID is safe to use as a path segment.
func IsSafeOrgID(orgID string) bool {
	return safeOrgIDPattern.MatchString(orgID)
}

// LaunchConfig describes a host-service instance managed by hostd guard.
// AUTH_TOKEN is intentionally never stored here; host-service reads auth-token.enc directly.
type LaunchConfig struct {
	Version          int               `json:"version"`
	OrganizationID   string            `json:"organizationId"`
	Program          string            `json:"program"`
	Script           string            `json:"script"`
	Cwd              string            `json:"cwd,omitempty"`
	Port             int               `json:"port"`
	Secret           string            `json:"secret"`
	Env              map[string]string `json:"env"`
	LogFile          string            `json:"logFile,omitempty"`
	ResumeMarkerFile string            `json:"resumeMarkerFile,omitempty"`
	UpdatedAt        int64             `json:"updatedAt,omitempty"`
}

// Manifest mirrors host-service's manifest.json.
type Manifest struct {
	PID            int    `json:"pid"`
	Endpoint       string `json:"endpoint"`
	AuthToken      string `json:"authToken"`
	StartedAt      int64  `json:"startedAt"`
	OrganizationID string `json:"organizationId"`
}

// GuardInfo is written atomically to <home>/guard.json so desktop and scripts
// can locate and authenticate against the guard loopback control server.
type GuardInfo struct {
	PID       int    `json:"pid"`
	Port      int    `json:"port"`
	Endpoint  string `json:"endpoint"`
	Token     string `json:"token"`
	StartedAt int64  `json:"startedAt"`
	Version   string `json:"version"`
	HomeDir   string `json:"homeDir"`
}

// DefaultHomeDir resolves the desktop home directory without touching real user
// data when overridden via YANHUO_DESKTOP_HOME or SUPERSET_HOME_DIR.
func DefaultHomeDir() string {
	for _, key := range []string{"YANHUO_DESKTOP_HOME", "SUPERSET_HOME_DIR", "PARADEV_HOME_DIR"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			return v
		}
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return DefaultDesktopHomeName
	}
	return filepath.Join(home, DefaultDesktopHomeName)
}

// DefaultHostDir returns %LOCALAPPDATA%\YanhuoHost on Windows (or ~/.yanhuo-host elsewhere).
func DefaultHostDir() string {
	if local := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); local != "" {
		return filepath.Join(local, DefaultHostDirName)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return DefaultHostDirName
	}
	return filepath.Join(home, ".yanhuo-host")
}

func HostRootDir(homeDir string) string {
	return filepath.Join(homeDir, "host")
}

func OrgDir(homeDir, orgID string) string {
	return filepath.Join(HostRootDir(homeDir), orgID)
}

func LaunchPath(homeDir, orgID string) string {
	return filepath.Join(OrgDir(homeDir, orgID), LaunchFileName)
}

func ManifestPath(homeDir, orgID string) string {
	return filepath.Join(OrgDir(homeDir, orgID), ManifestFileName)
}

func GuardInfoPath(homeDir string) string {
	return filepath.Join(homeDir, GuardFileName)
}

func GuardLogPath(homeDir string) string {
	return filepath.Join(homeDir, GuardLogFileName)
}

func GuardLockPath(homeDir string) string {
	return filepath.Join(homeDir, GuardLockFileName)
}

func ReadLaunchConfig(path string) (LaunchConfig, error) {
	var cfg LaunchConfig
	data, err := os.ReadFile(path)
	if err != nil {
		return cfg, err
	}
	if err := json.Unmarshal(data, &cfg); err != nil {
		return cfg, fmt.Errorf("parse launch config: %w", err)
	}
	if !IsSafeOrgID(cfg.OrganizationID) {
		return cfg, fmt.Errorf("invalid organizationId %q", cfg.OrganizationID)
	}
	if strings.TrimSpace(cfg.Program) == "" || strings.TrimSpace(cfg.Script) == "" {
		return cfg, fmt.Errorf("launch config missing program or script")
	}
	if cfg.Port <= 0 || cfg.Port > 65535 {
		return cfg, fmt.Errorf("launch config invalid port %d", cfg.Port)
	}
	if strings.TrimSpace(cfg.Secret) == "" {
		return cfg, fmt.Errorf("launch config missing secret")
	}
	return cfg, nil
}

func ReadManifest(homeDir, orgID string) (*Manifest, error) {
	data, err := os.ReadFile(ManifestPath(homeDir, orgID))
	if err != nil {
		return nil, err
	}
	var m Manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, err
	}
	if m.PID <= 1 || m.Endpoint == "" || m.AuthToken == "" {
		return nil, fmt.Errorf("invalid manifest")
	}
	return &m, nil
}

func ReadGuardInfo(homeDir string) (*GuardInfo, error) {
	data, err := os.ReadFile(GuardInfoPath(homeDir))
	if err != nil {
		return nil, err
	}
	var info GuardInfo
	if err := json.Unmarshal(data, &info); err != nil {
		return nil, err
	}
	if info.PID <= 1 || info.Endpoint == "" || info.Token == "" {
		return nil, fmt.Errorf("invalid guard info")
	}
	return &info, nil
}

func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", path, os.Getpid())
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func DiscoverLaunchConfigs(homeDir string) (map[string]LaunchConfig, error) {
	out := make(map[string]LaunchConfig)
	root := HostRootDir(homeDir)
	entries, err := os.ReadDir(root)
	if err != nil {
		if os.IsNotExist(err) {
			return out, nil
		}
		return nil, err
	}
	for _, entry := range entries {
		if !entry.IsDir() || !IsSafeOrgID(entry.Name()) {
			continue
		}
		p := filepath.Join(root, entry.Name(), LaunchFileName)
		if _, err := os.Stat(p); err != nil {
			continue
		}
		cfg, err := ReadLaunchConfig(p)
		if err != nil {
			continue
		}
		if cfg.OrganizationID != entry.Name() {
			continue
		}
		out[cfg.OrganizationID] = cfg
	}
	return out, nil
}
