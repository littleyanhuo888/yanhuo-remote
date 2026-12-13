package providers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func newTestManager(t *testing.T) *Manager {
	t.Helper()
	m, err := NewManagerWithHome(t.TempDir(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func sse(lines ...string) string {
	var out strings.Builder
	for _, line := range lines {
		out.WriteString(line)
		out.WriteString("\n\n")
	}
	return out.String()
}

func openAIChunk(delta map[string]any, usage map[string]any) string {
	frame := map[string]any{"choices": []map[string]any{{"delta": delta}}}
	if usage != nil {
		frame["usage"] = usage
	}
	data, _ := json.Marshal(frame)
	return "data: " + string(data)
}

func mapFromJSON(input string) map[string]any {
	var out map[string]any
	if err := json.Unmarshal([]byte(input), &out); err != nil {
		panic(err)
	}
	return out
}

func TestOpenAIStreamMergesSparseToolCallsAndRetriesStreamOptions(t *testing.T) {
	var requests int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			t.Errorf("unexpected path %q", r.URL.Path)
		}
		if got := r.Header.Get("authorization"); got != "Bearer test-key" {
			t.Errorf("authorization=%q", got)
		}
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Errorf("decode request: %v", err)
		}
		count := atomic.AddInt64(&requests, 1)
		if count == 1 {
			if _, ok := payload["stream_options"]; !ok {
				t.Errorf("first request missing stream_options")
			}
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"unknown field stream_options"}`))
			return
		}
		if _, ok := payload["stream_options"]; ok {
			t.Errorf("fallback request still carries stream_options")
		}
		w.Header().Set("content-type", "text/event-stream")
		_, _ = w.Write([]byte(sse(
			openAIChunk(map[string]any{"reasoning_content": "先分析"}, nil),
			openAIChunk(map[string]any{"tool_calls": []map[string]any{mapFromJSON(`{"index":2,"id":"call-write","function":{"name":"write_file","arguments":"{\"path"}}`)}}, nil),
			openAIChunk(map[string]any{"tool_calls": []map[string]any{mapFromJSON(`{"index":0,"id":"call-read","function":{"name":"read_file","arguments":"{\"path\":\"a.go\"}"}}`)}}, nil),
			openAIChunk(map[string]any{"tool_calls": []map[string]any{mapFromJSON(`{"index":2,"function":{"arguments":"\":\"b.go\",\"content\":\"x\"}"}}`)}}, nil),
			openAIChunk(map[string]any{"content": "完成"}, nil),
			openAIChunk(map[string]any{}, map[string]any{"prompt_tokens": 11, "completion_tokens": 7}),
			"data: [DONE]",
		)))
	}))
	defer server.Close()

	m := newTestManager(t)
	if err := m.SaveProvider(Provider{ID: "test", Name: "Test", Protocol: ProtocolOpenAI, BaseURL: server.URL, APIKey: "test-key", Enabled: true, DefaultModel: "model-x"}); err != nil {
		t.Fatal(err)
	}
	var deltas []StreamDelta
	result, err := m.StreamStep(context.Background(), StepRequest{
		ProviderID: "test",
		Model:      "model-x",
		Messages:   []Message{{Role: "user", Content: "hi"}},
		Tools:      []ToolDefinition{{Name: "read_file", Schema: map[string]any{"type": "object"}}},
	}, func(delta StreamDelta) { deltas = append(deltas, delta) })
	if err != nil {
		t.Fatal(err)
	}
	if atomic.LoadInt64(&requests) != 2 {
		t.Fatalf("requests=%d, want 2", requests)
	}
	if result.Text != "完成" || result.Reasoning != "先分析" {
		t.Fatalf("result text/reasoning=%q/%q", result.Text, result.Reasoning)
	}
	if result.InputTokens != 11 || result.OutputTokens != 7 {
		t.Fatalf("usage=%d/%d", result.InputTokens, result.OutputTokens)
	}
	if len(result.ToolCalls) != 2 {
		t.Fatalf("tool calls=%+v", result.ToolCalls)
	}
	if result.ToolCalls[0].ID != "call-read" || result.ToolCalls[0].Name != "read_file" || result.ToolCalls[0].ArgumentsJSON != `{"path":"a.go"}` {
		t.Fatalf("first tool call=%+v", result.ToolCalls[0])
	}
	if result.ToolCalls[1].ID != "call-write" || result.ToolCalls[1].ArgumentsJSON != `{"path":"b.go","content":"x"}` {
		t.Fatalf("second tool call=%+v", result.ToolCalls[1])
	}
	var sawText, sawReasoning bool
	for _, delta := range deltas {
		sawText = sawText || delta.Text == "完成"
		sawReasoning = sawReasoning || delta.Reasoning == "先分析"
	}
	if !sawText || !sawReasoning {
		t.Fatalf("deltas=%+v", deltas)
	}
}

func anthropicEvent(eventType string, body map[string]any) string {
	body["type"] = eventType
	data, _ := json.Marshal(body)
	return "event: " + eventType + "\ndata: " + string(data)
}

func TestAnthropicStreamThinkingToolUseAndUsage(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/messages" {
			t.Errorf("unexpected path %q", r.URL.Path)
		}
		if got := r.Header.Get("x-api-key"); got != "anth-key" {
			t.Errorf("x-api-key=%q", got)
		}
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Errorf("decode request: %v", err)
		}
		if payload["system"] == "" || payload["tools"] == nil {
			t.Errorf("payload missing system/tools: %+v", payload)
		}
		w.Header().Set("content-type", "text/event-stream")
		_, _ = w.Write([]byte(sse(
			anthropicEvent("message_start", map[string]any{"message": map[string]any{"usage": map[string]any{"input_tokens": 21, "output_tokens": 1}}}),
			anthropicEvent("content_block_start", map[string]any{"index": 1, "content_block": map[string]any{"type": "thinking"}}),
			anthropicEvent("content_block_delta", map[string]any{"index": 1, "delta": map[string]any{"type": "thinking_delta", "thinking": "深层推理"}}),
			anthropicEvent("content_block_start", map[string]any{"index": 0, "content_block": map[string]any{"type": "text"}}),
			anthropicEvent("content_block_delta", map[string]any{"index": 0, "delta": map[string]any{"type": "text_delta", "text": "答案"}}),
			anthropicEvent("content_block_start", map[string]any{"index": 2, "content_block": map[string]any{"type": "tool_use", "id": "toolu_1", "name": "read_file"}}),
			anthropicEvent("content_block_delta", map[string]any{"index": 2, "delta": map[string]any{"type": "input_json_delta", "partial_json": "{\"path\":\"main.go\"}"}}),
			anthropicEvent("message_delta", map[string]any{"delta": map[string]any{"stop_reason": "tool_use"}, "usage": map[string]any{"output_tokens": 13}}),
			anthropicEvent("message_stop", map[string]any{}),
		)))
	}))
	defer server.Close()

	m := newTestManager(t)
	if err := m.SaveProvider(Provider{ID: "anth", Protocol: ProtocolAnthropic, BaseURL: server.URL, APIKey: "anth-key", Enabled: true, DefaultModel: "claude-test"}); err != nil {
		t.Fatal(err)
	}
	result, err := m.StreamStep(context.Background(), StepRequest{
		ProviderID: "anth",
		Model:      "claude-test",
		Effort:     "high",
		Messages: []Message{
			{Role: "system", Content: "system prompt"},
			{Role: "user", Content: "question"},
		},
		Tools: []ToolDefinition{{Name: "read_file", Schema: map[string]any{"type": "object"}}},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if result.Text != "答案" || result.Reasoning != "深层推理" {
		t.Fatalf("result=%+v", result)
	}
	if len(result.ToolCalls) != 1 || result.ToolCalls[0].Name != "read_file" || result.ToolCalls[0].ArgumentsJSON != `{"path":"main.go"}` {
		t.Fatalf("tool calls=%+v", result.ToolCalls)
	}
	if result.InputTokens != 21 || result.OutputTokens != 13 || result.FinishReason != "tool_use" {
		t.Fatalf("usage/finish=%+v", result)
	}
}

func TestZcodeImportAndProviderSummaryNeverLeaksAPIKey(t *testing.T) {
	home := t.TempDir()
	zdir := filepath.Join(home, ".zcode", "v2")
	if err := os.MkdirAll(zdir, 0o755); err != nil {
		t.Fatal(err)
	}
	secret := "sk-live-abcdef123456"
	config := map[string]any{"config": map[string]any{
		"providerOrder": []string{"zai"},
		"providerConfigRules": map[string]any{"providerRules": []map[string]any{{
			"providerId": "zai", "providerName": "ZAI", "enabled": true,
			"config": map[string]any{
				"access":     map[string]any{"apiKey": secret},
				"api":        map[string]any{"type": "openai", "baseUrl": "http://127.0.0.1:1"},
				"modelOrder": []string{"glm-test"},
			},
		}}},
	}}
	data, _ := json.Marshal(config)
	if err := os.WriteFile(filepath.Join(zdir, "provider_config.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := NewManagerWithHome(t.TempDir(), home)
	if err != nil {
		t.Fatal(err)
	}
	provider, ok := m.Provider("zcode-zai")
	if !ok {
		t.Fatalf("zcode provider not imported")
	}
	if provider.Protocol != ProtocolOpenAI || provider.DefaultModel != "glm-test" || provider.APIKey != secret || !provider.ReadOnly {
		t.Fatalf("provider=%+v", provider)
	}
	encoded, err := json.Marshal(summarize(provider))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), secret) {
		t.Fatalf("summary leaked api key: %s", encoded)
	}
	var decoded map[string]any
	if json.Unmarshal(encoded, &decoded) != nil {
		t.Fatal("summary json invalid")
	}
	if decoded["hasApiKey"] != true || decoded["apiKeyHint"] != "3456" {
		t.Fatalf("summary redaction fields=%s", encoded)
	}
	if _, exists := decoded["apiKey"]; exists {
		t.Fatalf("summary contains apiKey field: %s", encoded)
	}
}

func TestSaveProviderEditsWithoutEchoingAPIKey(t *testing.T) {
	m := newTestManager(t)
	if err := m.SaveProvider(Provider{ID: "custom", Protocol: ProtocolOpenAI, BaseURL: "http://provider.test", APIKey: "secret-value", Enabled: true, DefaultModel: "m1"}); err != nil {
		t.Fatal(err)
	}
	if err := m.SaveProvider(Provider{ID: "custom", Protocol: ProtocolAnthropic, BaseURL: "http://provider.test", Enabled: true, DefaultModel: "m2"}); err != nil {
		t.Fatal(err)
	}
	provider, ok := m.Provider("custom")
	if !ok || provider.APIKey != "secret-value" || provider.Protocol != ProtocolAnthropic || provider.DefaultModel != "m2" {
		t.Fatalf("provider=%+v ok=%v", provider, ok)
	}
}

func TestStreamClientHasNoWholeBodyTimeout(t *testing.T) {
	m := newTestManager(t)
	if m.client.Timeout != 8*time.Second {
		t.Fatalf("metadata timeout=%v", m.client.Timeout)
	}
	if m.streamClient.Timeout != 0 {
		t.Fatalf("stream client timeout=%v", m.streamClient.Timeout)
	}
	transport, ok := m.streamClient.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("stream transport=%T", m.streamClient.Transport)
	}
	if transport.ResponseHeaderTimeout != 60*time.Second || transport.IdleConnTimeout != 90*time.Second {
		t.Fatalf("stream transport timeouts=%v/%v", transport.ResponseHeaderTimeout, transport.IdleConnTimeout)
	}
}

func TestOpenAIReasoningEffortExplicitOnlyAndDropsOn400(t *testing.T) {
	var requests int64
	var sawImplicitEffort bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload map[string]any
		_ = json.NewDecoder(r.Body).Decode(&payload)
		count := atomic.AddInt64(&requests, 1)
		if count == 1 {
			if payload["reasoning_effort"] != "high" {
				t.Errorf("first reasoning_effort=%v", payload["reasoning_effort"])
			}
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"unsupported parameter reasoning_effort"}`))
			return
		}
		if _, exists := payload["reasoning_effort"]; exists {
			sawImplicitEffort = true
		}
		w.Header().Set("content-type", "text/event-stream")
		_, _ = w.Write([]byte(sse(openAIChunk(map[string]any{"content": "ok"}, nil), "data: [DONE]")))
	}))
	defer server.Close()
	m := newTestManager(t)
	_ = m.SaveProvider(Provider{ID: "p", Protocol: ProtocolOpenAI, BaseURL: server.URL, APIKey: "k", Enabled: true, DefaultModel: "m"})
	result, err := m.StreamStep(context.Background(), StepRequest{ProviderID: "p", Model: "m", Effort: "high", Messages: []Message{{Role: "user", Content: "hi"}}}, nil)
	if err != nil || result.Text != "ok" {
		t.Fatalf("result=%+v err=%v", result, err)
	}
	if atomic.LoadInt64(&requests) != 2 || sawImplicitEffort {
		t.Fatalf("requests=%d retryEffort=%v", requests, sawImplicitEffort)
	}

}

func TestOpenAINoEffortOmitsReasoningEffort(t *testing.T) {
	var sawReasoning bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload map[string]any
		_ = json.NewDecoder(r.Body).Decode(&payload)
		_, sawReasoning = payload["reasoning_effort"]
		w.Header().Set("content-type", "text/event-stream")
		_, _ = w.Write([]byte(sse(openAIChunk(map[string]any{"content": "ok"}, nil), "data: [DONE]")))
	}))
	defer server.Close()
	m := newTestManager(t)
	_ = m.SaveProvider(Provider{ID: "p", Protocol: ProtocolOpenAI, BaseURL: server.URL, APIKey: "k", Enabled: true, DefaultModel: "m"})
	if _, err := m.StreamStep(context.Background(), StepRequest{ProviderID: "p", Model: "m", Messages: []Message{{Role: "user", Content: "hi"}}}, nil); err != nil {
		t.Fatal(err)
	}
	if sawReasoning {
		t.Fatal("reasoning_effort sent for empty effort")
	}
}

func TestYanhuoLLMSingleObjectCompatibility(t *testing.T) {
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".yanhuo"), 0o755); err != nil {
		t.Fatal(err)
	}
	data := []byte(`{"label":"我的烟火网关","base_url":"http://127.0.0.1:9","api_key":"secret","model":"glm-x","type":"openai"}`)
	if err := os.WriteFile(filepath.Join(home, ".yanhuo", "llm.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := NewManagerWithHome(t.TempDir(), home)
	if err != nil {
		t.Fatal(err)
	}
	provider, ok := m.Provider("yanhuo-llm")
	if !ok {
		t.Fatal("yanhuo-llm not imported")
	}
	if provider.Name != "我的烟火网关" || provider.DefaultModel != "glm-x" || provider.APIKey != "secret" {
		t.Fatalf("provider=%+v", provider)
	}
}

func TestAnthropicPreservesThinkingSignatureAndDropsThinkingOn400(t *testing.T) {
	var requests int64
	var replayHadThinkingBlock bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload map[string]any
		_ = json.NewDecoder(r.Body).Decode(&payload)
		count := atomic.AddInt64(&requests, 1)
		if count == 1 {
			if payload["thinking"] == nil {
				t.Errorf("first request missing thinking")
			}
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"Expected 'thinking' or 'redacted_thinking', but found 'tool_use'"}`))
			return
		}
		if payload["thinking"] != nil {
			t.Errorf("retry still has top-level thinking")
		}
		messages, _ := payload["messages"].([]any)
		for _, raw := range messages {
			msg, _ := raw.(map[string]any)
			if msg["role"] != "assistant" {
				continue
			}
			for _, blockRaw := range msg["content"].([]any) {
				block, _ := blockRaw.(map[string]any)
				if block["type"] == "thinking" && block["signature"] == "sig-1" {
					replayHadThinkingBlock = true
				}
			}
		}
		w.Header().Set("content-type", "text/event-stream")
		_, _ = w.Write([]byte(sse(anthropicEvent("message_start", map[string]any{"message": map[string]any{"usage": map[string]any{"input_tokens": 1}}}), anthropicEvent("message_stop", map[string]any{}))))
	}))
	defer server.Close()
	m := newTestManager(t)
	_ = m.SaveProvider(Provider{ID: "a", Protocol: ProtocolAnthropic, BaseURL: server.URL, APIKey: "k", Enabled: true, DefaultModel: "claude"})
	call := ToolCall{ID: "toolu_1", Name: "read_file", ArgumentsJSON: `{"path":"x"}`, Thinking: "思考", ThinkingSignature: "sig-1"}
	_, err := m.StreamStep(context.Background(), StepRequest{ProviderID: "a", Model: "claude", Effort: "high", Messages: []Message{{Role: "user", Content: "hi"}, {Role: "assistant", ToolCalls: []ToolCall{call}}, {Role: "tool", ToolCallID: "toolu_1", Name: "read_file", Content: "x"}}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if atomic.LoadInt64(&requests) != 2 {
		t.Fatalf("requests=%d", requests)
	}
	if !replayHadThinkingBlock {
		t.Fatal("signed thinking block was not replayed")
	}
}

func TestAnthropicCapturesSignature(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/event-stream")
		_, _ = w.Write([]byte(sse(
			anthropicEvent("content_block_start", map[string]any{"index": 0, "content_block": map[string]any{"type": "thinking"}}),
			anthropicEvent("content_block_delta", map[string]any{"index": 0, "delta": map[string]any{"type": "thinking_delta", "thinking": "思考"}}),
			anthropicEvent("content_block_delta", map[string]any{"index": 0, "delta": map[string]any{"type": "signature_delta", "signature": "sig-9"}}),
			anthropicEvent("content_block_start", map[string]any{"index": 1, "content_block": map[string]any{"type": "tool_use", "id": "toolu_9", "name": "read_file"}}),
			anthropicEvent("message_stop", map[string]any{}),
		)))
	}))
	defer server.Close()
	m := newTestManager(t)
	_ = m.SaveProvider(Provider{ID: "a", Protocol: ProtocolAnthropic, BaseURL: server.URL, APIKey: "k", Enabled: true, DefaultModel: "claude"})
	result, err := m.StreamStep(context.Background(), StepRequest{ProviderID: "a", Model: "claude", Effort: "high", Messages: []Message{{Role: "user", Content: "hi"}}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if result.ThinkingSignature != "sig-9" || len(result.ToolCalls) != 1 || result.ToolCalls[0].ThinkingSignature != "sig-9" {
		t.Fatalf("result=%+v", result)
	}
}

// slowModelsServer answers GET /models after the given delay and counts hits.
func slowModelsServer(t *testing.T, delay time.Duration, hits *int64, models ...string) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt64(hits, 1)
		time.Sleep(delay)
		data, _ := json.Marshal(map[string]any{"data": models})
		_, _ = w.Write(data)
	}))
	t.Cleanup(server.Close)
	return server
}

func TestListProbesProvidersInParallel(t *testing.T) {
	m := newTestManager(t)
	var hits int64
	// Six providers, each stalling 250ms. Serial probing would take 1.5s+;
	// the parallel fan-out must finish in well under a second.
	for i := 0; i < 6; i++ {
		server := slowModelsServer(t, 250*time.Millisecond, &hits, "m")
		id := strings.Join([]string{"p", strings.Repeat("x", i+1)}, "")
		if err := m.SaveProvider(Provider{ID: id, Protocol: ProtocolOpenAI, BaseURL: server.URL, APIKey: "k", Enabled: true, DefaultModel: "m"}); err != nil {
			t.Fatal(err)
		}
	}
	start := time.Now()
	summaries := m.List(context.Background())
	elapsed := time.Since(start)
	if len(summaries) != 6 {
		t.Fatalf("summaries=%d", len(summaries))
	}
	if elapsed > 1200*time.Millisecond {
		t.Fatalf("parallel probe took %v — probing is still serialized", elapsed)
	}
	if got := atomic.LoadInt64(&hits); got != 6 {
		t.Fatalf("probe hits=%d, want 6", got)
	}
	// A second List inside the cache TTL must not probe again.
	summaries = m.List(context.Background())
	if got := atomic.LoadInt64(&hits); got != 6 {
		t.Fatalf("cached list re-probed: hits=%d", got)
	}
	_ = summaries
}

func TestSaveProviderPreservesUnchangedProviderCache(t *testing.T) {
	home := t.TempDir()
	// Simulate a read-only yanhuo import with its own /models endpoint.
	var readOnlyHits int64
	roServer := slowModelsServer(t, 20*time.Millisecond, &readOnlyHits, "ro-model")
	yanhuoDir := filepath.Join(home, ".yanhuo")
	if err := os.MkdirAll(yanhuoDir, 0o755); err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(map[string]any{"providers": []map[string]any{{"id": "ro-gw", "baseUrl": roServer.URL, "apiKey": "k", "enabled": true}}})
	if err := os.WriteFile(filepath.Join(yanhuoDir, "providers.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := NewManagerWithHome(t.TempDir(), home)
	if err != nil {
		t.Fatal(err)
	}
	// Prime the cache of the read-only provider.
	m.List(context.Background())
	if got := atomic.LoadInt64(&readOnlyHits); got != 1 {
		t.Fatalf("initial probes=%d", got)
	}
	// Saving an unrelated custom provider must not invalidate ro-gw's cache.
	if err := m.SaveProvider(Provider{ID: "custom-1", Protocol: ProtocolOpenAI, BaseURL: "http://127.0.0.1:1", APIKey: "k", Enabled: true, DefaultModel: "m"}); err != nil {
		t.Fatal(err)
	}
	m.List(context.Background())
	if got := atomic.LoadInt64(&readOnlyHits); got != 1 {
		t.Fatalf("read-only gateway re-probed after unrelated save: hits=%d", got)
	}
}

func TestValidateUsableModelRefAcceptsDynamicModels(t *testing.T) {
	var hits int64
	server := slowModelsServer(t, 0, &hits, "dyn-model", "other")
	m := newTestManager(t)
	// No static catalog at all: everything comes from /models.
	if err := m.SaveProvider(Provider{ID: "gw", Protocol: ProtocolOpenAI, BaseURL: server.URL, APIKey: "k", Enabled: true}); err != nil {
		t.Fatal(err)
	}
	if err := m.ValidateUsableModelRef("gw::dyn-model"); err != nil {
		t.Fatalf("dynamic model must validate: %v", err)
	}
	if err := m.ValidateUsableModelRef("gw::other"); err != nil {
		t.Fatalf("second dynamic model must validate: %v", err)
	}
	if err := m.ValidateUsableModelRef("gw::garbage"); err == nil {
		t.Fatal("model outside the dynamic catalog must be rejected")
	}
}

func TestValidateUsableModelRefAllowsUncataloguedKeyedGateway(t *testing.T) {
	// An enabled keyed gateway whose /models endpoint is dead cannot be
	// validated against anything; it must be allowed rather than blocked.
	m := newTestManager(t)
	if err := m.SaveProvider(Provider{ID: "dead", Protocol: ProtocolOpenAI, BaseURL: "http://127.0.0.1:1", APIKey: "k", Enabled: true}); err != nil {
		t.Fatal(err)
	}
	if err := m.ValidateUsableModelRef("dead::anything"); err != nil {
		t.Fatalf("uncatalogued keyed gateway must be allowed: %v", err)
	}
	// But a provider WITH a static catalog still rejects unknown models even
	// when its probe fails.
	if err := m.SaveProvider(Provider{ID: "static-gw", Protocol: ProtocolOpenAI, BaseURL: "http://127.0.0.1:1", APIKey: "k", Enabled: true, Models: []Model{{ID: "only-this"}}}); err != nil {
		t.Fatal(err)
	}
	if err := m.ValidateUsableModelRef("static-gw::other"); err == nil {
		t.Fatal("static-catalog provider must reject uncatalogued model")
	}
	if err := m.ValidateUsableModelRef("static-gw::only-this"); err != nil {
		t.Fatalf("static catalog hit must pass: %v", err)
	}
	// Disabled / keyless providers are always rejected.
	if err := m.ValidateUsableModelRef("ghost::m"); err == nil {
		t.Fatal("unknown provider must be rejected")
	}
}

func TestAnthropicMergesAdjacentToolResults(t *testing.T) {
	messages := []Message{
		{Role: "user", Content: "run both"},
		{Role: "assistant", ToolCalls: []ToolCall{
			{ID: "t1", Name: "read_file", ArgumentsJSON: `{"path":"a"}`},
			{ID: "t2", Name: "read_file", ArgumentsJSON: `{"path":"b"}`},
		}},
		{Role: "tool", ToolCallID: "t1", Name: "read_file", Content: "aaa"},
		{Role: "tool", ToolCallID: "t2", Name: "read_file", Content: "bbb"},
		{Role: "assistant", Content: "done"},
	}
	_, wire := wireAnthropicMessages(messages)
	// Expect: user, assistant, ONE merged user with two tool_result blocks, assistant.
	if len(wire) != 4 {
		t.Fatalf("wire length=%d, want 4: %+v", len(wire), wire)
	}
	merged := wire[2]
	if merged["role"] != "user" {
		t.Fatalf("merged role=%v", merged["role"])
	}
	content, _ := merged["content"].([]map[string]any)
	if len(content) != 2 {
		t.Fatalf("tool_result blocks=%d, want 2: %+v", len(content), content)
	}
	for i, want := range []string{"t1", "t2"} {
		if content[i]["type"] != "tool_result" || content[i]["tool_use_id"] != want {
			t.Fatalf("block %d=%+v", i, content[i])
		}
	}
	// A lone tool result must still produce its own user message.
	_, wire2 := wireAnthropicMessages([]Message{{Role: "user", Content: "x"}, {Role: "tool", ToolCallID: "t", Content: "y"}})
	if len(wire2) != 2 {
		t.Fatalf("single tool result wire=%d", len(wire2))
	}
}
