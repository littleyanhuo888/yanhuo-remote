package providers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const modelsCacheTTL = 5 * time.Minute

// modelsProbeTimeout caps one provider's GET /models probe. Twenty-plus
// read-only gateways must never serialize into the 25s tunnel timeout, so a
// single black-holed endpoint can cost at most this much wall time.
const modelsProbeTimeout = 3 * time.Second

// modelsProbeConcurrency bounds how many /models probes run in parallel
// during a List fan-out.
const modelsProbeConcurrency = 8

type modelsCacheEntry struct {
	models  []Model
	expires time.Time
	// dynamic is true when models came from a successful GET /models fetch
	// rather than the static configured catalog fallback.
	dynamic bool
}

// modelsFetchCall is the singleflight slot for one in-flight /models probe.
type modelsFetchCall struct {
	done chan struct{}
}

// Manager owns hostd's provider inventory. The host config file is writable;
// yanhuo/zcode imports are read-only compatibility views and are never
// rewritten by this package.
type Manager struct {
	configPath   string
	homeDir      string
	client       *http.Client
	streamClient *http.Client

	mu        sync.RWMutex
	providers map[string]Provider
	order     []string
	cache     map[string]modelsCacheEntry
	inflight  map[string]*modelsFetchCall
}

func NewManager(configDir string) (*Manager, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	return NewManagerWithHome(configDir, home)
}

func NewManagerWithHome(configDir, homeDir string) (*Manager, error) {
	streamTransport := http.DefaultTransport.(*http.Transport).Clone()
	streamTransport.ResponseHeaderTimeout = 60 * time.Second
	streamTransport.IdleConnTimeout = 90 * time.Second
	m := &Manager{
		configPath:   filepath.Join(configDir, "providers.json"),
		homeDir:      homeDir,
		client:       &http.Client{Timeout: 8 * time.Second},
		streamClient: &http.Client{Transport: streamTransport},
		providers:    map[string]Provider{},
		cache:        map[string]modelsCacheEntry{},
		inflight:     map[string]*modelsFetchCall{},
	}
	if err := m.Reload(); err != nil {
		return nil, err
	}
	return m, nil
}

func (m *Manager) ConfigPath() string { return m.configPath }

// Reload merges providers in strict priority order: hostd custom config,
// ~/.yanhuo/providers.json, ~/.yanhuo/llm.json, then zcode's provider_config.
// A duplicate id is won by the earlier, higher-priority source.
func (m *Manager) Reload() error {
	merged := map[string]Provider{}
	order := []string{}
	addAll := func(items []Provider) {
		for _, item := range items {
			if item.ID == "" {
				continue
			}
			if _, exists := merged[item.ID]; exists {
				continue
			}
			merged[item.ID] = item
			order = append(order, item.ID)
		}
	}

	custom, err := readProviderFile(m.configPath, "custom", false)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("providers: read %s: %w", m.configPath, err)
	}
	addAll(custom)

	yanhuo, err := readProviderFile(filepath.Join(m.homeDir, ".yanhuo", "providers.json"), "yanhuo", true)
	if err == nil {
		addAll(yanhuo)
	}
	llm, err := readProviderFile(filepath.Join(m.homeDir, ".yanhuo", "llm.json"), "yanhuo-llm", true)
	if err == nil {
		addAll(llm)
	}
	zcode, err := readZcodeProviders(filepath.Join(m.homeDir, ".zcode", "v2", "provider_config.json"))
	if err == nil {
		addAll(zcode)
	}

	m.mu.Lock()
	// Preserve the /models cache of every provider whose definition did not
	// change. SaveProvider/DeleteProvider/Reload must never invalidate the
	// twenty-plus unchanged read-only gateways — that is what made a single
	// save trigger a full rescan and cost 16+ seconds.
	preserved := map[string]modelsCacheEntry{}
	for id, entry := range m.cache {
		oldProvider, hadOld := m.providers[id]
		newProvider, hasNew := merged[id]
		if hadOld && hasNew && providerEquivalent(oldProvider, newProvider) {
			preserved[id] = entry
		}
	}
	m.providers = merged
	m.order = order
	m.cache = preserved
	m.mu.Unlock()
	return nil
}

// providerEquivalent compares every field that shapes the provider definition
// or its model catalog; a change in any of them invalidates the model cache.
func providerEquivalent(a, b Provider) bool {
	if a.ID != b.ID || a.Protocol != b.Protocol || a.BaseURL != b.BaseURL || a.APIKey != b.APIKey ||
		a.Enabled != b.Enabled || a.DefaultModel != b.DefaultModel || a.Source != b.Source || a.ReadOnly != b.ReadOnly {
		return false
	}
	if len(a.Models) != len(b.Models) {
		return false
	}
	for i := range a.Models {
		if a.Models[i] != b.Models[i] {
			return false
		}
	}
	return true
}

func (m *Manager) snapshot() ([]Provider, map[string]Provider) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	items := make([]Provider, 0, len(m.order))
	for _, id := range m.order {
		if provider, ok := m.providers[id]; ok {
			items = append(items, provider)
		}
	}
	byID := make(map[string]Provider, len(m.providers))
	for id, provider := range m.providers {
		byID[id] = provider
	}
	return items, byID
}

// List returns sanitized summaries. Static configured models are always
// present; enabled providers are then given a chance to refresh the list from
// GET /models through the five-minute cache. Probing is parallel with a fixed
// worker cap: a host with 20+ gateways must answer in a few seconds, not in
// 20+ serialized probe timeouts.
func (m *Manager) List(ctx context.Context) []ProviderSummary {
	items, _ := m.snapshot()
	out := make([]ProviderSummary, len(items))
	var wg sync.WaitGroup
	sem := make(chan struct{}, modelsProbeConcurrency)
	for i, provider := range items {
		wg.Add(1)
		go func(i int, provider Provider) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			withModels := provider
			withModels.Models = m.modelsFor(ctx, provider)
			out[i] = summarize(withModels)
		}(i, provider)
	}
	wg.Wait()
	return out
}

// Summary resolves one provider's sanitized summary, probing only that
// provider's /models endpoint. providers.save uses it so saving one gateway
// never rescans every read-only import.
func (m *Manager) Summary(ctx context.Context, id string) (ProviderSummary, bool) {
	provider, ok := m.Provider(id)
	if !ok {
		return ProviderSummary{}, false
	}
	withModels := provider
	withModels.Models = m.modelsFor(ctx, provider)
	return summarize(withModels), true
}

func (m *Manager) Provider(id string) (Provider, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	provider, ok := m.providers[id]
	return provider, ok
}

func (m *Manager) ResolveModelRef(ref string) (Provider, string, error) {
	providerID, modelID, err := ParseModelRef(ref)
	if err != nil {
		return Provider{}, "", err
	}
	provider, ok := m.Provider(providerID)
	if !ok {
		return Provider{}, "", fmt.Errorf("bad_params: unknown provider %q", providerID)
	}
	if !provider.Enabled {
		return Provider{}, "", fmt.Errorf("bad_params: provider %q is disabled", providerID)
	}
	if modelID == "" {
		modelID = provider.DefaultModel
	}
	if modelID == "" && len(provider.Models) > 0 {
		modelID = provider.Models[0].ID
	}
	if strings.TrimSpace(modelID) == "" {
		return Provider{}, "", fmt.Errorf("bad_params: provider %q has no model configured", providerID)
	}
	if provider.BaseURL == "" {
		return Provider{}, "", fmt.Errorf("bad_params: provider %q has no baseUrl", providerID)
	}
	return provider, modelID, nil
}

// FirstKeyedDefaultModel returns the fallback required by the subagent role
// system: the first enabled provider that both has an API key and names a
// usable default model.
func (m *Manager) FirstKeyedDefaultModel() string {
	items, _ := m.snapshot()
	for _, provider := range items {
		if !provider.Enabled || provider.APIKey == "" {
			continue
		}
		model := provider.DefaultModel
		if model == "" && len(provider.Models) > 0 {
			model = provider.Models[0].ID
		}
		if model != "" {
			return JoinModelRef(provider.ID, model)
		}
	}
	return ""
}

// ValidateUsableModelRef reports whether ref names a model that can actually
// run a subagent right now: the provider exists, is enabled, carries an API
// key, and the model is catalogued. Both the static configured catalog and
// the dynamically fetched /models cache count as catalogued; when the cache
// is cold a single on-demand probe is attempted, and an enabled keyed gateway
// without any discoverable catalog is allowed rather than falsely rejected.
func (m *Manager) ValidateUsableModelRef(ref string) error {
	providerID, modelID, err := ParseModelRef(ref)
	if err != nil {
		return err
	}
	provider, ok := m.Provider(providerID)
	if !ok {
		return fmt.Errorf("bad_params: unknown provider %q", providerID)
	}
	if !provider.Enabled {
		return fmt.Errorf("bad_params: provider %q is disabled", providerID)
	}
	if provider.APIKey == "" {
		return fmt.Errorf("bad_params: provider %q has no API key", providerID)
	}
	modelIn := func(models []Model) bool {
		for _, model := range models {
			if model.ID == modelID {
				return true
			}
		}
		return false
	}
	if provider.DefaultModel != "" && modelID == provider.DefaultModel {
		return nil
	}
	if modelIn(provider.Models) {
		return nil
	}

	// Dynamic catalog: use a valid cache entry, otherwise probe just this one
	// provider on demand (bounded by modelsProbeTimeout inside modelsFor).
	m.mu.RLock()
	cached, cachedOK := m.cache[provider.ID]
	cacheValid := cachedOK && time.Now().Before(cached.expires)
	m.mu.RUnlock()
	if !cacheValid {
		m.modelsFor(context.Background(), provider)
		m.mu.RLock()
		cached, cachedOK = m.cache[provider.ID]
		cacheValid = cachedOK
		m.mu.RUnlock()
	}
	if cacheValid && cached.dynamic {
		if modelIn(cached.models) {
			return nil
		}
		return fmt.Errorf("bad_params: model %q is not available on provider %q", modelID, providerID)
	}
	// No dynamic catalog could be fetched. If the provider has no static
	// catalog either there is nothing to validate against — allow the enabled,
	// keyed gateway instead of rejecting every model it serves.
	if len(provider.Models) == 0 {
		return nil
	}
	return fmt.Errorf("bad_params: model %q is not available on provider %q", modelID, providerID)
}

func validateProvider(provider Provider) error {
	provider.ID = strings.TrimSpace(provider.ID)
	if provider.ID == "" {
		return errors.New("bad_params: provider id is required")
	}
	if strings.Contains(provider.ID, "::") || strings.ContainsAny(provider.ID, " \t\r\n") {
		return errors.New("bad_params: provider id must not contain whitespace or ::")
	}
	if provider.Protocol == "" {
		provider.Protocol = ProtocolOpenAI
	}
	if provider.Protocol != ProtocolOpenAI && provider.Protocol != ProtocolAnthropic {
		return errors.New("bad_params: protocol must be openai or anthropic")
	}
	if strings.TrimSpace(provider.BaseURL) == "" {
		return errors.New("bad_params: baseUrl is required")
	}
	return nil
}

// SaveProvider creates or replaces one writable custom provider. An empty
// APIKey preserves the existing key when editing an existing custom provider,
// so browser clients never need to echo secrets back to hostd.
func (m *Manager) SaveProvider(provider Provider) error {
	provider.ID = strings.TrimSpace(provider.ID)
	provider.Name = strings.TrimSpace(provider.Name)
	provider.BaseURL = strings.TrimRight(strings.TrimSpace(provider.BaseURL), "/")
	if provider.Name == "" {
		provider.Name = provider.ID
	}
	if provider.Protocol == "" {
		provider.Protocol = ProtocolOpenAI
	}
	if err := validateProvider(provider); err != nil {
		return err
	}

	m.mu.Lock()
	existing, exists := m.providers[provider.ID]
	if exists && existing.Source == "custom" && provider.APIKey == "" {
		provider.APIKey = existing.APIKey
	}
	provider.Source = "custom"
	provider.ReadOnly = false
	if provider.DefaultModel == "" && len(provider.Models) > 0 {
		provider.DefaultModel = provider.Models[0].ID
	}
	m.providers[provider.ID] = provider
	if !containsString(m.order, provider.ID) {
		m.order = append([]string{provider.ID}, m.order...)
	}
	custom := m.customProvidersLocked()
	m.mu.Unlock()

	if err := writeProviderFile(m.configPath, custom); err != nil {
		return err
	}
	return m.Reload()
}

func (m *Manager) DeleteProvider(id string) error {
	m.mu.Lock()
	provider, exists := m.providers[id]
	if !exists {
		m.mu.Unlock()
		return fmt.Errorf("bad_params: provider %q not found", id)
	}
	if provider.Source != "custom" {
		m.mu.Unlock()
		return fmt.Errorf("bad_params: provider %q is read-only", id)
	}
	delete(m.providers, id)
	nextOrder := m.order[:0]
	for _, item := range m.order {
		if item != id {
			nextOrder = append(nextOrder, item)
		}
	}
	m.order = nextOrder
	custom := m.customProvidersLocked()
	m.mu.Unlock()

	if err := writeProviderFile(m.configPath, custom); err != nil {
		return err
	}
	return m.Reload()
}

func (m *Manager) customProvidersLocked() []Provider {
	out := []Provider{}
	for _, id := range m.order {
		provider, ok := m.providers[id]
		if ok && provider.Source == "custom" {
			out = append(out, provider)
		}
	}
	return out
}

func containsString(items []string, wanted string) bool {
	for _, item := range items {
		if item == wanted {
			return true
		}
	}
	return false
}

// modelsFor resolves the effective model catalog of one provider: static
// config for disabled/baseURL-less providers, otherwise the cached dynamic
// /models list. Probing is singleflighted per provider and bounded by
// modelsProbeTimeout so one black-holed gateway costs at most ~3s once, and
// concurrent List/Validate callers share the same probe.
func (m *Manager) modelsFor(ctx context.Context, provider Provider) []Model {
	static := append([]Model(nil), provider.Models...)
	if !provider.Enabled || provider.BaseURL == "" {
		return static
	}
	key := provider.ID
	now := time.Now()
	m.mu.RLock()
	cached, ok := m.cache[key]
	m.mu.RUnlock()
	if ok && now.Before(cached.expires) {
		if len(cached.models) > 0 {
			return append([]Model(nil), cached.models...)
		}
		return static
	}

	// Singleflight leader election. Waiters block on the leader's done
	// channel and then read the cache the leader populated.
	m.mu.Lock()
	if call, flying := m.inflight[key]; flying {
		m.mu.Unlock()
		select {
		case <-call.done:
		case <-ctx.Done():
			return static
		}
		m.mu.RLock()
		cached = m.cache[key]
		m.mu.RUnlock()
		if len(cached.models) > 0 {
			return append([]Model(nil), cached.models...)
		}
		return static
	}
	call := &modelsFetchCall{done: make(chan struct{})}
	m.inflight[key] = call
	m.mu.Unlock()

	fetchCtx, cancel := context.WithTimeout(ctx, modelsProbeTimeout)
	fetched, err := m.fetchModels(fetchCtx, provider)
	cancel()

	m.mu.Lock()
	entry := modelsCacheEntry{expires: time.Now().Add(modelsCacheTTL)}
	if err == nil && len(fetched) > 0 {
		entry.models = append([]Model(nil), fetched...)
		entry.dynamic = true
	} else {
		entry.models = append([]Model(nil), static...)
	}
	m.cache[key] = entry
	delete(m.inflight, key)
	close(call.done)
	m.mu.Unlock()

	if entry.dynamic {
		return append([]Model(nil), entry.models...)
	}
	return static
}

func (m *Manager) fetchModels(ctx context.Context, provider Provider) ([]Model, error) {
	endpoint := normalizeVersionedBaseURL(provider.BaseURL) + "/models"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	if provider.APIKey != "" {
		if provider.Protocol == ProtocolAnthropic {
			req.Header.Set("x-api-key", provider.APIKey)
			req.Header.Set("anthropic-version", "2023-06-01")
		} else {
			req.Header.Set("Authorization", "Bearer "+provider.APIKey)
		}
	}
	resp, err := m.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("models endpoint returned %d", resp.StatusCode)
	}
	var raw any
	if err := json.NewDecoder(resp.Body).Decode(&raw); err != nil {
		return nil, err
	}
	return parseModelsPayload(raw), nil
}

func parseModelsPayload(raw any) []Model {
	var list any
	if object, ok := raw.(map[string]any); ok {
		if data, ok := object["data"]; ok {
			list = data
		} else if models, ok := object["models"]; ok {
			list = models
		}
	} else {
		list = raw
	}
	array, ok := list.([]any)
	if !ok {
		return nil
	}
	seen := map[string]bool{}
	out := []Model{}
	for _, item := range array {
		var id, name string
		switch value := item.(type) {
		case string:
			id = value
		case map[string]any:
			id, _ = value["id"].(string)
			if id == "" {
				id, _ = value["name"].(string)
			}
			name, _ = value["display_name"].(string)
			if name == "" {
				name, _ = value["name"].(string)
			}
		}
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		if name == id {
			name = ""
		}
		out = append(out, Model{ID: id, Name: name})
	}
	return out
}

type providerJSON struct {
	ID           string            `json:"id"`
	Name         string            `json:"name"`
	Label        string            `json:"label"`
	Model        string            `json:"model"`
	Protocol     string            `json:"protocol"`
	Type         string            `json:"type"`
	BaseURL      string            `json:"baseUrl"`
	BaseURLSnake string            `json:"base_url"`
	APIKey       string            `json:"apiKey"`
	APIKeySnake  string            `json:"api_key"`
	Enabled      *bool             `json:"enabled"`
	DefaultModel string            `json:"defaultModel"`
	Models       []json.RawMessage `json:"models"`
}

type providersEnvelope struct {
	Providers []providerJSON `json:"providers"`
}

func readProviderFile(path, source string, readOnly bool) ([]Provider, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var envelope providersEnvelope
	if err := json.Unmarshal(data, &envelope); err != nil {
		return nil, err
	}
	items := envelope.Providers
	if len(items) == 0 {
		var direct []providerJSON
		if err := json.Unmarshal(data, &direct); err == nil {
			items = direct
		}
	}
	if len(items) == 0 {
		var single providerJSON
		if err := json.Unmarshal(data, &single); err == nil && (single.BaseURL != "" || single.BaseURLSnake != "") {
			items = []providerJSON{single}
		}
	}
	out := make([]Provider, 0, len(items))
	for _, item := range items {
		provider := providerFromJSON(item, source, readOnly)
		if provider.ID == "" || provider.BaseURL == "" {
			continue
		}
		out = append(out, provider)
	}
	return out, nil
}

func providerFromJSON(item providerJSON, source string, readOnly bool) Provider {
	baseURL := item.BaseURL
	if baseURL == "" {
		baseURL = item.BaseURLSnake
	}
	apiKey := item.APIKey
	if apiKey == "" {
		apiKey = item.APIKeySnake
	}
	protocol := strings.ToLower(strings.TrimSpace(item.Protocol))
	if protocol == "" {
		protocol = strings.ToLower(strings.TrimSpace(item.Type))
	}
	if strings.Contains(protocol, "anthropic") {
		protocol = ProtocolAnthropic
	} else {
		protocol = ProtocolOpenAI
	}
	enabled := true
	if item.Enabled != nil {
		enabled = *item.Enabled
	}
	models := []Model{}
	seen := map[string]bool{}
	for _, raw := range item.Models {
		var id, name string
		var asString string
		if json.Unmarshal(raw, &asString) == nil {
			id = asString
		} else {
			var object struct {
				ID   string `json:"id"`
				Name string `json:"name"`
			}
			if json.Unmarshal(raw, &object) == nil {
				id = object.ID
				name = object.Name
			}
		}
		if id != "" && !seen[id] {
			seen[id] = true
			models = append(models, Model{ID: id, Name: name})
		}
	}
	id := strings.TrimSpace(item.ID)
	name := strings.TrimSpace(item.Name)
	defaultModel := strings.TrimSpace(item.DefaultModel)
	if defaultModel == "" {
		defaultModel = strings.TrimSpace(item.Model)
	}
	if source == "yanhuo-llm" {
		if id == "" {
			id = "yanhuo-llm"
		}
		if name == "" {
			name = strings.TrimSpace(item.Label)
		}
		if name == "" {
			name = "Yanhuo LLM"
		}
	}
	return Provider{
		ID:           id,
		Name:         name,
		Protocol:     protocol,
		BaseURL:      strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		APIKey:       strings.TrimSpace(apiKey),
		Enabled:      enabled,
		DefaultModel: defaultModel,
		Models:       models,
		Source:       source,
		ReadOnly:     readOnly,
	}
}

func writeProviderFile(path string, providers []Provider) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	payload := map[string]any{"providers": providers}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(data, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func readZcodeProviders(path string) ([]Provider, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var raw struct {
		Config struct {
			ProviderOrder       []string `json:"providerOrder"`
			ProviderConfigRules struct {
				ProviderRules []struct {
					ProviderID   string `json:"providerId"`
					ProviderName string `json:"providerName"`
					Enabled      *bool  `json:"enabled"`
					Config       struct {
						Access struct {
							APIKey string `json:"apiKey"`
						} `json:"access"`
						API struct {
							Type    string `json:"type"`
							BaseURL string `json:"baseUrl"`
						} `json:"api"`
						PersonalModelIDs []string `json:"personalModelIds"`
						ModelOrder       []string `json:"modelOrder"`
					} `json:"config"`
				} `json:"providerRules"`
			} `json:"providerConfigRules"`
		} `json:"config"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, err
	}
	order := map[string]int{}
	for i, id := range raw.Config.ProviderOrder {
		order[id] = i
	}
	rules := append([]struct {
		ProviderID   string `json:"providerId"`
		ProviderName string `json:"providerName"`
		Enabled      *bool  `json:"enabled"`
		Config       struct {
			Access struct {
				APIKey string `json:"apiKey"`
			} `json:"access"`
			API struct {
				Type    string `json:"type"`
				BaseURL string `json:"baseUrl"`
			} `json:"api"`
			PersonalModelIDs []string `json:"personalModelIds"`
			ModelOrder       []string `json:"modelOrder"`
		} `json:"config"`
	}(nil), raw.Config.ProviderConfigRules.ProviderRules...)
	sort.SliceStable(rules, func(i, j int) bool { return order[rules[i].ProviderID] < order[rules[j].ProviderID] })

	out := []Provider{}
	for _, rule := range rules {
		if rule.Enabled != nil && !*rule.Enabled {
			continue
		}
		baseURL := strings.TrimRight(strings.TrimSpace(rule.Config.API.BaseURL), "/")
		apiKey := strings.TrimSpace(rule.Config.Access.APIKey)
		if baseURL == "" || apiKey == "" {
			continue
		}
		apiType := strings.ToLower(rule.Config.API.Type)
		protocol := ""
		if strings.Contains(apiType, "anthropic") {
			protocol = ProtocolAnthropic
		} else if strings.Contains(apiType, "openai") {
			protocol = ProtocolOpenAI
		} else {
			continue
		}
		ids := append(append([]string{}, rule.Config.ModelOrder...), rule.Config.PersonalModelIDs...)
		models := []Model{}
		seen := map[string]bool{}
		for _, id := range ids {
			if id != "" && !seen[id] {
				seen[id] = true
				models = append(models, Model{ID: id})
			}
		}
		name := rule.ProviderName
		if name == "" {
			name = rule.ProviderID
		}
		provider := Provider{
			ID:       "zcode-" + rule.ProviderID,
			Name:     name,
			Protocol: protocol,
			BaseURL:  baseURL,
			APIKey:   apiKey,
			Enabled:  true,
			Models:   models,
			Source:   "zcode",
			ReadOnly: true,
		}
		if len(models) > 0 {
			provider.DefaultModel = models[0].ID
		}
		out = append(out, provider)
	}
	return out, nil
}
