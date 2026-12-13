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

func wireAnthropicMessages(messages []Message) (string, []map[string]any) {
	systemParts := []string{}
	out := make([]map[string]any, 0, len(messages))
	for _, message := range messages {
		switch message.Role {
		case "system":
			if strings.TrimSpace(message.Content) != "" {
				systemParts = append(systemParts, message.Content)
			}
		case "user":
			if strings.TrimSpace(message.Content) == "" {
				continue
			}
			out = append(out, map[string]any{
				"role":    "user",
				"content": []map[string]any{{"type": "text", "text": message.Content}},
			})
		case "assistant":
			content := []map[string]any{}
			thinking := message.Thinking
			signature := message.ThinkingSignature
			if len(message.ToolCalls) > 0 {
				if thinking == "" {
					thinking = message.ToolCalls[0].Thinking
				}
				if signature == "" {
					signature = message.ToolCalls[0].ThinkingSignature
				}
			}
			if signature != "" {
				content = append(content, map[string]any{"type": "thinking", "thinking": thinking, "signature": signature})
			}
			if message.Content != "" {
				content = append(content, map[string]any{"type": "text", "text": message.Content})
			}
			for _, call := range message.ToolCalls {
				input := map[string]any{}
				if json.Unmarshal([]byte(call.ArgumentsJSON), &input) != nil {
					input = map[string]any{"_raw": call.ArgumentsJSON}
				}
				content = append(content, map[string]any{"type": "tool_use", "id": call.ID, "name": call.Name, "input": input})
			}
			if len(content) > 0 {
				out = append(out, map[string]any{"role": "assistant", "content": content})
			}
		case "tool":
			block := map[string]any{
				"type":        "tool_result",
				"tool_use_id": message.ToolCallID,
				"content":     message.Content,
			}
			// Anthropic rejects consecutive user messages: every tool_result
			// answering one parallel tool_use batch must live inside the SAME
			// user message. Merge adjacent tool responses into the previous
			// user message's content array.
			if n := len(out); n > 0 && out[n-1]["role"] == "user" {
				if content, ok := out[n-1]["content"].([]map[string]any); ok && len(content) > 0 {
					if content[0]["type"] == "tool_result" {
						out[n-1]["content"] = append(content, block)
						continue
					}
				}
			}
			out = append(out, map[string]any{
				"role":    "user",
				"content": []map[string]any{block},
			})
		}
	}
	return strings.Join(systemParts, "\n\n"), out
}

func anthropicToolDefinitions(tools []ToolDefinition) []map[string]any {
	out := make([]map[string]any, 0, len(tools))
	for _, tool := range tools {
		out = append(out, map[string]any{
			"name":         tool.Name,
			"description":  tool.Description,
			"input_schema": tool.Schema,
		})
	}
	return out
}

type anthropicBlockState struct {
	index      int
	kind       string
	id         string
	name       string
	text       strings.Builder
	thinking   strings.Builder
	signature  strings.Builder
	inputJSON  strings.Builder
	inputValue map[string]any
}

func (m *Manager) streamAnthropic(ctx context.Context, provider Provider, req StepRequest, onDelta func(StreamDelta)) (*StepResult, error) {
	system, messages := wireAnthropicMessages(req.Messages)
	maxTokens := clampMaxTokens(req.MaxTokens, 8192)
	payloadMap := map[string]any{
		"model":      req.Model,
		"max_tokens": maxTokens,
		"messages":   messages,
		"stream":     true,
	}
	if system != "" {
		payloadMap["system"] = system
	}
	if len(req.Tools) > 0 {
		payloadMap["tools"] = anthropicToolDefinitions(req.Tools)
	}
	if effort := normalizeEffort(req.Effort); effort != "" {
		budget := 1024
		switch effort {
		case "medium":
			budget = 2048
		case "high":
			budget = 4096
		}
		if maxTokens < budget+1024 {
			maxTokens = budget + 1024
			payloadMap["max_tokens"] = maxTokens
		}
		payloadMap["thinking"] = map[string]any{"type": "enabled", "budget_tokens": budget}
	}
	thinkingRejectedBeforeSend := hasUnsignedAnthropicToolUse(req.Messages)
	if thinkingRejectedBeforeSend {
		delete(payloadMap, "thinking")
	}
	post := func(payload map[string]any) (*http.Response, error) {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return nil, err
		}
		endpoint := normalizeVersionedBaseURL(provider.BaseURL) + "/messages"
		httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encoded))
		if err != nil {
			return nil, err
		}
		httpReq.Header.Set("content-type", "application/json")
		httpReq.Header.Set("accept", "text/event-stream")
		httpReq.Header.Set("anthropic-version", "2023-06-01")
		if provider.APIKey != "" {
			httpReq.Header.Set("x-api-key", provider.APIKey)
		}
		return m.streamClient.Do(httpReq)
	}
	resp, err := post(payloadMap)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusBadRequest {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		lower := strings.ToLower(string(body))
		_, hasThinking := payloadMap["thinking"]
		thinkingRejected := strings.Contains(lower, "thinking") || strings.Contains(lower, "tool_use") || strings.Contains(lower, "unknown") || strings.Contains(lower, "unsupported")
		if hasThinking && thinkingRejected {
			delete(payloadMap, "thinking")
			resp, err = post(payloadMap)
			if err != nil {
				return nil, err
			}
		} else {
			return nil, fmt.Errorf("model provider returned 400: %s", strings.TrimSpace(string(body)))
		}
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("model provider returned %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	result := &StepResult{}
	blocks := map[int]*anthropicBlockState{}
	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 8192), 4*1024*1024)
	var streamErr error
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "" || data == "[DONE]" {
			continue
		}
		var frame struct {
			Type         string `json:"type"`
			Index        int    `json:"index"`
			ContentBlock struct {
				Type      string         `json:"type"`
				ID        string         `json:"id"`
				Name      string         `json:"name"`
				Text      string         `json:"text"`
				Signature string         `json:"signature"`
				Input     map[string]any `json:"input"`
			} `json:"content_block"`
			Delta struct {
				Type        string `json:"type"`
				Text        string `json:"text"`
				Thinking    string `json:"thinking"`
				PartialJSON string `json:"partial_json"`
				Signature   string `json:"signature"`
				StopReason  string `json:"stop_reason"`
			} `json:"delta"`
			Message struct {
				Usage struct {
					InputTokens  int64 `json:"input_tokens"`
					OutputTokens int64 `json:"output_tokens"`
				} `json:"usage"`
			} `json:"message"`
			Usage *struct {
				InputTokens  int64 `json:"input_tokens"`
				OutputTokens int64 `json:"output_tokens"`
			} `json:"usage"`
			Error *struct {
				Type    string `json:"type"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal([]byte(data), &frame) != nil {
			continue
		}
		if frame.Type == "error" {
			if frame.Error != nil && frame.Error.Message != "" {
				streamErr = fmt.Errorf("anthropic stream error: %s", frame.Error.Message)
			} else {
				streamErr = fmt.Errorf("anthropic stream error")
			}
			break
		}
		switch frame.Type {
		case "message_start":
			if frame.Message.Usage.InputTokens != 0 {
				result.InputTokens = frame.Message.Usage.InputTokens
			}
			if frame.Message.Usage.OutputTokens != 0 {
				result.OutputTokens = frame.Message.Usage.OutputTokens
			}
		case "content_block_start":
			block := blocks[frame.Index]
			if block == nil {
				block = &anthropicBlockState{index: frame.Index}
				blocks[frame.Index] = block
			}
			block.kind = frame.ContentBlock.Type
			block.id = frame.ContentBlock.ID
			block.name = frame.ContentBlock.Name
			block.inputValue = frame.ContentBlock.Input
			if frame.ContentBlock.Signature != "" {
				block.signature.WriteString(frame.ContentBlock.Signature)
			}
			if frame.ContentBlock.Text != "" {
				if frame.ContentBlock.Type == "thinking" {
					block.thinking.WriteString(frame.ContentBlock.Text)
				} else {
					block.text.WriteString(frame.ContentBlock.Text)
				}
			}
		case "content_block_delta":
			block := blocks[frame.Index]
			if block == nil {
				block = &anthropicBlockState{index: frame.Index}
				blocks[frame.Index] = block
			}
			var streamDelta StreamDelta
			switch frame.Delta.Type {
			case "text_delta":
				block.text.WriteString(frame.Delta.Text)
				streamDelta.Text = frame.Delta.Text
			case "thinking_delta":
				block.thinking.WriteString(frame.Delta.Thinking)
				streamDelta.Reasoning = frame.Delta.Thinking
			case "input_json_delta":
				block.inputJSON.WriteString(frame.Delta.PartialJSON)
			case "signature_delta":
				block.signature.WriteString(frame.Delta.Signature)
			}
			if onDelta != nil && (streamDelta.Text != "" || streamDelta.Reasoning != "") {
				onDelta(streamDelta)
			}
		case "message_delta":
			if frame.Delta.StopReason != "" {
				result.FinishReason = frame.Delta.StopReason
			}
			if frame.Usage != nil {
				if frame.Usage.InputTokens != 0 {
					result.InputTokens = frame.Usage.InputTokens
				}
				if frame.Usage.OutputTokens != 0 {
					result.OutputTokens = frame.Usage.OutputTokens
				}
			}
		}
	}
	if scanErr := scanner.Err(); scanErr != nil && streamErr == nil {
		streamErr = scanErr
	}

	indexes := make([]int, 0, len(blocks))
	for index := range blocks {
		indexes = append(indexes, index)
	}
	sort.Ints(indexes)
	var answer, reasoning strings.Builder
	signature := ""
	for _, index := range indexes {
		block := blocks[index]
		switch block.kind {
		case "text":
			answer.WriteString(block.text.String())
		case "thinking":
			reasoning.WriteString(block.thinking.String())
			if signature == "" {
				signature = block.signature.String()
			}
		case "tool_use":
			input := block.inputJSON.String()
			if input == "" && len(block.inputValue) > 0 {
				encoded, _ := json.Marshal(block.inputValue)
				input = string(encoded)
			}
			if input == "" {
				input = "{}"
			}
			id := block.id
			if id == "" {
				id = fmt.Sprintf("toolu_%d", index)
			}
			if block.name != "" {
				result.ToolCalls = append(result.ToolCalls, ToolCall{ID: id, Name: block.name, ArgumentsJSON: input})
			}
		}
	}
	result.Text = strings.TrimSpace(answer.String())
	result.Reasoning = strings.TrimSpace(reasoning.String())
	result.ThinkingSignature = signature
	for i := range result.ToolCalls {
		result.ToolCalls[i].Thinking = result.Reasoning
		result.ToolCalls[i].ThinkingSignature = signature
	}
	if streamErr != nil {
		return result, streamErr
	}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	return result, nil
}

func hasUnsignedAnthropicToolUse(messages []Message) bool {
	for _, message := range messages {
		if message.Role != "assistant" || len(message.ToolCalls) == 0 {
			continue
		}
		signature := message.ThinkingSignature
		if signature == "" {
			signature = message.ToolCalls[0].ThinkingSignature
		}
		if signature == "" {
			return true
		}
	}
	return false
}
