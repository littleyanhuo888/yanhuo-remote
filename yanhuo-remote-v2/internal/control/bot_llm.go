package control

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const (
	maxBotToolSteps              = 8
	defaultBotModelHeaderTimeout = 120 * time.Second
	defaultBotModelIdleTimeout   = 120 * time.Second
)

var (
	botModelHeaderTimeout = defaultBotModelHeaderTimeout
	botModelIdleTimeout   = defaultBotModelIdleTimeout
)

func parsePositiveTimeoutSeconds(envName string, fallback time.Duration) time.Duration {
	raw := strings.TrimSpace(os.Getenv(envName))
	if raw == "" {
		return fallback
	}
	if d, err := time.ParseDuration(raw); err == nil && d > 0 {
		return d
	}
	if secs, err := strconv.Atoi(raw); err == nil && secs > 0 {
		return time.Duration(secs) * time.Second
	}
	return fallback
}

func getBotModelHeaderTimeout() time.Duration {
	return parsePositiveTimeoutSeconds("YH_BOT_MODEL_HEADER_TIMEOUT_SECONDS", botModelHeaderTimeout)
}

func getBotModelIdleTimeout() time.Duration {
	return parsePositiveTimeoutSeconds("YH_BOT_MODEL_IDLE_TIMEOUT_SECONDS", botModelIdleTimeout)
}

func newBotModelHTTPClient(headerTimeout time.Duration) *http.Client {
	var tr *http.Transport
	if base, ok := http.DefaultTransport.(*http.Transport); ok && base != nil {
		tr = base.Clone()
	} else {
		tr = &http.Transport{}
	}
	tr.ResponseHeaderTimeout = headerTimeout
	// Never impose a total request timeout; long streaming turns stay alive as long as data flows.
	return &http.Client{Transport: tr, Timeout: 0}
}

type idleTimeoutReadCloser struct {
	rc       io.ReadCloser
	timeout  time.Duration
	cancel   context.CancelFunc
	timedOut atomic.Bool
}

func (r *idleTimeoutReadCloser) Read(p []byte) (int, error) {
	timer := time.AfterFunc(r.timeout, func() {
		r.timedOut.Store(true)
		r.cancel()
	})
	n, err := r.rc.Read(p)
	timer.Stop()
	if r.timedOut.Load() {
		return n, fmt.Errorf("模型响应超时：超过 %s 未收到新数据", formatBotTimeout(r.timeout))
	}
	return n, err
}

func (r *idleTimeoutReadCloser) Close() error {
	return r.rc.Close()
}

func formatBotTimeout(d time.Duration) string {
	if d%time.Minute == 0 {
		return fmt.Sprintf("%d 分钟", int(d/time.Minute))
	}
	if d >= time.Second && d%time.Second == 0 {
		return fmt.Sprintf("%d 秒", int(d/time.Second))
	}
	return d.String()
}

func doBotModelRequest(ctx context.Context, req *http.Request) (*http.Response, io.ReadCloser, context.CancelFunc, error) {
	headerTimeout := getBotModelHeaderTimeout()
	idleTimeout := getBotModelIdleTimeout()
	reqCtx, cancel := context.WithCancel(ctx)
	req = req.WithContext(reqCtx)
	client := newBotModelHTTPClient(headerTimeout)
	resp, err := client.Do(req)
	if err != nil {
		cancel()
		if ctx.Err() == nil && (errors.Is(err, context.DeadlineExceeded) || strings.Contains(strings.ToLower(err.Error()), "timeout awaiting response headers")) {
			return nil, nil, func() {}, fmt.Errorf("模型请求超时：超过 %s 未收到响应头", formatBotTimeout(headerTimeout))
		}
		return nil, nil, func() {}, err
	}
	wrapped := &idleTimeoutReadCloser{
		rc:      resp.Body,
		timeout: idleTimeout,
		cancel:  cancel,
	}
	return resp, wrapped, cancel, nil
}

type llmToolCall struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	ArgumentsJSON string `json:"argumentsJson"`
}

type llmConversationMessage struct {
	Role       string        `json:"role"`
	Content    string        `json:"content"`
	ToolCalls  []llmToolCall `json:"toolCalls,omitempty"`
	ToolCallID string        `json:"toolCallId,omitempty"`
	Name       string        `json:"name,omitempty"`
}

type llmStepResult struct {
	Text         string
	Reasoning    string
	ToolCalls    []llmToolCall
	InputTokens  int
	OutputTokens int
}

func botToolDefinitions() []map[string]any {
	object := func(properties map[string]any, required []string) map[string]any {
		return map[string]any{"type": "object", "properties": properties, "required": required}
	}
	str := func(description string) map[string]any {
		return map[string]any{"type": "string", "description": description}
	}
	num := func(description string) map[string]any {
		return map[string]any{"type": "number", "description": description}
	}
	definitions := []struct {
		name, description string
		schema            map[string]any
	}{
		{"run_command", "Execute a shell command in the Bot's configured environment and return stdout/stderr.", object(map[string]any{"command": str("Shell command to execute."), "cwd": str("Optional working directory.")}, []string{"command"})},
		{"read_file", "Read the text contents of a file in the active environment.", object(map[string]any{"path": str("Path to the file to read."), "maxLines": num("Maximum lines to return (default 250).")}, []string{"path"})},
		{"write_file", "Create or overwrite a text file in the active environment.", object(map[string]any{"path": str("Target file path."), "content": str("Full file content to write.")}, []string{"path", "content"})},
		{"list_directory", "List files and folders inside a directory in the active environment.", object(map[string]any{"path": str("Directory path (defaults to current working directory).")}, []string{})},
	}
	out := make([]map[string]any, 0, len(definitions))
	for _, tool := range definitions {
		out = append(out, map[string]any{"type": "function", "function": map[string]any{"name": tool.name, "description": tool.description, "parameters": tool.schema}})
	}
	return out
}

func wireOpenAIMessages(messages []llmConversationMessage) []map[string]any {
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
				calls := []map[string]any{}
				for _, call := range message.ToolCalls {
					calls = append(calls, map[string]any{"id": call.ID, "type": "function", "function": map[string]any{"name": call.Name, "arguments": call.ArgumentsJSON}})
				}
				item["tool_calls"] = calls
			}
			out = append(out, item)
		case "tool":
			out = append(out, map[string]any{"role": "tool", "tool_call_id": message.ToolCallID, "content": message.Content})
		}
	}
	return out
}

func anthropicToolDefinitions(openAITools []map[string]any) []map[string]any {
	out := make([]map[string]any, 0, len(openAITools))
	for _, tool := range openAITools {
		fn, _ := tool["function"].(map[string]any)
		if fn == nil {
			continue
		}
		out = append(out, map[string]any{
			"name":         fn["name"],
			"description":  fn["description"],
			"input_schema": fn["parameters"],
		})
	}
	return out
}

func wireAnthropicMessages(messages []llmConversationMessage) (string, []map[string]any) {
	var system strings.Builder
	out := []map[string]any{}
	pendingToolResults := []map[string]any{}
	flushToolResults := func() {
		if len(pendingToolResults) == 0 {
			return
		}
		out = append(out, map[string]any{"role": "user", "content": pendingToolResults})
		pendingToolResults = nil
	}
	for _, message := range messages {
		switch message.Role {
		case "system":
			flushToolResults()
			if system.Len() > 0 {
				system.WriteString("\n\n")
			}
			system.WriteString(message.Content)
		case "user":
			flushToolResults()
			out = append(out, map[string]any{"role": "user", "content": message.Content})
		case "assistant":
			flushToolResults()
			content := []map[string]any{}
			if strings.TrimSpace(message.Content) != "" {
				content = append(content, map[string]any{"type": "text", "text": message.Content})
			}
			for _, call := range message.ToolCalls {
				input := map[string]any{}
				if strings.TrimSpace(call.ArgumentsJSON) != "" {
					_ = json.Unmarshal([]byte(call.ArgumentsJSON), &input)
				}
				content = append(content, map[string]any{"type": "tool_use", "id": call.ID, "name": call.Name, "input": input})
			}
			if len(content) == 0 {
				content = append(content, map[string]any{"type": "text", "text": ""})
			}
			out = append(out, map[string]any{"role": "assistant", "content": content})
		case "tool":
			pendingToolResults = append(pendingToolResults, map[string]any{"type": "tool_result", "tool_use_id": message.ToolCallID, "content": message.Content})
		}
	}
	flushToolResults()
	return system.String(), out
}

func callAnthropicStep(ctx context.Context, selection *botModelSelection, messages []llmConversationMessage, tools []map[string]any, progress func(string, string)) (*llmStepResult, error) {
	system, wireMessages := wireAnthropicMessages(messages)
	payloadMap := map[string]any{"model": selection.Model, "max_tokens": 4096, "system": system, "messages": wireMessages}
	if len(tools) > 0 {
		payloadMap["tools"] = anthropicToolDefinitions(tools)
	}
	payload, _ := json.Marshal(payloadMap)
	req, err := http.NewRequestWithContext(ctx, "POST", strings.TrimRight(selection.Provider.BaseURL, "/")+"/messages", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("content-type", "application/json")
	req.Header.Set("x-api-key", selection.Provider.APIKey)
	req.Header.Set("anthropic-version", "2023-06-01")
	resp, bodyRC, cancelReq, err := doBotModelRequest(ctx, req)
	if err != nil {
		return nil, err
	}
	defer cancelReq()
	defer bodyRC.Close()
	if resp.StatusCode >= 400 {
		body, _ := io.ReadAll(io.LimitReader(bodyRC, 1024))
		return nil, fmt.Errorf("model provider returned %d: %s", resp.StatusCode, string(body))
	}
	var out struct {
		Content []struct {
			Type     string          `json:"type"`
			Text     string          `json:"text"`
			Thinking string          `json:"thinking"`
			ID       string          `json:"id"`
			Name     string          `json:"name"`
			Input    json.RawMessage `json:"input"`
		} `json:"content"`
		Usage struct {
			InputTokens  int `json:"input_tokens"`
			OutputTokens int `json:"output_tokens"`
		} `json:"usage"`
	}
	if err := json.NewDecoder(bodyRC).Decode(&out); err != nil {
		return nil, err
	}
	result := &llmStepResult{InputTokens: out.Usage.InputTokens, OutputTokens: out.Usage.OutputTokens}
	var answer, reasoning strings.Builder
	for _, part := range out.Content {
		switch part.Type {
		case "text":
			answer.WriteString(part.Text)
		case "thinking":
			reasoning.WriteString(part.Thinking)
		case "tool_use":
			arguments := string(part.Input)
			if strings.TrimSpace(arguments) == "" {
				arguments = "{}"
			}
			result.ToolCalls = append(result.ToolCalls, llmToolCall{ID: part.ID, Name: part.Name, ArgumentsJSON: arguments})
		}
	}
	result.Text = strings.TrimSpace(answer.String())
	result.Reasoning = strings.TrimSpace(reasoning.String())
	if progress != nil {
		progress(result.Text, result.Reasoning)
	}
	return result, nil
}

func streamOpenAIStep(ctx context.Context, selection *botModelSelection, messages []llmConversationMessage, tools []map[string]any, progress func(string, string)) (*llmStepResult, error) {
	payloadMap := map[string]any{"model": selection.Model, "messages": wireOpenAIMessages(messages), "stream": true}
	if selection.Effort != "" && selection.Effort != "off" {
		effort := selection.Effort
		if effort == "xhigh" || effort == "max" {
			effort = "high"
		}
		payloadMap["reasoning_effort"] = effort
	}
	if len(tools) > 0 {
		payloadMap["tools"] = tools
	}
	payload, _ := json.Marshal(payloadMap)
	baseEndpoint := strings.TrimRight(selection.Provider.BaseURL, "/")
	if !strings.HasSuffix(baseEndpoint, "/v1") && !strings.Contains(baseEndpoint, "/v") {
		baseEndpoint += "/v1"
	}
	endpoint := baseEndpoint + "/chat/completions"
	req, err := http.NewRequestWithContext(ctx, "POST", endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("content-type", "application/json")
	if selection.Provider.APIKey != "" {
		req.Header.Set("authorization", "Bearer "+selection.Provider.APIKey)
	}
	resp, bodyRC, cancelReq, err := doBotModelRequest(ctx, req)
	if err != nil {
		return nil, err
	}
	defer cancelReq()
	defer bodyRC.Close()
	if resp.StatusCode >= 400 {
		body, _ := io.ReadAll(io.LimitReader(bodyRC, 1024))
		return nil, fmt.Errorf("model provider returned %d: %s", resp.StatusCode, string(body))
	}
	result := &llmStepResult{}
	var answer, reasoning strings.Builder
	toolMap := map[int]*llmToolCall{}
	scanner := bufio.NewScanner(bodyRC)
	scanner.Buffer(make([]byte, 4096), 1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			break
		}
		var frame struct {
			Choices []struct {
				Delta struct {
					Content          string `json:"content"`
					ReasoningContent string `json:"reasoning_content"`
					Reasoning        string `json:"reasoning"`
					ToolCalls        []struct {
						Index    int    `json:"index"`
						ID       string `json:"id"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
			Usage *struct {
				PromptTokens     int `json:"prompt_tokens"`
				CompletionTokens int `json:"completion_tokens"`
			} `json:"usage"`
		}
		if json.Unmarshal([]byte(data), &frame) != nil {
			continue
		}
		if frame.Usage != nil {
			result.InputTokens = frame.Usage.PromptTokens
			result.OutputTokens = frame.Usage.CompletionTokens
		}
		if len(frame.Choices) == 0 {
			continue
		}
		delta := frame.Choices[0].Delta
		if delta.Content != "" {
			answer.WriteString(delta.Content)
		}
		if delta.ReasoningContent != "" {
			reasoning.WriteString(delta.ReasoningContent)
		} else if delta.Reasoning != "" {
			reasoning.WriteString(delta.Reasoning)
		}
		for _, wire := range delta.ToolCalls {
			call := toolMap[wire.Index]
			if call == nil {
				call = &llmToolCall{ID: wire.ID}
				toolMap[wire.Index] = call
			}
			if wire.ID != "" {
				call.ID = wire.ID
			}
			call.Name += wire.Function.Name
			call.ArgumentsJSON += wire.Function.Arguments
		}
		if progress != nil {
			progress(answer.String(), reasoning.String())
		}
	}
	scanErr := scanner.Err()
	for i := 0; i < len(toolMap); i++ {
		if call := toolMap[i]; call != nil && call.Name != "" {
			if call.ID == "" {
				call.ID = fmt.Sprintf("call_%d", i)
			}
			result.ToolCalls = append(result.ToolCalls, *call)
		}
	}
	result.Text = strings.TrimSpace(answer.String())
	result.Reasoning = strings.TrimSpace(reasoning.String())
	if scanErr != nil {
		return result, scanErr
	}
	return result, nil
}

type botGenerationResult struct {
	Answer           string
	Thinking         string
	Environment      botEnvironment
	Probe            *botExecutionProbe
	ExecutorKind     string
	ExecutorMetadata string
	ModelID          string
	ProviderID       string
	// HostSession is set by takeover turns that found no running host turn;
	// it is the host-derived snapshot returned to the bot client.
	HostSession *hostSessionSummary
	// Usage carries token/cost accounting when — and only when — the
	// executor or provider actually reported it. Never fabricated.
	Usage botTurnUsage
}

func (s *Server) generateBotReplyWithTools(ctx context.Context, agentID, channelID, input string, threadRootID *string, messageID string, progress func(string, string)) (*botGenerationResult, error) {
	return s.generateBotReplyWithToolsConfig(ctx, agentID, loadBotRuntimeConfig(agentID), channelID, input, threadRootID, messageID, progress)
}

func (s *Server) generateBotReplyWithToolsConfig(ctx context.Context, agentID string, runtimeConfig botRuntimeConfig, channelID, input string, threadRootID *string, messageID string, progress func(string, string)) (*botGenerationResult, error) {
	base, err := loadBotModelSelection()
	if err != nil {
		return nil, err
	}
	selection, err := applyBotRuntimeSelection(base, runtimeConfig)
	if err != nil {
		return nil, err
	}
	environment, err := resolveBotEnvironment(runtimeConfig)
	if err != nil {
		return nil, err
	}
	executionProbe, err := probeBotExecution(ctx, environment)
	if err != nil {
		return nil, err
	}
	generation := &botGenerationResult{
		Environment:  environment,
		Probe:        executionProbe,
		ExecutorKind: "go-bot-tools",
		ModelID:      selection.Model,
		ProviderID:   selection.Provider.ID,
	}
	agent, err := s.auth.agentByID(ctx, agentID)
	if err != nil {
		return generation, err
	}
	systemParts := []string{"You are " + agent.Name + ", an intelligent AI Bot assistant inside 烟火Remote."}
	if agent.Description != nil && strings.TrimSpace(*agent.Description) != "" {
		systemParts = append(systemParts, "Description: "+strings.TrimSpace(*agent.Description))
	}
	if agent.Instructions != nil && strings.TrimSpace(*agent.Instructions) != "" {
		systemParts = append(systemParts, "Custom Instructions:\n"+strings.TrimSpace(*agent.Instructions))
	}
	systemParts = append(systemParts, "Active Model: "+selection.Provider.Name+" / "+selection.Model+" (Thinking Effort: "+selection.Effort+")")
	envDescription := "Local Machine (cwd: " + environment.Workdir + ")"
	if environment.Mode == "ssh" && environment.SSHHost != nil {
		envDescription = "Remote SSH Server (" + environment.SSHHost.Username + "@" + environment.SSHHost.Host + ", cwd: " + environment.Workdir + ")"
	}
	systemParts = append(systemParts, "Execution Environment: "+envDescription, "Respond clearly and concisely in Markdown matching the user's language. Use tools whenever inspecting files or running commands helps answer accurately.")
	messages := []llmConversationMessage{{Role: "system", Content: strings.Join(systemParts, "\n\n")}}
	if channelID != "" {
		query := `SELECT body,author_id FROM channel_messages WHERE channel_id=? AND thread_root_id IS NULL AND id<>? AND deleted_at IS NULL ORDER BY seq DESC LIMIT 18`
		args := []any{channelID, messageID}
		if threadRootID != nil {
			query = `SELECT body,author_id FROM channel_messages WHERE channel_id=? AND (id=? OR thread_root_id=?) AND id<>? AND deleted_at IS NULL ORDER BY seq ASC`
			args = []any{channelID, *threadRootID, *threadRootID, messageID}
		}
		rows, err := s.auth.db.QueryContext(ctx, query, args...)
		if err == nil {
			type hist struct{ body, author string }
			list := []hist{}
			for rows.Next() {
				var body string
				var author sql.NullString
				if rows.Scan(&body, &author) == nil {
					list = append(list, hist{body, nullStringValueString(author)})
				}
			}
			rows.Close()
			if threadRootID == nil {
				for i, j := 0, len(list)-1; i < j; i, j = i+1, j-1 {
					list[i], list[j] = list[j], list[i]
				}
			}
			for _, item := range list {
				role := "user"
				if item.author == agentID {
					role = "assistant"
				}
				body := stripBotThinking(item.body)
				if body != "" {
					messages = append(messages, llmConversationMessage{Role: role, Content: body})
				}
			}
		}
	}
	if len(messages) == 0 || messages[len(messages)-1].Role != "user" {
		messages = append(messages, llmConversationMessage{Role: "user", Content: input})
	}
	var accumulatedReasoning, finalAnswer strings.Builder
	toolLines := []string{}
	var tools []map[string]any
	if runtimeConfig.EnableTools {
		tools = botToolDefinitions()
	}
	stepModel := streamOpenAIStep
	if selection.Provider.Protocol == "anthropic" {
		stepModel = callAnthropicStep
	}
	throttled := throttleBotProgress(progress, 140*time.Millisecond)
	fail := func(err error) (*botGenerationResult, error) {
		generation.Answer = finalAnswer.String()
		generation.Thinking = accumulatedReasoning.String()
		return generation, err
	}
	for step := 0; step < maxBotToolSteps; step++ {
		if err := ctx.Err(); err != nil {
			return fail(err)
		}
		result, err := stepModel(ctx, selection, messages, tools, throttled)
		if result != nil {
			if result.Reasoning != "" {
				if accumulatedReasoning.Len() > 0 {
					accumulatedReasoning.WriteString("\n")
				}
				accumulatedReasoning.WriteString(result.Reasoning)
			}
			if result.Text != "" {
				finalAnswer.Reset()
				finalAnswer.WriteString(result.Text)
			}
		}
		if err != nil {
			return fail(err)
		}
		if len(result.ToolCalls) == 0 {
			break
		}
		messages = append(messages, llmConversationMessage{Role: "assistant", Content: result.Text, ToolCalls: result.ToolCalls})
		for _, call := range result.ToolCalls {
			if err := ctx.Err(); err != nil {
				return fail(err)
			}
			summary, output, ok := executeBotTool(ctx, call.Name, call.ArgumentsJSON, environment)
			mark := "✓"
			if !ok {
				mark = "✗"
			}
			toolLines = append(toolLines, "- "+mark+" `"+call.Name+"` — "+summary)
			messages = append(messages, llmConversationMessage{Role: "tool", ToolCallID: call.ID, Name: call.Name, Content: output})
			if throttled != nil {
				display := strings.Join(toolLines, "\n")
				if finalAnswer.String() != "" {
					display += "\n\n" + finalAnswer.String()
				}
				throttled(display, accumulatedReasoning.String())
			}
		}
	}
	answer := finalAnswer.String()
	if len(toolLines) > 0 {
		if answer != "" {
			answer = strings.Join(toolLines, "\n") + "\n\n" + answer
		} else {
			answer = strings.Join(toolLines, "\n")
		}
	}
	generation.Answer = answer
	generation.Thinking = accumulatedReasoning.String()
	return generation, nil
}
