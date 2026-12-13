package oneshot

import (
	"bytes"
	"encoding/json"
	"strings"
	"unicode/utf8"

	"yanhuo-remote-v2/internal/drivers/acp"
)

// maxAssembledOutputBytes caps how much stdout the parser accumulates for
// the final agent_message. Streaming chunks are unaffected by the cap —
// they flow as long as the child writes — but the assembled copy is
// in-memory and must stay bounded. 4 MiB is far beyond any sane agent turn.
const maxAssembledOutputBytes = 4 << 20

// parserFinal is what a parser knows once both streams hit EOF.
type parserFinal struct {
	// Text is the assembled agent output, possibly empty.
	Text string
	// Usage is the raw usage object when the CLI reported one
	// (opensquilla --json). Kept as raw JSON: shapes differ per CLI.
	Usage json.RawMessage
	// InBandError is the failure the CLI reported inside its own output
	// protocol (opensquilla status:"error"), independent of the exit code.
	InBandError string
	// NativeSessionID is the continuity key the CLI echoed back, when any.
	NativeSessionID string
	// Truncated is true when accumulation hit maxAssembledOutputBytes.
	Truncated bool
	// StreamedChunks is true when at least one chunk event was emitted
	// during the run; the driver uses it to keep the stream contract
	// (chunks before message) even for CLIs that only print at the end.
	StreamedChunks bool
}

// outputParser normalizes one run's output streams. Implementations are
// serialized externally by the run: WriteStdout calls come from one
// goroutine, WriteStderrLine calls from another, Finish after both joined,
// so implementations keep stdout-side and stderr-side state independent.
type outputParser interface {
	WriteStdout(p []byte)
	WriteStderrLine(line string)
	Finish() parserFinal
}

func newParser(kind ParserKind, emitter *eventEmitter, push func(acp.NormalizedEvent)) outputParser {
	switch kind {
	case ParserOpenSquilla:
		return newSquillaParser(emitter, push)
	default:
		return newPlainParser(emitter, push)
	}
}

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

// splitUTF8Boundary splits buf into the longest prefix that does not end
// inside a multi-byte UTF-8 rune, and the remaining incomplete trailing
// bytes (at most 3 for well-formed input). The scan walks back from the
// end looking for the lead byte of the final rune: if the rune it opens
// is incomplete, the split happens there. Bytes that are invalid rather
// than incomplete stay in the prefix and are replaced at render time —
// the split exists only to keep runes whole across chunk events.
func splitUTF8Boundary(buf []byte) (complete, rest []byte) {
	if len(buf) == 0 {
		return nil, nil
	}
	if utf8.Valid(buf) {
		return buf, nil
	}
	for i := len(buf) - 1; i >= 0 && i >= len(buf)-3; i-- {
		b := buf[i]
		if b&0xC0 == 0x80 {
			continue // continuation byte: keep scanning for the lead
		}
		if b < 0x80 {
			break // ASCII: the final rune is complete
		}
		need := 0
		switch {
		case b&0xE0 == 0xC0:
			need = 2
		case b&0xF0 == 0xE0:
			need = 3
		case b&0xF8 == 0xF0:
			need = 4
		default:
			break // invalid lead byte: nothing trustworthy to split
		}
		if need == 0 {
			break
		}
		if len(buf)-i < need {
			// Incomplete final rune — unless one of the continuation
			// bytes is malformed, in which case the input is simply
			// invalid and passes through wholesale.
			wellFormed := true
			for j := i + 1; j < len(buf); j++ {
				if buf[j]&0xC0 != 0x80 {
					wellFormed = false
					break
				}
			}
			if wellFormed {
				return buf[:i], buf[i:]
			}
		}
		break
	}
	return buf, nil
}

func validString(p []byte) string {
	if utf8.Valid(p) {
		return string(p)
	}
	return strings.ToValidUTF8(string(p), "�")
}

// ansiStripper removes ANSI escape sequences as a stateful stream filter:
// CSI (ESC [ ... final), OSC (ESC ] ... BEL or ST), and simple two/three
// byte ESC sequences. State persists across Strip calls, so a sequence
// split across pipe reads is still stripped. Bytes >= 0x80 never appear in
// ANSI structure, so multi-byte UTF-8 passes through unharmed.
type ansiStripper struct {
	state int
}

const (
	ansiNormal = iota
	ansiEsc    // ESC seen, waiting for the sequence type byte
	ansiCSI    // inside ESC [ ... waiting for final byte 0x40-0x7E
	ansiOSC    // inside ESC ] ... waiting for BEL or ST
	ansiOSCEsc // inside OSC, ESC seen: \ ends the sequence, else new escape
	ansiEscSet // ESC ( or ESC ) — swallow exactly one more byte
)

func (s *ansiStripper) Strip(p []byte) []byte {
	out := make([]byte, 0, len(p))
	for _, b := range p {
		switch s.state {
		case ansiNormal:
			if b == 0x1b {
				s.state = ansiEsc
			} else {
				out = append(out, b)
			}
		case ansiEsc:
			switch {
			case b == '[':
				s.state = ansiCSI
			case b == ']':
				s.state = ansiOSC
			case b == '(' || b == ')':
				s.state = ansiEscSet
			case b == 0x1b:
				// consecutive escapes: stay in ansiEsc
			default:
				s.state = ansiNormal
			}
		case ansiEscSet:
			s.state = ansiNormal
		case ansiCSI:
			if b >= 0x40 && b <= 0x7e {
				s.state = ansiNormal
			}
		case ansiOSC:
			if b == 0x07 {
				s.state = ansiNormal
			} else if b == 0x1b {
				s.state = ansiOSCEsc
			}
		case ansiOSCEsc:
			if b == '\\' {
				s.state = ansiNormal
			} else {
				s.state = ansiEsc
			}
		}
	}
	return out
}

// textAccumulator bounds the assembled copy of the output.
type textAccumulator struct {
	buf       strings.Builder
	truncated bool
}

func (a *textAccumulator) WriteString(s string) {
	if a.truncated {
		return
	}
	if a.buf.Len()+len(s) > maxAssembledOutputBytes {
		remaining := maxAssembledOutputBytes - a.buf.Len()
		if remaining > 0 {
			a.buf.WriteString(s[:remaining])
		}
		a.truncated = true
		return
	}
	a.buf.WriteString(s)
}

func (a *textAccumulator) String() string { return a.buf.String() }

// ---------------------------------------------------------------------------
// plain parser: zcode, aider, hermes
// ---------------------------------------------------------------------------

// plainParser treats stdout as the agent's streamed text. Each pipe read
// becomes at most one chunk event, adjusted to a UTF-8 boundary and with
// ANSI sequences stripped. stderr is not interpreted at all — the driver
// owns its tail.
type plainParser struct {
	emitter *eventEmitter
	push    func(acp.NormalizedEvent)

	stripper ansiStripper
	pending  []byte
	accum    textAccumulator
	emitted  bool
}

func newPlainParser(emitter *eventEmitter, push func(acp.NormalizedEvent)) *plainParser {
	return &plainParser{emitter: emitter, push: push}
}

func (p *plainParser) emitChunk(text string) {
	p.accum.WriteString(text)
	p.push(p.emitter.chunk(text))
	p.emitted = true
}

func (p *plainParser) WriteStdout(data []byte) {
	stripped := p.stripper.Strip(data)
	if len(stripped) == 0 {
		return
	}
	buf := append(append([]byte(nil), p.pending...), stripped...)
	complete, rest := splitUTF8Boundary(buf)
	p.pending = append([]byte(nil), rest...)
	if len(complete) == 0 {
		return
	}
	text := validString(complete)
	if text == "" {
		return
	}
	p.emitChunk(text)
}

func (p *plainParser) WriteStderrLine(line string) {
	// Plain adapters: stderr is diagnostics only. The driver tail handles it.
}

func (p *plainParser) Finish() parserFinal {
	if len(p.pending) > 0 {
		text := validString(p.pending)
		p.pending = nil
		if text != "" {
			p.emitChunk(text)
		}
	}
	return parserFinal{
		Text:           p.accum.String(),
		Truncated:      p.accum.truncated,
		StreamedChunks: p.emitted,
	}
}

// ---------------------------------------------------------------------------
// opensquilla parser
// ---------------------------------------------------------------------------

// squillaParser understands `opensquilla agent --json --event-stream-stderr`:
//
//   - stderr carries human log lines interleaved with event JSONL. Event
//     lines are JSON objects with "_event":true and "schema_version":1.
//     Only kind:"error" is probed-verified; other kinds are mapped
//     best-effort: string fields "text"/"delta" become chunks, everything
//     else becomes a notice with the raw line preserved.
//   - stdout is the final JSON document, parsed at Finish:
//     {"status","text","usage":{...},"errors":[{message,code}],...}
//
// stdout and stderr state are fully independent, so the two pump
// goroutines never race inside the parser.
type squillaParser struct {
	emitter *eventEmitter
	push    func(acp.NormalizedEvent)

	// stderr side: event-stream accumulation
	streamAcc textAccumulator
	emitted   bool

	// stdout side: final document accumulation
	stdoutBuf bytes.Buffer
	truncated bool
}

func newSquillaParser(emitter *eventEmitter, push func(acp.NormalizedEvent)) *squillaParser {
	return &squillaParser{emitter: emitter, push: push}
}

func (p *squillaParser) WriteStdout(data []byte) {
	if p.stdoutBuf.Len()+len(data) > maxAssembledOutputBytes {
		remaining := maxAssembledOutputBytes - p.stdoutBuf.Len()
		if remaining > 0 {
			p.stdoutBuf.Write(data[:remaining])
		}
		p.truncated = true
		return
	}
	p.stdoutBuf.Write(data)
}

// squillaEvent is the verified-v1 shape of the stderr progress events.
type squillaEvent struct {
	SchemaVersion int    `json:"schema_version"`
	Kind          string `json:"kind"`
	Code          string `json:"code"`
	Message       string `json:"message"`
	Text          string `json:"text"`
	Delta         string `json:"delta"`
}

func (p *squillaParser) WriteStderrLine(line string) {
	trimmed := strings.TrimSpace(line)
	if !strings.HasPrefix(trimmed, "{") {
		return // human log line: the driver's stderr tail keeps it
	}
	var probe struct {
		Event bool `json:"_event"`
	}
	if err := json.Unmarshal([]byte(trimmed), &probe); err != nil || !probe.Event {
		return
	}
	var event squillaEvent
	if err := json.Unmarshal([]byte(trimmed), &event); err != nil {
		return
	}

	// Text-ish fields become chunks regardless of kind spelling: the
	// success-path kinds are unprobed, but a text/delta payload is
	// unambiguous. kind:"error" never carries stream text.
	chunkText := event.Text
	if chunkText == "" {
		chunkText = event.Delta
	}
	if chunkText != "" && event.Kind != "error" {
		p.streamAcc.WriteString(chunkText)
		p.push(p.emitter.chunk(chunkText))
		p.emitted = true
		return
	}

	// Everything else — errors, tool progress, lifecycle — surfaces as a
	// notice. The raw line is preserved verbatim so nothing the CLI adds
	// later is lost.
	text := event.Message
	if text == "" {
		text = event.Kind
	}
	var raw map[string]any
	if err := json.Unmarshal([]byte(trimmed), &raw); err == nil {
		raw["sessionUpdate"] = "notice"
		raw["source"] = "opensquilla-event-stream"
		p.push(p.emitter.notice(text, raw))
	}
}

func (p *squillaParser) Finish() parserFinal {
	final := parserFinal{Truncated: p.truncated, StreamedChunks: p.emitted}
	doc := bytes.TrimSpace(p.stdoutBuf.Bytes())
	if len(doc) == 0 {
		final.Text = p.streamAcc.String()
		return final
	}
	var result struct {
		Status     string          `json:"status"`
		Text       string          `json:"text"`
		SessionKey string          `json:"session_key"`
		Usage      json.RawMessage `json:"usage"`
		Errors     []struct {
			Message string `json:"message"`
			Code    string `json:"code"`
		} `json:"errors"`
	}
	// Tolerate trailing noise by decoding only the first complete value.
	decoder := json.NewDecoder(bytes.NewReader(doc))
	if err := decoder.Decode(&result); err != nil {
		// stdout was not the expected document (crash, version skew):
		// fall back to whatever streamed and let the exit code speak.
		final.Text = p.streamAcc.String()
		if final.Text == "" {
			final.Text = validString(bytes.TrimSpace(doc))
		}
		return final
	}
	if result.Text != "" {
		final.Text = result.Text
	} else {
		final.Text = p.streamAcc.String()
	}
	if len(result.Usage) > 0 && string(result.Usage) != "null" {
		final.Usage = result.Usage
	}
	final.NativeSessionID = result.SessionKey
	if result.Status == "error" || len(result.Errors) > 0 {
		messages := make([]string, 0, len(result.Errors))
		for _, item := range result.Errors {
			if item.Message != "" {
				messages = append(messages, item.Message)
			}
		}
		switch {
		case len(messages) > 0:
			final.InBandError = strings.Join(messages, "; ")
		case result.Status == "error":
			final.InBandError = "opensquilla reported status=error without details"
		}
	}
	return final
}
