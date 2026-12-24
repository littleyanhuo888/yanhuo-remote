package control

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
)

func (s *Server) agentGetAPI(ctx context.Context, userID, agentID string) (map[string]any, error) {
	agent, err := s.auth.GetAgent(ctx, userID, agentID)
	if err != nil {
		return nil, err
	}
	agent["canManage"] = true
	rows, err := s.auth.db.QueryContext(ctx, `SELECT DISTINCT c.id,c.name FROM channels c JOIN channel_members cm ON cm.channel_id=c.id WHERE cm.actor_id=? AND c.kind='channel' AND c.archived_at IS NULL ORDER BY lower(c.name)`, agentID)
	if err != nil {
		return nil, err
	}
	channels := []map[string]any{}
	for rows.Next() {
		var id, name string
		if rows.Scan(&id, &name) == nil {
			channels = append(channels, map[string]any{"id": id, "name": name})
		}
	}
	rows.Close()
	agent["channels"] = channels
	var runningReason sql.NullString
	_ = s.auth.db.QueryRowContext(ctx, `SELECT CASE WHEN c.kind='dm' THEN 'direct_message' WHEN t.trigger_message_id IS NOT NULL THEN 'mention' ELSE 'follow_up' END
		FROM agent_turns t
		JOIN agent_sessions sess ON sess.id=t.session_id
		LEFT JOIN channel_messages trg ON trg.id=t.trigger_message_id
		LEFT JOIN channel_messages bot ON bot.id=t.message_id
		LEFT JOIN channels c ON c.id=COALESCE(trg.channel_id,bot.channel_id,sess.channel_id,t.channel_id)
		WHERE t.agent_id=? AND t.status='running' ORDER BY t.created_at DESC LIMIT 1`, agentID).Scan(&runningReason)
	if runningReason.Valid {
		agent["working"] = map[string]any{"reason": runningReason.String}
	} else {
		agent["working"] = nil
	}
	turns, err := s.agentTurnRows(ctx, agentID, 10, false)
	if err != nil {
		return nil, err
	}
	agent["recentTurns"] = turns
	return agent, nil
}

func (s *Server) agentTurnRows(ctx context.Context, agentID string, limit int, includeQueued bool, cursor ...string) ([]map[string]any, error) {
	q := `SELECT t.id,t.session_id,t.status,t.input_text,t.response_text,t.error,t.created_at,t.finished_at,t.acting_user_id,
		c.id,c.name,c.kind,
		CASE WHEN c.kind='dm' THEN NULL ELSE COALESCE(trg.thread_root_id,trg.id,bot.thread_root_id,sess.thread_root_id) END,
		CASE WHEN c.kind='dm' THEN 'direct_message' WHEN trg.id IS NOT NULL THEN 'mention' ELSE 'follow_up' END,
		COALESCE(t.execution_kind,''),COALESCE(t.execution_mode,''),COALESCE(t.execution_machine_id,''),COALESCE(t.execution_ssh_host_id,''),
		COALESCE(t.execution_project_id,''),COALESCE(t.execution_workspace_id,''),COALESCE(t.execution_workdir,''),COALESCE(t.execution_actual_workdir,''),
		COALESCE(t.execution_channel,''),COALESCE(t.executor_kind,''),COALESCE(t.executor_metadata,''),COALESCE(t.model_id,'')
		FROM agent_turns t
		JOIN agent_sessions sess ON sess.id=t.session_id
		LEFT JOIN channel_messages trg ON trg.id=t.trigger_message_id
		LEFT JOIN channel_messages bot ON bot.id=t.message_id
		LEFT JOIN channels c ON c.id=COALESCE(trg.channel_id,bot.channel_id,sess.channel_id,t.channel_id)
		WHERE t.agent_id=?`
	args := []any{agentID}
	if !includeQueued {
		q += ` AND t.status<>'queued'`
	}
	if len(cursor) > 0 && cursor[0] != "" {
		q += ` AND (t.created_at,t.id) < (SELECT created_at,id FROM agent_turns WHERE id=?)`
		args = append(args, cursor[0])
	}
	q += ` ORDER BY t.created_at DESC,t.id DESC LIMIT ?`
	args = append(args, limit)
	rows, err := s.auth.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, session, status, input string
		var response, errText, actingUser, channelID, channelName, channelKind, threadRootID sql.NullString
		var created int64
		var finished sql.NullInt64
		var reason string
		var executionKind, executionMode, executionMachineID, executionSSHHostID string
		var executionProjectID, executionWorkspaceID, executionWorkdir, executionActualWorkdir string
		var executionChannel, executorKind, executorMetadata, modelID string
		if err := rows.Scan(&id, &session, &status, &input, &response, &errText, &created, &finished, &actingUser, &channelID, &channelName, &channelKind, &threadRootID, &reason,
			&executionKind, &executionMode, &executionMachineID, &executionSSHHostID,
			&executionProjectID, &executionWorkspaceID, &executionWorkdir, &executionActualWorkdir,
			&executionChannel, &executorKind, &executorMetadata, &modelID); err != nil {
			return nil, err
		}
		var settled any
		if finished.Valid {
			settled = isoTime(finished.Int64)
		}
		item := map[string]any{
			"id": id, "sessionId": session, "status": status, "reason": reason,
			"input": input, "response": nullString(response), "error": nullString(errText),
			"startedAt": isoTime(created), "settledAt": settled,
			"actingUserId": sqlStringValue(actingUser), "channelId": sqlStringValue(channelID),
			"channelName": sqlStringValue(channelName), "channelKind": sqlStringValue(channelKind),
			"threadRootId": sqlStringValue(threadRootID),
		}
		execution := map[string]any{}
		for key, value := range map[string]string{
			"kind": executionKind, "mode": executionMode, "machineId": executionMachineID, "sshHostId": executionSSHHostID,
			"projectId": executionProjectID, "workspaceId": executionWorkspaceID, "workdir": executionWorkdir,
			"actualWorkdir": executionActualWorkdir, "channel": executionChannel, "executorKind": executorKind, "modelId": modelID,
		} {
			if value != "" {
				execution[key] = value
			}
		}
		if executorMetadata != "" {
			var metadata any
			if json.Unmarshal([]byte(executorMetadata), &metadata) == nil {
				execution["executorMetadata"] = metadata
			} else {
				execution["executorMetadata"] = executorMetadata
			}
		}
		if len(execution) > 0 {
			item["execution"] = execution
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Server) agentActivityAPI(ctx context.Context, userID, agentID string, cursor ...string) (map[string]any, error) {
	if _, err := s.auth.GetAgent(ctx, userID, agentID); err != nil {
		return nil, err
	}
	const pageSize = 30
	turns, err := s.agentTurnRows(ctx, agentID, pageSize, false, cursor...)
	if err != nil {
		return nil, err
	}
	var nextCursor any
	if len(turns) == pageSize {
		nextCursor = turns[len(turns)-1]["id"]
	}
	return map[string]any{"turns": turns, "nextCursor": nextCursor}, nil
}

func (s *Server) cancelHostWorkspaceTurnsForInterrupt(ctx context.Context, sessionID, fallbackUserID, turnID string) {
	query := `SELECT id,organization_id,COALESCE(acting_user_id,''),COALESCE(execution_machine_id,''),COALESCE(executor_metadata,'') FROM agent_turns WHERE session_id=? AND status IN ('queued','running','interrupted') AND execution_kind=? AND (status IN ('queued','running') OR host_cancel_settled_at IS NULL)`
	args := []any{sessionID, botExecutionTargetHostWorkspace}
	if turnID != "" {
		query += ` AND id=?`
		args = append(args, turnID)
	}
	rows, err := s.auth.db.QueryContext(ctx, query, args...)
	if err != nil {
		return
	}
	type cancelRow struct {
		id          string
		orgID       string
		actingUser  string
		machineID   string
		metadataRaw string
	}
	pending := []cancelRow{}
	for rows.Next() {
		var row cancelRow
		if rows.Scan(&row.id, &row.orgID, &row.actingUser, &row.machineID, &row.metadataRaw) == nil {
			pending = append(pending, row)
		}
	}
	_ = rows.Close()
	for _, row := range pending {
		if row.actingUser == "" {
			row.actingUser = fallbackUserID
		}
		s.cancelRecoveredHostWorkspaceTurn(ctx, row.id, row.orgID, row.actingUser, row.machineID, row.metadataRaw)
	}
}

func (s *Server) interruptAgentTurnAPI(ctx context.Context, userID, agentID, sessionID, turnID string) (map[string]any, error) {
	if sessionID != "" {
		session, err := s.sessionForUser(ctx, userID, sessionID)
		if err != nil {
			return nil, err
		}
		if agentID != "" && agentID != session.AgentID {
			return nil, newTRPCError("BAD_REQUEST", "agentId does not match session", 400)
		}
		agentID = session.AgentID
	}
	if agentID == "" {
		return nil, newTRPCError("BAD_REQUEST", "sessionId is required", 400)
	}
	if _, err := s.auth.GetAgent(ctx, userID, agentID); err != nil {
		return nil, err
	}
	sessionIDs := map[string]bool{}
	if sessionID != "" {
		sessionIDs[sessionID] = true
	}
	if turnID != "" {
		var sid string
		if err := s.auth.db.QueryRowContext(ctx, `SELECT session_id FROM agent_turns WHERE id=? AND agent_id=?`, turnID, agentID).Scan(&sid); err != nil {
			return nil, newTRPCError("NOT_FOUND", "Turn not found", 404)
		}
		if sessionID != "" && sid != sessionID {
			return nil, newTRPCError("BAD_REQUEST", "turnId does not belong to session", 400)
		}
		sessionIDs[sid] = true
	}
	if len(sessionIDs) == 0 {
		rows, err := s.auth.db.QueryContext(ctx, `SELECT DISTINCT session_id FROM agent_turns WHERE agent_id=? AND status IN ('queued','running')`, agentID)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var sid string
			if rows.Scan(&sid) == nil {
				sessionIDs[sid] = true
			}
		}
		rows.Close()
	}
	now := nowMillis()
	for sid := range sessionIDs {
		runnerInterrupted := false
		if turnID != "" {
			runnerInterrupted = s.botTurns.interruptTurn(sid, turnID)
		} else {
			runnerInterrupted = s.botTurns.interrupt(sid)
		}
		query := `UPDATE agent_turns SET status='interrupted',finished_at=?,updated_at=?,host_cancel_requested_at=CASE WHEN execution_kind=? AND status='running' THEN COALESCE(host_cancel_requested_at,?) ELSE host_cancel_requested_at END,host_cancel_settled_at=CASE WHEN execution_kind=? AND status='running' THEN NULL ELSE host_cancel_settled_at END WHERE session_id=? AND status IN ('queued','running')`
		args := []any{now, now, botExecutionTargetHostWorkspace, now, botExecutionTargetHostWorkspace, sid}
		if turnID != "" {
			query += ` AND id=?`
			args = append(args, turnID)
		}
		if _, err := s.auth.db.ExecContext(ctx, query, args...); err != nil {
			return nil, err
		}
		if !runnerInterrupted {
			s.cancelHostWorkspaceTurnsForInterrupt(ctx, sid, userID, turnID)
		}
	}
	return map[string]any{"interrupted": true}, nil
}

func (s *Server) archiveAgentAPI(ctx context.Context, userID, agentID string) (map[string]any, error) {
	if err := s.auth.archiveAgent(ctx, userID, agentID); err != nil {
		return nil, err
	}
	_, _ = s.interruptAgentTurnAPI(ctx, userID, agentID, "", "")
	return map[string]any{"archived": true}, nil
}

func (s *Server) agentRoutinesAPI(ctx context.Context, userID, agentID string) ([]map[string]any, error) {
	if _, err := s.auth.GetAgent(ctx, userID, agentID); err != nil {
		return nil, err
	}
	rows, err := s.auth.db.QueryContext(ctx, `SELECT id,organization_id,agent_id,created_by_user_id,channel_id,thread_root_id,title,prompt,schedule,triggers,enabled,next_run_at,last_run_at,created_at,updated_at FROM agent_routines WHERE agent_id=? ORDER BY created_at DESC`, agentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, org, agent, createdBy, channel, title, prompt, triggers string
		var thread, schedule sql.NullString
		var enabled int64
		var next, last sql.NullInt64
		var created, updated int64
		if err := rows.Scan(&id, &org, &agent, &createdBy, &channel, &thread, &title, &prompt, &schedule, &triggers, &enabled, &next, &last, &created, &updated); err != nil {
			return nil, err
		}
		out = append(out, map[string]any{"id": id, "organizationId": org, "agentId": agent, "createdByUserId": createdBy, "channelId": channel, "threadRootId": nullString(thread), "title": title, "prompt": prompt, "schedule": nullString(schedule), "triggers": triggers, "enabled": enabled != 0, "nextRunAt": nullIntTime(next), "lastRunAt": nullIntTime(last), "createdAt": isoTime(created), "updatedAt": isoTime(updated)})
	}
	return out, rows.Err()
}

func nullIntTime(v sql.NullInt64) any {
	if !v.Valid {
		return nil
	}
	return isoTime(v.Int64)
}

func agentIDInput(input map[string]any) (string, error) {
	id, _ := input["agentId"].(string)
	id = strings.TrimSpace(id)
	if id == "" {
		return "", newTRPCError("BAD_REQUEST", "agentId is required", 400)
	}
	return id, nil
}

func sqlStringValue(v sql.NullString) any {
	if !v.Valid {
		return nil
	}
	return v.String
}
