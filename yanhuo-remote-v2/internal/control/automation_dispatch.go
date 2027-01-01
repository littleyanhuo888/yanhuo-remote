package control

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
)

type automationDispatchCause struct {
	ScheduledFor sql.NullInt64
	TriggerID    sql.NullString
	EventID      sql.NullString
	ResourceKey  sql.NullString
}

type automationDispatchOutcome struct {
	Status    string
	RunID     string
	Error     string
	ErrorCode sql.NullString
}

// automationAdmissionRejection is deliberately not a dispatch failure: the
// caller can defer the cause (schedule/webhook) or surface a 429 (runNow)
// without writing a misleading failed run row for work that never started.
type automationAdmissionRejection struct {
	reason    string
	errorCode string
}

func (e *automationAdmissionRejection) Error() string { return e.reason }

// Automation dispatch admission uses automation-specific equivalents of the
// bot resource contract. The bot variables remain fallbacks because operators
// already use them as the control-plane-wide burst budget:
//
//	YH_AUTOMATION_MAX_CONCURRENT_DISPATCHES_PER_ORG
//	  default YH_BOT_MAX_CONCURRENT_TURNS_PER_ORG, then 8 (0 = unlimited)
//	YH_AUTOMATION_RUN_NOW_RATE_PER_MINUTE
//	  default YH_BOT_PROMPT_RATE_PER_MINUTE, then 60 (0 = unlimited)
//
// "Concurrent" means control-plane dispatch operations still in status
// dispatching. Upstream automation_runs intentionally uses dispatched as the
// terminal success state (acceptance, not agent completion), so it cannot be
// used as an execution-lifetime gauge. The runNow rate limit is the hard
// control on expensive host-session creation bursts.
type automationResourcePolicy struct {
	MaxConcurrentDispatchesPerOrg int
	RunNowRatePerMinute           int
}

func loadAutomationResourcePolicy() automationResourcePolicy {
	defaultConcurrent := envPositiveInt("YH_BOT_MAX_CONCURRENT_TURNS_PER_ORG", 8)
	defaultRate := envPositiveInt("YH_BOT_PROMPT_RATE_PER_MINUTE", 60)
	return automationResourcePolicy{
		MaxConcurrentDispatchesPerOrg: envPositiveInt("YH_AUTOMATION_MAX_CONCURRENT_DISPATCHES_PER_ORG", defaultConcurrent),
		RunNowRatePerMinute:           envPositiveInt("YH_AUTOMATION_RUN_NOW_RATE_PER_MINUTE", defaultRate),
	}
}

func automationCauseIsRunNow(cause automationDispatchCause) bool {
	return !cause.TriggerID.Valid && !cause.EventID.Valid
}

func checkAutomationResourceAdmissionTx(ctx context.Context, tx *sql.Tx, organizationID string, cause automationDispatchCause, now int64) *automationAdmissionRejection {
	if organizationID == "" {
		return nil
	}
	policy := loadAutomationResourcePolicy()
	if policy.MaxConcurrentDispatchesPerOrg > 0 {
		var dispatching int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM automation_runs WHERE organization_id=? AND status='dispatching'`, organizationID).Scan(&dispatching); err != nil {
			return &automationAdmissionRejection{reason: "automation resource policy read failed: " + err.Error(), errorCode: "resource_policy_read_failed"}
		}
		if dispatching >= policy.MaxConcurrentDispatchesPerOrg {
			return &automationAdmissionRejection{reason: "org concurrent automation dispatch limit reached", errorCode: "automation_dispatch_concurrency_exceeded"}
		}
	}
	if automationCauseIsRunNow(cause) && policy.RunNowRatePerMinute > 0 {
		var recent int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM automation_runs WHERE organization_id=? AND trigger_id IS NULL AND event_id IS NULL AND created_at>=?`, organizationID, now-60_000).Scan(&recent); err != nil {
			return &automationAdmissionRejection{reason: "automation resource policy read failed: " + err.Error(), errorCode: "resource_policy_read_failed"}
		}
		if recent >= policy.RunNowRatePerMinute {
			return &automationAdmissionRejection{reason: "org automation runNow rate limit reached", errorCode: "automation_runnow_rate_exceeded"}
		}
	}
	return nil
}

type automationHostCandidate struct {
	MachineID string
	UpdatedAt int64
}

func automationMinuteBucket(ms int64) int64 {
	return ms - ms%60000
}

func nullableStringSQLValue(value sql.NullString) any {
	if !value.Valid {
		return nil
	}
	return value.String
}

func (s *Server) insertAutomationRun(ctx context.Context, automation *automationRow, cause automationDispatchCause, hostID sql.NullString, status, errorText string, errorCode sql.NullString) (string, bool, error) {
	return s.insertAutomationRunWithAdmission(ctx, automation, cause, hostID, status, errorText, errorCode, false)
}

// insertAutomationRunWithAdmission writes the run row and, for rows that are
// about to perform host work, enforces org dispatch admission in the same
// transaction. The SQLite handle is single-connection, so the transaction is
// the check-and-insert serialization point; concurrent dispatchers cannot
// over-admit between the COUNT and INSERT.
func (s *Server) insertAutomationRunWithAdmission(ctx context.Context, automation *automationRow, cause automationDispatchCause, hostID sql.NullString, status, errorText string, errorCode sql.NullString, enforceAdmission bool) (string, bool, error) {
	now := nowMillis()
	tx, err := s.auth.db.BeginTx(ctx, nil)
	if err != nil {
		return "", false, err
	}
	defer tx.Rollback()
	if cause.ResourceKey.Valid {
		// Resource keys serialize work on one external object across the whole
		// organization. A live lock wins for 24h; beyond that the owning run is
		// presumed dead and is closed before this run takes the lock.
		var activeID string
		var activeCreated int64
		err := tx.QueryRowContext(ctx, `SELECT id,created_at FROM automation_runs WHERE organization_id=? AND resource_key=? AND status IN ('dispatching','dispatched') ORDER BY created_at DESC,id DESC LIMIT 1`, automation.OrganizationID, cause.ResourceKey.String).Scan(&activeID, &activeCreated)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return "", false, err
		}
		if err == nil {
			if now-activeCreated <= 24*60*60*1000 {
				return "", true, nil
			}
			if _, err := tx.ExecContext(ctx, `UPDATE automation_runs SET status='dispatch_failed',error=?,error_code='resource_lock_stale',updated_at=? WHERE id=?`, "superseded by a newer run for the same resource", now, activeID); err != nil {
				return "", false, err
			}
		}
	}
	if enforceAdmission {
		if rejection := checkAutomationResourceAdmissionTx(ctx, tx, automation.OrganizationID, cause, now); rejection != nil {
			return "", false, rejection
		}
	}
	id := uuid.NewString()
	_, err = tx.ExecContext(ctx, `INSERT INTO automation_runs(
		id,organization_id,automation_id,title,trigger_id,event_id,scheduled_for,resource_key,host_id,
		v2_workspace_id,cloud_workspace_id,status,error,error_code,created_at,updated_at
	) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		id, automation.OrganizationID, automation.ID, automation.Name,
		nullableStringSQLValue(cause.TriggerID), nullableStringSQLValue(cause.EventID), nullableInt64Value(cause.ScheduledFor), nullableStringSQLValue(cause.ResourceKey), nullableStringSQLValue(hostID),
		nullableStringSQLValue(automation.V2WorkspaceID), nullableStringSQLValue(automation.CloudWorkspaceID), status, nullableNonEmptyString(errorText), nullableStringSQLValue(errorCode), now, now,
	)
	if err != nil {
		if isSQLiteSequenceConflict(err) {
			return "", true, nil
		}
		return "", false, err
	}
	if err := tx.Commit(); err != nil {
		return "", false, err
	}
	return id, false, nil
}

func nullableNonEmptyString(value string) any {
	if value == "" {
		return nil
	}
	return value
}

func automationDescribeDispatchError(err error) string {
	if err == nil {
		return "dispatch: unknown error"
	}
	return "dispatch: " + err.Error()
}

func (s *Server) updateAutomationRunFailure(ctx context.Context, runID, message string, errorCode sql.NullString) {
	now := nowMillis()
	// Detach with a bounded budget: the caller context (HTTP request or
	// scheduler run) may already be cancelled, but the terminal write is the
	// only thing keeping the row out of the permanently-dispatching wedge
	// that would wedge org admission. The stale reaper is the backstop for
	// hard crashes; this covers the far more common cancellation path.
	writeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	_, _ = s.auth.db.ExecContext(writeCtx, `UPDATE automation_runs SET status='dispatch_failed',error=?,error_code=?,updated_at=? WHERE id=?`, message, nullableStringSQLValue(errorCode), now, runID)
}

func (s *Server) automationHostCandidates(ctx context.Context, automation *automationRow) ([]automationHostCandidate, error) {
	if automation.TargetHostID.Valid {
		var machineID string
		var updated int64
		err := s.auth.db.QueryRowContext(ctx, `SELECT machine_id,updated_at FROM hosts WHERE organization_id=? AND machine_id=?`, automation.OrganizationID, automation.TargetHostID.String).Scan(&machineID, &updated)
		if errors.Is(err, sql.ErrNoRows) {
			return []automationHostCandidate{}, nil
		}
		if err != nil {
			return nil, err
		}
		return []automationHostCandidate{{MachineID: machineID, UpdatedAt: updated}}, nil
	}
	rows, err := s.auth.db.QueryContext(ctx, `SELECT h.machine_id,h.updated_at FROM hosts h JOIN user_hosts uh ON uh.organization_id=h.organization_id AND uh.host_id=h.machine_id WHERE h.organization_id=? AND uh.user_id=? ORDER BY h.updated_at`, automation.OrganizationID, automation.OwnerUserID)
	if err != nil {
		return nil, err
	}
	out := []automationHostCandidate{}
	for rows.Next() {
		var row automationHostCandidate
		if scanErr := rows.Scan(&row.MachineID, &row.UpdatedAt); scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		out = append(out, row)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	return out, rows.Err()
}

func (s *Server) automationHostOnline(machineID, organizationID string) bool {
	if s == nil || s.relay == nil {
		return false
	}
	key := organizationID + ":" + machineID
	s.relay.mu.Lock()
	host := s.relay.hosts[key]
	s.relay.mu.Unlock()
	return host != nil && host.lifecycle() == relayStageActive
}

func (s *Server) pickAutomationOnlineHost(candidates []automationHostCandidate, organizationID string) *automationHostCandidate {
	for i := range candidates {
		if s.automationHostOnline(candidates[i].MachineID, organizationID) {
			return &candidates[i]
		}
	}
	return nil
}

type automationHostWorkspaceCreateResult struct {
	Workspace struct {
		ID        string `json:"id"`
		ProjectID string `json:"projectId"`
		Name      string `json:"name"`
		Branch    string `json:"branch"`
	} `json:"workspace"`
	AlreadyExists bool `json:"alreadyExists"`
}

type automationAgentsRunResult struct {
	Kind          string `json:"kind"`
	SessionID     string `json:"sessionId"`
	Label         string `json:"label"`
	ChatSessionID string `json:"chatSessionId"`
}

type automationSessionsCreateResult struct {
	Kind       string `json:"kind"`
	SessionID  string `json:"sessionId"`
	TerminalID string `json:"terminalId"`
	Label      string `json:"label"`
}

// automationAgentRunResult is the transport-independent shape used by the
// upstream dispatcher: for a chat, SessionID is the chat session id and
// TerminalID is its terminal binding; for a terminal run SessionID and
// TerminalID are the same terminal id.
type automationAgentRunResult struct {
	Kind       string
	SessionID  string
	TerminalID string
	Label      string
}

type automationPreviousRunSession struct {
	TerminalSessionID string
	ChatSessionID     string
}

var automationNonBranchCharacter = regexp.MustCompile(`[^a-z0-9._/-]+`)

func automationBranchSlug(name string) string {
	slug := strings.ToLower(strings.TrimSpace(name))
	slug = automationNonBranchCharacter.ReplaceAllString(slug, "-")
	slug = strings.Trim(slug, "-./")
	if len(slug) > 30 {
		slug = strings.Trim(slug[:30], "-./")
	}
	if slug == "" {
		return "automation"
	}
	return slug
}

func automationBoundedString(value string, maxChars int) string {
	if len(value) <= maxChars {
		return value
	}
	return value[:maxChars]
}

func automationRunPrompt(automation *automationRow, cause automationDispatchCause, eventPayload any) string {
	payloadTruncated := false
	if cause.EventID.Valid && eventPayload != nil {
		if serialized, err := json.Marshal(eventPayload); err == nil && len(serialized) > 24000 {
			eventPayload = string(serialized[:24000]) + "…"
			payloadTruncated = true
		}
	}
	var triggerContext map[string]any
	if cause.EventID.Valid {
		triggerContext = map[string]any{"webhookPayload": eventPayload}
	} else {
		var scheduledFor any
		if cause.ScheduledFor.Valid {
			scheduledFor = isoTime(cause.ScheduledFor.Int64).Format("2006-01-02T15:04:05.000Z")
		}
		triggerContext = map[string]any{"schedule": map[string]any{"scheduledFor": scheduledFor}}
	}
	info := map[string]any{
		"automationId":   automation.ID,
		"triggerId":      nullSQLString(cause.TriggerID),
		"triggerContext": triggerContext,
	}
	if payloadTruncated {
		info["payloadTruncated"] = true
	}
	encoded, _ := json.MarshalIndent(info, "", "  ")
	return "<automation_trigger_info>\n" + string(encoded) + "\n</automation_trigger_info>\n" +
		"<timestamp>" + time.Now().UTC().Format("Mon, 02 Jan 2006 15:04:05 GMT") + "</timestamp>\n\n" + automation.Prompt
}

func (s *Server) createAutomationWorkspaceOnHost(ctx context.Context, client *hostAgentClient, automation *automationRow, runID string) (string, error) {
	workspaceName := automationBoundedString(automation.Name, 100)
	if !automation.V2ProjectID.Valid {
		input := map[string]any{"name": workspaceName}
		if len(automation.Tags) > 0 {
			input["tags"] = automation.Tags
		}
		var result automationHostWorkspaceCreateResult
		if err := client.callTRPC(ctx, "", "workspaces.createSession", input, &result); err != nil {
			return "", err
		}
		if result.Workspace.ID == "" {
			return "", errors.New("host did not return a workspace id")
		}
		return result.Workspace.ID, nil
	}
	timestamp := time.Now().UTC().Format("2006-01-02-15-04-05")
	branch := automationBranchSlug(automation.Name) + "-" + timestamp
	if len(branch) > 60 {
		branch = branch[:60]
	}
	input := map[string]any{"projectId": automation.V2ProjectID.String, "name": workspaceName, "branch": branch}
	if len(automation.Tags) > 0 {
		input["tags"] = automation.Tags
	}
	var result automationHostWorkspaceCreateResult
	if err := client.callTRPC(ctx, "", "workspaces.create", input, &result); err != nil {
		return "", err
	}
	if result.Workspace.ID == "" {
		return "", errors.New("host did not return a workspace id")
	}
	return result.Workspace.ID, nil
}

func classifyAutomationDispatchError(err error) sql.NullString {
	message := strings.ToLower(err.Error())
	var rpcErr *hostRPCError
	if errors.As(err, &rpcErr) {
		if strings.Contains(message, "workspace") && (rpcErr.Status == 404 || strings.Contains(message, "not_found")) {
			return sql.NullString{String: "workspace_not_found", Valid: true}
		}
		if strings.Contains(message, "agent") && (rpcErr.Status == 404 || strings.Contains(message, "not_found")) {
			return sql.NullString{String: "agent_not_found", Valid: true}
		}
	}
	return sql.NullString{}
}

func (s *Server) previousAutomationRunSession(ctx context.Context, automation *automationRow) automationPreviousRunSession {
	if !automation.ContinueAgentSession || !automation.V2WorkspaceID.Valid {
		return automationPreviousRunSession{}
	}
	var terminal, chat sql.NullString
	err := s.auth.db.QueryRowContext(ctx, `SELECT terminal_session_id,chat_session_id FROM automation_runs WHERE automation_id=? AND v2_workspace_id=? AND terminal_session_id IS NOT NULL AND status='dispatched' AND session_kind IN ('terminal','chat') ORDER BY created_at DESC,id DESC LIMIT 1`, automation.ID, automation.V2WorkspaceID.String).Scan(&terminal, &chat)
	if err != nil || !terminal.Valid {
		return automationPreviousRunSession{}
	}
	previous := automationPreviousRunSession{TerminalSessionID: terminal.String}
	if chat.Valid {
		previous.ChatSessionID = chat.String
	}
	return previous
}

func isMissingAutomationHostProcedure(err error, procedure string) bool {
	var rpcErr *hostRPCError
	if !errors.As(err, &rpcErr) {
		return false
	}
	message := strings.ToLower(rpcErr.Message)
	procedure = strings.ToLower(procedure)
	return strings.Contains(message, procedure) && (strings.Contains(message, "not_found") || strings.Contains(message, "not found") || strings.Contains(message, "unknown procedure") || strings.Contains(message, "no procedure"))
}

func automationChatEnabled(ctx context.Context, auth *AuthStore, userID string) bool {
	settings, err := auth.UserSettings(ctx, userID)
	if err != nil {
		return true
	}
	enabled, ok := settings["experimentalChat"].(bool)
	return !ok || enabled
}

func automationRunFromAgentsOutput(output automationAgentsRunResult) automationAgentRunResult {
	if output.ChatSessionID != "" {
		return automationAgentRunResult{Kind: "chat", SessionID: output.ChatSessionID, TerminalID: output.SessionID, Label: output.Label}
	}
	return automationAgentRunResult{Kind: "terminal", SessionID: output.SessionID, TerminalID: output.SessionID, Label: output.Label}
}

func runAutomationAgentWithAgentsRun(ctx context.Context, client *hostAgentClient, workspaceID, agent, prompt, surface string, previous automationPreviousRunSession) (automationAgentRunResult, error) {
	input := map[string]any{"workspaceId": workspaceID, "agent": agent, "prompt": prompt}
	if previous.TerminalSessionID != "" && (surface == "chat" || previous.ChatSessionID == "") {
		input["continueTerminalId"] = previous.TerminalSessionID
	}
	if surface != "" {
		input["surface"] = surface
	}
	var output automationAgentsRunResult
	if err := client.callTRPC(ctx, "", "agents.run", input, &output); err != nil {
		return automationAgentRunResult{}, err
	}
	return automationRunFromAgentsOutput(output), nil
}

func launchAutomationAgentSession(ctx context.Context, client *hostAgentClient, workspaceID, agent, prompt string, chat bool, previous automationPreviousRunSession) (automationAgentRunResult, error) {
	if !chat {
		return runAutomationAgentWithAgentsRun(ctx, client, workspaceID, agent, prompt, "", previous)
	}
	var capabilities struct {
		Supported bool `json:"supported"`
	}
	err := client.callTRPC(ctx, "", "sessions.capabilities", map[string]any{"agent": agent}, &capabilities)
	if err != nil {
		if !isMissingAutomationHostProcedure(err, "sessions.capabilities") {
			return automationAgentRunResult{}, err
		}
		return runAutomationAgentWithAgentsRun(ctx, client, workspaceID, agent, prompt, "chat", previous)
	}
	if !capabilities.Supported {
		return runAutomationAgentWithAgentsRun(ctx, client, workspaceID, agent, prompt, "", previous)
	}
	// A run recorded before chat launches had kind names only carries a
	// terminal id. agents.run is the host procedure that can continue that
	// terminal-backed session.
	if previous.ChatSessionID == "" && previous.TerminalSessionID != "" {
		return runAutomationAgentWithAgentsRun(ctx, client, workspaceID, agent, prompt, "chat", previous)
	}
	input := map[string]any{"workspaceId": workspaceID, "agent": agent, "prompt": prompt}
	if previous.ChatSessionID != "" {
		input["continueSessionId"] = previous.ChatSessionID
	}
	var created automationSessionsCreateResult
	if err := client.callTRPC(ctx, "", "sessions.create", input, &created); err != nil {
		if !isMissingAutomationHostProcedure(err, "sessions.create") {
			return automationAgentRunResult{}, err
		}
		return runAutomationAgentWithAgentsRun(ctx, client, workspaceID, agent, prompt, "chat", previous)
	}
	return automationAgentRunResult{Kind: "chat", SessionID: created.SessionID, TerminalID: created.TerminalID, Label: created.Label}, nil
}

func (s *Server) dispatchAutomation(ctx context.Context, automation *automationRow, cause automationDispatchCause, eventPayload any) automationDispatchOutcome {
	if s.Draining() {
		return automationDispatchOutcome{
			Status:    "admission_deferred",
			Error:     "server is draining; new automation runs are not accepted",
			ErrorCode: sql.NullString{String: "server_draining", Valid: true},
		}
	}
	if strings.TrimSpace(automation.Prompt) == "" {
		runID, conflict, err := s.insertAutomationRun(ctx, automation, cause, automation.TargetHostID, "dispatch_failed", "automation has no instructions", sql.NullString{String: "no_instructions", Valid: true})
		if conflict {
			return automationDispatchOutcome{Status: "conflict"}
		}
		if err != nil {
			return automationDispatchOutcome{Status: "dispatch_failed", Error: err.Error()}
		}
		return automationDispatchOutcome{Status: "dispatch_failed", RunID: runID, Error: "automation has no instructions", ErrorCode: sql.NullString{String: "no_instructions", Valid: true}}
	}

	if automation.TargetHostID.Valid && automation.TargetHostID.String == automationCloudHostID {
		message := "cloud sandbox execution is not available on this self-hosted control plane"
		runID, conflict, err := s.insertAutomationRun(ctx, automation, cause, automation.TargetHostID, "dispatch_failed", message, sql.NullString{String: "cloud_not_ready", Valid: true})
		if conflict {
			return automationDispatchOutcome{Status: "conflict"}
		}
		if err != nil {
			return automationDispatchOutcome{Status: "dispatch_failed", Error: err.Error()}
		}
		return automationDispatchOutcome{Status: "dispatch_failed", RunID: runID, Error: message, ErrorCode: sql.NullString{String: "cloud_not_ready", Valid: true}}
	}

	candidates, err := s.automationHostCandidates(ctx, automation)
	if err != nil {
		return automationDispatchOutcome{Status: "dispatch_failed", Error: err.Error()}
	}
	if len(candidates) == 0 {
		message := "no host available"
		runID, conflict, insertErr := s.insertAutomationRun(ctx, automation, cause, sql.NullString{}, "skipped_offline", message, sql.NullString{String: "host_offline", Valid: true})
		if conflict {
			return automationDispatchOutcome{Status: "conflict"}
		}
		if insertErr != nil {
			return automationDispatchOutcome{Status: "dispatch_failed", Error: insertErr.Error()}
		}
		return automationDispatchOutcome{Status: "skipped_offline", RunID: runID, Error: message, ErrorCode: sql.NullString{String: "host_offline", Valid: true}}
	}
	host := s.pickAutomationOnlineHost(candidates, automation.OrganizationID)
	if host == nil {
		message := "target host offline"
		hostID := sql.NullString{String: candidates[0].MachineID, Valid: true}
		runID, conflict, insertErr := s.insertAutomationRun(ctx, automation, cause, hostID, "skipped_offline", message, sql.NullString{String: "host_offline", Valid: true})
		if conflict {
			return automationDispatchOutcome{Status: "conflict"}
		}
		if insertErr != nil {
			return automationDispatchOutcome{Status: "dispatch_failed", Error: insertErr.Error()}
		}
		return automationDispatchOutcome{Status: "skipped_offline", RunID: runID, Error: message, ErrorCode: sql.NullString{String: "host_offline", Valid: true}}
	}

	hostID := sql.NullString{String: host.MachineID, Valid: true}
	runID, conflict, err := s.insertAutomationRunWithAdmission(ctx, automation, cause, hostID, "dispatching", "", sql.NullString{}, true)
	if conflict {
		return automationDispatchOutcome{Status: "conflict"}
	}
	if err != nil {
		var rejection *automationAdmissionRejection
		if errors.As(err, &rejection) {
			return automationDispatchOutcome{
				Status:    "admission_deferred",
				Error:     rejection.Error(),
				ErrorCode: sql.NullString{String: rejection.errorCode, Valid: true},
			}
		}
		return automationDispatchOutcome{Status: "dispatch_failed", Error: err.Error()}
	}

	client := s.newHostAgentClient(automation.OrganizationID, host.MachineID, automation.OwnerUserID)
	stalePin := ""
	if automation.V2WorkspaceID.Valid {
		stalePin = automation.V2WorkspaceID.String
	}
	workspaceID := stalePin
	createFreshWorkspace := func() (string, error) {
		createdID, createErr := s.createAutomationWorkspaceOnHost(ctx, client, automation, runID)
		if createErr != nil {
			return "", createErr
		}
		_, _ = s.auth.db.ExecContext(ctx, `UPDATE automation_runs SET v2_workspace_id=?,updated_at=? WHERE id=?`, createdID, nowMillis(), runID)
		if automation.ReuseWorkspace {
			// The pin is first-write-wins: concurrent runs must not steal a pin
			// another run has just created.
			_, _ = s.auth.db.ExecContext(ctx, `UPDATE automations SET v2_workspace_id=?,target_host_id=?,updated_at=? WHERE id=? AND organization_id=? AND reuse_workspace=1 AND v2_workspace_id IS NULL`, createdID, host.MachineID, nowMillis(), automation.ID, automation.OrganizationID)
			automation.V2WorkspaceID = sql.NullString{String: createdID, Valid: true}
			automation.TargetHostID = hostID
		}
		return createdID, nil
	}
	if workspaceID == "" {
		workspaceID, err = createFreshWorkspace()
		if err != nil {
			code := classifyAutomationDispatchError(err)
			message := automationDescribeDispatchError(err)
			s.updateAutomationRunFailure(ctx, runID, message, code)
			return automationDispatchOutcome{Status: "dispatch_failed", RunID: runID, Error: message, ErrorCode: code}
		}
	}

	prompt := automationRunPrompt(automation, cause, eventPayload)
	previous := s.previousAutomationRunSession(ctx, automation)
	chat := automationChatEnabled(ctx, s.auth, automation.OwnerUserID)
	runAgent := func(targetWorkspaceID string) (automationAgentRunResult, error) {
		targetPrevious := automationPreviousRunSession{}
		if automation.V2WorkspaceID.Valid && targetWorkspaceID == automation.V2WorkspaceID.String {
			targetPrevious = previous
		}
		return launchAutomationAgentSession(ctx, client, targetWorkspaceID, automation.Agent, prompt, chat, targetPrevious)
	}
	launched, launchErr := runAgent(workspaceID)
	if launchErr != nil {
		// Recover a stale reuseWorkspace pin only for the precise host failure
		// upstream defines: a 404 whose text names the pinned workspace id.
		var rpcErr *hostRPCError
		pinGone := stalePin != "" && workspaceID == stalePin && errors.As(launchErr, &rpcErr) && rpcErr.Status == 404 && strings.Contains(rpcErr.Message, stalePin)
		if pinGone {
			_, _ = s.auth.db.ExecContext(ctx, `UPDATE automations SET v2_workspace_id=NULL,updated_at=? WHERE id=? AND organization_id=? AND v2_workspace_id=?`, nowMillis(), automation.ID, automation.OrganizationID, stalePin)
			automation.V2WorkspaceID = sql.NullString{}
			createdID, createErr := createFreshWorkspace()
			if createErr != nil {
				launchErr = createErr
			} else {
				workspaceID = createdID
				launched, launchErr = runAgent(workspaceID)
			}
		}
	}
	if launchErr != nil {
		code := classifyAutomationDispatchError(launchErr)
		message := automationDescribeDispatchError(launchErr)
		s.updateAutomationRunFailure(ctx, runID, message, code)
		return automationDispatchOutcome{Status: "dispatch_failed", RunID: runID, Error: message, ErrorCode: code}
	}
	if launched.SessionID == "" || (launched.Kind == "chat" && launched.TerminalID == "") {
		err := errors.New("host did not return an agent session id")
		message := automationDescribeDispatchError(err)
		s.updateAutomationRunFailure(ctx, runID, message, sql.NullString{})
		return automationDispatchOutcome{Status: "dispatch_failed", RunID: runID, Error: message}
	}
	if launched.Kind == "chat" {
		// Opening a desktop tab is a convenience only. Headless hosts and older
		// hosts may not implement panes.newTab; the launched session still counts.
		_ = client.callTRPC(ctx, "", "panes.newTab", map[string]any{"workspaceId": workspaceID, "sessionId": launched.SessionID}, nil)
	}
	terminalID := launched.TerminalID
	if terminalID == "" {
		terminalID = launched.SessionID
	}
	chatSessionID := ""
	if launched.Kind == "chat" {
		chatSessionID = launched.SessionID
	}
	now := nowMillis()
	writeCtx, writeCancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer writeCancel()
	_, err = s.auth.db.ExecContext(writeCtx, `UPDATE automation_runs SET status='dispatched',error=NULL,error_code=NULL,dispatched_at=?,session_kind=?,chat_session_id=?,terminal_session_id=?,updated_at=? WHERE id=? AND status='dispatching'`, now, launched.Kind, nullableNonEmptyString(chatSessionID), terminalID, now, runID)
	if err != nil {
		return automationDispatchOutcome{Status: "dispatch_failed", RunID: runID, Error: err.Error()}
	}
	return automationDispatchOutcome{Status: "dispatched", RunID: runID}
}

func automationRunNowAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	id, err := automationRequiredUUID(input, "id")
	if err != nil {
		return nil, err
	}
	automation, err := s.automationForOwner(ctx, user.ID, organizationID, id)
	if err != nil {
		return nil, err
	}
	if automation.ArchivedAt.Valid {
		return nil, newTRPCError("PRECONDITION_FAILED", "This automation is archived. Restore it first.", 412)
	}
	if strings.TrimSpace(automation.Prompt) == "" {
		return nil, newTRPCError("PRECONDITION_FAILED", "Automation has no instructions", 412)
	}
	// runNow deliberately does not advance or reuse the scheduler's minute
	// bucket upstream: it is an extra manual run at its own timestamp. Scheduled
	// dispatches still bucket to a minute, which is where the dedupe index does
	// its work.
	now := nowMillis()
	outcome := s.dispatchAutomation(ctx, automation, automationDispatchCause{ScheduledFor: sql.NullInt64{Int64: now, Valid: true}}, nil)
	switch outcome.Status {
	case "conflict":
		return nil, newTRPCError("CONFLICT", "A run for this automation is already in progress.", 409)
	case "admission_deferred":
		if outcome.ErrorCode.Valid && outcome.ErrorCode.String == "server_draining" {
			return nil, newTRPCErrorWithData("SERVICE_UNAVAILABLE", outcome.Error, 503, map[string]any{"automationErrorCode": nullSQLString(outcome.ErrorCode)})
		}
		return nil, newTRPCErrorWithData("TOO_MANY_REQUESTS", outcome.Error, 429, map[string]any{"automationErrorCode": nullSQLString(outcome.ErrorCode)})
	case "dispatch_failed":
		return nil, newTRPCErrorWithData("INTERNAL_SERVER_ERROR", outcome.Error, 500, map[string]any{"automationErrorCode": nullSQLString(outcome.ErrorCode)})
	case "skipped_offline":
		return nil, newTRPCErrorWithData("PRECONDITION_FAILED", outcome.Error, 412, map[string]any{"automationErrorCode": nullSQLString(outcome.ErrorCode)})
	default:
		return map[string]any{"automationId": automation.ID, "runId": outcome.RunID}, nil
	}
}


func automationDispatchStaleMs() int64 { return envMilliseconds("YH_AUTOMATION_DISPATCH_STALE_MS", 900000) }

// reapStaleAutomationDispatches returns rows stuck in 'dispatching' beyond
// the staleness window to a terminal state. 'dispatching' rows count against
// org admission, so a crash-stranded row would otherwise permanently consume
// concurrency budget — eight of them disable automation for the org forever.
// The window is generous (15 minutes) because dispatch involves host RPCs
// that can legitimately take minutes on slow machines; a live dispatch never
// approaches it.
func (s *Server) reapStaleAutomationDispatches(ctx context.Context, now time.Time) error {
	cutoff := now.UnixMilli() - automationDispatchStaleMs()
	res, err := s.auth.db.ExecContext(ctx, `UPDATE automation_runs SET status='dispatch_failed',error=?,error_code='dispatch_stale_reaped',updated_at=? WHERE status='dispatching' AND updated_at<?`, "dispatch did not complete before the server restarted or stalled; reaped as stale", now.UnixMilli(), cutoff)
	if err != nil {
		return err
	}
	if affected, err := res.RowsAffected(); err == nil && affected > 0 {
		logRequest("automation: reaped %d stale dispatching run(s)", affected)
	}
	return nil
}

func (s *Server) fireDueAutomationSchedules(ctx context.Context, now time.Time) error {
	if s.Draining() {
		// Leave next_run_at in the past. A draining server must not mint work,
		// and after restart the scheduler can still observe the missed occurrence.
		return nil
	}
	nowMS := now.UnixMilli()
	rows, err := s.auth.db.QueryContext(ctx, `SELECT t.id,t.automation_id,t.config,t.next_run_at FROM automation_triggers t JOIN automations a ON a.id=t.automation_id AND a.organization_id=t.organization_id WHERE t.kind='schedule' AND t.next_run_at IS NOT NULL AND t.next_run_at<=? AND a.enabled=1 AND a.archived_at IS NULL ORDER BY t.next_run_at LIMIT 50`, nowMS)
	if err != nil {
		return err
	}
	type dueTrigger struct {
		id           string
		automationID string
		config       map[string]any
		scheduledFor int64
	}
	due := []dueTrigger{}
	for rows.Next() {
		var row dueTrigger
		var rawConfig string
		var next sql.NullInt64
		if scanErr := rows.Scan(&row.id, &row.automationID, &rawConfig, &next); scanErr != nil {
			rows.Close()
			return scanErr
		}
		if !next.Valid {
			continue
		}
		row.scheduledFor = next.Int64
		row.config = map[string]any{}
		if err := json.Unmarshal([]byte(rawConfig), &row.config); err == nil {
			due = append(due, row)
		}
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, trigger := range due {
		automation, err := scanAutomationRow(s.auth.db.QueryRowContext(ctx, `SELECT `+automationColumns+` FROM automations WHERE id=?`, trigger.automationID))
		if err != nil || automation == nil {
			continue
		}
		cause := automationDispatchCause{
			ScheduledFor: sql.NullInt64{Int64: automationMinuteBucket(trigger.scheduledFor), Valid: true},
			TriggerID:    sql.NullString{String: trigger.id, Valid: true},
		}
		outcome := s.dispatchAutomation(ctx, automation, cause, nil)
		if outcome.Status == "admission_deferred" {
			// Resource admission is a deferral, not a missed firing. Keep the
			// occurrence due so the next scheduler tick retries it instead of
			// silently skipping user work.
			continue
		}
		next, nextErr := automationNextOccurrenceAfter(automationConfigString(trigger.config, "rrule"), mustParseAutomationTime(automationConfigString(trigger.config, "dtstart")), automationConfigString(trigger.config, "timezone"), now)
		var nextValue any
		if nextErr == nil && next != nil {
			nextValue = next.UnixMilli()
		}
		_, _ = s.auth.db.ExecContext(ctx, `UPDATE automation_triggers SET next_run_at=?,updated_at=? WHERE id=?`, nextValue, nowMillis(), trigger.id)
	}
	return nil
}

func (s *Server) StartAutomationScheduler(ctx context.Context) {
	if s.mode == ModeCloud {
		// A public cloud relay must never execute or persist prompt-bearing
		// automation/routine work. Keep reads degrading as empty lists instead.
		return
	}
	ticker := time.NewTicker(15 * time.Second)
	go func() {
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				runCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
				_ = s.reapStaleAutomationDispatches(runCtx, now)
				_ = s.recoverPendingAutomationEvents(runCtx, now)
				_ = s.fireDueAutomationSchedules(runCtx, now)
				_, _ = s.fireDueAgentRoutines(runCtx, now)
				cancel()
			}
		}
	}()
}

func automationDispatchErrorString(outcome automationDispatchOutcome) string {
	if outcome.Error != "" {
		return outcome.Error
	}
	return fmt.Sprintf("automation dispatch ended with status %s", outcome.Status)
}
