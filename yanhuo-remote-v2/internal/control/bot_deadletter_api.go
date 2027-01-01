package control

import (
	"context"
	"net/http"
	"strconv"
	"strings"
)

// bot_deadletter_api.go exposes the RFC §3.4 dead-letter operations surface:
// dead letters must be queryable and manually replayable. Both endpoints are
// session-authenticated and organization-scoped. Rows bound to DM sessions
// are personal: a member cannot ordinarily read or write another user's DM,
// so those rows are visible to — and replayable by — only the submitting
// user. Rows bound to shared channel/agent sessions stay org-visible because
// their prompt text is already visible to channel members, and any member may
// prompt the same session directly.


// botInboxPrivacyFilter batches the privacy classification for a set of
// inbox rows: a row is restricted when its session is DM-kind or cannot be
// resolved (fail closed). Restricted rows are visible to — and replayable
// by — only the submitting user, mirroring the DM-privacy invariant the
// chat-history plane enforces.
func (s *Server) botInboxRestrictedRows(ctx context.Context, rows []*botInboxRow) (map[string]bool, error) {
	restricted := map[string]bool{}
	if len(rows) == 0 {
		return restricted, nil
	}
	sessionIDs := make([]string, 0, len(rows))
	seen := map[string]bool{}
	for _, row := range rows {
		if row.SessionID != "" && !seen[row.SessionID] {
			seen[row.SessionID] = true
			sessionIDs = append(sessionIDs, row.SessionID)
		}
	}
	kindBySession := map[string]string{}
	if len(sessionIDs) > 0 {
		placeholders := make([]string, len(sessionIDs))
		args := make([]any, len(sessionIDs))
		for i, id := range sessionIDs {
			placeholders[i] = "?"
			args[i] = id
		}
		sessionRows, err := s.auth.db.QueryContext(ctx, "SELECT id,kind FROM agent_sessions WHERE id IN ("+strings.Join(placeholders, ",")+")", args...)
		if err != nil {
			return nil, err
		}
		for sessionRows.Next() {
			var id, kind string
			if err := sessionRows.Scan(&id, &kind); err != nil {
				sessionRows.Close()
				return nil, err
			}
			kindBySession[id] = kind
		}
		sessionRows.Close()
		if err := sessionRows.Err(); err != nil {
			return nil, err
		}
	}
	for _, row := range rows {
		kind, resolved := kindBySession[row.SessionID]
		if !resolved || kind == "dm" {
			restricted[row.PromptID] = true
		}
	}
	return restricted, nil
}

func botInboxWireRow(row *botInboxRow) map[string]any {
	wire := map[string]any{
		"promptId":       row.PromptID,
		"organizationId": row.OrganizationID,
		"agentId":        row.AgentID,
		"sessionId":      row.SessionID,
		"status":         row.Status,
		"attempts":       row.Attempts,
		"replayCount":    row.ReplayCount,
		"text":           row.Text,
		"createdAt":      row.CreatedAt,
		"updatedAt":      row.UpdatedAt,
	}
	if row.UserID != "" {
		wire["userId"] = row.UserID
	}
	if row.ChannelID != "" {
		wire["channelId"] = row.ChannelID
	}
	if row.NextRetryAt != nil {
		wire["nextRetryAt"] = *row.NextRetryAt
	}
	if row.DeadLetterReason != nil {
		wire["deadLetterReason"] = *row.DeadLetterReason
	}
	if row.StartedAt != nil {
		wire["startedAt"] = *row.StartedAt
	}
	if row.FinishedAt != nil {
		wire["finishedAt"] = *row.FinishedAt
	}
	return wire
}

// requireBotInboxOrgMembership resolves the target organization (query param
// or the session's active org) and verifies the caller belongs to it.
func (s *Server) requireBotInboxOrgMembership(r *http.Request, userID, organizationID string) (string, bool) {
	organizationID = strings.TrimSpace(organizationID)
	if organizationID == "" {
		return "", false
	}
	member, err := s.auth.IsOrganizationMember(r.Context(), userID, organizationID)
	if err != nil || !member {
		return "", false
	}
	return organizationID, true
}

func (s *Server) handleBotInboxDeadLetters(w http.ResponseWriter, r *http.Request) {
	sess, user, err := s.session(r)
	if err != nil {
		writeJSON(w, 401, map[string]any{"error": "UNAUTHORIZED"})
		return
	}
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	organizationID := strings.TrimSpace(r.URL.Query().Get("organizationId"))
	if organizationID == "" {
		organizationID = sess.ActiveOrganizationID
	}
	resolved, ok := s.requireBotInboxOrgMembership(r, user.ID, organizationID)
	if !ok {
		// 404 rather than 403: the dead-letter inventory must not reveal
		// whether an organization exists to non-members.
		writeJSON(w, 404, map[string]any{"error": "NOT_FOUND"})
		return
	}
	limit := 100
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if parsed, parseErr := strconv.Atoi(raw); parseErr == nil && parsed > 0 {
			limit = parsed
		}
	}
	if limit > 500 {
		limit = 500
	}
	rows, listErr := s.ListBotInboxDeadLetters(r.Context(), resolved, limit)
	if listErr != nil {
		writeJSON(w, 500, map[string]any{"error": "could not list dead letters"})
		return
	}
	restricted, restrictErr := s.botInboxRestrictedRows(r.Context(), rows)
	if restrictErr != nil {
		writeJSON(w, 500, map[string]any{"error": "could not classify dead letters"})
		return
	}
	items := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		if restricted[row.PromptID] && row.UserID != user.ID {
			continue
		}
		items = append(items, botInboxWireRow(row))
	}
	writeJSON(w, 200, map[string]any{"items": items, "organizationId": resolved})
}

func (s *Server) handleBotInboxDeadLetterReplay(w http.ResponseWriter, r *http.Request) {
	_, user, err := s.session(r)
	if err != nil {
		writeJSON(w, 401, map[string]any{"error": "UNAUTHORIZED"})
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	promptID := strings.TrimSpace(r.PathValue("promptId"))
	if promptID == "" {
		writeJSON(w, 400, map[string]any{"error": "promptId is required"})
		return
	}
	row, lookupErr := getBotInboxRow(r.Context(), s.auth.db, promptID)
	if lookupErr != nil {
		writeJSON(w, 500, map[string]any{"error": "could not load dead letter"})
		return
	}
	if row == nil {
		writeJSON(w, 404, map[string]any{"error": "NOT_FOUND"})
		return
	}
	if _, ok := s.requireBotInboxOrgMembership(r, user.ID, row.OrganizationID); !ok {
		writeJSON(w, 404, map[string]any{"error": "NOT_FOUND"})
		return
	}
	restricted, restrictErr := s.botInboxRestrictedRows(r.Context(), []*botInboxRow{row})
	if restrictErr != nil {
		writeJSON(w, 500, map[string]any{"error": "could not classify dead letter"})
		return
	}
	if restricted[row.PromptID] && row.UserID != user.ID {
		// 404 rather than 403: non-owners must not learn that another user's
		// personal dead letter exists at all.
		writeJSON(w, 404, map[string]any{"error": "NOT_FOUND"})
		return
	}
	replayed, replayErr := s.ReplayBotInboxDeadLetter(r.Context(), promptID)
	if replayErr != nil {
		writeJSON(w, 409, map[string]any{"error": replayErr.Error()})
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "item": botInboxWireRow(replayed)})
}
