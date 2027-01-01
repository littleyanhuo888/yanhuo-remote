package control

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
)

type trpcCallResult struct {
	value     any
	err       error
	procedure string
}

func (s *Server) handleTRPC(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimPrefix(r.URL.Path, "/api/trpc/")
	paths := strings.Split(path, ",")
	sess, user, err := s.session(r)
	if err != nil {
		writeTRPCError(w, r, 401, "UNAUTHORIZED", "UNAUTHORIZED", paths)
		return
	}
	inputs, err := parseTRPCInputs(r, len(paths))
	if err != nil {
		writeTRPCError(w, r, 400, "BAD_REQUEST", "invalid batched tRPC input", paths)
		return
	}
	results := make([]trpcCallResult, len(paths))
	for i, procedure := range paths {
		value, err := s.dispatchTRPC(r, procedure, inputs[i], sess, user)
		if err != nil {
			logRequest("trpc %s failed: %v", procedure, err)
		} else {
			logRequest("trpc %s", procedure)
		}
		results[i] = trpcCallResult{value: value, err: err, procedure: procedure}
	}
	if wantsTRPCStream(r) {
		writeTRPCStreamResults(w, results)
		return
	}
	writeTRPCBatchResults(w, r.URL.Query().Get("batch") == "1", results)
}

func wantsTRPCStream(r *http.Request) bool {
	accept := r.Header.Get("trpc-accept")
	if accept == "" {
		accept = r.Header.Get("accept")
	}
	return strings.Contains(accept, "application/jsonl")
}

func parseTRPCInputs(r *http.Request, count int) ([]json.RawMessage, error) {
	var raw json.RawMessage
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		value := r.URL.Query().Get("input")
		if value != "" {
			raw = json.RawMessage(value)
		}
	} else {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			return nil, err
		}
		if len(body) > 0 {
			raw = json.RawMessage(body)
		}
	}
	out := make([]json.RawMessage, count)
	if len(raw) == 0 {
		return out, nil
	}
	var indexed map[string]json.RawMessage
	if err := json.Unmarshal(raw, &indexed); err == nil && indexed != nil {
		allNumeric := len(indexed) > 0
		for key := range indexed {
			if _, err := strconv.Atoi(key); err != nil {
				allNumeric = false
				break
			}
		}
		if allNumeric {
			for key, value := range indexed {
				index, _ := strconv.Atoi(key)
				if index >= 0 && index < count {
					out[index] = unwrapSuperJSON(value)
				}
			}
			return out, nil
		}
	}
	if count == 1 {
		out[0] = unwrapSuperJSON(raw)
		return out, nil
	}
	return nil, fmt.Errorf("batched input missing numeric indexes")
}

func unwrapSuperJSON(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return nil
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err != nil {
		return raw
	}
	if v, ok := obj["json"]; ok {
		return v
	}
	return raw
}

func inputObject(raw json.RawMessage) map[string]any {
	if len(raw) == 0 {
		return map[string]any{}
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return map[string]any{}
	}
	return out
}

type trpcProcedureError struct {
	code       string
	message    string
	httpStatus int
	extra      map[string]any
}

func (e *trpcProcedureError) Error() string { return e.message }

func newTRPCError(code, message string, httpStatus int) error {
	return &trpcProcedureError{code: code, message: message, httpStatus: httpStatus}
}

func newTRPCErrorWithData(code, message string, httpStatus int, extra map[string]any) error {
	return &trpcProcedureError{code: code, message: message, httpStatus: httpStatus, extra: extra}
}

func trpcErrorDetails(err error) (code, message string, httpStatus int) {
	var procedureError *trpcProcedureError
	if errors.As(err, &procedureError) {
		return procedureError.code, procedureError.message, procedureError.httpStatus
	}
	return "INTERNAL_SERVER_ERROR", err.Error(), 500
}

func trpcErrorExtra(err error) map[string]any {
	var procedureError *trpcProcedureError
	if errors.As(err, &procedureError) {
		return procedureError.extra
	}
	return nil
}

func trpcErrorShape(procedure, code, message string, httpStatus int, extra ...map[string]any) map[string]any {
	// Mirror tRPC's TRPC_ERROR_CODES_BY_KEY. Server-side 5xx keys deliberately
	// share -32603 upstream, while 4xx keys use the implementation-specific
	// -320xx value whose suffix is the HTTP status. Automation and organization
	// procedures expose PRECONDITION_FAILED/TOO_MANY_REQUESTS on the desktop
	// wire, so partial numeric mapping here would be observable contract drift.
	jsonRPCCode := -32603
	switch code {
	case "PARSE_ERROR":
		jsonRPCCode = -32700
	case "BAD_REQUEST":
		jsonRPCCode = -32600
	case "UNAUTHORIZED":
		jsonRPCCode = -32001
	case "PAYMENT_REQUIRED":
		jsonRPCCode = -32002
	case "FORBIDDEN":
		jsonRPCCode = -32003
	case "NOT_FOUND":
		jsonRPCCode = -32004
	case "METHOD_NOT_SUPPORTED":
		jsonRPCCode = -32005
	case "TIMEOUT":
		jsonRPCCode = -32008
	case "CONFLICT":
		jsonRPCCode = -32009
	case "PRECONDITION_FAILED":
		jsonRPCCode = -32012
	case "PAYLOAD_TOO_LARGE":
		jsonRPCCode = -32013
	case "UNSUPPORTED_MEDIA_TYPE":
		jsonRPCCode = -32015
	case "UNPROCESSABLE_CONTENT":
		jsonRPCCode = -32022
	case "PRECONDITION_REQUIRED":
		jsonRPCCode = -32028
	case "TOO_MANY_REQUESTS":
		jsonRPCCode = -32029
	case "CLIENT_CLOSED_REQUEST":
		jsonRPCCode = -32099
	}
	data := map[string]any{
		"code": code, "httpStatus": httpStatus, "path": procedure,
	}
	if len(extra) > 0 {
		for k, v := range extra[0] {
			data[k] = v
		}
	}
	return map[string]any{
		"message": message,
		"code":    jsonRPCCode,
		"data":    data,
	}
}

// trpcResponseHTTPStatus mirrors @trpc/server's getHTTPStatusCode: successes
// are 200, a homogeneous error batch uses that error's HTTP status, and mixed
// outcomes use 207 Multi-Status. The envelopes remain the authoritative tRPC
// payload; the status is still observable by links, proxies, and tests.
func trpcResponseHTTPStatus(results []trpcCallResult) int {
	if len(results) == 0 {
		return 200
	}
	statuses := map[int]bool{}
	for _, result := range results {
		status := 200
		if result.err != nil {
			_, _, status = trpcErrorDetails(result.err)
		}
		statuses[status] = true
	}
	if len(statuses) != 1 {
		return 207
	}
	for status := range statuses {
		return status
	}
	return 200
}

func writeTRPCBatchResults(w http.ResponseWriter, batched bool, results []trpcCallResult) {
	writeTRPCBatchResultsWithStatus(w, batched, results, trpcResponseHTTPStatus(results))
}

func writeTRPCBatchResultsWithStatus(w http.ResponseWriter, batched bool, results []trpcCallResult, status int) {
	envelopes := make([]any, len(results))
	for i, result := range results {
		envelopes[i] = trpcResultEnvelope(result)
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if batched {
		_ = json.NewEncoder(w).Encode(envelopes)
		return
	}
	_ = json.NewEncoder(w).Encode(envelopes[0])
}

func trpcResultEnvelope(result trpcCallResult) map[string]any {
	if result.err != nil {
		code, message, status := trpcErrorDetails(result.err)
		return map[string]any{"error": map[string]any{"json": trpcErrorShape(result.procedure, code, message, status, trpcErrorExtra(result.err))}}
	}
	return map[string]any{"result": map[string]any{"data": superJSONData(result.value)}}
}

func writeTRPCStreamResults(w http.ResponseWriter, results []trpcCallResult) {
	writeTRPCStreamResultsWithStatus(w, results, trpcResponseHTTPStatus(results))
}

func writeTRPCStreamResultsWithStatus(w http.ResponseWriter, results []trpcCallResult, status int) {
	w.Header().Set("Content-Type", "application/jsonl; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(status)
	head := make(map[string]any, len(results))
	for i := range results {
		outerIndex := i * 3
		head[strconv.Itoa(i)] = []any{[]any{0}, []any{nil, 0, outerIndex}}
	}
	writeTRPCStreamLine(w, head, nil)
	for i, result := range results {
		outerIndex := i * 3
		resultIndex := outerIndex + 1
		dataIndex := outerIndex + 2
		if result.err != nil {
			code, message, status := trpcErrorDetails(result.err)
			shape := trpcErrorShape(result.procedure, code, message, status, trpcErrorExtra(result.err))
			writeTRPCStreamLine(w, []any{outerIndex, 0, []any{[]any{map[string]any{"error": shape}}}}, nil)
			continue
		}
		writeTRPCStreamLine(w, []any{outerIndex, 0, []any{[]any{map[string]any{"result": 0}}, []any{"result", 0, resultIndex}}}, nil)
		writeTRPCStreamLine(w, []any{resultIndex, 0, []any{[]any{map[string]any{"data": 0}}, []any{"data", 0, dataIndex}}}, nil)
		jsonValue, meta := serializeSuperJSON(result.value)
		prefixed := make(map[string][]string, len(meta))
		for path, kinds := range meta {
			prefixed["2.0.0."+path] = kinds
		}
		writeTRPCStreamLine(w, []any{dataIndex, 0, []any{[]any{jsonValue}}}, prefixed)
	}
}

func writeTRPCStreamLine(w http.ResponseWriter, jsonValue any, meta map[string][]string) {
	line, err := marshalSuperJSONLine(jsonValue, meta)
	if err != nil {
		return
	}
	_, _ = w.Write(line)
	_, _ = w.Write([]byte("\n"))
}

func writeTRPCError(w http.ResponseWriter, r *http.Request, status int, code, message string, paths []string) {
	if len(paths) == 0 {
		paths = []string{""}
	}
	results := make([]trpcCallResult, len(paths))
	for i, procedure := range paths {
		results[i] = trpcCallResult{err: newTRPCError(code, message, status), procedure: procedure}
	}
	if wantsTRPCStream(r) {
		writeTRPCStreamResultsWithStatus(w, results, status)
		return
	}
	writeTRPCBatchResultsWithStatus(w, r.URL.Query().Get("batch") == "1", results, status)
}

func requireActiveOrganizationSelected(organizationID string) error {
	if organizationID == "" {
		// Upstream requireActiveOrgId uses FORBIDDEN for a missing active org;
		// this is part of the desktop-visible error-code contract.
		return newTRPCError("FORBIDDEN", "No active organization selected", 403)
	}
	return nil
}

// cloudContentWriteProcedures persist user content (prompts, chat bodies) or
// third-party credentials into control.db. The cloud privacy redline only
// permits account mapping, organizations, host metadata, presence, notification
// configuration and static release files, so these procedures are rejected in
// cloud mode. Read procedures stay available: with writes blocked the tables
// are empty and the desktop UI degrades to empty lists instead of errors.
var cloudContentWriteProcedures = map[string]bool{
	"channel.create": true, "channel.update": true, "channel.archive": true,
	"channel.join": true, "channel.leave": true,
	"channel.addMembers": true, "channel.removeMember": true,
	"channelMessage.send": true, "channelMessage.edit": true,
	"channelMessage.delete": true, "channelMessage.react": true,
	"agent.create": true, "agent.update": true, "agent.pause": true,
	"agent.resume": true, "agent.archive": true, "agent.openDirectMessage": true,
	"agent.interruptTurn": true, "agent.promptSession": true,
	"agent.attachHostSession": true, "agent.inboundMessage": true,
	"githubUser.connect": true, "githubUser.disconnect": true,
	"integration.github.triggerSync": true, "integration.github.disconnect": true,
	"user.uploadAvatar": true,
	// The v3 compatibility procedures below are local-control-plane features.
	// Their rows contain prompts, chat bodies, run input/output, or webhook
	// credentials, so a public cloud relay must not accept writes for them.
	"chatHistory.push":  true,
	"automation.create": true, "automation.update": true,
	"automation.setGroup": true, "automation.setPrompt": true,
	"automation.archive": true, "automation.unarchive": true,
	"automation.delete": true, "automation.deleteArchived": true, "automation.setEnabled": true,
	"automation.runNow": true, "automation.rotateWebhookSecret": true,
	"automation.setTriggerSecret": true, "automation.versions.restore": true,
	"agentRoutine.update": true, "agentRoutine.delete": true,
	"agentRoutine.runNow": true,
}

func (s *Server) dispatchTRPC(r *http.Request, procedure string, inputRaw json.RawMessage, sess *Session, user *User) (any, error) {
	ctx := r.Context()
	input := inputObject(inputRaw)
	_ = input
	if s.mode == ModeCloud && cloudContentWriteProcedures[procedure] {
		return nil, newTRPCError("FORBIDDEN", "云端中继模式不存储会话正文与第三方凭据，该功能仅在桌面本机模式可用。", 403)
	}
	switch procedure {
	case "chatHistory.ofWorkspace":
		return s.chatHistoryOfWorkspaceAPI(ctx, user, sess.ActiveOrganizationID, input)
	case "chatHistory.events":
		return s.chatHistoryEventsAPI(ctx, user, sess.ActiveOrganizationID, input)
	case "chatHistory.search":
		return s.chatHistorySearchAPI(ctx, user, sess.ActiveOrganizationID, input)
	case "chatHistory.sessions":
		return s.chatHistorySessionsAPI(ctx, user, sess.ActiveOrganizationID, input)
	case "chatHistory.searchAndFilter":
		return s.chatHistorySearchAndFilterAPI(ctx, user, sess.ActiveOrganizationID, input)
	case "chatHistory.push":
		return s.chatHistoryPushAPI(ctx, user, sess.ActiveOrganizationID, input)
	case "chatHistory.syncEnabled":
		return s.chatHistorySyncEnabledAPI(), nil
	case "apiKey.create":
		return s.apiKeyCreateAPI(ctx, user, sess.ActiveOrganizationID, input)
	case "apiKey.list":
		return s.apiKeyListAPI(ctx, user, sess.ActiveOrganizationID)
	case "apiKey.revoke":
		return s.apiKeyRevokeAPI(ctx, user, sess.ActiveOrganizationID, input)
	case "host.addMember":
		return s.hostAddMemberAPI(ctx, user, sess.ActiveOrganizationID, input)
	case "host.removeMember":
		return s.hostRemoveMemberAPI(ctx, user, sess.ActiveOrganizationID, input)
	case "host.setMemberRole":
		return s.hostSetMemberRoleAPI(ctx, user, sess.ActiveOrganizationID, input)
	case "host.setCloudWorkspaceAccess":
		return s.hostSetCloudWorkspaceAccessAPI(ctx, user, input)
	case "organization.list":
		return s.auth.OrganizationsForUser(ctx, user.ID)
	case "organization.create":
		return organizationCreateAPI(s, ctx, user, input)
	case "organization.update":
		return organizationUpdateAPI(s, ctx, user, input)
	case "organization.listTeams":
		return organizationListTeamsAPI(s, ctx, user, sess.ActiveOrganizationID)
	case "organization.updateMemberRole":
		return organizationUpdateMemberRoleAPI(s, ctx, user, input)
	case "organization.removeMember":
		return organizationRemoveMemberAPI(s, ctx, user, input)
	case "organization.listMembers":
		if err := requireActiveOrganizationSelected(sess.ActiveOrganizationID); err != nil {
			return nil, err
		}
		member, err := s.auth.IsOrganizationMember(ctx, user.ID, sess.ActiveOrganizationID)
		if err != nil {
			return nil, err
		}
		if !member {
			return nil, newTRPCError("FORBIDDEN", "Not a member of this organization", 403)
		}
		members, err := s.auth.ListOrganizationMembers(ctx, sess.ActiveOrganizationID)
		if err != nil {
			return nil, err
		}
		includeDeactivated, _ := input["includeDeactivated"].(bool)
		if includeDeactivated {
			return members, nil
		}
		activeMembers := make([]OrganizationMemberRow, 0, len(members))
		for _, member := range members {
			if member.User == nil || member.User.DeletionRequestedAt == nil {
				activeMembers = append(activeMembers, member)
			}
		}
		return activeMembers, nil
	case "organization.getActiveFromJwt", "organization.getByIdFromJwt":
		targetID := sess.ActiveOrganizationID
		if procedure == "organization.getByIdFromJwt" {
			if value, ok := input["id"].(string); ok && value != "" {
				targetID = value
			}
		}
		orgs, err := s.auth.OrganizationsForUser(ctx, user.ID)
		if err != nil {
			return nil, err
		}
		for _, org := range orgs {
			if org.ID == targetID {
				return map[string]any{"id": org.ID, "name": org.Name, "slug": org.Slug, "taskTracker": org.TaskTracker}, nil
			}
		}
		return nil, nil
	case "userSettings.get":
		return s.auth.UserSettings(ctx, user.ID)
	case "userSettings.update":
		var experimentalChat *bool
		if value, ok := input["experimentalChat"].(bool); ok {
			experimentalChat = &value
		}
		return s.auth.UpdateUserSettings(ctx, user.ID, experimentalChat)
	case "automation.list":
		return automationListAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.get":
		return automationGetAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.getPrompt":
		return automationGetPromptAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.create":
		return automationCreateAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.update":
		return automationUpdateAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.setGroup":
		return automationSetGroupAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.setPrompt":
		return automationSetPromptAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.delete":
		return automationArchiveAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.archive":
		return automationArchiveAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.unarchive":
		return automationUnarchiveAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.deleteArchived":
		return automationDeleteArchivedAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.setEnabled":
		return automationSetEnabledAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.runNow":
		return automationRunNowAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.rotateWebhookSecret":
		triggerID, err := automationTriggerInputID(input, "triggerId")
		if err != nil {
			return nil, err
		}
		return s.automationRotateWebhookSecretAPI(ctx, user, sess.ActiveOrganizationID, triggerID)
	case "automation.setTriggerSecret":
		return s.automationSetTriggerSecretAPI(ctx, user, sess.ActiveOrganizationID, input)
	case "automation.listRuns":
		return automationListRunsAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.latestRuns":
		return automationLatestRunsAPI(s, ctx, user, sess.ActiveOrganizationID)
	case "automation.listOrgRuns":
		return automationListOrgRunsAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.orgRunStats":
		return automationOrgRunStatsAPI(s, ctx, user, sess.ActiveOrganizationID)
	case "automation.runPayload":
		return automationRunPayloadAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.versions.list":
		return automationVersionsListAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.versions.getContent":
		return automationVersionsGetContentAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.versions.restore":
		return automationVersionsRestoreAPI(s, ctx, user, sess.ActiveOrganizationID, input)
	case "automation.validateRrule":
		return automationValidateRRuleAPI(ctx, input)
	case "billing.activePlan":
		return map[string]any{
			"organizationId":  sess.ActiveOrganizationID,
			"plan":            "pro",
			"autumnPlanId":    nil,
			"planTier":        "pro",
			"status":          "active",
			"cancelAt":        nil,
			"scheduledPlanId": nil,
			"scheduledAt":     nil,
			"periodStart":     nil,
			"periodEnd":       nil,
			"billingInterval": nil,
			"lapsed":          false,
			"paymentState":    map[string]any{"kind": "ok"},
			"billingProvider": "stripe",
		}, nil
	case "user.me":
		return user, nil
	case "user.updateProfile":
		rawName, err := requiredString(input, "name")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		name := strings.TrimSpace(rawName)
		if name == "" || len([]rune(name)) > 100 || strings.ContainsAny(name, "\r\n\x00") {
			return nil, newTRPCError("BAD_REQUEST", "name must be 1-100 characters", 400)
		}
		return s.auth.UpdateUserName(ctx, user.ID, name)
	case "user.updateLocale":
		raw, exists := input["locale"]
		if !exists {
			return nil, newTRPCError("BAD_REQUEST", "locale is required", 400)
		}
		var locale *string
		if raw != nil {
			value, ok := raw.(string)
			if !ok || !validLocaleTag(value) {
				return nil, newTRPCError("BAD_REQUEST", "Invalid locale tag", 400)
			}
			locale = &value
		}
		if err := s.auth.UpdateUserLocale(ctx, user.ID, locale); err != nil {
			return nil, err
		}
		return map[string]any{"success": true}, nil
	case "user.uploadAvatar":
		if s.mode == ModeCloud {
			return nil, newTRPCError("FORBIDDEN", "头像上传仅在桌面本机模式开放。", 403)
		}
		fileData, err := requiredString(input, "fileData")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		mimeType, err := requiredString(input, "mimeType")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		if _, err := requiredString(input, "fileName"); err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		avatarURL, err := s.saveLocalAvatar(user.ID, mimeType, fileData)
		if err != nil {
			return nil, err
		}
		updatedUser, err := s.auth.UpdateUserImage(ctx, user.ID, avatarURL)
		if err != nil {
			return nil, err
		}
		return map[string]any{"success": true, "url": avatarURL, "user": updatedUser}, nil
	case "user.myOrganization", "user.myOrganizations":
		orgs, err := s.auth.OrganizationsForUser(ctx, user.ID)
		if err != nil {
			return nil, err
		}
		if procedure == "user.myOrganization" {
			for _, org := range orgs {
				if org.ID == sess.ActiveOrganizationID {
					return map[string]any{"organization": org, "role": "owner"}, nil
				}
			}
			if len(orgs) > 0 {
				return map[string]any{"organization": orgs[0], "role": "owner"}, nil
			}
			return nil, nil
		}
		rows := make([]map[string]any, 0, len(orgs))
		for _, org := range orgs {
			rows = append(rows, map[string]any{"organization": org, "role": "owner"})
		}
		return rows, nil
	case "host.relayEndpoint":
		return map[string]any{"url": strings.TrimRight(s.relayURL, "/"), "relayUrl": strings.TrimRight(s.relayURL, "/")}, nil
	case "host.roster":
		organizationID := sess.ActiveOrganizationID
		if value, ok := input["organizationId"].(string); ok && value != "" {
			organizationID = value
		}
		hosts, err := s.auth.ListHostsForUser(ctx, user.ID, organizationID)
		if err != nil {
			return nil, err
		}
		rows := make([]map[string]any, 0, len(hosts))
		for _, host := range hosts {
			rows = append(rows, map[string]any{
				"machineId":            host.MachineID,
				"name":                 host.Name,
				"organizationId":       host.OrganizationID,
				"version":              host.Version,
				"platform":             host.Platform,
				"installSource":        host.InstallSource,
				"allowCloudWorkspaces": host.AllowCloudWorkspaces,
			})
		}
		return rows, nil
	case "host.listMembers":
		member, err := s.auth.IsOrganizationMember(ctx, user.ID, sess.ActiveOrganizationID)
		if err != nil {
			return nil, err
		}
		if !member {
			return nil, newTRPCError("FORBIDDEN", "Not a member of this organization", 403)
		}
		return s.auth.ListHostMembers(ctx, sess.ActiveOrganizationID)
	case "host.rename":
		machineID, err := requiredString(input, "hostId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		rawName, err := requiredString(input, "name")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		name := strings.TrimSpace(rawName)
		if name == "" || len([]rune(name)) > 120 || strings.ContainsAny(name, "\r\n\x00") {
			return nil, newTRPCError("BAD_REQUEST", "name must be 1-120 characters", 400)
		}
		member, err := s.auth.IsOrganizationMember(ctx, user.ID, sess.ActiveOrganizationID)
		if err != nil {
			return nil, err
		}
		if !member {
			return nil, newTRPCError("FORBIDDEN", "Not a member of this organization", 403)
		}
		owns, err := s.auth.UserOwnsHost(ctx, user.ID, sess.ActiveOrganizationID, machineID)
		if err != nil {
			return nil, err
		}
		if !owns {
			return nil, newTRPCError("FORBIDDEN", "Only host owners can rename this host", 403)
		}
		if err := s.auth.RenameHost(ctx, sess.ActiveOrganizationID, machineID, name); err != nil {
			return nil, newTRPCError("NOT_FOUND", "Host not found in this organization", 404)
		}
		return map[string]any{"success": true, "txid": 0}, nil
	case "host.delete":
		machineID, err := requiredString(input, "hostId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		member, err := s.auth.IsOrganizationMember(ctx, user.ID, sess.ActiveOrganizationID)
		if err != nil {
			return nil, err
		}
		if !member {
			return nil, newTRPCError("FORBIDDEN", "Not a member of this organization", 403)
		}
		owns, err := s.auth.UserOwnsHost(ctx, user.ID, sess.ActiveOrganizationID, machineID)
		if err != nil {
			return nil, err
		}
		if !owns {
			return nil, newTRPCError("FORBIDDEN", "Only host owners can delete this host", 403)
		}
		if err := s.auth.DeleteHost(ctx, sess.ActiveOrganizationID, machineID); err != nil {
			return nil, err
		}
		s.disconnectRelayHost(sess.ActiveOrganizationID + ":" + machineID)
		return map[string]any{"success": true, "txid": 0}, nil
	case "host.ensure":
		organizationID, err := requiredString(input, "organizationId")
		if err != nil || !validUUID(organizationID) {
			return nil, newTRPCError("BAD_REQUEST", "organizationId must be a valid UUID", 400)
		}
		machineID, err := requiredString(input, "machineId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		name, err := requiredString(input, "name")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		version, err := optionalString(input, "version", 64)
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		platform, err := optionalString(input, "platform", 32)
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		installSource, err := optionalString(input, "installSource", 32)
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		if installSource != nil {
			switch *installSource {
			case "desktop", "cli", "dev", "unknown":
			default:
				return nil, newTRPCError("BAD_REQUEST", "installSource is invalid", 400)
			}
		}
		member, err := s.auth.IsOrganizationMember(ctx, user.ID, organizationID)
		if err != nil {
			return nil, err
		}
		if !member {
			return nil, newTRPCError("FORBIDDEN", "Not a member of this organization", 403)
		}
		host, _, err := s.auth.EnsureHost(ctx, HostRegistration{
			OrganizationID: organizationID,
			MachineID:      machineID,
			Name:           name,
			Version:        version,
			Platform:       platform,
			InstallSource:  installSource,
		}, user.ID)
		if errors.Is(err, ErrHostForbidden) {
			return nil, newTRPCError("FORBIDDEN", "Only a host owner can report its build", 403)
		}
		if err != nil {
			return nil, err
		}
		return host, nil
	case "host.list":
		organizationID, err := requiredString(input, "organizationId")
		if err != nil || !validUUID(organizationID) {
			return nil, newTRPCError("BAD_REQUEST", "organizationId must be a valid UUID", 400)
		}
		member, err := s.auth.IsOrganizationMember(ctx, user.ID, organizationID)
		if err != nil {
			return nil, err
		}
		if !member {
			return nil, newTRPCError("FORBIDDEN", "Not a member of this organization", 403)
		}
		hosts, err := s.auth.ListHostsForUser(ctx, user.ID, organizationID)
		if err != nil {
			return nil, err
		}
		rows := make([]map[string]any, 0, len(hosts))
		for _, host := range hosts {
			rows = append(rows, map[string]any{
				"id":                   host.MachineID,
				"name":                 host.Name,
				"online":               s.IsRelayHostOnline(host.OrganizationID, host.MachineID),
				"wakeCommand":          host.WakeCommand,
				"organizationId":       host.OrganizationID,
				"version":              host.Version,
				"platform":             host.Platform,
				"installSource":        host.InstallSource,
				"allowCloudWorkspaces": host.AllowCloudWorkspaces,
			})
		}
		return rows, nil
	case "host.checkAccess":
		hostID, err := requiredString(input, "hostId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		separator := strings.Index(hostID, ":")
		if separator <= 0 || separator == len(hostID)-1 {
			return map[string]any{"allowed": false, "paidPlan": false}, nil
		}
		organizationID, machineID := hostID[:separator], hostID[separator+1:]
		member, err := s.auth.IsOrganizationMember(ctx, user.ID, organizationID)
		if err != nil {
			return nil, err
		}
		if !member {
			return map[string]any{"allowed": false, "paidPlan": false}, nil
		}
		allowed, err := s.auth.UserHasHost(ctx, user.ID, organizationID, machineID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"allowed": allowed, "paidPlan": allowed}, nil
	case "channel.list":
		organizationID := sess.ActiveOrganizationID
		if value, ok := input["organizationId"].(string); ok && value != "" {
			organizationID = value
		}
		if !validUUID(organizationID) {
			return nil, newTRPCError("BAD_REQUEST", "organizationId must be a valid UUID", 400)
		}
		return s.auth.ListChannels(ctx, user.ID, organizationID)
	case "channel.get":
		channelID, err := requiredUUID(input, "channelId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		return s.auth.ChannelSummary(ctx, user.ID, channelID)
	case "channel.members":
		channelID, err := requiredUUID(input, "channelId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		return s.auth.ListChannelMembers(ctx, user.ID, channelID)
	case "channel.create":
		organizationID, err := requiredUUID(input, "organizationId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		name, err := requiredString(input, "name")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		visibility, _ := input["visibility"].(string)
		description, _ := input["description"].(string)
		var descriptionPtr *string
		if description != "" {
			descriptionPtr = &description
		}
		id, err := s.auth.CreateChannel(ctx, user.ID, organizationID, name, descriptionPtr, visibility, stringArrayInput(input, "memberIds"))
		if err != nil {
			return nil, err
		}
		var channelName string
		if summary, err := s.auth.ChannelSummary(ctx, user.ID, id); err == nil {
			channelName, _ = summary["name"].(string)
			s.publishChannelChanged(ctx, organizationID)
		}
		return map[string]any{"id": id, "name": channelName}, nil
	case "channel.update", "channel.archive", "channel.join", "channel.leave", "channel.markRead", "channel.markUnread", "channel.markAllRead", "channel.setMuted", "channel.setNotify", "channel.setSuppressBroadcasts":
		channelID, err := requiredUUID(input, "channelId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		switch procedure {
		case "channel.update":
			err = s.auth.UpdateChannel(ctx, user.ID, channelID, input)
		case "channel.archive":
			err = s.auth.ArchiveChannel(ctx, user.ID, channelID)
		case "channel.join":
			err = s.auth.JoinChannel(ctx, user.ID, channelID)
		case "channel.leave":
			err = s.auth.LeaveChannel(ctx, user.ID, channelID)
		case "channel.markRead", "channel.markAllRead":
			err = s.auth.MarkChannelRead(ctx, user.ID, channelID, inputInt64(input, "seq"))
		case "channel.markUnread":
			err = s.auth.MarkChannelUnread(ctx, user.ID, channelID, inputInt64(input, "seq"))
		case "channel.setMuted", "channel.setNotify", "channel.setSuppressBroadcasts":
			err = s.auth.UpdateChannelMembershipPrefs(ctx, user.ID, channelID, input)
		}
		if err != nil {
			return nil, err
		}
		if ch, chErr := s.auth.channelByID(ctx, channelID); chErr == nil {
			s.publishChannelChanged(ctx, ch.OrganizationID)
		}
		return map[string]any{"id": channelID}, nil
	case "channel.addMembers":
		channelID, err := requiredUUID(input, "channelId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		added, err := s.auth.AddChannelMembers(ctx, user.ID, channelID, stringArrayInput(input, "actorIds"))
		if err == nil {
			if ch, chErr := s.auth.channelByID(ctx, channelID); chErr == nil {
				s.publishChannelChanged(ctx, ch.OrganizationID)
			}
		}
		return map[string]any{"added": added}, err
	case "channel.removeMember":
		channelID, err := requiredUUID(input, "channelId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		actorID, err := requiredUUID(input, "actorId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		if err := s.auth.RemoveChannelMember(ctx, user.ID, channelID, actorID); err != nil {
			return nil, err
		}
		if ch, chErr := s.auth.channelByID(ctx, channelID); chErr == nil {
			s.publishChannelChanged(ctx, ch.OrganizationID)
		}
		return map[string]any{"actorId": actorID}, nil
	case "channelMessage.list":
		channelID, err := requiredUUID(input, "channelId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		return s.auth.ListChannelMessages(ctx, user.ID, channelID, inputInt64(input, "cursor"), int(inputInt64(input, "limit")))
	case "channelMessage.thread":
		messageID, err := requiredUUID(input, "messageId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		return s.auth.ListThreadMessages(ctx, user.ID, messageID)
	case "channelMessage.send":
		channelID, err := requiredUUID(input, "channelId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		body, err := requiredString(input, "body")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		clientID, _ := input["clientId"].(string)
		var broadcast *string
		if value, ok := input["broadcast"].(string); ok {
			broadcast = &value
		}
		message, err := s.auth.SendChannelMessage(ctx, user.ID, channelID, body, optionalUUID(input, "threadRootId"), clientID, stringArrayInput(input, "mentionedIds"), broadcast)
		if err != nil {
			return nil, err
		}
		s.publishChannelMessage(ctx, channelID, message)
		if rootID := optionalUUID(input, "threadRootId"); rootID != nil {
			if root, rootErr := s.auth.messageByID(ctx, *rootID); rootErr == nil {
				if rows, wireErr := s.auth.wireMessages(ctx, []*channelMessageRow{root}); wireErr == nil && len(rows) > 0 {
					s.publishChannelMessage(ctx, channelID, rows[0])
				}
			}
		}
		s.triggerBotsForChannelMessage(user.ID, channelID, stringArrayInput(input, "mentionedIds"), message)
		return message, nil
	case "channelMessage.edit":
		messageID, err := requiredUUID(input, "messageId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		body, err := requiredString(input, "body")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		var broadcast *string
		if value, ok := input["broadcast"].(string); ok {
			broadcast = &value
		}
		message, err := s.auth.EditChannelMessage(ctx, user.ID, messageID, body, stringArrayInput(input, "mentionedIds"), broadcast)
		if err != nil {
			return nil, err
		}
		if row, rowErr := s.auth.messageByID(ctx, messageID); rowErr == nil {
			s.publishChannelMessage(ctx, row.ChannelID, message)
		}
		return message, nil
	case "channelMessage.delete":
		messageID, err := requiredUUID(input, "messageId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		deleted, parent, err := s.auth.DeleteChannelMessage(ctx, user.ID, messageID)
		if err != nil {
			return nil, err
		}
		items, err := s.auth.wireMessages(ctx, []*channelMessageRow{deleted})
		if err != nil {
			return nil, err
		}
		s.publishChannelMessage(ctx, deleted.ChannelID, items[0])
		if parent != nil {
			if parentItems, wireErr := s.auth.wireMessages(ctx, []*channelMessageRow{parent}); wireErr == nil && len(parentItems) > 0 {
				s.publishChannelMessage(ctx, deleted.ChannelID, parentItems[0])
			}
		}
		if ch, chErr := s.auth.channelByID(ctx, deleted.ChannelID); chErr == nil {
			s.publishChannelChanged(ctx, ch.OrganizationID)
		}
		return items[0], nil
	case "channelMessage.react":
		messageID, err := requiredUUID(input, "messageId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		emoji, err := requiredString(input, "emoji")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		reacted, _ := input["reacted"].(bool)
		if err := s.auth.ReactChannelMessage(ctx, user.ID, messageID, emoji, reacted); err != nil {
			return nil, err
		}
		row, rowErr := s.auth.messageByID(ctx, messageID)
		if rowErr == nil {
			if rows, wireErr := s.auth.wireMessages(ctx, []*channelMessageRow{row}); wireErr == nil && len(rows) > 0 {
				s.publishChannelMessage(ctx, row.ChannelID, rows[0])
			}
		}
		return map[string]any{"id": messageID}, nil
	case "channelThread.list":
		return []any{}, nil
	case "channelThread.markRead", "channelThread.markUnread", "channelThread.follow":
		return map[string]any{"ok": true}, nil
	case "channelTask.list":
		return []any{}, nil
	case "channelNotificationPrefs.get":
		return map[string]any{"notify": "all", "showPreview": true, "keywords": []any{}, "pausedUntil": nil, "scheduleEnabled": false, "scheduleDays": []any{0, 1, 2, 3, 4, 5, 6}, "scheduleStartMinute": 480, "scheduleEndMinute": 1320, "timeZone": nil, "dockBounce": "off"}, nil
	case "channelNotificationPrefs.update":
		return map[string]any{"notify": "all", "showPreview": true, "keywords": []any{}, "pausedUntil": nil, "scheduleEnabled": false, "scheduleDays": []any{0, 1, 2, 3, 4, 5, 6}, "scheduleStartMinute": 480, "scheduleEndMinute": 1320, "timeZone": nil, "dockBounce": "off"}, nil
	case "agent.list":
		organizationID := sess.ActiveOrganizationID
		if value, ok := input["organizationId"].(string); ok && value != "" {
			organizationID = value
		}
		return s.auth.ListAgents(ctx, user.ID, organizationID)
	case "agent.get":
		agentID, err := agentIDInput(input)
		if err != nil {
			return nil, err
		}
		return s.agentGetAPI(ctx, user.ID, agentID)
	case "agent.testExecutionTarget":
		return s.testBotExecutionTarget(ctx, user.ID, input)
	case "agent.activity":
		agentID, err := agentIDInput(input)
		if err != nil {
			return nil, err
		}
		cursor, _ := input["cursor"].(string)
		return s.agentActivityAPI(ctx, user.ID, agentID, cursor)
	case "agent.create":
		organizationID, err := requiredUUID(input, "organizationId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		agent, err := s.auth.CreateAgent(ctx, user.ID, organizationID, input)
		if err == nil {
			s.publishAgentsChanged(ctx, organizationID, agent["id"].(string))
		}
		return agent, err
	case "agent.update":
		agentID, err := agentIDInput(input)
		if err != nil {
			return nil, err
		}
		agent, err := s.auth.UpdateAgent(ctx, user.ID, agentID, input)
		if err == nil {
			s.publishAgentsChanged(ctx, agent["organizationId"].(string), agentID)
		}
		return agent, err
	case "agent.pause":
		agentID, err := agentIDInput(input)
		if err != nil {
			return nil, err
		}
		if err := s.auth.setAgentPaused(ctx, user.ID, agentID, true); err != nil {
			return nil, err
		}
		if agent, e := s.auth.GetAgent(ctx, user.ID, agentID); e == nil {
			s.publishAgentsChanged(ctx, agent["organizationId"].(string), agentID)
		}
		return map[string]any{"paused": true}, nil
	case "agent.resume":
		agentID, err := agentIDInput(input)
		if err != nil {
			return nil, err
		}
		if err := s.auth.setAgentPaused(ctx, user.ID, agentID, false); err != nil {
			return nil, err
		}
		if agent, e := s.auth.GetAgent(ctx, user.ID, agentID); e == nil {
			s.publishAgentsChanged(ctx, agent["organizationId"].(string), agentID)
		}
		return map[string]any{"paused": false}, nil
	case "agent.archive":
		agentID, err := agentIDInput(input)
		if err != nil {
			return nil, err
		}
		result, err := s.archiveAgentAPI(ctx, user.ID, agentID)
		if err == nil {
			if agent, e := s.auth.GetAgent(ctx, user.ID, agentID); e == nil {
				s.publishAgentsChanged(ctx, agent["organizationId"].(string), agentID)
			}
		}
		return result, err
	case "agent.openDirectMessage":
		agentID, err := agentIDInput(input)
		if err != nil {
			return nil, err
		}
		return s.auth.ensureDirectMessage(ctx, user.ID, agentID)
	case "agent.interruptTurn":
		agentID, _ := input["agentId"].(string)
		sessionID, _ := input["sessionId"].(string)
		turnID, _ := input["turnId"].(string)
		return s.interruptAgentTurnAPI(ctx, user.ID, agentID, sessionID, turnID)
	case "agent.respondToApproval":
		sessionID, err := requiredUUID(input, "sessionId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		approvalID, _ := input["approvalId"].(string)
		return s.respondAgentSessionApproval(ctx, user.ID, sessionID, approvalID, input["decision"])
	case "agent.listSessions":
		organizationID := sess.ActiveOrganizationID
		if value, ok := input["organizationId"].(string); ok && value != "" {
			organizationID = value
		}
		return s.auth.listAgentSessions(ctx, user.ID, organizationID)
	case "agent.promptSession":
		sessionID, err := requiredUUID(input, "sessionId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		promptID, _ := input["promptId"].(string)
		text, err := requiredString(input, "text")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		var workspaceTarget *botExecutionTarget
		if raw, present := input["executionTarget"]; present {
			workspaceTarget = decodeBotExecutionTarget(raw)
			if workspaceTarget == nil {
				return nil, newTRPCError("BAD_REQUEST", "executionTarget must be an object with machineId and workspaceId", 400)
			}
		}
		if chatSessionID := strings.TrimSpace(inputString(input, "chatSessionId")); chatSessionID != "" {
			return s.promptAgentSessionInThreadDurable(ctx, user.ID, sessionID, promptID, text, workspaceTarget, chatSessionID, nil)
		}
		if _, isCmd := parseBotCommand(text); isCmd {
			return s.handleBotInboundMessageAPI(ctx, user.ID, map[string]any{
				"sessionId":       sessionID,
				"promptId":        promptID,
				"text":            text,
				"executionTarget": input["executionTarget"],
			})
		}
		return s.promptAgentSessionInThreadDurable(ctx, user.ID, sessionID, promptID, text, workspaceTarget, "", nil)
	case "agent.attachHostSession":
		return s.attachHostSessionAPI(ctx, user.ID, input)
	case "agent.listHostSessions":
		return s.listHostSessionsAPI(ctx, user.ID, input)
	case "agent.listHostWorkspaces":
		return s.listHostWorkspacesAPI(ctx, user.ID, input)
	case "agent.hostSessionState":
		return s.hostSessionStateAPI(ctx, user.ID, input)
	case "agent.hostCatalog":
		return s.hostCatalogAPI(ctx, user.ID, input)
	case "agent.hostTurnState":
		return s.hostSessionTurnStateAPI(ctx, user.ID, inputString(input, "turnId"))
	case "agent.inboundMessage":
		return s.handleBotInboundMessageAPI(ctx, user.ID, input)
	case "agent.sessionStream":
		sessionID, err := requiredUUID(input, "sessionId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		return s.issueAgentSessionStreamAccess(ctx, user.ID, sessionID)
	case "agentRoutine.list":
		agentID, err := agentIDInput(input)
		if err != nil {
			return nil, err
		}
		return s.agentRoutinesAPI(ctx, user.ID, agentID)
	case "agentRoutine.update":
		return s.agentRoutineUpdateAPI(ctx, user.ID, input)
	case "agentRoutine.delete":
		return s.agentRoutineDeleteAPI(ctx, user.ID, input)
	case "agentRoutine.runNow":
		return s.agentRoutineRunNowAPI(ctx, user.ID, input)
	case "githubUser.get":
		return s.githubUserGet(ctx, sess)
	case "githubUser.connect":
		return s.githubUserConnect(sess), nil
	case "githubUser.disconnect":
		return s.githubUserDisconnect(ctx, sess)
	case "integration.github.getInstallation":
		return s.githubInstallation(ctx, sess)
	case "integration.github.listInstallations":
		return s.githubInstallations(ctx, sess)
	case "integration.github.listRepositories":
		return s.githubRepositories(ctx, sess)
	case "integration.github.triggerSync":
		return s.triggerGithubSync(ctx, sess)
	case "integration.github.disconnect":
		if _, err := s.githubUserDisconnect(ctx, sess); err != nil {
			return nil, err
		}
		return map[string]any{"success": true}, nil
	case "integration.github.listPullRequests", "integration.github.listOrganizationPullRequests":
		return []any{}, nil
	case "integration.linear.getConnection", "integration.sentry.getConnection", "integration.notion.getConnection", "integration.microsoftTeams.getConnection", "integration.google.getConnection":
		return nil, nil
	case "cloudWorkspace.repositories":
		return []any{}, nil
	case "v2Workspace.trackCreated":
		organizationID, err := requiredUUID(input, "organizationId")
		if err != nil {
			return nil, newTRPCError("BAD_REQUEST", err.Error(), 400)
		}
		member, err := s.auth.IsOrganizationMember(ctx, user.ID, organizationID)
		if err != nil {
			return nil, err
		}
		if !member {
			return nil, newTRPCError("FORBIDDEN", "Not a member of this organization", 403)
		}
		return map[string]any{"ok": true}, nil
	case "voice.transcribe":
		return nil, newTRPCError("PRECONDITION_FAILED", "Dictation is not configured on this server.", 412)
	case "chat.list", "chatHistory.list", "task.list", "page.list":
		return []any{}, nil
	case "cloud.getUsage", "billing.getSubscription", "billing.getUsage":
		return nil, nil
	case "plugins.list", "plugins.installed":
		return []any{}, nil
	case "environment.list":
		return []any{}, nil
	case "environment.create", "environment.update", "cloudWorkspace.create":
		// The upstream SaaS sandbox never runs here. Say where cloud machines
		// live instead of failing with an opaque "not implemented".
		return nil, newTRPCError("PRECONDITION_FAILED", "本地自托管模式不提供上游云沙盒（Environments）。请改用「SSH & 云端机器」接入 Linux 云服务器，或通过 SSH 安装 host-service 作为远程主机。", 412)
	case "integration.list":
		return []any{}, nil
	default:
		if strings.HasPrefix(procedure, "channelMessage.") && strings.HasSuffix(procedure, "thread") {
			return map[string]any{"items": []any{}, "nextCursor": nil}, nil
		}
		return nil, newTRPCError("NOT_IMPLEMENTED", fmt.Sprintf("No procedure found on path %q", procedure), http.StatusNotImplemented)
	}
}
