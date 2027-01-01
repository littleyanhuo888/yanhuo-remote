package control

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

func inputString(input map[string]any, key string) string {
	value, _ := input[key].(string)
	return strings.TrimSpace(value)
}

func decodeBotExecutionTarget(value any) *botExecutionTarget {
	object, ok := value.(map[string]any)
	if !ok || len(object) == 0 {
		return nil
	}
	data, err := json.Marshal(object)
	if err != nil {
		return nil
	}
	var target botExecutionTarget
	if json.Unmarshal(data, &target) != nil {
		return nil
	}
	return &target
}

func botToolLoopState(protocol string) string {
	switch protocol {
	case "openai", "anthropic":
		return "implemented"
	case "":
		return "not_configured"
	default:
		return "not_implemented"
	}
}

func hostHarnessPresetID(harness string) string {
	if configID := parseCustomAcpHarness(harness); configID != "" {
		return configID
	}
	switch harness {
	case "claude-code":
		return "claude"
	case "codex":
		return "codex"
	case "yanhuo-coder-acp":
		return "yanhuo-coder"
	case "claude-acp":
		return "claude"
	case "codex-acp":
		return "codex"
	case "gemini-acp":
		return "gemini"
	case "opencode-acp":
		return "opencode"
	case "vibe-acp":
		return "vibe"
	case "pi-acp":
		return "pi"
	case "pdev-acp":
		return "pdev"
	default:
		return strings.TrimSuffix(harness, "-acp")
	}
}

func hostCatalogHasModel(catalog *hostAgentModelCatalog, modelID string) bool {
	if modelID == "" || modelID == "default" {
		return true
	}
	if catalog.DefaultModel != nil && catalog.DefaultModel.ID == modelID {
		return true
	}
	for _, model := range catalog.Models {
		if model.ID == modelID {
			return true
		}
	}
	return false
}

func hostCatalogHasEffort(catalog *hostAgentModelCatalog, modelID, effortID string) bool {
	if effortID == "" {
		return true
	}
	if catalog.DefaultEffort != nil && catalog.DefaultEffort.ID == effortID {
		return true
	}
	for _, effort := range catalog.Efforts {
		if effort.ID == effortID {
			return true
		}
	}
	for _, model := range catalog.Models {
		if modelID != "" && modelID != "default" && model.ID != modelID {
			continue
		}
		if model.DefaultEffort != nil && model.DefaultEffort.ID == effortID {
			return true
		}
		for _, effort := range model.Efforts {
			if effort.ID == effortID {
				return true
			}
		}
	}
	return false
}

func validateHostWorkspaceCatalogSelection(ctx context.Context, client *hostAgentClient, target botExecutionTarget) (*hostAgentModelCatalog, string, error) {
	if err := applyCustomAcpHarnessTarget(&target); err != nil {
		return nil, target.AgentConfigID, err
	}
	catalogAgentID := hostCatalogAgentID(target)
	catalog, err := client.agentModels(ctx, catalogAgentID, target.WorkspaceID, target.ProjectID)
	if err != nil {
		return nil, catalogAgentID, fmt.Errorf("read host agent model catalog for %q: %w", catalogAgentID, err)
	}
	if !hostCatalogHasModel(catalog, target.ModelID) {
		return catalog, catalogAgentID, fmt.Errorf("model %q is not available for host agent %q", target.ModelID, catalogAgentID)
	}
	if !hostCatalogHasEffort(catalog, target.ModelID, target.EffortID) {
		return catalog, catalogAgentID, fmt.Errorf("reasoning effort %q is not available for host agent %q", target.EffortID, catalogAgentID)
	}
	return catalog, catalogAgentID, nil
}

func validateHostWorkspaceAgentRuntime(ctx context.Context, client *hostAgentClient, target botExecutionTarget) (map[string]any, error) {
	if err := applyCustomAcpHarnessTarget(&target); err != nil {
		return map[string]any{
			"harness":       target.Harness,
			"agentConfigId": target.AgentConfigID,
		}, err
	}
	catalogAgentID := hostCatalogAgentID(target)
	validation := map[string]any{
		"harness":        target.Harness,
		"agentConfigId":  target.AgentConfigID,
		"catalogAgentId": catalogAgentID,
		"sessionLaunch":  "not_started",
	}
	selected, configCount, err := hostWorkspaceAgentConfig(ctx, client, target)
	if err != nil {
		return validation, err
	}
	validation["agentConfigCount"] = configCount
	if selected != nil {
		validation["agentConfigLabel"] = selected.Label
		validation["agentPresetId"] = selected.PresetID
	}

	catalog, _, err := validateHostWorkspaceCatalogSelection(ctx, client, target)
	if err != nil {
		return validation, err
	}
	validation["modelAvailability"] = catalog.Availability
	validation["modelCount"] = len(catalog.Models)
	if catalog.AvailabilityProblem != nil && catalog.AvailabilityProblem.Message != "" {
		validation["availabilityProblem"] = catalog.AvailabilityProblem.Message
	}

	created, err := client.createSession(ctx, createHostSessionInput(target, nil))
	if err != nil {
		return validation, fmt.Errorf("start host agent session: %w", err)
	}
	closeNeeded := true
	defer func() {
		if closeNeeded {
			closeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			_ = client.closeSession(closeCtx, created.SessionID)
		}
	}()
	validation["sessionLaunch"] = "created"
	state, err := client.getSession(ctx, created.SessionID)
	if err != nil {
		return validation, fmt.Errorf("read launched host agent session: %w", err)
	}
	if state.Session == nil {
		return validation, fmt.Errorf("launched host agent session %q was not persisted", created.SessionID)
	}
	if state.Session.ScopeID != target.WorkspaceID || state.Session.Harness != target.Harness {
		return validation, fmt.Errorf("launched host agent session bound to workspace %q with harness %q instead of workspace %q with harness %q", state.Session.ScopeID, state.Session.Harness, target.WorkspaceID, target.Harness)
	}
	if state.Session.Status == "dead" {
		if state.LastError != "" {
			return validation, fmt.Errorf("launched host agent session died during validation: %s", state.LastError)
		}
		return validation, fmt.Errorf("launched host agent session died during validation")
	}
	closeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := client.closeSession(closeCtx, created.SessionID); err != nil {
		validation["closeError"] = err.Error()
	} else {
		closeNeeded = false
		validation["sessionLaunch"] = "validated"
	}
	validation["harnessSessionIdPresent"] = state.Session.HarnessSessionID != ""
	return validation, nil
}

// testBotExecutionTarget performs a non-destructive validation through the
// same target resolution and execution channel used by real bot turns. It
// intentionally does not call the model provider, so the probe itself is free.
func (s *Server) testBotExecutionTarget(ctx context.Context, userID string, input map[string]any) (map[string]any, error) {
	agentID := inputString(input, "agentId")
	organizationID := inputString(input, "organizationId")
	if agentID != "" {
		agent, err := s.auth.GetAgent(ctx, userID, agentID)
		if err != nil {
			return nil, err
		}
		if value, _ := agent["organizationId"].(string); value != "" {
			organizationID = value
		}
	}
	cfg := loadBotRuntimeConfig(agentID)
	if value := inputString(input, "runtimeMode"); value != "" {
		cfg.RuntimeMode = value
	}
	if value := inputString(input, "sshHostId"); value != "" {
		cfg.SSHHostID = value
	}
	if value := inputString(input, "workdir"); value != "" {
		cfg.Workdir = value
	}
	if target := decodeBotExecutionTarget(input["target"]); target != nil {
		cfg.Target = target
	}

	result := map[string]any{
		"checkedAt": time.Now().UTC(),
		"requested": map[string]any{
			"agentId":     agentID,
			"runtimeMode": cfg.RuntimeMode,
			"sshHostId":   cfg.SSHHostID,
			"workdir":     cfg.Workdir,
			"target":      cfg.Target,
		},
		"capabilities": map[string]any{
			"readFile":      cfg.EnableTools,
			"writeFile":     cfg.EnableTools,
			"listDirectory": cfg.EnableTools,
			"runCommand":    cfg.EnableTools && cfg.AllowUnsafeExec,
		},
		"agentRuntime": "go-bot-tools",
	}

	selection, selectionErr := loadBotModelSelection()
	if selectionErr == nil {
		if selected, err := applyBotRuntimeSelection(selection, cfg); err == nil {
			selection = selected
			selectionErr = nil
		} else {
			selectionErr = err
		}
	}
	if selectionErr != nil {
		result["model"] = map[string]any{"configured": false, "error": selectionErr.Error()}
	} else {
		result["model"] = map[string]any{
			"configured":       true,
			"providerId":       selection.Provider.ID,
			"protocol":         selection.Provider.Protocol,
			"model":            selection.Model,
			"reasoningEffort":  selection.Effort,
			"toolLoop":         botToolLoopState(selection.Provider.Protocol),
			"paidInferenceRun": false,
		}
	}

	env, err := resolveBotEnvironment(cfg)
	if err != nil {
		result["ok"] = false
		result["stage"] = "target_resolution"
		result["error"] = err.Error()
		return result, nil
	}
	result["target"] = env.Target
	result["mode"] = env.Mode
	result["workdir"] = env.Workdir
	if s.mode == ModeCloud && env.Mode != botExecutionModeHost {
		return nil, newTRPCError("FORBIDDEN", "云端中继模式不执行本机或 SSH 工具探测，该功能仅在桌面本机模式可用。", 403)
	}

	if env.Mode == botExecutionModeHost {
		result["agentRuntime"] = hostWorkspaceChannel
		result["capabilities"] = map[string]any{
			"readFile":      true,
			"writeFile":     true,
			"listDirectory": true,
			"runCommand":    true,
			"interactive":   false,
		}
		probe, err := s.probeHostWorkspaceExecution(ctx, userID, organizationID, env)
		if probe != nil {
			result["execution"] = probe
			result["workdir"] = probe.Workdir
			result["connection"] = map[string]any{
				"machineId": env.Target.MachineID,
				"relay":     "control",
				"chat":      "chat-v3",
			}
		}
		if err != nil {
			result["ok"] = false
			result["stage"] = "execution_validation"
			result["error"] = err.Error()
			return result, nil
		}
		client := s.newHostAgentClient(organizationID, env.Target.MachineID, userID)
		agentValidation, validationErr := validateHostWorkspaceAgentRuntime(ctx, client, env.Target)
		result["hostAgent"] = agentValidation
		if validationErr != nil {
			result["ok"] = false
			result["stage"] = "agent_validation"
			result["error"] = validationErr.Error()
			return result, nil
		}
		modelID := env.Target.ModelID
		if modelID == "" {
			modelID = "default"
		}
		effortID := env.Target.EffortID
		if effortID == "" {
			effortID = "agent-default"
		}
		result["model"] = map[string]any{
			"configured":       true,
			"providerId":       "host-service",
			"protocol":         "acp",
			"model":            modelID,
			"reasoningEffort":  effortID,
			"toolLoop":         "host-agent-runtime",
			"paidInferenceRun": false,
		}
		result["ok"] = true
		result["stage"] = "validated"
		result["message"] = fmt.Sprintf("execution target validated through %s", probe.Channel)
		return result, nil
	}

	if env.SSHHost != nil {
		result["connection"] = map[string]any{
			"sshHostId":          env.Target.SSHHostID,
			"host":               env.SSHHost.Host,
			"port":               env.SSHHost.Port,
			"username":           env.SSHHost.Username,
			"authType":           env.SSHHost.AuthType,
			"remoteBotPort":      env.SSHHost.CloudBotPort,
			"localTunnelPort":    env.SSHHost.CloudBotLocalPort,
			"daemonEndpoint":     env.botDaemonURL(),
			"insecureHostKeyNew": env.SSHHost.acceptsNewHostKeys(),
		}
		daemon := probeBotDaemon(ctx, env)
		daemonResult := map[string]any{
			"state":         daemon.State,
			"serviceSeen":   daemon.ServiceSeen,
			"authenticated": daemon.Authenticated,
		}
		if daemon.Status != nil {
			daemonResult["hostname"] = daemon.Status.Hostname
			daemonResult["platform"] = daemon.Status.Platform
			daemonResult["uptimeSeconds"] = daemon.Status.UptimeSeconds
		}
		if daemon.Err != nil {
			daemonResult["error"] = daemon.Err.Error()
		}
		result["botDaemon"] = daemonResult
	}

	probe, err := probeBotExecution(ctx, env)
	if probe != nil {
		result["execution"] = probe
	}
	if err != nil {
		result["ok"] = false
		result["stage"] = "execution_validation"
		result["error"] = err.Error()
		return result, nil
	}
	result["ok"] = true
	result["stage"] = "validated"
	result["message"] = fmt.Sprintf("execution target validated through %s", probe.Channel)
	return result, nil
}
