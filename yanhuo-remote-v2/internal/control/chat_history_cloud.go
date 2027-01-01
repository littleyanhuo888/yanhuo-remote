package control

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
)

const (
	cloudChatMaxPushEvents = 500
	cloudChatMaxPushBytes  = 1024 * 1024
	cloudChatMaxEventBytes = 512 * 1024
	cloudChatMaxSeq        = 2147483647
	cloudChatWorkspaceRows = 20
)

type cloudChatSessionRow struct {
	ID               string
	OrganizationID   string
	CreatedBy        string
	V2WorkspaceID    sql.NullString
	Title            sql.NullString
	Harness          sql.NullString
	HarnessSessionID sql.NullString
	Epoch            sql.NullString
	LastSeq          sql.NullInt64
	Status           sql.NullString
	LastActiveAt     int64
	CreatedAt        int64
	UpdatedAt        int64
}

const cloudChatSessionColumns = `id,organization_id,created_by,v2_workspace_id,title,harness,harness_session_id,epoch,last_seq,status,last_active_at,created_at,updated_at`

func scanCloudChatSession(scanner interface{ Scan(...any) error }) (*cloudChatSessionRow, error) {
	var row cloudChatSessionRow
	if err := scanner.Scan(&row.ID, &row.OrganizationID, &row.CreatedBy, &row.V2WorkspaceID, &row.Title, &row.Harness, &row.HarnessSessionID, &row.Epoch, &row.LastSeq, &row.Status, &row.LastActiveAt, &row.CreatedAt, &row.UpdatedAt); err != nil {
		return nil, err
	}
	return &row, nil
}

func (s *Server) cloudChatSessionByID(ctx context.Context, sessionID string) (*cloudChatSessionRow, error) {
	row, err := scanCloudChatSession(s.auth.db.QueryRowContext(ctx, `SELECT `+cloudChatSessionColumns+` FROM chat_sessions WHERE id=?`, sessionID))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return row, nil
}

func (s *Server) cloudChatWorkspaceExists(ctx context.Context, workspaceID string) bool {
	var count int
	if err := s.auth.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM cloud_workspaces WHERE id=?`, workspaceID).Scan(&count); err != nil {
		return false
	}
	return count > 0
}

func cloudChatAccess(row *cloudChatSessionRow, userID, organizationID string) bool {
	return row != nil && row.OrganizationID == organizationID && row.CreatedBy == userID
}

func cloudChatZStringLength(value string) int {
	// z.string().max() counts JavaScript UTF-16 code units, not bytes or runes.
	length := 0
	for _, r := range value {
		if r > 0xffff {
			length += 2
		} else {
			length++
		}
	}
	return length
}

func cloudChatExactStringInput(input map[string]any, key string, minLength, maxLength int) (string, error) {
	raw, present := input[key]
	if !present || raw == nil {
		return "", newTRPCError("BAD_REQUEST", key+" is required", 400)
	}
	value, ok := raw.(string)
	if !ok {
		return "", newTRPCError("BAD_REQUEST", key+" must be a string", 400)
	}
	length := cloudChatZStringLength(value)
	if length < minLength || length > maxLength {
		return "", newTRPCError("BAD_REQUEST", fmt.Sprintf("%s must be %d-%d characters", key, minLength, maxLength), 400)
	}
	return value, nil
}

var cloudChatUUIDPattern = regexp.MustCompile(`^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$`)

func validZUUIDString(value string) bool {
	return cloudChatUUIDPattern.MatchString(value)
}

func cloudChatExactUUIDInput(input map[string]any, key string) (string, error) {
	raw, present := input[key]
	if !present || raw == nil {
		return "", newTRPCError("BAD_REQUEST", key+" is required", 400)
	}
	value, ok := raw.(string)
	if !ok || !validZUUIDString(value) {
		return "", newTRPCError("BAD_REQUEST", key+" must be a UUID", 400)
	}
	return value, nil
}

func cloudChatAppendJSONString(buffer *bytes.Buffer, value string) {
	// ECMAScript JSON.stringify leaves non-ASCII text (including U+2028/2029)
	// and HTML metacharacters unescaped. encoding/json cannot be configured to
	// do both, so string emission is explicit here; byte length is contract.
	buffer.WriteByte('"')
	for _, r := range value {
		switch r {
		case '"':
			buffer.WriteString(`\"`)
		case '\\':
			buffer.WriteString(`\\`)
		case '\b':
			buffer.WriteString(`\b`)
		case '\f':
			buffer.WriteString(`\f`)
		case '\n':
			buffer.WriteString(`\n`)
		case '\r':
			buffer.WriteString(`\r`)
		case '\t':
			buffer.WriteString(`\t`)
		default:
			if r < 0x20 {
				_, _ = fmt.Fprintf(buffer, `\u%04x`, r)
			} else {
				buffer.WriteRune(r)
			}
		}
	}
	buffer.WriteByte('"')
}

func cloudChatAppendJSON(buffer *bytes.Buffer, value any) error {
	switch typed := value.(type) {
	case nil:
		buffer.WriteString("null")
	case bool:
		if typed {
			buffer.WriteString("true")
		} else {
			buffer.WriteString("false")
		}
	case string:
		cloudChatAppendJSONString(buffer, typed)
	case float64, float32, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, json.Number:
		encoded, err := json.Marshal(typed)
		if err != nil {
			return err
		}
		buffer.Write(encoded)
	case []any:
		buffer.WriteByte('[')
		for index, entry := range typed {
			if index > 0 {
				buffer.WriteByte(',')
			}
			if err := cloudChatAppendJSON(buffer, entry); err != nil {
				return err
			}
		}
		buffer.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(typed))
		for key := range typed {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		buffer.WriteByte('{')
		for index, key := range keys {
			if index > 0 {
				buffer.WriteByte(',')
			}
			cloudChatAppendJSONString(buffer, key)
			buffer.WriteByte(':')
			if err := cloudChatAppendJSON(buffer, typed[key]); err != nil {
				return err
			}
		}
		buffer.WriteByte('}')
	default:
		// Values reaching this path came from decoding request JSON. Keep a
		// fallback for direct in-process tests that use small named structs or
		// typed slices; HTML escaping is irrelevant for those numeric/bool trees.
		var encoded bytes.Buffer
		encoder := json.NewEncoder(&encoded)
		encoder.SetEscapeHTML(false)
		if err := encoder.Encode(value); err != nil {
			return err
		}
		buffer.Write(bytes.TrimSuffix(encoded.Bytes(), []byte("\n")))
	}
	return nil
}

func cloudChatJSON(value any) string {
	var buffer bytes.Buffer
	if err := cloudChatAppendJSON(&buffer, value); err != nil {
		return ""
	}
	return buffer.String()
}

func cloudChatNumber(value any) (float64, bool) {
	switch number := value.(type) {
	case float64:
		return number, true
	case float32:
		return float64(number), true
	case int:
		return float64(number), true
	case int64:
		return float64(number), true
	case json.Number:
		parsed, err := number.Float64()
		return parsed, err == nil
	default:
		return 0, false
	}
}

func cloudChatInteger(value any, min, max int64) (int64, bool) {
	number, ok := cloudChatNumber(value)
	if !ok || math.IsNaN(number) || math.IsInf(number, 0) || math.Trunc(number) != number || number < float64(min) || number > float64(max) {
		return 0, false
	}
	return int64(number), true
}

// Nullable milliseconds helper kept separate because session timestamps in the
// protocol are numbers, while absent/invalid values mean NULL upstream.
func cloudChatNullableMS(value any) sql.NullInt64 {
	number, ok := cloudChatNumber(value)
	if !ok || math.IsNaN(number) || math.IsInf(number, 0) || math.Abs(number) > 8.64e15 {
		// upstream foldEvents uses new Date(ms); values outside the ECMAScript
		// Date time range become Invalid Date and are stored as NULL.
		return sql.NullInt64{}
	}
	return sql.NullInt64{Int64: int64(number), Valid: true}
}

type cloudChatPushedEvent struct {
	Seq   int64
	TS    float64
	Event map[string]any
	Raw   string
}

func parseCloudChatPushEvents(raw any) ([]cloudChatPushedEvent, error) {
	items, ok := raw.([]any)
	if !ok || len(items) == 0 {
		return nil, newTRPCError("BAD_REQUEST", "events must be a non-empty array", 400)
	}
	if len(items) > cloudChatMaxPushEvents {
		return nil, newTRPCError("BAD_REQUEST", "Too many chat events in one push", 400)
	}
	out := make([]cloudChatPushedEvent, 0, len(items))
	for _, entry := range items {
		object, ok := entry.(map[string]any)
		if !ok {
			return nil, newTRPCError("BAD_REQUEST", "each chat event must be an object", 400)
		}
		seq, valid := cloudChatInteger(object["seq"], 1, cloudChatMaxSeq)
		if !valid {
			return nil, newTRPCError("BAD_REQUEST", "event seq must be a positive integer", 400)
		}
		if !cloudChatValidNumber(object["ts"], false, nil, false) {
			return nil, newTRPCError("BAD_REQUEST", "event ts must be a number", 400)
		}
		ts, _ := cloudChatNumber(object["ts"])
		event, ok := object["event"].(map[string]any)
		if !ok {
			return nil, newTRPCError("BAD_REQUEST", "event.event must be an object", 400)
		}
		out = append(out, cloudChatPushedEvent{Seq: seq, TS: ts, Event: event})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Seq < out[j].Seq })
	return out, nil
}

func validateCloudChatPushSizes(events []cloudChatPushedEvent) error {
	// zod validates and normalizes durable events before the byte refinements
	// run. In particular .catch(undefined) fields have already disappeared when
	// upstream measures JSON.stringify(event), so size calculation happens
	// after fold-time validation rather than inside the initial envelope parse.
	totalBytes := 0
	for index := range events {
		encoded := cloudChatJSON(events[index].Event)
		if encoded == "" {
			return newTRPCError("BAD_REQUEST", "event.event must be JSON encodable", 400)
		}
		if len(encoded) > cloudChatMaxEventBytes {
			return newTRPCError("BAD_REQUEST", "A chat event is too large; cut its tool output first", 400)
		}
		totalBytes += len(encoded)
		if totalBytes > cloudChatMaxPushBytes {
			return newTRPCError("BAD_REQUEST", "Too many chat event bytes in one push; send fewer events", 400)
		}
		events[index].Raw = encoded
	}
	return nil
}

type cloudChatFoldedItem struct {
	ItemID     string
	TurnID     string
	Kind       string
	Seq        int64
	FirstSeq   int64
	StartedAt  sql.NullInt64
	Body       map[string]any
	BodyJSON   string
	SearchText string
	BodySize   int
}

type cloudChatFoldedTurn struct {
	TurnID      string
	Seq         int64
	FirstSeq    int64
	Status      string
	StartedAt   sql.NullInt64
	CompletedAt sql.NullInt64
	Usage       any
	UsageJSON   sql.NullString
	Body        map[string]any
	BodyJSON    string
}

type cloudChatSessionState struct {
	Seq   int64
	State map[string]any
}

type cloudChatFoldedBatch struct {
	Items   []cloudChatFoldedItem
	Turns   []cloudChatFoldedTurn
	Session *cloudChatSessionState
	LastSeq int64
}

func cloudChatStringMapString(value any) string {
	text, _ := value.(string)
	return text
}

func cloudChatOneOf(value string, allowed ...string) bool {
	for _, candidate := range allowed {
		if value == candidate {
			return true
		}
	}
	return false
}

func cloudChatValidateItem(item map[string]any) error {
	// Upstream's item schema is a union of the known-item discriminated union
	// and the loose unknown-item schema. A malformed known kind consequently
	// still parses as an unknown item when its common base fields are valid;
	// searchTextForItem is written to tolerate exactly that shape. Validate the
	// base contract here rather than tightening released upstream behavior.
	if id, _ := item["id"].(string); id == "" {
		return fmt.Errorf("item.id is required")
	}
	if kind, _ := item["kind"].(string); kind == "" {
		return fmt.Errorf("item.kind is required")
	}
	if !cloudChatValidNumber(item["startedAtMs"], false, nil, false) {
		return fmt.Errorf("item.startedAtMs must be a number")
	}
	if _, present := item["completedAtMs"]; present {
		if !cloudChatValidNumber(item["completedAtMs"], false, nil, false) {
			return fmt.Errorf("item.completedAtMs must be a number")
		}
	}
	if parent, present := item["parentItemId"]; present {
		value, ok := parent.(string)
		if !ok || value == "" {
			return fmt.Errorf("item.parentItemId must be a non-empty string")
		}
	}
	return nil
}

func cloudChatRequiredString(object map[string]any, key, label string, nonEmpty bool) error {
	value, ok := object[key].(string)
	if !ok || (nonEmpty && value == "") {
		return fmt.Errorf("%s must be a string", label)
	}
	return nil
}

func cloudChatOptionalString(object map[string]any, key, label string, nonEmpty bool) error {
	raw, present := object[key]
	if !present {
		return nil
	}
	value, ok := raw.(string)
	if !ok || (nonEmpty && value == "") {
		return fmt.Errorf("%s must be a string", label)
	}
	return nil
}

func cloudChatOptionalBool(object map[string]any, key, label string) error {
	raw, present := object[key]
	if !present {
		return nil
	}
	if _, ok := raw.(bool); !ok {
		return fmt.Errorf("%s must be a boolean", label)
	}
	return nil
}

func cloudChatValidNumber(raw any, integer bool, minimum *float64, positive bool) bool {
	value, ok := cloudChatNumber(raw)
	if !ok || math.IsNaN(value) || math.IsInf(value, 0) {
		return false
	}
	if integer && value != math.Trunc(value) {
		return false
	}
	if minimum != nil && value < *minimum {
		return false
	}
	if positive && value <= 0 {
		return false
	}
	return true
}

func cloudChatRequiredNumber(object map[string]any, key, label string, integer bool, minimum *float64, positive bool) error {
	if !cloudChatValidNumber(object[key], integer, minimum, positive) {
		return fmt.Errorf("%s must be a valid number", label)
	}
	return nil
}

func cloudChatOptionalNumber(object map[string]any, key, label string, integer bool, minimum *float64, positive bool) error {
	if _, present := object[key]; !present {
		return nil
	}
	if !cloudChatValidNumber(object[key], integer, minimum, positive) {
		return fmt.Errorf("%s must be a valid number", label)
	}
	return nil
}

func cloudChatZero() *float64 {
	value := float64(0)
	return &value
}

func cloudChatValidateUsage(value any) error {
	usage, ok := value.(map[string]any)
	if !ok {
		return fmt.Errorf("turn.usage must be an object")
	}
	for _, key := range []string{"inputTokens", "cachedInputTokens", "outputTokens"} {
		if err := cloudChatRequiredNumber(usage, key, "turn.usage."+key, false, cloudChatZero(), false); err != nil {
			return err
		}
	}
	for _, key := range []string{"cacheWriteInputTokens", "contextUsed", "contextSize", "costUsd"} {
		if err := cloudChatOptionalNumber(usage, key, "turn.usage."+key, false, cloudChatZero(), false); err != nil {
			return err
		}
	}
	if raw, present := usage["granularity"]; present {
		value, ok := raw.(string)
		if !ok || !cloudChatOneOf(value, "turn", "session") {
			return fmt.Errorf("turn.usage.granularity is invalid")
		}
	}
	return nil
}

func cloudChatValidateSessionUsage(value any) bool {
	usage, ok := value.(map[string]any)
	if !ok {
		return false
	}
	if err := cloudChatRequiredNumber(usage, "contextUsed", "turn.sessionUsage.contextUsed", false, cloudChatZero(), false); err != nil {
		return false
	}
	if err := cloudChatRequiredNumber(usage, "contextSize", "turn.sessionUsage.contextSize", false, nil, true); err != nil {
		return false
	}
	if err := cloudChatOptionalNumber(usage, "costUsd", "turn.sessionUsage.costUsd", false, cloudChatZero(), false); err != nil {
		return false
	}
	return true
}

func cloudChatValidateTurnError(value any) error {
	object, ok := value.(map[string]any)
	if !ok {
		return fmt.Errorf("turn.error must be an object")
	}
	if err := cloudChatRequiredString(object, "message", "turn.error.message", false); err != nil {
		return err
	}
	if err := cloudChatOptionalString(object, "detail", "turn.error.detail", false); err != nil {
		return err
	}
	if err := cloudChatOptionalString(object, "loginCommand", "turn.error.loginCommand", false); err != nil {
		return err
	}
	if raw, present := object["kind"]; present {
		kind, ok := raw.(string)
		if !ok || !cloudChatOneOf(kind, "crashed", "timeout", "auth", "network", "model_unavailable", "context_too_long", "refused", "usage_limit", "session_lost", "host_stopped", "unknown") {
			// This enum has zod .catch(undefined) upstream: bad values are
			// normalized away instead of rejecting the whole turn.
			delete(object, "kind")
		}
	}
	return nil
}

func cloudChatValidateTurn(turn map[string]any) error {
	if id, _ := turn["id"].(string); id == "" {
		return fmt.Errorf("turn.id is required")
	}
	status, _ := turn["status"].(string)
	if !cloudChatOneOf(status, "running", "completed", "failed", "interrupted") {
		return fmt.Errorf("turn.status is invalid")
	}
	if raw, present := turn["error"]; present {
		if err := cloudChatValidateTurnError(raw); err != nil {
			return err
		}
	}
	if raw, present := turn["usage"]; present {
		if err := cloudChatValidateUsage(raw); err != nil {
			return err
		}
	}
	if raw, present := turn["sessionUsage"]; present && !cloudChatValidateSessionUsage(raw) {
		// sessionUsage is optional().catch(undefined) upstream.
		delete(turn, "sessionUsage")
	}
	if err := cloudChatRequiredNumber(turn, "startedAtMs", "turn.startedAtMs", false, nil, false); err != nil {
		return err
	}
	if err := cloudChatOptionalNumber(turn, "completedAtMs", "turn.completedAtMs", false, nil, false); err != nil {
		return err
	}
	return nil
}

func cloudChatValidateLabeledOption(value any, label string, requireOptions bool) error {
	object, ok := value.(map[string]any)
	if !ok {
		return fmt.Errorf("%s must be an object", label)
	}
	if err := cloudChatRequiredString(object, "id", label+".id", true); err != nil {
		return err
	}
	if err := cloudChatRequiredString(object, "label", label+".label", false); err != nil {
		return err
	}
	if !requireOptions {
		// Plain select options have only id/label in schema; any other keys are
		// loose unknown fields and are not type-checked upstream.
		return nil
	}
	if err := cloudChatOptionalString(object, "category", label+".category", false); err != nil {
		return err
	}
	if err := cloudChatOptionalString(object, "currentValue", label+".currentValue", false); err != nil {
		return err
	}
	options, ok := object["options"].([]any)
	if !ok {
		return fmt.Errorf("%s.options must be an array", label)
	}
	for _, raw := range options {
		option, ok := raw.(map[string]any)
		if !ok {
			return fmt.Errorf("%s.options entries must be objects", label)
		}
		if err := cloudChatRequiredString(option, "id", label+".options.id", true); err != nil {
			return err
		}
		if err := cloudChatRequiredString(option, "label", label+".options.label", false); err != nil {
			return err
		}
		if err := cloudChatOptionalString(option, "description", label+".options.description", false); err != nil {
			return err
		}
	}
	return nil
}

func cloudChatValidateOptionArray(object map[string]any, key, label string, requireOptions bool) error {
	raw, present := object[key]
	if !present {
		return nil
	}
	values, ok := raw.([]any)
	if !ok {
		return fmt.Errorf("%s must be an array", label)
	}
	for _, value := range values {
		if err := cloudChatValidateLabeledOption(value, label, requireOptions); err != nil {
			return err
		}
	}
	return nil
}

func cloudChatValidateAvailableCommands(session map[string]any) error {
	raw, present := session["availableCommands"]
	if !present {
		return nil
	}
	commands, ok := raw.([]any)
	if !ok {
		return fmt.Errorf("session.availableCommands must be an array")
	}
	for _, rawCommand := range commands {
		command, ok := rawCommand.(map[string]any)
		if !ok {
			return fmt.Errorf("session.availableCommands entries must be objects")
		}
		if err := cloudChatRequiredString(command, "name", "session.availableCommands.name", true); err != nil {
			return err
		}
		if err := cloudChatOptionalString(command, "description", "session.availableCommands.description", false); err != nil {
			return err
		}
		if err := cloudChatOptionalString(command, "hint", "session.availableCommands.hint", false); err != nil {
			return err
		}
		if rawCategory, exists := command["category"]; exists {
			category, ok := rawCategory.(string)
			if !ok || !cloudChatOneOf(category, "native", "mcp") {
				return fmt.Errorf("session.availableCommands.category is invalid")
			}
		}
	}
	return nil
}

func cloudChatValidateUsageLimit(session map[string]any) error {
	raw, present := session["usageLimit"]
	if !present {
		return nil
	}
	limit, ok := raw.(map[string]any)
	if !ok {
		return fmt.Errorf("session.usageLimit must be an object")
	}
	if err := cloudChatRequiredNumber(limit, "hitAtMs", "session.usageLimit.hitAtMs", false, nil, false); err != nil {
		return err
	}
	if err := cloudChatOptionalNumber(limit, "resetsAtMs", "session.usageLimit.resetsAtMs", false, nil, false); err != nil {
		return err
	}
	if err := cloudChatOptionalNumber(limit, "resumesAtMs", "session.usageLimit.resumesAtMs", false, nil, false); err != nil {
		return err
	}
	if err := cloudChatOptionalBool(limit, "resumeAtReset", "session.usageLimit.resumeAtReset"); err != nil {
		return err
	}
	if err := cloudChatOptionalString(limit, "window", "session.usageLimit.window", false); err != nil {
		return err
	}
	return cloudChatOptionalString(limit, "model", "session.usageLimit.model", false)
}

func cloudChatValidateBackgroundTasks(session map[string]any) error {
	raw, present := session["backgroundTasks"]
	if !present {
		return nil
	}
	tasks, ok := raw.([]any)
	if !ok {
		return fmt.Errorf("session.backgroundTasks must be an array")
	}
	for _, rawTask := range tasks {
		task, ok := rawTask.(map[string]any)
		if !ok {
			return fmt.Errorf("session.backgroundTasks entries must be objects")
		}
		if err := cloudChatRequiredString(task, "id", "session.backgroundTasks.id", true); err != nil {
			return err
		}
		kind, _ := task["kind"].(string)
		if !cloudChatOneOf(kind, "process", "subagent") {
			return fmt.Errorf("session.backgroundTasks.kind is invalid")
		}
		if err := cloudChatRequiredString(task, "name", "session.backgroundTasks.name", false); err != nil {
			return err
		}
		if err := cloudChatOptionalString(task, "detail", "session.backgroundTasks.detail", false); err != nil {
			return err
		}
		if err := cloudChatOptionalString(task, "parentId", "session.backgroundTasks.parentId", true); err != nil {
			return err
		}
		if _, ok := task["canStop"].(bool); !ok {
			return fmt.Errorf("session.backgroundTasks.canStop must be a boolean")
		}
		if err := cloudChatOptionalBool(task, "canSteer", "session.backgroundTasks.canSteer"); err != nil {
			return err
		}
		if err := cloudChatOptionalBool(task, "canBackground", "session.backgroundTasks.canBackground"); err != nil {
			return err
		}
		if rawStatus, exists := task["subagentStatus"]; exists {
			status, ok := rawStatus.(string)
			if !ok || !cloudChatOneOf(status, "running", "idle", "stopped", "failed") {
				// This field is optional().catch(undefined) upstream.
				delete(task, "subagentStatus")
			}
		}
		if err := cloudChatRequiredNumber(task, "startedAtMs", "session.backgroundTasks.startedAtMs", false, nil, false); err != nil {
			return err
		}
	}
	return nil
}

func cloudChatValidateSession(session map[string]any) error {
	if !cloudChatOneOf(cloudChatStringMapString(session["status"]), "starting", "running", "awaiting_input", "idle", "not_loaded", "offline", "dead") {
		return fmt.Errorf("session.status is invalid")
	}
	if err := cloudChatRequiredString(session, "harness", "session.harness", true); err != nil {
		return err
	}
	for _, key := range []string{"agentVersion", "title", "modeId", "modelId", "harnessSessionId"} {
		if err := cloudChatOptionalString(session, key, "session."+key, false); err != nil {
			return err
		}
	}
	if err := cloudChatValidateOptionArray(session, "availableModes", "session.availableModes", false); err != nil {
		return err
	}
	if err := cloudChatValidateOptionArray(session, "availableModels", "session.availableModels", false); err != nil {
		return err
	}
	if err := cloudChatValidateAvailableCommands(session); err != nil {
		return err
	}
	if err := cloudChatValidateOptionArray(session, "configOptions", "session.configOptions", true); err != nil {
		return err
	}
	for _, key := range []string{"queuePaused", "queueControls", "queuePausedByLimit", "queuePausedByShutdown", "awaitingBackground"} {
		if err := cloudChatOptionalBool(session, key, "session."+key); err != nil {
			return err
		}
	}
	if err := cloudChatValidateUsageLimit(session); err != nil {
		return err
	}
	return cloudChatValidateBackgroundTasks(session)
}

var (
	cloudChatHiddenBlock      = regexp.MustCompile(`(?s)<superset-context>.*?</superset-context>`)
	cloudChatAttachmentTag    = regexp.MustCompile(`<attachment path="[^"]*"[^>]*/>`)
	cloudChatCamelBoundary    = regexp.MustCompile(`([a-z0-9])([A-Z])`)
	cloudChatCodePunctuation  = regexp.MustCompile(`[/._:()\[\]{}<>` + "`" + `#=-]+`)
	cloudChatWhitespaceSeries = regexp.MustCompile(`\s+`)
)

func cloudChatSliceUTF16(text string, maxUnits int) string {
	units := 0
	for byteIndex, r := range text {
		width := 1
		if r > 0xffff {
			width = 2
		}
		if units+width > maxUnits {
			return text[:byteIndex]
		}
		units += width
	}
	return text
}

func cloudChatSearchTextForItem(item map[string]any) string {
	text := ""
	switch cloudChatStringMapString(item["kind"]) {
	case "user_message":
		parts, _ := item["content"].([]any)
		texts := []string{}
		for _, raw := range parts {
			part, _ := raw.(map[string]any)
			if part == nil || part["type"] != "text" {
				continue
			}
			if hidden, _ := part["hidden"].(bool); hidden {
				continue
			}
			value, _ := part["text"].(string)
			trimmed := strings.TrimSpace(value)
			if strings.HasPrefix(trimmed, "<superset-context>") && strings.HasSuffix(trimmed, "</superset-context>") {
				continue
			}
			texts = append(texts, value)
		}
		text = strings.Join(texts, "\n")
	case "agent_message":
		text, _ = item["text"].(string)
	case "tool_call":
		text, _ = item["title"].(string)
	}
	text = cloudChatHiddenBlock.ReplaceAllString(text, " ")
	text = cloudChatAttachmentTag.ReplaceAllString(text, " ")
	text = strings.TrimSpace(text)
	return cloudChatSliceUTF16(text, 32000)
}

func foldCloudChatEvents(events []cloudChatPushedEvent) (cloudChatFoldedBatch, error) {
	items := map[string]cloudChatFoldedItem{}
	turns := map[string]cloudChatFoldedTurn{}
	batch := cloudChatFoldedBatch{}
	for _, pushed := range events {
		if pushed.Seq > batch.LastSeq {
			batch.LastSeq = pushed.Seq
		}
		eventType, _ := pushed.Event["type"].(string)
		switch eventType {
		case "item":
			item, ok := pushed.Event["item"].(map[string]any)
			turnID, turnOK := pushed.Event["turnId"].(string)
			itemID, idOK := item["id"].(string)
			kind, kindOK := item["kind"].(string)
			if !ok || !turnOK || turnID == "" || !idOK || itemID == "" || !kindOK || kind == "" {
				return batch, newTRPCError("BAD_REQUEST", "item events need item.id, item.kind, and turnId", 400)
			}
			if validateErr := cloudChatValidateItem(item); validateErr != nil {
				return batch, newTRPCError("BAD_REQUEST", validateErr.Error(), 400)
			}
			prior, exists := items[itemID]
			firstSeq := pushed.Seq
			if exists {
				firstSeq = prior.FirstSeq
			}
			bodyJSON := cloudChatJSON(item)
			items[itemID] = cloudChatFoldedItem{
				ItemID: itemID, TurnID: turnID, Kind: kind, Seq: pushed.Seq, FirstSeq: firstSeq,
				StartedAt: cloudChatNullableMS(item["startedAtMs"]), Body: item, BodyJSON: bodyJSON,
				SearchText: cloudChatSearchTextForItem(item), BodySize: len(bodyJSON),
			}
		case "turn":
			turn, ok := pushed.Event["turn"].(map[string]any)
			if !ok {
				return batch, newTRPCError("BAD_REQUEST", "turn events need a turn object", 400)
			}
			if validateErr := cloudChatValidateTurn(turn); validateErr != nil {
				return batch, newTRPCError("BAD_REQUEST", validateErr.Error(), 400)
			}
			turnID, _ := turn["id"].(string)
			status, _ := turn["status"].(string)
			prior, exists := turns[turnID]
			firstSeq := pushed.Seq
			if exists {
				firstSeq = prior.FirstSeq
			}
			usage := turn["usage"]
			usageJSON := sql.NullString{}
			if usage != nil {
				usageJSON = sql.NullString{String: cloudChatJSON(usage), Valid: true}
			}
			turns[turnID] = cloudChatFoldedTurn{
				TurnID: turnID, Seq: pushed.Seq, FirstSeq: firstSeq, Status: status,
				StartedAt: cloudChatNullableMS(turn["startedAtMs"]), CompletedAt: cloudChatNullableMS(turn["completedAtMs"]),
				Usage: usage, UsageJSON: usageJSON, Body: turn, BodyJSON: cloudChatJSON(turn),
			}
		case "session":
			session, ok := pushed.Event["session"].(map[string]any)
			if !ok {
				return batch, newTRPCError("BAD_REQUEST", "session events need a session object", 400)
			}
			if validateErr := cloudChatValidateSession(session); validateErr != nil {
				return batch, newTRPCError("BAD_REQUEST", validateErr.Error(), 400)
			}
			state := map[string]any{}
			for key, value := range session {
				if key == "availableCommands" {
					continue
				}
				state[key] = value
			}
			batch.Session = &cloudChatSessionState{Seq: pushed.Seq, State: state}
		default:
			return batch, newTRPCError("BAD_REQUEST", "event.type must be item, turn, or session", 400)
		}
	}
	for _, item := range items {
		batch.Items = append(batch.Items, item)
	}
	for _, turn := range turns {
		batch.Turns = append(batch.Turns, turn)
	}
	return batch, nil
}

func cloudChatSQLNullString(value sql.NullString) any {
	if !value.Valid {
		return nil
	}
	return value.String
}

func cloudChatSQLNullInt(value sql.NullInt64) any {
	if !value.Valid {
		return nil
	}
	return value.Int64
}

// chatHistoryPushAPI is the cloud-box journal ingest. Although outside the
// RFC's thirty-six read-oriented cases, it is implemented because the cloud
// projection is otherwise write-only test scaffolding. The local bot journal
// remains authoritative for host sessions; this procedure stores only the
// upstream chat_sessions/chat_items/chat_turns projection.
func (s *Server) chatHistoryPushAPI(ctx context.Context, user *User, activeOrganizationID string, input map[string]any) (any, error) {
	organizationID := strings.TrimSpace(activeOrganizationID)
	if err := s.requireChatHistoryOrgMember(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	sessionID, err := cloudChatExactUUIDInput(input, "sessionId")
	if err != nil {
		return nil, err
	}
	workspaceID, err := cloudChatExactUUIDInput(input, "workspaceId")
	if err != nil {
		return nil, err
	}
	harness, err := cloudChatExactStringInput(input, "harness", 1, 100)
	if err != nil {
		return nil, err
	}
	harnessSessionID := sql.NullString{}
	if _, present := input["harnessSessionId"]; present {
		value, err := cloudChatExactStringInput(input, "harnessSessionId", 1, 200)
		if err != nil {
			return nil, err
		}
		harnessSessionID = sql.NullString{String: value, Valid: true}
	}
	epoch, err := cloudChatExactStringInput(input, "epoch", 1, 100)
	if err != nil {
		return nil, err
	}
	events, err := parseCloudChatPushEvents(input["events"])
	if err != nil {
		return nil, err
	}
	folded, err := foldCloudChatEvents(events)
	if err != nil {
		return nil, err
	}
	if err := validateCloudChatPushSizes(events); err != nil {
		return nil, err
	}

	tx, err := s.auth.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	now := nowMillis()
	existing, err := scanCloudChatSession(tx.QueryRowContext(ctx, `SELECT `+cloudChatSessionColumns+` FROM chat_sessions WHERE id=?`, sessionID))
	if errors.Is(err, sql.ErrNoRows) {
		existing = nil
	} else if err != nil {
		return nil, err
	}
	if existing == nil {
		if _, err := tx.ExecContext(ctx, `INSERT INTO chat_sessions(id,organization_id,created_by,v2_workspace_id,harness,harness_session_id,epoch,last_seq,last_active_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
			sessionID, organizationID, user.ID, workspaceID, harness, cloudChatSQLNullString(harnessSessionID), epoch, 0, now, now, now); err != nil {
			return nil, err
		}
		existing = &cloudChatSessionRow{OrganizationID: organizationID, CreatedBy: user.ID, V2WorkspaceID: sql.NullString{String: workspaceID, Valid: true}, Epoch: sql.NullString{String: epoch, Valid: true}, LastSeq: sql.NullInt64{Int64: 0, Valid: true}}
	} else {
		if !cloudChatAccess(existing, user.ID, organizationID) {
			return nil, newTRPCError("NOT_FOUND", "Chat session not found", 404)
		}
		if !existing.V2WorkspaceID.Valid {
			if _, err := tx.ExecContext(ctx, `UPDATE chat_sessions SET v2_workspace_id=? WHERE id=?`, workspaceID, sessionID); err != nil {
				return nil, err
			}
			existing.V2WorkspaceID = sql.NullString{String: workspaceID, Valid: true}
		}
		if existing.V2WorkspaceID.String != workspaceID {
			return nil, newTRPCError("CONFLICT", "This chat moved to another workspace", 409)
		}
		if !existing.Epoch.Valid || existing.Epoch.String != epoch {
			if _, err := tx.ExecContext(ctx, `DELETE FROM chat_items WHERE session_id=?`, sessionID); err != nil {
				return nil, err
			}
			if _, err := tx.ExecContext(ctx, `DELETE FROM chat_turns WHERE session_id=?`, sessionID); err != nil {
				return nil, err
			}
		}
	}

	for _, item := range folded.Items {
		if _, err := tx.ExecContext(ctx, `INSERT INTO chat_items(session_id,item_id,organization_id,created_by,turn_id,kind,seq,first_seq,epoch,started_at,body,search_text,updated_at)
			VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
			ON CONFLICT(session_id,item_id) DO UPDATE SET
				seq=max(chat_items.seq,excluded.seq),
				first_seq=min(chat_items.first_seq,excluded.first_seq),
				turn_id=CASE WHEN excluded.seq>chat_items.seq THEN excluded.turn_id ELSE chat_items.turn_id END,
				kind=CASE WHEN excluded.seq>chat_items.seq THEN excluded.kind ELSE chat_items.kind END,
				started_at=CASE WHEN excluded.seq>chat_items.seq THEN excluded.started_at ELSE chat_items.started_at END,
				body=CASE WHEN excluded.seq>chat_items.seq THEN excluded.body ELSE chat_items.body END,
				search_text=CASE WHEN excluded.seq>chat_items.seq THEN excluded.search_text ELSE chat_items.search_text END,
				updated_at=excluded.updated_at`,
			sessionID, item.ItemID, existing.OrganizationID, existing.CreatedBy, item.TurnID, item.Kind, item.Seq, item.FirstSeq, epoch, cloudChatSQLNullInt(item.StartedAt), item.BodyJSON, item.SearchText, now); err != nil {
			return nil, err
		}
	}
	for _, turn := range folded.Turns {
		if _, err := tx.ExecContext(ctx, `INSERT INTO chat_turns(session_id,turn_id,seq,first_seq,epoch,status,body,started_at,completed_at,usage,updated_at)
			VALUES(?,?,?,?,?,?,?,?,?,?,?)
			ON CONFLICT(session_id,turn_id) DO UPDATE SET
				seq=max(chat_turns.seq,excluded.seq),
				first_seq=min(chat_turns.first_seq,excluded.first_seq),
				status=CASE WHEN excluded.seq>chat_turns.seq THEN excluded.status ELSE chat_turns.status END,
				body=CASE WHEN excluded.seq>chat_turns.seq THEN excluded.body ELSE chat_turns.body END,
				started_at=CASE WHEN excluded.seq>chat_turns.seq THEN excluded.started_at ELSE chat_turns.started_at END,
				completed_at=CASE WHEN excluded.seq>chat_turns.seq THEN excluded.completed_at ELSE chat_turns.completed_at END,
				usage=CASE WHEN excluded.seq>chat_turns.seq THEN excluded.usage ELSE chat_turns.usage END,
				updated_at=excluded.updated_at`,
			sessionID, turn.TurnID, turn.Seq, turn.FirstSeq, epoch, turn.Status, turn.BodyJSON, cloudChatSQLNullInt(turn.StartedAt), cloudChatSQLNullInt(turn.CompletedAt), cloudChatSQLNullString(turn.UsageJSON), now); err != nil {
			return nil, err
		}
	}

	sameEpoch := existing.Epoch.Valid && existing.Epoch.String == epoch
	storedSeq := int64(0)
	if sameEpoch && existing.LastSeq.Valid {
		storedSeq = existing.LastSeq.Int64
	}
	batchIsStale := sameEpoch && folded.LastSeq <= storedSeq
	var freshState map[string]any
	if folded.Session != nil && folded.Session.Seq > storedSeq {
		freshState = folded.Session.State
	}
	lastSeq := folded.LastSeq
	if sameEpoch && storedSeq > lastSeq {
		lastSeq = storedSeq
	}
	nextHarnessSession := cloudChatSQLNullString(harnessSessionID)
	if batchIsStale {
		if existing.HarnessSessionID.Valid {
			nextHarnessSession = existing.HarnessSessionID.String
		} else if harnessSessionID.Valid {
			nextHarnessSession = harnessSessionID.String
		} else {
			nextHarnessSession = nil
		}
	} else if freshState != nil {
		if value, ok := freshState["harnessSessionId"].(string); ok {
			nextHarnessSession = value
		} else if harnessSessionID.Valid {
			nextHarnessSession = harnessSessionID.String
		} else if sameEpoch && existing.HarnessSessionID.Valid {
			nextHarnessSession = existing.HarnessSessionID.String
		} else {
			nextHarnessSession = nil
		}
	} else if harnessSessionID.Valid {
		nextHarnessSession = harnessSessionID.String
	} else if sameEpoch && existing.HarnessSessionID.Valid {
		nextHarnessSession = existing.HarnessSessionID.String
	} else {
		nextHarnessSession = nil
	}
	statusSQL := existing.Status
	titleSQL := existing.Title
	if freshState != nil {
		if value, ok := freshState["status"].(string); ok {
			statusSQL = sql.NullString{String: value, Valid: true}
		}
		if value, present := freshState["title"]; present {
			if text, ok := value.(string); ok {
				titleSQL = sql.NullString{String: text, Valid: true}
			} else {
				titleSQL = sql.NullString{}
			}
		}
	} else if !sameEpoch {
		titleSQL = sql.NullString{}
	}
	lastActive := existing.LastActiveAt
	if !batchIsStale {
		lastActive = now
	}
	if _, err := tx.ExecContext(ctx, `UPDATE chat_sessions SET harness=?,harness_session_id=?,epoch=?,last_seq=?,status=?,title=?,last_active_at=?,updated_at=? WHERE id=?`,
		harness, nextHarnessSession, epoch, lastSeq, cloudChatSQLNullString(statusSQL), cloudChatSQLNullString(titleSQL), lastActive, now, sessionID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return map[string]any{"ackedSeq": folded.LastSeq}, nil
}

type cloudChatStoredEvent struct {
	Seq    int64
	First  int64
	TurnID string
	Body   map[string]any
	Kind   string
	IsTurn bool
}

func scanCloudChatEventRows(rows *sql.Rows, turns bool) ([]cloudChatStoredEvent, error) {
	out := []cloudChatStoredEvent{}
	for rows.Next() {
		var row cloudChatStoredEvent
		var body string
		var turnID sql.NullString
		var kind sql.NullString
		if turns {
			if err := rows.Scan(&row.First, &body); err != nil {
				return nil, err
			}
		} else {
			if err := rows.Scan(&row.First, &turnID, &kind, &body); err != nil {
				return nil, err
			}
			row.TurnID = turnID.String
			row.Kind = kind.String
		}
		if err := json.Unmarshal([]byte(body), &row.Body); err != nil {
			return nil, err
		}
		row.Seq = row.First
		row.IsTurn = turns
		out = append(out, row)
	}
	return out, rows.Err()
}

func cloudChatWireEvent(row cloudChatStoredEvent) map[string]any {
	if row.IsTurn {
		return map[string]any{"seq": row.Seq, "event": map[string]any{"type": "turn", "turn": row.Body}}
	}
	return map[string]any{"seq": row.Seq, "event": map[string]any{"type": "item", "item": row.Body, "turnId": row.TurnID}}
}

func sortCloudEventsAscending(events []cloudChatStoredEvent) {
	sort.SliceStable(events, func(i, j int) bool { return events[i].Seq < events[j].Seq })
}

func (s *Server) cloudChatEventsAPI(ctx context.Context, user *User, activeOrganizationID string, session *cloudChatSessionRow, input map[string]any) (any, error) {
	if !cloudChatAccess(session, user.ID, strings.TrimSpace(activeOrganizationID)) {
		return nil, newTRPCError("NOT_FOUND", "Chat session not found", 404)
	}
	if !session.V2WorkspaceID.Valid || !s.cloudChatWorkspaceExists(ctx, session.V2WorkspaceID.String) {
		return map[string]any{"epoch": nil, "events": []map[string]any{}, "nextAfterSeq": nil, "nextBeforeSeq": nil}, nil
	}
	limit, err := chatHistoryLimit(input, 500)
	if err != nil {
		return nil, err
	}
	if limit < 1 {
		return nil, newTRPCError("BAD_REQUEST", "limit must be between 1 and 1000", 400)
	}
	latest := false
	if raw, exists := input["latest"]; exists {
		value, ok := raw.(bool)
		if !ok {
			return nil, newTRPCError("BAD_REQUEST", "latest must be a boolean", 400)
		}
		latest = value
	}
	beforeSeq, err := positiveSequenceInput(input, "beforeSeq")
	if err != nil {
		return nil, err
	}
	afterSeq, err := nonNegativeSequenceInput(input, "afterSeq")
	if err != nil {
		return nil, err
	}
	if !latest {
		after := int64(0)
		if afterSeq != nil {
			after = *afterSeq
		}
		itemRows, err := s.auth.db.QueryContext(ctx, `SELECT first_seq,turn_id,kind,body FROM chat_items WHERE session_id=? AND first_seq>? ORDER BY first_seq ASC LIMIT ?`, session.ID, after, limit)
		if err != nil {
			return nil, err
		}
		items, scanErr := scanCloudChatEventRows(itemRows, false)
		closeErr := itemRows.Close()
		if scanErr != nil {
			return nil, scanErr
		}
		if closeErr != nil {
			return nil, closeErr
		}
		turnRows, err := s.auth.db.QueryContext(ctx, `SELECT first_seq,body FROM chat_turns WHERE session_id=? AND first_seq>? ORDER BY first_seq ASC LIMIT ?`, session.ID, after, limit)
		if err != nil {
			return nil, err
		}
		turns, scanErr := scanCloudChatEventRows(turnRows, true)
		closeErr = turnRows.Close()
		if scanErr != nil {
			return nil, scanErr
		}
		if closeErr != nil {
			return nil, closeErr
		}
		combined := append(items, turns...)
		sortCloudEventsAscending(combined)
		if len(combined) > limit {
			combined = combined[:limit]
		}
		events := make([]map[string]any, 0, len(combined))
		for _, row := range combined {
			events = append(events, cloudChatWireEvent(row))
		}
		var nextAfter any
		if len(events) == limit && len(combined) > 0 {
			nextAfter = combined[len(combined)-1].Seq
		}
		var epoch any
		if session.Epoch.Valid {
			epoch = session.Epoch.String
		}
		return map[string]any{"epoch": epoch, "events": events, "nextAfterSeq": nextAfter, "nextBeforeSeq": nil}, nil
	}

	clause := ``
	args := []any{session.ID}
	if beforeSeq != nil {
		clause = ` AND first_seq<?`
		args = append(args, *beforeSeq)
	}
	itemRows, err := s.auth.db.QueryContext(ctx, `SELECT first_seq,turn_id,kind,body FROM chat_items WHERE session_id=?`+clause+` ORDER BY first_seq DESC LIMIT ?`, append(args, limit)...)
	if err != nil {
		return nil, err
	}
	items, scanErr := scanCloudChatEventRows(itemRows, false)
	closeErr := itemRows.Close()
	if scanErr != nil {
		return nil, scanErr
	}
	if closeErr != nil {
		return nil, closeErr
	}
	turnRows, err := s.auth.db.QueryContext(ctx, `SELECT first_seq,body FROM chat_turns WHERE session_id=?`+clause+` ORDER BY first_seq DESC LIMIT ?`, append(args, limit)...)
	if err != nil {
		return nil, err
	}
	turns, scanErr := scanCloudChatEventRows(turnRows, true)
	closeErr = turnRows.Close()
	if scanErr != nil {
		return nil, scanErr
	}
	if closeErr != nil {
		return nil, closeErr
	}
	combined := append(items, turns...)
	sort.SliceStable(combined, func(i, j int) bool { return combined[i].Seq > combined[j].Seq })
	if len(combined) > limit {
		combined = combined[:limit]
	}
	full := len(combined) == limit
	shownTurns := map[string]bool{}
	missing := map[string]bool{}
	for _, row := range combined {
		if row.IsTurn {
			if id, ok := row.Body["id"].(string); ok {
				shownTurns[id] = true
			}
		}
	}
	for _, row := range combined {
		if !row.IsTurn && row.TurnID != "" && !shownTurns[row.TurnID] {
			missing[row.TurnID] = true
		}
	}
	earlier := []cloudChatStoredEvent{}
	if len(missing) > 0 {
		ids := make([]string, 0, len(missing))
		for id := range missing {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		placeholders := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
		queryArgs := []any{session.ID}
		for _, id := range ids {
			queryArgs = append(queryArgs, id)
		}
		missingRows, err := s.auth.db.QueryContext(ctx, `SELECT first_seq,body FROM chat_turns WHERE session_id=? AND turn_id IN (`+placeholders+`)`, queryArgs...)
		if err != nil {
			return nil, err
		}
		earlier, scanErr = scanCloudChatEventRows(missingRows, true)
		closeErr = missingRows.Close()
		if scanErr != nil {
			return nil, scanErr
		}
		if closeErr != nil {
			return nil, closeErr
		}
	}
	display := append(earlier, combined...)
	sortCloudEventsAscending(display)
	events := make([]map[string]any, 0, len(display))
	for _, row := range display {
		events = append(events, cloudChatWireEvent(row))
	}
	var nextBefore any
	if full && len(combined) > 0 {
		nextBefore = combined[len(combined)-1].Seq
	}
	var epoch any
	if session.Epoch.Valid {
		epoch = session.Epoch.String
	}
	return map[string]any{"epoch": epoch, "events": events, "nextAfterSeq": nil, "nextBeforeSeq": nextBefore}, nil
}

func (s *Server) cloudChatOfWorkspaceAPI(ctx context.Context, user *User, organizationID, workspaceID string) (any, error) {
	member, err := s.auth.IsOrganizationMember(ctx, user.ID, organizationID)
	if err != nil {
		return nil, err
	}
	if !member {
		return nil, newTRPCError("FORBIDDEN", "Not a member of this organization", 403)
	}
	rows, err := s.auth.db.QueryContext(ctx, `SELECT id,title,harness,last_active_at FROM chat_sessions WHERE v2_workspace_id=? AND organization_id=? AND created_by=? AND epoch IS NOT NULL ORDER BY last_active_at DESC LIMIT ?`, workspaceID, organizationID, user.ID, cloudChatWorkspaceRows)
	if err != nil {
		return nil, err
	}
	out := []map[string]any{}
	for rows.Next() {
		var id, harness sql.NullString
		var title sql.NullString
		var lastActive int64
		var sessionID string
		if scanErr := rows.Scan(&sessionID, &title, &harness, &lastActive); scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		_ = id
		out = append(out, map[string]any{"id": sessionID, "title": cloudChatSQLNullString(title), "harness": cloudChatSQLNullString(harness), "lastActiveAt": isoTime(lastActive)})
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	return out, rows.Err()
}

func cloudChatSplitQuery(query string) string {
	query = cloudChatCamelBoundary.ReplaceAllString(query, `$1 $2`)
	query = cloudChatCodePunctuation.ReplaceAllString(query, " ")
	query = cloudChatWhitespaceSeries.ReplaceAllString(query, " ")
	return strings.TrimSpace(query)
}

func cloudChatTextScore(text string, terms []string) float64 {
	lower := strings.ToLower(text)
	score := 0.0
	for _, term := range terms {
		count := strings.Count(lower, term)
		if count == 0 {
			return 0
		}
		score += float64(count)
	}
	if score == 0 {
		return 0
	}
	return score + 1.0/float64(len([]rune(text))+1)
}

func cloudChatHeadline(text string, terms []string) string {
	compact := strings.Join(strings.Fields(strings.TrimSpace(text)), " ")
	if compact == "" {
		return ""
	}
	lower := strings.ToLower(compact)
	best := -1
	bestTerm := ""
	for _, term := range terms {
		index := strings.Index(lower, term)
		if index >= 0 && (best < 0 || index < best) {
			best = index
			bestTerm = term
		}
	}
	if best < 0 {
		return compactChatHistoryText(compact, 120)
	}
	start := best - 48
	if start < 0 {
		start = 0
	}
	end := best + len(bestTerm) + 72
	if end > len(compact) {
		end = len(compact)
	}
	snippet := compact[start:end]
	insert := best - start
	snippet = snippet[:insert] + "«" + snippet[insert:insert+len(bestTerm)] + "»" + snippet[insert+len(bestTerm):]
	if start > 0 {
		snippet = "…" + snippet
	}
	if end < len(compact) {
		snippet += "…"
	}
	return snippet
}

func (s *Server) cloudChatSearchAPI(ctx context.Context, user *User, organizationID, rawQuery string, limit int) ([]map[string]any, error) {
	query := cloudChatSplitQuery(rawQuery)
	if query == "" {
		return []map[string]any{}, nil
	}
	terms := []string{}
	for _, term := range strings.Split(strings.ToLower(query), " ") {
		if term != "" {
			terms = append(terms, term)
		}
	}
	rows, err := s.auth.db.QueryContext(ctx, `SELECT i.session_id,i.item_id,i.kind,i.search_text,i.first_seq,s.title,s.harness,s.harness_session_id,s.v2_workspace_id,s.last_active_at FROM chat_items i JOIN chat_sessions s ON s.id=i.session_id WHERE i.created_by=? AND i.organization_id=? AND i.search_text<>'' ORDER BY s.last_active_at DESC LIMIT 5000`, user.ID, organizationID)
	if err != nil {
		return nil, err
	}
	type hit struct {
		sessionID, itemID, kind, text string
		firstSeq                      int64
		title, harness, harnessSID    sql.NullString
		workspace                     sql.NullString
		lastActive                    int64
		score                         float64
	}
	bestBySession := map[string]hit{}
	copies := map[string]string{}
	for rows.Next() {
		var row hit
		var title, harness, harnessSID, workspace sql.NullString
		if scanErr := rows.Scan(&row.sessionID, &row.itemID, &row.kind, &row.text, &row.firstSeq, &title, &harness, &harnessSID, &workspace, &row.lastActive); scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		row.title, row.harness, row.harnessSID, row.workspace = title, harness, harnessSID, workspace
		// Postgres indexes and headlines chat_search_text(search_text); that
		// helper performs the same camel/code punctuation split as the query.
		// Apply it before matching so code identifiers remain searchable in the
		// SQLite projection too. English stemming itself remains an documented
		// upstream-database difference.
		row.text = cloudChatSplitQuery(row.text)
		row.score = cloudChatTextScore(row.text, terms)
		if row.score <= 0 {
			continue
		}
		copyKey := cloudChatSQLNullString(harness)
		if copyKey == nil {
			copyKey = ""
		}
		key := copyKey.(string) + "\x00"
		if harnessSID.Valid {
			key += harnessSID.String
		} else {
			key += row.sessionID
		}
		copies[row.sessionID] = key
		if existing, ok := bestBySession[row.sessionID]; !ok || row.score > existing.score || (row.score == existing.score && row.firstSeq > existing.firstSeq) {
			bestBySession[row.sessionID] = row
		}
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	bestByCopy := map[string]hit{}
	for _, row := range bestBySession {
		key := copies[row.sessionID]
		if existing, ok := bestByCopy[key]; !ok || row.score > existing.score || (row.score == existing.score && row.lastActive > existing.lastActive) {
			bestByCopy[key] = row
		}
	}
	hits := []hit{}
	for _, row := range bestByCopy {
		hits = append(hits, row)
	}
	sort.Slice(hits, func(i, j int) bool {
		if hits[i].score == hits[j].score {
			return hits[i].lastActive > hits[j].lastActive
		}
		return hits[i].score > hits[j].score
	})
	if len(hits) > limit {
		hits = hits[:limit]
	}
	out := make([]map[string]any, 0, len(hits))
	for _, row := range hits {
		out = append(out, map[string]any{
			"sessionId":        row.sessionID,
			"itemId":           row.itemID,
			"kind":             row.kind,
			"title":            cloudChatSQLNullString(row.title),
			"harness":          cloudChatSQLNullString(row.harness),
			"harnessSessionId": cloudChatSQLNullString(row.harnessSID),
			"workspaceId":      cloudChatSQLNullString(row.workspace),
			"lastActiveAt":     isoTime(row.lastActive),
			"snippet":          cloudChatHeadline(row.text, terms),
			"score":            row.score,
		})
	}
	return out, nil
}

func (s *Server) chatHistorySyncEnabledAPI() map[string]any {
	// Self-host has no separate metered cloud-box fleet, so every signed-in
	// user may keep cloud chat content here when a cloud workspace exists.
	return map[string]any{"enabled": true, "checkpointGapMs": 3000}
}
