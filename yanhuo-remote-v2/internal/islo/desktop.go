package islo

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type desktopModel struct {
	ID       string `json:"id"`
	Label    string `json:"label"`
	Harness  string `json:"-"`
	Model    string `json:"-"`
	Provider string `json:"-"`
}

func choice(harness, model, provider string) desktopModel {
	name := map[string]string{"codex": "Codex", "claude": "Claude Code"}[harness]
	if name == "" {
		name = harness
	}
	return desktopModel{harness + ":" + model, name + " · " + model, harness, model, provider}
}

// The factory binds the harness and model when the first message creates a run.
func queryDesktopModels(ctx context.Context, api Caller, cfg Config) ([]desktopModel, error) {
	first := choice(cfg.Harness, cfg.Model, cfg.ModelProvider)
	choices := []desktopModel{first}
	seen := map[string]bool{first.ID: true}
	var result struct {
		Models []struct {
			ID      string   `json:"id"`
			Enabled bool     `json:"enabled"`
			APIs    []string `json:"client_apis"`
		} `json:"models"`
	}
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	_, body, err := api.Call(ctx, "GET", "/inference/models", nil)
	if err != nil {
		return nil, fmt.Errorf("Islo model catalog unavailable: %w", err)
	}
	if err := json.Unmarshal(body, &result); err != nil {
		return nil, fmt.Errorf("Islo model catalog was not recognized")
	}
	for _, h := range []string{"codex", "claude"} {
		for _, row := range result.Models {
			if !row.Enabled || row.ID == "" {
				continue
			}
			_, base, _ := strings.Cut(row.ID, "/")
			if h == "codex" && (!strings.HasPrefix(base, "gpt-") || !contains(row.APIs, "openai_responses")) {
				continue
			}
			if h == "claude" && (!strings.HasPrefix(base, "claude-") || !contains(row.APIs, "anthropic_messages")) {
				continue
			}
			entry := choice(h, row.ID, "islo_inference")
			if !seen[entry.ID] {
				choices = append(choices, entry)
				seen[entry.ID] = true
			}
		}
	}
	return choices, nil
}

func desktopModels(ctx context.Context, api Caller, cfg Config) []desktopModel {
	choices, err := queryDesktopModels(ctx, api, cfg)
	if err != nil {
		return []desktopModel{choice(cfg.Harness, cfg.Model, cfg.ModelProvider)}
	}
	return choices
}

func (b *Bridge) choices(ctx context.Context, m *Mapping) []desktopModel {
	if m.RunID != "" || m.InflightSeq != 0 || m.NextSeq > 1 {
		return []desktopModel{choice(m.Harness, m.Model, m.ModelProvider)}
	}
	b.modelsOnce.Do(func() { b.models = desktopModels(ctx, b.api, b.cfg) })
	return b.models
}

func (b *Bridge) desktopOptions(ctx context.Context, m *Mapping) []map[string]any {
	current := choice(m.Harness, m.Model, m.ModelProvider)
	var opts []map[string]string
	for _, entry := range b.choices(ctx, m) {
		opts = append(opts, map[string]string{"name": entry.Label, "value": entry.ID})
	}
	return []map[string]any{{"id": "model", "configId": "model", "type": "select", "name": "Model", "category": "model", "currentValue": current.ID, "options": opts}}
}

func (b *Bridge) sessionResult(ctx context.Context, m *Mapping) map[string]any {
	res := map[string]any{"sessionId": m.SessionID}
	if b.Desktop {
		res["configOptions"] = b.desktopOptions(ctx, m)
	}
	return res
}

func (b *Bridge) setDesktopModel(ctx context.Context, id json.RawMessage, params json.RawMessage) {
	var in struct{ SessionID, ConfigID, Value string }
	if !b.Desktop || decode(params, &in) != nil || in.ConfigID != "model" || !sessionIDRe.MatchString(in.SessionID) {
		b.reply(id, nil, ErrUnsupported)
		return
	}
	s := b.session(in.SessionID)
	if !s.turnMu.TryLock() {
		b.reply(id, nil, ErrBusy)
		return
	}
	defer s.turnMu.Unlock()
	m, err := b.store.Load(in.SessionID)
	if err != nil {
		b.reply(id, nil, err)
		return
	}
	for _, entry := range b.choices(ctx, m) {
		if entry.ID != in.Value {
			continue
		}
		if m.Model != entry.Model || m.Harness != entry.Harness {
			m.Model, m.Harness, m.ModelProvider = entry.Model, entry.Harness, entry.Provider
			m.Effort = ""
			if err = b.store.Save(m); err != nil {
				b.reply(id, nil, err)
				return
			}
		}
		b.reply(id, map[string]any{"configOptions": b.desktopOptions(ctx, m)}, nil)
		return
	}
	b.reply(id, nil, param("Islo: select an available model in a new chat before sending the first message"))
}

// Never interpret an unreported token count as zero.
func reportedTokens(c *conversation) *int64 {
	var total int64
	found := false
	for _, item := range c.Items {
		if item.Kind != "manager_message" {
			continue
		}
		t := item.TranscriptSummary
		if t == nil || t.InputTokens == nil || t.OutputTokens == nil {
			return nil
		}
		total += *t.InputTokens + *t.OutputTokens
		found = true
	}
	if !found {
		return nil
	}
	return &total
}

func DesktopInfo(ctx context.Context, api Caller, cfg Config, dir, kind string) (any, error) {
	if kind == "models" {
		return queryDesktopModels(ctx, api, cfg)
	}
	if kind != "usage" {
		return nil, fmt.Errorf("unsupported desktop query")
	}
	var credit struct {
		Balance  *int64 `json:"balance_cents"`
		Currency string `json:"currency"`
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	if _, body, err := api.Call(ctx, "GET", "/credits/balance", nil); err == nil {
		if json.Unmarshal(body, &credit) != nil {
			credit.Balance = nil
		}
	}
	if credit.Currency == "" {
		credit.Currency = "USD"
	}
	mappingDir := filepath.Join(dir, "sessions")
	store := NewMappingStore(mappingDir)
	files, err := os.ReadDir(mappingDir)
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	var sessions, messages int
	var total int64
	complete := true
	groups := map[string]int{}
	for _, file := range files {
		if !file.Type().IsRegular() || !strings.HasSuffix(file.Name(), ".json") {
			continue
		}
		m, e := store.Load(strings.TrimSuffix(file.Name(), ".json"))
		if e != nil || m.Factory != cfg.Factory || m.RunID == "" {
			continue
		}
		sessions++
		groups[choice(m.Harness, m.Model, m.ModelProvider).Label]++
		messages += max(0, m.NextSeq-1)
		if m.InflightSeq != 0 && m.InflightUserItem == "" {
			messages--
		}
		if m.Tokens == nil {
			complete = false
		} else {
			total += *m.Tokens
		}
	}
	var tokens *int64
	if complete && sessions > 0 {
		tokens = &total
	}
	keys := make([]string, 0, len(groups))
	for k := range groups {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	rows := make([]map[string]any, 0, len(keys))
	for _, k := range keys {
		rows = append(rows, map[string]any{"model": k, "sessions": groups[k]})
	}
	return map[string]any{"model": choice(cfg.Harness, cfg.Model, cfg.ModelProvider).Label, "factory": cfg.Factory, "harness": cfg.Harness, "modelProvider": cfg.ModelProvider, "balanceCents": credit.Balance, "currency": credit.Currency, "sessions": sessions, "messages": messages, "tokens": tokens, "groups": rows}, nil
}
