package islo

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"testing"
)

func seqRow(seq int64, eventType string) cloudAgentEvent {
	return cloudAgentEvent{Seq: &seq, EventType: eventType}
}

func tokenRecordRow(t *testing.T, seq int64, responseID string, input, cached, write, output int64) cloudAgentEvent {
	t.Helper()
	row := seqRow(seq, "token_usage_record")
	body := fmt.Sprintf(`{"payload":{"response_id":%q,"usage":{"input_tokens":%d,"cached_input_tokens":%d,"cache_write_input_tokens":%d,"output_tokens":%d}}}`, responseID, input, cached, write, output)
	row.Body = body
	return row
}

func taskCompleteTestRow(seq int64) cloudAgentEvent {
	row := seqRow(seq, "event_msg")
	row.Body = `{"payload":{"type":"task_complete"}}`
	return row
}

func TestUsageSinceSplitsCodexTokenRecords(t *testing.T) {
	rows := []cloudAgentEvent{
		tokenRecordRow(t, 18, "resp-1", 13882, 0, 13879, 325),
		tokenRecordRow(t, 20, "resp-2", 14635, 14342, 290, 128),
	}
	usage, maxSeq := usageSince(rows, 0)
	if maxSeq != 20 || usage.input != 6 || usage.cached != 14342 || usage.write != 14169 || usage.output != 453 || usage.rows != 2 {
		t.Fatalf("wrong usage: %+v max=%d", usage, maxSeq)
	}
	usage, _ = usageSince(rows, 18)
	if usage.input != 3 || usage.cached != 14342 || usage.write != 290 || usage.output != 128 || usage.rows != 1 {
		t.Fatalf("wrong delta: %+v", usage)
	}
}

func TestUsageSinceUsesAssistantRowsWithoutTokenRecords(t *testing.T) {
	input, output, write, cached := int64(7), int64(65), int64(468), int64(41548)
	row := seqRow(32, "assistant")
	row.InputTokens = &input
	row.OutputTokens = &output
	row.CacheWriteTokens = &write
	row.CacheReadTokens = &cached
	usage, maxSeq := usageSince([]cloudAgentEvent{row}, 0)
	if maxSeq != 32 || usage.input != 7 || usage.output != 65 || usage.write != 468 || usage.cached != 41548 || usage.rows != 1 {
		t.Fatalf("wrong claude usage: %+v max=%d", usage, maxSeq)
	}
}

type usageAPIFixture struct {
	events []byte
}

func (f usageAPIFixture) Call(_ context.Context, method, path string, _ []byte) (int, []byte, error) {
	if method != "GET" {
		return 0, nil, fmt.Errorf("unexpected method")
	}
	if strings.Contains(path, "/agent-sessions?") {
		return 200, []byte(`{"items":[{"session_name":"rollout-test","session_path":"sandbox/.codex/test","sandbox_id":"sandbox-1","sandbox_name":"tenant-chat-4a032707f583"}],"next_cursor":null}`), nil
	}
	if strings.Contains(path, "/events?") {
		return 200, f.events, nil
	}
	return 0, nil, fmt.Errorf("unexpected path %s", path)
}

func TestCaptureUsagePersistsSequenceAndCumulativeTokens(t *testing.T) {
	events, err := json.Marshal([]cloudAgentEvent{
		tokenRecordRow(t, 18, "resp-1", 13882, 0, 13879, 325),
		tokenRecordRow(t, 20, "resp-2", 14635, 14342, 290, 128),
		taskCompleteTestRow(21),
	})
	if err != nil {
		t.Fatal(err)
	}
	bridge := NewBridge(usageAPIFixture{events: events}, NewMappingStore(""), Config{}, io.Discard, nil)
	mapping := &Mapping{SessionID: NewSessionID(), Factory: "yanhuo-remote", RunID: "ad1f0e09-c24c-5ade-9291-4a032707f583"}
	usage := bridge.captureUsage(context.Background(), mapping, mapping.UsageSeq)
	if usage == nil || usage.input != 6 || usage.cached != 14342 || usage.write != 14169 || usage.output != 453 {
		t.Fatalf("wrong captured usage: %+v", usage)
	}
	if mapping.UsageSeq != 21 || mapping.Tokens == nil || *mapping.Tokens != 28970 {
		t.Fatalf("wrong mapping usage seq=%d tokens=%v", mapping.UsageSeq, mapping.Tokens)
	}
	again := bridge.captureUsage(context.Background(), mapping, mapping.UsageSeq)
	if again != nil || mapping.Tokens == nil || *mapping.Tokens != 28970 {
		t.Fatalf("usage was counted twice: %+v tokens=%v", again, mapping.Tokens)
	}
}

func TestUsageBaselineUpgradesExistingConversationWithoutAttributingHistory(t *testing.T) {
	events, err := json.Marshal([]cloudAgentEvent{
		tokenRecordRow(t, 18, "resp-1", 13882, 0, 13879, 325),
		tokenRecordRow(t, 20, "resp-2", 14635, 14342, 290, 128),
		taskCompleteTestRow(21),
	})
	if err != nil {
		t.Fatal(err)
	}
	bridge := NewBridge(usageAPIFixture{events: events}, NewMappingStore(""), Config{}, io.Discard, nil)
	mapping := &Mapping{SessionID: NewSessionID(), Factory: "yanhuo-remote", RunID: "ad1f0e09-c24c-5ade-9291-4a032707f583", NextSeq: 2}
	baseline := bridge.usageBaseline(context.Background(), mapping)
	if baseline != 21 {
		t.Fatalf("wrong baseline: %d", baseline)
	}
	usage := bridge.captureUsage(context.Background(), mapping, baseline)
	if usage != nil || mapping.UsageSeq != 21 {
		t.Fatalf("historical usage leaked into the next turn: %+v seq=%d", usage, mapping.UsageSeq)
	}
}
