package providers

import "fmt"

const (
	ProtocolOpenAI    = "openai"
	ProtocolAnthropic = "anthropic"
)

// Model is one model exposed by a provider. Name is optional because most
// OpenAI-compatible /models endpoints only return an id.
type Model struct {
	ID   string `json:"id"`
	Name string `json:"name,omitempty"`
}

// Provider is the host-local, fully materialized provider configuration.
// APIKey is intentionally never copied into ProviderSummary.
type Provider struct {
	ID           string  `json:"id"`
	Name         string  `json:"name"`
	Protocol     string  `json:"protocol"`
	BaseURL      string  `json:"baseUrl"`
	APIKey       string  `json:"apiKey,omitempty"`
	Enabled      bool    `json:"enabled"`
	DefaultModel string  `json:"defaultModel,omitempty"`
	Models       []Model `json:"models,omitempty"`
	Source       string  `json:"source,omitempty"`
	ReadOnly     bool    `json:"readOnly,omitempty"`
}

// ProviderSummary is the only provider representation allowed to cross the
// RPC/relay boundary. It carries key presence and a tiny suffix hint for UX,
// but never the secret itself.
type ProviderSummary struct {
	ID           string  `json:"id"`
	Name         string  `json:"name"`
	Protocol     string  `json:"protocol"`
	BaseURL      string  `json:"baseUrl"`
	Enabled      bool    `json:"enabled"`
	DefaultModel string  `json:"defaultModel,omitempty"`
	Models       []Model `json:"models,omitempty"`
	Source       string  `json:"source,omitempty"`
	ReadOnly     bool    `json:"readOnly,omitempty"`
	HasAPIKey    bool    `json:"hasApiKey"`
	APIKeyHint   string  `json:"apiKeyHint,omitempty"`
}

func summarize(provider Provider) ProviderSummary {
	hint := ""
	if len(provider.APIKey) > 4 {
		hint = provider.APIKey[len(provider.APIKey)-4:]
	}
	return ProviderSummary{
		ID:           provider.ID,
		Name:         provider.Name,
		Protocol:     provider.Protocol,
		BaseURL:      provider.BaseURL,
		Enabled:      provider.Enabled,
		DefaultModel: provider.DefaultModel,
		Models:       append([]Model(nil), provider.Models...),
		Source:       provider.Source,
		ReadOnly:     provider.ReadOnly,
		HasAPIKey:    provider.APIKey != "",
		APIKeyHint:   hint,
	}
}

// ModelRef splits the canonical "<providerId>::<modelId>" reference used by
// subagent roles and sessions.
func ParseModelRef(ref string) (providerID, modelID string, err error) {
	for i := 0; i+1 < len(ref); i++ {
		if ref[i] == ':' && ref[i+1] == ':' {
			providerID, modelID = ref[:i], ref[i+2:]
			if providerID == "" || modelID == "" {
				break
			}
			return providerID, modelID, nil
		}
	}
	return "", "", fmt.Errorf("bad_params: model must use <providerId>::<modelId>")
}

func JoinModelRef(providerID, modelID string) string {
	return providerID + "::" + modelID
}

// ToolCall is the normalized function/tool invocation shared by the OpenAI
// and Anthropic stream decoders.
type ToolCall struct {
	ID                string `json:"id"`
	Name              string `json:"name"`
	ArgumentsJSON     string `json:"argumentsJson"`
	Thinking          string `json:"thinking,omitempty"`
	ThinkingSignature string `json:"thinkingSignature,omitempty"`
}

type ToolDefinition struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Schema      map[string]any `json:"schema"`
}

// Message is the provider-neutral tool-loop transcript. Tool responses use
// Role "tool" with ToolCallID set; Anthropic wire conversion turns those into
// user messages containing tool_result blocks.
type Message struct {
	Role              string     `json:"role"`
	Content           string     `json:"content,omitempty"`
	ToolCalls         []ToolCall `json:"toolCalls,omitempty"`
	ToolCallID        string     `json:"toolCallId,omitempty"`
	Name              string     `json:"name,omitempty"`
	Thinking          string     `json:"thinking,omitempty"`
	ThinkingSignature string     `json:"thinkingSignature,omitempty"`
}

type StepRequest struct {
	ProviderID string
	Model      string
	Messages   []Message
	Tools      []ToolDefinition
	Effort     string
	MaxTokens  int
}

type StreamDelta struct {
	Text      string
	Reasoning string
}

type StepResult struct {
	Text              string
	Reasoning         string
	ThinkingSignature string
	ToolCalls         []ToolCall
	InputTokens       int64
	OutputTokens      int64
	FinishReason      string
}
