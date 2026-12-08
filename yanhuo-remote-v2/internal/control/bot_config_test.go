package control

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestZcodeProviderConfigFallback(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	dir := filepath.Join(home, ".zcode", "v2")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	config := map[string]any{"config": map[string]any{
		"providerOrder": []string{"zai"},
		"providerConfigRules": map[string]any{"providerRules": []map[string]any{{
			"providerId": "zai", "providerName": "ZAI", "enabled": true,
			"config": map[string]any{"access": map[string]any{"apiKey": "secret"}, "api": map[string]any{"type": "openai", "baseUrl": "http://model.test/"}, "modelOrder": []string{"glm-test"}},
		}}},
	}}
	data, _ := json.Marshal(config)
	if err := os.WriteFile(filepath.Join(dir, "provider_config.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	selection, err := loadBotModelSelection()
	if err != nil {
		t.Fatal(err)
	}
	if selection.Provider.ID != "zcode-zai" || selection.Model != "glm-test" || selection.Provider.BaseURL != "http://model.test" || selection.Provider.APIKey != "secret" {
		t.Fatalf("selection=%+v", selection)
	}
}

func TestSupervisedShellCommandRunsAndReturnsOutput(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	output, err := runSupervisedShellCommand(ctx, "echo supervised-ok", "")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(output, "supervised-ok") {
		t.Fatalf("output=%q", output)
	}
}
