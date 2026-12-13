package oneshot

import (
	"strings"
	"testing"
	"unicode/utf8"

	"yanhuo-remote-v2/internal/drivers/acp"
)

type collectedEvents struct {
	events []acp.NormalizedEvent
}

func (c *collectedEvents) push(ev acp.NormalizedEvent) { c.events = append(c.events, ev) }

func (c *collectedEvents) chunks() string {
	var sb strings.Builder
	for _, ev := range c.events {
		if ev.Kind == acp.EventAgentMessageChunk {
			sb.WriteString(ev.Text)
		}
	}
	return sb.String()
}

func newTestParser(kind ParserKind) (outputParser, *collectedEvents) {
	collected := &collectedEvents{}
	emitter := newEventEmitter("sess-test", "sess-test-turn-1")
	return newParser(kind, emitter, collected.push), collected
}

func TestPlainParserStreamingChunks(t *testing.T) {
	parser, collected := newTestParser(ParserPlain)
	parser.WriteStdout([]byte("hello "))
	parser.WriteStdout([]byte("world"))
	final := parser.Finish()
	if got := collected.chunks(); got != "hello world" {
		t.Errorf("reassembled chunks = %q", got)
	}
	if final.Text != "hello world" {
		t.Errorf("final text = %q", final.Text)
	}
	if !final.StreamedChunks {
		t.Errorf("StreamedChunks should be true")
	}
	// Every chunk event carries a raw acp-shaped payload.
	for _, ev := range collected.events {
		if len(ev.Raw) == 0 {
			t.Errorf("chunk without raw payload")
		}
		if !strings.Contains(string(ev.Raw), "agent_message_chunk") {
			t.Errorf("raw payload is not acp-shaped: %s", ev.Raw)
		}
	}
}

func TestPlainParserUTF8Boundary(t *testing.T) {
	parser, collected := newTestParser(ParserPlain)
	text := "你好世界" // 3 bytes per rune
	full := []byte(text)
	// Feed one byte at a time: runes split across every boundary.
	for _, b := range full {
		parser.WriteStdout([]byte{b})
	}
	final := parser.Finish()
	if final.Text != text {
		t.Errorf("final text = %q, want %q", final.Text, text)
	}
	// No chunk may contain a broken rune.
	for _, ev := range collected.events {
		if ev.Kind == acp.EventAgentMessageChunk && !utf8.ValidString(ev.Text) {
			t.Errorf("invalid utf-8 in chunk %q", ev.Text)
		}
	}
	if got := collected.chunks(); got != text {
		t.Errorf("reassembled = %q, want %q", got, text)
	}
}

func TestPlainParserANSIStrip(t *testing.T) {
	parser, _ := newTestParser(ParserPlain)
	// Color sequence split across two writes must still be stripped.
	sequence := []byte("\x1b[1;31m")
	parser.WriteStdout([]byte("red " + string(sequence[:4])))
	parser.WriteStdout(append([]byte(string(sequence[4:])), []byte("text\x1b[0m done")...))
	final := parser.Finish()
	if final.Text != "red text done" {
		t.Errorf("final text = %q, want %q", final.Text, "red text done")
	}
}

func TestPlainParserIgnoresStderr(t *testing.T) {
	parser, collected := newTestParser(ParserPlain)
	parser.WriteStderrLine("some warning")
	parser.WriteStderrLine("{\"_event\":true,\"kind\":\"text\",\"text\":\"not a chunk\"}")
	if len(collected.events) != 0 {
		t.Errorf("plain parser must not interpret stderr lines, got %+v", collected.events)
	}
}

func TestSquillaParserEventStream(t *testing.T) {
	parser, collected := newTestParser(ParserOpenSquilla)
	parser.WriteStderrLine("[warning  ] human log line, ignored by parser")
	parser.WriteStderrLine(`{"_event":true,"schema_version":1,"kind":"text_delta","delta":"partial "}`)
	parser.WriteStderrLine(`{"_event":true,"schema_version":1,"kind":"text_delta","delta":"answer"}`)
	parser.WriteStderrLine(`{"_event":true,"schema_version":1,"kind":"error","code":"agent_error","message":"something broke"}`)
	parser.WriteStdout([]byte(`{"status": "error", "text": "", "session_key": "sk-1", "usage": {"input_tokens": 3, "output_tokens": 0}, "errors": [{"message": "something broke", "code": "agent_error"}]}`))
	final := parser.Finish()

	if got := collected.chunks(); got != "partial answer" {
		t.Errorf("chunks = %q", got)
	}
	var notice *acp.NormalizedEvent
	for i, ev := range collected.events {
		if ev.Kind == acp.EventNotice {
			notice = &collected.events[i]
		}
	}
	if notice == nil {
		t.Fatalf("error event should surface as a notice")
	}
	if !strings.Contains(notice.Text, "something broke") {
		t.Errorf("notice text = %q", notice.Text)
	}
	if !strings.Contains(string(notice.Raw), "agent_error") {
		t.Errorf("notice raw should preserve the original event: %s", notice.Raw)
	}
	if final.InBandError != "something broke" {
		t.Errorf("in-band error = %q", final.InBandError)
	}
	if final.NativeSessionID != "sk-1" {
		t.Errorf("session key = %q", final.NativeSessionID)
	}
	if len(final.Usage) == 0 || !strings.Contains(string(final.Usage), "input_tokens") {
		t.Errorf("usage not propagated: %s", final.Usage)
	}
}

func TestSquillaParserSuccessDocument(t *testing.T) {
	parser, _ := newTestParser(ParserOpenSquilla)
	// No streaming events: the answer arrives only in the final document.
	parser.WriteStdout([]byte(`{"status": "ok", "text": "the full answer", "session_key": "sk-2", "usage": {"input_tokens": 10, "output_tokens": 5}, "errors": []}`))
	final := parser.Finish()
	if final.Text != "the full answer" {
		t.Errorf("final text = %q", final.Text)
	}
	if final.InBandError != "" {
		t.Errorf("unexpected in-band error: %q", final.InBandError)
	}
	if final.StreamedChunks {
		t.Errorf("StreamedChunks should be false without stream events")
	}
}

func TestSquillaParserMalformedStdoutFallback(t *testing.T) {
	parser, _ := newTestParser(ParserOpenSquilla)
	parser.WriteStderrLine(`{"_event":true,"schema_version":1,"kind":"text_delta","delta":"streamed"}`)
	parser.WriteStdout([]byte("this is not json"))
	final := parser.Finish()
	if final.Text != "streamed" {
		t.Errorf("final text should fall back to streamed content, got %q", final.Text)
	}
	if final.InBandError != "" {
		t.Errorf("unexpected in-band error: %q", final.InBandError)
	}
}

func TestSquillaParserIgnoresNonEventJSON(t *testing.T) {
	parser, collected := newTestParser(ParserOpenSquilla)
	// JSON without the _event marker is a human/log line, not an event.
	parser.WriteStderrLine(`{"kind":"text_delta","delta":"not an event"}`)
	if len(collected.events) != 0 {
		t.Errorf("non-event JSON must be ignored: %+v", collected.events)
	}
}

func TestSplitUTF8Boundary(t *testing.T) {
	cases := []struct {
		name         string
		in           []byte
		wantComplete []byte
		wantRest     []byte
	}{
		{"empty", nil, nil, nil},
		{"ascii", []byte("abc"), []byte("abc"), nil},
		{"complete runes", []byte("你好"), []byte("你好"), nil},
		{"split 3-byte rune", []byte{'a', 0xE4, 0xBD}, []byte{'a'}, []byte{0xE4, 0xBD}},
		{"split 4-byte rune", []byte{0xF0, 0x9F, 0x98}, nil, []byte{0xF0, 0x9F, 0x98}},
		{"invalid bytes pass through", []byte{0xff, 0xfe, 'x'}, []byte{0xff, 0xfe, 'x'}, nil},
	}
	for _, tc := range cases {
		complete, rest := splitUTF8Boundary(tc.in)
		if string(complete) != string(tc.wantComplete) || string(rest) != string(tc.wantRest) {
			t.Errorf("%s: split(% x) = (% x, % x), want (% x, % x)", tc.name, tc.in, complete, rest, tc.wantComplete, tc.wantRest)
		}
	}
}

func TestANSIStripperSequences(t *testing.T) {
	var stripper ansiStripper
	out := stripper.Strip([]byte("\x1b[38;5;204mpink\x1b[0m \x1b]8;;http://x\x07link\x1b]8;;\x07 plain"))
	if string(out) != "pink link plain" {
		t.Errorf("stripped = %q", string(out))
	}
	// A sequence split across two calls is still stripped.
	var s2 ansiStripper
	if first := s2.Strip([]byte("abc\x1b[")); string(first) != "abc" {
		t.Errorf("first strip = %q, want abc", string(first))
	}
	if out := s2.Strip([]byte("31mred")); string(out) != "red" {
		t.Errorf("split csi handling = %q, want red", string(out))
	}
}

func TestEventConstructors(t *testing.T) {
	emitter := newEventEmitter("sess", "msg-1")
	user := emitter.userMessage("hi")
	if user.Kind != acp.EventUserMessage || user.Text != "hi" {
		t.Errorf("user event = %+v", user)
	}
	chunk := emitter.chunk("part")
	if chunk.Kind != acp.EventAgentMessageChunk || chunk.MessageID != "msg-1" {
		t.Errorf("chunk event = %+v", chunk)
	}
	msg := emitter.message("full")
	if msg.Kind != acp.EventAgentMessage || msg.Text != "full" {
		t.Errorf("message event = %+v", msg)
	}
	result := &TurnResult{StopReason: StopReasonEndTurn, ExitCode: 0}
	terminal := emitter.terminal(EventTurnCompleted, result)
	if terminal.Kind != EventTurnCompleted {
		t.Errorf("terminal kind = %q", terminal.Kind)
	}
	if !strings.Contains(string(terminal.Raw), "end_turn") {
		t.Errorf("terminal raw lacks stopReason: %s", terminal.Raw)
	}
}
