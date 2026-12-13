package islo

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"
)

// fakeIslo is an in-memory stand-in for the Islo control plane behind
// `islo api`. It mirrors the behaviour observed against the real API: create
// returns a run id and starts no turn; messages returns 202 with the user
// item; the manager message is working, then terminal; manager-turn/stop
// turns a working turn into cancelled. It only exercises the bridge's logic —
// it proves nothing about the real service.
type fakeIslo struct {
	mu sync.Mutex

	runs    map[string]*fakeRun
	nextRun int
	// factories overrides the GET /factories document.
	factories string

	// workingPolls is how many conversation reads a turn stays working.
	workingPolls int
	// reply, replyStatus and userError shape the next manager message.
	reply       string
	replyStatus string
	userError   string
	// needsInput leaves the composer awaiting an answer after the reply.
	needsInput bool
	// neverStarts accepts a message without starting a manager turn.
	neverStarts bool
	// fail maps a path fragment to the error that call returns.
	fail map[string]error
	// stopErr makes manager-turn/stop fail; stopIgnored leaves the turn
	// working after a successful stop.
	stopErr     error
	stopIgnored bool

	shareErr     error
	shareCount   int
	deletedShare []string

	// seenKeys / keyItem emulate server idempotency: a repeated
	// idempotency_key returns the original user item and adds nothing.
	seenKeys map[string]bool
	keyItem  map[string]string

	calls []fakeCall
}

type fakeCall struct {
	Method string
	Path   string
	Body   map[string]any
}

type fakeRun struct {
	id               string
	items            []map[string]any
	working          bool
	workingPollsLeft int
	needsInput       bool
}

func newFakeIslo() *fakeIslo {
	return &fakeIslo{
		runs: map[string]*fakeRun{}, workingPolls: 2, replyStatus: "succeeded",
		fail: map[string]error{}, seenKeys: map[string]bool{}, keyItem: map[string]string{},
	}
}

func (f *fakeIslo) Call(ctx context.Context, method, path string, body []byte) (int, []byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	// The real CLI adapter appends the query workaround; the fake sees the
	// logical path the bridge asked for.
	path = strings.TrimSuffix(path, queryWorkaround)
	call := fakeCall{Method: method, Path: path}
	if len(body) > 0 {
		_ = json.Unmarshal(body, &call.Body)
	}
	f.calls = append(f.calls, call)
	for fragment, err := range f.fail {
		if strings.Contains(path, fragment) {
			return 0, nil, err
		}
	}
	switch {
	case method == "GET" && path == "/factories":
		if f.factories != "" {
			return 200, []byte(f.factories), nil
		}
		return 200, []byte(`[{"key":"fac","id":"11111111-1111-4111-8111-111111111111"}]`), nil
	case method == "POST" && strings.HasSuffix(path, "/agent-chats"):
		f.nextRun++
		run := &fakeRun{id: fmt.Sprintf("0000000%d-0000-4000-8000-000000000000", f.nextRun)}
		f.runs[run.id] = run
		return 201, []byte(fmt.Sprintf(`{"line_run_id":%q}`, run.id)), nil
	case method == "POST" && strings.HasSuffix(path, "/messages"):
		run := f.runByPath(path)
		if run == nil {
			return notFound()
		}
		key, _ := call.Body["idempotency_key"].(string)
		if f.seenKeys[key] {
			return 202, []byte(fmt.Sprintf(`{"message":{"id":%q}}`, f.keyItem[key])), nil
		}
		id := fmt.Sprintf("1000000%d-0000-4000-8000-000000000000", len(run.items)+1)
		text, _ := call.Body["text"].(string)
		run.items = append(run.items, map[string]any{"kind": "user_message", "id": id, "text": text})
		f.seenKeys[key], f.keyItem[key] = true, id
		run.working, run.workingPollsLeft = !f.neverStarts, f.workingPolls
		return 202, []byte(fmt.Sprintf(`{"message":{"id":%q}}`, id)), nil
	case method == "GET" && strings.HasSuffix(path, "/conversation"):
		run := f.runByPath(path)
		if run == nil {
			return notFound()
		}
		if run.working && run.workingPollsLeft <= 0 {
			f.settle(run)
		} else if run.working {
			run.workingPollsLeft--
		}
		state := "idle"
		if run.working {
			state = "working"
		} else if run.needsInput {
			state = "awaiting_answer"
		}
		items := make([]map[string]any, 0, len(run.items))
		for _, it := range run.items {
			copied := map[string]any{}
			for k, v := range it {
				copied[k] = v
			}
			items = append(items, copied)
		}
		doc, _ := json.Marshal(map[string]any{"items": items, "composer": map[string]any{"state": state}, "manager_running": run.working, "needs_user_input": run.needsInput})
		return 200, doc, nil
	case method == "POST" && strings.HasSuffix(path, "/manager-turn/stop"):
		if f.stopErr != nil {
			return 0, nil, f.stopErr
		}
		if run := f.runByPath(path); run != nil && run.working && !f.stopIgnored {
			run.working = false
			run.items = append(run.items, map[string]any{"kind": "manager_message", "id": "20000000-0000-4000-8000-000000000001", "status": "cancelled", "display_text": nil})
		}
		return 200, []byte(`{}`), nil
	}
	return notFound()
}

// CreateShare implements WorkspaceShareFactory without network access. The
// URL is synthetic; the bridge's MCP server itself is tested separately.
func (f *fakeIslo) CreateShare(_ context.Context, sandbox string, port, ttlSeconds int) (*WorkspaceShare, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.shareErr != nil {
		return nil, f.shareErr
	}
	f.shareCount++
	id := fmt.Sprintf("share-%d", f.shareCount)
	return &WorkspaceShare{
		ID: id, URL: "https://share.example.test/" + id,
		ExpiresAt: time.Now().Add(time.Duration(ttlSeconds) * time.Second).Unix(),
	}, nil
}

func (f *fakeIslo) DeleteShare(_ context.Context, sandbox, shareID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deletedShare = append(f.deletedShare, sandbox+"/"+shareID)
	return nil
}

// settle ends the working turn with the configured reply.
func (f *fakeIslo) settle(run *fakeRun) {
	run.working, run.needsInput = false, f.needsInput
	msg := map[string]any{"kind": "manager_message", "id": "20000000-0000-4000-8000-000000000001", "status": f.replyStatus, "display_text": nil}
	if f.replyStatus == "succeeded" {
		msg["display_text"] = f.reply
	}
	if f.userError != "" {
		msg["user_error"] = f.userError
	}
	run.items = append(run.items, msg)
}

func notFound() (int, []byte, error) {
	return 0, nil, &APIError{Kind: ErrKindNotFound, Status: 404, Code: "RESOURCE_NOT_FOUND"}
}

func (f *fakeIslo) runByPath(path string) *fakeRun {
	for id, run := range f.runs {
		if strings.Contains(path, "/"+id+"/") {
			return run
		}
	}
	return nil
}

func (f *fakeIslo) callCount(method, fragment string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		if c.Method == method && strings.Contains(c.Path, fragment) {
			n++
		}
	}
	return n
}

// bodyOf returns the body of the nth call matching method and fragment.
func (f *fakeIslo) bodyOf(method, fragment string, nth int) map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	i := 0
	for _, c := range f.calls {
		if c.Method == method && strings.Contains(c.Path, fragment) {
			if i == nth {
				return c.Body
			}
			i++
		}
	}
	return nil
}

func (f *fakeIslo) pathsOf(fragment string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []string{}
	for _, c := range f.calls {
		if strings.Contains(c.Path, fragment) {
			out = append(out, c.Path)
		}
	}
	return out
}

func (f *fakeIslo) runIDs() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []string{}
	for id := range f.runs {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}
