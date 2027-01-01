package control

import (
	"context"
	"crypto/sha256"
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

type hostPromptRecoveryError struct {
	message string
}

func (e *hostPromptRecoveryError) Error() string {
	return e.message
}

func (e *hostPromptRecoveryError) Is(target error) bool {
	return target == context.Canceled
}

func newHostPromptRecoveryError(message string) error {
	return &hostPromptRecoveryError{message: message}
}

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
	// Attach turns the bot turn into a takeover of an existing host chat
	// session (typically one the desktop created). No new host session is
	// created and no prompt is sent: the turn only mirrors the host journal
	// and follows the session's running turn until it settles.
	Attach *hostSessionAttachRequest
}

// hostSessionAttachRequest names the host chat-v3 session to take over.
type hostSessionAttachRequest struct {
	ChatSessionID string
	// Harness is optional. When set, a session running another harness is
	// rejected; when empty, the session's own harness is adopted.
	Harness string
}

type hostChatTurnError struct {
	Message      string `json:"message"`
	Kind         string `json:"kind"`
	Detail       string `json:"detail"`
	LoginCommand string `json:"loginCommand"`
}

// hostChatTurnUsage mirrors the optional usage object host chat-v3 turn
// events carry (see packages/chat/src/protocol/envelope.ts upstream). Every
// field is optional on the wire; zero means "not reported", never a
// fabricated measurement.
type hostChatTurnUsage struct {
	InputTokens           float64 `json:"inputTokens"`
	CachedInputTokens     float64 `json:"cachedInputTokens"`
	CacheWriteInputTokens float64 `json:"cacheWriteInputTokens,omitempty"`
	OutputTokens          float64 `json:"outputTokens"`
	CostUsd               float64 `json:"costUsd,omitempty"`
	Granularity           string  `json:"granularity,omitempty"`
}

type hostChatTurn struct {
	ID            string             `json:"id"`
	Status        string             `json:"status"`
	Error         *hostChatTurnError `json:"error"`
	Usage         *hostChatTurnUsage `json:"usage,omitempty"`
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
	Content       json.RawMessage `json:"content"`
	Status        string          `json:"status"`
	Queued        bool            `json:"queued"`
	Discarded     bool            `json:"discarded"`
	Title         string          `json:"title"`
	TargetItemID  string          `json:"targetItemId"`
	Reason        string          `json:"reason"`
	Decision      json.RawMessage `json:"decision"`
	Options       json.RawMessage `json:"options"`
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
	pendingSince   time.Time
	rejectionSent  bool
	rejectionError string
}

const defaultHostDMApprovalTimeout = 30 * time.Minute

var hostDMApprovalTimeout = defaultHostDMApprovalTimeout

func getHostDMApprovalTimeout() time.Duration {
	return parsePositiveTimeoutSeconds("YH_BOT_APPROVAL_TIMEOUT_SECONDS", hostDMApprovalTimeout)
}

var errHostApprovalTimeout = errors.New("host approval timed out")

type hostApprovalTimeoutError struct {
	timeout time.Duration
	cause   error
}

func (e *hostApprovalTimeoutError) Error() string {
	msg := fmt.Sprintf("私聊审批超时（超过 %s 未处理），已自动取消审批并结束当前回合", formatBotTimeout(e.timeout))
	if e.cause != nil {
		return msg + "：" + e.cause.Error()
	}
	return msg
}

func (e *hostApprovalTimeoutError) Unwrap() error { return errHostApprovalTimeout }

type hostTurnMirror struct {
	item  func(map[string]any)
	delta func(map[string]any)
}

type hostTurnCollection struct {
	promptItemID       string
	promptClientID     string
	promptQueued       bool
	epoch              string
	promptTurnID       string
	promptTurnListener func(string)
	promptTurnNotified bool
	promptSeq          int64
	// attached marks a collection that follows a turn the bot did not start.
	// Its promptSeq is never set (no prompt item exists), so session-level
	// events must not be gated on it.
	attached            bool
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
	if item.Status == "pending" {
		if approval.pendingSince.IsZero() {
			approval.pendingSince = time.Now()
		}
	} else {
		approval.pendingSince = time.Time{}
	}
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
		if len(event.Session) == 0 || (c.promptSeq == 0 && !c.attached) || seq < c.promptSeq || hostChatTerminalStatus(c.turnStatus) {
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
		// Usage is only attached to some turn events; merge instead of
		// overwriting so a later bare status flip cannot erase real numbers.
		if event.Turn.Usage == nil {
			if previous, seen := c.turns[event.Turn.ID]; seen && previous.Usage != nil {
				event.Turn.Usage = previous.Usage
			}
		}
		c.turns[event.Turn.ID] = *event.Turn
		if event.Turn.ID == c.promptTurnID {
			c.turnStatus = event.Turn.Status
			c.turnError = event.Turn.Error
			if !c.promptTurnNotified && c.promptTurnListener != nil {
				c.promptTurnNotified = true
				c.promptTurnListener(event.Turn.ID)
			}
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
			case "user_message":
				// A taken-over turn was asked by another client (the desktop);
				// mirror that prompt so the bot transcript shows what the
				// turn is answering.
				if c.attached && !c.mirroredItems["user_message:"+item.ID] {
					var object map[string]any
					if json.Unmarshal(event.Item, &object) == nil {
						c.mirroredItems["user_message:"+item.ID] = true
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

// usage returns the token usage the host reported for the followed turn, or
// a zero value when the host never reported any. Session-granularity reports
// are deliberately ignored: attributing whole-session usage to one turn
// would double-count, and fabricated numbers are worse than none (RFC §3.6).
func (c *hostTurnCollection) usage() botTurnUsage {
	if c == nil || c.promptTurnID == "" {
		return botTurnUsage{}
	}
	turn, ok := c.turns[c.promptTurnID]
	if !ok || turn.Usage == nil {
		return botTurnUsage{}
	}
	if turn.Usage.Granularity == "session" {
		return botTurnUsage{}
	}
	return usageFromHostTurnUsage(turn.Usage)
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

func earliestPendingApprovalDeadline(collection *hostTurnCollection, timeout time.Duration) (time.Time, bool) {
	if collection.autoRejectApprovals || timeout <= 0 {
		return time.Time{}, false
	}
	var earliest time.Time
	for _, approval := range collection.approvals {
		if approval.status != "pending" || approval.rejectionSent {
			continue
		}
		since := approval.pendingSince
		if since.IsZero() {
			since = time.Now()
			approval.pendingSince = since
		}
		deadline := since.Add(timeout)
		if earliest.IsZero() || deadline.Before(earliest) {
			earliest = deadline
		}
	}
	if earliest.IsZero() {
		return time.Time{}, false
	}
	return earliest, true
}

func consumeHostTurnStream(ctx context.Context, conn *websocket.Conn, client *hostAgentClient, sessionID string, collection *hostTurnCollection, progress func(string, string)) (int, error) {
	processed := 0
	approvalTimeout := getHostDMApprovalTimeout()
	for {
		readCtx := ctx
		readCancel := func() {}
		hasTimer := false
		if deadline, ok := earliestPendingApprovalDeadline(collection, approvalTimeout); ok {
			if !time.Now().Before(deadline) {
				cancelErr := rejectPendingHostApprovals(ctx, client, sessionID, collection)
				return processed, &hostApprovalTimeoutError{timeout: approvalTimeout, cause: cancelErr}
			}
			readCtx, readCancel = context.WithDeadline(ctx, deadline)
			hasTimer = true
		}
		_, data, err := conn.Read(readCtx)
		deadlineHit := hasTimer && ctx.Err() == nil && errors.Is(readCtx.Err(), context.DeadlineExceeded)
		readCancel()
		if deadlineHit {
			cancelErr := rejectPendingHostApprovals(ctx, client, sessionID, collection)
			return processed, &hostApprovalTimeoutError{timeout: approvalTimeout, cause: cancelErr}
		}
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

func readHostPromptJournal(ctx context.Context, client *hostAgentClient, sessionID, promptItemID, clientID string) ([]hostChatEnvelope, bool, error) {
	envelopes := []hostChatEnvelope{}
	var before *hostChatCursor
	for {
		raw, err := client.getItemsBefore(ctx, sessionID, before, 500)
		if err != nil {
			return nil, false, err
		}
		if len(raw) == 0 {
			break
		}
		var page struct {
			OK         bool               `json:"ok"`
			Reset      string             `json:"reset"`
			Envelopes  []hostChatEnvelope `json:"envelopes"`
			NextBefore *hostChatCursor    `json:"nextBefore"`
		}
		if err := json.Unmarshal(raw, &page); err != nil {
			return nil, false, fmt.Errorf("decode host chat journal page: %w", err)
		}
		if !page.OK {
			if page.Reset != "" {
				return nil, false, fmt.Errorf("host chat journal unavailable: %s", page.Reset)
			}
			return nil, false, errors.New("host chat journal page was not ok")
		}
		envelopes = append(page.Envelopes, envelopes...)
		if _, _, _, _, _, found := scanDiscoveredHostPrompt(envelopes, promptItemID, clientID); found {
			return envelopes, true, nil
		}
		if page.NextBefore == nil || len(page.Envelopes) == 0 {
			break
		}
		if before != nil && (page.NextBefore.Epoch != before.Epoch || page.NextBefore.Seq >= before.Seq) {
			return nil, false, fmt.Errorf("host chat journal pagination did not advance at %s:%d", before.Epoch, before.Seq)
		}
		before = page.NextBefore
	}
	return envelopes, false, nil
}

func discoverHostPrompt(ctx context.Context, client *hostAgentClient, sessionID, promptItemID, clientID string) (turnID, itemID string, queued, discarded, started, found bool, err error) {
	envelopes, journalFound, err := readHostPromptJournal(ctx, client, sessionID, promptItemID, clientID)
	if err != nil {
		return "", "", false, false, false, false, err
	}
	if !journalFound {
		return "", "", false, false, false, false, nil
	}
	turnID, itemID, queued, discarded, started, found = scanDiscoveredHostPrompt(envelopes, promptItemID, clientID)
	return turnID, itemID, queued, discarded, started, found, nil
}

type hostPromptInspection struct {
	TurnID     string
	ItemID     string
	Queued     bool
	Discarded  bool
	Started    bool
	Found      bool
	Status     string
	Answer     string
	Thinking   string
	Error      string
	Collection *hostTurnCollection
}

func inspectHostPrompt(ctx context.Context, client *hostAgentClient, sessionID, promptItemID, clientID string) (*hostPromptInspection, error) {
	envelopes, journalFound, err := readHostPromptJournal(ctx, client, sessionID, promptItemID, clientID)
	if err != nil {
		return nil, err
	}
	turnID, itemID, queued, discarded, started, found := scanDiscoveredHostPrompt(envelopes, promptItemID, clientID)
	inspection := &hostPromptInspection{
		TurnID:    turnID,
		ItemID:    itemID,
		Queued:    queued,
		Discarded: discarded,
		Started:   started,
		Found:     found && journalFound,
	}
	if !inspection.Found {
		return inspection, nil
	}
	collection := newHostTurnCollection(itemID)
	for index := range envelopes {
		if processErr := collection.processEnvelope(&envelopes[index]); processErr != nil && !errors.Is(processErr, errHostChatStreamReset) {
			return nil, processErr
		}
	}
	inspection.Collection = collection
	inspection.Status = collection.turnStatus
	if inspection.Status == "" && inspection.TurnID != "" {
		if turn, ok := collection.turns[inspection.TurnID]; ok {
			inspection.Status = turn.Status
		}
	}
	inspection.Answer = collection.answer()
	inspection.Thinking = collection.thinking()
	if collection.turnError != nil {
		inspection.Error = collection.turnError.Message
	}
	return inspection, nil
}

func cancelHostTurnAfterContext(ctx context.Context, client *hostAgentClient, sessionID, promptItemID, clientID string, promptQueued bool, collection *hostTurnCollection) error {
	cancelCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	collectionTurnID := ""
	if collection != nil {
		collectionTurnID = collection.promptTurnID
	}
	var lastErr error
	for attempt := 0; attempt < 5; attempt++ {
		if promptItemID == "" && clientID == "" {
			if collectionTurnID == "" {
				return nil
			}
			if err := client.cancelTurn(cancelCtx, sessionID, collectionTurnID); err == nil {
				return nil
			} else {
				lastErr = err
			}
			select {
			case <-cancelCtx.Done():
				if lastErr != nil {
					logRequest("host turn cancellation ended after %v: %v", cancelCtx.Err(), lastErr)
					return lastErr
				}
				return cancelCtx.Err()
			case <-time.After(100 * time.Millisecond):
			}
			continue
		}
		discoveredTurnID, discoveredItemID, discoveredQueued, discoveredDiscarded, _, discoveredFound, discoverErr := discoverHostPrompt(cancelCtx, client, sessionID, promptItemID, clientID)
		if discoverErr != nil {
			lastErr = discoverErr
		} else {
			if discoveredDiscarded {
				return nil
			}
			if discoveredQueued {
				if err := client.removeQueuedPrompt(cancelCtx, sessionID, discoveredItemID); err == nil {
					return nil
				} else {
					lastErr = err
				}
			} else if discoveredFound && discoveredTurnID != "" {
				if err := client.cancelTurn(cancelCtx, sessionID, discoveredTurnID); err == nil {
					return nil
				} else {
					lastErr = err
				}
			} else if !discoveredFound && collectionTurnID == "" && !(promptQueued && promptItemID != "") {
				return nil
			}
		}
		if collectionTurnID != "" {
			if err := client.cancelTurn(cancelCtx, sessionID, collectionTurnID); err == nil {
				return nil
			} else {
				lastErr = err
			}
		}
		if !discoveredFound && promptQueued && promptItemID != "" {
			if err := client.removeQueuedPrompt(cancelCtx, sessionID, promptItemID); err == nil {
				return nil
			} else {
				lastErr = err
			}
		}
		select {
		case <-cancelCtx.Done():
			if lastErr != nil {
				logRequest("host turn cancellation ended after %v: %v", cancelCtx.Err(), lastErr)
				return lastErr
			}
			if cancelCtx.Err() != nil {
				return cancelCtx.Err()
			}
			return errors.New("host turn cancellation timed out")
		case <-time.After(100 * time.Millisecond):
		}
	}
	if lastErr != nil {
		logRequest("host turn cancellation for session %s prompt %s did not complete: %v", sessionID, promptItemID, lastErr)
		return lastErr
	}
	return errors.New("host turn cancellation target remained unresolved")
}

func (c *hostAgentClient) collectTurn(ctx context.Context, sessionID, epoch, promptItemID, clientID string, promptQueued bool, progress func(string, string), mirror *hostTurnMirror, interactiveApproval bool, promptTurnListener func(string)) (*hostTurnCollection, error) {
	collection := newHostTurnCollection(promptItemID)
	collection.promptClientID = clientID
	collection.promptQueued = promptQueued
	collection.epoch = epoch
	collection.promptTurnListener = promptTurnListener
	collection.mirror = mirror
	collection.autoRejectApprovals = !interactiveApproval
	var since *hostChatCursor
	if epoch != "" {
		since = &hostChatCursor{Epoch: epoch, Seq: 0}
	}
	return c.collectTurnInto(ctx, sessionID, since, collection, progress)
}

// collectTurnInto subscribes to the host chat stream from a cursor and feeds
// every envelope into the collection until the followed turn settles or the
// context is cancelled. Reconnects resume from the last durable cursor, so a
// relay hiccup neither loses events nor re-processes a settled turn.
func (c *hostAgentClient) collectTurnInto(ctx context.Context, sessionID string, since *hostChatCursor, collection *hostTurnCollection, progress func(string, string)) (*hostTurnCollection, error) {
	promptItemID, clientID, promptQueued := collection.promptItemID, collection.promptClientID, collection.promptQueued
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
		if errors.Is(err, errHostApprovalTimeout) {
			return collection, err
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
		} else if collection.epoch != "" {
			since = &hostChatCursor{Epoch: collection.epoch, Seq: 0}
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

func hostMirrorDedupeKey(sessionID, itemID string, item map[string]any) string {
	payload, err := json.Marshal(item)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(payload)
	return fmt.Sprintf("host-mirror:%s:%s:%x", sessionID, itemID, sum)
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

func finishRecoveredHostPromptInspection(result *botGenerationResult, inspection *hostPromptInspection) (*botGenerationResult, error) {
	result.Answer = inspection.Answer
	result.Thinking = inspection.Thinking
	switch {
	case inspection.Status == "completed":
		if strings.TrimSpace(result.Answer) == "" {
			result.Answer = "Host agent completed without a text answer."
		}
		return result, nil
	case inspection.Status == "failed":
		finishErr := errors.New("host agent turn failed")
		if inspection.Error != "" {
			finishErr = errors.New(inspection.Error)
		}
		return result, finishErr
	case inspection.Status == "interrupted" || inspection.Discarded:
		return result, newHostPromptRecoveryError("the original host chat prompt was interrupted before completion; it was not re-sent")
	default:
		return result, newHostPromptRecoveryError("the original host chat session is no longer live and its prompt did not reach a terminal state; the prompt was not re-sent")
	}
}

func hostPromptInspectionTerminal(inspection *hostPromptInspection) bool {
	return inspection.Status == "completed" || inspection.Status == "failed" || inspection.Status == "interrupted" || inspection.Discarded
}

type hostSessionResolution struct {
	RequestedChatSessionID string
	ResolvedChatSessionID  string
	ReResolved             bool
	State                  *hostChatGetSessionResult
	Row                    *hostChatSessionRow
	HarnessSessionID       string
}

// hostSessionAmbiguousError is returned when a stale/closed chatSessionId maps
// to more than one live session sharing the same harnessSessionId in the same
// workspace. Callers must refuse explicitly instead of guessing.
type hostSessionAmbiguousError struct {
	RequestedChatSessionID string
	HarnessSessionID       string
	WorkspaceID            string
	Candidates             []hostChatSessionRow
	trpcErr                error
}

func (e *hostSessionAmbiguousError) Error() string { return e.trpcErr.Error() }
func (e *hostSessionAmbiguousError) Unwrap() error { return e.trpcErr }

func hostSessionRowIsLive(row *hostChatSessionRow, live bool) bool {
	return row != nil && live && row.ClosedAt == 0 && row.Status != "dead"
}

func findLiveHostSessionSuccessors(ctx context.Context, client *hostAgentClient, target botExecutionTarget, excludeSessionID, harnessSessionID, expectedHarness string) ([]hostChatSessionRow, error) {
	if strings.TrimSpace(harnessSessionID) == "" {
		return nil, nil
	}
	rows, err := client.listSessions(ctx, target.WorkspaceID, 200)
	if err != nil {
		return nil, err
	}
	candidates := []hostChatSessionRow{}
	for index := range rows {
		row := rows[index]
		if row.SessionID == "" || row.SessionID == excludeSessionID {
			continue
		}
		if row.ScopeID != target.WorkspaceID {
			continue
		}
		if row.HarnessSessionID != harnessSessionID {
			continue
		}
		if !hostSessionRowIsLive(&row, row.Live) {
			continue
		}
		if expectedHarness != "" && row.Harness != expectedHarness {
			continue
		}
		if target.AgentConfigID != "" && row.AgentConfigID != target.AgentConfigID {
			continue
		}
		candidates = append(candidates, row)
	}
	return candidates, nil
}

func newHostSessionAmbiguousError(requestedChatSessionID, harnessSessionID, workspaceID string, candidates []hostChatSessionRow) error {
	wires := make([]map[string]any, 0, len(candidates))
	ids := make([]string, 0, len(candidates))
	for index := range candidates {
		wires = append(wires, hostSessionWire(&candidates[index]))
		ids = append(ids, candidates[index].SessionID)
	}
	message := fmt.Sprintf("host chat session %q is stale and matches multiple live sessions (%s) for harnessSessionId %q in workspace %q; specify chatSessionId explicitly",
		requestedChatSessionID, strings.Join(ids, ", "), harnessSessionID, workspaceID)
	trpcErr := newTRPCErrorWithData("CONFLICT", message, 409, map[string]any{
		"reason":                 "ambiguous_successor_sessions",
		"requestedChatSessionId": requestedChatSessionID,
		"harnessSessionId":       harnessSessionID,
		"workspaceId":            workspaceID,
		"candidates":             wires,
	})
	return &hostSessionAmbiguousError{
		RequestedChatSessionID: requestedChatSessionID,
		HarnessSessionID:       harnessSessionID,
		WorkspaceID:            workspaceID,
		Candidates:             candidates,
		trpcErr:                trpcErr,
	}
}

// resolveHostChatSession resolves requestedChatSessionID within the exact
// authorized (organization, machine, workspace) scope. When the requested row
// is closed/stale after a Desktop restart, it searches ONLY the same workspace
// for live successors sharing the same harnessSessionId (and engine). Exactly
// one live successor re-resolves cleanly; multiple live successors fail
// explicitly with structured choices; cross-workspace rows are always refused.
func resolveHostChatSession(ctx context.Context, client *hostAgentClient, target botExecutionTarget, requestedChatSessionID, knownHarnessSessionID, expectedHarness string, requireLive bool) (*hostSessionResolution, error) {
	requestedChatSessionID = strings.TrimSpace(requestedChatSessionID)
	knownHarnessSessionID = strings.TrimSpace(knownHarnessSessionID)
	expectedHarness = strings.TrimSpace(expectedHarness)
	if requestedChatSessionID == "" {
		return nil, newTRPCError("BAD_REQUEST", "chatSessionId is required", 400)
	}
	state, err := client.getSession(ctx, requestedChatSessionID)
	if err != nil {
		return nil, fmt.Errorf("read host chat session %q: %w", requestedChatSessionID, err)
	}
	if state.Session != nil {
		row := state.Session
		if row.ScopeID != target.WorkspaceID {
			return nil, newTRPCError("FORBIDDEN", fmt.Sprintf("host chat session %q belongs to workspace %q, not workspace %q", requestedChatSessionID, row.ScopeID, target.WorkspaceID), 403)
		}
		if expectedHarness != "" && row.Harness != expectedHarness {
			return nil, newTRPCError("FORBIDDEN", fmt.Sprintf("host chat session %q runs harness %q, not the requested harness %q", requestedChatSessionID, row.Harness, expectedHarness), 403)
		}
		if target.AgentConfigID != "" && row.AgentConfigID != target.AgentConfigID {
			return nil, newTRPCError("FORBIDDEN", fmt.Sprintf("host chat session %q uses agentConfigId %q, not %q", requestedChatSessionID, row.AgentConfigID, target.AgentConfigID), 403)
		}
		if hostSessionRowIsLive(row, state.Live) {
			return &hostSessionResolution{
				RequestedChatSessionID: requestedChatSessionID,
				ResolvedChatSessionID:  row.SessionID,
				ReResolved:             false,
				State:                  state,
				Row:                    row,
				HarnessSessionID:       row.HarnessSessionID,
			}, nil
		}
		anchorHarnessID := strings.TrimSpace(row.HarnessSessionID)
		if anchorHarnessID == "" {
			anchorHarnessID = knownHarnessSessionID
		}
		anchorEngine := strings.TrimSpace(row.Harness)
		if anchorEngine == "" {
			anchorEngine = expectedHarness
		}
		if anchorHarnessID != "" {
			candidates, listErr := findLiveHostSessionSuccessors(ctx, client, target, requestedChatSessionID, anchorHarnessID, anchorEngine)
			if listErr != nil {
				return nil, fmt.Errorf("re-resolve stale host chat session %q: %w", requestedChatSessionID, listErr)
			}
			if len(candidates) > 1 {
				return nil, newHostSessionAmbiguousError(requestedChatSessionID, anchorHarnessID, target.WorkspaceID, candidates)
			}
			if len(candidates) == 1 {
				successorState, getErr := client.getSession(ctx, candidates[0].SessionID)
				if getErr != nil {
					return nil, fmt.Errorf("verify successor host chat session %q: %w", candidates[0].SessionID, getErr)
				}
				if successorState.Session == nil || successorState.Session.ScopeID != target.WorkspaceID || successorState.Session.HarnessSessionID != anchorHarnessID || !hostSessionRowIsLive(successorState.Session, successorState.Live) {
					return nil, newTRPCError("CONFLICT", fmt.Sprintf("successor host chat session %q is no longer live in workspace %q", candidates[0].SessionID, target.WorkspaceID), 409)
				}
				return &hostSessionResolution{
					RequestedChatSessionID: requestedChatSessionID,
					ResolvedChatSessionID:  successorState.Session.SessionID,
					ReResolved:             true,
					State:                  successorState,
					Row:                    successorState.Session,
					HarnessSessionID:       anchorHarnessID,
				}, nil
			}
		}
		if requireLive {
			return nil, newTRPCError("CONFLICT", fmt.Sprintf("host chat session %q is not live (status %q); send agent.promptSession with chatSessionId to resume it", requestedChatSessionID, row.Status), 409)
		}
		return &hostSessionResolution{
			RequestedChatSessionID: requestedChatSessionID,
			ResolvedChatSessionID:  row.SessionID,
			ReResolved:             false,
			State:                  state,
			Row:                    row,
			HarnessSessionID:       anchorHarnessID,
		}, nil
	}

	// Requested row does not exist. Only attempt successor lookup when the
	// caller already holds a durable harnessSessionId for this workspace.
	if knownHarnessSessionID != "" {
		candidates, listErr := findLiveHostSessionSuccessors(ctx, client, target, requestedChatSessionID, knownHarnessSessionID, expectedHarness)
		if listErr != nil {
			return nil, fmt.Errorf("re-resolve missing host chat session %q: %w", requestedChatSessionID, listErr)
		}
		if len(candidates) > 1 {
			return nil, newHostSessionAmbiguousError(requestedChatSessionID, knownHarnessSessionID, target.WorkspaceID, candidates)
		}
		if len(candidates) == 1 {
			successorState, getErr := client.getSession(ctx, candidates[0].SessionID)
			if getErr != nil {
				return nil, fmt.Errorf("verify successor host chat session %q: %w", candidates[0].SessionID, getErr)
			}
			if successorState.Session != nil && successorState.Session.ScopeID == target.WorkspaceID && successorState.Session.HarnessSessionID == knownHarnessSessionID && hostSessionRowIsLive(successorState.Session, successorState.Live) {
				return &hostSessionResolution{
					RequestedChatSessionID: requestedChatSessionID,
					ResolvedChatSessionID:  successorState.Session.SessionID,
					ReResolved:             true,
					State:                  successorState,
					Row:                    successorState.Session,
					HarnessSessionID:       knownHarnessSessionID,
				}, nil
			}
		}
		if !requireLive {
			rows, rowsErr := client.listSessions(ctx, target.WorkspaceID, 200)
			if rowsErr == nil {
				for index := range rows {
					row := rows[index]
					if row.ScopeID == target.WorkspaceID && row.HarnessSessionID == knownHarnessSessionID && (expectedHarness == "" || row.Harness == expectedHarness) {
						rowCopy := row
						return &hostSessionResolution{
							RequestedChatSessionID: requestedChatSessionID,
							ResolvedChatSessionID:  rowCopy.SessionID,
							ReResolved:             rowCopy.SessionID != requestedChatSessionID,
							State:                  &hostChatGetSessionResult{Session: &rowCopy, Live: rowCopy.Live},
							Row:                    &rowCopy,
							HarnessSessionID:       knownHarnessSessionID,
						}, nil
					}
				}
			}
		}
	}
	return nil, newTRPCError("NOT_FOUND", fmt.Sprintf("host chat session %q does not exist on machine %q", requestedChatSessionID, target.MachineID), 404)
}

// bindHostWorkspaceSession resolves the host chat-v3 session a bot turn runs
// in. The normal path reuses the session bound by earlier turns of the same
// bot session and otherwise resumes its harness session; the explicit path
// (the caller named chatSessionId to continue or take over) never creates an
// unrelated replacement session: if the named chatSessionId drifted after a
// desktop restart, it re-resolves strictly by harnessSessionId within the same
// (organization, machine, workspace), refuses ambiguity, and only resumes via
// harnessSessionId when no live successor exists (e.g. after Host restart).
func bindHostWorkspaceSession(ctx context.Context, client *hostAgentClient, target *botExecutionTarget, metadata *hostWorkspaceTurnMetadata, turnID string) (*hostChatSessionBinding, error) {
	var storedRow *hostChatSessionRow
	if metadata.ChatSessionID != "" {
		if metadata.ExplicitChatSessionID {
			expectedHarness := ""
			if target.AgentConfigID != "" {
				expectedHarness = target.Harness
			}
			resolved, err := resolveHostChatSession(ctx, client, *target, metadata.ChatSessionID, metadata.HarnessSessionID, expectedHarness, false)
			if err != nil {
				var ambiguous *hostSessionAmbiguousError
				if errors.As(err, &ambiguous) {
					return nil, err
				}
				if strings.Contains(err.Error(), "belongs to workspace") {
					return nil, fmt.Errorf("%w; refusing to continue it under another workspace", err)
				}
				return nil, err
			}
			if resolved.Row != nil && !hostSessionRowMatchesTarget(resolved.Row, *target) && resolved.Row.ScopeID == target.WorkspaceID && target.AgentConfigID == "" {
				target.Harness = resolved.Row.Harness
				metadata.Target.Harness = resolved.Row.Harness
			}
			if resolved.Row != nil && !hostSessionRowMatchesTarget(resolved.Row, *target) {
				return nil, fmt.Errorf("host chat session %q is bound to workspace %q with harness %q, not workspace %q; refusing to continue it under another workspace", metadata.ChatSessionID, resolved.Row.ScopeID, resolved.Row.Harness, target.WorkspaceID)
			}
			storedRow = resolved.Row
			if hostSessionRowIsLive(storedRow, resolved.State.Live) {
				return &hostChatSessionBinding{
					SessionID:        storedRow.SessionID,
					Epoch:            storedRow.Epoch,
					HarnessSessionID: storedRow.HarnessSessionID,
					ReusedLive:       true,
				}, nil
			}
			if storedRow != nil && storedRow.HarnessSessionID == "" && metadata.HarnessSessionID == "" {
				return nil, fmt.Errorf("host chat session %q is no longer live and has no harness session to resume; refusing to create a replacement session", metadata.ChatSessionID)
			}
		} else {
			state, err := client.getSession(ctx, metadata.ChatSessionID)
			if err != nil {
				return nil, fmt.Errorf("read durable host chat session %q: %w", metadata.ChatSessionID, err)
			}
			if hostSessionRowMatchesTarget(state.Session, *target) {
				storedRow = state.Session
				if hostSessionRowIsLive(storedRow, state.Live) {
					return &hostChatSessionBinding{
						SessionID:        state.Session.SessionID,
						Epoch:            state.Session.Epoch,
						HarnessSessionID: state.Session.HarnessSessionID,
						ReusedLive:       true,
					}, nil
				}
				// Check for a unique live successor sharing the same harnessSessionId
				// within the same workspace before calling createSession(resume).
				anchorHarnessID := storedRow.HarnessSessionID
				if anchorHarnessID == "" {
					anchorHarnessID = metadata.HarnessSessionID
				}
				if anchorHarnessID != "" {
					candidates, listErr := findLiveHostSessionSuccessors(ctx, client, *target, storedRow.SessionID, anchorHarnessID, target.Harness)
					if listErr == nil {
						if len(candidates) > 1 {
							return nil, newHostSessionAmbiguousError(storedRow.SessionID, anchorHarnessID, target.WorkspaceID, candidates)
						}
						if len(candidates) == 1 {
							return &hostChatSessionBinding{
								SessionID:        candidates[0].SessionID,
								Epoch:            candidates[0].Epoch,
								HarnessSessionID: candidates[0].HarnessSessionID,
								ReusedLive:       true,
							}, nil
						}
					}
				}
			}
		}
	}
	if storedRow == nil && metadata.HarnessSessionID != "" {
		candidates, listErr := findLiveHostSessionSuccessors(ctx, client, *target, "", metadata.HarnessSessionID, target.Harness)
		if listErr == nil {
			if len(candidates) > 1 {
				return nil, newHostSessionAmbiguousError(metadata.ChatSessionID, metadata.HarnessSessionID, target.WorkspaceID, candidates)
			}
			if len(candidates) == 1 {
				return &hostChatSessionBinding{
					SessionID:        candidates[0].SessionID,
					Epoch:            candidates[0].Epoch,
					HarnessSessionID: candidates[0].HarnessSessionID,
					ReusedLive:       true,
				}, nil
			}
		}
		rows, listErr := client.listSessions(ctx, target.WorkspaceID, 200)
		if listErr == nil {
			for index := range rows {
				row := &rows[index]
				if row.HarnessSessionID == metadata.HarnessSessionID && hostSessionRowMatchesTarget(row, *target) {
					storedRow = row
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
	} else if metadata.ExplicitChatSessionID {
		return nil, fmt.Errorf("host chat session %q cannot be resolved; refusing to create a replacement session", metadata.ChatSessionID)
	}
	createInput := createHostSessionInput(*target, resume)
	createInput.CommandID = stableHostCommandID("create:" + turnID)
	created, err := client.createSession(ctx, createInput)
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
			metadata.Epoch = previous.Epoch
		} else if metadata.HarnessSessionID == "" && previous.ChatSessionID == metadata.ChatSessionID {
			metadata.HarnessSessionID = previous.HarnessSessionID
			if metadata.Epoch == "" {
				metadata.Epoch = previous.Epoch
			}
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
	if state.Session.Epoch != "" {
		metadata.Epoch = state.Session.Epoch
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
	persistMetadata := func() error {
		result.ExecutorMetadata = encodeHostWorkspaceTurnMetadata(metadata)
		writeCtx, cancelWrite := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
		defer cancelWrite()
		_, err := s.auth.db.ExecContext(writeCtx, `UPDATE agent_turns SET executor_metadata=? WHERE id=?`, result.ExecutorMetadata, request.TurnID)
		return err
	}
	persistMetadataReliably := func() error {
		var err error
		for attempt := 0; attempt < 3; attempt++ {
			if err = persistMetadata(); err == nil {
				return nil
			}
			if attempt < 2 {
				time.Sleep(75 * time.Millisecond)
			}
		}
		return err
	}

	client := s.newHostAgentClient(request.OrganizationID, target.MachineID, request.ActingUserID)
	if request.Attach != nil {
		metadata.Operation = hostTurnOperationAttach
		metadata.Target = target
		return s.attachHostWorkspaceTurn(ctx, request, client, metadata, result, persistMetadata)
	}
	metadata.Operation = hostTurnOperationPrompt
	if _, _, err := hostWorkspaceAgentConfig(ctx, client, target); err != nil {
		return result, err
	}
	if _, _, err := validateHostWorkspaceCatalogSelection(ctx, client, target); err != nil {
		return result, err
	}

	clientID := "yanhuo-bot-" + request.TurnID
	promptSessionID := metadata.ChatSessionID
	var recoveredInspection *hostPromptInspection
	if metadata.HostPromptStarted {
		if promptSessionID == "" {
			return result, newHostPromptRecoveryError("the original host chat session was not recorded, so the prompt was not re-sent")
		}
		inspection, inspectErr := inspectHostPrompt(ctx, client, promptSessionID, metadata.HostPromptItemID, clientID)
		if inspectErr != nil {
			return result, fmt.Errorf("read existing host chat prompt before retry: %w", inspectErr)
		}
		if !inspection.Found {
			return result, newHostPromptRecoveryError("the original host chat prompt could not be found after restart; it was not re-sent")
		}
		recoveredInspection = inspection
		if hostPromptInspectionTerminal(inspection) {
			return finishRecoveredHostPromptInspection(result, inspection)
		}
		state, stateErr := client.getSession(ctx, promptSessionID)
		if stateErr != nil {
			return result, fmt.Errorf("read existing host chat session before retry: %w", stateErr)
		}
		originalLive := state.Live && state.Session != nil && state.Session.Status != "dead" && hostSessionRowMatchesTarget(state.Session, target)
		if !originalLive {
			return finishRecoveredHostPromptInspection(result, inspection)
		}
	}

	binding, err := bindHostWorkspaceSession(ctx, client, &target, metadata, request.TurnID)
	if err != nil {
		return result, err
	}
	if recoveredInspection != nil && binding.SessionID != promptSessionID {
		return result, newHostPromptRecoveryError("the original host chat session could not be reattached exactly; the prompt was not re-sent")
	}
	metadata.Target = target
	metadata.ChatSessionID = binding.SessionID
	if binding.Epoch != "" {
		metadata.Epoch = binding.Epoch
	}
	if binding.HarnessSessionID != "" {
		metadata.HarnessSessionID = binding.HarnessSessionID
	}
	_ = persistMetadata()
	s.syncBotSessionHostBindingFromTurn(ctx, request.SessionID, request.OrganizationID, metadata)

	promptItemID := ""
	promptQueued := false
	if recoveredInspection != nil {
		promptItemID = recoveredInspection.ItemID
		promptQueued = recoveredInspection.Queued
		if recoveredInspection.TurnID != "" {
			metadata.HostTurnID = recoveredInspection.TurnID
		}
		metadata.HostPromptItemID = recoveredInspection.ItemID
		_ = persistMetadata()
	}
	if promptItemID == "" {
		if !metadata.HostPromptStarted {
			metadata.HostPromptStarted = true
			if err := persistMetadataReliably(); err != nil {
				return result, fmt.Errorf("record host chat prompt marker before sending: %w", err)
			}
		}
		prompt, err := client.prompt(ctx, binding.SessionID, clientID, []hostChatUserContent{{Type: "text", Text: request.Input}})
		if err != nil {
			cancelHostTurnAfterContext(ctx, client, binding.SessionID, "", clientID, false, newHostTurnCollection(""))
			if ctx.Err() != nil {
				return result, ctx.Err()
			}
			return result, fmt.Errorf("send host chat prompt: %w", err)
		}
		promptItemID = prompt.ItemID
		promptQueued = prompt.Queued
		metadata.HostPromptItemID = prompt.ItemID
		_ = persistMetadata()
	}
	progress := throttleBotProgress(request.Progress, 140*time.Millisecond)
	mirror := s.hostTurnMirrorFor(ctx, request.SessionID, request.TurnID)
	collection, err := client.collectTurn(ctx, binding.SessionID, binding.Epoch, promptItemID, clientID, promptQueued, progress, mirror, request.InteractiveApproval, func(hostTurnID string) {
		metadata.HostTurnID = hostTurnID
		_ = persistMetadata()
	})
	if err != nil && !errors.Is(err, context.Canceled) {
		if collection == nil {
			collection = newHostTurnCollection(promptItemID)
		}
		// Approval-timeout policy (RFC §3.6): reject_and_continue fails
		// closed — the pending approvals were already rejected inside the
		// stream consumer — and deliberately leaves the host turn running so
		// the agent can continue approval-free work and the session stays
		// attachable. cancel_turn additionally destroys the host turn.
		skipHostCancel := false
		if errors.Is(err, errHostApprovalTimeout) {
			if s.resolveBotApprovalTimeoutPolicyForTurn(ctx, request.TurnID) == botApprovalTimeoutPolicyRejectAndContinue {
				skipHostCancel = true
			}
		}
		if !skipHostCancel {
			cancelHostTurnAfterContext(ctx, client, binding.SessionID, promptItemID, clientID, promptQueued, collection)
		}
	}
	if collection != nil && request.Progress != nil {
		request.Progress(collection.answer(), collection.thinking())
	}
	// Record token usage the host reported for this turn. The write is
	// COALESCE-guarded (idempotent against the reconciler's backfill) and
	// skipped entirely when the host never reported usage — never fabricated.
	if collection != nil {
		if usage := collection.usage(); usage.Present {
			result.Usage = mergeBotTurnUsage(result.Usage, usage)
			usageCtx, usageCancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
			if writeErr := writeBotTurnUsageColumns(usageCtx, s.auth.db, request.TurnID, usage, 0, ""); writeErr != nil {
				logRequest("host workspace turn %s usage write failed: %v", request.TurnID, writeErr)
			}
			usageCancel()
		}
	}
	refreshCtx, refreshCancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	refreshHostWorkspaceMetadata(refreshCtx, client, metadata)
	refreshCancel()
	result.ExecutorMetadata = encodeHostWorkspaceTurnMetadata(metadata)
	s.syncBotSessionHostBindingFromTurn(ctx, request.SessionID, request.OrganizationID, metadata)
	if err != nil {
		return result, err
	}
	if settleErr := settleHostTurnResult(result, collection); settleErr != nil {
		return result, settleErr
	}
	return result, nil
}

// hostTurnMirrorFor mirrors host items and deltas into the control-plane
// session journal, which is what bot clients (and the agent activity view)
// read. The desktop never reads this journal; it reads the host's own chat-v3
// journal directly, so there is exactly one execution history per turn.
func (s *Server) hostTurnMirrorFor(ctx context.Context, sessionID, turnID string) *hostTurnMirror {
	if sessionID == "" {
		return nil
	}
	return &hostTurnMirror{
		item: func(item map[string]any) {
			itemID, _ := item["id"].(string)
			if itemID == "" {
				return
			}
			_, _ = s.appendAgentSessionEvent(ctx, sessionID, map[string]any{
				"type":   "item",
				"item":   item,
				"turnId": turnID,
			}, nowMillis(), true, hostMirrorDedupeKey(sessionID, itemID, item))
		},
		delta: func(delta map[string]any) {
			s.agentHub.broadcast(sessionID, map[string]any{
				"v":         1,
				"sessionId": sessionID,
				"ts":        nowMillis(),
				"delta":     delta,
			})
		},
	}
}

func settleHostTurnResult(result *botGenerationResult, collection *hostTurnCollection) error {
	if collection == nil {
		return fmt.Errorf("host agent turn produced no collectable events")
	}
	result.Thinking = collection.thinking()
	result.Answer = collection.answer()
	switch collection.turnStatus {
	case "completed":
		if strings.TrimSpace(result.Answer) == "" {
			result.Answer = "Host agent completed without a text answer."
		}
		return nil
	case "interrupted":
		return fmt.Errorf("host agent turn interrupted: %w", context.Canceled)
	case "failed":
		return collection.terminalFailure()
	default:
		return fmt.Errorf("host agent turn ended without a terminal status")
	}
}

const (
	hostTurnOperationPrompt = "prompt"
	hostTurnOperationAttach = "attach"
	// hostAttachJournalLimit bounds how much of the taken-over session's
	// history is replayed into the bot transcript on attach.
	hostAttachJournalLimit = 2000
)

// attachHostWorkspaceTurn takes over an existing host chat-v3 session for the
// duration of one bot turn. It goes through the same relay and the same
// chat-v3 procedures the desktop uses; it never creates a session or sends a
// prompt, so the Yanhuo CLI process behind the session is the one the desktop
// launched. The host journal is replayed into the bot transcript (so the bot
// sees the prompts, tool calls and pending approvals that already happened),
// then the live stream is followed until the session's running turn settles.
// With no running turn the turn completes immediately with a snapshot.
func (s *Server) attachHostWorkspaceTurn(ctx context.Context, request hostWorkspaceTurnRequest, client *hostAgentClient, metadata *hostWorkspaceTurnMetadata, result *botGenerationResult, persistMetadata func() error) (*botGenerationResult, error) {
	attach := request.Attach
	target := metadata.Target
	if attach == nil || strings.TrimSpace(attach.ChatSessionID) == "" {
		return result, errors.New("host session attach requires chatSessionId")
	}
	resolved, err := resolveHostChatSession(ctx, client, target, attach.ChatSessionID, metadata.HarnessSessionID, attach.Harness, true)
	if err != nil {
		return result, err
	}
	state := resolved.State
	session := resolved.Row
	// The session's engine is the truth for the whole takeover.
	target.Harness = session.Harness
	if session.AgentConfigID != "" {
		target.AgentConfigID = session.AgentConfigID
	}
	metadata.Target = target
	metadata.ChatSessionID = session.SessionID
	metadata.HarnessSessionID = session.HarnessSessionID
	metadata.Epoch = session.Epoch
	metadata.HostPromptItemID = ""
	metadata.HostTurnID = ""
	metadata.AttachedAtMs = nowMillis()
	_ = persistMetadata()
	s.syncBotSessionHostBindingFromTurn(ctx, request.SessionID, request.OrganizationID, metadata)

	progress := throttleBotProgress(request.Progress, 140*time.Millisecond)
	mirror := s.hostTurnMirrorFor(ctx, request.SessionID, request.TurnID)
	collection := newHostTurnCollection("")
	collection.attached = true
	collection.epoch = session.Epoch
	collection.mirror = mirror
	// A taken-over turn belongs to whoever started it (usually the desktop).
	// Attaching from a non-interactive bot session must never auto-reject its
	// approvals; an authorized user answers them through respondToApproval.
	collection.autoRejectApprovals = false

	journal, err := client.readSessionJournal(ctx, session.SessionID, hostAttachJournalLimit)
	if err != nil {
		return result, fmt.Errorf("read host chat session %q journal: %w", session.SessionID, err)
	}
	// First pass: find the session's running turn so only that turn's items
	// are mirrored and followed. The journal is chronological, so the last
	// turn event per id is the current status and the last running turn in
	// journal order is the one to follow.
	runningTurnID := ""
	latestTurnID := ""
	for index := range journal {
		envelope := &journal[index]
		if len(envelope.Event) == 0 {
			continue
		}
		var event hostChatDurableEvent
		if json.Unmarshal(envelope.Event, &event) != nil || event.Type != "turn" || event.Turn == nil || event.Turn.ID == "" {
			continue
		}
		collection.turns[event.Turn.ID] = *event.Turn
		latestTurnID = event.Turn.ID
	}
	for index := len(journal) - 1; index >= 0 && runningTurnID == ""; index-- {
		envelope := &journal[index]
		if len(envelope.Event) == 0 {
			continue
		}
		var event hostChatDurableEvent
		if json.Unmarshal(envelope.Event, &event) != nil || event.Type != "turn" || event.Turn == nil {
			continue
		}
		if latest, ok := collection.turns[event.Turn.ID]; ok && latest.Status == "running" {
			runningTurnID = event.Turn.ID
		}
	}
	if runningTurnID != "" {
		collection.promptTurnID = runningTurnID
		collection.turnStatus = "running"
		if turn, ok := collection.turns[runningTurnID]; ok {
			collection.turnError = turn.Error
		}
		metadata.HostTurnID = runningTurnID
		_ = persistMetadata()
	}
	// Second pass: replay the journal through the normal processor so the
	// bot transcript receives the taken-over turn's prompt, tool calls,
	// reasoning and approvals exactly as a live stream would deliver them.
	for index := range journal {
		if err := collection.processEnvelope(&journal[index]); err != nil {
			return result, err
		}
	}
	if progress != nil {
		progress(collection.answer(), collection.thinking())
	}
	result.ExecutorMetadata = encodeHostWorkspaceTurnMetadata(metadata)

	if runningTurnID == "" {
		// Nothing is executing: report the session as it is.
		result.HostSession = summarizeHostSession(state, journal)
		if latestTurnID != "" {
			if turn, ok := collection.turns[latestTurnID]; ok {
				collection.promptTurnID = latestTurnID
				collection.turnStatus = turn.Status
				collection.turnError = turn.Error
			}
		}
		if collection.turnStatus == "failed" {
			return result, collection.terminalFailure()
		}
		if strings.TrimSpace(collection.answer()) == "" {
			result.Answer = fmt.Sprintf("已接管主机会话 %q（%s，状态 %s）；当前没有正在执行的任务。", session.Title, session.Harness, session.Status)
		}
		return result, nil
	}

	var since *hostChatCursor
	if collection.lastCursor != nil {
		since = copyHostCursor(collection.lastCursor)
	}
	followed, err := client.collectTurnInto(ctx, session.SessionID, since, collection, progress)
	if followed != nil && request.Progress != nil {
		request.Progress(followed.answer(), followed.thinking())
	}
	result.ExecutorMetadata = encodeHostWorkspaceTurnMetadata(metadata)
	if err != nil {
		return result, err
	}
	if settleErr := settleHostTurnResult(result, followed); settleErr != nil {
		return result, settleErr
	}
	return result, nil
}

// hostSessionSummary is the Bot-facing view of one host chat-v3 session. It
// is derived from the host journal only.
type hostSessionSummary struct {
	ChatSessionID    string           `json:"chatSessionId"`
	HarnessSessionID string           `json:"harnessSessionId"`
	WorkspaceID      string           `json:"workspaceId"`
	Harness          string           `json:"harness"`
	Engine           string           `json:"engine"`
	Epoch            string           `json:"epoch,omitempty"`
	AgentConfigID    string           `json:"agentConfigId,omitempty"`
	Status           string           `json:"status"`
	Live             bool             `json:"live"`
	Title            string           `json:"title"`
	ClosedAt         int64            `json:"closedAt"`
	QueuedCount      int              `json:"queuedCount"`
	UpdatedAt        int64            `json:"updatedAt"`
	ActiveTurn       *hostChatTurn    `json:"activeTurn,omitempty"`
	PendingApprovals []map[string]any `json:"pendingApprovals"`
	ToolSummary      []map[string]any `json:"toolSummary"`
	LastUserMessage  string           `json:"lastUserMessage,omitempty"`
	LastAgentMessage string           `json:"lastAgentMessage,omitempty"`
	Turns            []hostChatTurn   `json:"turns"`
	EventCount       int              `json:"eventCount"`
}

func extractHostChatItemText(item *hostChatItem) string {
	if strings.TrimSpace(item.Text) != "" {
		return item.Text
	}
	if len(item.Content) == 0 || string(item.Content) == "null" {
		return ""
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(item.Content, &parts) != nil {
		return ""
	}
	texts := make([]string, 0, len(parts))
	for _, part := range parts {
		if strings.TrimSpace(part.Text) != "" {
			texts = append(texts, part.Text)
		}
	}
	return strings.Join(texts, "\n")
}

func summarizeHostSession(state *hostChatGetSessionResult, journal []hostChatEnvelope) *hostSessionSummary {
	summary := &hostSessionSummary{PendingApprovals: []map[string]any{}, ToolSummary: []map[string]any{}, Turns: []hostChatTurn{}}
	if state == nil || state.Session == nil {
		return summary
	}
	session := state.Session
	summary.ChatSessionID = session.SessionID
	summary.HarnessSessionID = session.HarnessSessionID
	summary.WorkspaceID = session.ScopeID
	summary.Harness = session.Harness
	summary.Engine = session.Harness
	summary.Epoch = session.Epoch
	summary.AgentConfigID = session.AgentConfigID
	summary.Status = session.Status
	summary.Live = state.Live
	summary.Title = session.Title
	summary.ClosedAt = session.ClosedAt
	summary.QueuedCount = session.QueuedCount
	summary.UpdatedAt = session.UpdatedAt
	turns := map[string]hostChatTurn{}
	turnOrder := []string{}
	approvalOrder := []string{}
	approvalLatest := map[string]map[string]any{}
	toolOrder := []string{}
	toolLatest := map[string]map[string]any{}
	for index := range journal {
		envelope := &journal[index]
		if len(envelope.Event) == 0 {
			continue
		}
		var event hostChatDurableEvent
		if json.Unmarshal(envelope.Event, &event) != nil {
			continue
		}
		switch event.Type {
		case "turn":
			if event.Turn == nil || event.Turn.ID == "" {
				continue
			}
			if _, seen := turns[event.Turn.ID]; !seen {
				turnOrder = append(turnOrder, event.Turn.ID)
			}
			turns[event.Turn.ID] = *event.Turn
		case "item":
			if len(event.Item) == 0 {
				continue
			}
			var item hostChatItem
			if json.Unmarshal(event.Item, &item) != nil || item.ID == "" || item.ParentItemID != "" {
				continue
			}
			switch item.Kind {
			case "approval_request":
				if _, seen := approvalLatest[item.ID]; !seen {
					approvalOrder = append(approvalOrder, item.ID)
				}
				entry := map[string]any{"id": item.ID, "title": item.Title, "status": item.Status, "turnId": event.TurnID, "startedAtMs": item.StartedAtMs}
				if item.Reason != "" {
					entry["reason"] = item.Reason
				}
				if len(item.Options) != 0 && string(item.Options) != "null" {
					var options any
					if json.Unmarshal(item.Options, &options) == nil {
						entry["options"] = options
					}
				}
				approvalLatest[item.ID] = entry
			case "tool_call":
				if _, seen := toolLatest[item.ID]; !seen {
					toolOrder = append(toolOrder, item.ID)
				}
				toolLatest[item.ID] = map[string]any{"id": item.ID, "title": item.Title, "status": item.Status, "turnId": event.TurnID, "startedAtMs": item.StartedAtMs, "completedAtMs": item.CompletedAtMs}
			case "user_message":
				if text := extractHostChatItemText(&item); text != "" {
					summary.LastUserMessage = text
				}
			case "agent_message":
				if item.Text != "" {
					summary.LastAgentMessage = item.Text
				}
			}
		}
	}
	for _, approvalID := range approvalOrder {
		if entry := approvalLatest[approvalID]; entry != nil && entry["status"] == "pending" {
			summary.PendingApprovals = append(summary.PendingApprovals, entry)
		}
	}
	for _, toolID := range toolOrder {
		if entry := toolLatest[toolID]; entry != nil {
			summary.ToolSummary = append(summary.ToolSummary, entry)
		}
	}
	for _, turnID := range turnOrder {
		turn := turns[turnID]
		summary.Turns = append(summary.Turns, turn)
		if turn.Status == "running" {
			active := turn
			summary.ActiveTurn = &active
		}
	}
	summary.EventCount = len(journal)
	return summary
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

func hostApprovalDecisionsEqual(a, b map[string]any) bool {
	if len(a) == 0 || len(b) == 0 {
		return false
	}
	aj, errA := json.Marshal(a)
	bj, errB := json.Marshal(b)
	return errA == nil && errB == nil && string(aj) == string(bj)
}

func (s *Server) findMirroredHostApproval(ctx context.Context, sessionID, approvalID string) (string, string, error) {
	turnID, status, _, err := s.findMirroredHostApprovalWithDecision(ctx, sessionID, approvalID)
	return turnID, status, err
}

func (s *Server) findMirroredHostApprovalWithDecision(ctx context.Context, sessionID, approvalID string) (string, string, map[string]any, error) {
	rows, err := s.auth.db.QueryContext(ctx, `SELECT payload FROM agent_session_events WHERE session_id=? AND epoch=? AND payload LIKE '%approval_request%' ORDER BY seq DESC`, sessionID, agentSessionEpoch)
	if err != nil {
		return "", "", nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var payload string
		if err := rows.Scan(&payload); err != nil {
			return "", "", nil, err
		}
		var envelope struct {
			Type   string `json:"type"`
			TurnID string `json:"turnId"`
			Item   struct {
				ID       string          `json:"id"`
				Kind     string          `json:"kind"`
				Status   string          `json:"status"`
				Decision json.RawMessage `json:"decision"`
			} `json:"item"`
		}
		if json.Unmarshal([]byte(payload), &envelope) != nil {
			continue
		}
		if envelope.Type == "item" && envelope.Item.Kind == "approval_request" && envelope.Item.ID == approvalID {
			if envelope.TurnID == "" {
				return "", "", nil, newTRPCError("CONFLICT", "approval is not attached to a bot turn", 409)
			}
			var recordedDecision map[string]any
			if len(envelope.Item.Decision) != 0 && string(envelope.Item.Decision) != "null" {
				_ = json.Unmarshal(envelope.Item.Decision, &recordedDecision)
			}
			return envelope.TurnID, envelope.Item.Status, recordedDecision, rows.Err()
		}
	}
	if err := rows.Err(); err != nil {
		return "", "", nil, err
	}
	return "", "", nil, newTRPCError("NOT_FOUND", "approval request not found in this session", 404)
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
	// The durable target binding is authoritative. Mirrored events are only a
	// catch-up copy and can lag behind the host; approval ids are also not
	// globally unique across host sessions. Never let an older mirrored row
	// deduplicate a different pending approval on the currently bound session.
	if binding, ok := s.loadBotSessionHostBinding(ctx, sessionID); ok && binding.MachineID != "" && binding.WorkspaceID != "" && binding.ChatSessionID != "" {
		return s.submitHostApprovalDecision(ctx, userID, session.OrganizationID, binding.executionTarget(), binding.ChatSessionID, binding.HarnessSessionID, approvalID, decision)
	}
	turnID, _, _, err := s.findMirroredHostApprovalWithDecision(ctx, sessionID, approvalID)
	if err != nil {
		return nil, err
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
	return s.submitHostApprovalDecision(ctx, userID, session.OrganizationID, metadata.Target, metadata.ChatSessionID, metadata.HarnessSessionID, approvalID, decision)
}

func (s *Server) submitHostApprovalDecision(ctx context.Context, userID, organizationID string, target botExecutionTarget, chatSessionID, harnessSessionID, approvalID string, decision map[string]any) (map[string]any, error) {
	if err := s.validateHostWorkspaceMachine(ctx, userID, organizationID, target.MachineID); err != nil {
		return nil, newTRPCError("FORBIDDEN", err.Error(), 403)
	}
	client := s.newHostAgentClient(organizationID, target.MachineID, userID)
	resolvedChatSessionID := chatSessionID
	if target.WorkspaceID != "" {
		resolved, resolveErr := resolveHostChatSession(ctx, client, target, chatSessionID, harnessSessionID, "", false)
		if resolveErr != nil {
			return nil, resolveErr
		}
		resolvedChatSessionID = resolved.ResolvedChatSessionID
	}
	// Check authoritative host journal before forwarding so a duplicate or
	// conflicting approval never sends a redundant command to the host.
	preCtx, preCancel := context.WithTimeout(ctx, 5*time.Second)
	existing, preErr := client.approvalState(preCtx, resolvedChatSessionID, approvalID)
	preCancel()
	if preErr == nil && existing != nil && existing.Status != "" && existing.Status != "pending" {
		if hostApprovalDecisionsEqual(existing.Decision, decision) {
			return map[string]any{"responded": true, "deduplicated": true, "alreadyAnswered": true, "chatSessionId": resolvedChatSessionID, "decision": existing.Decision}, nil
		}
		appliedType, _ := existing.Decision["type"].(string)
		if appliedType != "" {
			return nil, newTRPCError("CONFLICT", "approval request has already been answered by another client with decision "+appliedType, 409)
		}
		return nil, newTRPCError("CONFLICT", "approval request has already been answered", 409)
	}
	if err := client.respondToApproval(ctx, resolvedChatSessionID, approvalID, decision); err != nil {
		return nil, err
	}
	// The host is the arbiter: its ACP adapter ignores a response for an
	// approval that is no longer pending, so a second client cannot make the
	// same approval execute twice. Reading the durable item back reports
	// honestly whose decision was applied when the desktop and the bot both
	// answered.
	verifyCtx, verifyCancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer verifyCancel()
	settled, stateErr := client.approvalState(verifyCtx, resolvedChatSessionID, approvalID)
	if stateErr == nil && settled != nil && settled.Status == "answered" && !hostApprovalDecisionsEqual(settled.Decision, decision) {
		appliedType, _ := settled.Decision["type"].(string)
		if appliedType != "" {
			return nil, newTRPCError("CONFLICT", "approval request was already answered by another client with decision "+appliedType, 409)
		}
		return nil, newTRPCError("CONFLICT", "approval request was already answered by another client with a different decision", 409)
	}
	return map[string]any{"responded": true, "chatSessionId": resolvedChatSessionID, "approvalId": approvalID, "decision": decision}, nil
}
