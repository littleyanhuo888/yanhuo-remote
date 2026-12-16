package control

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"yanhuo-remote-v2/internal/supervisor"
)

type agentRow struct {
	ID              string
	OrganizationID  string
	Name            string
	Description     *string
	Avatar          map[string]any
	Instructions    *string
	MainSessionID   *string
	PausedAt        *int64
	CreatedByUserID *string
	ArchivedAt      *int64
	CreatedAt       int64
	UpdatedAt       int64
}

type agentSessionRow struct {
	ID             string
	OrganizationID string
	AgentID        string
	Kind           string
	ChannelID      *string
	UserID         *string
	CreatedAt      int64
	LastActivityAt int64
}

func defaultDevAvatar() map[string]any {
	return map[string]any{"shape": "block", "eyes": "ovals", "color": "#7aa7ff", "icon": "sparkles"}
}

func scanAgent(scanner interface{ Scan(...any) error }) (*agentRow, error) {
	var row agentRow
	var description, instructions, mainSession, createdBy sql.NullString
	var paused, archived sql.NullInt64
	var avatar string
	if err := scanner.Scan(&row.ID, &row.OrganizationID, &row.Name, &description, &avatar, &instructions, &mainSession, &paused, &createdBy, &archived, &row.CreatedAt, &row.UpdatedAt); err != nil {
		return nil, err
	}
	row.Description = nullString(description)
	row.Instructions = nullString(instructions)
	row.MainSessionID = nullString(mainSession)
	row.CreatedByUserID = nullString(createdBy)
	row.PausedAt = nullInt(paused)
	row.ArchivedAt = nullInt(archived)
	row.Avatar = defaultDevAvatar()
	_ = json.Unmarshal([]byte(avatar), &row.Avatar)
	return &row, nil
}

const agentSelect = `SELECT id,organization_id,name,description,avatar,instructions,main_session_id,paused_at,created_by_user_id,archived_at,created_at,updated_at FROM agents`

func (s *AuthStore) agentByID(ctx context.Context, id string) (*agentRow, error) {
	row, err := scanAgent(s.db.QueryRowContext(ctx, agentSelect+` WHERE id=?`, id))
	if err == sql.ErrNoRows {
		return nil, newTRPCError("NOT_FOUND", "Agent not found", 404)
	}
	return row, err
}

func (s *AuthStore) ensureDefaultAgent(ctx context.Context, userID, organizationID string) error {
	var count int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM agents WHERE organization_id=?`, organizationID).Scan(&count); err != nil || count > 0 {
		return err
	}
	avatar, _ := json.Marshal(defaultDevAvatar())
	now := nowMillis()
	_, err := s.db.ExecContext(ctx, `INSERT INTO agents(id,organization_id,name,description,avatar,instructions,created_by_user_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
		uuid.NewString(), organizationID, "烟火 Bot", "本地自托管 Bot", string(avatar), "你是烟火 Remote 的本地 Bot。", userID, now, now)
	return err
}

func (s *AuthStore) ListAgents(ctx context.Context, userID, organizationID string) ([]map[string]any, error) {
	member, err := s.IsOrganizationMember(ctx, userID, organizationID)
	if err != nil || !member {
		return nil, newTRPCError("FORBIDDEN", "Not an organization member", 403)
	}
	if err := s.ensureDefaultAgent(ctx, userID, organizationID); err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, agentSelect+` WHERE organization_id=? AND archived_at IS NULL ORDER BY created_at`, organizationID)
	if err != nil {
		return nil, err
	}
	agents := []*agentRow{}
	for rows.Next() {
		agent, err := scanAgent(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		agents = append(agents, agent)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	out := []map[string]any{}
	for _, agent := range agents {
		out = append(out, s.agentWire(ctx, agent))
	}
	return out, nil
}

func (s *AuthStore) agentWire(ctx context.Context, agent *agentRow) map[string]any {
	var running int
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM agent_turns WHERE agent_id=? AND status='running'`, agent.ID).Scan(&running)
	return map[string]any{
		"id": agent.ID, "organizationId": agent.OrganizationID, "name": agent.Name,
		"description": agent.Description, "avatar": agent.Avatar, "instructions": agent.Instructions,
		"mainSessionId": agent.MainSessionID, "isWorking": running > 0, "pausedAt": msTime(agent.PausedAt),
		"createdByUserId": agent.CreatedByUserID, "archivedAt": msTime(agent.ArchivedAt),
		"createdAt": isoTime(agent.CreatedAt), "updatedAt": isoTime(agent.UpdatedAt),
	}
}

func (s *AuthStore) GetAgent(ctx context.Context, userID, agentID string) (map[string]any, error) {
	agent, err := s.agentByID(ctx, agentID)
	if err != nil {
		return nil, err
	}
	member, err := s.IsOrganizationMember(ctx, userID, agent.OrganizationID)
	if err != nil || !member {
		return nil, newTRPCError("FORBIDDEN", "Not an organization member", 403)
	}
	return s.agentWire(ctx, agent), nil
}

func (s *AuthStore) CreateAgent(ctx context.Context, userID, organizationID string, input map[string]any) (map[string]any, error) {
	member, err := s.IsOrganizationMember(ctx, userID, organizationID)
	if err != nil || !member {
		return nil, newTRPCError("FORBIDDEN", "Not an organization member", 403)
	}
	name, _ := input["name"].(string)
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, newTRPCError("BAD_REQUEST", "name is required", 400)
	}
	avatar := defaultDevAvatar()
	if raw, ok := input["avatar"].(map[string]any); ok && raw["shape"] != nil && raw["eyes"] != nil && raw["color"] != nil {
		avatar = raw
	}
	avatarJSON, _ := json.Marshal(avatar)
	id := uuid.NewString()
	now := nowMillis()
	_, err = s.db.ExecContext(ctx, `INSERT INTO agents(id,organization_id,name,description,avatar,instructions,created_by_user_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
		id, organizationID, name, nullableInputString(input, "description"), string(avatarJSON), nullableInputString(input, "instructions"), userID, now, now)
	if err != nil {
		return nil, err
	}
	agent, err := s.agentByID(ctx, id)
	if err != nil {
		return nil, err
	}
	return s.agentWire(ctx, agent), nil
}

func nullableInputString(input map[string]any, key string) any {
	if value, ok := input[key].(string); ok && strings.TrimSpace(value) != "" {
		return strings.TrimSpace(value)
	}
	return nil
}

func (s *AuthStore) UpdateAgent(ctx context.Context, userID, agentID string, input map[string]any) (map[string]any, error) {
	agent, err := s.agentByID(ctx, agentID)
	if err != nil {
		return nil, err
	}
	member, err := s.IsOrganizationMember(ctx, userID, agent.OrganizationID)
	if err != nil || !member {
		return nil, newTRPCError("FORBIDDEN", "Not an organization member", 403)
	}
	sets := []string{}
	args := []any{}
	if raw, ok := input["name"].(string); ok && strings.TrimSpace(raw) != "" {
		sets = append(sets, "name=?")
		args = append(args, strings.TrimSpace(raw))
	}
	if _, exists := input["description"]; exists {
		sets = append(sets, "description=?")
		args = append(args, nullableInputString(input, "description"))
	}
	if _, exists := input["instructions"]; exists {
		sets = append(sets, "instructions=?")
		args = append(args, nullableInputString(input, "instructions"))
	}
	if raw, ok := input["avatar"].(map[string]any); ok {
		data, _ := json.Marshal(raw)
		sets = append(sets, "avatar=?")
		args = append(args, string(data))
	}
	if len(sets) > 0 {
		sets = append(sets, "updated_at=?")
		args = append(args, nowMillis(), agentID)
		if _, err := s.db.ExecContext(ctx, `UPDATE agents SET `+strings.Join(sets, ",")+` WHERE id=?`, args...); err != nil {
			return nil, err
		}
	}
	agent, err = s.agentByID(ctx, agentID)
	if err != nil {
		return nil, err
	}
	return s.agentWire(ctx, agent), nil
}

func (s *AuthStore) setAgentPaused(ctx context.Context, userID, agentID string, paused bool) error {
	agent, err := s.agentByID(ctx, agentID)
	if err != nil {
		return err
	}
	member, err := s.IsOrganizationMember(ctx, userID, agent.OrganizationID)
	if err != nil || !member {
		return newTRPCError("FORBIDDEN", "Not an organization member", 403)
	}
	var value any
	if paused {
		value = nowMillis()
	}
	_, err = s.db.ExecContext(ctx, `UPDATE agents SET paused_at=?,updated_at=? WHERE id=?`, value, nowMillis(), agentID)
	return err
}

func (s *AuthStore) archiveAgent(ctx context.Context, userID, agentID string) error {
	agent, err := s.agentByID(ctx, agentID)
	if err != nil {
		return err
	}
	member, err := s.IsOrganizationMember(ctx, userID, agent.OrganizationID)
	if err != nil || !member {
		return newTRPCError("FORBIDDEN", "Not an organization member", 403)
	}
	now := nowMillis()
	_, err = s.db.ExecContext(ctx, `UPDATE agents SET archived_at=?,updated_at=? WHERE id=?`, now, now, agentID)
	return err
}

func (s *AuthStore) ensureDirectMessage(ctx context.Context, userID, agentID string) (map[string]any, error) {
	agent, err := s.agentByID(ctx, agentID)
	if err != nil {
		return nil, err
	}
	member, err := s.IsOrganizationMember(ctx, userID, agent.OrganizationID)
	if err != nil || !member {
		return nil, newTRPCError("FORBIDDEN", "Not an organization member", 403)
	}
	var sessionID, channelID string
	err = s.db.QueryRowContext(ctx, `SELECT id,channel_id FROM agent_sessions WHERE agent_id=? AND user_id=? AND kind='dm'`, agentID, userID).Scan(&sessionID, &channelID)
	if err == nil {
		return map[string]any{"sessionId": sessionID, "channelId": channelID, "agentId": agentID}, nil
	}
	if err != sql.ErrNoRows {
		return nil, err
	}
	now := nowMillis()
	channelID = uuid.NewString()
	sessionID = uuid.NewString()
	name := "dm-" + userID[:8] + "-" + agentID[:8]
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `INSERT INTO channels(id,organization_id,name,kind,visibility,created_by_user_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`, channelID, agent.OrganizationID, name, "dm", "private", userID, now, now); err != nil {
		return nil, err
	}
	for _, actor := range []struct{ id, role string }{{userID, "owner"}, {agentID, "member"}} {
		if _, err = tx.ExecContext(ctx, `INSERT OR IGNORE INTO channel_members(channel_id,actor_id,role,joined_at) VALUES(?,?,?,?)`, channelID, actor.id, actor.role, now); err != nil {
			return nil, err
		}
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO agent_sessions(id,organization_id,agent_id,kind,channel_id,user_id,created_at,last_activity_at) VALUES(?,?,?,?,?,?,?,?)`, sessionID, agent.OrganizationID, agentID, "dm", channelID, userID, now, now); err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return map[string]any{"sessionId": sessionID, "channelId": channelID, "agentId": agentID}, nil
}

func (s *AuthStore) listAgentSessions(ctx context.Context, userID, organizationID string) ([]map[string]any, error) {
	member, err := s.IsOrganizationMember(ctx, userID, organizationID)
	if err != nil || !member {
		return nil, newTRPCError("FORBIDDEN", "Not an organization member", 403)
	}
	rows, err := s.db.QueryContext(ctx, `SELECT s.id,s.agent_id,a.name,s.kind,s.channel_id,s.user_id,s.created_at,s.last_activity_at,EXISTS(SELECT 1 FROM agent_turns t WHERE t.session_id=s.id AND t.status='running') FROM agent_sessions s JOIN agents a ON a.id=s.agent_id WHERE s.organization_id=? AND a.archived_at IS NULL ORDER BY s.last_activity_at DESC`, organizationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, agentID, name, kind string
		var channel, user sql.NullString
		var created, activity int64
		var running int
		if err := rows.Scan(&id, &agentID, &name, &kind, &channel, &user, &created, &activity, &running); err != nil {
			return nil, err
		}
		out = append(out, map[string]any{"sessionId": id, "agentId": agentID, "agentName": name, "kind": kind, "channelId": nullString(channel), "userId": nullString(user), "createdAt": isoTime(created), "lastActivityAt": isoTime(activity), "running": running != 0})
	}
	return out, rows.Err()
}

type botProvider struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Protocol     string `json:"protocol"`
	BaseURL      string `json:"baseUrl"`
	APIKey       string `json:"apiKey"`
	Enabled      bool   `json:"enabled"`
	DefaultModel string `json:"defaultModel"`
	Models       []struct {
		ID string `json:"id"`
	} `json:"models"`
}

type botModelSelection struct {
	Provider botProvider
	Model    string
	Effort   string
}

func loadBotModelSelection() (*botModelSelection, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(filepath.Join(home, ".yanhuo", "providers.json"))
	if err != nil {
		data = nil
	}
	var disk struct {
		Active struct {
			ProviderID      string `json:"providerId"`
			Model           string `json:"model"`
			ReasoningEffort string `json:"reasoningEffort"`
		} `json:"active"`
		Providers []botProvider `json:"providers"`
	}
	if len(data) > 0 {
		if err := json.Unmarshal(data, &disk); err != nil {
			return nil, err
		}
	}
	if len(disk.Providers) == 0 {
		providers, zcodeErr := loadZcodeBotProviders(home)
		if zcodeErr != nil || len(providers) == 0 {
			return nil, errors.New("no bot providers configured")
		}
		disk.Providers = providers
	}
	selected := disk.Providers[0]
	for _, provider := range disk.Providers {
		if provider.ID == disk.Active.ProviderID {
			selected = provider
			break
		}
	}
	if !selected.Enabled {
		for _, provider := range disk.Providers {
			if provider.Enabled {
				selected = provider
				break
			}
		}
	}
	model := disk.Active.Model
	if model == "" {
		model = selected.DefaultModel
	}
	if model == "" && len(selected.Models) > 0 {
		model = selected.Models[0].ID
	}
	if selected.BaseURL == "" || model == "" {
		return nil, errors.New("active bot provider is incomplete")
	}
	effort := disk.Active.ReasoningEffort
	if effort == "" {
		effort = "medium"
	}
	return &botModelSelection{Provider: selected, Model: model, Effort: effort}, nil
}

func stripBotThinking(body string) string {
	if strings.TrimSpace(body) == "_Thinking…_" {
		return ""
	}
	lines := strings.Split(body, "\n")
	if len(lines) == 0 || !strings.HasPrefix(lines[0], "> **Thinking (") {
		return body
	}
	end := 1
	for end < len(lines) && strings.HasPrefix(lines[end], ">") {
		end++
	}
	return strings.TrimSpace(strings.Join(lines[end:], "\n"))
}

func formatBotThinking(effort, thinking string, live bool, seconds int64) string {
	suffix := " …"
	if !live {
		suffix = fmt.Sprintf(" · %ds", seconds)
	}
	quoted := ""
	for _, line := range strings.Split(strings.TrimSpace(thinking), "\n") {
		if strings.TrimSpace(line) != "" {
			quoted += "> " + line + "\n"
		}
	}
	return fmt.Sprintf("> **Thinking (%s)**%s\n%s", effort, suffix, quoted)
}

func throttleBotProgress(progress func(string, string), interval time.Duration) func(string, string) {
	if progress == nil {
		return nil
	}
	var mu sync.Mutex
	last := time.Time{}
	return func(answer, thinking string) {
		mu.Lock()
		defer mu.Unlock()
		if time.Since(last) < interval {
			return
		}
		last = time.Now()
		progress(answer, thinking)
	}
}

type botTurnRunner struct {
	mu      sync.Mutex
	locks   map[string]*sync.Mutex
	cancels map[string]context.CancelFunc
}

func newBotTurnRunner() *botTurnRunner {
	return &botTurnRunner{locks: map[string]*sync.Mutex{}, cancels: map[string]context.CancelFunc{}}
}
func (r *botTurnRunner) lock(sessionID string) func() {
	r.mu.Lock()
	lock := r.locks[sessionID]
	if lock == nil {
		lock = &sync.Mutex{}
		r.locks[sessionID] = lock
	}
	r.mu.Unlock()
	lock.Lock()
	return lock.Unlock
}
func (r *botTurnRunner) register(sessionID string, cancel context.CancelFunc) {
	r.mu.Lock()
	r.cancels[sessionID] = cancel
	r.mu.Unlock()
}
func (r *botTurnRunner) unregister(sessionID string) {
	r.mu.Lock()
	delete(r.cancels, sessionID)
	r.mu.Unlock()
}
func (r *botTurnRunner) interrupt(sessionID string) bool {
	r.mu.Lock()
	cancel := r.cancels[sessionID]
	r.mu.Unlock()
	if cancel != nil {
		cancel()
		return true
	}
	return false
}

func (s *Server) publishAgentsChanged(ctx context.Context, organizationID, agentID string) {
	users, err := s.auth.orgMemberIDs(ctx, organizationID)
	if err == nil {
		s.publishUsers(users, map[string]any{"type": "agents.changed", "organizationId": organizationID, "agentId": agentID})
	}
}

func (s *Server) sessionForUser(ctx context.Context, userID, sessionID string) (*agentSessionRow, error) {
	var row agentSessionRow
	var channel, user sql.NullString
	err := s.auth.db.QueryRowContext(ctx, `SELECT id,organization_id,agent_id,kind,channel_id,user_id,created_at,last_activity_at FROM agent_sessions WHERE id=?`, sessionID).Scan(&row.ID, &row.OrganizationID, &row.AgentID, &row.Kind, &channel, &user, &row.CreatedAt, &row.LastActivityAt)
	if err == sql.ErrNoRows {
		return nil, newTRPCError("NOT_FOUND", "Session not found", 404)
	}
	if err != nil {
		return nil, err
	}
	row.ChannelID = nullString(channel)
	row.UserID = nullString(user)
	member, err := s.auth.IsOrganizationMember(ctx, userID, row.OrganizationID)
	if err != nil || !member {
		return nil, newTRPCError("FORBIDDEN", "Not an organization member", 403)
	}
	return &row, nil
}

func (s *Server) promptAgentSession(ctx context.Context, userID, sessionID, promptID, text string) (map[string]any, error) {
	return s.promptAgentSessionWithTarget(ctx, userID, sessionID, promptID, text, nil)
}

func (s *Server) promptAgentSessionWithTarget(ctx context.Context, userID, sessionID, promptID, text string, workspaceTarget *botExecutionTarget) (map[string]any, error) {
	return s.promptAgentSessionInThread(ctx, userID, sessionID, promptID, text, workspaceTarget, nil)
}

func (s *Server) promptAgentSessionInThread(ctx context.Context, userID, sessionID, promptID, text string, workspaceTarget *botExecutionTarget, threadRootID *string, triggerMessageIDs ...string) (map[string]any, error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return nil, newTRPCError("BAD_REQUEST", "text is required", 400)
	}
	session, err := s.sessionForUser(ctx, userID, sessionID)
	if err != nil {
		return nil, err
	}
	if promptID != "" {
		var existing string
		if err := s.auth.db.QueryRowContext(ctx, `SELECT id FROM agent_turns WHERE session_id=? AND prompt_id=?`, sessionID, promptID).Scan(&existing); err == nil {
			return map[string]any{"turnId": existing, "sessionId": sessionID, "deduplicated": true}, nil
		}
	}
	if promptID == "" {
		promptID = uuid.NewString()
	}
	turnID := uuid.NewString()
	now := nowMillis()
	var messageID string
	var msg map[string]any
	if session.ChannelID != nil {
		var msgErr error
		msg, msgErr = s.auth.SendChannelMessage(ctx, session.AgentID, *session.ChannelID, "_Thinking…_", threadRootID, "", nil, nil)
		if msgErr == nil {
			messageID, _ = msg["id"].(string)
		}
	}
	triggerMessageID := ""
	if len(triggerMessageIDs) > 0 {
		triggerMessageID = triggerMessageIDs[0]
	}
	executionSeed := s.seedBotTurnExecution(ctx, session.AgentID, sessionID, workspaceTarget)
	_, err = s.auth.db.ExecContext(ctx, `INSERT INTO agent_turns(id,organization_id,agent_id,session_id,prompt_id,acting_user_id,channel_id,message_id,trigger_message_id,status,input_text,created_at,updated_at,execution_kind,execution_mode,execution_machine_id,execution_ssh_host_id,execution_project_id,execution_workspace_id,execution_workdir,executor_metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, turnID, session.OrganizationID, session.AgentID, sessionID, promptID, userID, session.ChannelID, nullableStringValue(messageID), nullableStringValue(triggerMessageID), "queued", text, now, now,
		nullableStringValue(executionSeed.Kind), nullableStringValue(executionSeed.Mode), nullableStringValue(executionSeed.MachineID), nullableStringValue(executionSeed.SSHHostID), nullableStringValue(executionSeed.ProjectID), nullableStringValue(executionSeed.WorkspaceID), nullableStringValue(executionSeed.Workdir), nullableStringValue(executionSeed.ExecutorMetadata))
	if err != nil {
		return nil, err
	}
	_ = s.ensureAgentSessionJournal(ctx, sessionID)
	s.recordBotPromptEvent(ctx, sessionID, turnID, promptID, text, now)
	go s.runBotTurn(turnID)
	if messageID != "" {
		s.publishChannelMessage(ctx, *session.ChannelID, msg)
	}
	return map[string]any{"turnId": turnID, "sessionId": sessionID, "messageId": messageID, "status": "queued"}, nil
}

func nullableStringValue(v string) any {
	if v == "" {
		return nil
	}
	return v
}

func botReasoningEffort(agentID string) string {
	effort := "medium"
	if selection, err := loadBotModelSelection(); err == nil && selection.Effort != "" {
		effort = selection.Effort
	}
	if cfg := loadBotRuntimeConfig(agentID); cfg.ReasoningEffort != "" {
		effort = cfg.ReasoningEffort
	}
	return effort
}

func botExecutionMachineID(env botEnvironment) string {
	if env.Target.MachineID != "" {
		return env.Target.MachineID
	}
	if env.Mode == "local" {
		return "local"
	}
	if env.Target.SSHHostID != "" {
		return "ssh:" + env.Target.SSHHostID
	}
	return ""
}

const hostWorkspaceTurnMetadataType = "yanhuo.host-workspace-turn/v1"

type botTurnRuntimeSnapshot struct {
	ProviderID      string `json:"providerId,omitempty"`
	Model           string `json:"model,omitempty"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
	EnableTools     bool   `json:"enableTools"`
	AllowUnsafeExec bool   `json:"allowUnsafeExec"`
}

type hostWorkspaceTurnMetadata struct {
	Type             string                  `json:"type"`
	Target           botExecutionTarget      `json:"target"`
	Runtime          *botTurnRuntimeSnapshot `json:"runtime,omitempty"`
	ChatSessionID    string                  `json:"chatSessionId,omitempty"`
	HarnessSessionID string                  `json:"harnessSessionId,omitempty"`
	HostTurnID       string                  `json:"hostTurnId,omitempty"`
	HostPromptItemID string                  `json:"hostPromptItemId,omitempty"`
}

func newHostWorkspaceTurnMetadata(target botExecutionTarget) *hostWorkspaceTurnMetadata {
	return &hostWorkspaceTurnMetadata{Type: hostWorkspaceTurnMetadataType, Target: target}
}

func encodeHostWorkspaceTurnMetadata(metadata *hostWorkspaceTurnMetadata) string {
	if metadata == nil {
		return ""
	}
	metadata.Type = hostWorkspaceTurnMetadataType
	data, err := json.Marshal(metadata)
	if err != nil {
		return ""
	}
	return string(data)
}

func decodeHostWorkspaceTurnMetadata(raw string) (*hostWorkspaceTurnMetadata, bool) {
	if strings.TrimSpace(raw) == "" || !strings.HasPrefix(strings.TrimSpace(raw), "{") {
		return nil, false
	}
	var metadata hostWorkspaceTurnMetadata
	if json.Unmarshal([]byte(raw), &metadata) != nil || metadata.Type != hostWorkspaceTurnMetadataType {
		return nil, false
	}
	return &metadata, true
}

type botTurnExecutionSeed struct {
	Kind             string
	Mode             string
	MachineID        string
	SSHHostID        string
	ProjectID        string
	WorkspaceID      string
	Workdir          string
	ExecutorMetadata string
}

type botTurnExecutionRow struct {
	Kind             string
	Mode             string
	MachineID        string
	SSHHostID        string
	ProjectID        string
	WorkspaceID      string
	Workdir          string
	ExecutorMetadata string
}

func botRuntimeConfigForTurnExecution(agentID string, execution botTurnExecutionRow) botRuntimeConfig {
	cfg := loadBotRuntimeConfig(agentID)
	if execution.Kind == "" {
		return cfg
	}
	machineID := ""
	if execution.Kind == botExecutionTargetHostWorkspace {
		machineID = execution.MachineID
	}
	target := &botExecutionTarget{
		Kind:        execution.Kind,
		MachineID:   machineID,
		SSHHostID:   execution.SSHHostID,
		ProjectID:   execution.ProjectID,
		WorkspaceID: execution.WorkspaceID,
	}
	if metadata, ok := decodeHostWorkspaceTurnMetadata(execution.ExecutorMetadata); ok {
		if metadata.Runtime != nil {
			cfg.ProviderID = metadata.Runtime.ProviderID
			cfg.Model = metadata.Runtime.Model
			cfg.ReasoningEffort = metadata.Runtime.ReasoningEffort
			cfg.EnableTools = metadata.Runtime.EnableTools
			cfg.AllowUnsafeExec = metadata.Runtime.AllowUnsafeExec
		}
		metadataTarget := metadata.Target
		metadataTarget.Kind = execution.Kind
		metadataTarget.MachineID = execution.MachineID
		metadataTarget.SSHHostID = execution.SSHHostID
		metadataTarget.ProjectID = execution.ProjectID
		metadataTarget.WorkspaceID = execution.WorkspaceID
		target = &metadataTarget
	}
	cfg.Target = target
	cfg.RuntimeMode = execution.Mode
	cfg.Workdir = execution.Workdir
	return cfg
}

func (s *Server) seedBotTurnExecution(ctx context.Context, agentID, sessionID string, workspaceTarget *botExecutionTarget) botTurnExecutionSeed {
	cfg := loadBotRuntimeConfig(agentID)
	if strings.TrimSpace(cfg.RuntimeMode) == botExecutionModeFollowWorkspace {
		if workspaceTarget == nil {
			cfg.Target = &botExecutionTarget{Kind: botExecutionModeFollowWorkspace}
		} else {
			target := normalizedBotExecutionTarget(cfg)
			target.Kind = botExecutionTargetHostWorkspace
			target.MachineID = strings.TrimSpace(workspaceTarget.MachineID)
			target.SSHHostID = strings.TrimSpace(workspaceTarget.SSHHostID)
			target.ProjectID = strings.TrimSpace(workspaceTarget.ProjectID)
			target.WorkspaceID = strings.TrimSpace(workspaceTarget.WorkspaceID)
			if target.Harness == "" {
				target.Harness = defaultHostWorkspaceHarness
			}
			cfg.Target = &target
		}
	}
	target := normalizedBotExecutionTarget(cfg)
	mode := strings.TrimSpace(cfg.RuntimeMode)
	workdir := strings.TrimSpace(cfg.Workdir)
	if env, err := resolveBotEnvironment(cfg); err == nil {
		target = env.Target
		mode = env.Mode
		workdir = env.Workdir
	} else {
		if target.Kind == botExecutionTargetHostWorkspace || mode == botExecutionModeHost {
			target.Kind = botExecutionTargetHostWorkspace
			mode = botExecutionModeHost
		} else if mode == botExecutionModeFollowWorkspace {
			target.Kind = botExecutionModeFollowWorkspace
		} else if mode == "ssh" || target.Kind == "remote" {
			mode = "ssh"
			target.Kind = "remote"
		} else if mode == "" || mode == "local" {
			mode = "local"
			if target.Kind == "" {
				target.Kind = "local"
			}
		}
	}
	seed := botTurnExecutionSeed{
		Kind:        target.Kind,
		Mode:        mode,
		SSHHostID:   target.SSHHostID,
		ProjectID:   target.ProjectID,
		WorkspaceID: target.WorkspaceID,
		Workdir:     workdir,
	}
	seed.MachineID = botExecutionMachineID(botEnvironment{Mode: mode, Target: target})
	metadata := newHostWorkspaceTurnMetadata(target)
	metadata.Runtime = &botTurnRuntimeSnapshot{
		ProviderID:      cfg.ProviderID,
		Model:           cfg.Model,
		ReasoningEffort: cfg.ReasoningEffort,
		EnableTools:     cfg.EnableTools,
		AllowUnsafeExec: cfg.AllowUnsafeExec,
	}
	if target.Kind == botExecutionTargetHostWorkspace {
		var previousRaw string
		if err := s.auth.db.QueryRowContext(ctx, `SELECT COALESCE(executor_metadata,'') FROM agent_turns WHERE session_id=? AND execution_kind=? AND COALESCE(executor_metadata,'')<>'' ORDER BY created_at DESC,id DESC LIMIT 1`, sessionID, botExecutionTargetHostWorkspace).Scan(&previousRaw); err == nil {
			if previous, ok := decodeHostWorkspaceTurnMetadata(previousRaw); ok && hostMetadataMatchesTarget(previous, target) {
				metadata.ChatSessionID = previous.ChatSessionID
				metadata.HarnessSessionID = previous.HarnessSessionID
			}
		}
	}
	seed.ExecutorMetadata = encodeHostWorkspaceTurnMetadata(metadata)
	return seed
}

func (s *Server) recordBotTurnExecution(ctx context.Context, turnID string, generation *botGenerationResult) {
	if generation == nil || generation.Probe == nil {
		return
	}
	env := generation.Environment
	probe := generation.Probe
	_, _ = s.auth.db.ExecContext(ctx, `UPDATE agent_turns SET execution_kind=?,execution_mode=?,execution_machine_id=?,execution_ssh_host_id=?,execution_project_id=?,execution_workspace_id=?,execution_workdir=?,execution_actual_workdir=?,execution_channel=?,executor_kind=?,executor_metadata=?,model_id=? WHERE id=?`,
		nullableStringValue(env.Target.Kind),
		nullableStringValue(env.Mode),
		nullableStringValue(botExecutionMachineID(env)),
		nullableStringValue(env.Target.SSHHostID),
		nullableStringValue(env.Target.ProjectID),
		nullableStringValue(env.Target.WorkspaceID),
		nullableStringValue(env.Workdir),
		nullableStringValue(probe.ActualWorkdir),
		nullableStringValue(probe.Channel),
		nullableStringValue(generation.ExecutorKind),
		nullableStringValue(generation.ExecutorMetadata),
		nullableStringValue(generation.ModelID),
		turnID,
	)
}

func (s *Server) runBotTurn(turnID string) {
	ctx := context.Background()
	var sessionID, agentID, orgID, input, messageID, channelID, actingUserID string
	var execution botTurnExecutionRow
	err := s.auth.db.QueryRowContext(ctx, `SELECT session_id,agent_id,organization_id,input_text,COALESCE(message_id,''),COALESCE(channel_id,''),COALESCE(acting_user_id,''),COALESCE(execution_kind,''),COALESCE(execution_mode,''),COALESCE(execution_machine_id,''),COALESCE(execution_ssh_host_id,''),COALESCE(execution_project_id,''),COALESCE(execution_workspace_id,''),COALESCE(execution_workdir,''),COALESCE(executor_metadata,'') FROM agent_turns WHERE id=?`, turnID).Scan(&sessionID, &agentID, &orgID, &input, &messageID, &channelID, &actingUserID, &execution.Kind, &execution.Mode, &execution.MachineID, &execution.SSHHostID, &execution.ProjectID, &execution.WorkspaceID, &execution.Workdir, &execution.ExecutorMetadata)
	if err != nil {
		return
	}
	unlock := s.botTurns.lock(sessionID)
	defer unlock()
	now := nowMillis()
	startedResult, err := s.auth.db.ExecContext(ctx, `UPDATE agent_turns SET status='running',updated_at=? WHERE id=? AND status='queued'`, now, turnID)
	if err != nil {
		return
	}
	if started, rowsErr := startedResult.RowsAffected(); rowsErr != nil || started == 0 {
		return
	}
	promptID := turnID
	_ = s.auth.db.QueryRowContext(ctx, `SELECT COALESCE(prompt_id,'') FROM agent_turns WHERE id=?`, turnID).Scan(&promptID)
	if promptID == "" {
		promptID = turnID
	}
	s.recordBotTurnStarted(ctx, sessionID, turnID, promptID, input, now)
	s.publishAgentsChanged(ctx, orgID, agentID)
	runCtx, cancel := context.WithCancel(ctx)
	s.botTurns.register(sessionID, cancel)
	defer s.botTurns.unregister(sessionID)
	var currentStatus string
	if statusErr := s.auth.db.QueryRowContext(ctx, `SELECT status FROM agent_turns WHERE id=?`, turnID).Scan(&currentStatus); statusErr == nil && currentStatus == "interrupted" {
		cancel()
	}
	started := time.Now()
	effort := botReasoningEffort(agentID)
	var threadRootValue sql.NullString
	if messageID != "" {
		_ = s.auth.db.QueryRowContext(ctx, `SELECT thread_root_id FROM channel_messages WHERE id=?`, messageID).Scan(&threadRootValue)
	}
	var threadRootID *string
	if threadRootValue.Valid && threadRootValue.String != "" {
		threadRootID = &threadRootValue.String
	}
	sessionKind := ""
	_ = s.auth.db.QueryRowContext(ctx, `SELECT kind FROM agent_sessions WHERE id=?`, sessionID).Scan(&sessionKind)
	streamedAnswerBytes := 0
	progress := func(partialAnswer, partialThinking string) {
		if len(partialAnswer) > streamedAnswerBytes && strings.HasPrefix(partialAnswer, partialAnswer[:streamedAnswerBytes]) {
			s.broadcastBotTextDelta(sessionID, turnID, partialAnswer[streamedAnswerBytes:])
			streamedAnswerBytes = len(partialAnswer)
		}
		if messageID == "" {
			return
		}
		body := partialAnswer
		if partialThinking != "" {
			body = formatBotThinking(effort, partialThinking, true, int64(time.Since(started)/time.Second)) + "\n" + partialAnswer
		}
		_, _ = s.auth.db.ExecContext(context.Background(), `UPDATE channel_messages SET body=? WHERE id=?`, body, messageID)
		if row, err := s.auth.messageByID(context.Background(), messageID); err == nil {
			if items, wireErr := s.auth.wireMessages(context.Background(), []*channelMessageRow{row}); wireErr == nil && len(items) > 0 {
				s.publishChannelMessage(context.Background(), channelID, items[0])
			}
		}
	}
	var generation *botGenerationResult
	var runErr error
	if execution.Kind == botExecutionModeFollowWorkspace {
		runErr = errors.New("follow-workspace bot execution requires the current workspace execution context; use a fixed target for channel or scheduled messages")
	} else if execution.Kind == botExecutionTargetHostWorkspace {
		runtimeConfig := botRuntimeConfigForTurnExecution(agentID, execution)
		environment, envErr := resolveBotEnvironment(runtimeConfig)
		if envErr != nil {
			runErr = envErr
		} else {
			generation, runErr = s.executeHostWorkspaceTurn(runCtx, hostWorkspaceTurnRequest{
				OrganizationID:      orgID,
				ActingUserID:        actingUserID,
				SessionID:           sessionID,
				TurnID:              turnID,
				Input:               input,
				Environment:         environment,
				ExecutorMetadata:    execution.ExecutorMetadata,
				Progress:            progress,
				InteractiveApproval: sessionKind == "dm",
			})
		}
	} else {
		runtimeConfig := botRuntimeConfigForTurnExecution(agentID, execution)
		generation, runErr = s.generateBotReplyWithToolsConfig(runCtx, agentID, runtimeConfig, channelID, input, threadRootID, messageID, progress)
	}
	answer := ""
	thinking := ""
	if generation != nil {
		answer = generation.Answer
		thinking = generation.Thinking
		s.recordBotTurnExecution(ctx, turnID, generation)
	}
	status := "completed"
	if runErr != nil {
		if errors.Is(runErr, context.Canceled) {
			status = "interrupted"
		} else {
			status = "failed"
			answer = "抱歉，Bot 执行失败：" + runErr.Error()
		}
	}
	seconds := int64(time.Since(started) / time.Second)
	body := answer
	if thinking != "" {
		body = formatBotThinking(effort, thinking, status == "running", seconds) + "\n" + answer
	}
	finished := nowMillis()
	s.recordBotTurnFinished(ctx, sessionID, turnID, status, answer, thinking, now, finished, runErr)
	_, _ = s.auth.db.ExecContext(ctx, `UPDATE agent_turns SET status=?,response_text=?,error=?,updated_at=?,finished_at=? WHERE id=? AND (status='running' OR ?='interrupted')`, status, answer, errorString(runErr), finished, finished, turnID, status)
	_, _ = s.auth.db.ExecContext(ctx, `UPDATE agent_sessions SET last_activity_at=? WHERE id=?`, finished, sessionID)
	if messageID != "" {
		_, _ = s.auth.db.ExecContext(ctx, `UPDATE channel_messages SET body=? WHERE id=?`, body, messageID)
		if row, e := s.auth.messageByID(ctx, messageID); e == nil {
			if items, we := s.auth.wireMessages(ctx, []*channelMessageRow{row}); we == nil && len(items) > 0 {
				s.publishChannelMessage(ctx, channelID, items[0])
			}
		}
	}
	s.publishAgentsChanged(ctx, orgID, agentID)
}

func errorString(err error) any {
	if err == nil || errors.Is(err, context.Canceled) {
		return nil
	}
	return err.Error()
}

func (s *Server) generateBotReply(ctx context.Context, agentID, channelID, input string, progress func(string, string)) (string, string, error) {
	if strings.HasPrefix(input, "/run ") {
		output, err := runSupervisedShellCommand(ctx, strings.TrimSpace(strings.TrimPrefix(input, "/run ")), "")
		return output, "执行本地命令 " + input, err
	}
	selection, err := loadBotModelSelection()
	if err != nil {
		return "", "", err
	}
	agent, err := s.auth.agentByID(ctx, agentID)
	if err != nil {
		return "", "", err
	}
	messages := []map[string]any{{"role": "system", "content": "你是" + agent.Name + "，运行在用户的本地烟火 Remote 中。简洁、直接地回答。"}}
	if agent.Instructions != nil {
		messages[0]["content"] = string(*agent.Instructions) + "\n你是" + agent.Name + "。"
	}
	if channelID != "" {
		rows, err := s.auth.db.QueryContext(ctx, `SELECT body,author_id FROM channel_messages WHERE channel_id=? AND thread_root_id IS NULL AND deleted_at IS NULL ORDER BY seq DESC LIMIT 12`, channelID)
		if err == nil {
			type hist struct{ body, author string }
			list := []hist{}
			for rows.Next() {
				var b string
				var a sql.NullString
				if rows.Scan(&b, &a) == nil {
					list = append(list, hist{b, nullStringValueString(a)})
				}
			}
			rows.Close()
			for i := len(list) - 1; i >= 0; i-- {
				role := "user"
				if list[i].author == agentID {
					role = "assistant"
				}
				body := stripBotThinking(list[i].body)
				if body != "" {
					messages = append(messages, map[string]any{"role": role, "content": body})
				}
			}
		}
	}
	messages = append(messages, map[string]any{"role": "user", "content": input})
	if selection.Provider.Protocol == "anthropic" {
		return callAnthropic(ctx, selection, messages)
	}
	return callOpenAIStream(ctx, selection, messages, throttleBotProgress(progress, 140*time.Millisecond))
}

func nullStringValueString(v sql.NullString) string {
	if !v.Valid {
		return ""
	}
	return v.String
}

func callOpenAIStream(ctx context.Context, selection *botModelSelection, messages []map[string]any, progress func(string, string)) (string, string, error) {
	payload, _ := json.Marshal(map[string]any{"model": selection.Model, "messages": messages, "stream": true})
	endpoint := strings.TrimRight(selection.Provider.BaseURL, "/") + "/chat/completions"
	req, err := http.NewRequestWithContext(ctx, "POST", endpoint, bytes.NewReader(payload))
	if err != nil {
		return "", "", err
	}
	req.Header.Set("content-type", "application/json")
	if selection.Provider.APIKey != "" {
		req.Header.Set("authorization", "Bearer "+selection.Provider.APIKey)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return "", "", fmt.Errorf("model provider returned %d: %s", resp.StatusCode, string(b))
	}
	var answer, thinking strings.Builder
	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 4096), 1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			break
		}
		var frame struct {
			Choices []struct {
				Delta struct {
					Content          string `json:"content"`
					ReasoningContent string `json:"reasoning_content"`
					Reasoning        string `json:"reasoning"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if json.Unmarshal([]byte(data), &frame) != nil || len(frame.Choices) == 0 {
			continue
		}
		delta := frame.Choices[0].Delta
		answer.WriteString(delta.Content)
		if delta.ReasoningContent != "" {
			thinking.WriteString(delta.ReasoningContent)
		} else {
			thinking.WriteString(delta.Reasoning)
		}
		if progress != nil {
			progress(answer.String(), thinking.String())
		}
	}
	if err := scanner.Err(); err != nil {
		return "", "", err
	}
	return answer.String(), thinking.String(), nil
}

func callAnthropic(ctx context.Context, selection *botModelSelection, messages []map[string]any) (string, string, error) {
	system := ""
	items := []map[string]any{}
	for _, message := range messages {
		if message["role"] == "system" {
			system, _ = message["content"].(string)
		} else {
			items = append(items, message)
		}
	}
	payload, _ := json.Marshal(map[string]any{"model": selection.Model, "max_tokens": 2048, "system": system, "messages": items})
	req, err := http.NewRequestWithContext(ctx, "POST", strings.TrimRight(selection.Provider.BaseURL, "/")+"/messages", bytes.NewReader(payload))
	if err != nil {
		return "", "", err
	}
	req.Header.Set("content-type", "application/json")
	req.Header.Set("x-api-key", selection.Provider.APIKey)
	req.Header.Set("anthropic-version", "2023-06-01")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return "", "", fmt.Errorf("model provider returned %d: %s", resp.StatusCode, string(body))
	}
	var out struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return "", "", err
	}
	var answer, thinking strings.Builder
	for _, part := range out.Content {
		if part.Type == "text" {
			answer.WriteString(part.Text)
		}
		if part.Type == "thinking" {
			thinking.WriteString(part.Text)
		}
	}
	return answer.String(), thinking.String(), nil
}

func (s *AuthStore) ensureAgentChannelSession(ctx context.Context, agentID, channelID string) (string, error) {
	var id string
	err := s.db.QueryRowContext(ctx, `SELECT id FROM agent_sessions WHERE agent_id=? AND channel_id=? AND kind='channel'`, agentID, channelID).Scan(&id)
	if err == nil {
		return id, nil
	}
	if err != sql.ErrNoRows {
		return "", err
	}
	agent, err := s.agentByID(ctx, agentID)
	if err != nil {
		return "", err
	}
	id = uuid.NewString()
	now := nowMillis()
	_, err = s.db.ExecContext(ctx, `INSERT INTO agent_sessions(id,organization_id,agent_id,kind,channel_id,created_at,last_activity_at) VALUES(?,?,?,?,?,?,?)`, id, agent.OrganizationID, agentID, "channel", channelID, now, now)
	return id, err
}

func (s *Server) triggerBotsForChannelMessage(userID, channelID string, mentionedIDs []string, message map[string]any) {
	ctx := context.Background()
	candidates := map[string]bool{}
	for _, id := range mentionedIDs {
		candidates[id] = true
	}
	var kind string
	if err := s.auth.db.QueryRowContext(ctx, `SELECT kind FROM channels WHERE id=?`, channelID).Scan(&kind); err == nil && kind == "dm" {
		var agentID string
		if err := s.auth.db.QueryRowContext(ctx, `SELECT agent_id FROM agent_sessions WHERE channel_id=? AND kind='dm' AND user_id=?`, channelID, userID).Scan(&agentID); err == nil {
			candidates[agentID] = true
		}
	}
	body, _ := message["body"].(string)
	var threadRootID *string
	switch raw := message["threadRootId"].(type) {
	case string:
		if raw != "" {
			v := raw
			threadRootID = &v
		}
	case *string:
		if raw != nil && *raw != "" {
			threadRootID = raw
		}
	}
	for agentID := range candidates {
		agent, err := s.auth.agentByID(ctx, agentID)
		if err != nil || agent.ArchivedAt != nil || agent.PausedAt != nil {
			continue
		}
		var member int
		if err := s.auth.db.QueryRowContext(ctx, `SELECT 1 FROM channel_members WHERE channel_id=? AND actor_id=?`, channelID, agentID).Scan(&member); err != nil {
			continue
		}
		var sessionID string
		if kind == "dm" {
			if err := s.auth.db.QueryRowContext(ctx, `SELECT id FROM agent_sessions WHERE channel_id=? AND kind='dm' AND user_id=? AND agent_id=?`, channelID, userID, agentID).Scan(&sessionID); err != nil {
				continue
			}
		} else {
			sessionID, err = s.auth.ensureAgentChannelSession(ctx, agentID, channelID)
			if err != nil {
				continue
			}
		}
		if strings.TrimSpace(body) == "" {
			continue
		}
		triggerMessageID, _ := message["id"].(string)
		_, _ = s.promptAgentSessionInThread(ctx, userID, sessionID, uuid.NewString(), body, nil, threadRootID, triggerMessageID)
	}
}

func loadZcodeBotProviders(home string) ([]botProvider, error) {
	data, err := os.ReadFile(filepath.Join(home, ".zcode", "v2", "provider_config.json"))
	if err != nil {
		return nil, err
	}
	var raw struct {
		Config struct {
			ProviderOrder       []string `json:"providerOrder"`
			ProviderConfigRules struct {
				ProviderRules []struct {
					ProviderID   string `json:"providerId"`
					ProviderName string `json:"providerName"`
					Enabled      *bool  `json:"enabled"`
					Config       struct {
						Access struct {
							APIKey string `json:"apiKey"`
						} `json:"access"`
						API struct {
							Type    string `json:"type"`
							BaseURL string `json:"baseUrl"`
						} `json:"api"`
						PersonalModelIDs []string `json:"personalModelIds"`
						ModelOrder       []string `json:"modelOrder"`
					} `json:"config"`
				} `json:"providerRules"`
			} `json:"providerConfigRules"`
		} `json:"config"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, err
	}
	order := map[string]int{}
	for i, id := range raw.Config.ProviderOrder {
		order[id] = i
	}
	rules := raw.Config.ProviderConfigRules.ProviderRules
	for i := 0; i < len(rules); i++ {
		for j := i + 1; j < len(rules); j++ {
			if order[rules[j].ProviderID] < order[rules[i].ProviderID] {
				rules[i], rules[j] = rules[j], rules[i]
			}
		}
	}
	out := []botProvider{}
	for _, rule := range rules {
		if rule.Enabled != nil && !*rule.Enabled {
			continue
		}
		baseURL := strings.TrimRight(rule.Config.API.BaseURL, "/")
		apiKey := strings.TrimSpace(rule.Config.Access.APIKey)
		if baseURL == "" || apiKey == "" {
			continue
		}
		protocol := "openai"
		if strings.Contains(rule.Config.API.Type, "anthropic") {
			protocol = "anthropic"
		} else if rule.Config.API.Type == "openai-responses" {
			protocol = "openai-responses"
		}
		ids := append(append([]string{}, rule.Config.ModelOrder...), rule.Config.PersonalModelIDs...)
		models := []struct {
			ID string `json:"id"`
		}{}
		seen := map[string]bool{}
		for _, id := range ids {
			if id != "" && !seen[id] {
				seen[id] = true
				models = append(models, struct {
					ID string `json:"id"`
				}{ID: id})
			}
		}
		name := rule.ProviderName
		if name == "" {
			name = rule.ProviderID
		}
		provider := botProvider{ID: "zcode-" + rule.ProviderID, Name: name, Protocol: protocol, BaseURL: baseURL, APIKey: apiKey, Enabled: true, Models: models}
		if len(models) > 0 {
			provider.DefaultModel = models[0].ID
		}
		out = append(out, provider)
	}
	return out, nil
}

func runSupervisedShellCommand(ctx context.Context, command, dir string) (string, error) {
	shell := "sh"
	args := []string{"-c", command}
	if runtime.GOOS == "windows" {
		shell = "cmd.exe"
		args = []string{"/c", command}
	}
	var stdout, stderr bytes.Buffer
	result, err := supervisor.Launch(ctx, supervisor.LaunchSpec{Path: shell, Args: args, Dir: dir, Stdout: &stdout, Stderr: &stderr})
	if err != nil {
		return "", err
	}
	waitErr := result.Wait()
	output := stdout.String()
	if stderr.Len() > 0 {
		output += "\n" + stderr.String()
	}
	if waitErr != nil {
		return output, waitErr
	}
	return output, nil
}

func (s *Server) cancelRecoveredHostWorkspaceTurn(ctx context.Context, turnID, organizationID, actingUserID, machineID, executorMetadata string) {
	if organizationID == "" || actingUserID == "" {
		return
	}
	metadata, ok := decodeHostWorkspaceTurnMetadata(executorMetadata)
	if !ok || metadata.ChatSessionID == "" {
		return
	}
	if machineID == "" {
		machineID = metadata.Target.MachineID
	}
	if machineID == "" {
		return
	}
	client := s.newHostAgentClient(organizationID, machineID, actingUserID)
	if metadata.HostTurnID != "" {
		cancelCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		_ = client.cancelTurn(cancelCtx, metadata.ChatSessionID, metadata.HostTurnID)
		return
	}
	clientID := "yanhuo-bot-" + turnID
	cancelHostTurnAfterContext(ctx, client, metadata.ChatSessionID, metadata.HostPromptItemID, clientID, false, newHostTurnCollection(""))
}

func (s *Server) RecoverBotTurns(ctx context.Context) error {
	now := nowMillis()
	type interruptedTurn struct {
		id               string
		sessionID        string
		organizationID   string
		actingUserID     string
		executionKind    string
		executionMachine string
		executorMetadata string
		startedAt        int64
	}
	interrupted := []interruptedTurn{}
	rows, err := s.auth.db.QueryContext(ctx, `SELECT id,session_id,organization_id,COALESCE(acting_user_id,''),COALESCE(execution_kind,''),COALESCE(execution_machine_id,''),COALESCE(executor_metadata,''),updated_at FROM agent_turns WHERE status='running'`)
	if err != nil {
		return err
	}
	for rows.Next() {
		var turn interruptedTurn
		if err := rows.Scan(&turn.id, &turn.sessionID, &turn.organizationID, &turn.actingUserID, &turn.executionKind, &turn.executionMachine, &turn.executorMetadata, &turn.startedAt); err != nil {
			rows.Close()
			return err
		}
		interrupted = append(interrupted, turn)
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, turn := range interrupted {
		if turn.executionKind == botExecutionTargetHostWorkspace {
			s.cancelRecoveredHostWorkspaceTurn(ctx, turn.id, turn.organizationID, turn.actingUserID, turn.executionMachine, turn.executorMetadata)
		}
		err := errors.New("control plane restarted while the turn was running")
		s.recordBotTurnFinished(ctx, turn.sessionID, turn.id, "interrupted", "", "", turn.startedAt, now, err)
		if _, execErr := s.auth.db.ExecContext(ctx, `UPDATE agent_turns SET status='interrupted',error=?,updated_at=?,finished_at=? WHERE id=? AND status='running'`, err.Error(), now, now, turn.id); execErr != nil {
			return execErr
		}
	}

	queued := []string{}
	queuedRows, err := s.auth.db.QueryContext(ctx, `SELECT id FROM agent_turns WHERE status='queued' ORDER BY created_at,id`)
	if err != nil {
		return err
	}
	for queuedRows.Next() {
		var id string
		if err := queuedRows.Scan(&id); err != nil {
			queuedRows.Close()
			return err
		}
		queued = append(queued, id)
	}
	if err := queuedRows.Close(); err != nil {
		return err
	}
	if err := queuedRows.Err(); err != nil {
		return err
	}
	for _, id := range queued {
		go s.runBotTurn(id)
	}
	return nil
}
