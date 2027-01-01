package control

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

// Level 5: the bot shares the desktop's remote chat session.
//
// Every procedure in this file reaches the target machine through the same
// chain a bot prompt uses and the desktop chat pane uses:
//
//	bot client -> controld agent.* -> relay /hosts/{org}:{machine} -> Host Service
//	           -> chat-v3 (the desktop's Chat Runtime) -> the same ACP/CLI session
//
// Nothing here starts a model loop of its own: a takeover only reads the host
// journal, follows the host stream, and forwards approvals/cancels to the host.

// botSessionHostBinding is the durable per-Bot-session host selection stored
// on agent_sessions.host_target_binding. It lets inbound Bot messages
// (DM / @bot channel commands and follow-up prompts) preserve the exact
// (organization, machine, project, workspace, engine/model, chatSessionId,
// harnessSessionId, epoch) tuple across turns and controld restarts.
type botSessionHostBinding struct {
	OrganizationID   string `json:"organizationId,omitempty"`
	MachineID        string `json:"machineId,omitempty"`
	SSHHostID        string `json:"sshHostId,omitempty"`
	ProjectID        string `json:"projectId,omitempty"`
	WorkspaceID      string `json:"workspaceId,omitempty"`
	Harness          string `json:"harness,omitempty"`
	AgentConfigID    string `json:"agentConfigId,omitempty"`
	ModeID           string `json:"modeId,omitempty"`
	ModelID          string `json:"modelId,omitempty"`
	EffortID         string `json:"effortId,omitempty"`
	ChatSessionID    string `json:"chatSessionId,omitempty"`
	HarnessSessionID string `json:"harnessSessionId,omitempty"`
	Epoch            string `json:"epoch,omitempty"`
	ExplicitSession  bool   `json:"explicitSession,omitempty"`
	UpdatedAtMs      int64  `json:"updatedAtMs,omitempty"`
}

func (b botSessionHostBinding) executionTarget() botExecutionTarget {
	harness := strings.TrimSpace(b.Harness)
	if harness == "" {
		harness = defaultHostWorkspaceHarness
	}
	target := botExecutionTarget{
		Kind:          botExecutionTargetHostWorkspace,
		MachineID:     strings.TrimSpace(b.MachineID),
		SSHHostID:     strings.TrimSpace(b.SSHHostID),
		ProjectID:     strings.TrimSpace(b.ProjectID),
		WorkspaceID:   strings.TrimSpace(b.WorkspaceID),
		Harness:       harness,
		AgentConfigID: strings.TrimSpace(b.AgentConfigID),
		ModeID:        strings.TrimSpace(b.ModeID),
		ModelID:       strings.TrimSpace(b.ModelID),
		EffortID:      strings.TrimSpace(b.EffortID),
	}
	_ = applyCustomAcpHarnessTarget(&target)
	return target
}

func (s *Server) loadBotSessionHostBinding(ctx context.Context, sessionID string) (botSessionHostBinding, bool) {
	if strings.TrimSpace(sessionID) == "" || s == nil || s.auth == nil || s.auth.db == nil {
		return botSessionHostBinding{}, false
	}
	var raw string
	err := s.auth.db.QueryRowContext(ctx, `SELECT COALESCE(host_target_binding,'') FROM agent_sessions WHERE id=?`, sessionID).Scan(&raw)
	if err != nil || strings.TrimSpace(raw) == "" {
		return botSessionHostBinding{}, false
	}
	var binding botSessionHostBinding
	if json.Unmarshal([]byte(raw), &binding) != nil {
		return botSessionHostBinding{}, false
	}
	return binding, true
}

func (s *Server) saveBotSessionHostBinding(ctx context.Context, sessionID string, binding botSessionHostBinding) error {
	if strings.TrimSpace(sessionID) == "" || s == nil || s.auth == nil || s.auth.db == nil {
		return nil
	}
	binding.UpdatedAtMs = nowMillis()
	encoded, err := json.Marshal(binding)
	if err != nil {
		return err
	}
	writeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	_, err = s.auth.db.ExecContext(writeCtx, `UPDATE agent_sessions SET host_target_binding=?, last_activity_at=? WHERE id=?`, string(encoded), nowMillis(), sessionID)
	return err
}

func (s *Server) clearBotSessionHostBinding(ctx context.Context, sessionID string) error {
	if strings.TrimSpace(sessionID) == "" || s == nil || s.auth == nil || s.auth.db == nil {
		return nil
	}
	_, err := s.auth.db.ExecContext(ctx, `UPDATE agent_sessions SET host_target_binding=NULL, last_activity_at=? WHERE id=?`, nowMillis(), sessionID)
	return err
}

func (s *Server) syncBotSessionHostBindingFromTurn(ctx context.Context, sessionID, organizationID string, metadata *hostWorkspaceTurnMetadata) {
	if strings.TrimSpace(sessionID) == "" || metadata == nil {
		return
	}
	existing, _ := s.loadBotSessionHostBinding(ctx, sessionID)
	if existing.OrganizationID == "" {
		existing.OrganizationID = organizationID
	}
	if metadata.Target.MachineID != "" {
		existing.MachineID = metadata.Target.MachineID
	}
	if metadata.Target.SSHHostID != "" {
		existing.SSHHostID = metadata.Target.SSHHostID
	}
	if metadata.Target.ProjectID != "" {
		existing.ProjectID = metadata.Target.ProjectID
	}
	if metadata.Target.WorkspaceID != "" {
		existing.WorkspaceID = metadata.Target.WorkspaceID
	}
	if metadata.Target.Harness != "" {
		existing.Harness = metadata.Target.Harness
	}
	if metadata.Target.AgentConfigID != "" {
		existing.AgentConfigID = metadata.Target.AgentConfigID
	}
	if metadata.Target.ModeID != "" {
		existing.ModeID = metadata.Target.ModeID
	}
	if metadata.Target.ModelID != "" {
		existing.ModelID = metadata.Target.ModelID
	}
	if metadata.Target.EffortID != "" {
		existing.EffortID = metadata.Target.EffortID
	}
	if metadata.ChatSessionID != "" {
		existing.ChatSessionID = metadata.ChatSessionID
	}
	if metadata.HarnessSessionID != "" {
		existing.HarnessSessionID = metadata.HarnessSessionID
	}
	if metadata.Epoch != "" {
		existing.Epoch = metadata.Epoch
	}
	_ = s.saveBotSessionHostBinding(ctx, sessionID, existing)
}

func (s *Server) resolveHostOrganization(ctx context.Context, userID, explicitOrgID, sessionID string) (string, error) {
	organizationID := strings.TrimSpace(explicitOrgID)
	if organizationID == "" {
		if sid := strings.TrimSpace(sessionID); sid != "" {
			session, err := s.sessionForUser(ctx, userID, sid)
			if err != nil {
				return "", err
			}
			organizationID = session.OrganizationID
		} else {
			orgs, err := s.auth.OrganizationsForUser(ctx, userID)
			if err != nil || len(orgs) == 0 {
				return "", newTRPCError("FORBIDDEN", "Not an organization member", 403)
			}
			organizationID = orgs[0].ID
		}
	}
	member, err := s.auth.IsOrganizationMember(ctx, userID, organizationID)
	if err != nil || !member {
		return "", newTRPCError("FORBIDDEN", "Not an organization member", 403)
	}
	return organizationID, nil
}

// hostTargetInput resolves the machine/workspace a host-session operation
// applies to and proves the acting user may operate on that machine. The
// target must be explicit; there is no "current environment" fallback.
func (s *Server) hostTargetInput(ctx context.Context, userID string, input map[string]any) (string, botExecutionTarget, error) {
	var target botExecutionTarget
	raw := input["executionTarget"]
	if raw == nil {
		if decoded := decodeBotExecutionTarget(input); decoded != nil && (decoded.MachineID != "" || decoded.WorkspaceID != "") {
			raw = input
		}
	}
	decoded := decodeBotExecutionTarget(raw)
	if decoded == nil {
		return "", target, newTRPCError("BAD_REQUEST", "executionTarget with machineId and workspaceId is required", 400)
	}
	decoded.Kind = botExecutionTargetHostWorkspace
	target = normalizedBotExecutionTarget(botRuntimeConfig{Target: decoded})
	if err := validateHostWorkspaceTarget(target); err != nil {
		return "", target, newTRPCError("BAD_REQUEST", err.Error(), 400)
	}
	organizationID, err := s.resolveHostOrganization(ctx, userID, inputString(input, "organizationId"), inputString(input, "sessionId"))
	if err != nil {
		return "", target, err
	}
	if err := s.validateHostWorkspaceMachine(ctx, userID, organizationID, target.MachineID); err != nil {
		return "", target, newTRPCError("FORBIDDEN", err.Error(), 403)
	}
	return organizationID, target, nil
}

func hostSessionWire(row *hostChatSessionRow) map[string]any {
	return map[string]any{
		"chatSessionId":    row.SessionID,
		"harnessSessionId": row.HarnessSessionID,
		"workspaceId":      row.ScopeID,
		"harness":          row.Harness,
		"engine":           row.Harness,
		"epoch":            row.Epoch,
		"agentConfigId":    row.AgentConfigID,
		"status":           row.Status,
		"live":             row.Live,
		"title":            row.Title,
		"queuedCount":      row.QueuedCount,
		"updatedAt":        row.UpdatedAt,
		"closedAt":         row.ClosedAt,
		"closedByUser":     row.ClosedByUser,
		"terminalId":       row.TerminalID,
	}
}

func hostSessionIdentityWire(organizationID string, target botExecutionTarget, row *hostChatSessionRow) map[string]any {
	identity := map[string]any{
		"organizationId": organizationID,
		"machineId":      target.MachineID,
		"projectId":      target.ProjectID,
		"workspaceId":    target.WorkspaceID,
	}
	if row != nil {
		identity["chatSessionId"] = row.SessionID
		identity["harnessSessionId"] = row.HarnessSessionID
		identity["engine"] = row.Harness
		identity["harness"] = row.Harness
		identity["epoch"] = row.Epoch
		identity["agentConfigId"] = row.AgentConfigID
	}
	return identity
}

// listHostWorkspacesAPI lists workspaces on an authorized online machine.
func (s *Server) listHostWorkspacesAPI(ctx context.Context, userID string, input map[string]any) (map[string]any, error) {
	machineID := strings.TrimSpace(inputString(input, "machineId"))
	if machineID == "" {
		if rawTarget, ok := input["executionTarget"].(map[string]any); ok {
			machineID = strings.TrimSpace(inputString(rawTarget, "machineId"))
		}
	}
	if machineID == "" {
		return nil, newTRPCError("BAD_REQUEST", "machineId is required", 400)
	}
	organizationID, err := s.resolveHostOrganization(ctx, userID, inputString(input, "organizationId"), inputString(input, "sessionId"))
	if err != nil {
		return nil, err
	}
	if err := s.validateHostWorkspaceMachine(ctx, userID, organizationID, machineID); err != nil {
		return nil, newTRPCError("FORBIDDEN", err.Error(), 403)
	}
	client := s.newHostAgentClient(organizationID, machineID, userID)
	rows, err := client.listWorkspaces(ctx)
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", fmt.Sprintf("list host workspaces: %v", err), 400)
	}
	workspaces := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		workspaces = append(workspaces, map[string]any{
			"id":             row.ID,
			"workspaceId":    row.ID,
			"projectId":      row.ProjectID,
			"name":           row.Name,
			"branch":         row.Branch,
			"worktreePath":   row.WorktreePath,
			"worktreeExists": row.WorktreeExists,
		})
	}
	return map[string]any{
		"organizationId": organizationID,
		"machineId":      machineID,
		"workspaces":     workspaces,
	}, nil
}

// listHostSessionsAPI returns the chat-v3 sessions that exist on the target
// machine for the workspace. These are exactly the rows the desktop chat
// history lists, so a session created by the bot shows up on the desktop and
// a session created on the desktop can be selected by the bot.
func (s *Server) listHostSessionsAPI(ctx context.Context, userID string, input map[string]any) (map[string]any, error) {
	organizationID, target, err := s.hostTargetInput(ctx, userID, input)
	if err != nil {
		return nil, err
	}
	limit := 200
	if raw, ok := input["limit"].(float64); ok && raw > 0 {
		limit = min(int(raw), 500)
	}
	client := s.newHostAgentClient(organizationID, target.MachineID, userID)
	rows, err := client.listSessions(ctx, target.WorkspaceID, limit)
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", fmt.Sprintf("list host chat sessions: %v", err), 400)
	}
	sessions := []map[string]any{}
	for index := range rows {
		if rows[index].ScopeID != target.WorkspaceID {
			continue
		}
		if target.Harness != "" && target.Harness != defaultHostWorkspaceHarness && rows[index].Harness != target.Harness {
			continue
		}
		sessions = append(sessions, hostSessionWire(&rows[index]))
	}
	return map[string]any{
		"organizationId": organizationID,
		"machineId":      target.MachineID,
		"projectId":      target.ProjectID,
		"workspaceId":    target.WorkspaceID,
		"chatRuntime":    "chat-v3",
		"channel":        hostWorkspaceChannel,
		"sessions":       sessions,
		"desktopVisible": true,
	}, nil
}

// hostSessionStateAPI reports the durable state of one host chat session:
// its identity, running turn, pending approvals and a tool summary. It is a
// read-only view of the host journal (the desktop's history), not a second
// history kept by the control plane. When chatSessionId drifted after a
// Desktop restart, it re-resolves strictly by harnessSessionId within the
// same (organization, machine, workspace) and fails explicitly on ambiguity.
func (s *Server) hostSessionStateAPI(ctx context.Context, userID string, input map[string]any) (map[string]any, error) {
	organizationID, target, err := s.hostTargetInput(ctx, userID, input)
	if err != nil {
		return nil, err
	}
	chatSessionID := strings.TrimSpace(inputString(input, "chatSessionId"))
	if chatSessionID == "" {
		return nil, newTRPCError("BAD_REQUEST", "chatSessionId is required", 400)
	}
	knownHarnessID := strings.TrimSpace(inputString(input, "harnessSessionId"))
	if knownHarnessID == "" {
		if sessionID := strings.TrimSpace(inputString(input, "sessionId")); sessionID != "" {
			if binding, ok := s.loadBotSessionHostBinding(ctx, sessionID); ok && binding.ChatSessionID == chatSessionID {
				knownHarnessID = binding.HarnessSessionID
			}
		}
	}
	client := s.newHostAgentClient(organizationID, target.MachineID, userID)
	resolved, err := resolveHostChatSession(ctx, client, target, chatSessionID, knownHarnessID, "", false)
	if err != nil {
		return nil, err
	}
	journal, err := client.readSessionJournal(ctx, resolved.ResolvedChatSessionID, hostAttachJournalLimit)
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", fmt.Sprintf("read host chat session journal: %v", err), 400)
	}
	summary := summarizeHostSession(resolved.State, journal)
	summary.ChatSessionID = resolved.ResolvedChatSessionID
	return map[string]any{
		"organizationId":         organizationID,
		"machineId":              target.MachineID,
		"projectId":              target.ProjectID,
		"workspaceId":            target.WorkspaceID,
		"requestedChatSessionId": resolved.RequestedChatSessionID,
		"resolvedChatSessionId":  resolved.ResolvedChatSessionID,
		"reResolved":             resolved.ReResolved,
		"identity":               hostSessionIdentityWire(organizationID, target, resolved.Row),
		"session":                summary,
		"checkedAt":              time.Now().UTC(),
	}, nil
}

// hostCatalogAPI lists the ACP agents and the model catalog the target
// machine actually offers, read through the same procedures the desktop's
// agent/model pickers use.
func (s *Server) hostCatalogAPI(ctx context.Context, userID string, input map[string]any) (map[string]any, error) {
	organizationID, target, err := s.hostTargetInput(ctx, userID, input)
	if err != nil {
		return nil, err
	}
	client := s.newHostAgentClient(organizationID, target.MachineID, userID)
	configs, err := client.agentConfigs(ctx)
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", fmt.Sprintf("list host agent configurations: %v", err), 400)
	}
	if err := applyCustomAcpHarnessTarget(&target); err != nil {
		return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
	}
	agents := []map[string]any{}
	for _, config := range configs {
		agents = append(agents, map[string]any{
			"agentConfigId": config.ID,
			"presetId":      config.PresetID,
			"harness":       hostHarnessForConfig(config),
			"label":         config.Label,
			"command":       config.Command,
			"acpEnabled":    config.AcpEnabled,
		})
	}
	catalogAgentID := hostCatalogAgentID(target)
	catalog, err := client.agentModels(ctx, catalogAgentID, target.WorkspaceID, target.ProjectID)
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", fmt.Sprintf("read host agent model catalog for %q: %v", catalogAgentID, err), 400)
	}
	models := []map[string]any{}
	for _, model := range catalog.Models {
		efforts := []map[string]any{}
		for _, effort := range model.Efforts {
			efforts = append(efforts, map[string]any{"id": effort.ID, "label": effort.Label})
		}
		models = append(models, map[string]any{"id": model.ID, "label": model.Label, "efforts": efforts})
	}
	return map[string]any{
		"organizationId":   organizationID,
		"machineId":        target.MachineID,
		"workspaceId":      target.WorkspaceID,
		"agents":           agents,
		"catalogAgent":     catalogAgentID,
		"models":           models,
		"availability":     catalog.Availability,
		"paidInferenceRun": false,
	}, nil
}

// hostHarnessForPreset maps a host agent config to the chat-v3 harness name a
// session must be created with to launch that config.
func hostHarnessForPreset(presetID, command string) string {
	switch hostChatLaunchPresetID(presetID, command) {
	case "yanhuo-coder":
		return "yanhuo-coder-acp"
	case "claude":
		return "claude-acp"
	case "codex":
		return "codex-acp"
	case "gemini":
		return "gemini-acp"
	case "opencode":
		return "opencode-acp"
	case "vibe":
		return "vibe-acp"
	case "pi":
		return "pi-acp"
	case "pdev":
		return "pdev-acp"
	default:
		return hostChatLaunchPresetID(presetID, command) + "-acp"
	}
}

// attachHostSessionAPI starts a takeover turn: the bot session follows the
// named host chat session (created by the desktop or anyone else) until its
// running turn settles, mirroring prompts, tool calls and approvals into the
// bot transcript. It never creates a host session or sends a prompt.
// When chatSessionId drifted after a Desktop restart, it re-resolves strictly
// by harnessSessionId within the same (organization, machine, workspace) and
// fails explicitly with CONFLICT when ambiguous.
func (s *Server) attachHostSessionAPI(ctx context.Context, userID string, input map[string]any) (map[string]any, error) {
	sessionID := strings.TrimSpace(inputString(input, "sessionId"))
	if sessionID == "" {
		return nil, newTRPCError("BAD_REQUEST", "sessionId is required", 400)
	}
	session, err := s.sessionForUser(ctx, userID, sessionID)
	if err != nil {
		return nil, err
	}
	if input["organizationId"] == nil || strings.TrimSpace(inputString(input, "organizationId")) == "" {
		input["organizationId"] = session.OrganizationID
	} else if strings.TrimSpace(inputString(input, "organizationId")) != session.OrganizationID {
		return nil, newTRPCError("FORBIDDEN", "host target organization does not match bot session organization", 403)
	}
	organizationID, target, err := s.hostTargetInput(ctx, userID, input)
	if err != nil {
		return nil, err
	}
	chatSessionID := strings.TrimSpace(inputString(input, "chatSessionId"))
	if chatSessionID == "" {
		return nil, newTRPCError("BAD_REQUEST", "chatSessionId is required", 400)
	}
	promptID := strings.TrimSpace(inputString(input, "promptId"))
	knownHarnessID := strings.TrimSpace(inputString(input, "harnessSessionId"))
	if knownHarnessID == "" {
		if binding, ok := s.loadBotSessionHostBinding(ctx, sessionID); ok && binding.ChatSessionID == chatSessionID {
			knownHarnessID = binding.HarnessSessionID
		}
	}
	// The session must exist, be live (or uniquely re-resolve to a live
	// successor sharing harnessSessionId in the same workspace) and belong to
	// the target workspace before a turn is queued, so a wrong machine/session
	// or ambiguity is rejected synchronously instead of failing a turn later.
	client := s.newHostAgentClient(organizationID, target.MachineID, userID)
	resolved, err := resolveHostChatSession(ctx, client, target, chatSessionID, knownHarnessID, "", true)
	if err != nil {
		return nil, err
	}
	hostRow := resolved.Row
	if promptID != "" {
		var existing string
		if err := s.auth.db.QueryRowContext(ctx, `SELECT id FROM agent_turns WHERE session_id=? AND prompt_id=?`, sessionID, promptID).Scan(&existing); err == nil {
			return map[string]any{
				"turnId":                 existing,
				"sessionId":              sessionID,
				"chatSessionId":          hostRow.SessionID,
				"requestedChatSessionId": resolved.RequestedChatSessionID,
				"resolvedChatSessionId":  resolved.ResolvedChatSessionID,
				"reResolved":             resolved.ReResolved,
				"harnessSessionId":       hostRow.HarnessSessionID,
				"engine":                 hostRow.Harness,
				"epoch":                  hostRow.Epoch,
				"deduplicated":           true,
			}, nil
		}
	} else {
		promptID = uuid.NewString()
	}
	target.Harness = hostRow.Harness
	if hostRow.AgentConfigID != "" {
		target.AgentConfigID = hostRow.AgentConfigID
	}
	seed := s.seedHostAttachExecution(ctx, session.AgentID, sessionID, target, hostRow.SessionID, hostRow.HarnessSessionID, hostRow.Epoch)
	turnID := uuid.NewString()
	now := nowMillis()
	text := fmt.Sprintf("接管主机会话 %s", hostRow.SessionID)
	_, err = s.auth.db.ExecContext(ctx, `INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,channel_id,message_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_ssh_host_id,execution_project_id,execution_workspace_id,execution_workdir,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		turnID, session.OrganizationID, session.AgentID, sessionID, promptID, userID, session.ChannelID, nil, "queued", text, now, now,
		nullableStringValue(seed.Kind), nullableStringValue(seed.Mode), nullableStringValue(seed.MachineID), nullableStringValue(seed.SSHHostID), nullableStringValue(seed.ProjectID), nullableStringValue(seed.WorkspaceID), nullableStringValue(seed.Workdir), nullableStringValue(seed.ExecutorMetadata))
	if err != nil {
		var existing string
		if s.auth.db.QueryRowContext(ctx, `SELECT id FROM agent_turns WHERE session_id=? AND prompt_id=?`, sessionID, promptID).Scan(&existing) == nil {
			return map[string]any{
				"turnId":                 existing,
				"sessionId":              sessionID,
				"chatSessionId":          hostRow.SessionID,
				"requestedChatSessionId": resolved.RequestedChatSessionID,
				"resolvedChatSessionId":  resolved.ResolvedChatSessionID,
				"reResolved":             resolved.ReResolved,
				"harnessSessionId":       hostRow.HarnessSessionID,
				"engine":                 hostRow.Harness,
				"epoch":                  hostRow.Epoch,
				"deduplicated":           true,
			}, nil
		}
		return nil, err
	}
	_ = s.saveBotSessionHostBinding(ctx, sessionID, botSessionHostBinding{
		OrganizationID:   organizationID,
		MachineID:        target.MachineID,
		SSHHostID:        target.SSHHostID,
		ProjectID:        target.ProjectID,
		WorkspaceID:      target.WorkspaceID,
		Harness:          target.Harness,
		AgentConfigID:    target.AgentConfigID,
		ModeID:           target.ModeID,
		ModelID:          target.ModelID,
		EffortID:         target.EffortID,
		ChatSessionID:    hostRow.SessionID,
		HarnessSessionID: hostRow.HarnessSessionID,
		Epoch:            hostRow.Epoch,
		ExplicitSession:  true,
	})
	var messageID string
	var msg map[string]any
	if session.ChannelID != nil {
		var msgErr error
		msg, msgErr = s.auth.SendChannelMessage(ctx, session.AgentID, *session.ChannelID, "_Thinking…_", nil, "", nil, nil)
		if msgErr == nil {
			messageID, _ = msg["id"].(string)
			if messageID != "" {
				_, _ = s.auth.db.ExecContext(ctx, `UPDATE agent_turns SET message_id=? WHERE id=?`, messageID, turnID)
			}
		}
	}
	_ = s.ensureAgentSessionJournal(ctx, sessionID)
	s.recordBotPromptEvent(ctx, sessionID, turnID, promptID, text, now)
	go s.runBotTurn(turnID)
	if messageID != "" {
		s.publishChannelMessage(ctx, *session.ChannelID, msg)
	}
	return map[string]any{
		"turnId":                 turnID,
		"sessionId":              sessionID,
		"chatSessionId":          hostRow.SessionID,
		"requestedChatSessionId": resolved.RequestedChatSessionID,
		"resolvedChatSessionId":  resolved.ResolvedChatSessionID,
		"reResolved":             resolved.ReResolved,
		"harnessSessionId":       hostRow.HarnessSessionID,
		"engine":                 hostRow.Harness,
		"epoch":                  hostRow.Epoch,
		"machineId":              target.MachineID,
		"workspaceId":            target.WorkspaceID,
		"identity":               hostSessionIdentityWire(organizationID, target, hostRow),
		"messageId":              messageID,
		"status":                 "queued",
		"operation":              hostTurnOperationAttach,
	}, nil
}

// hostSessionTurnStateAPI reports what a bot turn currently knows about its
// host session: the identity chain (machine -> workspace -> chat session ->
// harness session -> engine -> epoch), the host turn id and the attach marker.
func (s *Server) hostSessionTurnStateAPI(ctx context.Context, userID, turnID string) (map[string]any, error) {
	var sessionID, status, metadataRaw string
	err := s.auth.db.QueryRowContext(ctx, `SELECT session_id,status,COALESCE(executor_metadata,'') FROM agent_turns WHERE id=?`, turnID).Scan(&sessionID, &status, &metadataRaw)
	if err != nil {
		return nil, newTRPCError("NOT_FOUND", "turn not found", 404)
	}
	if _, err := s.sessionForUser(ctx, userID, sessionID); err != nil {
		return nil, err
	}
	metadata, ok := decodeHostWorkspaceTurnMetadata(metadataRaw)
	if !ok {
		return nil, newTRPCError("BAD_REQUEST", "turn is not backed by a host chat session", 400)
	}
	return map[string]any{
		"turnId":                turnID,
		"turnStatus":            status,
		"machineId":             metadata.Target.MachineID,
		"workspaceId":           metadata.Target.WorkspaceID,
		"projectId":             metadata.Target.ProjectID,
		"chatSessionId":         metadata.ChatSessionID,
		"harnessSessionId":      metadata.HarnessSessionID,
		"epoch":                 metadata.Epoch,
		"hostTurnId":            metadata.HostTurnID,
		"hostPromptItemId":      metadata.HostPromptItemID,
		"explicitChatSessionId": metadata.ExplicitChatSessionID,
		"engine":                metadata.Target.Harness,
		"harness":               metadata.Target.Harness,
		"agentConfigId":         metadata.Target.AgentConfigID,
		"operation":             metadata.Operation,
		"attachedAtMs":          metadata.AttachedAtMs,
		"channel":               hostWorkspaceChannel,
	}, nil
}

func isAmbiguousSessionError(err error) bool {
	var ambiguous *hostSessionAmbiguousError
	return errors.As(err, &ambiguous)
}
