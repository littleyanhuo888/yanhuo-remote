package control

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
)

const automationWebhookBodyLimit = 1024 * 1024

func bearerAutomationWebhookToken(header string) string {
	parts := strings.Fields(header)
	if len(parts) == 2 && strings.EqualFold(parts[0], "Bearer") {
		return parts[1]
	}
	return ""
}

func presentedAutomationWebhookToken(r *http.Request) string {
	if token := bearerAutomationWebhookToken(r.Header.Get("Authorization")); token != "" {
		return token
	}
	return r.URL.Query().Get("token")
}

func (s *Server) automationByIDAnyOrg(ctx context.Context, id string) (*automationRow, error) {
	row, err := scanAutomationRow(s.auth.db.QueryRowContext(ctx, `SELECT `+automationColumns+` FROM automations WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return row, err
}

func (s *Server) automationWebhookTriggers(ctx context.Context, automationID string) ([]*automationTriggerRow, error) {
	rows, err := s.auth.db.QueryContext(ctx, `SELECT `+automationTriggerColumns+` FROM automation_triggers WHERE automation_id=? AND kind='webhook' ORDER BY created_at,id`, automationID)
	if err != nil {
		return nil, err
	}
	return scanAutomationTriggersWith(ctx, rows)
}

func webhookPayloadTitle(payload any) string {
	object, ok := payload.(map[string]any)
	if !ok {
		return "Webhook event"
	}
	for _, key := range []string{"title", "name", "type", "event", "action"} {
		if value, ok := object[key].(string); ok && strings.TrimSpace(value) != "" {
			return automationBoundedString(value, 200)
		}
	}
	return "Webhook event"
}

// claimAutomationEventForDispatch is the single-owner handoff for a webhook
// delivery. The synchronous ingress path and the scheduler recovery loop can
// both observe a pending row; only the UPDATE winner may dispatch it.
func (s *Server) claimAutomationEventForDispatch(ctx context.Context, eventID string, now int64) (bool, error) {
	result, err := s.auth.db.ExecContext(ctx, `UPDATE automation_events SET status='processing',dispatch_started_at=? WHERE id=? AND status='pending'`, now, eventID)
	if err != nil {
		return false, err
	}
	affected, err := result.RowsAffected()
	return affected == 1, err
}

func automationEventStatusForOutcome(outcome automationDispatchOutcome) (string, string) {
	switch outcome.Status {
	case "conflict":
		return "failed", "a matching run already exists"
	case "dispatch_failed":
		return "failed", outcome.Error
	case "admission_deferred":
		// Keep the delivery pending: resource/drain deferral is not a terminal
		// webhook failure, and the recovery loop retries it when capacity returns.
		return "pending", outcome.Error
	default:
		return "processed", ""
	}
}

func (s *Server) settleAutomationEvent(ctx context.Context, eventID string, outcome automationDispatchOutcome) error {
	status, errorText := automationEventStatusForOutcome(outcome)
	if status == "pending" {
		_, err := s.auth.db.ExecContext(ctx, `UPDATE automation_events SET status='pending',processed_at=NULL,error=?,dispatch_started_at=NULL WHERE id=?`, nullableNonEmptyString(errorText), eventID)
		return err
	}
	_, err := s.auth.db.ExecContext(ctx, `UPDATE automation_events SET status=?,processed_at=?,error=?,dispatch_started_at=NULL WHERE id=?`, status, nowMillis(), nullableNonEmptyString(errorText), eventID)
	return err
}

func (s *Server) finishAutomationEvent(ctx context.Context, eventID, status, errorText string) error {
	_, err := s.auth.db.ExecContext(ctx, `UPDATE automation_events SET status=?,processed_at=?,error=?,dispatch_started_at=NULL WHERE id=?`, status, nowMillis(), nullableNonEmptyString(errorText), eventID)
	return err
}

// ingestAutomationWebhook authenticates, persists, and dispatches one inbound
// webhook delivery. It is synchronous by design: the event row is committed
// before dispatch starts, so a crash after that point leaves a pending row that
// can be reconciled instead of a delivery that vanished into memory.
func (s *Server) ingestAutomationWebhook(ctx context.Context, automationID, token string, body []byte, idempotencyKey string) (map[string]any, int, error) {
	if !validUUID(automationID) {
		return nil, http.StatusNotFound, newTRPCError("NOT_FOUND", "Automation not found", 404)
	}
	automation, err := s.automationByIDAnyOrg(ctx, automationID)
	if err != nil {
		return nil, http.StatusInternalServerError, err
	}
	if automation == nil {
		return nil, http.StatusNotFound, newTRPCError("NOT_FOUND", "Automation not found", 404)
	}
	triggers, err := s.automationWebhookTriggers(ctx, automationID)
	if err != nil {
		return nil, http.StatusInternalServerError, err
	}
	var trigger *automationTriggerRow
	for _, candidate := range triggers {
		if candidate.SecretHash.Valid && automationWebhookTokenMatches(token, candidate.SecretHash.String) {
			trigger = candidate
			break
		}
	}
	if trigger == nil {
		return nil, http.StatusUnauthorized, newTRPCError("UNAUTHORIZED", "Invalid webhook token", 401)
	}
	var payload any
	if len(strings.TrimSpace(string(body))) > 0 {
		if err := json.Unmarshal(body, &payload); err != nil {
			return nil, http.StatusBadRequest, newTRPCError("BAD_REQUEST", "Webhook body must be valid JSON", 400)
		}
	}
	eventKey := strings.TrimSpace(idempotencyKey)
	if eventKey == "" {
		sum := sha256.Sum256(body)
		eventKey = "sha256:" + hex.EncodeToString(sum[:])
	}
	if len(eventKey) > 200 {
		eventKey = eventKey[:200]
	}
	if s.Draining() {
		// Reject before writing the event so the sender owns the retry while the
		// control plane is shutting down. If the drain begins after this check,
		// the durable pending-event recovery path below still owns the race.
		return nil, http.StatusServiceUnavailable, newTRPCError("SERVICE_UNAVAILABLE", "server is draining; new automation webhook work is not accepted", 503)
	}
	now := nowMillis()
	eventID := uuid.NewString()
	payloadJSON := string(body)
	if strings.TrimSpace(payloadJSON) == "" {
		payloadJSON = "null"
	}
	_, err = s.auth.db.ExecContext(ctx, `INSERT INTO automation_events(id,organization_id,trigger_id,automation_id,event_key,provider,event_type,title,payload,status,created_at,received_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
		eventID, automation.OrganizationID, trigger.ID, automation.ID, eventKey, "webhook", "webhook", webhookPayloadTitle(payload), payloadJSON, "pending", now, now)
	if err != nil {
		if isSQLiteSequenceConflict(err) {
			return map[string]any{"ok": true, "duplicate": true}, http.StatusAccepted, nil
		}
		return nil, http.StatusInternalServerError, err
	}
	claimed, err := s.claimAutomationEventForDispatch(ctx, eventID, now)
	if err != nil {
		return nil, http.StatusInternalServerError, err
	}
	if !claimed {
		// The scheduler recovery loop won the race after the INSERT. It owns
		// this delivery now; acknowledge it rather than double-dispatching.
		return map[string]any{"ok": true, "eventId": eventID, "status": "processing"}, http.StatusAccepted, nil
	}
	if !automation.Enabled || automation.ArchivedAt.Valid {
		_ = s.finishAutomationEvent(ctx, eventID, "processed", "automation disabled")
		return map[string]any{"ok": true, "eventId": eventID, "status": "skipped_disabled"}, http.StatusAccepted, nil
	}
	dispatchCtx, cancel := context.WithTimeout(ctx, 90*time.Second)
	outcome := s.dispatchAutomation(dispatchCtx, automation, automationDispatchCause{
		TriggerID:   sql.NullString{String: trigger.ID, Valid: true},
		EventID:     sql.NullString{String: eventID, Valid: true},
		ResourceKey: sql.NullString{String: eventKey, Valid: true},
	}, payload)
	cancel()
	_ = s.settleAutomationEvent(ctx, eventID, outcome)
	response := map[string]any{"ok": outcome.Status != "conflict", "eventId": eventID, "status": outcome.Status}
	if outcome.RunID != "" {
		response["runId"] = outcome.RunID
	}
	if outcome.Error != "" {
		response["error"] = outcome.Error
	}
	return response, http.StatusAccepted, nil
}

const (
	automationEventRecoveryBatchSize      = 5
	automationEventProcessingStaleAfterMs = 5 * 60 * 1000
)

type automationPendingEvent struct {
	ID           string
	AutomationID string
	TriggerID    string
	EventKey     string
	PayloadJSON  string
}

// recoverPendingAutomationEvents is the durable backstop for webhook deliveries
// whose ingress process crashed, drained, or deferred dispatch for resource
// admission after committing the event row. Claiming is atomic, so this loop
// cannot double-dispatch a delivery still owned by synchronous ingress.
func (s *Server) recoverPendingAutomationEvents(ctx context.Context, now time.Time) error {
	if s.Draining() {
		return nil
	}
	nowMS := now.UnixMilli()
	staleBefore := nowMS - automationEventProcessingStaleAfterMs
	if _, err := s.auth.db.ExecContext(ctx, `UPDATE automation_events SET status='pending',dispatch_started_at=NULL WHERE status='processing' AND COALESCE(dispatch_started_at,received_at,created_at)<?`, staleBefore); err != nil {
		return err
	}
	rows, err := s.auth.db.QueryContext(ctx, `SELECT id,automation_id,trigger_id,event_key,payload FROM automation_events WHERE status='pending' ORDER BY created_at,id LIMIT ?`, automationEventRecoveryBatchSize)
	if err != nil {
		return err
	}
	pending := []automationPendingEvent{}
	for rows.Next() {
		var event automationPendingEvent
		if scanErr := rows.Scan(&event.ID, &event.AutomationID, &event.TriggerID, &event.EventKey, &event.PayloadJSON); scanErr != nil {
			rows.Close()
			return scanErr
		}
		pending = append(pending, event)
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if err := rows.Err(); err != nil {
		return err
	}
	var firstErr error
	for _, event := range pending {
		claimed, err := s.claimAutomationEventForDispatch(ctx, event.ID, nowMillis())
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if !claimed {
			continue
		}
		automation, err := s.automationByIDAnyOrg(ctx, event.AutomationID)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			// A transient store/read failure must not terminally drop user work.
			_ = s.settleAutomationEvent(ctx, event.ID, automationDispatchOutcome{Status: "admission_deferred", Error: "automation lookup failed"})
			continue
		}
		if automation == nil {
			_ = s.finishAutomationEvent(ctx, event.ID, "failed", "automation not found")
			continue
		}
		var triggerCount int
		if err := s.auth.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM automation_triggers WHERE id=? AND automation_id=? AND kind='webhook'`, event.TriggerID, event.AutomationID).Scan(&triggerCount); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			_ = s.settleAutomationEvent(ctx, event.ID, automationDispatchOutcome{Status: "admission_deferred", Error: "webhook trigger lookup failed"})
			continue
		}
		if triggerCount == 0 {
			_ = s.finishAutomationEvent(ctx, event.ID, "failed", "webhook trigger not found")
			continue
		}
		if !automation.Enabled || automation.ArchivedAt.Valid {
			_ = s.finishAutomationEvent(ctx, event.ID, "processed", "automation disabled")
			continue
		}
		var payload any
		if strings.TrimSpace(event.PayloadJSON) != "" {
			if err := json.Unmarshal([]byte(event.PayloadJSON), &payload); err != nil {
				_ = s.finishAutomationEvent(ctx, event.ID, "failed", "stored webhook payload is not valid JSON")
				continue
			}
		}
		dispatchCtx, cancel := context.WithTimeout(ctx, 90*time.Second)
		outcome := s.dispatchAutomation(dispatchCtx, automation, automationDispatchCause{
			TriggerID:   sql.NullString{String: event.TriggerID, Valid: true},
			EventID:     sql.NullString{String: event.ID, Valid: true},
			ResourceKey: sql.NullString{String: event.EventKey, Valid: true},
		}, payload)
		cancel()
		if err := s.settleAutomationEvent(ctx, event.ID, outcome); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func (s *Server) handleAutomationWebhook(w http.ResponseWriter, r *http.Request) {
	if s.mode == ModeCloud {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "云端中继模式不存储自动化 payload 或 webhook secret，该功能仅在桌面本机模式可用。", "code": "FORBIDDEN"})
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	automationID := r.PathValue("automationId")
	token := presentedAutomationWebhookToken(r)
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, automationWebhookBodyLimit+1))
	if err != nil {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "webhook body is too large"})
		return
	}
	if len(body) > automationWebhookBodyLimit {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "webhook body is too large"})
		return
	}
	result, status, err := s.ingestAutomationWebhook(r.Context(), automationID, token, body, r.Header.Get("Idempotency-Key"))
	if err != nil {
		var procedureErr *trpcProcedureError
		if errors.As(err, &procedureErr) {
			writeJSON(w, status, map[string]any{"error": procedureErr.message, "code": procedureErr.code})
			return
		}
		writeJSON(w, status, map[string]any{"error": "webhook processing failed"})
		return
	}
	writeJSON(w, status, result)
}
