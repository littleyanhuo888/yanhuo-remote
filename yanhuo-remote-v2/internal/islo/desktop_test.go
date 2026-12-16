package islo

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"testing"
)

type desktopFixture struct{}

func (desktopFixture) Call(_ context.Context, method, path string, _ []byte) (int, []byte, error) {
	if method != "GET" {
		return 0, nil, fmt.Errorf("unexpected method %s", method)
	}
	switch path {
	case "/inference/models":
		return 200, []byte(`{"models":[
   {"enabled":true,"id":"openai/gpt-6.2-astra","client_apis":["openai_responses"]},
   {"enabled":false,"id":"anthropic/claude-disabled","client_apis":["anthropic_messages"]},
   {"enabled":true,"id":"other/claude-invalid","client_apis":["openai_responses"]},
   {"enabled":true,"id":"anthropic/claude-test","client_apis":["anthropic_messages"]}]}`), nil
	case "/credits/balance":
		return 200, []byte(`{"balance_cents":1234,"currency":"USD"}`), nil
	}
	return 0, nil, fmt.Errorf("unexpected path %s", path)
}

func TestDesktopModelSwitchAndPin(t *testing.T) {
	ctx := context.Background()
	var out bytes.Buffer
	store := NewMappingStore(t.TempDir())
	b := NewBridge(desktopFixture{}, store, testCfg, &out, nil)
	b.Desktop = true
	m := &Mapping{SessionID: NewSessionID(), Harness: testCfg.Harness, Model: testCfg.Model, NextSeq: 1}
	if err := store.Save(m); err != nil {
		t.Fatal(err)
	}
	if len(b.choices(ctx, m)) != 2 {
		t.Fatal("expected only two compatible models")
	}
	change := func(model string) {
		t.Helper()
		out.Reset()
		raw, _ := json.Marshal(map[string]string{"sessionId": m.SessionID, "configId": "model", "value": model})
		b.setDesktopModel(ctx, json.RawMessage("1"), raw)
		var err error
		m, err = store.Load(m.SessionID)
		if err != nil {
			t.Fatal(err)
		}
	}
	change("claude:anthropic/claude-test")
	if m.Harness != "claude" || m.Model != "anthropic/claude-test" || m.ModelProvider != "islo_inference" {
		t.Fatal(out.String())
	}
	m.RunID = "remote"
	if err := store.Save(m); err != nil {
		t.Fatal(err)
	}
	change("codex:" + testCfg.Model)
	if m.Harness != "claude" || len(b.choices(ctx, m)) != 1 || !bytes.Contains(out.Bytes(), []byte("error")) {
		t.Fatal("changed an existing conversation")
	}
}

func TestDesktopUsageFiltersFactoryAndPreservesUnknown(t *testing.T) {
	dir := t.TempDir()
	store := NewMappingStore(filepath.Join(dir, "sessions"))
	for _, factory := range []string{testCfg.Factory, "other"} {
		m := &Mapping{SessionID: NewSessionID(), Factory: factory, Harness: testCfg.Harness, Model: testCfg.Model, RunID: "run", NextSeq: 3}
		if err := store.Save(m); err != nil {
			t.Fatal(err)
		}
	}
	summary, err := DesktopInfo(context.Background(), desktopFixture{}, testCfg, dir, "usage")
	if err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(summary)
	var result struct {
		Sessions, Messages, BalanceCents int
		Tokens                           *int64
	}
	if json.Unmarshal(data, &result) != nil || result.Sessions != 1 || result.Messages != 2 || result.Tokens != nil || result.BalanceCents != 1234 {
		t.Fatal(string(data))
	}
	var c conversation
	if err := json.Unmarshal([]byte(`{"items":[{"kind":"manager_message","transcript_summary":{"input_tokens":50,"output_tokens":20}}]}`), &c); err != nil {
		t.Fatal(err)
	}
	if counts := reportedTokens(&c); counts == nil || *counts != 70 {
		t.Fatal("wrong usage")
	}
	c.Items = append(c.Items, convItem{Kind: "manager_message"})
	if reportedTokens(&c) != nil {
		t.Fatal("partial totals must not be shown as complete")
	}
}

type failingDesktopFixture struct{}

func (failingDesktopFixture) Call(_ context.Context, _, _ string, _ []byte) (int, []byte, error) {
	return 0, nil, fmt.Errorf("network down")
}

func TestDesktopModelsInfoReportsCatalogFailure(t *testing.T) {
	if _, err := DesktopInfo(context.Background(), failingDesktopFixture{}, testCfg, t.TempDir(), "models"); err == nil {
		t.Fatal("expected the one-shot model query to report the catalog failure")
	}
	if choices := desktopModels(context.Background(), failingDesktopFixture{}, testCfg); len(choices) != 1 {
		t.Fatalf("interactive sessions should keep only the configured fallback, got %d", len(choices))
	}
}
