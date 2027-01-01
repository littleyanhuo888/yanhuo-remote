package control

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
)

const hostWorkspaceChannel = "host-service-chat-v3"

var hostAgentHTTPClient = &http.Client{Timeout: 30 * time.Second}

type hostAgentClient struct {
	server    *Server
	orgID     string
	machineID string
	userID    string
}

func (s *Server) newHostAgentClient(orgID, machineID, userID string) *hostAgentClient {
	return &hostAgentClient{server: s, orgID: orgID, machineID: machineID, userID: userID}
}

func (c *hostAgentClient) hostID() string {
	return c.orgID + ":" + c.machineID
}

func (s *Server) mintHostAgentJWT(ctx context.Context, userID, organizationID string) (string, error) {
	if s.key == nil {
		return "", errors.New("control signing key is unavailable, so the host workspace target cannot be authenticated")
	}
	if strings.TrimSpace(s.issuer) == "" {
		return "", errors.New("control issuer is empty, so the host workspace target cannot be authenticated")
	}
	member, err := s.auth.IsOrganizationMember(ctx, userID, organizationID)
	if err != nil {
		return "", err
	}
	if !member {
		return "", fmt.Errorf("acting user %q is not a member of organization %q", userID, organizationID)
	}
	user, err := s.auth.UserByID(ctx, userID)
	if err != nil {
		return "", err
	}
	session := &Session{
		UserID:               userID,
		ActiveOrganizationID: organizationID,
		OrganizationIDs:      []string{organizationID},
	}
	return s.mintJWT(ctx, session, user)
}

func (c *hostAgentClient) token(ctx context.Context) (string, error) {
	return c.server.mintHostAgentJWT(ctx, c.userID, c.orgID)
}

type hostRPCError struct {
	Procedure string
	Status    int
	Message   string
}

func (e *hostRPCError) Error() string {
	if e.Status != 0 {
		return fmt.Sprintf("host rpc %s failed with HTTP %d: %s", e.Procedure, e.Status, e.Message)
	}
	return fmt.Sprintf("host rpc %s failed: %s", e.Procedure, e.Message)
}

func hostRPCProcedureError(procedure string, payload any) *hostRPCError {
	record, ok := payload.(map[string]any)
	if !ok {
		return nil
	}
	errorValue, ok := record["error"].(map[string]any)
	if !ok {
		return nil
	}
	message := ""
	code := ""
	if jsonValue, ok := errorValue["json"].(map[string]any); ok {
		message, _ = jsonValue["message"].(string)
		if data, ok := jsonValue["data"].(map[string]any); ok {
			code, _ = data["code"].(string)
		}
	} else if data, ok := errorValue["data"].(map[string]any); ok {
		code, _ = data["code"].(string)
	}
	if message == "" {
		message, _ = errorValue["message"].(string)
	}
	if message == "" {
		message = "unknown tRPC error"
	}
	if code != "" {
		message = code + ": " + message
	}
	return &hostRPCError{Procedure: procedure, Message: message}
}

func decodeHostTRPCResponse(procedure string, body []byte, out any) error {
	var payload any
	if err := json.Unmarshal(body, &payload); err != nil {
		return &hostRPCError{Procedure: procedure, Message: "malformed tRPC response: " + err.Error()}
	}
	entry := payload
	if batch, ok := payload.([]any); ok {
		if len(batch) == 0 {
			return &hostRPCError{Procedure: procedure, Message: "empty batched tRPC response"}
		}
		entry = batch[0]
	}
	if err := hostRPCProcedureError(procedure, entry); err != nil {
		return err
	}
	record, ok := entry.(map[string]any)
	if !ok {
		return &hostRPCError{Procedure: procedure, Message: "tRPC response entry is not an object"}
	}
	result, ok := record["result"].(map[string]any)
	if !ok {
		return &hostRPCError{Procedure: procedure, Message: "tRPC response has no result"}
	}
	data := result["data"]
	if wrapped, ok := data.(map[string]any); ok {
		if unwrapped, exists := wrapped["json"]; exists {
			data = unwrapped
		}
	}
	if out == nil {
		return nil
	}
	encoded, err := json.Marshal(data)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(encoded, out); err != nil {
		return &hostRPCError{Procedure: procedure, Message: "unexpected tRPC result shape: " + err.Error()}
	}
	return nil
}

func (c *hostAgentClient) relayedTRPCURL(prefix, procedure string) (string, error) {
	base := strings.TrimRight(c.server.relayURL, "/")
	if base == "" {
		return "", errors.New("control relay URL is empty")
	}
	parsed, err := url.Parse(base)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return "", fmt.Errorf("control relay URL %q is not an HTTP URL", c.server.relayURL)
	}
	return base + "/hosts/" + url.PathEscape(c.hostID()) + prefix + "/trpc/" + procedure + "?batch=1", nil
}

func hostTRPCMethod(procedure string) string {
	switch procedure {
	case "createSession", "prompt", "cancelTurn", "removeQueuedPrompt", "steerQueuedPrompt", "updateQueuedPrompt", "resumeQueue", "respondToUsageLimit", "stopBackgroundTask", "steerSubagent", "backgroundSubagent", "respondToApproval", "closeSession", "setMode", "setConfigOption", "forkSession", "rewindSession", "undoTurnFiles",
		"project.create", "project.update", "workspaces.create", "workspaces.createSession", "workspace.update", "agents.run", "sessions.create", "panes.newTab", "settings.agentConfigs.add", "settings.agentConfigs.update", "settings.agentConfigs.remove", "settings.agentConfigs.reorder", "settings.agentConfigs.restoreDefault", "settings.agentConfigs.resetToDefaults", "agents.yanhuoCoderEngineSet":
		return http.MethodPost
	default:
		return http.MethodGet
	}
}

func (c *hostAgentClient) callTRPC(ctx context.Context, prefix, procedure string, input any, out any) error {
	token, err := c.token(ctx)
	if err != nil {
		return err
	}
	endpoint, err := c.relayedTRPCURL(prefix, procedure)
	if err != nil {
		return err
	}
	// The host exposes two tRPC dialects: the main router uses superjson,
	// while the chat-v3 runtime router is plain JSON (initTRPC.create()
	// without a transformer). Wrapping chat-v3 inputs in the superjson
	// envelope makes the host parse {"json": ...} as the input itself, so
	// every required field validates as undefined.
	inputPayload := any(superJSONData(input))
	if prefix == "/chat-v3" {
		inputPayload = input
	}
	payload, err := json.Marshal(map[string]any{"0": inputPayload})
	if err != nil {
		return err
	}
	method := hostTRPCMethod(procedure)
	var requestBody *bytes.Reader
	if method == http.MethodGet {
		endpoint += "&input=" + url.QueryEscape(string(payload))
		requestBody = bytes.NewReader(nil)
	} else {
		requestBody = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, requestBody)
	if err != nil {
		return err
	}
	if method != http.MethodGet {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := hostAgentHTTPClient.Do(req)
	if err != nil {
		return &hostRPCError{Procedure: procedure, Message: err.Error()}
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, relayBufferedHTTPBodyBytes+1))
	if err != nil {
		return err
	}
	if len(body) > relayBufferedHTTPBodyBytes {
		return &hostRPCError{Procedure: procedure, Message: "relayed response body exceeds the control relay buffer limit"}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var payload any
		if json.Unmarshal(body, &payload) == nil {
			entry := payload
			if batch, ok := payload.([]any); ok && len(batch) > 0 {
				entry = batch[0]
			}
			if rpcErr := hostRPCProcedureError(procedure, entry); rpcErr != nil {
				rpcErr.Status = resp.StatusCode
				return rpcErr
			}
		}
		message := strings.TrimSpace(string(body))
		if len(message) > 400 {
			message = message[:400] + "…"
		}
		if message == "" {
			message = resp.Status
		}
		return &hostRPCError{Procedure: procedure, Status: resp.StatusCode, Message: message}
	}
	return decodeHostTRPCResponse(procedure, body, out)
}

func (c *hostAgentClient) callChatV3(ctx context.Context, procedure string, input any, out any) error {
	return c.callTRPC(ctx, "/chat-v3", procedure, input, out)
}

type hostWorkspaceInfo struct {
	ID             string `json:"id"`
	ProjectID      string `json:"projectId"`
	WorktreePath   string `json:"worktreePath"`
	WorktreeExists bool   `json:"worktreeExists"`
	ArchivedAt     int64  `json:"archivedAt"`
}

func (c *hostAgentClient) workspace(ctx context.Context, workspaceID string) (*hostWorkspaceInfo, error) {
	var workspace hostWorkspaceInfo
	if err := c.callTRPC(ctx, "", "workspace.get", map[string]any{"id": workspaceID}, &workspace); err != nil {
		return nil, err
	}
	if workspace.ID == "" {
		workspace.ID = workspaceID
	}
	return &workspace, nil
}

type hostAgentConfig struct {
	ID                 string `json:"id"`
	PresetID           string `json:"presetId"`
	Label              string `json:"label"`
	Command            string `json:"command"`
	AcpEnabled         bool   `json:"acpEnabled"`
	AcpCommand         string `json:"acpCommand"`
	AcpProtocolVersion string `json:"acpProtocolVersion"`
	AcpDefaultModeID   string `json:"acpDefaultModeId"`
}

func hostCommandExecutable(command string) string {
	fields := strings.Fields(command)
	if len(fields) == 0 {
		return ""
	}
	executable := fields[0]
	if index := strings.LastIndexAny(executable, `/\\`); index >= 0 {
		executable = executable[index+1:]
	}
	return strings.ToLower(executable)
}

func hostChatLaunchPresetID(presetID, command string) string {
	executable := hostCommandExecutable(command)
	launchPresetID := presetID
	if executable == "omp" || executable == "omp.exe" {
		launchPresetID = "omp"
	}
	if strings.HasPrefix(presetID, "custom") {
		executable = strings.TrimSuffix(executable, ".exe")
		if executable == "vibe-acp" {
			return "vibe"
		}
		if executable == "claude" || executable == "codex" || executable == "vibe" {
			return executable
		}
	}
	return launchPresetID
}

func selectHostWorkspaceAgentConfig(configs []hostAgentConfig, target botExecutionTarget) (*hostAgentConfig, error) {
	if err := applyCustomAcpHarnessTarget(&target); err != nil {
		return nil, err
	}
	if target.AgentConfigID == "" {
		return nil, nil
	}
	for index := range configs {
		if configs[index].ID != target.AgentConfigID {
			continue
		}
		selected := &configs[index]
		if configID := parseCustomAcpHarness(target.Harness); configID != "" {
			if selected.ID != configID {
				return nil, fmt.Errorf("agentConfigId %q must equal custom ACP config id %q", target.AgentConfigID, configID)
			}
			if isBuiltinHostAgentPreset(selected.PresetID) {
				return nil, fmt.Errorf("host agent configuration %q is a builtin preset %q and cannot use custom ACP harness %q", selected.ID, selected.PresetID, target.Harness)
			}
			if !selected.AcpEnabled {
				return nil, fmt.Errorf("host agent configuration %q is not enabled for custom ACP", selected.ID)
			}
			return selected, nil
		}
		requiredPreset := hostHarnessPresetID(target.Harness)
		actualPreset := hostChatLaunchPresetID(selected.PresetID, selected.Command)
		if actualPreset != requiredPreset {
			return nil, fmt.Errorf("host agent configuration %q now runs preset %q, not preset %q required by harness %q", target.AgentConfigID, actualPreset, requiredPreset, target.Harness)
		}
		return selected, nil
	}
	return nil, fmt.Errorf("host agent configuration %q does not exist on the target machine", target.AgentConfigID)
}

func hostWorkspaceAgentConfig(ctx context.Context, client *hostAgentClient, target botExecutionTarget) (*hostAgentConfig, int, error) {
	if err := applyCustomAcpHarnessTarget(&target); err != nil {
		return nil, 0, err
	}
	if target.AgentConfigID == "" {
		return nil, 0, nil
	}
	configs, err := client.agentConfigs(ctx)
	if err != nil {
		return nil, 0, fmt.Errorf("list host agent configurations: %w", err)
	}
	selected, err := selectHostWorkspaceAgentConfig(configs, target)
	if err != nil {
		return nil, len(configs), err
	}
	return selected, len(configs), nil
}

type hostCatalogEffort struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

type hostCatalogModel struct {
	ID            string              `json:"id"`
	Label         string              `json:"label"`
	Efforts       []hostCatalogEffort `json:"efforts"`
	DefaultEffort *hostCatalogEffort  `json:"defaultEffort"`
}

type hostAgentModelCatalog struct {
	Models              []hostCatalogModel  `json:"models"`
	DefaultModel        *hostCatalogModel   `json:"defaultModel"`
	Efforts             []hostCatalogEffort `json:"efforts"`
	DefaultEffort       *hostCatalogEffort  `json:"defaultEffort"`
	Availability        string              `json:"availability"`
	AvailabilityProblem *struct {
		Message string `json:"message"`
	} `json:"availabilityProblem"`
}

func (c *hostAgentClient) agentConfigs(ctx context.Context) ([]hostAgentConfig, error) {
	var result []hostAgentConfig
	if err := c.callTRPC(ctx, "", "settings.agentConfigs.list", map[string]any{}, &result); err != nil {
		return nil, err
	}
	return result, nil
}

func (c *hostAgentClient) agentModels(ctx context.Context, agentID, workspaceID, projectID string) (*hostAgentModelCatalog, error) {
	input := map[string]any{"agent": agentID, "surface": "chat"}
	if workspaceID != "" {
		input["workspaceId"] = workspaceID
	}
	if projectID != "" {
		input["projectId"] = projectID
	}
	var result hostAgentModelCatalog
	if err := c.callTRPC(ctx, "", "agents.models", input, &result); err != nil {
		return nil, err
	}
	return &result, nil
}

func (c *hostAgentClient) validateWorkspace(ctx context.Context, target botExecutionTarget) (*hostWorkspaceInfo, error) {
	workspace, err := c.workspace(ctx, target.WorkspaceID)
	if err != nil {
		return nil, fmt.Errorf("host workspace %q validation failed: %w", target.WorkspaceID, err)
	}
	if workspace.ArchivedAt != 0 {
		return nil, fmt.Errorf("host workspace %q is archived", target.WorkspaceID)
	}
	if target.ProjectID != "" && workspace.ProjectID != target.ProjectID {
		return nil, fmt.Errorf("host workspace %q belongs to project %q, not configured project %q", target.WorkspaceID, workspace.ProjectID, target.ProjectID)
	}
	if !workspace.WorktreeExists {
		return nil, fmt.Errorf("host workspace %q worktree %q does not exist on the target machine", target.WorkspaceID, workspace.WorktreePath)
	}
	if strings.TrimSpace(workspace.WorktreePath) == "" {
		return nil, fmt.Errorf("host workspace %q did not report a worktree path", target.WorkspaceID)
	}
	return workspace, nil
}

type hostWorkspaceListRow struct {
	ID             string `json:"id"`
	ProjectID      string `json:"projectId"`
	Name           string `json:"name"`
	Branch         string `json:"branch,omitempty"`
	WorktreePath   string `json:"worktreePath"`
	WorktreeExists bool   `json:"worktreeExists"`
}

func (c *hostAgentClient) listWorkspaces(ctx context.Context) ([]hostWorkspaceListRow, error) {
	var rows []hostWorkspaceListRow
	if err := c.callTRPC(ctx, "", "workspace.list", map[string]any{}, &rows); err != nil {
		return nil, err
	}
	if rows == nil {
		rows = []hostWorkspaceListRow{}
	}
	return rows, nil
}

type hostChatCursor struct {
	Epoch string `json:"epoch"`
	Seq   int    `json:"seq"`
}

// hostChatSessionRow mirrors the host chat-v3 session row. The same row shape
// is returned by getSession (without live/terminalId) and listSessions (with
// them), so one struct serves both; the desktop chat history reads the same
// listSessions rows to show every session that exists on the target machine.
type hostChatSessionRow struct {
	SessionID        string `json:"sessionId"`
	Live             bool   `json:"live"`
	TerminalID       string `json:"terminalId"`
	ScopeID          string `json:"scopeId"`
	Harness          string `json:"harness"`
	HarnessSessionID string `json:"harnessSessionId"`
	AgentConfigID    string `json:"agentConfigId"`
	Epoch            string `json:"epoch"`
	Status           string `json:"status"`
	Title            string `json:"title"`
	QueuedCount      int    `json:"queuedCount"`
	UpdatedAt        int64  `json:"updatedAt"`
	ClosedAt         int64  `json:"closedAt"`
	ClosedByUser     bool   `json:"closedByUser"`
}

type hostChatCreateSessionResult struct {
	SessionID string `json:"sessionId"`
	Epoch     string `json:"epoch"`
}

type hostChatGetSessionResult struct {
	Live      bool                `json:"live"`
	Session   *hostChatSessionRow `json:"session"`
	Cursor    *hostChatCursor     `json:"cursor"`
	LastError string              `json:"lastError"`
}

type hostChatPromptResult struct {
	ItemID string `json:"itemId"`
	Queued bool   `json:"queued"`
}

type hostChatResumeInput struct {
	HarnessSessionID  string `json:"harnessSessionId"`
	ReplacesSessionID string `json:"replacesSessionId,omitempty"`
}

type hostChatCreateSessionInput struct {
	CommandID     string               `json:"commandId"`
	WorkspaceID   string               `json:"workspaceId"`
	Harness       string               `json:"harness"`
	AgentConfigID string               `json:"agentConfigId,omitempty"`
	ModeID        string               `json:"modeId,omitempty"`
	ModelID       string               `json:"modelId,omitempty"`
	EffortID      string               `json:"effortId,omitempty"`
	Resume        *hostChatResumeInput `json:"resume,omitempty"`
}

type hostChatUserContent struct {
	Type   string `json:"type"`
	Text   string `json:"text"`
	Hidden bool   `json:"hidden,omitempty"`
}

func (c *hostAgentClient) createSession(ctx context.Context, input hostChatCreateSessionInput) (*hostChatCreateSessionResult, error) {
	if input.CommandID == "" {
		input.CommandID = uuid.NewString()
	}
	var result hostChatCreateSessionResult
	if err := c.callChatV3(ctx, "createSession", input, &result); err != nil {
		return nil, err
	}
	if result.SessionID == "" {
		return nil, errors.New("host createSession returned no sessionId")
	}
	return &result, nil
}

func (c *hostAgentClient) getSession(ctx context.Context, sessionID string) (*hostChatGetSessionResult, error) {
	var result hostChatGetSessionResult
	if err := c.callChatV3(ctx, "getSession", map[string]any{"sessionId": sessionID}, &result); err != nil {
		return nil, err
	}
	return &result, nil
}

func (c *hostAgentClient) listSessions(ctx context.Context, workspaceID string, limit int) ([]hostChatSessionRow, error) {
	input := map[string]any{"limit": limit}
	if workspaceID != "" {
		input["workspaceId"] = workspaceID
	}
	var result []hostChatSessionRow
	if err := c.callChatV3(ctx, "listSessions", input, &result); err != nil {
		return nil, err
	}
	return result, nil
}

func (c *hostAgentClient) getItemsBefore(ctx context.Context, sessionID string, before *hostChatCursor, limit int) (json.RawMessage, error) {
	var result json.RawMessage
	input := map[string]any{"sessionId": sessionID, "limit": limit, "nestedSubagents": true}
	if before != nil && before.Epoch != "" {
		input["before"] = before
	}
	if err := c.callChatV3(ctx, "getItems", input, &result); err != nil {
		return nil, err
	}
	return result, nil
}

func (c *hostAgentClient) getItems(ctx context.Context, sessionID string, limit int) (json.RawMessage, error) {
	return c.getItemsBefore(ctx, sessionID, nil, limit)
}

// hostJournalPage is the chat-v3 getItems result: durable journal envelopes in
// chronological order plus the cursor to continue paging backwards.
type hostJournalPage struct {
	OK         bool               `json:"ok"`
	Reset      string             `json:"reset,omitempty"`
	Envelopes  []hostChatEnvelope `json:"envelopes"`
	NextBefore *hostChatCursor    `json:"nextBefore"`
}

// readSessionJournal pages the durable chat-v3 journal of one session from the
// newest entries backwards until it has collected at most maxEvents envelopes
// or reached the start of the epoch. The returned envelopes are chronological.
// This is the same data the desktop replays when it reopens a session, so the
// Bot's view of a taken-over session is derived from the host's journal rather
// than from a second history store.
func (c *hostAgentClient) readSessionJournal(ctx context.Context, sessionID string, maxEvents int) ([]hostChatEnvelope, error) {
	collected := []hostChatEnvelope{}
	var before *hostChatCursor
	for pages := 0; pages < 16 && len(collected) < maxEvents; pages++ {
		raw, err := c.getItemsBefore(ctx, sessionID, before, 500)
		if err != nil {
			return nil, err
		}
		var page hostJournalPage
		if err := json.Unmarshal(raw, &page); err != nil {
			return nil, &hostRPCError{Procedure: "getItems", Message: "unexpected journal page: " + err.Error()}
		}
		if !page.OK {
			if page.Reset != "" {
				return nil, &hostRPCError{Procedure: "getItems", Message: "journal page reset: " + page.Reset}
			}
			return nil, &hostRPCError{Procedure: "getItems", Message: "journal page reported ok=false"}
		}
		if len(page.Envelopes) == 0 {
			break
		}
		collected = append(page.Envelopes, collected...)
		if page.NextBefore == nil {
			break
		}
		if before != nil && (page.NextBefore.Epoch != before.Epoch || page.NextBefore.Seq >= before.Seq) {
			return nil, &hostRPCError{Procedure: "getItems", Message: fmt.Sprintf("journal pagination did not advance at %s:%d", before.Epoch, before.Seq)}
		}
		before = page.NextBefore
	}
	if len(collected) > maxEvents {
		collected = collected[len(collected)-maxEvents:]
	}
	return collected, nil
}

// hostApprovalState is the latest durable state of one approval_request item.
type hostApprovalState struct {
	ID       string         `json:"id"`
	Status   string         `json:"status"`
	Title    string         `json:"title"`
	Decision map[string]any `json:"decision,omitempty"`
	TurnID   string         `json:"turnId"`
}

// approvalState resolves an approval from the host journal. The host is the
// arbiter for approvals: its ACP adapter drops a response for an approval that
// is no longer pending, so a second client cannot make the same approval run
// twice. Reading the durable item back tells the caller whether their decision
// is the one that was applied.
func (c *hostAgentClient) approvalState(ctx context.Context, sessionID, approvalID string) (*hostApprovalState, error) {
	envelopes, err := c.readSessionJournal(ctx, sessionID, 2000)
	if err != nil {
		return nil, err
	}
	var state *hostApprovalState
	for index := range envelopes {
		envelope := &envelopes[index]
		if len(envelope.Event) == 0 {
			continue
		}
		var event hostChatDurableEvent
		if json.Unmarshal(envelope.Event, &event) != nil || event.Type != "item" || len(event.Item) == 0 {
			continue
		}
		var item hostChatItem
		if json.Unmarshal(event.Item, &item) != nil || item.ID != approvalID || item.Kind != "approval_request" {
			continue
		}
		state = &hostApprovalState{ID: item.ID, Status: item.Status, Title: item.Title, TurnID: event.TurnID}
		if len(item.Decision) != 0 && string(item.Decision) != "null" {
			_ = json.Unmarshal(item.Decision, &state.Decision)
		}
	}
	return state, nil
}

func stableHostCommandID(seed string) string {
	sum := sha256.Sum256([]byte(seed))
	var id uuid.UUID
	copy(id[:], sum[:16])
	id[6] = (id[6] & 0x0f) | 0x50
	id[8] = (id[8] & 0x3f) | 0x80
	return id.String()
}

func hostPromptCommandID(clientID string) string {
	if candidate := strings.TrimPrefix(clientID, "yanhuo-bot-"); uuid.Validate(candidate) == nil {
		return candidate
	}
	return stableHostCommandID("prompt:" + clientID)
}

func (c *hostAgentClient) prompt(ctx context.Context, sessionID, clientID string, content []hostChatUserContent) (*hostChatPromptResult, error) {
	input := map[string]any{
		"commandId": hostPromptCommandID(clientID),
		"sessionId": sessionID,
		"clientId":  clientID,
		"content":   content,
	}
	var result hostChatPromptResult
	if err := c.callChatV3(ctx, "prompt", input, &result); err != nil {
		return nil, err
	}
	if result.ItemID == "" {
		return nil, errors.New("host prompt returned no itemId")
	}
	return &result, nil
}

func (c *hostAgentClient) cancelTurn(ctx context.Context, sessionID, turnID string) error {
	input := map[string]any{
		"commandId": stableHostCommandID("cancel:" + sessionID + ":" + turnID),
		"sessionId": sessionID,
		"turnId":    turnID,
	}
	return c.callChatV3(ctx, "cancelTurn", input, nil)
}

func (c *hostAgentClient) removeQueuedPrompt(ctx context.Context, sessionID, itemID string) error {
	input := map[string]any{
		"commandId": stableHostCommandID("remove-queued:" + sessionID + ":" + itemID),
		"sessionId": sessionID,
		"itemId":    itemID,
	}
	return c.callChatV3(ctx, "removeQueuedPrompt", input, nil)
}

func (c *hostAgentClient) respondToApproval(ctx context.Context, sessionID, approvalID string, decision map[string]any) error {
	decisionJSON, _ := json.Marshal(decision)
	input := map[string]any{
		"commandId":  stableHostCommandID("approval:" + sessionID + ":" + approvalID + ":" + string(decisionJSON)),
		"sessionId":  sessionID,
		"approvalId": approvalID,
		"decision":   decision,
	}
	return c.callChatV3(ctx, "respondToApproval", input, nil)
}

func (c *hostAgentClient) closeSession(ctx context.Context, sessionID string) error {
	input := map[string]any{
		"commandId": stableHostCommandID("close:" + sessionID),
		"sessionId": sessionID,
	}
	return c.callChatV3(ctx, "closeSession", input, nil)
}

func (c *hostAgentClient) openStream(ctx context.Context, sessionID string, since *hostChatCursor) (*websocket.Conn, error) {
	token, err := c.token(ctx)
	if err != nil {
		return nil, err
	}
	base := strings.TrimRight(c.server.relayURL, "/")
	parsed, err := url.Parse(base)
	if err != nil || parsed.Host == "" {
		return nil, fmt.Errorf("control relay URL %q is invalid", c.server.relayURL)
	}
	switch parsed.Scheme {
	case "http":
		parsed.Scheme = "ws"
	case "https":
		parsed.Scheme = "wss"
	case "ws", "wss":
	default:
		return nil, fmt.Errorf("control relay URL %q is not a WebSocket-compatible URL", c.server.relayURL)
	}
	query := url.Values{}
	query.Set("deltas", "text")
	query.Set("nestedSubagents", "1")
	if since != nil && since.Epoch != "" {
		query.Set("since", fmt.Sprintf("%s:%d", since.Epoch, since.Seq))
	}
	query.Set("token", token)
	endpoint := strings.TrimRight(base, "/") + "/hosts/" + url.PathEscape(c.hostID()) + "/chat-v3/sessions/" + url.PathEscape(sessionID) + "/stream?" + query.Encode()
	if strings.HasPrefix(endpoint, "https://") {
		endpoint = "wss://" + strings.TrimPrefix(endpoint, "https://")
	} else if strings.HasPrefix(endpoint, "http://") {
		endpoint = "ws://" + strings.TrimPrefix(endpoint, "http://")
	}
	conn, resp, err := websocket.Dial(ctx, endpoint, nil)
	if err != nil {
		if resp != nil {
			return nil, fmt.Errorf("host chat stream connection failed with HTTP %d: %w", resp.StatusCode, err)
		}
		return nil, fmt.Errorf("host chat stream connection failed: %w", err)
	}
	conn.SetReadLimit(relayMessageReadLimitBytes)
	return conn, nil
}

func (s *Server) validateHostWorkspaceMachine(ctx context.Context, userID, organizationID, machineID string) error {
	var count int
	if err := s.auth.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM hosts WHERE organization_id=? AND machine_id=?`, organizationID, machineID).Scan(&count); err != nil {
		return err
	}
	if count == 0 {
		return fmt.Errorf("host-workspace target machine %q is not registered in organization %q", machineID, organizationID)
	}
	allowed, err := s.auth.UserHasHost(ctx, userID, organizationID, machineID)
	if err != nil {
		return err
	}
	if !allowed {
		return fmt.Errorf("acting user %q does not have access to host-workspace target machine %q", userID, machineID)
	}
	if !s.IsRelayHostOnline(organizationID, machineID) {
		return fmt.Errorf("host-workspace target machine %q is offline", machineID)
	}
	return nil
}

func (s *Server) probeHostWorkspaceExecution(ctx context.Context, userID, organizationID string, env botEnvironment) (*botExecutionProbe, error) {
	target := env.Target
	if err := validateHostWorkspaceTarget(target); err != nil {
		return nil, err
	}
	if strings.TrimSpace(organizationID) == "" {
		return nil, errors.New("host-workspace target validation requires an organization")
	}
	if strings.TrimSpace(userID) == "" {
		return nil, errors.New("host-workspace target validation requires an acting user")
	}
	if err := s.validateHostWorkspaceMachine(ctx, userID, organizationID, target.MachineID); err != nil {
		return nil, err
	}
	client := s.newHostAgentClient(organizationID, target.MachineID, userID)
	workspace, err := client.validateWorkspace(ctx, target)
	if err != nil {
		return nil, err
	}
	return &botExecutionProbe{
		Target:        target,
		Mode:          botExecutionModeHost,
		Workdir:       workspace.WorktreePath,
		ActualWorkdir: workspace.WorktreePath,
		Channel:       hostWorkspaceChannel,
		User:          userID,
		Writable:      true,
		CheckedAt:     time.Now().UTC(),
	}, nil
}

func scanHostExists(ctx context.Context, db *sql.DB, organizationID, machineID string) (bool, error) {
	var count int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM hosts WHERE organization_id=? AND machine_id=?`, organizationID, machineID).Scan(&count); err != nil {
		return false, err
	}
	return count > 0, nil
}
