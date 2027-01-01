package control

import (
	"context"
	"fmt"
	"strings"

	"github.com/google/uuid"
)

type botInboundRequest struct {
	SessionID        string
	PromptID         string
	Text             string
	ThreadRootID     *string
	TriggerMessageID string
	ExecutionTarget  *botExecutionTarget
	ChatSessionID    string
	FromChannel      bool
}

type botInboundCommand struct {
	Name    string
	Args    []string
	RawArgs string
}

var botInboundCommandAliases = map[string]string{
	"help":          "help",
	"machines":      "machines",
	"hosts":         "machines",
	"machine":       "machine",
	"host":          "machine",
	"use-machine":   "machine",
	"workspaces":    "workspaces",
	"ws-list":       "workspaces",
	"workspace":     "workspace",
	"ws":            "workspace",
	"use-workspace": "workspace",
	"catalog":       "catalog",
	"models":        "catalog",
	"engines":       "catalog",
	"model":         "model",
	"engine":        "engine",
	"harness":       "engine",
	"sessions":      "sessions",
	"attach":        "attach",
	"takeover":      "attach",
	"continue":      "continue",
	"status":        "status",
	"state":         "status",
	"approvals":     "approvals",
	"approve":       "approve",
	"accept":        "approve",
	"reject":        "reject",
	"decline":       "reject",
	"deny":          "reject",
	"cancel":        "cancel",
	"stop":          "cancel",
	"interrupt":     "cancel",
	"results":       "results",
	"history":       "results",
	"unbind":        "unbind",
}

// parseBotCommand extracts a structured Bot control command from an inbound
// DM or @bot channel message. Leading @mention tokens and an optional "/bot"
// prefix are stripped. Plain prompts and legacy "/run ..." shell invocations
// return (nil, false) so they route through normal turn execution.
func parseBotCommand(raw string) (*botInboundCommand, bool) {
	rest := strings.TrimSpace(raw)
	for strings.HasPrefix(rest, "@") || strings.HasPrefix(rest, "<@") {
		idx := strings.IndexAny(rest, " \t\r\n")
		if idx < 0 {
			return nil, false
		}
		rest = strings.TrimSpace(rest[idx+1:])
	}
	if !strings.HasPrefix(rest, "/") {
		return nil, false
	}
	token, after := splitFirstToken(rest[1:])
	token = strings.ToLower(strings.TrimSpace(token))
	if token == "" {
		return nil, false
	}
	if token == "bot" {
		subToken, subAfter := splitFirstToken(after)
		subToken = strings.ToLower(strings.TrimSpace(subToken))
		if subToken == "" {
			return &botInboundCommand{Name: "help"}, true
		}
		token = strings.TrimPrefix(subToken, "/")
		after = subAfter
	}
	canonical, ok := botInboundCommandAliases[token]
	if !ok {
		return nil, false
	}
	rawArgs := strings.TrimSpace(after)
	args := []string{}
	if rawArgs != "" {
		args = strings.Fields(rawArgs)
	}
	return &botInboundCommand{
		Name:    canonical,
		Args:    args,
		RawArgs: rawArgs,
	}, true
}

func splitFirstToken(text string) (string, string) {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return "", ""
	}
	idx := strings.IndexAny(trimmed, " \t\r\n")
	if idx < 0 {
		return trimmed, ""
	}
	return trimmed[:idx], strings.TrimSpace(trimmed[idx+1:])
}

func (s *Server) handleBotInboundMessageAPI(ctx context.Context, userID string, input map[string]any) (map[string]any, error) {
	sessionID := strings.TrimSpace(inputString(input, "sessionId"))
	if sessionID == "" {
		return nil, newTRPCError("BAD_REQUEST", "sessionId is required", 400)
	}
	text := strings.TrimSpace(inputString(input, "text"))
	if text == "" {
		return nil, newTRPCError("BAD_REQUEST", "text is required", 400)
	}
	var workspaceTarget *botExecutionTarget
	if raw, present := input["executionTarget"]; present && raw != nil {
		workspaceTarget = decodeBotExecutionTarget(raw)
		if workspaceTarget == nil {
			return nil, newTRPCError("BAD_REQUEST", "executionTarget must be an object with machineId and workspaceId", 400)
		}
	}
	return s.handleBotInboundMessage(ctx, userID, botInboundRequest{
		SessionID:        sessionID,
		PromptID:         strings.TrimSpace(inputString(input, "promptId")),
		Text:             text,
		TriggerMessageID: strings.TrimSpace(inputString(input, "triggerMessageId")),
		ExecutionTarget:  workspaceTarget,
		ChatSessionID:    strings.TrimSpace(inputString(input, "chatSessionId")),
		FromChannel:      false,
	})
}

// handleBotInboundMessage is the single real inbound entry point shared by
// DM messages, @bot channel messages, and explicit API inbound forwarding.
// Slash takeover commands execute synchronously against controld/Host APIs
// with deduplicated reply posting; plain text prompts and /continue enter
// the durable agent_turns -> Host chat-v3 pipeline.
func (s *Server) handleBotInboundMessage(ctx context.Context, userID string, req botInboundRequest) (map[string]any, error) {
	session, err := s.sessionForUser(ctx, userID, req.SessionID)
	if err != nil {
		return nil, err
	}
	cmd, isCmd := parseBotCommand(req.Text)
	if !isCmd {
		// Durable inbox write ordering (RFC §3.4): the inbox row is inserted
		// before any side effect can happen, then dispatched through the
		// resource-controlled pipeline.
		return s.submitBotInboxPrompt(ctx, userID, session, req.PromptID, req.Text, req.ExecutionTarget, req.ChatSessionID, req.ThreadRootID, req.TriggerMessageID, req.FromChannel)
	}
	promptID := strings.TrimSpace(req.PromptID)
	if promptID == "" {
		promptID = uuid.NewString()
	}
	result, reply, cmdErr := s.executeBotInboundCommand(ctx, userID, session, promptID, cmd, req)
	if cmdErr != nil {
		if req.FromChannel {
			errReply := fmt.Sprintf("Command `/%s` refused: %s", cmd.Name, cmdErr.Error())
			s.postBotCommandReply(ctx, session, promptID, req.ThreadRootID, cmd.Name, errReply, map[string]any{"ok": false, "error": cmdErr.Error()})
		}
		return nil, cmdErr
	}
	if result == nil {
		result = map[string]any{}
	}
	result["command"] = cmd.Name
	result["sessionId"] = session.ID
	if reply != "" {
		result["reply"] = reply
		if msgID := s.postBotCommandReply(ctx, session, promptID, req.ThreadRootID, cmd.Name, reply, result); msgID != "" {
			result["messageId"] = msgID
		}
	}
	return result, nil
}

func (s *Server) postBotCommandReply(ctx context.Context, session *agentSessionRow, promptID string, threadRootID *string, commandName, reply string, payload map[string]any) string {
	now := nowMillis()
	_ = s.ensureAgentSessionJournal(ctx, session.ID)
	dedupeKey := ""
	if promptID != "" {
		dedupeKey = "bot-cmd:" + session.ID + ":" + promptID
	}
	_, _ = s.appendAgentSessionEvent(ctx, session.ID, map[string]any{
		"type":    "bot_command",
		"command": commandName,
		"reply":   reply,
		"result":  payload,
	}, now, true, dedupeKey)

	if session.ChannelID == nil || strings.TrimSpace(reply) == "" {
		return ""
	}
	clientID := ""
	if promptID != "" {
		clientID = "bot-cmd-" + promptID
	}
	msg, err := s.auth.SendChannelMessage(ctx, session.AgentID, *session.ChannelID, reply, threadRootID, clientID, nil, nil)
	if err != nil {
		return ""
	}
	s.publishChannelMessage(ctx, *session.ChannelID, msg)
	msgID, _ := msg["id"].(string)
	return msgID
}

func (s *Server) effectiveBotBinding(ctx context.Context, session *agentSessionRow, req botInboundRequest) botSessionHostBinding {
	binding, _ := s.loadBotSessionHostBinding(ctx, session.ID)
	if binding.OrganizationID == "" {
		binding.OrganizationID = session.OrganizationID
	}
	if req.ExecutionTarget != nil {
		if req.ExecutionTarget.MachineID != "" {
			binding.MachineID = req.ExecutionTarget.MachineID
		}
		if req.ExecutionTarget.SSHHostID != "" {
			binding.SSHHostID = req.ExecutionTarget.SSHHostID
		}
		if req.ExecutionTarget.ProjectID != "" {
			binding.ProjectID = req.ExecutionTarget.ProjectID
		}
		if req.ExecutionTarget.WorkspaceID != "" {
			binding.WorkspaceID = req.ExecutionTarget.WorkspaceID
		}
		if req.ExecutionTarget.Harness != "" {
			binding.Harness = req.ExecutionTarget.Harness
		}
		if req.ExecutionTarget.AgentConfigID != "" {
			binding.AgentConfigID = req.ExecutionTarget.AgentConfigID
		}
		if req.ExecutionTarget.ModeID != "" {
			binding.ModeID = req.ExecutionTarget.ModeID
		}
		if req.ExecutionTarget.ModelID != "" {
			binding.ModelID = req.ExecutionTarget.ModelID
		}
		if req.ExecutionTarget.EffortID != "" {
			binding.EffortID = req.ExecutionTarget.EffortID
		}
	}
	if binding.MachineID == "" || binding.WorkspaceID == "" {
		cfg := loadBotRuntimeConfig(session.AgentID)
		target := normalizedBotExecutionTarget(cfg)
		if target.Kind == botExecutionTargetHostWorkspace {
			if binding.MachineID == "" {
				binding.MachineID = target.MachineID
			}
			if binding.ProjectID == "" {
				binding.ProjectID = target.ProjectID
			}
			if binding.WorkspaceID == "" {
				binding.WorkspaceID = target.WorkspaceID
			}
			if binding.Harness == "" {
				binding.Harness = target.Harness
			}
			if binding.AgentConfigID == "" {
				binding.AgentConfigID = target.AgentConfigID
			}
			if binding.ModelID == "" {
				binding.ModelID = target.ModelID
			}
			if binding.EffortID == "" {
				binding.EffortID = target.EffortID
			}
		}
	}
	if req.ChatSessionID != "" {
		binding.ChatSessionID = req.ChatSessionID
	}
	return binding
}

func (s *Server) executeBotInboundCommand(ctx context.Context, userID string, session *agentSessionRow, promptID string, cmd *botInboundCommand, req botInboundRequest) (map[string]any, string, error) {
	binding := s.effectiveBotBinding(ctx, session, req)
	buildTargetMap := func(b botSessionHostBinding) map[string]any {
		out := map[string]any{
			"kind":        botExecutionTargetHostWorkspace,
			"machineId":   b.MachineID,
			"workspaceId": b.WorkspaceID,
		}
		if b.SSHHostID != "" {
			out["sshHostId"] = b.SSHHostID
		}
		if b.ProjectID != "" {
			out["projectId"] = b.ProjectID
		}
		if b.Harness != "" {
			out["harness"] = b.Harness
		}
		if b.AgentConfigID != "" {
			out["agentConfigId"] = b.AgentConfigID
		}
		if b.ModeID != "" {
			out["modeId"] = b.ModeID
		}
		if b.ModelID != "" {
			out["modelId"] = b.ModelID
		}
		if b.EffortID != "" {
			out["effortId"] = b.EffortID
		}
		return out
	}

	switch cmd.Name {
	case "help":
		reply := strings.Join([]string{
			"Available Bot host-takeover commands:",
			"- `/machines` — list authorized machines and online status",
			"- `/machine <machineId>` — select target machine",
			"- `/workspaces [machineId]` — list workspaces on target machine",
			"- `/workspace <workspaceId> [machineId]` — select target workspace",
			"- `/catalog [workspaceId]` — inspect host engines, agent configs, and models",
			"- `/engine <harness> [agentConfigId]` / `/model <modelId> [effortId]` — select engine/model",
			"- `/sessions [workspaceId]` — list host chat-v3 sessions",
			"- `/attach <chatSessionId>` — attach and take over a live host session",
			"- `/continue [chatSessionId] <prompt>` — continue a host session",
			"- `/status [chatSessionId]` — show live session status, active turn, tools, and approvals",
			"- `/approvals [chatSessionId]` — list pending host approval requests",
			"- `/approve <approvalId> [session|option <optionId>]` / `/reject <approvalId>` — answer approval",
			"- `/cancel [turnId]` — interrupt active Bot/Host turn",
			"- `/results [chatSessionId]` — view turn history and latest result",
			"- `/unbind` — clear selected host machine/workspace/session binding",
		}, "\n")
		return map[string]any{"binding": binding}, reply, nil

	case "machines":
		hosts, err := s.auth.ListHostsForUser(ctx, userID, session.OrganizationID)
		if err != nil {
			return nil, "", err
		}
		rows := make([]map[string]any, 0, len(hosts))
		lines := []string{fmt.Sprintf("Authorized machines (%d):", len(hosts))}
		for _, host := range hosts {
			online := s.IsRelayHostOnline(host.OrganizationID, host.MachineID)
			status := "offline"
			if online {
				status = "online"
			}
			marker := ""
			if host.MachineID == binding.MachineID {
				marker = " [selected]"
			}
			rows = append(rows, map[string]any{
				"machineId": host.MachineID,
				"name":      host.Name,
				"online":    online,
				"platform":  host.Platform,
			})
			lines = append(lines, fmt.Sprintf("- `%s` (%s) — %s%s", host.MachineID, host.Name, status, marker))
		}
		if len(hosts) == 0 {
			lines = append(lines, "(no machines registered for your account)")
		}
		return map[string]any{"organizationId": session.OrganizationID, "machines": rows, "selectedMachineId": binding.MachineID}, strings.Join(lines, "\n"), nil

	case "machine":
		if len(cmd.Args) == 0 {
			return nil, "", newTRPCError("BAD_REQUEST", "usage: /machine <machineId>", 400)
		}
		machineID := strings.TrimSpace(cmd.Args[0])
		if err := s.validateHostWorkspaceMachine(ctx, userID, session.OrganizationID, machineID); err != nil {
			return nil, "", newTRPCError("FORBIDDEN", err.Error(), 403)
		}
		if binding.MachineID != machineID {
			binding.ProjectID = ""
			binding.WorkspaceID = ""
			binding.ChatSessionID = ""
			binding.HarnessSessionID = ""
			binding.Epoch = ""
			binding.ExplicitSession = false
		}
		binding.OrganizationID = session.OrganizationID
		binding.MachineID = machineID
		if err := s.saveBotSessionHostBinding(ctx, session.ID, binding); err != nil {
			return nil, "", err
		}
		return map[string]any{"binding": binding, "machineId": machineID}, fmt.Sprintf("Selected machine `%s` (online). Run `/workspaces` to list workspaces.", machineID), nil

	case "workspaces":
		machineID := binding.MachineID
		if len(cmd.Args) > 0 {
			machineID = strings.TrimSpace(cmd.Args[0])
		}
		if machineID == "" {
			return nil, "", newTRPCError("BAD_REQUEST", "select a machine first with `/machine <machineId>` or pass `/workspaces <machineId>`", 400)
		}
		res, err := s.listHostWorkspacesAPI(ctx, userID, map[string]any{
			"organizationId": session.OrganizationID,
			"sessionId":      session.ID,
			"machineId":      machineID,
		})
		if err != nil {
			return nil, "", err
		}
		rows, _ := res["workspaces"].([]map[string]any)
		lines := []string{fmt.Sprintf("Workspaces on `%s` (%d):", machineID, len(rows))}
		for _, row := range rows {
			wsID, _ := row["id"].(string)
			name, _ := row["name"].(string)
			projID, _ := row["projectId"].(string)
			path, _ := row["worktreePath"].(string)
			marker := ""
			if wsID == binding.WorkspaceID {
				marker = " [selected]"
			}
			lines = append(lines, fmt.Sprintf("- `%s` (%s, project `%s`, path `%s`)%s", wsID, name, projID, path, marker))
		}
		if len(rows) == 0 {
			lines = append(lines, "(no workspaces found)")
		}
		return res, strings.Join(lines, "\n"), nil

	case "workspace":
		if len(cmd.Args) == 0 {
			return nil, "", newTRPCError("BAD_REQUEST", "usage: /workspace <workspaceId> [machineId]", 400)
		}
		workspaceID := strings.TrimSpace(cmd.Args[0])
		machineID := binding.MachineID
		if len(cmd.Args) > 1 {
			machineID = strings.TrimSpace(cmd.Args[1])
		}
		if machineID == "" {
			return nil, "", newTRPCError("BAD_REQUEST", "select a machine first with `/machine <machineId>` or pass `/workspace <workspaceId> <machineId>`", 400)
		}
		if err := s.validateHostWorkspaceMachine(ctx, userID, session.OrganizationID, machineID); err != nil {
			return nil, "", newTRPCError("FORBIDDEN", err.Error(), 403)
		}
		client := s.newHostAgentClient(session.OrganizationID, machineID, userID)
		wsInfo, err := client.workspace(ctx, workspaceID)
		if err != nil {
			return nil, "", newTRPCError("NOT_FOUND", fmt.Sprintf("workspace %q not found on machine %q: %v", workspaceID, machineID, err), 404)
		}
		if binding.MachineID != machineID || binding.WorkspaceID != workspaceID {
			binding.ChatSessionID = ""
			binding.HarnessSessionID = ""
			binding.Epoch = ""
			binding.ExplicitSession = false
		}
		binding.OrganizationID = session.OrganizationID
		binding.MachineID = machineID
		binding.WorkspaceID = workspaceID
		if wsInfo.ProjectID != "" {
			binding.ProjectID = wsInfo.ProjectID
		}
		if err := s.saveBotSessionHostBinding(ctx, session.ID, binding); err != nil {
			return nil, "", err
		}
		return map[string]any{"binding": binding, "machineId": machineID, "workspaceId": workspaceID, "projectId": binding.ProjectID, "worktreePath": wsInfo.WorktreePath},
			fmt.Sprintf("Selected workspace `%s` on machine `%s` (path `%s`). Run `/sessions` or `/catalog`.", workspaceID, machineID, wsInfo.WorktreePath), nil

	case "catalog":
		if len(cmd.Args) > 0 {
			binding.WorkspaceID = strings.TrimSpace(cmd.Args[0])
		}
		if binding.MachineID == "" || binding.WorkspaceID == "" {
			return nil, "", newTRPCError("BAD_REQUEST", "select machine and workspace first (`/machine`, `/workspace`)", 400)
		}
		res, err := s.hostCatalogAPI(ctx, userID, map[string]any{
			"organizationId":  session.OrganizationID,
			"sessionId":       session.ID,
			"executionTarget": buildTargetMap(binding),
		})
		if err != nil {
			return nil, "", err
		}
		agents, _ := res["agents"].([]map[string]any)
		models, _ := res["models"].([]map[string]any)
		lines := []string{fmt.Sprintf("Host catalog for `%s` / `%s`:", binding.MachineID, binding.WorkspaceID)}
		if len(agents) > 0 {
			agentParts := make([]string, 0, len(agents))
			for _, ag := range agents {
				agentParts = append(agentParts, fmt.Sprintf("%s (%s)", inputString(ag, "agentConfigId"), inputString(ag, "harness")))
			}
			lines = append(lines, "Engines: "+strings.Join(agentParts, ", "))
		}
		if len(models) > 0 {
			modelParts := make([]string, 0, len(models))
			for _, m := range models {
				modelParts = append(modelParts, inputString(m, "id"))
			}
			lines = append(lines, "Models: "+strings.Join(modelParts, ", "))
		}
		return res, strings.Join(lines, "\n"), nil

	case "model":
		if len(cmd.Args) == 0 {
			return nil, "", newTRPCError("BAD_REQUEST", "usage: /model <modelId> [effortId]", 400)
		}
		if binding.MachineID == "" || binding.WorkspaceID == "" {
			return nil, "", newTRPCError("BAD_REQUEST", "select machine and workspace first (`/machine`, `/workspace`)", 400)
		}
		binding.ModelID = strings.TrimSpace(cmd.Args[0])
		if len(cmd.Args) > 1 {
			binding.EffortID = strings.TrimSpace(cmd.Args[1])
		} else {
			binding.EffortID = ""
		}
		client := s.newHostAgentClient(session.OrganizationID, binding.MachineID, userID)
		if _, _, err := validateHostWorkspaceCatalogSelection(ctx, client, binding.executionTarget()); err != nil {
			return nil, "", newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		if err := s.saveBotSessionHostBinding(ctx, session.ID, binding); err != nil {
			return nil, "", err
		}
		return map[string]any{"binding": binding, "modelId": binding.ModelID, "effortId": binding.EffortID},
			fmt.Sprintf("Selected model `%s` (effort `%s`) for `%s` / `%s`.", binding.ModelID, binding.EffortID, binding.MachineID, binding.WorkspaceID), nil

	case "engine":
		if len(cmd.Args) == 0 {
			return nil, "", newTRPCError("BAD_REQUEST", "usage: /engine <harness> [agentConfigId]", 400)
		}
		if binding.MachineID == "" || binding.WorkspaceID == "" {
			return nil, "", newTRPCError("BAD_REQUEST", "select machine and workspace first (`/machine`, `/workspace`)", 400)
		}
		binding.Harness = strings.TrimSpace(cmd.Args[0])
		if len(cmd.Args) > 1 {
			binding.AgentConfigID = strings.TrimSpace(cmd.Args[1])
		} else {
			binding.AgentConfigID = ""
		}
		target := binding.executionTarget()
		if err := applyCustomAcpHarnessTarget(&target); err != nil {
			return nil, "", newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		binding.Harness = target.Harness
		binding.AgentConfigID = target.AgentConfigID
		client := s.newHostAgentClient(session.OrganizationID, binding.MachineID, userID)
		if _, _, err := hostWorkspaceAgentConfig(ctx, client, target); err != nil {
			return nil, "", newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		if err := s.saveBotSessionHostBinding(ctx, session.ID, binding); err != nil {
			return nil, "", err
		}
		return map[string]any{"binding": binding, "harness": binding.Harness, "agentConfigId": binding.AgentConfigID},
			fmt.Sprintf("Selected engine `%s` (config `%s`).", binding.Harness, binding.AgentConfigID), nil

	case "sessions":
		if len(cmd.Args) > 0 {
			binding.WorkspaceID = strings.TrimSpace(cmd.Args[0])
		}
		if binding.MachineID == "" || binding.WorkspaceID == "" {
			return nil, "", newTRPCError("BAD_REQUEST", "select machine and workspace first (`/machine`, `/workspace`)", 400)
		}
		res, err := s.listHostSessionsAPI(ctx, userID, map[string]any{
			"organizationId":  session.OrganizationID,
			"sessionId":       session.ID,
			"executionTarget": buildTargetMap(binding),
		})
		if err != nil {
			return nil, "", err
		}
		sessions, _ := res["sessions"].([]map[string]any)
		lines := []string{fmt.Sprintf("Host chat sessions in `%s` / `%s` (%d):", binding.MachineID, binding.WorkspaceID, len(sessions))}
		for _, row := range sessions {
			csID := inputString(row, "chatSessionId")
			hsID := inputString(row, "harnessSessionId")
			engine := inputString(row, "engine")
			status := inputString(row, "status")
			live, _ := row["live"].(bool)
			title := inputString(row, "title")
			marker := ""
			if csID == binding.ChatSessionID {
				marker = " [attached]"
			}
			lines = append(lines, fmt.Sprintf("- `%s` (harness `%s`, engine `%s`, status `%s`, live=%v, title %q)%s", csID, hsID, engine, status, live, title, marker))
		}
		if len(sessions) == 0 {
			lines = append(lines, "(no host sessions yet)")
		}
		return res, strings.Join(lines, "\n"), nil

	case "attach":
		chatSessionID := binding.ChatSessionID
		if len(cmd.Args) > 0 {
			chatSessionID = strings.TrimSpace(cmd.Args[0])
		}
		if chatSessionID == "" {
			return nil, "", newTRPCError("BAD_REQUEST", "usage: /attach <chatSessionId>", 400)
		}
		if binding.MachineID == "" || binding.WorkspaceID == "" {
			return nil, "", newTRPCError("BAD_REQUEST", "select machine and workspace first (`/machine`, `/workspace`)", 400)
		}
		res, err := s.attachHostSessionAPI(ctx, userID, map[string]any{
			"organizationId":   session.OrganizationID,
			"sessionId":        session.ID,
			"chatSessionId":    chatSessionID,
			"harnessSessionId": binding.HarnessSessionID,
			"promptId":         promptID,
			"executionTarget":  buildTargetMap(binding),
		})
		if err != nil {
			return nil, "", err
		}
		resolvedID := inputString(res, "chatSessionId")
		harnessID := inputString(res, "harnessSessionId")
		reResolved, _ := res["reResolved"].(bool)
		note := ""
		if reResolved {
			note = fmt.Sprintf(" (re-resolved from stale `%s` via harness `%s`)", chatSessionID, harnessID)
		}
		reply := fmt.Sprintf("Attached to host session `%s`%s (turn `%s`, engine `%s`).", resolvedID, note, inputString(res, "turnId"), inputString(res, "engine"))
		return res, reply, nil

	case "continue":
		if binding.MachineID == "" || binding.WorkspaceID == "" {
			return nil, "", newTRPCError("BAD_REQUEST", "select machine and workspace first (`/machine`, `/workspace`)", 400)
		}
		chatSessionID := binding.ChatSessionID
		promptText := cmd.RawArgs
		if strings.HasPrefix(promptText, "--session=") {
			token, after := splitFirstToken(promptText)
			chatSessionID = strings.TrimSpace(strings.TrimPrefix(token, "--session="))
			promptText = strings.TrimSpace(after)
		} else if chatSessionID == "" && len(cmd.Args) >= 2 {
			token, after := splitFirstToken(promptText)
			chatSessionID = strings.TrimSpace(token)
			promptText = strings.TrimSpace(after)
		}
		if chatSessionID == "" {
			return nil, "", newTRPCError("BAD_REQUEST", "usage: /continue <prompt> (after /attach) or /continue <chatSessionId> <prompt>", 400)
		}
		if strings.TrimSpace(promptText) == "" {
			return nil, "", newTRPCError("BAD_REQUEST", "continue prompt text is required", 400)
		}
		target := binding.executionTarget()
		res, err := s.submitBotInboxPrompt(ctx, userID, session, promptID, promptText, &target, chatSessionID, req.ThreadRootID, req.TriggerMessageID, req.FromChannel)
		if err != nil {
			return nil, "", err
		}
		// The prompt pipeline already posts its own _Thinking…_ reply message in the channel.
		return res, "", nil

	case "status", "approvals", "results":
		chatSessionID := binding.ChatSessionID
		if len(cmd.Args) > 0 {
			chatSessionID = strings.TrimSpace(cmd.Args[0])
		}
		if chatSessionID == "" {
			return nil, "", newTRPCError("BAD_REQUEST", fmt.Sprintf("usage: /%s <chatSessionId> (or attach a session first)", cmd.Name), 400)
		}
		if binding.MachineID == "" || binding.WorkspaceID == "" {
			return nil, "", newTRPCError("BAD_REQUEST", "select machine and workspace first (`/machine`, `/workspace`)", 400)
		}
		res, err := s.hostSessionStateAPI(ctx, userID, map[string]any{
			"organizationId":   session.OrganizationID,
			"sessionId":        session.ID,
			"chatSessionId":    chatSessionID,
			"harnessSessionId": binding.HarnessSessionID,
			"executionTarget":  buildTargetMap(binding),
		})
		if err != nil {
			return nil, "", err
		}
		summary, _ := res["session"].(*hostSessionSummary)
		reResolved, _ := res["reResolved"].(bool)
		if summary != nil && reResolved && binding.ChatSessionID == chatSessionID {
			binding.ChatSessionID = summary.ChatSessionID
			if summary.HarnessSessionID != "" {
				binding.HarnessSessionID = summary.HarnessSessionID
			}
			if summary.Epoch != "" {
				binding.Epoch = summary.Epoch
			}
			_ = s.saveBotSessionHostBinding(ctx, session.ID, binding)
		}
		return res, formatHostSessionCommandReply(cmd.Name, summary, reResolved, chatSessionID), nil

	case "approve", "reject":
		if len(cmd.Args) == 0 {
			return nil, "", newTRPCError("BAD_REQUEST", fmt.Sprintf("usage: /%s <approvalId>", cmd.Name), 400)
		}
		approvalID := strings.TrimSpace(cmd.Args[0])
		decision := map[string]any{"type": "accept"}
		if cmd.Name == "reject" {
			decision = map[string]any{"type": "decline"}
		} else if len(cmd.Args) > 1 {
			switch strings.ToLower(cmd.Args[1]) {
			case "session", "accept_for_session":
				decision = map[string]any{"type": "accept_for_session"}
			case "option":
				if len(cmd.Args) < 3 {
					return nil, "", newTRPCError("BAD_REQUEST", "usage: /approve <approvalId> option <optionId>", 400)
				}
				decision = map[string]any{"type": "option", "optionId": strings.TrimSpace(cmd.Args[2])}
			}
		}
		res, err := s.respondAgentSessionApproval(ctx, userID, session.ID, approvalID, decision)
		if err != nil {
			code, _, _ := trpcErrorDetails(err)
			if code == "NOT_FOUND" && binding.MachineID != "" && binding.WorkspaceID != "" && binding.ChatSessionID != "" {
				res, err = s.submitHostApprovalDecision(ctx, userID, session.OrganizationID, binding.executionTarget(), binding.ChatSessionID, binding.HarnessSessionID, approvalID, decision)
			}
		}
		if err != nil {
			return nil, "", err
		}
		dedup, _ := res["deduplicated"].(bool)
		suffix := ""
		if dedup {
			suffix = " (same decision already recorded on the host; deduplicated)"
		}
		return res, fmt.Sprintf("Approval `%s` decision `%s` recorded%s.", approvalID, inputString(decision, "type"), suffix), nil

	case "cancel":
		turnID := ""
		if len(cmd.Args) > 0 {
			turnID = strings.TrimSpace(cmd.Args[0])
		}
		var activeBotTurns int
		if turnID != "" {
			activeBotTurns = 1
		} else {
			_ = s.auth.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM agent_turns WHERE session_id=? AND status IN ('queued','running')`, session.ID).Scan(&activeBotTurns)
		}
		res := map[string]any{"interrupted": false}
		if activeBotTurns > 0 {
			var err error
			res, err = s.interruptAgentTurnAPI(ctx, userID, session.AgentID, session.ID, turnID)
			if err != nil {
				return nil, "", err
			}
			if turnID != "" {
				res["turnId"] = turnID
			}
			if binding.MachineID != "" && binding.ChatSessionID != "" {
				res["hostChatSessionId"] = binding.ChatSessionID
				return res, fmt.Sprintf("Interrupted active Bot turn on session `%s`; cancellation propagates to host session `%s` on machine `%s`.", session.ID, binding.ChatSessionID, binding.MachineID), nil
			}
			return res, fmt.Sprintf("Interrupted active Bot turn on session `%s`.", session.ID), nil
		}
		if binding.MachineID != "" && binding.WorkspaceID != "" && binding.ChatSessionID != "" {
			if err := s.validateHostWorkspaceMachine(ctx, userID, session.OrganizationID, binding.MachineID); err != nil {
				return nil, "", newTRPCError("FORBIDDEN", err.Error(), 403)
			}
			client := s.newHostAgentClient(session.OrganizationID, binding.MachineID, userID)
			resolved, rErr := resolveHostChatSession(ctx, client, binding.executionTarget(), binding.ChatSessionID, binding.HarnessSessionID, "", false)
			if rErr != nil {
				return nil, "", rErr
			}
			journal, jErr := client.readSessionJournal(ctx, resolved.ResolvedChatSessionID, hostAttachJournalLimit)
			if jErr == nil {
				summary := summarizeHostSession(resolved.State, journal)
				if summary.ActiveTurn != nil && summary.ActiveTurn.ID != "" {
					if cancelErr := client.cancelTurn(ctx, resolved.ResolvedChatSessionID, summary.ActiveTurn.ID); cancelErr != nil {
						return nil, "", cancelErr
					}
					res["interrupted"] = true
					res["hostTurnId"] = summary.ActiveTurn.ID
					res["chatSessionId"] = resolved.ResolvedChatSessionID
					return res, fmt.Sprintf("Cancelled active host turn `%s` on session `%s`.", summary.ActiveTurn.ID, resolved.ResolvedChatSessionID), nil
				}
			}
		}
		return res, "No active turn to cancel.", nil

	case "unbind":
		if err := s.clearBotSessionHostBinding(ctx, session.ID); err != nil {
			return nil, "", err
		}
		return map[string]any{"unbound": true}, "Cleared Bot session host binding.", nil

	default:
		return nil, "", newTRPCError("BAD_REQUEST", fmt.Sprintf("unknown bot command: /%s", cmd.Name), 400)
	}
}

func formatHostSessionCommandReply(cmdName string, summary *hostSessionSummary, reResolved bool, requestedChatSessionID string) string {
	if summary == nil {
		return "No host session summary available."
	}
	header := fmt.Sprintf("Host session `%s` (harness `%s`, engine `%s`, status `%s`, live=%v)",
		summary.ChatSessionID, summary.HarnessSessionID, summary.Engine, summary.Status, summary.Live)
	if reResolved {
		header += fmt.Sprintf(" [re-resolved from stale `%s`]", requestedChatSessionID)
	}
	switch cmdName {
	case "approvals":
		lines := []string{header, fmt.Sprintf("Pending approvals (%d):", len(summary.PendingApprovals))}
		for _, item := range summary.PendingApprovals {
			lines = append(lines, fmt.Sprintf("- `%s`: %s (turn `%s`)", inputString(item, "id"), inputString(item, "title"), inputString(item, "turnId")))
		}
		if len(summary.PendingApprovals) == 0 {
			lines = append(lines, "(none)")
		}
		return strings.Join(lines, "\n")

	case "results":
		lines := []string{header, fmt.Sprintf("Turns (%d), tools (%d):", len(summary.Turns), len(summary.ToolSummary))}
		for _, t := range summary.Turns {
			lines = append(lines, fmt.Sprintf("- turn `%s`: %s", t.ID, t.Status))
		}
		if summary.LastUserMessage != "" {
			lines = append(lines, "Last prompt: "+summary.LastUserMessage)
		}
		if summary.LastAgentMessage != "" {
			lines = append(lines, "Last answer: "+summary.LastAgentMessage)
		}
		return strings.Join(lines, "\n")

	default:
		lines := []string{header}
		if summary.ActiveTurn != nil {
			lines = append(lines, fmt.Sprintf("Active turn: `%s` (%s)", summary.ActiveTurn.ID, summary.ActiveTurn.Status))
		} else {
			lines = append(lines, "Active turn: none")
		}
		lines = append(lines, fmt.Sprintf("Pending approvals: %d | Tool calls: %d | Queued prompts: %d", len(summary.PendingApprovals), len(summary.ToolSummary), summary.QueuedCount))
		if summary.LastAgentMessage != "" {
			lines = append(lines, "Latest output: "+summary.LastAgentMessage)
		}
		return strings.Join(lines, "\n")
	}
}
