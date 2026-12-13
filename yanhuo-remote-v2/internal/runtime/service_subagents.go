package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"yanhuo-remote-v2/internal/protocol"
	"yanhuo-remote-v2/internal/providers"
	"yanhuo-remote-v2/internal/store"
	"yanhuo-remote-v2/internal/subagent"
)

type subagentRunParams struct {
	CommandID       string `json:"commandId"`
	RoleID          string `json:"roleId"`
	Role            string `json:"role"`
	Cwd             string `json:"cwd"`
	ParentSessionID string `json:"parentSessionId"`
	Title           string `json:"title"`
	Task            string `json:"task"`
	Model           string `json:"model"`
	Effort          string `json:"effort"`
	Background      bool   `json:"background"`
	IsBackground    bool   `json:"is_background"`
	ResumeSessionID string `json:"resume_session_id"`
}

func (s *Service) handleSubagentMCP(w http.ResponseWriter, r *http.Request) {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	lease, found := s.rt.mcpLeases.Load(token)
	if !trustedLocalOrigin(r) || !ok || !found || s.rt.closing.Load() {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid subagent session credential"})
		return
	}
	parent := lease.(*sessionProc)
	if parent.dead.Load() {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "subagent session ended"})
		return
	}
	var input struct {
		Method string          `json:"method"`
		Params json.RawMessage `json:"params"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&input); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request"})
		return
	}
	var childID string
	switch input.Method {
	case "subagents.roles.list":
	case "subagents.run":
		var run subagentRunParams
		if err := json.Unmarshal(input.Params, &run); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid run parameters"})
			return
		}
		childID = run.ResumeSessionID
		run.CommandID, run.ParentSessionID, run.Cwd = "", parent.sessionID, parent.cwd
		input.Params, _ = json.Marshal(run)
	case "subagents.read":
		var read struct {
			SessionID string `json:"session_id"`
		}
		if err := json.Unmarshal(input.Params, &read); err != nil || read.SessionID == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "session_id is required"})
			return
		}
		childID = read.SessionID
	default:
		writeJSON(w, http.StatusForbidden, map[string]string{"error": "method is outside the subagent scope"})
		return
	}
	if childID != "" {
		child, err := s.store.GetSession(r.Context(), childID)
		if err != nil || child.ParentSessionID != parent.sessionID || child.Cwd != parent.cwd || !strings.HasPrefix(child.ProfileID, subagent.ProfilePrefix) {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "subagent session not found"})
			return
		}
	}
	result, _, rpcErr := s.dispatchSubagentRPC(r.Context(), input.Method, input.Params)
	if rpcErr != nil {
		writeJSON(w, http.StatusBadRequest, rpcErr)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

// usableModelCatalog flattens the provider summaries into the qualified
// <providerId>::<modelId> list the subagent MCP advertises: enabled providers
// with an API key only, default model first.
func usableModelCatalog(summaries []providers.ProviderSummary) []string {
	out := []string{}
	for _, summary := range summaries {
		if !summary.Enabled || !summary.HasAPIKey {
			continue
		}
		ids := []string{}
		if summary.DefaultModel != "" {
			ids = append(ids, summary.DefaultModel)
		}
		for _, model := range summary.Models {
			if model.ID != summary.DefaultModel {
				ids = append(ids, model.ID)
			}
		}
		for _, id := range ids {
			out = append(out, summary.ID+"::"+id)
		}
	}
	return out
}

func (s *Service) requireSubagents() (*subagent.Engine, *providers.Manager, error) {
	engine := s.rt.Subagents()
	pm := s.rt.Providers()
	if engine == nil || pm == nil {
		return nil, nil, errors.New("subagent_unavailable")
	}
	return engine, pm, nil
}

func tripleRPC(result any, rpcErr *protocol.RPCError) (any, bool, *protocol.RPCError) {
	return result, true, rpcErr
}

func (s *Service) dispatchSubagentRPC(ctx context.Context, method string, params json.RawMessage) (any, bool, *protocol.RPCError) {
	switch method {
	case "providers.list", "providers.save", "providers.delete", "subagents.roles.list", "subagents.roles.save", "subagents.roles.delete", "subagents.roles.reset", "subagents.fallback.save", "subagents.run", "subagents.list", "subagents.read":
	default:
		return nil, false, nil
	}
	engine, pm, err := s.requireSubagents()
	if err != nil {
		return nil, true, runtimeError(err)
	}
	switch method {
	case "providers.list":
		return map[string]any{"providers": pm.List(ctx)}, true, nil
	case "providers.save":
		var in struct {
			CommandID string `json:"commandId"`
			providers.Provider
		}
		if decodeErr := json.Unmarshal(params, &in); decodeErr != nil {
			return nil, true, &protocol.RPCError{Code: "bad_params", Message: decodeErr.Error()}
		}
		return tripleRPC(s.dedupe(ctx, in.CommandID, "", func() (any, error) {
			if err := pm.SaveProvider(in.Provider); err != nil {
				return nil, err
			}
			// Refresh only the provider that was just saved. Rescanning every
			// read-only gateway here is what pushed providers.save to 16+ s.
			summary, _ := pm.Summary(ctx, in.Provider.ID)
			return map[string]any{"ok": true, "provider": summary}, nil
		}))
	case "providers.delete":
		var in struct {
			CommandID string `json:"commandId"`
			ID        string `json:"id"`
		}
		if decodeErr := json.Unmarshal(params, &in); decodeErr != nil || in.ID == "" {
			return nil, true, &protocol.RPCError{Code: "bad_params", Message: "id is required"}
		}
		return tripleRPC(s.dedupe(ctx, in.CommandID, "", func() (any, error) {
			if err := pm.DeleteProvider(in.ID); err != nil {
				return nil, err
			}
			return map[string]bool{"ok": true}, nil
		}))
	case "subagents.roles.list":
		roles, listErr := s.store.ListSubagentRoles(ctx, true)
		if listErr != nil {
			return nil, true, runtimeError(listErr)
		}
		fallback, _ := s.store.GetMeta(ctx, store.MetaKeySubagentFallbackModel)
		return map[string]any{"roles": roles, "fallbackDefaultModel": fallback, "availableModels": usableModelCatalog(pm.List(ctx))}, true, nil
	case "subagents.roles.save":
		var in struct {
			CommandID string             `json:"commandId"`
			Role      store.SubagentRole `json:"role"`
			store.SubagentRole
		}
		if decodeErr := json.Unmarshal(params, &in); decodeErr != nil {
			return nil, true, &protocol.RPCError{Code: "bad_params", Message: decodeErr.Error()}
		}
		role := in.Role
		if role.ID == "" {
			role = in.SubagentRole
		}
		return tripleRPC(s.dedupe(ctx, in.CommandID, "", func() (any, error) {
			saved, saveErr := s.store.SaveSubagentRole(ctx, role)
			if saveErr != nil {
				return nil, saveErr
			}
			return map[string]any{"ok": true, "role": saved}, nil
		}))
	case "subagents.roles.delete":
		var in struct {
			CommandID string `json:"commandId"`
			ID        string `json:"id"`
		}
		if decodeErr := json.Unmarshal(params, &in); decodeErr != nil || in.ID == "" {
			return nil, true, &protocol.RPCError{Code: "bad_params", Message: "id is required"}
		}
		return tripleRPC(s.dedupe(ctx, in.CommandID, "", func() (any, error) {
			if deleteErr := s.store.DeleteSubagentRole(ctx, in.ID); deleteErr != nil {
				return nil, deleteErr
			}
			return map[string]bool{"ok": true}, nil
		}))
	case "subagents.roles.reset":
		var in struct {
			CommandID string `json:"commandId"`
			ID        string `json:"id"`
		}
		if decodeErr := json.Unmarshal(params, &in); decodeErr != nil || in.ID == "" {
			return nil, true, &protocol.RPCError{Code: "bad_params", Message: "id is required"}
		}
		return tripleRPC(s.dedupe(ctx, in.CommandID, "", func() (any, error) {
			role, resetErr := s.store.ResetBuiltinSubagentRole(ctx, in.ID)
			if resetErr != nil {
				return nil, resetErr
			}
			return map[string]any{"ok": true, "role": role}, nil
		}))
	case "subagents.fallback.save":
		var in struct {
			CommandID string `json:"commandId"`
			Model     string `json:"model"`
			Fallback  string `json:"fallbackDefaultModel"`
		}
		if decodeErr := json.Unmarshal(params, &in); decodeErr != nil {
			return nil, true, &protocol.RPCError{Code: "bad_params", Message: decodeErr.Error()}
		}
		model := in.Model
		if model == "" {
			model = in.Fallback
		}
		if model != "" {
			if _, _, parseErr := providers.ParseModelRef(model); parseErr != nil {
				return nil, true, runtimeError(parseErr)
			}
		}
		return tripleRPC(s.dedupe(ctx, in.CommandID, "", func() (any, error) {
			if setErr := s.store.SetMeta(ctx, store.MetaKeySubagentFallbackModel, model); setErr != nil {
				return nil, setErr
			}
			return map[string]any{"ok": true, "fallbackDefaultModel": model}, nil
		}))
	case "subagents.run":
		var in subagentRunParams
		if decodeErr := json.Unmarshal(params, &in); decodeErr != nil {
			return nil, true, &protocol.RPCError{Code: "bad_params", Message: decodeErr.Error()}
		}
		if in.RoleID == "" {
			in.RoleID = in.Role
		}
		if in.IsBackground {
			in.Background = true
		}
		started, rpcErr := s.dedupe(ctx, in.CommandID, "", func() (any, error) {
			return s.startSubagent(ctx, engine, in)
		})
		if rpcErr != nil || in.Background {
			return started, true, rpcErr
		}
		entry, _ := started.(map[string]any)
		sessionID, _ := entry["sessionId"].(string)
		if sessionID == "" {
			return nil, true, runtimeError(errors.New("session_not_found"))
		}
		if entry["status"] != "running" { // Cached response written by an earlier hostd.
			return entry, true, nil
		}
		result, waitErr := engine.Wait(ctx, sessionID)
		if errors.Is(waitErr, subagent.ErrNotRunning) {
			response, readErr := s.readSubagent(ctx, engine, sessionID, false, 0)
			return response, true, runtimeError(readErr)
		}
		if waitErr != nil {
			return nil, true, runtimeError(waitErr)
		}
		return map[string]any{"subagent_session_id": sessionID, "sessionId": sessionID, "role": result.RoleID, "model_used": result.Model, "model": result.Model, "status": result.Status, "output": result.Output, "input_tokens": result.InputTokens, "output_tokens": result.OutputTokens, "error": result.Error}, true, nil
	case "subagents.list":
		var in struct {
			ParentSessionID string `json:"parentSessionId"`
		}
		_ = json.Unmarshal(params, &in)
		sessions, listErr := s.store.ListSessions(ctx, store.ListSessionsFilter{ParentSessionID: in.ParentSessionID, Limit: 500})
		if listErr != nil {
			return nil, true, runtimeError(listErr)
		}
		items := []map[string]any{}
		for _, sess := range sessions {
			if !strings.HasPrefix(sess.ProfileID, subagent.ProfilePrefix) {
				continue
			}
			turns, _ := s.store.ListTurnsForSession(ctx, sess.ID, 1)
			item := map[string]any{"session": sess}
			if len(turns) > 0 {
				item["latestTurn"] = turns[0]
			}
			items = append(items, item)
		}
		return map[string]any{"subagents": items}, true, nil
	case "subagents.read":
		var in struct {
			SessionID      string `json:"session_id"`
			SessionIDCamel string `json:"sessionId"`
			Block          bool   `json:"block"`
			TimeoutSec     int    `json:"timeout_sec"`
		}
		if decodeErr := json.Unmarshal(params, &in); decodeErr != nil {
			return nil, true, &protocol.RPCError{Code: "bad_params", Message: decodeErr.Error()}
		}
		sessionID := in.SessionID
		if sessionID == "" {
			sessionID = in.SessionIDCamel
		}
		if sessionID == "" {
			return nil, true, &protocol.RPCError{Code: "bad_params", Message: "session_id is required"}
		}
		result, readErr := s.readSubagent(ctx, engine, sessionID, in.Block, in.TimeoutSec)
		return result, true, runtimeError(readErr)
	}
	return nil, true, &protocol.RPCError{Code: "method_not_found", Message: method}
}

func (s *Service) startSubagent(ctx context.Context, engine *subagent.Engine, in subagentRunParams) (map[string]any, error) {
	if in.Task == "" {
		return nil, errors.New("bad_params: task is required")
	}
	sessID := in.ResumeSessionID
	var sess *store.Session
	var err error
	if sessID != "" {
		sess, err = s.store.GetSession(ctx, sessID)
		if err != nil || !strings.HasPrefix(sess.ProfileID, subagent.ProfilePrefix) {
			return nil, errors.New("session_not_found")
		}
		if in.RoleID != "" && in.RoleID != sess.SubagentRoleID {
			return nil, errors.New("bad_params: role does not match the resumed session's subagent role")
		}
	} else {
		if in.RoleID == "" {
			return nil, errors.New("bad_params: role is required")
		}
		sess, err = engine.CreateSession(ctx, in.RoleID, in.Cwd, in.Title, in.ParentSessionID, in.Model)
		if err != nil {
			return nil, err
		}
		sessID = sess.ID
	}
	if in.Effort != "" && in.Effort != "low" && in.Effort != "medium" && in.Effort != "high" {
		return nil, errors.New("bad_params: effort must be low, medium or high")
	}
	if in.Model != "" && in.ResumeSessionID != "" {
		if err := engine.ValidateModelOverride(in.Model); err != nil {
			return nil, err
		}
	}
	if (in.Model != "" && in.ResumeSessionID != "") || (in.Effort != "" && in.Effort != sess.ActiveEffort) {
		nextModel := sess.ActiveModel
		if in.Model != "" && in.ResumeSessionID != "" {
			nextModel = in.Model
		}
		nextEffort := sess.ActiveEffort
		if in.Effort != "" {
			nextEffort = in.Effort
		}
		if err := s.store.UpdateSessionConfig(ctx, sessID, nextModel, sess.ActiveMode, nextEffort); err != nil {
			return nil, err
		}
		sess, err = s.store.GetSession(ctx, sessID)
		if err != nil {
			return nil, err
		}
	}
	if err := engine.Prompt(ctx, sessID, in.Task); err != nil {
		return nil, err
	}
	return map[string]any{"subagent_session_id": sessID, "sessionId": sessID, "role": sess.SubagentRoleID, "model_used": sess.ActiveModel, "model": sess.ActiveModel, "status": "running"}, nil
}

func (s *Service) readSubagent(ctx context.Context, engine *subagent.Engine, sessionID string, block bool, timeoutSec int) (any, error) {
	sess, err := s.store.GetSession(ctx, sessionID)
	if err != nil || !strings.HasPrefix(sess.ProfileID, subagent.ProfilePrefix) {
		return nil, errors.New("session_not_found")
	}
	status := "idle"
	var runResult *subagent.RunResult
	timeout := time.Millisecond
	if block {
		if timeoutSec <= 0 {
			timeoutSec = 120
		}
		timeout = time.Duration(min(timeoutSec, 600)) * time.Second
	}
	waitCtx, cancel := context.WithTimeout(ctx, timeout)
	runResult, _ = engine.Wait(waitCtx, sessionID)
	cancel()
	var latestTurn *store.Turn
	if runResult != nil {
		status = runResult.Status
	} else {
		turns, _ := s.store.ListTurnsForSession(ctx, sessionID, 1)
		if len(turns) > 0 {
			latestTurn = turns[0]
			status = latestTurn.Status
		}
	}
	output := ""
	if runResult != nil {
		output = runResult.Output
	} else {
		output = s.replayFinalAgentText(ctx, sessionID)
	}
	result := map[string]any{"subagent_session_id": sessionID, "sessionId": sessionID, "role": sess.SubagentRoleID, "model_used": sess.ActiveModel, "model": sess.ActiveModel, "status": status, "output": output}
	if runResult != nil {
		result["input_tokens"] = runResult.InputTokens
		result["output_tokens"] = runResult.OutputTokens
		result["error"] = runResult.Error
	} else if latestTurn != nil {
		result["input_tokens"] = latestTurn.InputTokens
		result["output_tokens"] = latestTurn.OutputTokens
		if latestTurn.Status == store.TurnStatusFailed {
			result["error"] = latestTurn.StopReason
		}
	}
	return result, nil
}

func (s *Service) replayFinalAgentText(ctx context.Context, sessionID string) string {
	events, err := s.store.JournalSince(ctx, sessionID, 0, 5000)
	if err != nil {
		return ""
	}
	type message struct {
		order int
		text  string
	}
	messages := map[string]*message{}
	lastOrder := 0
	for _, ev := range events {
		if ev.EventType != "agent_message_chunk" && ev.EventType != "agent_message" {
			continue
		}
		var payload struct {
			MessageID string `json:"messageId"`
			Text      string `json:"text"`
		}
		if json.Unmarshal([]byte(ev.PayloadJSON), &payload) != nil {
			continue
		}
		if payload.MessageID == "" {
			payload.MessageID = "default"
		}
		item := messages[payload.MessageID]
		if item == nil {
			lastOrder++
			item = &message{order: lastOrder}
			messages[payload.MessageID] = item
		}
		item.text += payload.Text
	}
	bestOrder := -1
	best := ""
	for _, item := range messages {
		if item.order >= bestOrder && strings.TrimSpace(item.text) != "" {
			bestOrder, best = item.order, item.text
		}
	}
	return best
}
