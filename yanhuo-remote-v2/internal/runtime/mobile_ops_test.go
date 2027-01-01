package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"yanhuo-remote-v2/internal/drivers/acp"
	"yanhuo-remote-v2/internal/protocol"
	"yanhuo-remote-v2/internal/store"
	"yanhuo-remote-v2/internal/supervisor"
)

// mobileCaptureACP is an in-memory fake agent that records the content blocks
// of every session/prompt frame so tests can assert exactly what reached the
// wire. It answers prompts immediately without a permission round trip.
type mobileCaptureACP struct {
	stdin    *io.PipeWriter
	stdout   *io.PipeReader
	stderr   *io.PipeReader
	done     chan struct{}
	mu       sync.Mutex
	contents [][]acp.ContentBlock
}

func newMobileCaptureACP() *mobileCaptureACP {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	errR, errW := io.Pipe()
	_ = errW
	f := &mobileCaptureACP{stdin: inW, stdout: outR, stderr: errR, done: make(chan struct{})}
	go f.serve(inR, outW)
	return f
}

func (f *mobileCaptureACP) Stdin() io.WriteCloser { return f.stdin }
func (f *mobileCaptureACP) Stdout() io.ReadCloser { return f.stdout }
func (f *mobileCaptureACP) Stderr() io.ReadCloser { return f.stderr }
func (f *mobileCaptureACP) PID() int              { return 4321 }
func (f *mobileCaptureACP) Wait() error           { <-f.done; return nil }
func (f *mobileCaptureACP) Kill() error {
	select {
	case <-f.done:
	default:
		close(f.done)
	}
	_ = f.stdin.Close()
	return nil
}

func (f *mobileCaptureACP) serve(r io.Reader, w io.WriteCloser) {
	defer close(f.done)
	defer w.Close()
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 4096), 4*1024*1024)
	for scanner.Scan() {
		var frame rpcFrame
		if json.Unmarshal(scanner.Bytes(), &frame) != nil || len(frame.ID) == 0 {
			continue
		}
		if frame.Method == "" {
			continue
		}
		switch frame.Method {
		case acp.MethodInitialize:
			f.respond(w, frame.ID, map[string]any{"protocolVersion": 1, "agentInfo": map[string]any{"name": "fake-agent", "version": "test"}})
		case acp.MethodSessionNew, acp.MethodSessionLoad:
			f.respond(w, frame.ID, map[string]any{"sessionId": "native-1"})
		case acp.MethodSessionPrompt:
			var params struct {
				Prompt []acp.ContentBlock `json:"prompt"`
			}
			_ = json.Unmarshal(frame.Params, &params)
			f.mu.Lock()
			f.contents = append(f.contents, params.Prompt)
			f.mu.Unlock()
			writeFrame(w, map[string]any{"jsonrpc": "2.0", "method": acp.MethodSessionUpdate, "params": map[string]any{"sessionId": "native-1", "update": map[string]any{"sessionUpdate": "agent_message_chunk", "messageId": "m1", "content": map[string]any{"type": "text", "text": "ok"}}}})
			f.respond(w, frame.ID, map[string]any{"stopReason": "end_turn"})
		default:
			f.respond(w, frame.ID, map[string]any{})
		}
	}
}

func (f *mobileCaptureACP) respond(w io.Writer, id json.RawMessage, result any) {
	writeFrame(w, map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
}

func (f *mobileCaptureACP) captured() [][]acp.ContentBlock {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([][]acp.ContentBlock(nil), f.contents...)
}

func mobileFakeLister(context.Context) []supervisor.AgentStatus {
	return []supervisor.AgentStatus{{ID: "fake", Installed: true, Launchable: true, ACPCommand: []string{"fake"}}}
}

func mobileCaptureFactory(t *testing.T, captured **mobileCaptureACP) acp.CommandFactory {
	t.Helper()
	return acp.CommandFactoryFunc(func(ctx context.Context, spec acp.CommandSpec) (acp.Command, error) {
		fake := newMobileCaptureACP()
		*captured = fake
		return fake, nil
	})
}

func mobileTestRuntime(t *testing.T, factory acp.CommandFactory) (*store.Store, *Runtime) {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	rt := NewRuntime(st, RuntimeOptions{BlobDir: filepath.Join(t.TempDir(), "blobs"), Factory: factory, AgentLister: mobileFakeLister})
	t.Cleanup(rt.Shutdown)
	return st, rt
}

func mobileCreateSession(t *testing.T, st *store.Store) *store.Session {
	t.Helper()
	ctx := context.Background()
	wsID, err := st.EnsureWorkspace(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	sess, err := st.CreateSession(ctx, store.CreateSessionInput{WorkspaceID: wsID, ProfileID: "fake"})
	if err != nil {
		t.Fatal(err)
	}
	return sess
}

func mobileWaitFor(t *testing.T, timeout time.Duration, condition func() bool, msg string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !condition() {
		t.Fatalf("timed out waiting for: %s", msg)
	}
}

// ---------------------------------------------------------------------------
// prompt content coexistence
// ---------------------------------------------------------------------------

func TestMobileMergePromptContentUnit(t *testing.T) {
	image := acp.ImageBlock("image/png", "QUJD")

	// Prompt-only degrades to a single text block, the historical behavior.
	merged := mobileMergePromptContent("hello", nil)
	if len(merged) != 1 || merged[0].Type != "text" || merged[0].Text != "hello" {
		t.Fatalf("prompt-only merge: %+v", merged)
	}

	// Content-only passes through unchanged.
	merged = mobileMergePromptContent("", []acp.ContentBlock{image})
	if len(merged) != 1 || merged[0].Type != "image" {
		t.Fatalf("content-only merge: %+v", merged)
	}

	// Both present: the prompt becomes a leading text block and the image
	// survives — this is the regression guard for the dropped-image bug.
	merged = mobileMergePromptContent("hello", []acp.ContentBlock{image})
	if len(merged) != 2 || merged[0].Type != "text" || merged[0].Text != "hello" || merged[1].Type != "image" || merged[1].Data != "QUJD" {
		t.Fatalf("prompt+content merge must keep both blocks: %+v", merged)
	}

	// A client echoing the same text in prompt and content must not duplicate.
	merged = mobileMergePromptContent("hello", []acp.ContentBlock{acp.TextBlock("hello"), image})
	if len(merged) != 2 || merged[0].Text != "hello" || merged[1].Type != "image" {
		t.Fatalf("echoed prompt must not duplicate the text block: %+v", merged)
	}

	if text := mobileJoinTextBlocks([]acp.ContentBlock{acp.TextBlock("a"), image, acp.TextBlock("b")}); text != "a\nb" {
		t.Fatalf("text projection must skip non-text blocks, got %q", text)
	}
}

func TestMobilePromptContentReachesAgentAndJournal(t *testing.T) {
	ctx := context.Background()
	var fake *mobileCaptureACP
	st, rt := mobileTestRuntime(t, mobileCaptureFactory(t, &fake))
	sess := mobileCreateSession(t, st)

	imageData := "aGVsbG8td29ybGQ" // small, keeps the payload inline
	resp, err := rt.Prompt(ctx, promptParams{
		SessionID: sess.ID,
		Prompt:    "describe this",
		Content:   []acp.ContentBlock{acp.ImageBlock("image/png", imageData)},
	})
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	if resp["turnId"] == "" {
		t.Fatalf("prompt must return a turn id: %+v", resp)
	}

	mobileWaitFor(t, 2*time.Second, func() bool { return len(fake.captured()) > 0 }, "agent to receive the prompt")
	blocks := fake.captured()[0]
	if len(blocks) != 2 {
		t.Fatalf("agent must receive text+image blocks, got %+v", blocks)
	}
	if blocks[0].Type != "text" || blocks[0].Text != "describe this" {
		t.Fatalf("first block must be the prompt text: %+v", blocks[0])
	}
	if blocks[1].Type != "image" || blocks[1].Data != imageData || blocks[1].MimeType != "image/png" {
		t.Fatalf("second block must be the intact image: %+v", blocks[1])
	}

	// The user_prompt journal payload keeps both the safe text projection and
	// the full content structure so mobile clients can render the attachment.
	var payload map[string]any
	mobileWaitFor(t, 2*time.Second, func() bool {
		events, err := st.JournalSince(ctx, sess.ID, 0, 100)
		if err != nil {
			return false
		}
		for _, ev := range events {
			if ev.EventType == "user_prompt" {
				return json.Unmarshal([]byte(ev.PayloadJSON), &payload) == nil
			}
		}
		return false
	}, "user_prompt journal event")
	if payload["text"] != "describe this" {
		t.Fatalf("payload must keep the plain text projection: %+v", payload)
	}
	content, ok := payload["content"].([]any)
	if !ok || len(content) != 2 {
		t.Fatalf("payload must retain the content blocks: %+v", payload)
	}
	second, _ := content[1].(map[string]any)
	if second["type"] != "image" || second["data"] != imageData {
		t.Fatalf("journal content must preserve the image block: %+v", content)
	}
}

func TestMobilePromptImageSpillsToBlobAndReassembles(t *testing.T) {
	ctx := context.Background()
	var fake *mobileCaptureACP
	st, rt := mobileTestRuntime(t, mobileCaptureFactory(t, &fake))
	sess := mobileCreateSession(t, st)

	// A realistic screenshot payload dwarfs the inline limit, so the journal
	// row must spill to blob storage while the agent still receives the bytes.
	imageData := strings.Repeat("QUJD", 3000) // ~12 KB of base64
	if _, err := rt.Prompt(ctx, promptParams{
		SessionID: sess.ID,
		Prompt:    "big image",
		Content:   []acp.ContentBlock{acp.ImageBlock("image/png", imageData)},
	}); err != nil {
		t.Fatalf("prompt: %v", err)
	}
	mobileWaitFor(t, 2*time.Second, func() bool { return len(fake.captured()) > 0 }, "agent to receive the prompt")
	blocks := fake.captured()[0]
	if len(blocks) != 2 || blocks[1].Data != imageData {
		t.Fatalf("agent must receive the full image regardless of blob spilling: %+v", blocks)
	}

	var userPromptSeq int64
	mobileWaitFor(t, 2*time.Second, func() bool {
		page, err := st.JournalBefore(ctx, sess.ID, 0, 50)
		if err != nil {
			return false
		}
		for _, ev := range page.Events {
			if ev.EventType == "user_prompt" {
				userPromptSeq = ev.Seq
				if !ev.HasBlob {
					t.Fatalf("oversized user_prompt must spill to blob storage")
				}
				if ev.PayloadJSON != "" {
					t.Fatalf("journal.before must not hydrate blob payloads, got %d bytes", len(ev.PayloadJSON))
				}
				return true
			}
		}
		return false
	}, "blob-backed user_prompt event")

	blob, err := rt.JournalBlob(ctx, protocol.JournalBlobParams{SessionID: sess.ID, Seq: userPromptSeq})
	if err != nil {
		t.Fatalf("journal.blob: %v", err)
	}
	if !blob.HasBlob || blob.HasMore {
		t.Fatalf("single-chunk blob read expected: %+v", blob)
	}
	var payload struct {
		Text    string             `json:"text"`
		Content []acp.ContentBlock `json:"content"`
	}
	if err := json.Unmarshal([]byte(blob.PayloadJSON), &payload); err != nil {
		t.Fatalf("blob payload must be intact JSON: %v", err)
	}
	if payload.Text != "big image" || len(payload.Content) != 2 || payload.Content[1].Data != imageData {
		t.Fatalf("blob payload lost the image content: text=%q blocks=%d", payload.Text, len(payload.Content))
	}
}

// ---------------------------------------------------------------------------
// journal.before / journal.blob / journal.since blob safety
// ---------------------------------------------------------------------------

func TestMobileJournalSinceBlobPlaceholderBoundary(t *testing.T) {
	ctx := context.Background()
	st, rt := mobileTestRuntime(t, acp.CommandFactoryFunc(func(ctx context.Context, spec acp.CommandSpec) (acp.Command, error) {
		return newMobileCaptureACP(), nil
	}))
	sess := mobileCreateSession(t, st)

	// Medium blob (4-64 KiB): spilled to blob storage yet still transparently
	// replayed inline, preserving the pre-existing journal.since contract the
	// runtime integration test relies on.
	mediumText := strings.Repeat("m", store.InlinePayloadLimit+1024)
	rt.appendEvent(sess.ID, "", "tool_result", map[string]any{"kind": "tool_result", "text": mediumText})

	// Large blob (> 64 KiB): must NOT be inlined into a replay frame.
	largeText := strings.Repeat("L", store.JournalSinceBlobInlineLimit+4096)
	rt.appendEvent(sess.ID, "", "tool_result", map[string]any{"kind": "tool_result", "text": largeText})

	events, err := st.JournalSince(ctx, sess.ID, 0, 10)
	if err != nil {
		t.Fatalf("journal since: %v", err)
	}
	if len(events) != 2 {
		t.Fatalf("expected 2 events, got %d", len(events))
	}
	medium, large := events[0], events[1]

	if !medium.HasBlob || !large.HasBlob {
		t.Fatalf("both oversized payloads must be blob-backed: %+v / %+v", medium.HasBlob, large.HasBlob)
	}
	var mediumPayload struct {
		Text string `json:"text"`
	}
	if err := json.Unmarshal([]byte(medium.PayloadJSON), &mediumPayload); err != nil || mediumPayload.Text != mediumText {
		t.Fatalf("medium blob must replay transparently inline (%d bytes): err=%v", len(medium.PayloadJSON), err)
	}

	if len(large.PayloadJSON) >= store.JournalSinceBlobInlineLimit {
		t.Fatalf("large blob must not be inlined into one frame, got %d bytes", len(large.PayloadJSON))
	}
	var placeholder struct {
		Kind            string `json:"kind"`
		BlobPlaceholder bool   `json:"blobPlaceholder"`
		HasBlob         bool   `json:"hasBlob"`
		SizeBytes       int64  `json:"sizeBytes"`
		Preview         string `json:"preview"`
	}
	if err := json.Unmarshal([]byte(large.PayloadJSON), &placeholder); err != nil {
		t.Fatalf("placeholder must be valid small JSON: %v (%q)", err, large.PayloadJSON[:200])
	}
	if !placeholder.BlobPlaceholder || !placeholder.HasBlob {
		t.Fatalf("placeholder must carry blobPlaceholder/hasBlob markers: %+v", placeholder)
	}
	if placeholder.Kind != "tool_result" {
		t.Fatalf("placeholder should preserve the event kind: %+v", placeholder)
	}
	if placeholder.SizeBytes <= store.JournalSinceBlobInlineLimit {
		t.Fatalf("placeholder must advertise the real blob size: %+v", placeholder)
	}
	if placeholder.Preview == "" || len(placeholder.Preview) > 512 {
		t.Fatalf("preview must be a short non-empty excerpt: %d bytes", len(placeholder.Preview))
	}

	// The full content remains available through the chunked accessor.
	blob, err := rt.JournalBlob(ctx, protocol.JournalBlobParams{SessionID: sess.ID, Seq: large.Seq})
	if err != nil {
		t.Fatalf("journal.blob for large event: %v", err)
	}
	if blob.SizeBytes != placeholder.SizeBytes {
		t.Fatalf("sizeBytes mismatch between placeholder and accessor: %d vs %d", placeholder.SizeBytes, blob.SizeBytes)
	}
	if !strings.Contains(blob.PayloadJSON, strings.Repeat("L", 100)) {
		t.Fatalf("blob accessor must return the real content prefix")
	}
}

func TestMobileJournalBeforePaging(t *testing.T) {
	ctx := context.Background()
	st, rt := mobileTestRuntime(t, acp.CommandFactoryFunc(func(ctx context.Context, spec acp.CommandSpec) (acp.Command, error) {
		return newMobileCaptureACP(), nil
	}))
	sess := mobileCreateSession(t, st)

	for _, text := range []string{"one", "two", "three", "four", "five"} {
		rt.appendEvent(sess.ID, "", "notice", map[string]any{"kind": "notice", "text": text})
	}
	rt.appendEvent(sess.ID, "", "tool_result", map[string]any{"kind": "tool_result", "text": strings.Repeat("z", store.InlinePayloadLimit+100)})

	page, err := rt.JournalBefore(ctx, protocol.JournalBeforeParams{SessionID: sess.ID, Limit: 2})
	if err != nil {
		t.Fatalf("journal before: %v", err)
	}
	if len(page.Events) != 2 || page.Events[0].Seq != 5 || page.Events[1].Seq != 6 {
		t.Fatalf("latest page must be ascending seqs 5,6: %+v", page.Events)
	}
	if !page.HasMore || page.OldestSeq != 5 || page.NewestSeq != 6 {
		t.Fatalf("page window metadata wrong: %+v", page)
	}
	// The newest event is the blob-backed tool_result: metadata only.
	if !page.Events[1].HasBlob || page.Events[1].PayloadJSON != "" {
		t.Fatalf("blob event must travel as metadata only: %+v", page.Events[1])
	}
	if page.Events[0].HasBlob {
		t.Fatalf("inline event must not gain a blob marker: %+v", page.Events[0])
	}

	older, err := rt.JournalBefore(ctx, protocol.JournalBeforeParams{SessionID: sess.ID, BeforeSeq: page.OldestSeq, Limit: 4})
	if err != nil {
		t.Fatalf("second page: %v", err)
	}
	if len(older.Events) != 4 || older.Events[0].Seq != 1 || older.HasMore {
		t.Fatalf("second page must reach the journal start: %+v", older.Events)
	}

	if _, err := rt.JournalBefore(ctx, protocol.JournalBeforeParams{}); err == nil || !strings.HasPrefix(err.Error(), "bad_params") {
		t.Fatalf("empty session id must be bad_params, got %v", err)
	}
}

func TestMobileJournalBlobChunkingAndSafety(t *testing.T) {
	ctx := context.Background()
	blobRoot := t.TempDir()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	rt := NewRuntime(st, RuntimeOptions{BlobDir: blobRoot, Factory: acp.CommandFactoryFunc(func(ctx context.Context, spec acp.CommandSpec) (acp.Command, error) {
		return newMobileCaptureACP(), nil
	}), AgentLister: mobileFakeLister})
	t.Cleanup(rt.Shutdown)
	sess := mobileCreateSession(t, st)

	// Multibyte content throughout so rune-boundary enforcement is observable:
	// 中文 is 3+3 bytes per pair, scattered between ASCII bytes.
	text := strings.Repeat("ab中文cd", 500) // 500*10 = 5000 bytes inside the payload
	rt.appendEvent(sess.ID, "", "tool_result", map[string]any{"kind": "tool_result", "text": text})
	rt.appendEvent(sess.ID, "", "notice", map[string]any{"kind": "notice", "text": "small"})

	page, err := st.JournalBefore(ctx, sess.ID, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	var blobSeq, inlineSeq int64
	for _, ev := range page.Events {
		if ev.EventType == "tool_result" {
			blobSeq = ev.Seq
		}
		if ev.EventType == "notice" {
			inlineSeq = ev.Seq
		}
	}
	if blobSeq == 0 || inlineSeq == 0 {
		t.Fatalf("missing test events: blob=%d inline=%d", blobSeq, inlineSeq)
	}

	// Chunked reassembly with a small limit; every fragment must be valid
	// UTF-8 on its own because nextOffset never splits a rune.
	var assembled strings.Builder
	offset := int64(0)
	chunks := 0
	var fullSize int64
	for {
		res, err := rt.JournalBlob(ctx, protocol.JournalBlobParams{SessionID: sess.ID, Seq: blobSeq, Offset: offset, Limit: 700})
		if err != nil {
			t.Fatalf("chunk at offset %d: %v", offset, err)
		}
		if chunks == 0 {
			fullSize = res.SizeBytes
			if res.SizeBytes <= 5000 {
				t.Fatalf("payload should exceed 5000 bytes, got %d", res.SizeBytes)
			}
			if !res.HasBlob {
				t.Fatal("oversized payload must be blob-backed")
			}
			// No host path may ever leak through the accessor.
			encoded, _ := json.Marshal(res)
			if strings.Contains(string(encoded), blobRoot) || strings.Contains(string(encoded), "largeBlobPath") {
				t.Fatalf("blob result leaks host paths: %s", encoded)
			}
		}
		if !utf8.ValidString(res.PayloadJSON) {
			t.Fatalf("fragment at offset %d is not valid UTF-8 — rune split", offset)
		}
		if res.Offset != offset {
			t.Fatalf("offset echo mismatch: %d vs %d", res.Offset, offset)
		}
		assembled.WriteString(res.PayloadJSON)
		chunks++
		if chunks > 100 {
			t.Fatal("chunking made no progress")
		}
		if !res.HasMore {
			if res.NextOffset != res.SizeBytes {
				t.Fatalf("final chunk must end exactly at EOF: next=%d size=%d", res.NextOffset, res.SizeBytes)
			}
			break
		}
		if res.NextOffset <= offset {
			t.Fatalf("nextOffset must advance: %d -> %d", offset, res.NextOffset)
		}
		offset = res.NextOffset
	}
	if chunks < 5 {
		t.Fatalf("700-byte chunks over ~5 KB should paginate, got %d chunks", chunks)
	}
	var reassembled struct {
		Text string `json:"text"`
	}
	if err := json.Unmarshal([]byte(assembled.String()), &reassembled); err != nil {
		t.Fatalf("reassembled payload is not valid JSON: %v", err)
	}
	if reassembled.Text != text {
		t.Fatalf("reassembly mismatch: %d vs %d bytes of text", len(reassembled.Text), len(text))
	}
	if assembledLen := int64(assembled.Len()); assembledLen != fullSize {
		t.Fatalf("reassembled size %d != advertised size %d", assembledLen, fullSize)
	}

	// Single-shot read with the default limit returns the complete payload.
	full, err := rt.JournalBlob(ctx, protocol.JournalBlobParams{SessionID: sess.ID, Seq: blobSeq})
	if err != nil {
		t.Fatalf("default read: %v", err)
	}
	if full.HasMore || full.NextOffset != full.SizeBytes || len(full.PayloadJSON) != int(full.SizeBytes) {
		t.Fatalf("default chunk must cover a small blob completely: %+v", full)
	}

	// Inline events are served through the same accessor with hasBlob=false.
	inline, err := rt.JournalBlob(ctx, protocol.JournalBlobParams{SessionID: sess.ID, Seq: inlineSeq})
	if err != nil {
		t.Fatalf("inline read: %v", err)
	}
	if inline.HasBlob || !strings.Contains(inline.PayloadJSON, "small") {
		t.Fatalf("inline event must come back inline: %+v", inline)
	}

	// Mid-rune offsets are rejected instead of producing broken UTF-8.
	payloadStart := strings.Index(full.PayloadJSON, "中")
	if payloadStart <= 0 {
		t.Fatal("test payload must contain multibyte content past offset 0")
	}
	midRune := int64(payloadStart + 1) // inside the 3-byte rune
	if _, err := rt.JournalBlob(ctx, protocol.JournalBlobParams{SessionID: sess.ID, Seq: blobSeq, Offset: midRune}); err == nil || !strings.HasPrefix(err.Error(), "bad_params") {
		t.Fatalf("mid-rune offset must be bad_params, got %v", err)
	}
	if _, err := rt.JournalBlob(ctx, protocol.JournalBlobParams{SessionID: sess.ID, Seq: blobSeq, Offset: fullSize + 1}); err == nil {
		t.Fatal("offset beyond EOF must be rejected")
	}
	// EOF itself is a legal empty read.
	eof, err := rt.JournalBlob(ctx, protocol.JournalBlobParams{SessionID: sess.ID, Seq: blobSeq, Offset: fullSize})
	if err != nil {
		t.Fatalf("EOF read must succeed: %v", err)
	}
	if eof.PayloadJSON != "" || eof.HasMore {
		t.Fatalf("EOF read must be empty and final: %+v", eof)
	}
	if _, err := rt.JournalBlob(ctx, protocol.JournalBlobParams{SessionID: sess.ID, Seq: 999}); err == nil || !strings.HasPrefix(err.Error(), "journal_event_not_found") {
		t.Fatalf("missing seq must be journal_event_not_found, got %v", err)
	}
	if _, err := rt.JournalBlob(ctx, protocol.JournalBlobParams{SessionID: sess.ID, Seq: blobSeq, Offset: -1}); err == nil {
		t.Fatal("negative offset must be rejected")
	}
}

// ---------------------------------------------------------------------------
// sessions.update
// ---------------------------------------------------------------------------

func TestMobileUpdateSession(t *testing.T) {
	ctx := context.Background()
	st, rt := mobileTestRuntime(t, acp.CommandFactoryFunc(func(ctx context.Context, spec acp.CommandSpec) (acp.Command, error) {
		return newMobileCaptureACP(), nil
	}))
	sess := mobileCreateSession(t, st)

	if _, err := rt.UpdateSession(ctx, protocol.SessionsUpdateParams{SessionID: sess.ID}); err == nil || !strings.HasPrefix(err.Error(), "bad_params") {
		t.Fatalf("empty patch must be bad_params, got %v", err)
	}
	if _, err := rt.UpdateSession(ctx, protocol.SessionsUpdateParams{SessionID: "missing", Pinned: mobileBoolPtr(true)}); err == nil || err.Error() != "session_not_found" {
		t.Fatalf("missing session must be session_not_found, got %v", err)
	}

	title := "renamed"
	pin := true
	res, err := rt.UpdateSession(ctx, protocol.SessionsUpdateParams{SessionID: sess.ID, Title: &title, Pinned: &pin})
	if err != nil {
		t.Fatalf("update: %v", err)
	}
	if !res.OK || res.Session.Title != "renamed" || !res.Session.Pinned || res.Session.ArchivedAt != 0 {
		t.Fatalf("patch not applied: %+v", res.Session)
	}

	// Archive twice: the first timestamp wins (idempotent re-archive).
	arch := true
	first, err := rt.UpdateSession(ctx, protocol.SessionsUpdateParams{SessionID: sess.ID, Archived: &arch})
	if err != nil {
		t.Fatalf("archive: %v", err)
	}
	time.Sleep(2 * time.Millisecond)
	second, err := rt.UpdateSession(ctx, protocol.SessionsUpdateParams{SessionID: sess.ID, Archived: &arch})
	if err != nil {
		t.Fatalf("re-archive: %v", err)
	}
	if first.Session.ArchivedAt == 0 || first.Session.ArchivedAt != second.Session.ArchivedAt {
		t.Fatalf("re-archive must preserve the original timestamp: %d vs %d", first.Session.ArchivedAt, second.Session.ArchivedAt)
	}

	// Explicit zero values are real edits: unpinned, unarchived, cleared title.
	unpin, unarch, empty := false, false, ""
	cleared, err := rt.UpdateSession(ctx, protocol.SessionsUpdateParams{SessionID: sess.ID, Title: &empty, Pinned: &unpin, Archived: &unarch})
	if err != nil {
		t.Fatalf("clear patch: %v", err)
	}
	if cleared.Session.Pinned || cleared.Session.ArchivedAt != 0 || cleared.Session.Title != "" {
		t.Fatalf("zero-value patch must be honored: %+v", cleared.Session)
	}

	// Untouched fields survive partial patches.
	t2 := "final"
	final, err := rt.UpdateSession(ctx, protocol.SessionsUpdateParams{SessionID: sess.ID, Title: &t2})
	if err != nil {
		t.Fatalf("final patch: %v", err)
	}
	if final.Session.Title != "final" || final.Session.Status != store.SessionStatusActive {
		t.Fatalf("partial patch must not clobber other fields: %+v", final.Session)
	}
}

func mobileBoolPtr(v bool) *bool { return &v }

// ---------------------------------------------------------------------------
// sessions.debug / sessions.kill / sessions.delete / approvals.cancel
// ---------------------------------------------------------------------------

func mobileSpawnedSession(t *testing.T, st *store.Store, rt *Runtime) *store.Session {
	t.Helper()
	sess := mobileCreateSession(t, st)
	spawned, err := rt.Spawn(context.Background(), sess)
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	if spawned == nil {
		t.Fatal("spawn returned no result")
	}
	return sess
}

func TestMobileDebugSessionLifecycle(t *testing.T) {
	ctx := context.Background()
	factory := acp.CommandFactoryFunc(func(ctx context.Context, spec acp.CommandSpec) (acp.Command, error) {
		return newFakeACPCommand(), nil
	})
	st, rt := mobileTestRuntime(t, factory)

	// Never started: diagnosable without any process.
	fresh := mobileCreateSession(t, st)
	dbg, err := rt.DebugSession(ctx, protocol.SessionsDebugParams{SessionID: fresh.ID})
	if err != nil {
		t.Fatalf("debug fresh session: %v", err)
	}
	if dbg.Running || dbg.ProcessState != protocol.SessionProcessStateNotStarted {
		t.Fatalf("fresh session must be not_started: %+v", dbg)
	}
	if dbg.AgentID != "fake" || dbg.PID != 0 || dbg.ActiveTurnID != "" {
		t.Fatalf("fresh session must have no process facts: %+v", dbg)
	}
	if dbg.PendingApprovals == nil || len(dbg.PendingApprovals) != 0 {
		t.Fatalf("pendingApprovals must be an empty array, never null: %+v", dbg.PendingApprovals)
	}
	if _, err := rt.DebugSession(ctx, protocol.SessionsDebugParams{SessionID: "missing"}); err == nil || err.Error() != "session_not_found" {
		t.Fatalf("missing session must be session_not_found, got %v", err)
	}

	// Start a turn; the fake agent raises a permission request and parks.
	sess := mobileCreateSession(t, st)
	if _, err := rt.Prompt(ctx, promptParams{SessionID: sess.ID, Prompt: "hi", CommandID: "dbg-1"}); err != nil {
		t.Fatalf("prompt: %v", err)
	}
	mobileWaitFor(t, 2*time.Second, func() bool {
		events, err := st.JournalSince(ctx, sess.ID, 0, 100)
		if err != nil {
			return false
		}
		for _, ev := range events {
			if ev.EventType == "permission_request" {
				return true
			}
		}
		return false
	}, "permission_request to be pending")

	dbg, err = rt.DebugSession(ctx, protocol.SessionsDebugParams{SessionID: sess.ID})
	if err != nil {
		t.Fatalf("debug running session: %v", err)
	}
	if !dbg.Running || dbg.ProcessState != protocol.SessionProcessStateRunning {
		t.Fatalf("live session must be running: %+v", dbg)
	}
	if dbg.PID != 4321 || dbg.AgentName != "fake-agent" || dbg.ProtocolVersion != 1 {
		t.Fatalf("process facts wrong: %+v", dbg)
	}
	if dbg.ActiveTurnID == "" {
		t.Fatalf("active turn must be visible: %+v", dbg)
	}
	if len(dbg.PendingApprovals) != 1 {
		t.Fatalf("one approval must be pending: %+v", dbg.PendingApprovals)
	}
	pending := dbg.PendingApprovals[0]
	if pending.Title != "allow test" || len(pending.Options) == 0 || pending.ApprovalID == "" || len(pending.RequestID) == 0 || pending.CreatedAt == 0 {
		t.Fatalf("pending approval must carry journal detail: %+v", pending)
	}
}

func TestMobileKillSessionIdempotent(t *testing.T) {
	ctx := context.Background()
	factory := acp.CommandFactoryFunc(func(ctx context.Context, spec acp.CommandSpec) (acp.Command, error) {
		return newFakeACPCommand(), nil
	})
	st, rt := mobileTestRuntime(t, factory)
	sess := mobileSpawnedSession(t, st, rt)

	kill, err := rt.KillSession(ctx, protocol.SessionsKillParams{SessionID: sess.ID})
	if err != nil {
		t.Fatalf("kill: %v", err)
	}
	if !kill.OK || !kill.WasRunning || kill.PID != 4321 || kill.TerminatedAt == 0 {
		t.Fatalf("first kill must report the terminated process: %+v", kill)
	}

	// The pump owns the process_exit journal write; it must land without the
	// session row or the rest of the journal disappearing.
	mobileWaitFor(t, 2*time.Second, func() bool {
		events, err := st.JournalSince(ctx, sess.ID, 0, 100)
		if err != nil {
			return false
		}
		for _, ev := range events {
			if ev.EventType == "process_exit" {
				return true
			}
		}
		return false
	}, "process_exit journal event")
	if _, err := st.GetSession(ctx, sess.ID); err != nil {
		t.Fatalf("session row must survive kill: %v", err)
	}

	again, err := rt.KillSession(ctx, protocol.SessionsKillParams{SessionID: sess.ID})
	if err != nil {
		t.Fatalf("second kill: %v", err)
	}
	if !again.OK || again.WasRunning {
		t.Fatalf("second kill must be an idempotent no-op: %+v", again)
	}

	dbg, err := rt.DebugSession(ctx, protocol.SessionsDebugParams{SessionID: sess.ID})
	if err != nil {
		t.Fatalf("debug after kill: %v", err)
	}
	if dbg.Running || dbg.ProcessState != protocol.SessionProcessStateExited {
		t.Fatalf("killed session must be diagnosable as exited: %+v", dbg)
	}
	// The dead process keeps its last-known agent identity through the
	// lifecycle journal scan.
	if dbg.AgentName != "fake-agent" || dbg.ProtocolVersion != 1 {
		t.Fatalf("exited session must recover agent identity from the journal: %+v", dbg)
	}

	// Negative graceful-close budgets are a contract-level bad_params.
	if _, err := rt.KillSession(ctx, protocol.SessionsKillParams{SessionID: sess.ID, TimeoutMs: -1}); err == nil || !strings.HasPrefix(err.Error(), "bad_params") {
		t.Fatalf("negative timeoutMs must be bad_params, got %v", err)
	}

	if _, err := rt.KillSession(ctx, protocol.SessionsKillParams{SessionID: "missing"}); err == nil || err.Error() != "session_not_found" {
		t.Fatalf("killing a missing session must be session_not_found, got %v", err)
	}
}

func TestMobileDeleteSession(t *testing.T) {
	ctx := context.Background()
	var mu sync.Mutex
	fakes := map[int]*fakeACPCommand{}
	idx := 0
	factory := acp.CommandFactoryFunc(func(ctx context.Context, spec acp.CommandSpec) (acp.Command, error) {
		fake := newFakeACPCommand()
		mu.Lock()
		idx++
		fakes[idx] = fake
		mu.Unlock()
		return fake, nil
	})
	st, rt := mobileTestRuntime(t, factory)
	sess := mobileSpawnedSession(t, st, rt)

	res, err := rt.DeleteSession(ctx, protocol.SessionsDeleteParams{SessionID: sess.ID})
	if err != nil {
		t.Fatalf("delete: %v", err)
	}
	if !res.OK || res.SessionID != sess.ID || res.DeletedAt == 0 {
		t.Fatalf("delete result wrong: %+v", res)
	}
	if _, err := st.GetSession(ctx, sess.ID); err == nil {
		t.Fatal("session row must be gone after delete")
	}
	events, err := st.JournalSince(ctx, sess.ID, 0, 100)
	if err != nil {
		t.Fatalf("journal read after delete: %v", err)
	}
	if len(events) != 0 {
		t.Fatalf("journal rows must be deleted with the session: %d remain", len(events))
	}
	rt.mu.Lock()
	_, stillRegistered := rt.procs[sess.ID]
	rt.mu.Unlock()
	if stillRegistered {
		t.Fatal("process must not linger in the runtime registry after delete")
	}
	mu.Lock()
	fake := fakes[1]
	mu.Unlock()
	select {
	case <-fake.done:
		// Process tree terminated before deletion completed.
	case <-time.After(time.Second):
		t.Fatal("agent process was not terminated by delete")
	}

	if _, err := rt.DeleteSession(ctx, protocol.SessionsDeleteParams{SessionID: sess.ID}); err == nil || err.Error() != "session_not_found" {
		t.Fatalf("deleting twice must be session_not_found, got %v", err)
	}

	// Deleting a session that never started must not fail either.
	fresh := mobileCreateSession(t, st)
	if _, err := rt.DeleteSession(ctx, protocol.SessionsDeleteParams{SessionID: fresh.ID}); err != nil {
		t.Fatalf("delete of never-started session: %v", err)
	}
}

func TestMobileDeleteSessionBlobCleanupConfined(t *testing.T) {
	ctx := context.Background()
	blobRoot := t.TempDir()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	rt := NewRuntime(st, RuntimeOptions{BlobDir: blobRoot, Factory: acp.CommandFactoryFunc(func(ctx context.Context, spec acp.CommandSpec) (acp.Command, error) {
		return newMobileCaptureACP(), nil
	}), AgentLister: mobileFakeLister})
	t.Cleanup(rt.Shutdown)

	// A well-behaved session gets its blob directory removed.
	wsID, err := st.EnsureWorkspace(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	sess, err := st.CreateSession(ctx, store.CreateSessionInput{WorkspaceID: wsID, ProfileID: "fake"})
	if err != nil {
		t.Fatal(err)
	}
	rt.appendEvent(sess.ID, "", "tool_result", map[string]any{"kind": "tool_result", "text": strings.Repeat("z", store.InlinePayloadLimit+100)})
	sessionBlobDir := filepath.Join(blobRoot, sess.ID)
	if _, err := os.Stat(sessionBlobDir); err != nil {
		t.Fatalf("blob dir must exist after spilling: %v", err)
	}
	if _, err := rt.DeleteSession(ctx, protocol.SessionsDeleteParams{SessionID: sess.ID}); err != nil {
		t.Fatalf("delete: %v", err)
	}
	if _, err := os.Stat(sessionBlobDir); !os.IsNotExist(err) {
		t.Fatalf("session blob dir must be removed with the session, stat err=%v", err)
	}

	// A hostile caller-supplied session id must never turn blob cleanup into
	// an arbitrary directory deletion primitive.
	outside := filepath.Join(t.TempDir(), "keep-me")
	if err := os.MkdirAll(outside, 0o700); err != nil {
		t.Fatal(err)
	}
	rel, err := filepath.Rel(blobRoot, outside)
	if err != nil || rel == outside || !strings.HasPrefix(rel, "..") {
		t.Fatalf("test setup: outside dir must be outside blob root (rel=%q)", rel)
	}
	evil, err := st.CreateSession(ctx, store.CreateSessionInput{ID: rel, WorkspaceID: wsID, ProfileID: "fake"})
	if err != nil {
		t.Fatalf("create hostile-id session: %v", err)
	}
	if got := mobileSessionBlobDir(blobRoot, evil.ID); got != "" {
		t.Fatalf("traversal id must be refused by the confinement check, got %q", got)
	}
	if _, err := rt.DeleteSession(ctx, protocol.SessionsDeleteParams{SessionID: evil.ID}); err != nil {
		t.Fatalf("delete hostile-id session: %v", err)
	}
	if _, err := os.Stat(outside); err != nil {
		t.Fatalf("outside directory must survive hostile session deletion: %v", err)
	}
}

func TestMobileCancelApproval(t *testing.T) {
	ctx := context.Background()
	factory := acp.CommandFactoryFunc(func(ctx context.Context, spec acp.CommandSpec) (acp.Command, error) {
		return newFakeACPCommand(), nil
	})
	st, rt := mobileTestRuntime(t, factory)
	sess := mobileCreateSession(t, st)
	if _, err := rt.Prompt(ctx, promptParams{SessionID: sess.ID, Prompt: "hi", CommandID: "cancel-1"}); err != nil {
		t.Fatalf("prompt: %v", err)
	}

	// Wait for the pending approval and read its identifiers from debug.
	var approvalID string
	var rawID json.RawMessage
	mobileWaitFor(t, 2*time.Second, func() bool {
		dbg, err := rt.DebugSession(ctx, protocol.SessionsDebugParams{SessionID: sess.ID})
		if err != nil || len(dbg.PendingApprovals) == 0 {
			return false
		}
		approvalID = dbg.PendingApprovals[0].ApprovalID
		rawID = dbg.PendingApprovals[0].RequestID
		return approvalID != "" && len(rawID) > 0
	}, "pending approval in sessions.debug")

	// Param validation: neither or both identifiers is bad_params.
	if _, err := rt.CancelApproval(ctx, protocol.ApprovalsCancelParams{SessionID: sess.ID}); err == nil || !strings.HasPrefix(err.Error(), "bad_params") {
		t.Fatalf("missing identifiers must be bad_params, got %v", err)
	}
	if _, err := rt.CancelApproval(ctx, protocol.ApprovalsCancelParams{SessionID: sess.ID, ApprovalID: approvalID, RequestID: rawID}); err == nil || !strings.HasPrefix(err.Error(), "bad_params") {
		t.Fatalf("both identifiers must be bad_params, got %v", err)
	}

	if _, err := rt.CancelApproval(ctx, protocol.ApprovalsCancelParams{SessionID: sess.ID, RequestID: rawID}); err == nil || err.Error() != "approval_not_found" {
		t.Fatalf("raw cancel must fail, got %v", err)
	}
	res, err := rt.CancelApproval(ctx, protocol.ApprovalsCancelParams{SessionID: sess.ID, ApprovalID: approvalID, Reason: "user_withdrew"})
	if err != nil {
		t.Fatalf("cancel by approvalId: %v", err)
	}
	if !res.OK || len(res.RequestID) == 0 {
		t.Fatalf("cancel result must echo the request id: %+v", res)
	}
	mobileWaitFor(t, 2*time.Second, func() bool {
		events, err := st.JournalSince(ctx, sess.ID, 0, 200)
		if err != nil {
			return false
		}
		for _, ev := range events {
			if ev.EventType == "permission_cancelled" && strings.Contains(ev.PayloadJSON, "user_withdrew") {
				return true
			}
		}
		return false
	}, "permission_cancelled journal event")

	// Second cancel converges to approval_not_found — the documented
	// idempotent end state shared with approvals.respond and turns.cancel.
	if _, err := rt.CancelApproval(ctx, protocol.ApprovalsCancelParams{SessionID: sess.ID, ApprovalID: approvalID}); err == nil || err.Error() != "approval_not_found" {
		t.Fatalf("second cancel must be approval_not_found, got %v", err)
	}

	// A fresh session spawns a fresh agent process whose permission gate is
	// still armed, letting the approvalId path be exercised end to end.
	sess2 := mobileCreateSession(t, st)
	if _, err := rt.Prompt(ctx, promptParams{SessionID: sess2.ID, Prompt: "again", CommandID: "cancel-2"}); err != nil {
		t.Fatalf("second prompt: %v", err)
	}
	mobileWaitFor(t, 2*time.Second, func() bool {
		dbg, err := rt.DebugSession(ctx, protocol.SessionsDebugParams{SessionID: sess2.ID})
		if err != nil || len(dbg.PendingApprovals) == 0 {
			return false
		}
		approvalID = dbg.PendingApprovals[0].ApprovalID
		return approvalID != ""
	}, "second pending approval")
	res, err = rt.CancelApproval(ctx, protocol.ApprovalsCancelParams{SessionID: sess2.ID, ApprovalID: approvalID})
	if err != nil {
		t.Fatalf("cancel by approvalId: %v", err)
	}
	if !res.OK || res.ApprovalID != approvalID {
		t.Fatalf("cancel result must echo the approval id: %+v", res)
	}

	// Cancelling with no live process is approval_not_found, not a hard error.
	if _, err := rt.KillSession(ctx, protocol.SessionsKillParams{SessionID: sess2.ID}); err != nil {
		t.Fatalf("kill: %v", err)
	}
	if _, err := rt.CancelApproval(ctx, protocol.ApprovalsCancelParams{SessionID: sess2.ID, ApprovalID: approvalID}); err == nil || err.Error() != "approval_not_found" {
		t.Fatalf("cancel after process death must be approval_not_found, got %v", err)
	}
}

// ---------------------------------------------------------------------------
// subagent session paths
// ---------------------------------------------------------------------------

func TestMobileSubagentSessionPaths(t *testing.T) {
	ctx := context.Background()
	_, service, engine := subagentFixture(t)
	rt := service.rt

	sess, err := engine.CreateSession(ctx, "explore", t.TempDir(), "child", "", "")
	if err != nil {
		t.Fatal(err)
	}

	dbg, err := rt.DebugSession(ctx, protocol.SessionsDebugParams{SessionID: sess.ID})
	if err != nil {
		t.Fatalf("subagent debug: %v", err)
	}
	if dbg.Running || dbg.ProcessState != protocol.SessionProcessStateNotStarted || dbg.AgentName != "subagent" {
		t.Fatalf("idle subagent session must be not_started: %+v", dbg)
	}

	// Kill is idempotent for subagent sessions: nothing running is a clean
	// wasRunning=false, never a hard error.
	kill, err := rt.KillSession(ctx, protocol.SessionsKillParams{SessionID: sess.ID})
	if err != nil {
		t.Fatalf("subagent kill: %v", err)
	}
	if !kill.OK || kill.WasRunning {
		t.Fatalf("idle subagent kill must be a no-op: %+v", kill)
	}

	// approvals.cancel on a subagent session without pending approvals
	// converges to approval_not_found.
	if _, err := rt.CancelApproval(ctx, protocol.ApprovalsCancelParams{SessionID: sess.ID, ApprovalID: "subagent-nonexistent"}); err == nil || err.Error() != "approval_not_found" {
		t.Fatalf("subagent cancel without pending approval must be approval_not_found, got %v", err)
	}

	// sessions.update/delete work uniformly for subagent sessions.
	pin := true
	if _, err := rt.UpdateSession(ctx, protocol.SessionsUpdateParams{SessionID: sess.ID, Pinned: &pin}); err != nil {
		t.Fatalf("subagent update: %v", err)
	}
	if _, err := rt.DeleteSession(ctx, protocol.SessionsDeleteParams{SessionID: sess.ID}); err != nil {
		t.Fatalf("subagent delete: %v", err)
	}
}
