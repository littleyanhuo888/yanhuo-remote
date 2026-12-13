package providers

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
)

func wireOpenAIMessages(messages []Message) []map[string]any {
	out := make([]map[string]any, 0, len(messages))
	for _, message := range messages {
		switch message.Role {
		case "system", "user":
			out = append(out, map[string]any{"role": message.Role, "content": message.Content})
		case "assistant":
			item := map[string]any{"role": "assistant"}
			if message.Content == "" {
				item["content"] = nil
			} else {
				item["content"] = message.Content
			}
			if len(message.ToolCalls) > 0 {
				calls := make([]map[string]any, 0, len(message.ToolCalls))
				for _, call := range message.ToolCalls {
					calls = append(calls, map[string]any{
						"id":   call.ID,
						"type": "function",
						"function": map[string]any{
							"name":      call.Name,
							"arguments": call.ArgumentsJSON,
						},
					})
				}
				item["tool_calls"] = calls
			}
			out = append(out, item)
		case "tool":
			item := map[string]any{"role": "tool", "tool_call_id": message.ToolCallID, "content": message.Content}
			if message.Name != "" {
				item["name"] = message.Name
			}
			out = append(out, item)
		}
	}
	return out
}

func openAIToolDefinitions(tools []ToolDefinition) []map[string]any {
	out := make([]map[string]any, 0, len(tools))
	for _, tool := range tools {
		out = append(out, map[string]any{
			"type": "function",
			"function": map[string]any{
				"name":        tool.Name,
				"description": tool.Description,
				"parameters":  tool.Schema,
			},
		})
	}
	return out
}

type openAIStreamFrame struct {
	Choices []struct {
		Delta struct {
			Content          string `json:"content"`
			ReasoningContent string `json:"reasoning_content"`
			Reasoning        string `json:"reasoning"`
			ToolCalls        []struct {
				Index    int    `json:"index"`
				ID       string `json:"id"`
				Type     string `json:"type"`
				Function struct {
					Name      string `json:"name"`
					Arguments string `json:"arguments"`
				} `json:"function"`
			} `json:"tool_calls"`
		} `json:"delta"`
		FinishReason string `json:"finish_reason"`
	} `json:"choices"`
	Usage *struct {
		PromptTokens     int64 `json:"prompt_tokens"`
		CompletionTokens int64 `json:"completion_tokens"`
		InputTokens      int64 `json:"input_tokens"`
		OutputTokens     int64 `json:"output_tokens"`
	} `json:"usage"`
}

func (m *Manager) streamOpenAI(ctx context.Context, provider Provider, req StepRequest, onDelta func(StreamDelta)) (*StepResult, error) {
	payloadMap := map[string]any{
		"model":    req.Model,
		"messages": wireOpenAIMessages(req.Messages),
		"stream":   true,
	}
	if len(req.Tools) > 0 {
		payloadMap["tools"] = openAIToolDefinitions(req.Tools)
	}
	if effort := explicitOpenAIEffort(req.Effort); effort != "" {
		payloadMap["reasoning_effort"] = effort
	}

	endpoint := normalizeVersionedBaseURL(provider.BaseURL) + "/chat/completions"
	resp, _, err := m.postOpenAIStream(ctx, endpoint, provider.APIKey, payloadMap, true)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusBadRequest {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		lower := strings.ToLower(string(body))
		reasoningRejected := strings.Contains(lower, "reasoning_effort") || strings.Contains(lower, "unknown") || strings.Contains(lower, "unsupported")
		if _, hasReasoning := payloadMap["reasoning_effort"]; hasReasoning && reasoningRejected {
			delete(payloadMap, "reasoning_effort")
			resp, _, err = m.postOpenAIStream(ctx, endpoint, provider.APIKey, payloadMap, true)
			if err != nil {
				return nil, err
			}
			if resp.StatusCode == http.StatusBadRequest {
				body, _ = io.ReadAll(io.LimitReader(resp.Body, 4096))
				_ = resp.Body.Close()
				lower = strings.ToLower(string(body))
			}
		}
		if resp.StatusCode == http.StatusBadRequest && (strings.Contains(lower, "stream_options") || strings.Contains(lower, "include_usage")) {
			resp, _, err = m.postOpenAIStream(ctx, endpoint, provider.APIKey, payloadMap, false)
			if err != nil {
				return nil, err
			}
		} else if resp.StatusCode == http.StatusBadRequest {
			return nil, fmt.Errorf("model provider returned 400: %s", strings.TrimSpace(string(body)))
		}
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("model provider returned %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	result := &StepResult{}
	var answer, reasoning strings.Builder
	toolMap := map[int]*ToolCall{}
	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 8192), 4*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			break
		}
		var frame openAIStreamFrame
		if json.Unmarshal([]byte(data), &frame) != nil {
			continue
		}
		if frame.Usage != nil {
			result.InputTokens = frame.Usage.PromptTokens
			result.OutputTokens = frame.Usage.CompletionTokens
			if result.InputTokens == 0 {
				result.InputTokens = frame.Usage.InputTokens
			}
			if result.OutputTokens == 0 {
				result.OutputTokens = frame.Usage.OutputTokens
			}
		}
		if len(frame.Choices) == 0 {
			continue
		}
		choice := frame.Choices[0]
		if choice.FinishReason != "" {
			result.FinishReason = choice.FinishReason
		}
		delta := choice.Delta
		var streamDelta StreamDelta
		if delta.Content != "" {
			answer.WriteString(delta.Content)
			streamDelta.Text = delta.Content
		}
		if delta.ReasoningContent != "" {
			reasoning.WriteString(delta.ReasoningContent)
			streamDelta.Reasoning = delta.ReasoningContent
		} else if delta.Reasoning != "" {
			reasoning.WriteString(delta.Reasoning)
			streamDelta.Reasoning = delta.Reasoning
		}
		for _, wire := range delta.ToolCalls {
			if wire.Index < 0 {
				continue
			}
			call := toolMap[wire.Index]
			if call == nil {
				call = &ToolCall{ID: wire.ID}
				toolMap[wire.Index] = call
			}
			if wire.ID != "" {
				call.ID = wire.ID
			}
			call.Name += wire.Function.Name
			call.ArgumentsJSON += wire.Function.Arguments
		}
		if onDelta != nil && (streamDelta.Text != "" || streamDelta.Reasoning != "") {
			onDelta(streamDelta)
		}
	}
	scanErr := scanner.Err()

	indexes := make([]int, 0, len(toolMap))
	for index := range toolMap {
		indexes = append(indexes, index)
	}
	sort.Ints(indexes)
	for _, index := range indexes {
		call := toolMap[index]
		if call == nil || call.Name == "" {
			continue
		}
		if call.ID == "" {
			call.ID = fmt.Sprintf("call_%d", index)
		}
		result.ToolCalls = append(result.ToolCalls, *call)
	}
	result.Text = strings.TrimSpace(answer.String())
	result.Reasoning = strings.TrimSpace(reasoning.String())
	if scanErr != nil {
		return result, scanErr
	}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	return result, nil
}

func (m *Manager) postOpenAIStream(ctx context.Context, endpoint, apiKey string, payloadMap map[string]any, includeUsage bool) (*http.Response, bool, error) {
	payload := map[string]any{}
	for key, value := range payloadMap {
		payload[key] = value
	}
	if includeUsage {
		payload["stream_options"] = map[string]any{"include_usage": true}
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, false, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, false, err
	}
	req.Header.Set("content-type", "application/json")
	req.Header.Set("accept", "text/event-stream")
	if apiKey != "" {
		req.Header.Set("authorization", "Bearer "+apiKey)
	}
	resp, err := m.streamClient.Do(req)
	return resp, includeUsage, err
}

func normalizeEffort(effort string) string {
	switch strings.ToLower(strings.TrimSpace(effort)) {
	case "low", "minimal":
		return "low"
	case "", "medium", "normal":
		return "medium"
	case "high", "xhigh", "max":
		return "high"
	default:
		return ""
	}
}

func explicitOpenAIEffort(effort string) string {
	normalized := strings.ToLower(strings.TrimSpace(effort))
	if normalized == "" || normalized == "off" {
		return ""
	}
	return normalizeEffort(normalized)
}
