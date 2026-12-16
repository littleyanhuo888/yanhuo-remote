package islo

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"time"
)

type cloudUsageDelta struct {
	input  int64
	cached int64
	write  int64
	output int64
	rows   int
}

func (u cloudUsageDelta) any() bool {
	return u.rows > 0
}

func (u cloudUsageDelta) total() int64 {
	return u.input + u.cached + u.write + u.output
}

type factoryAgentSession struct {
	SessionName string `json:"session_name"`
	SessionPath string `json:"session_path"`
	SandboxID   string `json:"sandbox_id"`
	SandboxName string `json:"sandbox_name"`
}

func cloudRunSuffix(runID string) string {
	compact := strings.ReplaceAll(runID, "-", "")
	if len(compact) > 12 {
		compact = compact[len(compact)-12:]
	}
	return strings.ToLower(compact)
}

func agentSessionMatchesRun(session factoryAgentSession, runID string) bool {
	suffix := cloudRunSuffix(runID)
	return suffix != "" && strings.HasSuffix(strings.ToLower(session.SandboxName), suffix)
}

func (b *Bridge) factoryAgentSessions(ctx context.Context, factory string) ([]factoryAgentSession, error) {
	var result []factoryAgentSession
	cursor := ""
	for page := 0; page < 5; page++ {
		query := url.Values{"limit": []string{"100"}}
		if cursor != "" {
			query.Set("cursor", cursor)
		}
		_, body, err := b.api.Call(ctx, "GET", "/factories/"+url.PathEscape(factory)+"/agent-sessions?"+query.Encode(), nil)
		if err != nil {
			return nil, err
		}
		var pageBody struct {
			Items      []factoryAgentSession `json:"items"`
			NextCursor string                  `json:"next_cursor"`
		}
		if err := json.Unmarshal(body, &pageBody); err != nil {
			return nil, &APIError{Kind: ErrKindAPI, Message: "Islo agent session 列表无法解析"}
		}
		result = append(result, pageBody.Items...)
		if pageBody.NextCursor == "" {
			break
		}
		cursor = pageBody.NextCursor
	}
	return result, nil
}

func (b *Bridge) agentSessionForRun(ctx context.Context, m *Mapping) (*factoryAgentSession, error) {
	sessions, err := b.factoryAgentSessions(ctx, m.Factory)
	if err != nil {
		return nil, err
	}
	for _, session := range sessions {
		if agentSessionMatchesRun(session, m.RunID) {
			copy := session
			return &copy, nil
		}
	}
	return nil, &APIError{Kind: ErrKindNotFound, Message: "Islo 云端执行会话尚未出现在 agent-sessions 中"}
}

type cloudAgentEvent struct {
	Seq               *int64  `json:"seq"`
	EventID           *string `json:"event_id"`
	RequestID         *string `json:"request_id"`
	EventType         string  `json:"event_type"`
	Model             string  `json:"model"`
	InputTokens       *int64  `json:"input_tokens"`
	OutputTokens      *int64  `json:"output_tokens"`
	CacheWriteTokens  *int64  `json:"cache_creation_input_tokens"`
	CacheReadTokens   *int64  `json:"cache_read_input_tokens"`
	Body              string  `json:"body"`
}

func parseCloudAgentEvents(body []byte) ([]cloudAgentEvent, error) {
	var rows []cloudAgentEvent
	if err := json.Unmarshal(body, &rows); err == nil {
		return rows, nil
	}
	var wrapped struct {
		Items []cloudAgentEvent `json:"items"`
	}
	if err := json.Unmarshal(body, &wrapped); err != nil {
		return nil, err
	}
	return wrapped.Items, nil
}

func (b *Bridge) cloudAgentEvents(ctx context.Context, m *Mapping, session *factoryAgentSession) ([]cloudAgentEvent, error) {
	if session.SessionName == "" || session.SandboxID == "" {
		return nil, &APIError{Kind: ErrKindAPI, Message: "Islo agent session 缺少名称或 sandbox id"}
	}
	query := url.Values{
		"sandbox_id":          []string{session.SandboxID},
		"include_descendants": []string{"true"},
		"limit":               []string{"2000"},
	}
	if session.SessionPath != "" {
		query.Set("session_path", session.SessionPath)
	}
	path := "/factories/" + url.PathEscape(m.Factory) + "/agent-sessions/" + url.PathEscape(session.SessionName) + "/events?" + query.Encode()
	_, body, err := b.api.Call(ctx, "GET", path, nil)
	if err != nil {
		return nil, err
	}
	rows, err := parseCloudAgentEvents(body)
	if err != nil {
		return nil, &APIError{Kind: ErrKindAPI, Message: "Islo agent session 事件无法解析"}
	}
	return rows, nil
}

type tokenRecordBody struct {
	Payload struct {
		ResponseID string `json:"response_id"`
		Usage      struct {
			InputTokens      *int64 `json:"input_tokens"`
			CachedInputTokens *int64 `json:"cached_input_tokens"`
			CacheWriteTokens  *int64 `json:"cache_write_input_tokens"`
			OutputTokens      *int64 `json:"output_tokens"`
		} `json:"usage"`
	} `json:"payload"`
}

func positive(value *int64) int64 {
	if value == nil || *value < 0 {
		return 0
	}
	return *value
}

func usageSince(rows []cloudAgentEvent, sinceSeq int64) (cloudUsageDelta, int64) {
	maxSeq := sinceSeq
	hasTokenRecords := false
	for _, row := range rows {
		if row.Seq != nil && *row.Seq > maxSeq {
			maxSeq = *row.Seq
		}
		if row.EventType == "token_usage_record" {
			hasTokenRecords = true
		}
	}
	var usage cloudUsageDelta
	seen := map[string]bool{}
	for _, row := range rows {
		if row.Seq == nil || *row.Seq <= sinceSeq {
			continue
		}
		if hasTokenRecords {
			if row.EventType != "token_usage_record" {
				continue
			}
			var parsed tokenRecordBody
			if json.Unmarshal([]byte(row.Body), &parsed) != nil || parsed.Payload.Usage.InputTokens == nil {
				continue
			}
			key := parsed.Payload.ResponseID
			if key == "" && row.EventID != nil {
				key = *row.EventID
			}
			if key == "" {
				key = fmt.Sprintf("seq:%d", *row.Seq)
			}
			if seen[key] {
				continue
			}
			seen[key] = true
			input := positive(parsed.Payload.Usage.InputTokens)
			cached := positive(parsed.Payload.Usage.CachedInputTokens)
			write := positive(parsed.Payload.Usage.CacheWriteTokens)
			uncached := input - cached - write
			if uncached < 0 {
				uncached = 0
			}
			usage.input += uncached
			usage.cached += cached
			usage.write += write
			usage.output += positive(parsed.Payload.Usage.OutputTokens)
			usage.rows++
			continue
		}
		if row.EventType != "assistant" {
			continue
		}
		if row.InputTokens == nil && row.OutputTokens == nil && row.CacheWriteTokens == nil && row.CacheReadTokens == nil {
			continue
		}
		key := fmt.Sprintf("seq:%d", *row.Seq)
		if row.EventID != nil {
			key = *row.EventID
		} else if row.RequestID != nil {
			key = *row.RequestID
		}
		if seen[key] {
			continue
		}
		seen[key] = true
		usage.input += positive(row.InputTokens)
		usage.cached += positive(row.CacheReadTokens)
		usage.write += positive(row.CacheWriteTokens)
		usage.output += positive(row.OutputTokens)
		usage.rows++
	}
	return usage, maxSeq
}

func (b *Bridge) queryUsageDelta(ctx context.Context, m *Mapping, sinceSeq int64) (cloudUsageDelta, int64, error) {
	session, err := b.agentSessionForRun(ctx, m)
	if err != nil {
		return cloudUsageDelta{}, sinceSeq, err
	}
	rows, err := b.cloudAgentEvents(ctx, m, session)
	if err != nil {
		return cloudUsageDelta{}, sinceSeq, err
	}
	usage, maxSeq := usageSince(rows, sinceSeq)
	return usage, maxSeq, nil
}

func (b *Bridge) usageBaseline(ctx context.Context, m *Mapping) int64 {
	if m.RunID == "" {
		return m.UsageSeq
	}
	_, maxSeq, err := b.queryUsageDelta(ctx, m, m.UsageSeq)
	if err != nil {
		b.log.Printf("run %s: official usage baseline unavailable (%s)", ShortID(m.RunID), errorKind(err))
		return m.UsageSeq
	}
	if maxSeq > m.UsageSeq {
		return maxSeq
	}
	return m.UsageSeq
}

func taskCompleteSince(rows []cloudAgentEvent, sinceSeq int64) bool {
	for _, row := range rows {
		if row.Seq == nil || *row.Seq <= sinceSeq {
			continue
		}
		if row.EventType == "task_complete" {
			return true
		}
		if row.EventType != "event_msg" {
			continue
		}
		var body struct {
			Payload struct {
				Type string `json:"type"`
			} `json:"payload"`
		}
		if json.Unmarshal([]byte(row.Body), &body) == nil && body.Payload.Type == "task_complete" {
			return true
		}
	}
	return false
}

func (b *Bridge) captureUsage(ctx context.Context, m *Mapping, sinceSeq int64) *cloudUsageDelta {
	if sinceSeq > m.UsageSeq {
		m.UsageSeq = sinceSeq
	}
	session, err := b.agentSessionForRun(ctx, m)
	if err != nil {
		b.log.Printf("run %s: official usage unavailable (%s)", ShortID(m.RunID), errorKind(err))
		return nil
	}
	for attempt := 0; attempt < 4; attempt++ {
		rows, err := b.cloudAgentEvents(ctx, m, session)
		if err != nil {
			b.log.Printf("run %s: official usage unavailable (%s)", ShortID(m.RunID), errorKind(err))
			return nil
		}
		usage, maxSeq := usageSince(rows, sinceSeq)
		if maxSeq == sinceSeq {
			return nil
		}
		if taskCompleteSince(rows, sinceSeq) {
			if maxSeq > m.UsageSeq {
				m.UsageSeq = maxSeq
			}
			if !usage.any() {
				return nil
			}
			if m.Tokens == nil {
				total := int64(0)
				m.Tokens = &total
			}
			*m.Tokens += usage.total()
			return &usage
		}
		if attempt+1 < 4 {
			timer := time.NewTimer(time.Duration(attempt+1) * 300 * time.Millisecond)
			select {
			case <-timer.C:
			case <-ctx.Done():
				timer.Stop()
				return nil
			}
			timer.Stop()
		}
	}
	b.log.Printf("run %s: official usage events are incomplete; turn usage left unreported", ShortID(m.RunID))
	return nil
}
