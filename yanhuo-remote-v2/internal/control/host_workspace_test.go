package control

import (
	"context"
	"crypto/rsa"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

type fakeHostJournalEvent struct {
	seq  int
	data string
}

type fakeHostChatSession struct {
	id               string
	epoch            string
	scopeID          string
	harness          string
	harnessSessionID string
	agentConfigID    string
	live             bool
	status           string
	closedAt         int64
	seq              int
	events           []fakeHostJournalEvent
	subscribers      map[chan string]bool
	currentTurnID    string
	pendingApprovals map[string]string
	pendingTurns     map[string]bool
}

type fakeHostWorkspaceService struct {
	mu                       sync.Mutex
	workspace                hostWorkspaceInfo
	sessions                 map[string]*fakeHostChatSession
	nextSession              int
	nextPrompt               int
	createInputs             []map[string]any
	promptInputs             []map[string]any
	approvalInputs           []map[string]any
	approvalDecisionOverride map[string]any
	cancelInputs             []map[string]any
	removeQueuedInputs       []map[string]any
	listInputs               []map[string]any
	httpPaths                []string
	httpMethods              []string
	httpBatches              []string
	streamQueries            []string
	streamAttempts           int
	closeFirstStream         bool
	closeAllStreams          bool
	firstStreamCloseSent     bool
	hideGetSession           bool
	hiddenJournalClientIDs   map[string]bool
	queuePrompts             bool
	launchDeadSessions       bool
	failNextCancels          int
	emitUsage                bool
	updates                  chan struct{}
	workspaceRequestCount    int
	commandResults           map[string]any
	agentConfigs             []map[string]any
}

type fakeHostTRPCError struct {
	status      int
	code        string
	jsonrpcCode int
	message     string
}

func newFakeHostWorkspaceService() *fakeHostWorkspaceService {
	return &fakeHostWorkspaceService{
		workspace: hostWorkspaceInfo{
			ID:             "ws-1",
			ProjectID:      "project-1",
			WorktreePath:   "C:\\work\\project",
			WorktreeExists: true,
		},
		sessions:               map[string]*fakeHostChatSession{},
		updates:                make(chan struct{}, 100),
		commandResults:         map[string]any{},
		hiddenJournalClientIDs: map[string]bool{},
	}
}

func (f *fakeHostWorkspaceService) notifyLocked() {
	select {
	case f.updates <- struct{}{}:
	default:
	}
}

func (f *fakeHostWorkspaceService) waitFor(t *testing.T, timeout time.Duration, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		f.mu.Lock()
		ok := condition()
		f.mu.Unlock()
		if ok {
			return
		}
		select {
		case <-f.updates:
		case <-time.After(20 * time.Millisecond):
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}

func fakeEventEnvelope(sessionID, epoch string, seq int, event map[string]any) string {
	envelope := map[string]any{
		"v":         1,
		"sessionId": sessionID,
		"cursor":    map[string]any{"epoch": epoch, "seq": seq},
		"ts":        float64(time.Now().UnixMilli()),
		"event":     event,
	}
	data, _ := json.Marshal(envelope)
	return string(data)
}

func (f *fakeHostWorkspaceService) appendEventLocked(session *fakeHostChatSession, event map[string]any) {
	session.seq++
	data := fakeEventEnvelope(session.id, session.epoch, session.seq, event)
	session.events = append(session.events, fakeHostJournalEvent{seq: session.seq, data: data})
	for subscriber := range session.subscribers {
		select {
		case subscriber <- data:
		default:
		}
	}
	f.notifyLocked()
}

func (f *fakeHostWorkspaceService) appendTurnLocked(session *fakeHostChatSession, turnID, status string, turnError *hostChatTurnError) {
	turn := map[string]any{
		"id":          turnID,
		"status":      status,
		"startedAtMs": float64(1000),
	}
	if hostChatTerminalStatus(status) {
		turn["completedAtMs"] = float64(2000)
		// When enabled, report realistic per-turn usage exactly the way host
		// chat-v3 turn events carry it. Tests use this to prove usage flows
		// from genuine host events into the durable record — never fabricated.
		if f.emitUsage {
			turn["usage"] = map[string]any{
				"inputTokens":       float64(1234),
				"cachedInputTokens": float64(200),
				"outputTokens":      float64(56),
				"costUsd":           float64(0.0123),
				"granularity":       "turn",
			}
		}
	}
	if turnError != nil {
		turn["error"] = map[string]any{"message": turnError.Message, "kind": turnError.Kind}
	}
	f.appendEventLocked(session, map[string]any{"type": "turn", "turn": turn})
}

func (f *fakeHostWorkspaceService) completeTurnLocked(session *fakeHostChatSession, turnID, text string) {
	if turnID == "" || !session.pendingTurns[turnID] {
		return
	}
	delete(session.pendingTurns, turnID)
	itemID := "agent-" + turnID
	f.appendEventLocked(session, map[string]any{
		"type":   "item",
		"turnId": turnID,
		"item": map[string]any{
			"id":            itemID,
			"kind":          "agent_message",
			"text":          text,
			"startedAtMs":   float64(1100),
			"completedAtMs": float64(1900),
		},
	})
	f.appendTurnLocked(session, turnID, "completed", nil)
}

func (f *fakeHostWorkspaceService) killSession(sessionID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	session := f.sessions[sessionID]
	if session == nil {
		return
	}
	session.live = false
	session.status = "dead"
	f.appendEventLocked(session, map[string]any{"type": "session", "session": map[string]any{"status": "dead"}})
}

func (f *fakeHostWorkspaceService) markQueuedPromptInFlight(sessionID, itemID, clientID, turnID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	session := f.sessions[sessionID]
	if session == nil {
		return
	}
	f.appendEventLocked(session, map[string]any{
		"type":   "item",
		"turnId": turnID,
		"item": map[string]any{
			"id":          itemID,
			"kind":        "user_message",
			"clientId":    clientID,
			"startedAtMs": float64(1050),
		},
	})
}

func (f *fakeHostWorkspaceService) startQueuedPrompt(sessionID, itemID, clientID, turnID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	session := f.sessions[sessionID]
	if session == nil {
		return
	}
	session.currentTurnID = turnID
	session.pendingTurns[turnID] = true
	f.appendTurnLocked(session, turnID, "running", nil)
	f.appendEventLocked(session, map[string]any{
		"type":   "item",
		"turnId": turnID,
		"item": map[string]any{
			"id":          itemID,
			"kind":        "user_message",
			"clientId":    clientID,
			"startedAtMs": float64(1050),
		},
	})
}

func (f *fakeHostWorkspaceService) promoteQueuedPrompt(sessionID, itemID, clientID, turnID, answer string) {
	f.startQueuedPrompt(sessionID, itemID, clientID, turnID)
	f.mu.Lock()
	defer f.mu.Unlock()
	if session := f.sessions[sessionID]; session != nil {
		f.completeTurnLocked(session, turnID, answer)
	}
}

func (f *fakeHostWorkspaceService) startAgentMessage(sessionID, turnID, text string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	session := f.sessions[sessionID]
	if session == nil {
		return ""
	}
	itemID := "agent-open-" + turnID
	f.appendEventLocked(session, map[string]any{
		"type":   "item",
		"turnId": turnID,
		"item": map[string]any{
			"id":          itemID,
			"kind":        "agent_message",
			"text":        text,
			"startedAtMs": float64(1100),
		},
	})
	return itemID
}

func (f *fakeHostWorkspaceService) appendAgentDelta(sessionID, itemID, text string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	session := f.sessions[sessionID]
	if session == nil {
		return
	}
	data, _ := json.Marshal(map[string]any{
		"v": 1, "sessionId": sessionID, "ts": float64(time.Now().UnixMilli()),
		"delta": map[string]any{"type": "text", "itemId": itemID, "append": text},
	})
	for subscriber := range session.subscribers {
		select {
		case subscriber <- string(data):
		default:
		}
	}
	f.notifyLocked()
}

func (f *fakeHostWorkspaceService) completePendingTurns(text string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, session := range f.sessions {
		for turnID := range session.pendingTurns {
			f.completeTurnLocked(session, turnID, text)
		}
	}
}

func (f *fakeHostWorkspaceService) setLive(sessionID string, live bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if session := f.sessions[sessionID]; session != nil {
		session.live = live
	}
	f.notifyLocked()
}

func (f *fakeHostWorkspaceService) setStatus(sessionID, status string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if session := f.sessions[sessionID]; session != nil {
		session.status = status
	}
	f.notifyLocked()
}

func (f *fakeHostWorkspaceService) hideJournalClientID(clientID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.hiddenJournalClientIDs[clientID] = true
}
func (f *fakeHostWorkspaceService) counts() (creates, prompts, approvals, cancels, streams int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.createInputs), len(f.promptInputs), len(f.approvalInputs), len(f.cancelInputs), f.streamAttempts
}

func (f *fakeHostWorkspaceService) createInput(index int) map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	if index < 0 || index >= len(f.createInputs) {
		return nil
	}
	copy := map[string]any{}
	for key, value := range f.createInputs[index] {
		copy[key] = value
	}
	return copy
}

func (f *fakeHostWorkspaceService) promptInput(index int) map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	if index < 0 || index >= len(f.promptInputs) {
		return nil
	}
	copy := map[string]any{}
	for key, value := range f.promptInputs[index] {
		copy[key] = value
	}
	return copy
}

func (f *fakeHostWorkspaceService) approvalInput(index int) map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	if index < 0 || index >= len(f.approvalInputs) {
		return nil
	}
	copy := map[string]any{}
	for key, value := range f.approvalInputs[index] {
		copy[key] = value
	}
	return copy
}

func (f *fakeHostWorkspaceService) cancelInput(index int) map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	if index < 0 || index >= len(f.cancelInputs) {
		return nil
	}
	copy := map[string]any{}
	for key, value := range f.cancelInputs[index] {
		copy[key] = value
	}
	return copy
}

// decodeFakeTRPCInput mirrors the real host dialects strictly: the chat-v3
// runtime router is plain JSON (input is the batch entry itself), while the
// main host router uses superjson (input lives in the entry's json key). A
// client speaking the wrong dialect must produce garbage input here exactly
// as it would on the real host, so the tests catch the mismatch.
func decodeFakeTRPCInput(body []byte, chatV3 bool) map[string]any {
	if len(body) == 0 {
		return map[string]any{}
	}
	if chatV3 {
		var indexed map[string]json.RawMessage
		if err := json.Unmarshal(body, &indexed); err == nil {
			var input map[string]any
			if raw := indexed["0"]; len(raw) > 0 && json.Unmarshal(raw, &input) == nil && input != nil {
				return input
			}
		}
		return map[string]any{}
	}
	var indexed map[string]struct {
		JSON json.RawMessage `json:"json"`
	}
	if err := json.Unmarshal(body, &indexed); err == nil && len(indexed) > 0 {
		var input map[string]any
		if json.Unmarshal(indexed["0"].JSON, &input) == nil && input != nil {
			return input
		}
	}
	return map[string]any{}
}

func writeFakeHostHTTPResponse(ctx context.Context, conn *websocket.Conn, status int, value any, chatV3 bool) error {
	data := any(value)
	if !chatV3 {
		data = map[string]any{"json": value}
	}
	payload, err := json.Marshal([]any{map[string]any{"result": map[string]any{"data": data}}})
	if err != nil {
		return err
	}
	if err := conn.Write(ctx, websocket.MessageText, []byte(fmt.Sprintf(`{"type":"http:response","status":%d,"headers":{"content-type":"application/json"}}`, status))); err != nil {
		return err
	}
	if err := conn.Write(ctx, websocket.MessageBinary, payload); err != nil {
		return err
	}
	return conn.Write(ctx, websocket.MessageText, []byte(`{"type":"http:end"}`))
}

func writeFakeHostTRPCError(ctx context.Context, conn *websocket.Conn, failure fakeHostTRPCError, chatV3 bool) error {
	errorBody := map[string]any{
		"message": failure.message,
		"code":    failure.jsonrpcCode,
		"data":    map[string]any{"code": failure.code, "httpStatus": failure.status},
	}
	errorValue := any(errorBody)
	if !chatV3 {
		errorValue = map[string]any{"json": errorBody}
	}
	payload, err := json.Marshal([]any{map[string]any{"error": errorValue}})
	if err != nil {
		return err
	}
	if err := conn.Write(ctx, websocket.MessageText, []byte(fmt.Sprintf(`{"type":"http:response","status":%d,"headers":{"content-type":"application/json"}}`, failure.status))); err != nil {
		return err
	}
	if err := conn.Write(ctx, websocket.MessageBinary, payload); err != nil {
		return err
	}
	return conn.Write(ctx, websocket.MessageText, []byte(`{"type":"http:end"}`))
}

func fakeSessionRow(session *fakeHostChatSession) map[string]any {
	return map[string]any{
		"sessionId":        session.id,
		"scopeId":          session.scopeID,
		"harness":          session.harness,
		"harnessSessionId": session.harnessSessionID,
		"agentConfigId":    session.agentConfigID,
		"epoch":            session.epoch,
		"status":           session.status,
		"title":            "fake host chat",
		"closedAt":         session.closedAt,
		"closedByUser":     false,
	}
}

func (f *fakeHostWorkspaceService) handleCreateSessionLocked(input map[string]any) map[string]any {
	f.createInputs = append(f.createInputs, input)
	f.nextSession++
	sessionID := fmt.Sprintf("chat-%d", f.nextSession)
	epoch := fmt.Sprintf("epoch-%d", f.nextSession)
	harnessSessionID := ""
	replacesSessionID := ""
	if resume, ok := input["resume"].(map[string]any); ok {
		harnessSessionID, _ = resume["harnessSessionId"].(string)
		replacesSessionID, _ = resume["replacesSessionId"].(string)
	}
	if harnessSessionID == "" {
		harnessSessionID = fmt.Sprintf("harness-session-%d", f.nextSession)
	}
	if replaced := f.sessions[replacesSessionID]; replaced != nil {
		replaced.live = false
	}
	agentConfigID, _ := input["agentConfigId"].(string)
	harness, _ := input["harness"].(string)
	scopeID, _ := input["workspaceId"].(string)
	session := &fakeHostChatSession{
		id:               sessionID,
		epoch:            epoch,
		scopeID:          scopeID,
		harness:          harness,
		harnessSessionID: harnessSessionID,
		agentConfigID:    agentConfigID,
		live:             true,
		status:           "idle",
		subscribers:      map[chan string]bool{},
		pendingApprovals: map[string]string{},
		pendingTurns:     map[string]bool{},
	}
	if f.launchDeadSessions {
		session.live = false
		session.status = "dead"
	}
	f.sessions[sessionID] = session
	f.notifyLocked()
	return map[string]any{"sessionId": sessionID, "epoch": epoch}
}

func promptText(input map[string]any) string {
	content, _ := input["content"].([]any)
	for _, partValue := range content {
		part, _ := partValue.(map[string]any)
		if part["type"] == "text" {
			text, _ := part["text"].(string)
			return text
		}
	}
	return ""
}

func (f *fakeHostWorkspaceService) handlePromptLocked(input map[string]any) map[string]any {
	f.promptInputs = append(f.promptInputs, input)
	f.nextPrompt++
	sessionID, _ := input["sessionId"].(string)
	session := f.sessions[sessionID]
	itemID := fmt.Sprintf("prompt-item-%d", f.nextPrompt)
	if session == nil {
		return map[string]any{"itemId": itemID, "queued": false}
	}
	turnID := fmt.Sprintf("host-turn-%d", f.nextPrompt)
	placeholderTurnID := fmt.Sprintf("pending-turn-%d", f.nextPrompt)
	started := float64(1000 + f.nextPrompt)
	if f.queuePrompts {
		f.appendEventLocked(session, map[string]any{
			"type":   "item",
			"turnId": placeholderTurnID,
			"item": map[string]any{
				"id":          itemID,
				"kind":        "user_message",
				"clientId":    input["clientId"],
				"content":     input["content"],
				"queued":      true,
				"startedAtMs": started,
			},
		})
		return map[string]any{"itemId": itemID, "queued": true}
	}
	session.currentTurnID = turnID
	session.pendingTurns[turnID] = true
	f.appendEventLocked(session, map[string]any{
		"type":   "item",
		"turnId": placeholderTurnID,
		"item": map[string]any{
			"id":          itemID,
			"kind":        "user_message",
			"clientId":    input["clientId"],
			"content":     input["content"],
			"startedAtMs": started,
		},
	})
	f.appendTurnLocked(session, turnID, "running", nil)
	f.appendEventLocked(session, map[string]any{
		"type":   "item",
		"turnId": turnID,
		"item": map[string]any{
			"id":          itemID,
			"kind":        "user_message",
			"clientId":    input["clientId"],
			"content":     input["content"],
			"startedAtMs": started + 1,
		},
	})
	text := promptText(input)
	if strings.Contains(text, "approval-needed") {
		approvalID := "approval-" + turnID
		session.pendingApprovals[approvalID] = turnID
		f.appendEventLocked(session, map[string]any{
			"type":   "item",
			"turnId": turnID,
			"item": map[string]any{
				"id":          approvalID,
				"kind":        "approval_request",
				"title":       "Approve dangerous command?",
				"status":      "pending",
				"startedAtMs": started + 1,
			},
		})
	} else if !strings.Contains(text, "wait-for-completion") {
		f.completeTurnLocked(session, turnID, "host answer: "+text)
	}
	return map[string]any{"itemId": itemID, "queued": false}
}

func (f *fakeHostWorkspaceService) handleTRPC(procedure string, input map[string]any) any {
	f.mu.Lock()
	defer f.mu.Unlock()
	commandID, _ := input["commandId"].(string)
	commandKey := procedure + ":" + commandID
	if commandID != "" {
		if cached, ok := f.commandResults[commandKey]; ok {
			f.notifyLocked()
			return cached
		}
	}
	result := f.handleTRPCLocked(procedure, input)
	if commandID != "" {
		switch result.(type) {
		case fakeHostTRPCError, *fakeHostTRPCError:
		default:
			f.commandResults[commandKey] = result
		}
	}
	return result
}

func (f *fakeHostWorkspaceService) handleTRPCLocked(procedure string, input map[string]any) any {
	switch procedure {
	case "settings.agentConfigs.list":
		if f.agentConfigs != nil {
			return f.agentConfigs
		}
		return []map[string]any{{
			"id": "config-yanhuo", "presetId": "yanhuo-coder", "iconId": nil, "label": "Yanhuo Coder",
			"command": "yanhuo-coder-acp", "args": []string{}, "promptTransport": "stdin",
			"promptArgs": []string{}, "resumeArgs": []string{}, "forkArgs": []string{}, "env": map[string]any{}, "order": 0,
		}}
	case "agents.models":
		return map[string]any{
			"models": []map[string]any{{
				"id": "test-model", "label": "Test Model",
				"efforts":       []map[string]any{{"id": "low", "label": "Low"}, {"id": "medium", "label": "Medium"}},
				"defaultEffort": map[string]any{"id": "medium", "label": "Medium"},
			}},
			"availability":  "reported",
			"defaultModel":  map[string]any{"id": "test-model", "label": "Test Model"},
			"efforts":       []map[string]any{{"id": "low", "label": "Low"}, {"id": "medium", "label": "Medium"}},
			"defaultEffort": map[string]any{"id": "medium", "label": "Medium"},
		}
	case "workspace.get":
		f.workspaceRequestCount++
		workspace := f.workspace
		f.notifyLocked()
		return workspace
	case "workspace.list":
		return []hostWorkspaceInfo{f.workspace}
	case "createSession":
		return f.handleCreateSessionLocked(input)
	case "getSession":
		sessionID, _ := input["sessionId"].(string)
		session := f.sessions[sessionID]
		if f.hideGetSession {
			session = nil
		}
		if session == nil {
			return map[string]any{"live": false, "session": nil, "cursor": nil}
		}
		return map[string]any{
			"live":    session.live,
			"session": fakeSessionRow(session),
			"cursor":  map[string]any{"epoch": session.epoch, "seq": session.seq},
		}
	case "listSessions":
		f.listInputs = append(f.listInputs, input)
		rows := []map[string]any{}
		for _, session := range f.sessions {
			row := fakeSessionRow(session)
			row["live"] = session.live
			row["terminalId"] = nil
			rows = append(rows, row)
		}
		return rows
	case "prompt":
		return f.handlePromptLocked(input)
	case "respondToApproval":
		f.approvalInputs = append(f.approvalInputs, input)
		sessionID, _ := input["sessionId"].(string)
		approvalID, _ := input["approvalId"].(string)
		session := f.sessions[sessionID]
		if session != nil {
			turnID, pending := session.pendingApprovals[approvalID]
			if pending {
				// The host arbiter: a response for an approval that is no
				// longer pending is dropped silently, so a second client can
				// never make the same approval execute twice.
				decision, _ := input["decision"].(map[string]any)
				if f.approvalDecisionOverride != nil {
					decision = f.approvalDecisionOverride
				}
				f.appendEventLocked(session, map[string]any{
					"type":   "item",
					"turnId": turnID,
					"item": map[string]any{
						"id":            approvalID,
						"kind":          "approval_request",
						"title":         "Approve dangerous command?",
						"status":        "answered",
						"decision":      decision,
						"startedAtMs":   float64(1200),
						"completedAtMs": float64(1300),
					},
				})
				delete(session.pendingApprovals, approvalID)
				f.completeTurnLocked(session, turnID, "approval rejected; host completed")
			}
		}
		f.notifyLocked()
		return map[string]any{}
	case "removeQueuedPrompt":
		f.removeQueuedInputs = append(f.removeQueuedInputs, input)
		sessionID, _ := input["sessionId"].(string)
		itemID, _ := input["itemId"].(string)
		if session := f.sessions[sessionID]; session != nil {
			for index := len(session.events) - 1; index >= 0; index-- {
				var envelope hostChatEnvelope
				if json.Unmarshal([]byte(session.events[index].data), &envelope) != nil || len(envelope.Event) == 0 {
					continue
				}
				var event hostChatDurableEvent
				if json.Unmarshal(envelope.Event, &event) != nil || event.Type != "item" {
					continue
				}
				var item map[string]any
				if json.Unmarshal(event.Item, &item) != nil || item["id"] != itemID {
					continue
				}
				if item["queued"] != true {
					return fakeHostTRPCError{status: http.StatusNotFound, code: "NOT_FOUND", jsonrpcCode: -32004, message: fmt.Sprintf("prompt %s is not queued", itemID)}
				}
				delete(item, "queued")
				item["discarded"] = true
				f.appendEventLocked(session, map[string]any{"type": "item", "turnId": event.TurnID, "item": item})
				return map[string]any{}
			}
		}
		return fakeHostTRPCError{status: http.StatusNotFound, code: "NOT_FOUND", jsonrpcCode: -32004, message: fmt.Sprintf("prompt %s is not queued", itemID)}
	case "cancelTurn":
		f.cancelInputs = append(f.cancelInputs, input)
		if f.failNextCancels > 0 {
			f.failNextCancels--
			f.notifyLocked()
			return fakeHostTRPCError{status: http.StatusBadGateway, code: "INTERNAL_SERVER_ERROR", jsonrpcCode: -32603, message: "injected cancel failure"}
		}
		sessionID, _ := input["sessionId"].(string)
		turnID, _ := input["turnId"].(string)
		if session := f.sessions[sessionID]; session != nil {
			delete(session.pendingTurns, turnID)
			f.appendTurnLocked(session, turnID, "interrupted", nil)
		}
		return map[string]any{}
	case "closeSession":
		sessionID, _ := input["sessionId"].(string)
		if session := f.sessions[sessionID]; session != nil {
			session.live = false
			session.closedAt = time.Now().UnixMilli()
		}
		return map[string]any{}
	case "getItems":
		sessionID, _ := input["sessionId"].(string)
		limit := 100
		if rawLimit, ok := input["limit"].(float64); ok && rawLimit > 0 {
			limit = int(rawLimit)
		}
		beforeSeq := 0
		if before, ok := input["before"].(map[string]any); ok {
			if rawSeq, ok := before["seq"].(float64); ok {
				beforeSeq = int(rawSeq)
			}
		}
		events := []fakeHostJournalEvent{}
		if session := f.sessions[sessionID]; session != nil {
			for _, event := range session.events {
				if beforeSeq > 0 && event.seq >= beforeSeq {
					continue
				}
				events = append(events, event)
			}
		}
		start := 0
		if len(events) > limit {
			start = len(events) - limit
		}
		page := events[start:]
		envelopes := []any{}
		for _, event := range page {
			var envelope any
			if json.Unmarshal([]byte(event.data), &envelope) != nil {
				continue
			}
			hidden := false
			var decoded struct {
				Event json.RawMessage `json:"event"`
			}
			if json.Unmarshal([]byte(event.data), &decoded) == nil && len(decoded.Event) > 0 {
				var durable struct {
					Item json.RawMessage `json:"item"`
				}
				if json.Unmarshal(decoded.Event, &durable) == nil && len(durable.Item) > 0 {
					var item map[string]any
					if json.Unmarshal(durable.Item, &item) == nil {
						clientID, _ := item["clientId"].(string)
						hidden = f.hiddenJournalClientIDs[clientID]
					}
				}
			}
			if !hidden {
				envelopes = append(envelopes, envelope)
			}
		}
		var nextBefore any
		if start > 0 && len(page) > 0 {
			if session := f.sessions[sessionID]; session != nil {
				nextBefore = map[string]any{"epoch": session.epoch, "seq": page[0].seq}
			}
		}
		return map[string]any{"ok": true, "envelopes": envelopes, "nextBefore": nextBefore}
	default:
		return map[string]any{}
	}
}

func (f *fakeHostWorkspaceService) handleHTTPDial(ctx context.Context, conn *websocket.Conn) {
	defer conn.Close(websocket.StatusNormalClosure, "done")
	_, first, err := conn.Read(ctx)
	if err != nil {
		return
	}
	var request struct {
		Type   string `json:"type"`
		Method string `json:"method"`
		Path   string `json:"path"`
	}
	if json.Unmarshal(first, &request) != nil || request.Type != "http:request" {
		return
	}
	body := []byte{}
	for {
		messageType, chunk, readErr := conn.Read(ctx)
		if readErr != nil {
			return
		}
		if messageType == websocket.MessageBinary {
			body = append(body, chunk...)
			continue
		}
		var frame struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(chunk, &frame) == nil && frame.Type == "http:end" {
			break
		}
	}
	pathOnly, rawQuery, _ := strings.Cut(request.Path, "?")
	procedure := ""
	if strings.HasPrefix(pathOnly, "/chat-v3/trpc/") {
		procedure = strings.TrimPrefix(pathOnly, "/chat-v3/trpc/")
	} else if strings.HasPrefix(pathOnly, "/trpc/") {
		procedure = strings.TrimPrefix(pathOnly, "/trpc/")
	}
	if procedure == "" {
		return
	}
	queryValues, _ := url.ParseQuery(rawQuery)
	f.mu.Lock()
	f.httpPaths = append(f.httpPaths, pathOnly)
	f.httpMethods = append(f.httpMethods, request.Method)
	f.httpBatches = append(f.httpBatches, queryValues.Get("batch"))
	f.mu.Unlock()
	inputBody := body
	if len(inputBody) == 0 && queryValues.Get("input") != "" {
		inputBody = []byte(queryValues.Get("input"))
	}
	chatV3 := strings.HasPrefix(pathOnly, "/chat-v3/")
	result := f.handleTRPC(procedure, decodeFakeTRPCInput(inputBody, chatV3))
	if failure, ok := result.(fakeHostTRPCError); ok {
		_ = writeFakeHostTRPCError(ctx, conn, failure, chatV3)
		return
	}
	_ = writeFakeHostHTTPResponse(ctx, conn, http.StatusOK, result, chatV3)
}

func parseFakeSince(raw string) (epoch string, seq int, ok bool) {
	if raw == "" {
		return "", 0, false
	}
	index := strings.LastIndex(raw, ":")
	if index <= 0 {
		return "", 0, false
	}
	parsed, err := strconv.Atoi(raw[index+1:])
	if err != nil {
		return "", 0, false
	}
	return raw[:index], parsed, true
}

func (f *fakeHostWorkspaceService) handleStreamDial(ctx context.Context, conn *websocket.Conn, path, rawQuery string) {
	defer conn.Close(websocket.StatusNormalClosure, "done")
	parts := strings.Split(path, "/")
	if len(parts) < 5 {
		return
	}
	sessionID := parts[3]
	query, _ := url.ParseQuery(rawQuery)
	f.mu.Lock()
	f.streamAttempts++
	attempt := f.streamAttempts
	f.streamQueries = append(f.streamQueries, rawQuery)
	session := f.sessions[sessionID]
	if session == nil {
		f.mu.Unlock()
		return
	}
	sinceRaw := query.Get("since")
	sinceEpoch, sinceSeq, hasSince := parseFakeSince(sinceRaw)
	replay := []string{}
	reset := ""
	if hasSince && sinceEpoch != session.epoch {
		reset = "epoch_changed"
	} else {
		for _, event := range session.events {
			if !hasSince || event.seq > sinceSeq {
				replay = append(replay, event.data)
			}
		}
	}
	subscriber := make(chan string, 64)
	session.subscribers[subscriber] = true
	closeAfterBootstrap := f.closeAllStreams || (f.closeFirstStream && !f.firstStreamCloseSent)
	if closeAfterBootstrap {
		f.firstStreamCloseSent = true
	}
	f.mu.Unlock()
	defer func() {
		f.mu.Lock()
		if current := f.sessions[sessionID]; current != nil {
			delete(current.subscribers, subscriber)
		}
		f.mu.Unlock()
	}()
	if reset != "" {
		payload, _ := json.Marshal(map[string]any{"v": 1, "sessionId": sessionID, "ts": float64(time.Now().UnixMilli()), "reset": map[string]any{"reason": reset}})
		_ = conn.Write(ctx, websocket.MessageText, payload)
	}
	for _, event := range replay {
		if err := conn.Write(ctx, websocket.MessageText, []byte(event)); err != nil {
			return
		}
	}
	if closeAfterBootstrap {
		return
	}
	_ = attempt
	for {
		select {
		case <-ctx.Done():
			return
		case event := <-subscriber:
			if err := conn.Write(ctx, websocket.MessageText, []byte(event)); err != nil {
				return
			}
		}
	}
}

func startFakeHostWorkspaceService(t *testing.T, ctx context.Context, server *Server, serverURL, hostID, jwt string, fake *fakeHostWorkspaceService) {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(serverURL, "http") + "/v2/control?hostId=" + url.QueryEscape(hostID) + "&token=" + url.QueryEscape(jwt)
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		<-ctx.Done()
		_ = conn.Close(websocket.StatusNormalClosure, "done")
	}()
	go func() {
		for {
			_, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			var message struct {
				Type   string `json:"type"`
				Ticket string `json:"ticket"`
				Kind   string `json:"kind"`
				Path   string `json:"path"`
				Query  string `json:"query"`
			}
			if json.Unmarshal(data, &message) != nil || message.Type != "stream:dial" {
				continue
			}
			go func(ticket, kind, path, query string) {
				dialURL := "ws" + strings.TrimPrefix(serverURL, "http") + "/v2/dial?ticket=" + url.QueryEscape(ticket) + "&hostId=" + url.QueryEscape(hostID) + "&token=" + url.QueryEscape(jwt)
				dial, _, err := websocket.Dial(ctx, dialURL, nil)
				if err != nil {
					return
				}
				switch kind {
				case "http":
					fake.handleHTTPDial(ctx, dial)
				case "ws":
					fake.handleStreamDial(ctx, dial, path, query)
				}
			}(message.Ticket, message.Kind, message.Path, message.Query)
		}
	}()
	deadline := time.Now().Add(5 * time.Second)
	parts := strings.SplitN(hostID, ":", 2)
	for !server.IsRelayHostOnline(parts[0], parts[1]) {
		if time.Now().After(deadline) {
			t.Fatal("fake host never registered")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func writeHostWorkspaceProviders(t *testing.T, target map[string]any) {
	t.Helper()
	writeHostWorkspaceRuntimeConfig(t, "host-workspace", target)
}

func writeHostWorkspaceRuntimeConfig(t *testing.T, runtimeMode string, target map[string]any) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	dir := filepath.Join(home, ".yanhuo")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	providers := map[string]any{
		"defaultRuntime": map[string]any{
			"runtimeMode": runtimeMode,
			"target":      target,
		},
	}
	data, _ := json.Marshal(providers)
	if err := os.WriteFile(filepath.Join(dir, "providers.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

type hostWorkspaceFixture struct {
	server    *Server
	auth      *AuthStore
	key       *rsa.PrivateKey
	fake      *fakeHostWorkspaceService
	userID    string
	orgID     string
	machineID string
	agentID   string
	sessionID string
	channelID string
}

func newHostWorkspaceFixture(t *testing.T, target map[string]any) *hostWorkspaceFixture {
	t.Helper()
	httpServer, control, key, auth, ownerID := relayAccessFixture(t)
	control.relayURL = httpServer.URL
	ctx := context.Background()
	user, err := auth.UserByID(ctx, ownerID)
	if err != nil {
		t.Fatal(err)
	}
	orgs, err := auth.OrganizationsForUser(ctx, user.ID)
	if err != nil || len(orgs) == 0 {
		t.Fatal(err)
	}
	orgID := orgs[0].ID
	machineID := "machine-1"
	if target != nil {
		if configured, _ := target["machineId"].(string); configured != "" {
			machineID = configured
		}
	}
	if _, _, err := auth.EnsureHost(ctx, HostRegistration{OrganizationID: orgID, MachineID: machineID, Name: "Desktop"}, user.ID); err != nil {
		t.Fatal(err)
	}
	hostID := orgID + ":" + machineID
	jwt := mintControlJWT(t, key, "http://control.test", user.ID, []string{orgID})
	fake := newFakeHostWorkspaceService()
	fakeCtx, fakeCancel := context.WithCancel(context.Background())
	t.Cleanup(fakeCancel)
	startFakeHostWorkspaceService(t, fakeCtx, control, httpServer.URL, hostID, jwt, fake)
	if target == nil {
		target = map[string]any{}
	}
	if target["machineId"] == nil {
		target["machineId"] = machineID
	}
	if target["workspaceId"] == nil {
		target["workspaceId"] = "ws-1"
	}
	if target["projectId"] == nil {
		target["projectId"] = "project-1"
	}
	if target["kind"] == nil {
		target["kind"] = "host-workspace"
	}
	writeHostWorkspaceProviders(t, target)
	agents, err := auth.ListAgents(ctx, user.ID, orgID)
	if err != nil || len(agents) == 0 {
		t.Fatal(err)
	}
	agentID, _ := agents[0]["id"].(string)
	opened, err := auth.ensureDirectMessage(ctx, user.ID, agentID)
	if err != nil {
		t.Fatal(err)
	}
	channelID, _ := opened["channelId"].(string)
	return &hostWorkspaceFixture{
		server: control, auth: auth, key: key, fake: fake,
		userID: user.ID, orgID: orgID, machineID: machineID,
		agentID: agentID, sessionID: opened["sessionId"].(string), channelID: channelID,
	}
}

func promptHostWorkspaceTurn(t *testing.T, fixture *hostWorkspaceFixture, promptID, text string) string {
	t.Helper()
	result, err := fixture.server.promptAgentSession(context.Background(), fixture.userID, fixture.sessionID, promptID, text)
	if err != nil {
		t.Fatal(err)
	}
	turnID, _ := result["turnId"].(string)
	if turnID == "" {
		t.Fatal("prompt returned no turnId")
	}
	return turnID
}

func turnExecutionColumns(t *testing.T, server *Server, turnID string) (kind, mode, machineID, workspaceID, channel, executorKind, metadata string) {
	t.Helper()
	err := server.auth.db.QueryRow(`SELECT COALESCE(execution_kind,''),COALESCE(execution_mode,''),COALESCE(execution_machine_id,''),COALESCE(execution_workspace_id,''),COALESCE(execution_channel,''),COALESCE(executor_kind,''),COALESCE(executor_metadata,'') FROM agent_turns WHERE id=?`, turnID).
		Scan(&kind, &mode, &machineID, &workspaceID, &channel, &executorKind, &metadata)
	if err != nil {
		t.Fatal(err)
	}
	return
}

func TestHostChatLaunchPresetIDMatchesHostCustomCommandRules(t *testing.T) {
	cases := []struct {
		preset  string
		command string
		want    string
	}{
		{"yanhuo-coder", "yanhuo-coder-acp", "yanhuo-coder"},
		{"custom-work", "claude", "claude"},
		{"custom-work", `C:\Tools\codex.exe`, "codex"},
		{"custom-work", "vibe-acp", "vibe"},
		{"custom-work", "unknown-agent", "custom-work"},
		{"pi", "omp.exe", "omp"},
	}
	for _, tc := range cases {
		if got := hostChatLaunchPresetID(tc.preset, tc.command); got != tc.want {
			t.Fatalf("hostChatLaunchPresetID(%q,%q)=%q, want %q", tc.preset, tc.command, got, tc.want)
		}
	}
}

func TestResolveBotEnvironmentHostWorkspaceStrict(t *testing.T) {
	validTarget := &botExecutionTarget{Kind: "host-workspace", MachineID: "machine-1", WorkspaceID: "ws-1"}
	env, err := resolveBotEnvironment(botRuntimeConfig{RuntimeMode: "host-workspace", Target: validTarget})
	if err != nil {
		t.Fatal(err)
	}
	if env.Mode != "host-workspace" || env.Target.Harness != defaultHostWorkspaceHarness {
		t.Fatalf("env=%+v target=%+v", env, env.Target)
	}
	for _, tc := range []struct {
		name string
		cfg  botRuntimeConfig
		want string
	}{
		{"missing machine", botRuntimeConfig{RuntimeMode: "host-workspace", Target: &botExecutionTarget{Kind: "host-workspace", WorkspaceID: "ws-1"}}, "machineId"},
		{"missing workspace", botRuntimeConfig{RuntimeMode: "host-workspace", Target: &botExecutionTarget{Kind: "host-workspace", MachineID: "machine-1"}}, "workspaceId"},
		{"missing target", botRuntimeConfig{RuntimeMode: "host-workspace"}, "explicit host-workspace target"},
		{"qualified machine", botRuntimeConfig{RuntimeMode: "host-workspace", Target: &botExecutionTarget{Kind: "host-workspace", MachineID: "org:machine", WorkspaceID: "ws-1"}}, "plain machine id"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := resolveBotEnvironment(tc.cfg)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err=%v, want substring %q", err, tc.want)
			}
		})
	}
}

func TestDecodeHostTRPCResponsePreservesStructuredError(t *testing.T) {
	body := []byte(`[{"error":{"json":{"message":"prompt is not queued","code":-32600,"data":{"code":"BAD_REQUEST","httpStatus":400}}}}]`)
	err := decodeHostTRPCResponse("removeQueuedPrompt", body, nil)
	rpcErr, ok := err.(*hostRPCError)
	if !ok || !strings.Contains(rpcErr.Error(), "BAD_REQUEST: prompt is not queued") {
		t.Fatalf("error=%T %v", err, err)
	}
	plainBody := []byte(`[{"error":{"message":"prompt is not queued","code":-32004,"data":{"code":"NOT_FOUND","httpStatus":404}}}]`)
	err = decodeHostTRPCResponse("removeQueuedPrompt", plainBody, nil)
	rpcErr, ok = err.(*hostRPCError)
	if !ok || !strings.Contains(rpcErr.Error(), "NOT_FOUND: prompt is not queued") {
		t.Fatalf("plain error=%T %v", err, err)
	}
}

func TestSuperJSONDataMatchesSuperjson226Shape(t *testing.T) {
	epoch := time.Unix(0, 0).UTC()
	serialized := superJSONData(map[string]any{
		"a": SuperJSONUndefined{},
		"d": epoch,
		"nested": map[string]any{
			"u":    SuperJSONUndefined{},
			"list": []any{SuperJSONUndefined{}, epoch},
		},
		"n": nil,
	})
	want := map[string]any{
		"json": map[string]any{
			"a": nil,
			"d": "1970-01-01T00:00:00.000Z",
			"nested": map[string]any{
				"u":    nil,
				"list": []any{nil, "1970-01-01T00:00:00.000Z"},
			},
			"n": nil,
		},
		"meta": map[string]any{
			"values": map[string]any{
				"a":             []any{"undefined"},
				"d":             []any{"Date"},
				"nested.u":      []any{"undefined"},
				"nested.list.0": []any{"undefined"},
				"nested.list.1": []any{"Date"},
			},
			"v": float64(1),
		},
	}
	serializedJSON, err := json.Marshal(serialized)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(serializedJSON, &decoded); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(decoded, want) {
		t.Fatalf("serialized=%s", serializedJSON)
	}
}

func TestValidHostApprovalDecisionAcceptsHostFormShapes(t *testing.T) {
	if _, err := validHostApprovalDecision(map[string]any{"type": "form", "values": map[string]any{}}); err != nil {
		t.Fatalf("empty form values must match the host schema: %v", err)
	}
	if _, err := validHostApprovalDecision(map[string]any{"type": "form", "values": map[string]any{"one": "yes", "many": []any{"a", "b"}}}); err != nil {
		t.Fatalf("string form values must match the host schema: %v", err)
	}
	if _, err := validHostApprovalDecision(map[string]any{"type": "form", "values": map[string]any{"bad": 1}}); err == nil {
		t.Fatal("numeric form value was accepted")
	}
	if _, err := validHostApprovalDecision(map[string]any{"type": "form", "values": map[string]any{"bad": []any{"ok", 2}}}); err == nil {
		t.Fatal("mixed form value array was accepted")
	}
}

func TestHostTurnCollectionIgnoresPrePromptDeadReplay(t *testing.T) {
	collection := newHostTurnCollection("prompt-item")
	deadRaw, err := json.Marshal(map[string]any{"status": "dead"})
	if err != nil {
		t.Fatal(err)
	}
	deadEvent, err := json.Marshal(map[string]any{"type": "session", "session": json.RawMessage(deadRaw)})
	if err != nil {
		t.Fatal(err)
	}
	envelopeAt := func(seq int, event json.RawMessage) *hostChatEnvelope {
		return &hostChatEnvelope{V: 1, Cursor: &hostChatCursor{Epoch: "epoch", Seq: seq}, Event: event}
	}
	if err := collection.processEnvelope(envelopeAt(1, deadEvent)); err != nil {
		t.Fatal(err)
	}
	prompt := map[string]any{"id": "prompt-item", "kind": "user_message", "clientId": "client"}
	promptEvent, err := json.Marshal(map[string]any{"type": "item", "turnId": "pending-turn", "item": prompt})
	if err != nil {
		t.Fatal(err)
	}
	if err := collection.processEnvelope(envelopeAt(2, promptEvent)); err != nil {
		t.Fatal(err)
	}
	if err := collection.processEnvelope(envelopeAt(1, deadEvent)); err != nil {
		t.Fatalf("replayed pre-prompt death must stay ignored: %v", err)
	}
	if err := collection.processEnvelope(envelopeAt(3, deadEvent)); err != nil {
		t.Fatalf("post-prompt death error=%v", err)
	}
	if !collection.sessionDied {
		t.Fatal("post-prompt death was not recorded")
	}
}

func TestHostTurnCollectionCompletesWhenPromptIsDiscarded(t *testing.T) {
	collection := newHostTurnCollection("prompt-item")
	envelopeAt := func(seq int, item map[string]any) *hostChatEnvelope {
		event, err := json.Marshal(map[string]any{"type": "item", "turnId": "pending-turn", "item": item})
		if err != nil {
			t.Fatal(err)
		}
		return &hostChatEnvelope{V: 1, Cursor: &hostChatCursor{Epoch: "epoch", Seq: seq}, Event: event}
	}
	queued := map[string]any{"id": "prompt-item", "kind": "user_message", "clientId": "client", "queued": true}
	if err := collection.processEnvelope(envelopeAt(1, queued)); err != nil {
		t.Fatal(err)
	}
	discarded := map[string]any{"id": "prompt-item", "kind": "user_message", "clientId": "client", "discarded": true}
	if err := collection.processEnvelope(envelopeAt(2, discarded)); err != nil {
		t.Fatal(err)
	}
	if !collection.complete() || collection.turnStatus != "interrupted" {
		t.Fatalf("complete=%v status=%q", collection.complete(), collection.turnStatus)
	}
}

func TestHostTurnCollectionIgnoresApprovalsFromOtherTurns(t *testing.T) {
	collection := newHostTurnCollection("prompt-item")
	collection.promptTurnID = "current-turn"
	envelopeAt := func(seq int, turnID, approvalID string) *hostChatEnvelope {
		event, err := json.Marshal(map[string]any{
			"type": "item", "turnId": turnID,
			"item": map[string]any{"id": approvalID, "kind": "approval_request", "status": "pending"},
		})
		if err != nil {
			t.Fatal(err)
		}
		return &hostChatEnvelope{V: 1, Cursor: &hostChatCursor{Epoch: "epoch", Seq: seq}, Event: event}
	}
	if err := collection.processEnvelope(envelopeAt(1, "older-turn", "older-approval")); err != nil {
		t.Fatal(err)
	}
	if err := collection.processEnvelope(envelopeAt(2, "current-turn", "current-approval")); err != nil {
		t.Fatal(err)
	}
	if collection.approvals["older-approval"] != nil || collection.approvals["current-approval"] == nil {
		t.Fatalf("approvals=%v", collection.approvals)
	}
}

func TestHostTurnCollectionNotifiesConfirmedStablePromptTurn(t *testing.T) {
	collection := newHostTurnCollection("prompt-item")
	notified := []string{}
	collection.promptTurnListener = func(turnID string) {
		notified = append(notified, turnID)
	}
	envelopeAt := func(seq int, event map[string]any) *hostChatEnvelope {
		raw, err := json.Marshal(event)
		if err != nil {
			t.Fatal(err)
		}
		return &hostChatEnvelope{V: 1, Cursor: &hostChatCursor{Epoch: "epoch", Seq: seq}, Event: raw}
	}
	item := func() map[string]any {
		return map[string]any{"id": "prompt-item", "kind": "user_message", "clientId": "client"}
	}
	if err := collection.processEnvelope(envelopeAt(1, map[string]any{"type": "item", "turnId": "future-turn", "item": item()})); err != nil {
		t.Fatal(err)
	}
	if err := collection.processEnvelope(envelopeAt(2, map[string]any{"type": "turn", "turn": map[string]any{"id": "future-turn", "status": "running"}})); err != nil {
		t.Fatal(err)
	}
	if err := collection.processEnvelope(envelopeAt(3, map[string]any{"type": "item", "turnId": "future-turn", "item": item()})); err != nil {
		t.Fatal(err)
	}
	if len(notified) != 1 || notified[0] != "future-turn" {
		t.Fatalf("notified=%v", notified)
	}
}

func TestHostWorkspaceTurnExecutesThroughRelayedChatV3(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-1", "hello host")
	waitTurnStatus(t, fixture.server, turnID, "completed")

	var response string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, turnID).Scan(&response); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "host answer: hello host") {
		t.Fatalf("response=%q", response)
	}
	kind, mode, machineID, workspaceID, channel, executorKind, metadataRaw := turnExecutionColumns(t, fixture.server, turnID)
	if kind != "host-workspace" || mode != "host-workspace" || machineID != fixture.machineID || workspaceID != "ws-1" || channel != hostWorkspaceChannel || executorKind != hostWorkspaceChannel {
		t.Fatalf("execution kind=%q mode=%q machine=%q workspace=%q channel=%q executor=%q", kind, mode, machineID, workspaceID, channel, executorKind)
	}
	metadata, ok := decodeHostWorkspaceTurnMetadata(metadataRaw)
	if !ok || metadata.ChatSessionID == "" || metadata.HarnessSessionID == "" || metadata.HostTurnID == "" || metadata.HostPromptItemID == "" {
		t.Fatalf("metadata=%q", metadataRaw)
	}
	create := fixture.fake.createInput(0)
	if create == nil {
		t.Fatal("host createSession was not called")
	}
	if create["workspaceId"] != "ws-1" || create["harness"] != defaultHostWorkspaceHarness || create["modeId"] != hostChatAgentDefaultMode {
		t.Fatalf("create input=%v", create)
	}
	if create["commandId"] == "" {
		t.Fatalf("create input lacks commandId: %v", create)
	}
	if _, exists := create["agentConfigId"]; exists {
		t.Fatalf("empty optional agentConfigId must be omitted, not null: %v", create)
	}
	prompt := fixture.fake.promptInput(0)
	if prompt == nil || prompt["sessionId"] != metadata.ChatSessionID || !strings.HasPrefix(prompt["clientId"].(string), "yanhuo-bot-") {
		t.Fatalf("prompt input=%v metadata=%v", prompt, metadata)
	}
	creates, prompts, _, _, streams := fixture.fake.counts()
	if creates != 1 || prompts != 1 || streams == 0 {
		t.Fatalf("counts creates=%d prompts=%d streams=%d", creates, prompts, streams)
	}
	fixture.fake.mu.Lock()
	firstStreamQuery := ""
	if len(fixture.fake.streamQueries) > 0 {
		firstStreamQuery = fixture.fake.streamQueries[0]
	}
	fixture.fake.mu.Unlock()
	streamQuery, _ := url.ParseQuery(firstStreamQuery)
	if streamQuery.Get("deltas") != "text" || streamQuery.Get("nestedSubagents") != "1" || streamQuery.Get("token") != "" || streamQuery.Get("ticket") != "" {
		t.Fatalf("stream query=%q (relay credentials must be stripped before forwarding to the host)", firstStreamQuery)
	}
	fixture.fake.mu.Lock()
	methods := append([]string(nil), fixture.fake.httpMethods...)
	paths := append([]string(nil), fixture.fake.httpPaths...)
	batches := append([]string(nil), fixture.fake.httpBatches...)
	fixture.fake.mu.Unlock()
	methodByPath := map[string]string{}
	for index, path := range paths {
		methodByPath[path] = methods[index]
	}
	if methodByPath["/trpc/workspace.get"] != http.MethodGet || methodByPath["/chat-v3/trpc/getSession"] != http.MethodGet || methodByPath["/chat-v3/trpc/createSession"] != http.MethodPost || methodByPath["/chat-v3/trpc/prompt"] != http.MethodPost {
		t.Fatalf("tRPC methods by path=%v methods=%v", methodByPath, methods)
	}
	for _, batch := range batches {
		if batch != "1" {
			t.Fatalf("tRPC batch parameters=%v", batches)
		}
	}
}

func TestHostWorkspaceStreamsProgressIntoChannelMessage(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-progress", "wait-for-completion progress")
	fixture.fake.waitFor(t, 2*time.Second, "host prompt", func() bool {
		return len(fixture.fake.promptInputs) == 1
	})
	_, _, _, _, _, _, metadataRaw := turnExecutionColumns(t, fixture.server, turnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(metadataRaw)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("metadata=%q", metadataRaw)
	}
	itemID := fixture.fake.startAgentMessage(metadata.ChatSessionID, "host-turn-1", "partial host answer")
	if itemID == "" {
		t.Fatal("fake host session missing")
	}
	fixture.fake.appendAgentDelta(metadata.ChatSessionID, itemID, " with more")
	var messageID string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(message_id,'') FROM agent_turns WHERE id=?`, turnID).Scan(&messageID); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	seen := false
	for time.Now().Before(deadline) && !seen {
		var body string
		if err := fixture.auth.db.QueryRow(`SELECT COALESCE(body,'') FROM channel_messages WHERE id=?`, messageID).Scan(&body); err == nil && strings.Contains(body, "partial host answer") {
			seen = true
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !seen {
		t.Fatal("channel message did not receive streamed host progress")
	}
	fixture.fake.completePendingTurns("final host answer")
	waitTurnStatus(t, fixture.server, turnID, "completed")
}

func TestHostWorkspaceApprovalIsRejectedWithCancelDecision(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-approval", "approval-needed please")

	fixture.fake.waitFor(t, 2*time.Second, "mirrored approval request", func() bool {
		var count int
		_ = fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_session_events WHERE session_id=? AND payload LIKE '%approval_request%'`, fixture.sessionID).Scan(&count)
		return count > 0
	})
	result, err := fixture.server.respondAgentSessionApproval(context.Background(), fixture.userID, fixture.sessionID, "approval-host-turn-1", map[string]any{"type": "cancel"})
	if err != nil {
		t.Fatalf("respondAgentSessionApproval: %v", err)
	}
	if result["responded"] != true {
		t.Fatalf("approval response=%v", result)
	}
	waitTurnStatus(t, fixture.server, turnID, "completed")

	fixture.fake.waitFor(t, 2*time.Second, "approval rejection", func() bool {
		return len(fixture.fake.approvalInputs) == 1
	})
	approval := fixture.fake.approvalInput(0)
	if approval == nil {
		t.Fatal("respondToApproval was not called")
	}
	decision, _ := approval["decision"].(map[string]any)
	if decision["type"] != "cancel" {
		t.Fatalf("approval decision=%v input=%v", decision, approval)
	}
	var response string
	_ = fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, turnID).Scan(&response)
	if !strings.Contains(response, "approval rejected; host completed") {
		t.Fatalf("response=%q", response)
	}
	var mirrored string
	if err := fixture.auth.db.QueryRow(`SELECT payload FROM agent_session_events WHERE session_id=? AND payload LIKE '%approval_request%' ORDER BY seq DESC LIMIT 1`, fixture.sessionID).Scan(&mirrored); err != nil {
		t.Fatalf("approval request was not mirrored into the control session journal: %v", err)
	}
	if !strings.Contains(mirrored, "Approve dangerous command?") {
		t.Fatalf("mirrored approval=%s", mirrored)
	}
}

func TestHostWorkspaceSecondTurnReusesLiveChatSession(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	firstTurn := promptHostWorkspaceTurn(t, fixture, "host-prompt-live-1", "first")
	waitTurnStatus(t, fixture.server, firstTurn, "completed")
	secondTurn := promptHostWorkspaceTurn(t, fixture, "host-prompt-live-2", "second")
	waitTurnStatus(t, fixture.server, secondTurn, "completed")

	creates, prompts, _, _, _ := fixture.fake.counts()
	if creates != 1 || prompts != 2 {
		t.Fatalf("counts creates=%d prompts=%d, want live session reuse", creates, prompts)
	}
	_, _, _, _, _, _, firstMetadataRaw := turnExecutionColumns(t, fixture.server, firstTurn)
	_, _, _, _, _, _, secondMetadataRaw := turnExecutionColumns(t, fixture.server, secondTurn)
	firstMetadata, firstOK := decodeHostWorkspaceTurnMetadata(firstMetadataRaw)
	secondMetadata, secondOK := decodeHostWorkspaceTurnMetadata(secondMetadataRaw)
	if !firstOK || !secondOK || firstMetadata.ChatSessionID == "" || firstMetadata.ChatSessionID != secondMetadata.ChatSessionID || firstMetadata.HarnessSessionID != secondMetadata.HarnessSessionID {
		t.Fatalf("first=%q second=%q", firstMetadataRaw, secondMetadataRaw)
	}
	firstPrompt := fixture.fake.promptInput(0)
	secondPrompt := fixture.fake.promptInput(1)
	if firstPrompt["sessionId"] != firstMetadata.ChatSessionID || secondPrompt["sessionId"] != firstMetadata.ChatSessionID {
		t.Fatalf("prompts=%v %v metadata=%+v", firstPrompt, secondPrompt, firstMetadata)
	}
}

func TestHostWorkspaceQueuedTurnInheritsCompletedChatBinding(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	firstTurn := promptHostWorkspaceTurn(t, fixture, "host-prompt-queued-inherit-1", "wait-for-completion first")
	fixture.fake.waitFor(t, 2*time.Second, "first host prompt", func() bool {
		return len(fixture.fake.promptInputs) == 1
	})
	secondTurn := promptHostWorkspaceTurn(t, fixture, "host-prompt-queued-inherit-2", "second")
	_, _, _, _, _, _, secondMetadataRaw := turnExecutionColumns(t, fixture.server, secondTurn)
	secondMetadata, ok := decodeHostWorkspaceTurnMetadata(secondMetadataRaw)
	if !ok {
		t.Fatalf("second metadata=%q", secondMetadataRaw)
	}
	blankMetadata := newHostWorkspaceTurnMetadata(secondMetadata.Target)
	if _, err := fixture.auth.db.Exec(`UPDATE agent_turns SET executor_metadata=? WHERE id=?`, encodeHostWorkspaceTurnMetadata(blankMetadata), secondTurn); err != nil {
		t.Fatal(err)
	}

	fixture.fake.completePendingTurns("first answer")
	waitTurnStatus(t, fixture.server, firstTurn, "completed")
	waitTurnStatus(t, fixture.server, secondTurn, "completed")
	creates, prompts, _, _, _ := fixture.fake.counts()
	if creates != 1 || prompts != 2 {
		t.Fatalf("counts creates=%d prompts=%d, want queued turn to inherit the first chat", creates, prompts)
	}
	firstPrompt := fixture.fake.promptInput(0)
	secondPrompt := fixture.fake.promptInput(1)
	if firstPrompt["sessionId"] != secondPrompt["sessionId"] {
		t.Fatalf("prompts went to different host chats: %v vs %v", firstPrompt, secondPrompt)
	}
}

func TestHostWorkspaceSecondTurnResumesDurableHarnessSession(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	firstTurn := promptHostWorkspaceTurn(t, fixture, "host-prompt-resume-1", "first")
	waitTurnStatus(t, fixture.server, firstTurn, "completed")
	_, _, _, _, _, _, firstMetadataRaw := turnExecutionColumns(t, fixture.server, firstTurn)
	firstMetadata, ok := decodeHostWorkspaceTurnMetadata(firstMetadataRaw)
	if !ok || firstMetadata.ChatSessionID == "" {
		t.Fatalf("first metadata=%q", firstMetadataRaw)
	}

	fixture.fake.setStatus(firstMetadata.ChatSessionID, "dead")
	secondTurn := promptHostWorkspaceTurn(t, fixture, "host-prompt-resume-2", "second")
	waitTurnStatus(t, fixture.server, secondTurn, "completed")
	creates, prompts, _, _, _ := fixture.fake.counts()
	if creates != 2 || prompts != 2 {
		t.Fatalf("counts creates=%d prompts=%d", creates, prompts)
	}
	secondCreate := fixture.fake.createInput(1)
	resume, _ := secondCreate["resume"].(map[string]any)
	if resume["harnessSessionId"] != firstMetadata.HarnessSessionID || resume["replacesSessionId"] != firstMetadata.ChatSessionID {
		t.Fatalf("second create=%v first metadata=%+v", secondCreate, firstMetadata)
	}
	_, _, _, _, _, _, secondMetadataRaw := turnExecutionColumns(t, fixture.server, secondTurn)
	secondMetadata, ok := decodeHostWorkspaceTurnMetadata(secondMetadataRaw)
	if !ok || secondMetadata.ChatSessionID == firstMetadata.ChatSessionID || secondMetadata.HarnessSessionID != firstMetadata.HarnessSessionID {
		t.Fatalf("first=%+v second=%+v raw=%q", firstMetadata, secondMetadata, secondMetadataRaw)
	}
}

func TestHostWorkspaceListSessionsRecoversHarnessBinding(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	firstTurn := promptHostWorkspaceTurn(t, fixture, "host-prompt-list-recovery-1", "first")
	waitTurnStatus(t, fixture.server, firstTurn, "completed")
	_, _, _, _, _, _, firstMetadataRaw := turnExecutionColumns(t, fixture.server, firstTurn)
	firstMetadata, ok := decodeHostWorkspaceTurnMetadata(firstMetadataRaw)
	if !ok || firstMetadata.ChatSessionID == "" || firstMetadata.HarnessSessionID == "" {
		t.Fatalf("first metadata=%q", firstMetadataRaw)
	}
	fixture.fake.setLive(firstMetadata.ChatSessionID, false)
	fixture.fake.mu.Lock()
	fixture.fake.hideGetSession = true
	fixture.fake.mu.Unlock()

	secondTurn := promptHostWorkspaceTurn(t, fixture, "host-prompt-list-recovery-2", "second")
	waitTurnStatus(t, fixture.server, secondTurn, "completed")
	fixture.fake.mu.Lock()
	listCount := len(fixture.fake.listInputs)
	fixture.fake.mu.Unlock()
	if listCount == 0 {
		t.Fatal("listSessions was not used to recover the durable harness binding")
	}
	secondCreate := fixture.fake.createInput(1)
	resume, _ := secondCreate["resume"].(map[string]any)
	if resume["harnessSessionId"] != firstMetadata.HarnessSessionID || resume["replacesSessionId"] != firstMetadata.ChatSessionID {
		t.Fatalf("second create=%v first metadata=%+v", secondCreate, firstMetadata)
	}
}

func TestHostWorkspaceInterruptCancelsHostTurn(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-cancel", "wait-for-completion")
	fixture.fake.waitFor(t, 2*time.Second, "host prompt", func() bool {
		return len(fixture.fake.promptInputs) == 1
	})
	if _, err := fixture.server.interruptAgentTurnAPI(context.Background(), fixture.userID, fixture.agentID, fixture.sessionID, turnID); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		fixture.fake.mu.Lock()
		seen := len(fixture.fake.cancelInputs) == 1
		fixture.fake.mu.Unlock()
		if seen {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	fixture.fake.mu.Lock()
	cancelCount := len(fixture.fake.cancelInputs)
	httpPaths := append([]string(nil), fixture.fake.httpPaths...)
	streamCount := fixture.fake.streamAttempts
	fixture.fake.mu.Unlock()
	if cancelCount != 1 {
		t.Fatalf("host cancelTurn not observed; cancels=%d streams=%d paths=%v", cancelCount, streamCount, httpPaths)
	}
	cancel := fixture.fake.cancelInput(0)
	if cancel == nil || cancel["turnId"] == "" {
		t.Fatalf("cancel input=%v", cancel)
	}
	waitTurnStatus(t, fixture.server, turnID, "interrupted")
}

func TestHostWorkspaceQueuedPromptPromotionUsesRealTurn(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	fixture.fake.mu.Lock()
	fixture.fake.queuePrompts = true
	fixture.fake.mu.Unlock()
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-queued-promotion", "queued then runs")
	fixture.fake.waitFor(t, 2*time.Second, "queued host prompt", func() bool {
		return len(fixture.fake.promptInputs) == 1
	})
	_, _, _, _, _, _, metadataRaw := turnExecutionColumns(t, fixture.server, turnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(metadataRaw)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("metadata=%q", metadataRaw)
	}
	fixture.fake.promoteQueuedPrompt(metadata.ChatSessionID, "prompt-item-1", "yanhuo-bot-"+turnID, "host-real-turn-1", "answer after queue promotion")
	waitTurnStatus(t, fixture.server, turnID, "completed")
	var response string
	_ = fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, turnID).Scan(&response)
	if !strings.Contains(response, "answer after queue promotion") {
		t.Fatalf("response=%q", response)
	}
}

func TestHostWorkspaceInterruptCancelsInFlightQueuedPromptByMintedTurnID(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	fixture.fake.mu.Lock()
	fixture.fake.queuePrompts = true
	fixture.fake.mu.Unlock()
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-cancel-inflight", "queued then captures")
	fixture.fake.waitFor(t, 2*time.Second, "queued host prompt", func() bool {
		return len(fixture.fake.promptInputs) == 1
	})
	_, _, _, _, _, _, metadataRaw := turnExecutionColumns(t, fixture.server, turnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(metadataRaw)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("metadata=%q", metadataRaw)
	}
	fixture.fake.waitFor(t, 2*time.Second, "host stream connection", func() bool {
		return fixture.fake.streamAttempts > 0
	})
	fixture.fake.markQueuedPromptInFlight(metadata.ChatSessionID, "prompt-item-1", "yanhuo-bot-"+turnID, "pending-turn-1")
	if _, err := fixture.server.interruptAgentTurnAPI(context.Background(), fixture.userID, fixture.agentID, fixture.sessionID, turnID); err != nil {
		t.Fatal(err)
	}
	fixture.fake.waitFor(t, 2*time.Second, "in-flight turn cancellation", func() bool {
		return len(fixture.fake.cancelInputs) == 1
	})
	cancel := fixture.fake.cancelInput(0)
	if cancel["turnId"] != "pending-turn-1" {
		t.Fatalf("cancel input=%v", cancel)
	}
	waitTurnStatus(t, fixture.server, turnID, "interrupted")
}

func TestHostWorkspaceInterruptAfterQueuedPromotionCancelsRealTurn(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	fixture.fake.mu.Lock()
	fixture.fake.queuePrompts = true
	fixture.fake.mu.Unlock()
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-cancel-promoted", "queued then runs")
	fixture.fake.waitFor(t, 2*time.Second, "queued host prompt", func() bool {
		return len(fixture.fake.promptInputs) == 1
	})
	_, _, _, _, _, _, metadataRaw := turnExecutionColumns(t, fixture.server, turnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(metadataRaw)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("metadata=%q", metadataRaw)
	}
	fixture.fake.waitFor(t, 2*time.Second, "host stream connection", func() bool {
		return fixture.fake.streamAttempts > 0
	})
	fixture.fake.startQueuedPrompt(metadata.ChatSessionID, "prompt-item-1", "yanhuo-bot-"+turnID, "host-real-turn-1")
	if _, err := fixture.server.interruptAgentTurnAPI(context.Background(), fixture.userID, fixture.agentID, fixture.sessionID, turnID); err != nil {
		t.Fatal(err)
	}
	fixture.fake.waitFor(t, 2*time.Second, "real turn cancellation", func() bool {
		return len(fixture.fake.cancelInputs) == 1
	})
	cancel := fixture.fake.cancelInput(0)
	if cancel["turnId"] != "host-real-turn-1" {
		t.Fatalf("cancel input=%v", cancel)
	}
	fixture.fake.mu.Lock()
	removals := len(fixture.fake.removeQueuedInputs)
	fixture.fake.mu.Unlock()
	if removals != 0 {
		fixture.fake.mu.Lock()
		paths := append([]string(nil), fixture.fake.httpPaths...)
		fixture.fake.mu.Unlock()
		t.Fatalf("cancellation retried a removal the journal already showed as promoted; paths=%v", paths)
	}
	waitTurnStatus(t, fixture.server, turnID, "interrupted")
}

func TestHostWorkspaceQueuedTurnFailsWhenHostSessionDies(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	fixture.fake.mu.Lock()
	fixture.fake.queuePrompts = true
	fixture.fake.mu.Unlock()
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-queued-dead", "queued work")
	fixture.fake.waitFor(t, 2*time.Second, "queued host prompt", func() bool {
		return len(fixture.fake.promptInputs) == 1
	})
	_, _, _, _, _, _, metadataRaw := turnExecutionColumns(t, fixture.server, turnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(metadataRaw)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("metadata=%q", metadataRaw)
	}
	fixture.fake.killSession(metadata.ChatSessionID)
	waitTurnStatus(t, fixture.server, turnID, "failed")
	var turnError string
	_ = fixture.auth.db.QueryRow(`SELECT COALESCE(error,'') FROM agent_turns WHERE id=?`, turnID).Scan(&turnError)
	if !strings.Contains(turnError, "host chat session died") {
		t.Fatalf("error=%q", turnError)
	}
}

func TestHostWorkspaceInterruptRemovesQueuedPrompt(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	fixture.fake.mu.Lock()
	fixture.fake.queuePrompts = true
	fixture.fake.mu.Unlock()
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-cancel-queued", "queued work")
	fixture.fake.waitFor(t, 2*time.Second, "queued host prompt", func() bool {
		return len(fixture.fake.promptInputs) == 1
	})
	if _, err := fixture.server.interruptAgentTurnAPI(context.Background(), fixture.userID, fixture.agentID, fixture.sessionID, turnID); err != nil {
		t.Fatal(err)
	}
	fixture.fake.waitFor(t, 2*time.Second, "queued prompt removal", func() bool {
		return len(fixture.fake.removeQueuedInputs) == 1
	})
	removal := fixture.fake.removeQueuedInputs[0]
	if removal["itemId"] == "" || removal["sessionId"] == "" {
		t.Fatalf("removeQueuedPrompt input=%v", removal)
	}
	fixture.fake.mu.Lock()
	cancelCount := len(fixture.fake.cancelInputs)
	fixture.fake.mu.Unlock()
	if cancelCount != 0 {
		t.Fatalf("queued prompt also reached cancelTurn: %d", cancelCount)
	}
	waitTurnStatus(t, fixture.server, turnID, "interrupted")
}

func TestHostWorkspaceMissingWorktreeFailsBeforeCreateSession(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	fixture.fake.mu.Lock()
	fixture.fake.workspace.WorktreeExists = false
	fixture.fake.mu.Unlock()
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-missing-worktree", "hello")
	waitTurnStatus(t, fixture.server, turnID, "failed")
	var response string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, turnID).Scan(&response); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "worktree") || !strings.Contains(response, "does not exist") {
		t.Fatalf("response=%q", response)
	}
	creates, prompts, _, _, _ := fixture.fake.counts()
	if creates != 0 || prompts != 0 {
		t.Fatalf("invalid workspace reached chat create/prompt: creates=%d prompts=%d", creates, prompts)
	}
}

func TestHostWorkspaceProjectMismatchFailsBeforeCreateSession(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	fixture.fake.mu.Lock()
	fixture.fake.workspace.ProjectID = "other-project"
	fixture.fake.mu.Unlock()
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-project-mismatch", "hello")
	waitTurnStatus(t, fixture.server, turnID, "failed")
	var response string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, turnID).Scan(&response); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "belongs to project") {
		t.Fatalf("response=%q", response)
	}
	creates, prompts, _, _, _ := fixture.fake.counts()
	if creates != 0 || prompts != 0 {
		t.Fatalf("project mismatch reached chat create/prompt: creates=%d prompts=%d", creates, prompts)
	}
}

func TestHostWorkspaceOfflineMachineFailsBeforeCreateSession(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	hostID := fixture.orgID + ":" + fixture.machineID
	fixture.server.relay.mu.Lock()
	delete(fixture.server.relay.hosts, hostID)
	fixture.server.relay.mu.Unlock()
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-offline", "hello")
	waitTurnStatus(t, fixture.server, turnID, "failed")
	var response string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, turnID).Scan(&response); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "offline") {
		t.Fatalf("response=%q", response)
	}
	creates, prompts, _, _, _ := fixture.fake.counts()
	if creates != 0 || prompts != 0 {
		t.Fatalf("offline host reached chat create/prompt: creates=%d prompts=%d", creates, prompts)
	}
}

func TestHostWorkspaceInvalidAgentConfigFailsBeforeCreateSession(t *testing.T) {
	for _, tc := range []struct {
		name   string
		target map[string]any
		want   string
	}{
		{
			name:   "missing",
			target: map[string]any{"agentConfigId": "config-missing"},
			want:   "does not exist",
		},
		{
			name:   "mismatched harness",
			target: map[string]any{"agentConfigId": "config-yanhuo", "harness": "claude-acp"},
			want:   "not preset \"claude\" required",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fixture := newHostWorkspaceFixture(t, tc.target)
			turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-agent-config-"+tc.name, "hello")
			waitTurnStatus(t, fixture.server, turnID, "failed")
			var response string
			if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, turnID).Scan(&response); err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(response, tc.want) {
				t.Fatalf("response=%q, want substring %q", response, tc.want)
			}
			creates, prompts, _, _, _ := fixture.fake.counts()
			if creates != 0 || prompts != 0 {
				t.Fatalf("invalid agent config reached chat create/prompt: creates=%d prompts=%d", creates, prompts)
			}
		})
	}
}

func TestHostWorkspaceUnavailableModelFailsBeforeCreateSession(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, map[string]any{"modelId": "missing-model"})
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-missing-model", "hello")
	waitTurnStatus(t, fixture.server, turnID, "failed")
	var response string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, turnID).Scan(&response); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, `model "missing-model" is not available`) {
		t.Fatalf("response=%q", response)
	}
	creates, prompts, _, _, _ := fixture.fake.counts()
	if creates != 0 || prompts != 0 {
		t.Fatalf("unavailable model reached chat create/prompt: creates=%d prompts=%d", creates, prompts)
	}
}

func TestHostWorkspaceRevokedHostAccessFailsBeforeCreateSession(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	if _, err := fixture.auth.db.Exec(`DELETE FROM user_hosts WHERE user_id=? AND organization_id=? AND host_id=?`, fixture.userID, fixture.orgID, fixture.machineID); err != nil {
		t.Fatal(err)
	}
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-access-revoked", "hello")
	waitTurnStatus(t, fixture.server, turnID, "failed")
	var response string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, turnID).Scan(&response); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "does not have access") {
		t.Fatalf("response=%q", response)
	}
	creates, prompts, _, _, _ := fixture.fake.counts()
	if creates != 0 || prompts != 0 {
		t.Fatalf("revoked host access reached chat create/prompt: creates=%d prompts=%d", creates, prompts)
	}
}

func TestHostWorkspaceTurnSnapshotIgnoresLaterConfigTarget(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	seed := fixture.server.seedBotTurnExecution(context.Background(), fixture.agentID, fixture.sessionID, nil, "")
	if seed.Kind != "host-workspace" || seed.MachineID != fixture.machineID || seed.WorkspaceID != "ws-1" {
		t.Fatalf("seed=%+v", seed)
	}
	writeHostWorkspaceProviders(t, map[string]any{
		"kind": "host-workspace", "machineId": "other-machine", "projectId": "project-1", "workspaceId": "other-workspace",
	})
	cfg := botRuntimeConfigForTurnExecution(fixture.agentID, botTurnExecutionRow{
		Kind: seed.Kind, Mode: seed.Mode, MachineID: seed.MachineID, SSHHostID: seed.SSHHostID,
		ProjectID: seed.ProjectID, WorkspaceID: seed.WorkspaceID, Workdir: seed.Workdir, ExecutorMetadata: seed.ExecutorMetadata,
	})
	env, err := resolveBotEnvironment(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if env.Target.MachineID != fixture.machineID || env.Target.WorkspaceID != "ws-1" {
		t.Fatalf("snapshot target=%+v, want original machine/workspace", env.Target)
	}
}

func TestFollowWorkspaceWithoutContextFailsInsteadOfUsingLocal(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	writeHostWorkspaceRuntimeConfig(t, "follow-workspace", nil)
	turnID := promptHostWorkspaceTurn(t, fixture, "follow-without-context", "hello")
	waitTurnStatus(t, fixture.server, turnID, "failed")
	var response, kind string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,''),COALESCE(execution_kind,'') FROM agent_turns WHERE id=?`, turnID).Scan(&response, &kind); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "current workspace execution context") {
		t.Fatalf("response=%q", response)
	}
	if kind != "follow-workspace" {
		t.Fatalf("execution kind=%q", kind)
	}
	creates, prompts, _, _, _ := fixture.fake.counts()
	if creates != 0 || prompts != 0 {
		t.Fatalf("follow bot without workspace reached host chat: creates=%d prompts=%d", creates, prompts)
	}
}

func TestFollowWorkspaceUsesPromptWorkspaceContext(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	writeHostWorkspaceRuntimeConfig(t, "follow-workspace", nil)
	result, err := fixture.server.promptAgentSessionWithTarget(context.Background(), fixture.userID, fixture.sessionID, "follow-with-context", "hello", &botExecutionTarget{
		Kind:        "host-workspace",
		MachineID:   fixture.machineID,
		ProjectID:   "project-1",
		WorkspaceID: "ws-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	turnID, _ := result["turnId"].(string)
	waitTurnStatus(t, fixture.server, turnID, "completed")
	kind, mode, machineID, workspaceID, channel, executorKind, _ := turnExecutionColumns(t, fixture.server, turnID)
	if kind != "host-workspace" || mode != "host-workspace" || machineID != fixture.machineID || workspaceID != "ws-1" || channel != "host-service-chat-v3" || executorKind != "host-service-chat-v3" {
		t.Fatalf("execution=(%q,%q,%q,%q,%q,%q)", kind, mode, machineID, workspaceID, channel, executorKind)
	}
	creates, prompts, _, _, _ := fixture.fake.counts()
	if creates != 1 || prompts != 1 {
		t.Fatalf("host calls creates=%d prompts=%d", creates, prompts)
	}
}

func TestHostWorkspaceExecutionProbeValidatesAgentRuntime(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, map[string]any{
		"kind": "host-workspace", "machineId": "machine-1", "projectId": "project-1", "workspaceId": "ws-1",
		"agentConfigId": "config-yanhuo", "modelId": "test-model", "effortId": "medium",
	})
	result, err := fixture.server.testBotExecutionTarget(context.Background(), fixture.userID, map[string]any{"agentId": fixture.agentID})
	if err != nil {
		t.Fatal(err)
	}
	if result["ok"] != true || result["stage"] != "validated" {
		t.Fatalf("result=%v", result)
	}
	validation, _ := result["hostAgent"].(map[string]any)
	if validation["sessionLaunch"] != "validated" || validation["agentPresetId"] != "yanhuo-coder" || validation["modelAvailability"] != "reported" {
		t.Fatalf("hostAgent=%v result=%v", validation, result)
	}
	create := fixture.fake.createInput(0)
	if create == nil || create["agentConfigId"] != "config-yanhuo" || create["modelId"] != "test-model" || create["effortId"] != "medium" {
		t.Fatalf("create input=%v", create)
	}
	creates, prompts, _, _, _ := fixture.fake.counts()
	if creates != 1 || prompts != 0 {
		t.Fatalf("probe counts creates=%d prompts=%d", creates, prompts)
	}
	fixture.fake.mu.Lock()
	session := fixture.fake.sessions["chat-1"]
	closedAt := int64(0)
	if session != nil {
		closedAt = session.closedAt
	}
	fixture.fake.mu.Unlock()
	if closedAt == 0 {
		t.Fatal("probe did not close its ephemeral host session")
	}
	model, _ := result["model"].(map[string]any)
	if model["providerId"] != "host-service" || model["model"] != "test-model" || model["toolLoop"] != "host-agent-runtime" {
		t.Fatalf("model=%v", model)
	}
}

func TestHostWorkspaceExecutionProbeIsAllowedInCloudMode(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	fixture.server.mode = ModeCloud
	result, err := fixture.server.testBotExecutionTarget(context.Background(), fixture.userID, map[string]any{"agentId": fixture.agentID})
	if err != nil {
		t.Fatal(err)
	}
	if result["ok"] != true || result["stage"] != "validated" {
		t.Fatalf("cloud host-workspace probe=%v", result)
	}
}

func TestCloudExecutionProbeStillRejectsLocalAndSSH(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	fixture.server.mode = ModeCloud
	_, err := fixture.server.testBotExecutionTarget(context.Background(), fixture.userID, map[string]any{
		"agentId": fixture.agentID, "runtimeMode": "local", "workdir": t.TempDir(),
		"target": map[string]any{"kind": "local"},
	})
	if err == nil || !strings.Contains(err.Error(), "云端中继模式不执行本机或 SSH") {
		t.Fatalf("cloud local probe error=%v", err)
	}
}

func TestHostWorkspaceExecutionProbeRejectsDeadSessionLaunch(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	fixture.fake.mu.Lock()
	fixture.fake.launchDeadSessions = true
	fixture.fake.mu.Unlock()
	result, err := fixture.server.testBotExecutionTarget(context.Background(), fixture.userID, map[string]any{"agentId": fixture.agentID})
	if err != nil {
		t.Fatal(err)
	}
	if result["ok"] != false || result["stage"] != "agent_validation" || !strings.Contains(result["error"].(string), "died during validation") {
		t.Fatalf("result=%v", result)
	}
}

func TestHostWorkspaceExecutionProbeRejectsUnavailableModelBeforeLaunch(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, map[string]any{
		"kind": "host-workspace", "machineId": "machine-1", "projectId": "project-1", "workspaceId": "ws-1",
		"agentConfigId": "config-yanhuo", "modelId": "missing-model",
	})
	result, err := fixture.server.testBotExecutionTarget(context.Background(), fixture.userID, map[string]any{"agentId": fixture.agentID})
	if err != nil {
		t.Fatal(err)
	}
	if result["ok"] != false || result["stage"] != "agent_validation" || !strings.Contains(result["error"].(string), "missing-model") {
		t.Fatalf("result=%v", result)
	}
	creates, prompts, _, _, _ := fixture.fake.counts()
	if creates != 0 || prompts != 0 {
		t.Fatalf("invalid model reached host launch: creates=%d prompts=%d", creates, prompts)
	}
}

func TestHostWorkspaceStrictTargetFailureDoesNotUseGoToolLoop(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, map[string]any{
		"kind":        "host-workspace",
		"machineId":   "",
		"workspaceId": "ws-1",
	})
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-invalid", "hello")
	waitTurnStatus(t, fixture.server, turnID, "failed")
	var response, executionExecutor string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,''),COALESCE(executor_kind,'') FROM agent_turns WHERE id=?`, turnID).Scan(&response, &executionExecutor); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "machineId") {
		t.Fatalf("response=%q", response)
	}
	if executionExecutor == "go-bot-tools" {
		t.Fatal("host-workspace target fell back to the Go tool loop")
	}
	creates, prompts, _, _, _ := fixture.fake.counts()
	if creates != 0 || prompts != 0 {
		t.Fatalf("invalid target reached host: creates=%d prompts=%d", creates, prompts)
	}
}

func TestHostWorkspaceCollectionFailureCancelsHostTurn(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	fixture.fake.mu.Lock()
	fixture.fake.closeAllStreams = true
	fixture.fake.mu.Unlock()
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-stream-lost", "wait-for-completion stream lost")
	waitTurnStatus(t, fixture.server, turnID, "failed")
	fixture.fake.waitFor(t, 2*time.Second, "host cancellation after stream failure", func() bool {
		return len(fixture.fake.cancelInputs) == 1
	})
	cancel := fixture.fake.cancelInput(0)
	if cancel["turnId"] == "" || cancel["sessionId"] == "" {
		t.Fatalf("cancel input=%v", cancel)
	}
}

func TestHostWorkspaceReconnectsStreamWithCursor(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	fixture.fake.closeFirstStream = true
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-reconnect", "wait-for-completion reconnect")
	fixture.fake.waitFor(t, 2*time.Second, "first stream close", func() bool {
		return fixture.fake.firstStreamCloseSent
	})
	fixture.fake.waitFor(t, 2*time.Second, "stream reconnect", func() bool {
		return fixture.fake.streamAttempts >= 2
	})
	fixture.fake.completePendingTurns("answer after reconnect")
	waitTurnStatus(t, fixture.server, turnID, "completed")
	_, _, _, _, streams := fixture.fake.counts()
	if streams < 2 {
		t.Fatalf("stream attempts=%d, want reconnect", streams)
	}
	fixture.fake.mu.Lock()
	queries := append([]string(nil), fixture.fake.streamQueries...)
	fixture.fake.mu.Unlock()
	if len(queries) < 2 {
		t.Fatalf("stream queries=%v", queries)
	}
	secondQuery, _ := url.ParseQuery(queries[1])
	sinceEpoch, sinceSeq, hasSince := parseFakeSince(secondQuery.Get("since"))
	if !hasSince || sinceEpoch != "epoch-1" || sinceSeq <= 0 {
		t.Fatalf("second stream query=%q parsed=(%q,%d,%v)", queries[1], sinceEpoch, sinceSeq, hasSince)
	}
	var response string
	_ = fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, turnID).Scan(&response)
	if !strings.Contains(response, "answer after reconnect") {
		t.Fatalf("response=%q", response)
	}
}

func TestHostWorkspaceChannelApprovalIsAutomaticallyRejected(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	if _, err := fixture.auth.db.Exec(`UPDATE agent_sessions SET kind='channel' WHERE id=?`, fixture.sessionID); err != nil {
		t.Fatal(err)
	}
	turnID := promptHostWorkspaceTurn(t, fixture, "host-prompt-channel-approval", "approval-needed please")
	waitTurnStatus(t, fixture.server, turnID, "completed")

	fixture.fake.waitFor(t, 2*time.Second, "automatic approval rejection", func() bool {
		return len(fixture.fake.approvalInputs) == 1
	})
	approval := fixture.fake.approvalInput(0)
	decision, _ := approval["decision"].(map[string]any)
	if decision["type"] != "cancel" {
		t.Fatalf("approval decision=%v input=%v", decision, approval)
	}
	var response string
	_ = fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, turnID).Scan(&response)
	if !strings.Contains(response, "approval rejected; host completed") {
		t.Fatalf("response=%q", response)
	}
}

func TestHostWorkspacePromptUsesStableTurnCommandID(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	turnID := promptHostWorkspaceTurn(t, fixture, "stable-command-id", "hello")
	waitTurnStatus(t, fixture.server, turnID, "completed")
	input := fixture.fake.promptInput(0)
	if input["commandId"] != turnID || input["clientId"] != "yanhuo-bot-"+turnID {
		t.Fatalf("prompt identity=%v want commandId/clientId derived from turn %q", input, turnID)
	}
	createInput := fixture.fake.createInput(0)
	if createInput["commandId"] != stableHostCommandID("create:"+turnID) {
		t.Fatalf("create commandId=%v want stable turn-derived id", createInput["commandId"])
	}
}

func TestRecoveredQueuedTurnReattachesExistingHostPrompt(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	seedTurnID := promptHostWorkspaceTurn(t, fixture, "recover-reattach-seed", "hello")
	waitTurnStatus(t, fixture.server, seedTurnID, "completed")
	_, _, _, _, _, _, seedMetadata := turnExecutionColumns(t, fixture.server, seedTurnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(seedMetadata)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("seed metadata=%q", seedMetadata)
	}

	controlTurnID := "3f711d82-9262-4f24-b6f6-a7358b4c9522"
	clientID := "yanhuo-bot-" + controlTurnID
	fixture.fake.mu.Lock()
	promptResult := fixture.fake.handlePromptLocked(map[string]any{
		"sessionId": metadata.ChatSessionID,
		"clientId":  clientID,
		"content": []any{map[string]any{
			"type": "text",
			"text": "wait-for-completion reattach me",
		}},
	})
	fixture.fake.mu.Unlock()
	itemID, _ := promptResult["itemId"].(string)
	if itemID == "" {
		t.Fatalf("existing host prompt did not land: %v", promptResult)
	}
	_, promptsBefore, _, _, _ := fixture.fake.counts()

	reattachMetadata := *metadata
	reattachMetadata.HostTurnID = ""
	reattachMetadata.HostPromptItemID = itemID
	reattachMetadata.HostPromptStarted = true
	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		controlTurnID, fixture.orgID, fixture.agentID, fixture.sessionID, "reattach-prompt", fixture.userID, "queued", "wait-for-completion reattach me", now, now,
		"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1", encodeHostWorkspaceTurnMetadata(&reattachMetadata))
	if err != nil {
		t.Fatal(err)
	}
	if err := fixture.server.RecoverBotTurns(context.Background()); err != nil {
		t.Fatal(err)
	}
	fixture.fake.completePendingTurns("reattached host answer")
	waitTurnStatus(t, fixture.server, controlTurnID, "completed")
	var response string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, controlTurnID).Scan(&response); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "reattached host answer") {
		t.Fatalf("response=%q", response)
	}
	_, promptsAfter, _, _, _ := fixture.fake.counts()
	if promptsAfter != promptsBefore {
		t.Fatalf("recovery duplicated the host prompt: before=%d after=%d", promptsBefore, promptsAfter)
	}
}

func TestRecoverBotTurnsDoesNotRepromptDeadHostSession(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	seedTurnID := promptHostWorkspaceTurn(t, fixture, "recover-dead-seed", "hello")
	waitTurnStatus(t, fixture.server, seedTurnID, "completed")
	_, _, _, _, _, _, seedMetadata := turnExecutionColumns(t, fixture.server, seedTurnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(seedMetadata)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("seed metadata=%q", seedMetadata)
	}

	controlTurnID := "recover-dead-host-session-turn"
	clientID := "yanhuo-bot-" + controlTurnID
	fixture.fake.mu.Lock()
	promptResult := fixture.fake.handlePromptLocked(map[string]any{
		"sessionId": metadata.ChatSessionID,
		"clientId":  clientID,
		"content": []any{map[string]any{
			"type": "text",
			"text": "wait-for-completion dead session work",
		}},
	})
	fixture.fake.mu.Unlock()
	itemID, _ := promptResult["itemId"].(string)
	if itemID == "" {
		t.Fatalf("orphan prompt did not land on host: %v", promptResult)
	}
	fixture.fake.setLive(metadata.ChatSessionID, false)
	fixture.fake.setStatus(metadata.ChatSessionID, "dead")

	deadMetadata := *metadata
	deadMetadata.HostPromptStarted = true
	deadMetadata.HostPromptItemID = itemID
	deadMetadata.HostTurnID = ""
	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		controlTurnID, fixture.orgID, fixture.agentID, fixture.sessionID, "recover-dead-prompt", fixture.userID, "running", "dead session input", now, now,
		"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1", encodeHostWorkspaceTurnMetadata(&deadMetadata))
	if err != nil {
		t.Fatal(err)
	}

	createsBefore, promptsBefore, _, _, _ := fixture.fake.counts()
	if err := fixture.server.RecoverBotTurns(context.Background()); err != nil {
		t.Fatal(err)
	}
	waitTurnStatus(t, fixture.server, controlTurnID, "interrupted")
	createsAfter, promptsAfter, _, cancels, _ := fixture.fake.counts()
	if promptsAfter != promptsBefore {
		t.Fatalf("dead host session recovery duplicated the prompt: before=%d after=%d", promptsBefore, promptsAfter)
	}
	if createsAfter != createsBefore {
		t.Fatalf("dead host session recovery created a replacement chat before proving the prompt: before=%d after=%d", createsBefore, createsAfter)
	}
	if cancels != 0 {
		t.Fatalf("dead host prompt should not be cancelled after it already died; cancels=%d", cancels)
	}
	var response, errorText string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,''),COALESCE(error,'') FROM agent_turns WHERE id=?`, controlTurnID).Scan(&response, &errorText); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "not re-sent") || !strings.Contains(errorText, "not re-sent") {
		t.Fatalf("response=%q error=%q", response, errorText)
	}
}

func TestRecoverBotTurnsAdoptsCompletedJournalForDeadHostSession(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	seedTurnID := promptHostWorkspaceTurn(t, fixture, "recover-dead-complete-seed", "hello")
	waitTurnStatus(t, fixture.server, seedTurnID, "completed")
	_, _, _, _, _, _, seedMetadata := turnExecutionColumns(t, fixture.server, seedTurnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(seedMetadata)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("seed metadata=%q", seedMetadata)
	}

	controlTurnID := "recover-dead-completed-host-turn"
	clientID := "yanhuo-bot-" + controlTurnID
	fixture.fake.mu.Lock()
	promptResult := fixture.fake.handlePromptLocked(map[string]any{
		"sessionId": metadata.ChatSessionID,
		"clientId":  clientID,
		"content": []any{map[string]any{
			"type": "text",
			"text": "wait-for-completion completed dead session work",
		}},
	})
	session := fixture.fake.sessions[metadata.ChatSessionID]
	hostTurnID := ""
	if session != nil {
		for turnID := range session.pendingTurns {
			hostTurnID = turnID
		}
		fixture.fake.completeTurnLocked(session, hostTurnID, "dead-session completed answer")
	}
	fixture.fake.mu.Unlock()
	itemID, _ := promptResult["itemId"].(string)
	if itemID == "" || hostTurnID == "" {
		t.Fatalf("orphan prompt did not land on host: item=%q turn=%q result=%v", itemID, hostTurnID, promptResult)
	}
	fixture.fake.setLive(metadata.ChatSessionID, false)
	fixture.fake.setStatus(metadata.ChatSessionID, "dead")

	deadMetadata := *metadata
	deadMetadata.HostPromptStarted = true
	deadMetadata.HostPromptItemID = itemID
	deadMetadata.HostTurnID = ""
	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		controlTurnID, fixture.orgID, fixture.agentID, fixture.sessionID, "recover-dead-complete-prompt", fixture.userID, "running", "dead completed input", now, now,
		"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1", encodeHostWorkspaceTurnMetadata(&deadMetadata))
	if err != nil {
		t.Fatal(err)
	}

	createsBefore, promptsBefore, _, _, _ := fixture.fake.counts()
	if err := fixture.server.RecoverBotTurns(context.Background()); err != nil {
		t.Fatal(err)
	}
	waitTurnStatus(t, fixture.server, controlTurnID, "completed")
	createsAfter, promptsAfter, _, cancels, _ := fixture.fake.counts()
	if promptsAfter != promptsBefore {
		t.Fatalf("dead completed host session recovery duplicated the prompt: before=%d after=%d", promptsBefore, promptsAfter)
	}
	if createsAfter != createsBefore {
		t.Fatalf("dead completed host session recovery created a replacement chat: before=%d after=%d", createsBefore, createsAfter)
	}
	if cancels != 0 {
		t.Fatalf("completed dead host prompt should not be cancelled; cancels=%d", cancels)
	}
	var response string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, controlTurnID).Scan(&response); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "dead-session completed answer") {
		t.Fatalf("response=%q", response)
	}
}

func TestRecoverBotTurnsCancelsHostTurnWhenJournalScanMissesPrompt(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	seedTurnID := promptHostWorkspaceTurn(t, fixture, "recover-hidden-seed", "hello")
	waitTurnStatus(t, fixture.server, seedTurnID, "completed")
	_, _, _, _, _, _, seedMetadata := turnExecutionColumns(t, fixture.server, seedTurnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(seedMetadata)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("seed metadata=%q", seedMetadata)
	}

	controlTurnID := "recover-hidden-host-prompt-turn"
	clientID := "yanhuo-bot-" + controlTurnID
	fixture.fake.mu.Lock()
	promptResult := fixture.fake.handlePromptLocked(map[string]any{
		"sessionId": metadata.ChatSessionID,
		"clientId":  clientID,
		"content": []any{map[string]any{
			"type": "text",
			"text": "wait-for-completion hidden journal work",
		}},
	})
	itemID, _ := promptResult["itemId"].(string)
	hostTurnID := ""
	if session := fixture.fake.sessions[metadata.ChatSessionID]; session != nil {
		hostTurnID = session.currentTurnID
	}
	fixture.fake.mu.Unlock()
	if itemID == "" || hostTurnID == "" {
		t.Fatalf("orphan prompt did not land on host: item=%q turn=%q result=%v", itemID, hostTurnID, promptResult)
	}
	fixture.fake.hideJournalClientID(clientID)

	hiddenMetadata := *metadata
	hiddenMetadata.HostPromptStarted = true
	hiddenMetadata.HostPromptItemID = itemID
	hiddenMetadata.HostTurnID = hostTurnID
	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		controlTurnID, fixture.orgID, fixture.agentID, fixture.sessionID, "recover-hidden-prompt", fixture.userID, "running", "hidden journal input", now, now,
		"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1", encodeHostWorkspaceTurnMetadata(&hiddenMetadata))
	if err != nil {
		t.Fatal(err)
	}

	_, promptsBefore, _, _, _ := fixture.fake.counts()
	if err := fixture.server.RecoverBotTurns(context.Background()); err != nil {
		t.Fatal(err)
	}
	waitTurnStatus(t, fixture.server, controlTurnID, "interrupted")
	_, promptsAfter, _, cancels, _ := fixture.fake.counts()
	if promptsAfter != promptsBefore {
		t.Fatalf("hidden journal recovery duplicated the prompt: before=%d after=%d", promptsBefore, promptsAfter)
	}
	if cancels != 1 {
		t.Fatalf("hidden journal recovery should best-effort cancel the orphaned host turn: cancels=%d", cancels)
	}
	cancel := fixture.fake.cancelInput(0)
	if cancel["sessionId"] != metadata.ChatSessionID || cancel["turnId"] != hostTurnID {
		t.Fatalf("cancel input=%v, want session=%q turn=%q", cancel, metadata.ChatSessionID, hostTurnID)
	}
}
func TestRecoverBotTurnsRequeuesQueuedAndInterruptsRunning(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	now := time.Now().UnixMilli()
	insertTurn := func(id, promptID, status, input string) {
		t.Helper()
		_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			id, fixture.orgID, fixture.agentID, fixture.sessionID, promptID, fixture.userID, status, input, now, now, "host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1")
		if err != nil {
			t.Fatal(err)
		}
	}
	insertTurn("recover-queued-turn", "recover-queued-prompt", "queued", "recovered hello")
	insertTurn("recover-running-turn", "recover-running-prompt", "running", "do not rerun")

	if err := fixture.server.RecoverBotTurns(context.Background()); err != nil {
		t.Fatal(err)
	}
	waitTurnStatus(t, fixture.server, "recover-queued-turn", "completed")
	waitTurnStatus(t, fixture.server, "recover-running-turn", "interrupted")

	var response string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, "recover-queued-turn").Scan(&response); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "host answer: recovered hello") {
		t.Fatalf("response=%q", response)
	}
	var runningError string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(error,'') FROM agent_turns WHERE id=?`, "recover-running-turn").Scan(&runningError); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(runningError, "control plane restarted") {
		t.Fatalf("running error=%q", runningError)
	}
	_, prompts, _, _, _ := fixture.fake.counts()
	if prompts != 1 {
		t.Fatalf("host prompt count=%d, running turn must not be retried", prompts)
	}
}

func TestRecoverBotTurnsResumesRunningHostWorkspaceTurn(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	firstTurnID := promptHostWorkspaceTurn(t, fixture, "recover-orphan-seed", "hello")
	waitTurnStatus(t, fixture.server, firstTurnID, "completed")
	_, _, _, _, _, _, seedMetadata := turnExecutionColumns(t, fixture.server, firstTurnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(seedMetadata)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("seed metadata=%q", seedMetadata)
	}

	controlTurnID := "recover-orphan-turn"
	clientID := "yanhuo-bot-" + controlTurnID
	orphanMetadata := *metadata
	orphanMetadata.HostTurnID = ""
	orphanMetadata.HostPromptItemID = ""
	fixture.fake.mu.Lock()
	promptResult := fixture.fake.handlePromptLocked(map[string]any{
		"sessionId": metadata.ChatSessionID,
		"clientId":  clientID,
		"content": []any{map[string]any{
			"type": "text",
			"text": "wait-for-completion orphaned work",
		}},
	})
	fixture.fake.mu.Unlock()
	if promptResult["itemId"] == "" {
		t.Fatalf("orphan prompt did not land on host: %v", promptResult)
	}

	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		controlTurnID, fixture.orgID, fixture.agentID, fixture.sessionID, "recover-orphan-prompt", fixture.userID, "running", "orphaned input", now, now,
		"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1", encodeHostWorkspaceTurnMetadata(&orphanMetadata))
	if err != nil {
		t.Fatal(err)
	}
	fixture.fake.mu.Lock()
	var hostTurnID string
	for id := range fixture.fake.sessions[metadata.ChatSessionID].pendingTurns {
		hostTurnID = id
	}
	fixture.fake.mu.Unlock()
	if hostTurnID == "" {
		t.Fatal("orphan prompt did not create a pending host turn")
	}

	_, promptsBefore, _, _, streamsBefore := fixture.fake.counts()
	if err := fixture.server.RecoverBotTurns(context.Background()); err != nil {
		t.Fatal(err)
	}
	fixture.fake.waitFor(t, 2*time.Second, "recovered host stream", func() bool {
		return fixture.fake.streamAttempts > streamsBefore
	})
	fixture.fake.completePendingTurns("recovered host answer")
	waitTurnStatus(t, fixture.server, controlTurnID, "completed")

	fixture.fake.mu.Lock()
	cancelInputs := append([]map[string]any(nil), fixture.fake.cancelInputs...)
	_, stillPending := fixture.fake.sessions[metadata.ChatSessionID].pendingTurns[hostTurnID]
	fixture.fake.mu.Unlock()
	if len(cancelInputs) != 0 {
		t.Fatalf("running host turn was cancelled instead of resumed: %v", cancelInputs)
	}
	_, promptsAfter, _, _, _ := fixture.fake.counts()
	if promptsAfter != promptsBefore {
		t.Fatalf("recovery duplicated the running host prompt: before=%d after=%d", promptsBefore, promptsAfter)
	}
	if stillPending {
		t.Fatalf("host turn %q did not complete", hostTurnID)
	}
	var response string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, controlTurnID).Scan(&response); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "recovered host answer") {
		t.Fatalf("response=%q", response)
	}
}

func TestInspectHostPromptScansEntireJournal(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	firstTurnID := promptHostWorkspaceTurn(t, fixture, "deep-journal-seed", "hello")
	waitTurnStatus(t, fixture.server, firstTurnID, "completed")
	_, _, _, _, _, _, seedMetadata := turnExecutionColumns(t, fixture.server, firstTurnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(seedMetadata)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("seed metadata=%q", seedMetadata)
	}

	controlTurnID := "c832ea1c-e8f7-4b53-a056-b1f2be4d2ef7"
	clientID := "yanhuo-bot-" + controlTurnID
	fixture.fake.mu.Lock()
	promptResult := fixture.fake.handlePromptLocked(map[string]any{
		"sessionId": metadata.ChatSessionID,
		"clientId":  clientID,
		"content": []any{map[string]any{
			"type": "text",
			"text": "wait-for-completion deep journal work",
		}},
	})
	session := fixture.fake.sessions[metadata.ChatSessionID]
	for turnID := range session.pendingTurns {
		fixture.fake.completeTurnLocked(session, turnID, "deep journal answer")
	}
	for index := 0; index < 10050; index++ {
		fixture.fake.appendEventLocked(session, map[string]any{
			"type":   "item",
			"turnId": "noise-turn",
			"item": map[string]any{
				"id":          "noise-item",
				"kind":        "reasoning",
				"text":        "noise",
				"startedAtMs": float64(1200),
			},
		})
	}
	fixture.fake.mu.Unlock()
	itemID, _ := promptResult["itemId"].(string)
	if itemID == "" {
		t.Fatalf("deep journal prompt did not land: %v", promptResult)
	}

	client := fixture.server.newHostAgentClient(fixture.orgID, fixture.machineID, fixture.userID)
	inspection, err := inspectHostPrompt(context.Background(), client, metadata.ChatSessionID, itemID, clientID)
	if err != nil {
		t.Fatal(err)
	}
	if inspection == nil || !inspection.Found || inspection.Status != "completed" || inspection.Answer != "deep journal answer" {
		t.Fatalf("inspection=%+v", inspection)
	}
}

func TestQueuedTurnWaitsForRecoveredRunningHostTurn(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	firstTurnID := promptHostWorkspaceTurn(t, fixture, "recovery-order-seed", "hello")
	waitTurnStatus(t, fixture.server, firstTurnID, "completed")
	_, _, _, _, _, _, seedMetadata := turnExecutionColumns(t, fixture.server, firstTurnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(seedMetadata)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("seed metadata=%q", seedMetadata)
	}

	runningTurnID := "4eb68084-90c9-493c-8bb1-7435f02f18c8"
	queuedTurnID := "94d7bb5d-6f24-4bc4-a02d-a0a9bb685364"
	clientID := "yanhuo-bot-" + runningTurnID
	fixture.fake.mu.Lock()
	promptResult := fixture.fake.handlePromptLocked(map[string]any{
		"sessionId": metadata.ChatSessionID,
		"clientId":  clientID,
		"content": []any{map[string]any{
			"type": "text",
			"text": "wait-for-completion recovered predecessor",
		}},
	})
	fixture.fake.mu.Unlock()
	itemID, _ := promptResult["itemId"].(string)
	if itemID == "" {
		t.Fatalf("running host prompt did not land: %v", promptResult)
	}

	runningMetadata := *metadata
	runningMetadata.HostTurnID = ""
	runningMetadata.HostPromptItemID = itemID
	runningMetadata.HostPromptStarted = true
	queuedMetadata := *metadata
	queuedMetadata.HostTurnID = ""
	queuedMetadata.HostPromptItemID = ""
	queuedMetadata.HostPromptStarted = false
	now := time.Now().UnixMilli()
	insertTurn := func(id, status, input string, created int64, metadata *hostWorkspaceTurnMetadata) {
		t.Helper()
		_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			id, fixture.orgID, fixture.agentID, fixture.sessionID, id+"-prompt", fixture.userID, status, input, created, created,
			"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1", encodeHostWorkspaceTurnMetadata(metadata))
		if err != nil {
			t.Fatal(err)
		}
	}
	insertTurn(runningTurnID, "running", "recovered predecessor", now, &runningMetadata)
	insertTurn(queuedTurnID, "queued", "queued after recovery", now+1, &queuedMetadata)

	_, promptsBefore, _, _, streamsBefore := fixture.fake.counts()
	if err := fixture.server.RecoverBotTurns(context.Background()); err != nil {
		t.Fatal(err)
	}
	fixture.fake.waitFor(t, 2*time.Second, "recovered predecessor stream", func() bool {
		return fixture.fake.streamAttempts > streamsBefore
	})
	time.Sleep(150 * time.Millisecond)
	_, promptsDuringRecovery, _, _, _ := fixture.fake.counts()
	if promptsDuringRecovery != promptsBefore {
		t.Fatalf("queued turn reached the host before the recovered predecessor finished: before=%d during=%d", promptsBefore, promptsDuringRecovery)
	}
	var queuedStatus string
	if err := fixture.auth.db.QueryRow(`SELECT status FROM agent_turns WHERE id=?`, queuedTurnID).Scan(&queuedStatus); err != nil {
		t.Fatal(err)
	}
	if queuedStatus != "queued" {
		t.Fatalf("queued status before predecessor completion=%q", queuedStatus)
	}

	fixture.fake.completePendingTurns("recovered predecessor answer")
	waitTurnStatus(t, fixture.server, runningTurnID, "completed")
	waitTurnStatus(t, fixture.server, queuedTurnID, "completed")
	_, promptsAfter, _, _, _ := fixture.fake.counts()
	if promptsAfter != promptsBefore+1 {
		t.Fatalf("host prompts before=%d after=%d; want exactly the queued prompt to be sent once", promptsBefore, promptsAfter)
	}
}

func TestCancelledRunnerDoesNotOverwriteTerminalRecovery(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	turnID := promptHostWorkspaceTurn(t, fixture, "terminal-recovery-race", "wait-for-completion terminal race")
	fixture.fake.waitFor(t, 2*time.Second, "host prompt", func() bool {
		return len(fixture.fake.promptInputs) == 1
	})
	finished := time.Now().UnixMilli()
	if _, err := fixture.auth.db.Exec(`UPDATE agent_turns SET status='completed',response_text=?,finished_at=?,updated_at=? WHERE id=?`, "adopted by recovery", finished, finished, turnID); err != nil {
		t.Fatal(err)
	}
	if !fixture.server.botTurns.interruptTurn(fixture.sessionID, turnID) {
		t.Fatal("runner was not registered")
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		fixture.server.botTurns.mu.Lock()
		_, registered := fixture.server.botTurns.cancels[fixture.sessionID]
		fixture.server.botTurns.mu.Unlock()
		if !registered {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("runner did not stop after cancellation")
		}
		time.Sleep(10 * time.Millisecond)
	}
	var status, response string
	if err := fixture.auth.db.QueryRow(`SELECT status,COALESCE(response_text,'') FROM agent_turns WHERE id=?`, turnID).Scan(&status, &response); err != nil {
		t.Fatal(err)
	}
	if status != "completed" || response != "adopted by recovery" {
		t.Fatalf("status=%q response=%q; cancelled runner overwrote terminal recovery", status, response)
	}
	rows, err := fixture.auth.db.Query(`SELECT payload FROM agent_session_events WHERE session_id=?`, fixture.sessionID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var payload string
		if err := rows.Scan(&payload); err != nil {
			t.Fatal(err)
		}
		var envelope struct {
			Type string `json:"type"`
			Turn struct {
				ID     string `json:"id"`
				Status string `json:"status"`
			} `json:"turn"`
		}
		if json.Unmarshal([]byte(payload), &envelope) == nil && envelope.Type == "turn" && envelope.Turn.ID == turnID && envelope.Turn.Status != "running" {
			t.Fatalf("losing runner mirrored terminal turn event after recovery: %s", payload)
		}
	}
}

func TestInterruptHostWorkspaceTurnWithoutRunnerCancelsHost(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	seedTurnID := promptHostWorkspaceTurn(t, fixture, "interrupt-no-runner-seed", "hello")
	waitTurnStatus(t, fixture.server, seedTurnID, "completed")
	_, _, _, _, _, _, seedMetadata := turnExecutionColumns(t, fixture.server, seedTurnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(seedMetadata)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("seed metadata=%q", seedMetadata)
	}

	controlTurnID := "7bd3f4d2-057d-4f2c-a4f8-6d2d412bf07d"
	clientID := "yanhuo-bot-" + controlTurnID
	fixture.fake.mu.Lock()
	promptResult := fixture.fake.handlePromptLocked(map[string]any{
		"sessionId": metadata.ChatSessionID,
		"clientId":  clientID,
		"content": []any{map[string]any{
			"type": "text",
			"text": "wait-for-completion cancel without runner",
		}},
	})
	var hostTurnID string
	for id := range fixture.fake.sessions[metadata.ChatSessionID].pendingTurns {
		hostTurnID = id
	}
	fixture.fake.mu.Unlock()
	if hostTurnID == "" {
		t.Fatalf("host prompt did not create a pending turn: %v", promptResult)
	}
	interruptMetadata := *metadata
	interruptMetadata.HostTurnID = hostTurnID
	interruptMetadata.HostPromptItemID, _ = promptResult["itemId"].(string)
	interruptMetadata.HostPromptStarted = true
	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		controlTurnID, fixture.orgID, fixture.agentID, fixture.sessionID, "interrupt-no-runner", fixture.userID, "running", "cancel without runner", now, now,
		"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1", encodeHostWorkspaceTurnMetadata(&interruptMetadata))
	if err != nil {
		t.Fatal(err)
	}
	_, err = fixture.server.interruptAgentTurnAPI(context.Background(), fixture.userID, fixture.agentID, fixture.sessionID, controlTurnID)
	if err != nil {
		t.Fatal(err)
	}
	waitTurnStatus(t, fixture.server, controlTurnID, "interrupted")
	cancel := fixture.fake.cancelInput(0)
	if cancel["turnId"] != hostTurnID {
		t.Fatalf("cancel input=%v want turn %q", cancel, hostTurnID)
	}
}

func TestHostWorkspaceCancelRequestRetriesAfterCancelLoopExhausted(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	seedTurnID := promptHostWorkspaceTurn(t, fixture, "cancel-durable-seed", "hello")
	waitTurnStatus(t, fixture.server, seedTurnID, "completed")
	_, _, _, _, _, _, seedMetadata := turnExecutionColumns(t, fixture.server, seedTurnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(seedMetadata)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("seed metadata=%q", seedMetadata)
	}

	controlTurnID := "f4fb55ef-805b-4631-a932-b22f2ee2c5f5"
	clientID := "yanhuo-bot-" + controlTurnID
	fixture.fake.mu.Lock()
	promptResult := fixture.fake.handlePromptLocked(map[string]any{
		"sessionId": metadata.ChatSessionID,
		"clientId":  clientID,
		"content": []any{map[string]any{
			"type": "text",
			"text": "wait-for-completion durable cancel retry",
		}},
	})
	var hostTurnID string
	for id := range fixture.fake.sessions[metadata.ChatSessionID].pendingTurns {
		hostTurnID = id
	}
	fixture.fake.mu.Unlock()
	if hostTurnID == "" {
		t.Fatalf("host prompt did not create a pending turn: %v", promptResult)
	}
	interruptMetadata := *metadata
	interruptMetadata.HostTurnID = hostTurnID
	interruptMetadata.HostPromptItemID, _ = promptResult["itemId"].(string)
	interruptMetadata.HostPromptStarted = true
	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		controlTurnID, fixture.orgID, fixture.agentID, fixture.sessionID, "cancel-durable-retry", fixture.userID, "running", "durable cancel retry", now, now,
		"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1", encodeHostWorkspaceTurnMetadata(&interruptMetadata))
	if err != nil {
		t.Fatal(err)
	}
	fixture.fake.mu.Lock()
	fixture.fake.failNextCancels = 10
	fixture.fake.mu.Unlock()

	if _, err := fixture.server.interruptAgentTurnAPI(context.Background(), fixture.userID, fixture.agentID, fixture.sessionID, controlTurnID); err != nil {
		t.Fatal(err)
	}
	waitTurnStatus(t, fixture.server, controlTurnID, "interrupted")
	var requestedAt, settledAt any
	if err := fixture.auth.db.QueryRow(`SELECT host_cancel_requested_at,host_cancel_settled_at FROM agent_turns WHERE id=?`, controlTurnID).Scan(&requestedAt, &settledAt); err != nil {
		t.Fatal(err)
	}
	if requestedAt == nil || settledAt != nil {
		t.Fatalf("cancel intent requested=%v settled=%v", requestedAt, settledAt)
	}
	_, _, _, cancelsBefore, _ := fixture.fake.counts()
	if cancelsBefore != 10 {
		t.Fatalf("injected cancellation failures consumed %d cancel attempts, want 10", cancelsBefore)
	}

	fixture.server.sweepHostWorkspaceCancelRequests(context.Background())
	_, _, _, cancelsAfter, _ := fixture.fake.counts()
	if cancelsAfter != cancelsBefore+1 {
		t.Fatalf("sweep cancel attempts before=%d after=%d, want exactly one retry", cancelsBefore, cancelsAfter)
	}
	if err := fixture.auth.db.QueryRow(`SELECT host_cancel_settled_at FROM agent_turns WHERE id=?`, controlTurnID).Scan(&settledAt); err != nil {
		t.Fatal(err)
	}
	if settledAt == nil {
		t.Fatal("successful cancellation retry did not settle the durable cancel intent")
	}
	cancel := fixture.fake.cancelInput(cancelsAfter - 1)
	if cancel["turnId"] != hostTurnID {
		t.Fatalf("retry cancel input=%v want turn %q", cancel, hostTurnID)
	}
}

func TestCancelRecoveredHostWorkspaceTurnSettlesBeforePromptStart(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	seedTurnID := promptHostWorkspaceTurn(t, fixture, "cancel-before-prompt-seed", "hello")
	waitTurnStatus(t, fixture.server, seedTurnID, "completed")
	_, _, _, _, _, _, seedMetadata := turnExecutionColumns(t, fixture.server, seedTurnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(seedMetadata)
	if !ok {
		t.Fatalf("seed metadata=%q", seedMetadata)
	}
	metadata.HostPromptStarted = false
	metadata.HostPromptItemID = ""
	metadata.HostTurnID = ""

	controlTurnID := "cancel-before-prompt-turn"
	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata,host_cancel_requested_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		controlTurnID, fixture.orgID, fixture.agentID, fixture.sessionID, "cancel-before-prompt", fixture.userID, "interrupted", "cancel before prompt", now, now,
		"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1", encodeHostWorkspaceTurnMetadata(metadata), now)
	if err != nil {
		t.Fatal(err)
	}
	_, _, _, cancelsBefore, _ := fixture.fake.counts()
	if err := fixture.server.cancelRecoveredHostWorkspaceTurn(context.Background(), controlTurnID, fixture.orgID, fixture.userID, fixture.machineID, encodeHostWorkspaceTurnMetadata(metadata)); err != nil {
		t.Fatal(err)
	}
	_, _, _, cancelsAfter, _ := fixture.fake.counts()
	if cancelsAfter != cancelsBefore {
		t.Fatalf("pre-prompt cancellation reached the host: before=%d after=%d", cancelsBefore, cancelsAfter)
	}
	var settledAt any
	if err := fixture.auth.db.QueryRow(`SELECT host_cancel_settled_at FROM agent_turns WHERE id=?`, controlTurnID).Scan(&settledAt); err != nil {
		t.Fatal(err)
	}
	if settledAt == nil {
		t.Fatal("pre-prompt cancellation intent did not settle")
	}
}

func TestInterruptHostWorkspaceTurnRetriesFailedCancel(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	turnID := promptHostWorkspaceTurn(t, fixture, "interrupt-cancel-retry", "wait-for-completion cancel retry")
	fixture.fake.waitFor(t, 2*time.Second, "host turn to start", func() bool {
		for _, session := range fixture.fake.sessions {
			if len(session.pendingTurns) > 0 {
				return true
			}
		}
		return false
	})
	fixture.fake.mu.Lock()
	fixture.fake.failNextCancels = 1
	fixture.fake.mu.Unlock()

	if _, err := fixture.server.interruptAgentTurnAPI(context.Background(), fixture.userID, fixture.agentID, fixture.sessionID, turnID); err != nil {
		t.Fatal(err)
	}
	waitTurnStatus(t, fixture.server, turnID, "interrupted")
	fixture.fake.waitFor(t, 2*time.Second, "cancel retry", func() bool {
		return len(fixture.fake.cancelInputs) >= 2
	})
	first := fixture.fake.cancelInput(0)
	second := fixture.fake.cancelInput(1)
	if first["turnId"] == "" || first["turnId"] != second["turnId"] {
		t.Fatalf("cancel retries targeted different turns: first=%v second=%v", first, second)
	}
	fixture.fake.waitFor(t, 2*time.Second, "host turn interruption", func() bool {
		for _, session := range fixture.fake.sessions {
			if len(session.pendingTurns) == 0 {
				return true
			}
		}
		return false
	})
}

func TestRecoverBotTurnsRestoresPendingApproval(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	seedTurnID := promptHostWorkspaceTurn(t, fixture, "recover-approval-seed", "hello")
	waitTurnStatus(t, fixture.server, seedTurnID, "completed")
	_, _, _, _, _, _, seedMetadata := turnExecutionColumns(t, fixture.server, seedTurnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(seedMetadata)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("seed metadata=%q", seedMetadata)
	}

	controlTurnID := "0c6b0f6d-1f46-4c94-9f79-b936bc733ca6"
	clientID := "yanhuo-bot-" + controlTurnID
	fixture.fake.mu.Lock()
	promptResult := fixture.fake.handlePromptLocked(map[string]any{
		"sessionId": metadata.ChatSessionID,
		"clientId":  clientID,
		"content": []any{map[string]any{
			"type": "text",
			"text": "approval-needed after restart",
		}},
	})
	fixture.fake.mu.Unlock()
	itemID, _ := promptResult["itemId"].(string)
	if itemID == "" {
		t.Fatalf("approval host prompt did not land: %v", promptResult)
	}

	approvalMetadata := *metadata
	approvalMetadata.HostTurnID = ""
	approvalMetadata.HostPromptItemID = itemID
	approvalMetadata.HostPromptStarted = true
	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		controlTurnID, fixture.orgID, fixture.agentID, fixture.sessionID, "recover-approval-prompt", fixture.userID, "running", "approval-needed after restart", now, now,
		"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1", encodeHostWorkspaceTurnMetadata(&approvalMetadata))
	if err != nil {
		t.Fatal(err)
	}
	if err := fixture.server.RecoverBotTurns(context.Background()); err != nil {
		t.Fatal(err)
	}
	var approvalID string
	fixture.fake.waitFor(t, 2*time.Second, "mirrored recovered approval", func() bool {
		rows, err := fixture.auth.db.Query(`SELECT payload FROM agent_session_events WHERE session_id=? AND payload LIKE '%approval_request%' ORDER BY seq DESC`, fixture.sessionID)
		if err != nil {
			return false
		}
		defer rows.Close()
		for rows.Next() {
			var payload string
			if rows.Scan(&payload) != nil {
				continue
			}
			var envelope struct {
				TurnID string `json:"turnId"`
				Item   struct {
					ID     string `json:"id"`
					Status string `json:"status"`
				} `json:"item"`
			}
			if json.Unmarshal([]byte(payload), &envelope) == nil && envelope.TurnID == controlTurnID && envelope.Item.Status == "pending" {
				approvalID = envelope.Item.ID
				return true
			}
		}
		return false
	})
	if approvalID == "" {
		t.Fatal("no pending approval mirrored after recovery")
	}
	_, err = fixture.server.respondAgentSessionApproval(context.Background(), fixture.userID, fixture.sessionID, approvalID, map[string]any{"type": "accept"})
	if err != nil {
		t.Fatalf("respond recovered approval: %v", err)
	}
	waitTurnStatus(t, fixture.server, controlTurnID, "completed")
	approval := fixture.fake.approvalInput(0)
	decision, _ := approval["decision"].(map[string]any)
	if approval["approvalId"] != approvalID || decision["type"] != "accept" {
		t.Fatalf("approval input=%v want id %q accept", approval, approvalID)
	}
	_, _, _, cancels, _ := fixture.fake.counts()
	if cancels != 0 {
		t.Fatalf("approval turn was cancelled during recovery")
	}
}

func TestRecoverBotTurnsUsesRecordedHostTurnID(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	firstTurnID := promptHostWorkspaceTurn(t, fixture, "recover-recorded-seed", "hello")
	waitTurnStatus(t, fixture.server, firstTurnID, "completed")
	_, _, _, _, _, _, seedMetadata := turnExecutionColumns(t, fixture.server, firstTurnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(seedMetadata)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("seed metadata=%q", seedMetadata)
	}

	controlTurnID := "recover-recorded-turn"
	clientID := "yanhuo-bot-" + controlTurnID
	fixture.fake.mu.Lock()
	promptResult := fixture.fake.handlePromptLocked(map[string]any{
		"sessionId": metadata.ChatSessionID,
		"clientId":  clientID,
		"content": []any{map[string]any{
			"type": "text",
			"text": "wait-for-completion recorded orphan",
		}},
	})
	var hostTurnID string
	for id := range fixture.fake.sessions[metadata.ChatSessionID].pendingTurns {
		hostTurnID = id
	}
	fixture.fake.mu.Unlock()
	if hostTurnID == "" || promptResult["itemId"] == "" {
		t.Fatalf("orphan prompt did not create a pending host turn: %v", promptResult)
	}

	orphanMetadata := *metadata
	orphanMetadata.HostTurnID = hostTurnID
	orphanMetadata.HostPromptItemID, _ = promptResult["itemId"].(string)
	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		controlTurnID, fixture.orgID, fixture.agentID, fixture.sessionID, "recover-recorded-prompt", fixture.userID, "running", "orphaned input", now, now,
		"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1", encodeHostWorkspaceTurnMetadata(&orphanMetadata))
	if err != nil {
		t.Fatal(err)
	}
	countGetItems := func() int {
		fixture.fake.mu.Lock()
		defer fixture.fake.mu.Unlock()
		count := 0
		for _, path := range fixture.fake.httpPaths {
			if path == "/chat-v3/trpc/getItems" {
				count++
			}
		}
		return count
	}
	getItemsBefore := countGetItems()
	_, promptsBefore, _, _, streamsBefore := fixture.fake.counts()
	if err := fixture.server.RecoverBotTurns(context.Background()); err != nil {
		t.Fatal(err)
	}
	fixture.fake.waitFor(t, 2*time.Second, "recovered recorded host stream", func() bool {
		return fixture.fake.streamAttempts > streamsBefore
	})
	fixture.fake.completePendingTurns("recorded host answer")
	waitTurnStatus(t, fixture.server, controlTurnID, "completed")
	_, promptsAfter, _, cancels, _ := fixture.fake.counts()
	if promptsAfter != promptsBefore || cancels != 0 {
		t.Fatalf("recorded host turn was duplicated or cancelled: prompts before=%d after=%d cancels=%d", promptsBefore, promptsAfter, cancels)
	}
	if countGetItems() != getItemsBefore+2 {
		t.Fatalf("recorded host turn recovery should inspect before reattaching: before=%d after=%d", getItemsBefore, countGetItems())
	}
	_, _, _, _, _, _, finalMetadataRaw := turnExecutionColumns(t, fixture.server, controlTurnID)
	finalMetadata, ok := decodeHostWorkspaceTurnMetadata(finalMetadataRaw)
	if !ok || finalMetadata.HostTurnID != hostTurnID {
		t.Fatalf("final host turn metadata=%q want host turn %q", finalMetadataRaw, hostTurnID)
	}
}

func TestRecoverBotTurnsAdoptsCompletedHostWorkspaceResult(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	firstTurnID := promptHostWorkspaceTurn(t, fixture, "recover-complete-seed", "hello")
	waitTurnStatus(t, fixture.server, firstTurnID, "completed")
	_, _, _, _, _, _, seedMetadata := turnExecutionColumns(t, fixture.server, firstTurnID)
	metadata, ok := decodeHostWorkspaceTurnMetadata(seedMetadata)
	if !ok || metadata.ChatSessionID == "" {
		t.Fatalf("seed metadata=%q", seedMetadata)
	}

	controlTurnID := "recover-completed-turn"
	clientID := "yanhuo-bot-" + controlTurnID
	fixture.fake.mu.Lock()
	promptResult := fixture.fake.handlePromptLocked(map[string]any{
		"sessionId": metadata.ChatSessionID,
		"clientId":  clientID,
		"content": []any{map[string]any{
			"type": "text",
			"text": "finished during restart",
		}},
	})
	fixture.fake.mu.Unlock()
	itemID, _ := promptResult["itemId"].(string)
	if itemID == "" {
		t.Fatalf("completed prompt did not land on host: %v", promptResult)
	}

	completedMetadata := *metadata
	completedMetadata.HostTurnID = ""
	completedMetadata.HostPromptItemID = itemID
	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		controlTurnID, fixture.orgID, fixture.agentID, fixture.sessionID, "recover-completed-prompt", fixture.userID, "running", "finished during restart", now, now,
		"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1", encodeHostWorkspaceTurnMetadata(&completedMetadata))
	if err != nil {
		t.Fatal(err)
	}

	if err := fixture.server.RecoverBotTurns(context.Background()); err != nil {
		t.Fatal(err)
	}
	waitTurnStatus(t, fixture.server, controlTurnID, "completed")
	var response string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(response_text,'') FROM agent_turns WHERE id=?`, controlTurnID).Scan(&response); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(response, "host answer: finished during restart") {
		t.Fatalf("response=%q", response)
	}
	_, _, _, cancels, _ := fixture.fake.counts()
	if cancels != 0 {
		t.Fatalf("completed host turn was cancelled during recovery: cancels=%d", cancels)
	}
}

func TestQueuedBotTurnStartStateRequiresFIFOOrder(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	now := time.Now().UnixMilli()
	insertQueued := func(id string, createdAt int64) {
		t.Helper()
		_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			id, fixture.orgID, fixture.agentID, fixture.sessionID, id+"-prompt", fixture.userID, "queued", "queued fifo", createdAt, createdAt,
			"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1")
		if err != nil {
			t.Fatal(err)
		}
	}
	olderID := "22222222-2222-4222-8222-222222222222"
	newerID := "11111111-1111-4111-8111-111111111111"
	insertQueued(olderID, now)
	insertQueued(newerID, now)

	allowed, waiting := fixture.server.queuedBotTurnStartState(context.Background(), fixture.sessionID, olderID)
	if !allowed || !waiting {
		t.Fatalf("older state allowed=%v waiting=%v", allowed, waiting)
	}
	allowed, waiting = fixture.server.queuedBotTurnStartState(context.Background(), fixture.sessionID, newerID)
	if allowed || !waiting {
		t.Fatalf("newer state before older completion allowed=%v waiting=%v", allowed, waiting)
	}
	if _, err := fixture.auth.db.Exec(`UPDATE agent_turns SET status='completed',finished_at=?,updated_at=? WHERE id=?`, now+2, now+2, olderID); err != nil {
		t.Fatal(err)
	}
	allowed, waiting = fixture.server.queuedBotTurnStartState(context.Background(), fixture.sessionID, newerID)
	if !allowed || !waiting {
		t.Fatalf("newer state after older completion allowed=%v waiting=%v", allowed, waiting)
	}
	if _, err := fixture.auth.db.Exec(`UPDATE agent_turns SET status='interrupted',finished_at=?,updated_at=? WHERE id=?`, now+3, now+3, newerID); err != nil {
		t.Fatal(err)
	}
	allowed, waiting = fixture.server.queuedBotTurnStartState(context.Background(), fixture.sessionID, newerID)
	if allowed || waiting {
		t.Fatalf("interrupted state allowed=%v waiting=%v", allowed, waiting)
	}
}

func TestConcurrentQueuedTurnsStartOneAtATimeInFIFOOrder(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	now := time.Now().UnixMilli()
	insertQueued := func(id, input string, createdAt int64) {
		t.Helper()
		_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			id, fixture.orgID, fixture.agentID, fixture.sessionID, id+"-prompt", fixture.userID, "queued", input, createdAt, createdAt,
			"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1")
		if err != nil {
			t.Fatal(err)
		}
	}
	olderID := "33333333-3333-4333-8333-333333333333"
	newerID := "44444444-4444-4444-8444-444444444444"
	insertQueued(olderID, "wait-for-completion older concurrent", now)
	insertQueued(newerID, "wait-for-completion newer concurrent", now+1)

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		fixture.server.runBotTurn(newerID)
	}()
	go func() {
		defer wg.Done()
		fixture.server.runBotTurn(olderID)
	}()
	t.Cleanup(func() {
		fixture.fake.completePendingTurns("cleanup concurrent answer")
	})

	fixture.fake.waitFor(t, 2*time.Second, "first concurrent host prompt", func() bool {
		return len(fixture.fake.promptInputs) == 1
	})
	time.Sleep(150 * time.Millisecond)
	_, prompts, _, _, _ := fixture.fake.counts()
	if prompts != 1 {
		t.Fatalf("concurrent queued turns reached the host together: prompts=%d", prompts)
	}
	firstPrompt := fixture.fake.promptInput(0)
	if firstPrompt["clientId"] != "yanhuo-bot-"+olderID {
		t.Fatalf("first prompt clientId=%v want older turn %q", firstPrompt["clientId"], olderID)
	}
	var newerStatus string
	if err := fixture.auth.db.QueryRow(`SELECT status FROM agent_turns WHERE id=?`, newerID).Scan(&newerStatus); err != nil {
		t.Fatal(err)
	}
	if newerStatus != "queued" {
		t.Fatalf("newer turn status while older runs=%q", newerStatus)
	}

	fixture.fake.completePendingTurns("older concurrent answer")
	waitTurnStatus(t, fixture.server, olderID, "completed")
	fixture.fake.waitFor(t, 2*time.Second, "second concurrent host prompt", func() bool {
		return len(fixture.fake.promptInputs) == 2
	})
	secondPrompt := fixture.fake.promptInput(1)
	if secondPrompt["clientId"] != "yanhuo-bot-"+newerID {
		t.Fatalf("second prompt clientId=%v want newer turn %q", secondPrompt["clientId"], newerID)
	}
	fixture.fake.completePendingTurns("newer concurrent answer")
	waitTurnStatus(t, fixture.server, newerID, "completed")
	wg.Wait()
}

func TestInterruptedQueuedTurnDoesNotResumeWhenRunnerStarts(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		"cancelled-before-start-turn", fixture.orgID, fixture.agentID, fixture.sessionID, "cancelled-before-start-prompt", fixture.userID, "interrupted", "do not run", now, now,
		"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1")
	if err != nil {
		t.Fatal(err)
	}
	fixture.server.runBotTurn("cancelled-before-start-turn")
	waitTurnStatus(t, fixture.server, "cancelled-before-start-turn", "interrupted")
	_, prompts, _, _, _ := fixture.fake.counts()
	if prompts != 0 {
		t.Fatalf("cancelled queued turn reached the host: prompts=%d", prompts)
	}
}

func TestInterruptAgentTurnAPIScopesToRequestedTurn(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	firstTurn := promptHostWorkspaceTurn(t, fixture, "interrupt-scope-first", "wait-for-completion first")
	fixture.fake.waitFor(t, 2*time.Second, "first host prompt", func() bool {
		return len(fixture.fake.promptInputs) == 1
	})
	secondTurn := promptHostWorkspaceTurn(t, fixture, "interrupt-scope-second", "queued second")
	if _, err := fixture.server.interruptAgentTurnAPI(context.Background(), fixture.userID, fixture.agentID, fixture.sessionID, secondTurn); err != nil {
		t.Fatal(err)
	}
	var firstStatus, secondStatus string
	if err := fixture.auth.db.QueryRow(`SELECT status FROM agent_turns WHERE id=?`, firstTurn).Scan(&firstStatus); err != nil {
		t.Fatal(err)
	}
	if err := fixture.auth.db.QueryRow(`SELECT status FROM agent_turns WHERE id=?`, secondTurn).Scan(&secondStatus); err != nil {
		t.Fatal(err)
	}
	if secondStatus != "interrupted" {
		t.Fatalf("second status=%q want interrupted", secondStatus)
	}
	var cancelRequested any
	if err := fixture.auth.db.QueryRow(`SELECT host_cancel_requested_at FROM agent_turns WHERE id=?`, secondTurn).Scan(&cancelRequested); err != nil {
		t.Fatal(err)
	}
	if cancelRequested != nil {
		t.Fatalf("queued host turn gained a host cancel intent before any host work existed: %v", cancelRequested)
	}
	if firstStatus != "running" {
		t.Fatalf("first status=%q want running; interrupt leaked across turns", firstStatus)
	}
	fixture.fake.completePendingTurns("first answer")
	waitTurnStatus(t, fixture.server, firstTurn, "completed")
}

func TestRecoveredHostWorkspaceTurnTimesOutWhenHostStaysOffline(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	oldTimeout := recoveredHostWorkspaceOfflineTimeout
	recoveredHostWorkspaceOfflineTimeout = 0
	defer func() { recoveredHostWorkspaceOfflineTimeout = oldTimeout }()
	turnID := "8f35e9d6-35a2-4eb6-9141-bdb912db5f6f"
	now := time.Now().UnixMilli()
	metadata := newHostWorkspaceTurnMetadata(botExecutionTarget{
		Kind:        "host-workspace",
		MachineID:   "offline-machine",
		ProjectID:   "project-1",
		WorkspaceID: "ws-1",
		Harness:     "yanhuo-coder-acp",
	})
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		turnID, fixture.orgID, fixture.agentID, fixture.sessionID, "offline-recovery-prompt", fixture.userID, "running", "offline work", now, now,
		"host-workspace", "host-workspace", "offline-machine", "project-1", "ws-1", encodeHostWorkspaceTurnMetadata(metadata))
	if err != nil {
		t.Fatal(err)
	}
	fixture.server.waitForRecoveredHostWorkspaceTurn(context.Background(), recoveredBotTurn{
		id:               turnID,
		sessionID:        fixture.sessionID,
		agentID:          fixture.agentID,
		organizationID:   fixture.orgID,
		actingUserID:     fixture.userID,
		executionKind:    "host-workspace",
		executionMachine: "offline-machine",
		executorMetadata: encodeHostWorkspaceTurnMetadata(metadata),
		startedAt:        now,
	})
	var status, turnError string
	if err := fixture.auth.db.QueryRow(`SELECT status,COALESCE(error,'') FROM agent_turns WHERE id=?`, turnID).Scan(&status, &turnError); err != nil {
		t.Fatal(err)
	}
	if status != "interrupted" || !strings.Contains(turnError, "timed out waiting for the host machine") {
		t.Fatalf("status=%q error=%q", status, turnError)
	}
}

func TestSweepHostWorkspaceCancelSettlesUnrecoverableMetadata(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	controlTurnID := "cancel-corrupt-metadata-turn"
	now := time.Now().UnixMilli()
	_, err := fixture.auth.db.Exec(`INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_project_id,execution_workspace_id,executor_metadata,host_cancel_requested_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		controlTurnID, fixture.orgID, fixture.agentID, fixture.sessionID, "cancel-corrupt-metadata", fixture.userID, "interrupted", "cancel corrupt metadata", now, now,
		"host-workspace", "host-workspace", fixture.machineID, "project-1", "ws-1", "not-json", now)
	if err != nil {
		t.Fatal(err)
	}
	_, _, _, cancelsBefore, _ := fixture.fake.counts()
	fixture.server.sweepHostWorkspaceCancelRequests(context.Background())
	_, _, _, cancelsAfter, _ := fixture.fake.counts()
	if cancelsAfter != cancelsBefore {
		t.Fatalf("corrupt metadata cancellation reached the host: before=%d after=%d", cancelsBefore, cancelsAfter)
	}
	var settledAt any
	if err := fixture.auth.db.QueryRow(`SELECT host_cancel_settled_at FROM agent_turns WHERE id=?`, controlTurnID).Scan(&settledAt); err != nil {
		t.Fatal(err)
	}
	if settledAt == nil {
		t.Fatal("corrupt metadata cancellation intent did not settle")
	}
}

func TestFindMirroredHostApprovalIsNotLimitedToRecentNoise(t *testing.T) {
	fixture := newHostWorkspaceFixture(t, nil)
	approvalID := "approval-beyond-noise"
	turnID := "turn-beyond-noise"
	approvalPayload := fmt.Sprintf(`{"type":"item","turnId":%q,"item":{"id":%q,"kind":"approval_request","status":"pending"}}`, turnID, approvalID)
	if _, err := fixture.auth.db.Exec(`INSERT INTO agent_session_events(session_id,epoch,seq,ts,payload) VALUES(?,?,?,?,?)`, fixture.sessionID, agentSessionEpoch, 1, time.Now().UnixMilli(), approvalPayload); err != nil {
		t.Fatal(err)
	}
	for seq := 2; seq <= 1101; seq++ {
		payload := fmt.Sprintf(`{"type":"item","turnId":"noise","item":{"id":"noise-%d","kind":"text","status":"completed"}}`, seq)
		if _, err := fixture.auth.db.Exec(`INSERT INTO agent_session_events(session_id,epoch,seq,ts,payload) VALUES(?,?,?,?,?)`, fixture.sessionID, agentSessionEpoch, seq, time.Now().UnixMilli(), payload); err != nil {
			t.Fatal(err)
		}
	}
	foundTurnID, status, err := fixture.server.findMirroredHostApproval(context.Background(), fixture.sessionID, approvalID)
	if err != nil {
		t.Fatal(err)
	}
	if foundTurnID != turnID || status != "pending" {
		t.Fatalf("approval lookup turn=%q status=%q, want %q pending", foundTurnID, status, turnID)
	}
}
