package control

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/coder/websocket"
)

const hostChatAgentDefaultMode = "agent-default"

var errHostChatStreamReset = errors.New("host chat stream reset")

type hostWorkspaceTurnRequest struct {
	OrganizationID      string
	ActingUserID        string
	SessionID           string
	TurnID              string
	Input               string
	Environment         botEnvironment
	ExecutorMetadata    string
	Progress            func(string, string)
	InteractiveApproval bool
}

type hostChatTurnError struct {
	Message      string `json:"message"`
	Kind         string `json:"kind"`
	Detail       string `json:"detail"`
	LoginCommand string `json:"loginCommand"`
}

type hostChatTurn struct {
	ID            string             `json:"id"`
	Status        string             `json:"status"`
	Error         *hostChatTurnError `json:"error"`
	StartedAtMs   float64            `json:"startedAtMs"`
	CompletedAtMs float64            `json:"completedAtMs"`
}

type hostChatEnvelope struct {
	V         int              `json:"v"`
	SessionID string           `json:"sessionId"`
	Cursor    *hostChatCursor  `json:"cursor"`
	TS        float64          `json:"ts"`
	Event     json.RawMessage  `json:"event"`
	Delta     json.RawMessage  `json:"delta"`
	Reset     *hostStreamReset `json:"reset"`
}

type hostStreamReset struct {
	Reason string `json:"reason"`
}

type hostChatDurableEvent struct {
	Type    string          `json:"type"`
	Item    json.RawMessage `json:"item"`
	TurnID  string          `json:"turnId"`
	Turn    *hostChatTurn   `json:"turn"`
	Session json.RawMessage `json:"session"`
}

type hostChatSessionState struct {
	Status           string `json:"status"`
	HarnessSessionID string `json:"harnessSessionId"`
}

type hostChatItem struct {
	ID            string          `json:"id"`
	Kind          string          `json:"kind"`
	ParentItemID  string          `json:"parentItemId"`
	ClientID      string          `json:"clientId"`
	Text          string          `json:"text"`
	Status        string          `json:"status"`
	Queued        bool            `json:"queued"`
	Discarded     bool            `json:"discarded"`
	Title         string          `json:"title"`
	TargetItemID  string          `json:"targetItemId"`
	Decision      json.RawMessage `json:"decision"`
	StartedAtMs   float64         `json:"startedAtMs"`
	CompletedAtMs float64         `json:"completedAtMs"`
}

type hostChatDelta struct {
	Type   string `json:"type"`
	ItemID string `json:"itemId"`
	Append string `json:"append"`
}

type hostCollectedText struct {
	itemID      string
	durableText string
	deltaText   string
	completed   bool
}

func (m *hostCollectedText) text() string {
	return m.durableText + m.deltaText
}

type hostCollectedApproval struct {
	id             string
	title          string
	status         string
	rejectionSent  bool
	rejectionError string
}

type hostTurnMirror struct {
	item  func(map[string]any)
	delta func(map[string]any)
}

type hostTurnCollection struct {
	promptItemID        string
	promptTurnID        string
	promptTurnListener  func(string)
	promptTurnNotified  bool
	promptSeq           int64
	mirror              *hostTurnMirror
	autoRejectApprovals bool
	sessionDied         bool
	promptDiscarded     bool
	turnStatus          string
	turnError           *hostChatTurnError
	turns               map[string]hostChatTurn
	messages            map[string]*hostCollectedText
	messageOrder        []string
	reasoning           map[string]*hostCollectedText
	reasonOrder         []string
	approvals           map[string]*hostCollectedApproval
	mirroredItems       map[string]bool
	lastCursor          *hostChatCursor
	resetReason         string
}

func newHostTurnCollection(promptItemID string) *hostTurnCollection {
	return &hostTurnCollection{
		promptItemID:        promptItemID,
		autoRejectApprovals: true,
		turns:               map[string]hostChatTurn{},
		messages:            map[string]*hostCollectedText{},
		reasoning:           map[string]*hostCollectedText{},
		approvals:           map[string]*hostCollectedApproval{},
		mirroredItems:       map[string]bool{},
	}
}

func hostChatTerminalStatus(status string) bool {
	return status == "completed" || status == "failed" || status == "interrupted"
}

func (c *hostTurnCollection) complete() bool {
	return c.sessionDied || c.promptDiscarded || (c.promptTurnID != "" && hostChatTerminalStatus(c.turnStatus))
}

func appendOrderedText(entries map[string]*hostCollectedText, order []string, item *hostChatItem) []string {
	entry := entries[item.ID]
	if entry == nil {
		entry = &hostCollectedText{itemID: item.ID}
		entries[item.ID] = entry
		order = append(order, item.ID)
	}
	entry.durableText = item.Text
	entry.deltaText = ""
	if item.CompletedAtMs != 0 {
		entry.completed = true
	}
	return order
}

func (c *hostTurnCollection) processTextItem(item *hostChatItem) {
	if item.ParentItemID != "" {
		return
	}
	switch item.Kind {
	case "agent_message":
		c.messageOrder = appendOrderedText(c.messages, c.messageOrder, item)
	case "reasoning":
		c.reasonOrder = appendOrderedText(c.reasoning, c.reasonOrder, item)
	}
}

func (c *hostTurnCollection) processDelta(delta *hostChatDelta) {
	if delta.Type != "text" || delta.ItemID == "" || delta.Append == "" {
		return
	}
	if entry := c.messages[delta.ItemID]; entry != nil {
		entry.deltaText += delta.Append
		return
	}
	if entry := c.reasoning[delta.ItemID]; entry != nil {
		entry.deltaText += delta.Append
	}
}

func (c *hostTurnCollection) processApproval(item *hostChatItem) {
	approval := c.approvals[item.ID]
	if approval == nil {
		approval = &hostCollectedApproval{id: item.ID}
		c.approvals[item.ID] = approval
	}
	approval.title = item.Title
	approval.status = item.Status
}

func (c *hostTurnCollection) processEnvelope(envelope *hostChatEnvelope) error {
	seq := int64(0)
	if envelope.Cursor != nil {
		cursor := *envelope.Cursor
		c.lastCursor = &cursor
		seq = int64(cursor.Seq)
	}
	if envelope.Reset != nil {
		c.resetReason = envelope.Reset.Reason
		return errHostChatStreamReset
	}
	if len(envelope.Delta) != 0 && string(envelope.Delta) != "null" {
		var delta hostChatDelta
		if json.Unmarshal(envelope.Delta, &delta) == nil {
			c.processDelta(&delta)
			if c.mirror != nil && c.mirror.delta != nil && (delta.Type == "tool_input" || delta.Type == "terminal") {
				var object map[string]any
				if json.Unmarshal(envelope.Delta, &object) == nil {
					c.mirror.delta(object)
				}
			}
		}
		return nil
	}
	if len(envelope.Event) == 0 || string(envelope.Event) == "null" {
		return nil
	}
	var event hostChatDurableEvent
	if err := json.Unmarshal(envelope.Event, &event); err != nil {
		return nil
	}
	switch event.Type {
	case "session":
		if len(event.Session) == 0 || c.promptSeq == 0 || seq < c.promptSeq || hostChatTerminalStatus(c.turnStatus) {
			return nil
		}
		var session hostChatSessionState
		if json.Unmarshal(event.Session, &session) == nil && session.Status == "dead" {
			c.sessionDied = true
			c.turnStatus = "failed"
			c.turnError = &hostChatTurnError{Message: "host chat session died before the turn completed", Kind: "host_stopped"}
		}
	case "turn":
		if event.Turn == nil || event.Turn.ID == "" {
			return nil
		}
		c.turns[event.Turn.ID] = *event.Turn
		if event.Turn.ID == c.promptTurnID {
			c.turnStatus = event.Turn.Status
			c.turnError = event.Turn.Error
		}
	case "item":
		if len(event.Item) == 0 {
			return nil
		}
		var item hostChatItem
		if json.Unmarshal(event.Item, &item) != nil || item.ID == "" {
			return nil
		}
		if item.ID == c.promptItemID && item.Kind == "user_message" {
			if c.promptSeq == 0 || seq < c.promptSeq {
				c.promptSeq = seq
			}
			if item.Discarded {
				c.promptDiscarded = true
				c.turnStatus = "interrupted"
			}
			if event.TurnID != "" && !item.Queued && !item.Discarded {
				c.promptTurnID = event.TurnID
				if turn, ok := c.turns[event.TurnID]; ok {
					c.turnStatus = turn.Status
					c.turnError = turn.Error
					if !c.promptTurnNotified && c.promptTurnListener != nil {
						c.promptTurnNotified = true
						c.promptTurnListener(event.TurnID)
					}
				}
			}
		}
		if c.promptTurnID == "" || event.TurnID != c.promptTurnID {
			return nil
		}
		if item.Kind == "approval_request" {
			c.processApproval(&item)
		}
		if c.mirror != nil && c.mirror.item != nil {
			switch item.Kind {
			case "tool_call", "plan", "approval_request", "notice":
				mirrorKey := item.Kind + ":" + item.ID + ":" + string(event.Item)
				if !c.mirroredItems[mirrorKey] {
					var object map[string]any
					if json.Unmarshal(event.Item, &object) == nil {
						c.mirroredItems[mirrorKey] = true
						c.mirror.item(object)
					}
				}
			}
		}
		if item.Kind == "agent_message" || item.Kind == "reasoning" {
			c.processTextItem(&item)
		}
	}
	return nil
}

func joinCollectedText(entries map[string]*hostCollectedText, order []string) string {
	parts := make([]string, 0, len(order))
	for _, itemID := range order {
		entry := entries[itemID]
		if entry == nil {
			continue
		}
		text := strings.TrimSpace(entry.text())
		if text != "" {
			parts = append(parts, text)
		}
	}
	return strings.Join(parts, "\n\n")
}

func (c *hostTurnCollection) answer() string {
	return joinCollectedText(c.messages, c.messageOrder)
}

func (c *hostTurnCollection) thinking() string {
	return joinCollectedText(c.reasoning, c.reasonOrder)
}

func (c *hostTurnCollection) terminalFailure() error {
	if c.turnError != nil && strings.TrimSpace(c.turnError.Message) != "" {
		return errors.New(c.turnError.Message)
	}
	return fmt.Errorf("host agent turn ended with status %q", c.turnStatus)
}

func copyHostCursor(cursor *hostChatCursor) *hostChatCursor {
	if cursor == nil {
		return nil
	}
	copy := *cursor
	return &copy
}

func rejectPendingHostApprovals(ctx context.Context, client *hostAgentClient, sessionID string, collection *hostTurnCollection) error {
	var firstErr error
	for _, approval := range collection.approvals {
		if approval.status != "pending" || approval.rejectionSent {
			continue
		}
		if err := client.respondToApproval(ctx, sessionID, approval.id, map[string]any{"type": "cancel"}); err != nil {
			approval.rejectionError = err.Error()
			if firstErr == nil {
				firstErr = fmt.Errorf("reject host approval %q: %w", approval.id, err)
			}
			continue
		}
		approval.rejectionSent = true
	}
	return firstErr
}

func consumeHostTurnStream(ctx context.Context, conn *websocket.Conn, client *hostAgentClient, sessionID string, collection *hostTurnCollection, progress func(string, string)) (int, error) {
	processed := 0
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return processed, err
		}
		var envelope hostChatEnvelope
		if err := json.Unmarshal(data, &envelope); err != nil || envelope.V != 1 {
			continue
		}
		processErr := collection.processEnvelope(&envelope)
		if processErr != nil {
			return processed, processErr
		}
		processed++
		if collection.autoRejectApprovals {
			if err := rejectPendingHostApprovals(ctx, client, sessionID, collection); err != nil {
				return processed, err
			}
		}
		if progress != nil {
			answer, thinking := collection.answer(), collection.thinking()
			if answer != "" || thinking != "" {
				progress(answer, thinking)
			}
		}
		if collection.complete() {
			return processed, nil
		}
	}
}

func scanDiscoveredHostPrompt(envelopes []hostChatEnvelope, promptItemID, clientID string) (turnID, itemID string, queued, discarded, started, found bool) {
	startedTurns := map[string]bool{}
	for _, envelope := range envelopes {
		if len(envelope.Event) == 0 {
			continue
		}
		var event hostChatDurableEvent
		if json.Unmarshal(envelope.Event, &event) == nil && event.Type == "turn" && event.Turn != nil {
			startedTurns[event.Turn.ID] = true
		}
	}
	for index := len(envelopes) - 1; index >= 0; index-- {
		envelope := envelopes[index]
		if len(envelope.Event) == 0 {
			continue
		}
		var event hostChatDurableEvent
		if json.Unmarshal(envelope.Event, &event) != nil || event.Type != "item" || len(event.Item) == 0 {
			continue
		}
		var item hostChatItem
		if json.Unmarshal(event.Item, &item) != nil {
			continue
		}
		if item.Kind == "user_message" && (item.ID == promptItemID || (clientID != "" && item.ClientID == clientID)) {
			return event.TurnID, item.ID, item.Queued, item.Discarded, startedTurns[event.TurnID], true
		}
	}
	return "", "", false, false, false, false
}

func discoverHostPrompt(ctx context.Context, client *hostAgentClient, sessionID, promptItemID, clientID string) (turnID, itemID string, queued, discarded, started, found bool) {
	envelopes := []hostChatEnvelope{}
	var before *hostChatCursor
	for pageIndex := 0; pageIndex < 3; pageIndex++ {
		raw, err := client.getItemsBefore(ctx, sessionID, before, 500)
		if err != nil || len(raw) == 0 {
			break
		}
		var page struct {
			OK         bool               `json:"ok"`
			Envelopes  []hostChatEnvelope `json:"envelopes"`
			NextBefore *hostChatCursor    `json:"nextBefore"`
		}
		if json.Unmarshal(raw, &page) != nil || !page.OK {
			break
		}
		envelopes = append(page.Envelopes, envelopes...)
		if turnID, itemID, queued, discarded, started, found := scanDiscoveredHostPrompt(envelopes, promptItemID, clientID); found {
			return turnID, itemID, queued, discarded, started, true
		}
		if page.NextBefore == nil || len(page.Envelopes) == 0 {
			break
		}
		before = page.NextBefore
	}
	return "", "", false, false, false, false
}

func cancelHostTurnAfterContext(ctx context.Context, client *hostAgentClient, sessionID, promptItemID, clientID string, promptQueued bool, collection *hostTurnCollection) {
	cancelCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	discoveredTurnID, discoveredItemID, discoveredQueued, discoveredDiscarded, discoveredStarted, discoveredFound := discoverHostPrompt(cancelCtx, client, sessionID, promptItemID, clientID)
	if discoveredDiscarded {
		return
	}
	removeItemID := ""
	if discoveredQueued {
		removeItemID = discoveredItemID
	} else if promptQueued && !discoveredFound {
		removeItemID = promptItemID
	}
	removalFailed := false
	if removeItemID != "" {
		if err := client.removeQueuedPrompt(cancelCtx, sessionID, removeItemID); err == nil {
			return
		}
		removalFailed = true
	}
	turnID := collection.promptTurnID
	if turnID != "" {
		if _, started := collection.turns[turnID]; !started {
			turnID = ""
		}
	}
	if turnID == "" && (removalFailed || (discoveredTurnID != "" && !discoveredQueued && !discoveredStarted)) {
	settleLoop:
		for attempt := 0; attempt < 5 && turnID == ""; attempt++ {
			latestTurnID, latestItemID, latestQueued, latestDiscarded, latestStarted, _ := discoverHostPrompt(cancelCtx, client, sessionID, promptItemID, clientID)
			if latestDiscarded {
				return
			}
			if latestQueued && latestItemID != "" {
				if err := client.removeQueuedPrompt(cancelCtx, sessionID, latestItemID); err == nil {
					return
				}
			} else if latestTurnID != "" && latestStarted {
				turnID = latestTurnID
				break
			}
			select {
			case <-cancelCtx.Done():
				break settleLoop
			case <-time.After(100 * time.Millisecond):
			}
		}
	}
	if turnID == "" {
		turnID = discoveredTurnID
	}
	if turnID == "" {
		return
	}
	_ = client.cancelTurn(cancelCtx, sessionID, turnID)
}

func (c *hostAgentClient) collectTurn(ctx context.Context, sessionID, epoch, promptItemID, clientID string, promptQueued bool, progress func(string, string), mirror *hostTurnMirror, interactiveApproval bool, promptTurnListener func(string)) (*hostTurnCollection, error) {
	collection := newHostTurnCollection(promptItemID)
	collection.promptTurnListener = promptTurnListener
	collection.mirror = mirror
	collection.autoRejectApprovals = !interactiveApproval
	var since *hostChatCursor
	if epoch != "" {
		since = &hostChatCursor{Epoch: epoch, Seq: 0}
	}
	failures := 0
	for {
		if ctx.Err() != nil {
			cancelHostTurnAfterContext(ctx, c, sessionID, promptItemID, clientID, promptQueued, collection)
			return collection, ctx.Err()
		}
		conn, err := c.openStream(ctx, sessionID, since)
		if err != nil {
			failures++
			if failures >= 5 {
				return collection, fmt.Errorf("host chat stream reconnect failed repeatedly: %w", err)
			}
			select {
			case <-ctx.Done():
				cancelHostTurnAfterContext(ctx, c, sessionID, promptItemID, clientID, promptQueued, collection)
				return collection, ctx.Err()
			case <-time.After(100 * time.Millisecond):
			}
			continue
		}
		if collection.autoRejectApprovals {
			if approvalErr := rejectPendingHostApprovals(ctx, c, sessionID, collection); approvalErr != nil {
				_ = conn.Close(websocket.StatusNormalClosure, "bot approval rejection retry")
				failures++
				if failures >= 5 {
					return collection, approvalErr
				}
				select {
				case <-ctx.Done():
					cancelHostTurnAfterContext(ctx, c, sessionID, promptItemID, clientID, promptQueued, collection)
					return collection, ctx.Err()
				case <-time.After(100 * time.Millisecond):
				}
				continue
			}
		}
		processedEnvelopes, consumeErr := consumeHostTurnStream(ctx, conn, c, sessionID, collection, progress)
		err = consumeErr
		_ = conn.Close(websocket.StatusNormalClosure, "bot turn collection closed")
		if processedEnvelopes > 0 {
			failures = 0
		}
		if collection.complete() {
			return collection, nil
		}
		if ctx.Err() != nil {
			cancelHostTurnAfterContext(ctx, c, sessionID, promptItemID, clientID, promptQueued, collection)
			return collection, ctx.Err()
		}
		if errors.Is(err, errHostChatStreamReset) {
			since = nil
			resetReason := collection.resetReason
			collection.resetReason = ""
			failures++
			if failures >= 5 {
				return collection, fmt.Errorf("host chat stream reset repeatedly: %s", resetReason)
			}
			continue
		}
		if collection.lastCursor != nil {
			since = copyHostCursor(collection.lastCursor)
		} else if epoch != "" {
			since = &hostChatCursor{Epoch: epoch, Seq: 0}
		} else {
			since = nil
		}
		failures++
		if failures >= 5 {
			if err == nil {
				err = errors.New("host chat stream closed before the turn completed")
			}
			return collection, fmt.Errorf("host chat stream closed before the turn completed: %w", err)
		}
		select {
		case <-ctx.Done():
			cancelHostTurnAfterContext(ctx, c, sessionID, promptItemID, clientID, promptQueued, collection)
			return collection, ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

type hostChatSessionBinding struct {
	SessionID        string
	Epoch            string
	HarnessSessionID string
	ReusedLive       bool
	Resumed          bool
}

func hostMetadataMatchesTarget(metadata *hostWorkspaceTurnMetadata, target botExecutionTarget) bool {
	if metadata == nil {
		return false
	}
	stored := metadata.Target
	return stored.MachineID == target.MachineID &&
		stored.WorkspaceID == target.WorkspaceID &&
		stored.ProjectID == target.ProjectID &&
		stored.Harness == target.Harness &&
		stored.AgentConfigID == target.AgentConfigID &&
		stored.ModeID == target.ModeID &&
		stored.ModelID == target.ModelID &&
		stored.EffortID == target.EffortID
}

func createHostSessionInput(target botExecutionTarget, resume *hostChatResumeInput) hostChatCreateSessionInput {
	modeID := target.ModeID
	if modeID == "" {
		modeID = hostChatAgentDefaultMode
	}
	return hostChatCreateSessionInput{
		WorkspaceID:   target.WorkspaceID,
		Harness:       target.Harness,
		AgentConfigID: target.AgentConfigID,
		ModeID:        modeID,
		ModelID:       target.ModelID,
		EffortID:      target.EffortID,
		Resume:        resume,
	}
}

func hostSessionRowMatchesTarget(row *hostChatSessionRow, target botExecutionTarget) bool {
	if row == nil || row.ScopeID != target.WorkspaceID || row.Harness != target.Harness {
		return false
	}
	return target.AgentConfigID == "" || row.AgentConfigID == target.AgentConfigID
}

func bindHostWorkspaceSession(ctx context.Context, client *hostAgentClient, target botExecutionTarget, metadata *hostWorkspaceTurnMetadata) (*hostChatSessionBinding, error) {
	var storedRow *hostChatSessionRow
	if metadata.ChatSessionID != "" {
		state, err := client.getSession(ctx, metadata.ChatSessionID)
		if err != nil {
			return nil, fmt.Errorf("read durable host chat session %q: %w", metadata.ChatSessionID, err)
		}
		if hostSessionRowMatchesTarget(state.Session, target) {
			storedRow = state.Session
			if state.Live && storedRow.Status != "dead" {
				return &hostChatSessionBinding{
					SessionID:        state.Session.SessionID,
					Epoch:            state.Session.Epoch,
					HarnessSessionID: state.Session.HarnessSessionID,
					ReusedLive:       true,
				}, nil
			}
		}
	}
	if storedRow == nil && metadata.HarnessSessionID != "" {
		rows, listErr := client.listSessions(ctx, target.WorkspaceID, 200)
		if listErr == nil {
			for index := range rows {
				row := &rows[index]
				if row.HarnessSessionID == metadata.HarnessSessionID && hostSessionRowMatchesTarget(row, target) {
					storedRow = row
					if row.Live && row.Status != "dead" {
						return &hostChatSessionBinding{
							SessionID:        row.SessionID,
							Epoch:            row.Epoch,
							HarnessSessionID: row.HarnessSessionID,
							ReusedLive:       true,
						}, nil
					}
					break
				}
			}
		}
	}

	var resume *hostChatResumeInput
	if storedRow != nil {
		harnessSessionID := storedRow.HarnessSessionID
		if harnessSessionID == "" {
			harnessSessionID = metadata.HarnessSessionID
		}
		if harnessSessionID != "" {
			resume = &hostChatResumeInput{HarnessSessionID: harnessSessionID, ReplacesSessionID: storedRow.SessionID}
		}
	}
	created, err := client.createSession(ctx, createHostSessionInput(target, resume))
	if err != nil {
		return nil, fmt.Errorf("create host chat session: %w", err)
	}
	binding := &hostChatSessionBinding{SessionID: created.SessionID, Epoch: created.Epoch, Resumed: resume != nil}
	if state, err := client.getSession(ctx, created.SessionID); err == nil && state.Session != nil {
		binding.HarnessSessionID = state.Session.HarnessSessionID
		if state.Session.Epoch != "" {
			binding.Epoch = state.Session.Epoch
		}
	}
	return binding, nil
}

func (s *Server) inheritHostWorkspaceSessionMetadata(ctx context.Context, sessionID, excludeTurnID string, metadata *hostWorkspaceTurnMetadata, target botExecutionTarget) {
	if metadata == nil || (metadata.ChatSessionID != "" && metadata.HarnessSessionID != "") {
		return
	}
	rows, err := s.auth.db.QueryContext(ctx, `SELECT COALESCE(executor_metadata,'') FROM agent_turns WHERE session_id=? AND execution_kind=? AND id<>? AND COALESCE(executor_metadata,'')<>'' ORDER BY created_at DESC,id DESC LIMIT 8`, sessionID, botExecutionTargetHostWorkspace, excludeTurnID)
	if err != nil {
		return
	}
	defer rows.Close()
	for rows.Next() {
		var raw string
		if rows.Scan(&raw) != nil {
			continue
		}
		previous, ok := decodeHostWorkspaceTurnMetadata(raw)
		if !ok || !hostMetadataMatchesTarget(previous, target) {
			continue
		}
		if metadata.ChatSessionID == "" {
			metadata.ChatSessionID = previous.ChatSessionID
			metadata.HarnessSessionID = previous.HarnessSessionID
		} else if metadata.HarnessSessionID == "" && previous.ChatSessionID == metadata.ChatSessionID {
			metadata.HarnessSessionID = previous.HarnessSessionID
		}
		if metadata.ChatSessionID != "" && metadata.HarnessSessionID != "" {
			return
		}
	}
}

func refreshHostWorkspaceMetadata(ctx context.Context, client *hostAgentClient, metadata *hostWorkspaceTurnMetadata) {
	if metadata.ChatSessionID == "" {
		return
	}
	state, err := client.getSession(ctx, metadata.ChatSessionID)
	if err != nil || state.Session == nil {
		return
	}
	if state.Session.HarnessSessionID != "" {
		metadata.HarnessSessionID = state.Session.HarnessSessionID
	}
}

func (s *Server) executeHostWorkspaceTurn(ctx context.Context, request hostWorkspaceTurnRequest) (*botGenerationResult, error) {
	env := request.Environment
	target := env.Target
	if err := validateHostWorkspaceTarget(target); err != nil {
		return nil, err
	}
	probe, err := s.probeHostWorkspaceExecution(ctx, request.ActingUserID, request.OrganizationID, env)
	if err != nil {
		return nil, err
	}
	metadata, ok := decodeHostWorkspaceTurnMetadata(request.ExecutorMetadata)
	if !ok || !hostMetadataMatchesTarget(metadata, target) {
		metadata = newHostWorkspaceTurnMetadata(target)
	}
	metadata.Target = target
	s.inheritHostWorkspaceSessionMetadata(ctx, request.SessionID, request.TurnID, metadata, target)
	result := &botGenerationResult{
		Environment:      env,
		Probe:            probe,
		ExecutorKind:     hostWorkspaceChannel,
		ModelID:          target.ModelID,
		ProviderID:       "host-service",
		ExecutorMetadata: encodeHostWorkspaceTurnMetadata(metadata),
	}
	persistMetadata := func() {
		result.ExecutorMetadata = encodeHostWorkspaceTurnMetadata(metadata)
		writeCtx, cancelWrite := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
		defer cancelWrite()
		_, _ = s.auth.db.ExecContext(writeCtx, `UPDATE agent_turns SET executor_metadata=? WHERE id=?`, result.ExecutorMetadata, request.TurnID)
	}

	client := s.newHostAgentClient(request.OrganizationID, target.MachineID, request.ActingUserID)
	if _, _, err := hostWorkspaceAgentConfig(ctx, client, target); err != nil {
		return result, err
	}
	if _, _, err := validateHostWorkspaceCatalogSelection(ctx, client, target); err != nil {
		return result, err
	}
	binding, err := bindHostWorkspaceSession(ctx, client, target, metadata)
	if err != nil {
		return result, err
	}
	metadata.ChatSessionID = binding.SessionID
	if binding.HarnessSessionID != "" {
		metadata.HarnessSessionID = binding.HarnessSessionID
	}
	persistMetadata()

	clientID := "yanhuo-bot-" + request.TurnID
	prompt, err := client.prompt(ctx, binding.SessionID, clientID, []hostChatUserContent{{Type: "text", Text: request.Input}})
	if err != nil {
		cancelHostTurnAfterContext(ctx, client, binding.SessionID, "", clientID, false, newHostTurnCollection(""))
		if ctx.Err() != nil {
			return result, ctx.Err()
		}
		return result, fmt.Errorf("send host chat prompt: %w", err)
	}
	metadata.HostPromptItemID = prompt.ItemID
	persistMetadata()
	progress := throttleBotProgress(request.Progress, 140*time.Millisecond)
	var mirror *hostTurnMirror
	if request.SessionID != "" {
		mirror = &hostTurnMirror{
			item: func(item map[string]any) {
				itemID, _ := item["id"].(string)
				if itemID == "" {
					return
				}
				_, _ = s.appendAgentSessionEvent(ctx, request.SessionID, map[string]any{
					"type":   "item",
					"item":   item,
					"turnId": request.TurnID,
				}, nowMillis(), true)
			},
			delta: func(delta map[string]any) {
				s.agentHub.broadcast(request.SessionID, map[string]any{
					"v":         1,
					"sessionId": request.SessionID,
					"ts":        nowMillis(),
					"delta":     delta,
				})
			},
		}
	}
	collection, err := client.collectTurn(ctx, binding.SessionID, binding.Epoch, prompt.ItemID, clientID, prompt.Queued, progress, mirror, request.InteractiveApproval, func(hostTurnID string) {
		metadata.HostTurnID = hostTurnID
		persistMetadata()
	})
	if err != nil && !errors.Is(err, context.Canceled) {
		if collection == nil {
			collection = newHostTurnCollection(prompt.ItemID)
		}
		cancelHostTurnAfterContext(ctx, client, binding.SessionID, prompt.ItemID, clientID, prompt.Queued, collection)
	}
	if collection != nil && request.Progress != nil {
		request.Progress(collection.answer(), collection.thinking())
	}
	refreshCtx, refreshCancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	refreshHostWorkspaceMetadata(refreshCtx, client, metadata)
	refreshCancel()
	result.ExecutorMetadata = encodeHostWorkspaceTurnMetadata(metadata)
	if err != nil {
		return result, err
	}
	result.Thinking = collection.thinking()
	result.Answer = collection.answer()
	switch collection.turnStatus {
	case "completed":
		if strings.TrimSpace(result.Answer) == "" {
			result.Answer = "Host agent completed without a text answer."
		}
		return result, nil
	case "interrupted":
		return result, fmt.Errorf("host agent turn interrupted: %w", context.Canceled)
	case "failed":
		return result, collection.terminalFailure()
	default:
		return result, fmt.Errorf("host agent turn ended without a terminal status")
	}
}

func validHostApprovalDecision(input any) (map[string]any, error) {
	decision, ok := input.(map[string]any)
	if !ok {
		return nil, newTRPCError("BAD_REQUEST", "decision is required", 400)
	}
	decisionType, _ := decision["type"].(string)
	switch decisionType {
	case "accept", "accept_for_session", "decline", "cancel":
	case "option":
		optionID, _ := decision["optionId"].(string)
		if optionID == "" {
			return nil, newTRPCError("BAD_REQUEST", "decision.optionId is required", 400)
		}
	case "form":
		values, ok := decision["values"].(map[string]any)
		if !ok {
			return nil, newTRPCError("BAD_REQUEST", "decision.values is required", 400)
		}
		for _, value := range values {
			switch typed := value.(type) {
			case string:
			case []any:
				for _, entry := range typed {
					if _, ok := entry.(string); !ok {
						return nil, newTRPCError("BAD_REQUEST", "decision.values entries must be strings", 400)
					}
				}
			case []string:
			default:
				return nil, newTRPCError("BAD_REQUEST", "decision.values must contain strings or string arrays", 400)
			}
		}
	default:
		return nil, newTRPCError("BAD_REQUEST", "unsupported approval decision type", 400)
	}
	copy := make(map[string]any, len(decision))
	for key, value := range decision {
		copy[key] = value
	}
	return copy, nil
}

func (s *Server) findMirroredHostApproval(ctx context.Context, sessionID, approvalID string) (string, string, error) {
	rows, err := s.auth.db.QueryContext(ctx, `SELECT payload FROM agent_session_events WHERE session_id=? AND epoch=? ORDER BY seq DESC LIMIT 1000`, sessionID, agentSessionEpoch)
	if err != nil {
		return "", "", err
	}
	defer rows.Close()
	for rows.Next() {
		var payload string
		if err := rows.Scan(&payload); err != nil {
			return "", "", err
		}
		var envelope struct {
			Type   string `json:"type"`
			TurnID string `json:"turnId"`
			Item   struct {
				ID     string `json:"id"`
				Kind   string `json:"kind"`
				Status string `json:"status"`
			} `json:"item"`
		}
		if json.Unmarshal([]byte(payload), &envelope) != nil {
			continue
		}
		if envelope.Type == "item" && envelope.Item.Kind == "approval_request" && envelope.Item.ID == approvalID {
			if envelope.TurnID == "" {
				return "", "", newTRPCError("CONFLICT", "approval is not attached to a bot turn", 409)
			}
			return envelope.TurnID, envelope.Item.Status, rows.Err()
		}
	}
	if err := rows.Err(); err != nil {
		return "", "", err
	}
	return "", "", newTRPCError("NOT_FOUND", "approval request not found in this session", 404)
}

func (s *Server) respondAgentSessionApproval(ctx context.Context, userID, sessionID, approvalID string, decisionInput any) (map[string]any, error) {
	if strings.TrimSpace(approvalID) == "" {
		return nil, newTRPCError("BAD_REQUEST", "approvalId is required", 400)
	}
	decision, err := validHostApprovalDecision(decisionInput)
	if err != nil {
		return nil, err
	}
	session, err := s.sessionForUser(ctx, userID, sessionID)
	if err != nil {
		return nil, err
	}
	turnID, status, err := s.findMirroredHostApproval(ctx, sessionID, approvalID)
	if err != nil {
		return nil, err
	}
	if status != "" && status != "pending" {
		return nil, newTRPCError("CONFLICT", "approval request has already been answered", 409)
	}
	var metadataRaw string
	err = s.auth.db.QueryRowContext(ctx, `SELECT COALESCE(executor_metadata,'') FROM agent_turns WHERE id=? AND session_id=?`, turnID, sessionID).Scan(&metadataRaw)
	if err == sql.ErrNoRows {
		return nil, newTRPCError("NOT_FOUND", "approval turn not found", 404)
	}
	if err != nil {
		return nil, err
	}
	metadata, ok := decodeHostWorkspaceTurnMetadata(metadataRaw)
	if !ok || metadata.ChatSessionID == "" || metadata.Target.MachineID == "" {
		return nil, newTRPCError("BAD_REQUEST", "approval is not backed by a host-workspace turn", 400)
	}
	hasHost, err := s.auth.UserHasHost(ctx, userID, session.OrganizationID, metadata.Target.MachineID)
	if err != nil {
		return nil, err
	}
	if !hasHost {
		return nil, newTRPCError("FORBIDDEN", "Not authorized for this host machine", 403)
	}
	client := s.newHostAgentClient(session.OrganizationID, metadata.Target.MachineID, userID)
	if err := client.respondToApproval(ctx, metadata.ChatSessionID, approvalID, decision); err != nil {
		return nil, err
	}
	return map[string]any{"responded": true}, nil
}
