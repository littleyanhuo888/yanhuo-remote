package control

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
)

const (
	routineTitleMax       = 120
	routinePromptMax      = 4000
	routineTriggersMax    = 5
	routineMinIntervalMS  = 60 * 60 * 1000
	routineMissedGraceMS  = 5 * 60 * 1000
	routineDueBatch       = 50
	routineScheduleProbes = 24
)

type agentRoutineSchedule struct {
	DTStart  time.Time
	RRule    *string
	Timezone string
}

type agentRoutineTrigger struct {
	ConnectionID *string
	Config       map[string]any
}

type agentRoutineRow struct {
	ID              string
	OrganizationID  string
	AgentID         string
	CreatedByUserID string
	ChannelID       string
	ThreadRootID    *string
	Title           string
	Prompt          string
	Schedule        *agentRoutineSchedule
	Triggers        []agentRoutineTrigger
	Enabled         bool
	NextRunAt       *int64
	LastRunAt       *int64
	CreatedAt       int64
	UpdatedAt       int64
}

func parseAgentRoutineSchedule(raw sql.NullString) (*agentRoutineSchedule, error) {
	if !raw.Valid || strings.TrimSpace(raw.String) == "" || strings.TrimSpace(raw.String) == "null" {
		return nil, nil
	}
	var value struct {
		DTStart  string  `json:"dtstart"`
		RRule    *string `json:"rrule"`
		Timezone string  `json:"timezone"`
	}
	if err := json.Unmarshal([]byte(raw.String), &value); err != nil {
		return nil, err
	}
	dtstart, err := time.Parse(time.RFC3339, value.DTStart)
	if err != nil {
		return nil, err
	}
	return &agentRoutineSchedule{DTStart: dtstart, RRule: value.RRule, Timezone: value.Timezone}, nil
}

func parseAgentRoutineTriggers(raw string) ([]agentRoutineTrigger, error) {
	if strings.TrimSpace(raw) == "" {
		raw = "[]"
	}
	var encoded []struct {
		ConnectionID *string        `json:"connectionId"`
		Config       map[string]any `json:"config"`
	}
	if err := json.Unmarshal([]byte(raw), &encoded); err != nil {
		return nil, err
	}
	out := make([]agentRoutineTrigger, 0, len(encoded))
	for _, trigger := range encoded {
		if trigger.Config == nil {
			trigger.Config = map[string]any{}
		}
		out = append(out, agentRoutineTrigger{ConnectionID: trigger.ConnectionID, Config: trigger.Config})
	}
	return out, nil
}

func scanAgentRoutine(scanner interface{ Scan(...any) error }) (*agentRoutineRow, error) {
	var row agentRoutineRow
	var threadRootID, scheduleRaw sql.NullString
	var triggersRaw string
	var enabled int
	var nextRunAt, lastRunAt sql.NullInt64
	if err := scanner.Scan(&row.ID, &row.OrganizationID, &row.AgentID, &row.CreatedByUserID, &row.ChannelID, &threadRootID, &row.Title, &row.Prompt, &scheduleRaw, &triggersRaw, &enabled, &nextRunAt, &lastRunAt, &row.CreatedAt, &row.UpdatedAt); err != nil {
		return nil, err
	}
	row.ThreadRootID = nullString(threadRootID)
	row.Enabled = enabled != 0
	row.NextRunAt = nullInt(nextRunAt)
	row.LastRunAt = nullInt(lastRunAt)
	schedule, err := parseAgentRoutineSchedule(scheduleRaw)
	if err != nil {
		return nil, err
	}
	row.Schedule = schedule
	triggers, err := parseAgentRoutineTriggers(triggersRaw)
	if err != nil {
		return nil, err
	}
	row.Triggers = triggers
	return &row, nil
}

const agentRoutineSelect = `SELECT id,organization_id,agent_id,created_by_user_id,channel_id,thread_root_id,title,prompt,schedule,triggers,enabled,next_run_at,last_run_at,created_at,updated_at FROM agent_routines`

func (s *Server) agentRoutineByID(ctx context.Context, routineID string) (*agentRoutineRow, error) {
	row, err := scanAgentRoutine(s.auth.db.QueryRowContext(ctx, agentRoutineSelect+` WHERE id=?`, routineID))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return row, err
}

func (s *Server) requireAgentRoutineAccess(ctx context.Context, userID, routineID string) (*agentRoutineRow, error) {
	if !validUUID(routineID) {
		return nil, newTRPCError("NOT_FOUND", "Routine not found", 404)
	}
	routine, err := s.agentRoutineByID(ctx, routineID)
	if err != nil {
		return nil, err
	}
	if routine == nil {
		return nil, newTRPCError("NOT_FOUND", "Routine not found", 404)
	}
	agent, err := s.auth.agentByID(ctx, routine.AgentID)
	if err != nil {
		return nil, newTRPCError("NOT_FOUND", "Routine not found", 404)
	}
	member, err := s.auth.IsOrganizationMember(ctx, userID, agent.OrganizationID)
	if err != nil {
		return nil, err
	}
	// This control plane currently models every organization member as able to
	// manage an agent (agent.get exposes canManage:true). Preserve the upstream
	// privacy rule as closely as that model allows: organization members manage,
	// outsiders never learn whether the routine exists.
	if !member {
		return nil, newTRPCError("NOT_FOUND", "Routine not found", 404)
	}
	return routine, nil
}

func agentRoutineScheduleWire(schedule *agentRoutineSchedule) any {
	if schedule == nil {
		return nil
	}
	var rrule any
	if schedule.RRule != nil {
		rrule = *schedule.RRule
	}
	return map[string]any{"dtstart": schedule.DTStart.UTC(), "rrule": rrule, "timezone": schedule.Timezone}
}

func (s *Server) agentRoutineWatching(ctx context.Context, routines []*agentRoutineRow) (map[string][]map[string]any, map[string]map[string]any, error) {
	channelIDs := map[string]bool{}
	for _, routine := range routines {
		channelIDs[routine.ChannelID] = true
		for _, trigger := range routine.Triggers {
			if trigger.Config["kind"] == "channel_message" {
				if id, ok := trigger.Config["channelId"].(string); ok && id != "" {
					channelIDs[id] = true
				}
			}
		}
	}
	rooms := map[string]map[string]any{}
	for id := range channelIDs {
		var name, kind string
		if err := s.auth.db.QueryRowContext(ctx, `SELECT name,kind FROM channels WHERE id=?`, id).Scan(&name, &kind); err == nil {
			rooms[id] = map[string]any{"name": name, "kind": kind}
		}
	}
	watching := map[string][]map[string]any{}
	for _, routine := range routines {
		items := []map[string]any{}
		for _, trigger := range routine.Triggers {
			config := trigger.Config
			if config["kind"] == "channel_message" {
				channelID, _ := config["channelId"].(string)
				room := rooms[channelID]
				name := ""
				if room != nil {
					name, _ = room["name"].(string)
				}
				include, _ := config["includeThreadReplies"].(bool)
				items = append(items, map[string]any{"kind": "channel", "name": name, "includeThreadReplies": include})
				continue
			}
			provider, _ := config["kind"].(string)
			item := map[string]any{"kind": "event", "provider": provider, "event": config["event"], "repositories": []any{}}
			if provider == "github" {
				if repositories, ok := config["repositories"].(map[string]any); ok {
					if mode, _ := repositories["mode"].(string); mode == "list" {
						if ids, ok := repositories["ids"].([]any); ok {
							item["repositories"] = ids
						}
					}
				}
			}
			items = append(items, item)
		}
		watching[routine.ID] = items
	}
	return watching, rooms, nil
}

func (s *Server) agentRoutineWireRows(ctx context.Context, rows []*agentRoutineRow) ([]map[string]any, error) {
	watching, rooms, err := s.agentRoutineWatching(ctx, rows)
	if err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(rows))
	for _, routine := range rows {
		room := rooms[routine.ChannelID]
		kind := "channel"
		name := ""
		if room != nil {
			kind, _ = room["kind"].(string)
			name, _ = room["name"].(string)
		}
		out = append(out, map[string]any{
			"id":              routine.ID,
			"title":           routine.Title,
			"prompt":          routine.Prompt,
			"schedule":        agentRoutineScheduleWire(routine.Schedule),
			"enabled":         routine.Enabled,
			"nextRunAt":       nullIntTime(sql.NullInt64{Int64: valueOrZero(routine.NextRunAt), Valid: routine.NextRunAt != nil}),
			"lastRunAt":       nullIntTime(sql.NullInt64{Int64: valueOrZero(routine.LastRunAt), Valid: routine.LastRunAt != nil}),
			"createdByUserId": routine.CreatedByUserID,
			"room": map[string]any{
				"channelId": routine.ChannelID,
				"kind":      kind,
				"name":      name,
				"inThread":  routine.ThreadRootID != nil,
			},
			"watching": watching[routine.ID],
		})
	}
	return out, nil
}

func valueOrZero(value *int64) int64 {
	if value == nil {
		return 0
	}
	return *value
}

func (s *Server) agentRoutineListAPI(ctx context.Context, userID, agentID string) ([]map[string]any, error) {
	if !validUUID(agentID) {
		return nil, newTRPCError("BAD_REQUEST", "agentId must be a valid UUID", 400)
	}
	if _, err := s.auth.GetAgent(ctx, userID, agentID); err != nil {
		return nil, err
	}
	rows, err := s.auth.db.QueryContext(ctx, agentRoutineSelect+` WHERE agent_id=? ORDER BY created_at DESC`, agentID)
	if err != nil {
		return nil, err
	}
	routines := []*agentRoutineRow{}
	for rows.Next() {
		routine, scanErr := scanAgentRoutine(rows)
		if scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		routines = append(routines, routine)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return s.agentRoutineWireRows(ctx, routines)
}

func nextAgentRoutineRun(schedule *agentRoutineSchedule, after time.Time) (*time.Time, error) {
	if schedule == nil {
		return nil, nil
	}
	if schedule.RRule == nil {
		if schedule.DTStart.After(after) {
			out := schedule.DTStart
			return &out, nil
		}
		return nil, nil
	}
	return automationNextOccurrenceAfter(*schedule.RRule, schedule.DTStart, schedule.Timezone, after)
}

func validateAgentRoutineScheduleInput(raw any) (*agentRoutineSchedule, error) {
	object, ok := raw.(map[string]any)
	if !ok {
		return nil, newTRPCError("BAD_REQUEST", "schedule must be an object or null", 400)
	}
	dtstartRaw, present := object["dtstart"]
	if !present {
		return nil, newTRPCError("BAD_REQUEST", "schedule.dtstart is required", 400)
	}
	dtstartText, ok := dtstartRaw.(string)
	if !ok {
		return nil, newTRPCError("BAD_REQUEST", "schedule.dtstart must be an ISO timestamp", 400)
	}
	dtstart, err := time.Parse(time.RFC3339, dtstartText)
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", "schedule.dtstart must be an ISO timestamp", 400)
	}
	rruleRaw, present := object["rrule"]
	if !present {
		return nil, newTRPCError("BAD_REQUEST", "schedule.rrule is required", 400)
	}
	var rrule *string
	if rruleRaw != nil {
		text, ok := rruleRaw.(string)
		if !ok || strings.TrimSpace(text) == "" || len(text) > 500 {
			return nil, newTRPCError("BAD_REQUEST", "schedule.rrule must be null or 1-500 characters", 400)
		}
		text = strings.TrimSpace(text)
		rrule = &text
	}
	timezoneRaw, present := object["timezone"]
	if !present {
		return nil, newTRPCError("BAD_REQUEST", "schedule.timezone is required", 400)
	}
	timezone, ok := timezoneRaw.(string)
	timezone = strings.TrimSpace(timezone)
	if !ok || timezone == "" || len(timezone) > 64 {
		return nil, newTRPCError("BAD_REQUEST", "schedule.timezone is required", 400)
	}
	return &agentRoutineSchedule{DTStart: dtstart, RRule: rrule, Timezone: timezone}, nil
}

func agentRoutineProblem(schedule *agentRoutineSchedule, triggerCount int, now time.Time) string {
	if schedule == nil {
		if triggerCount > 0 {
			return ""
		}
		return "nothing_to_do"
	}
	runs := []time.Time{}
	after := now
	for i := 0; i < routineScheduleProbes; i++ {
		next, err := nextAgentRoutineRun(schedule, after)
		if err != nil {
			return "invalid_schedule"
		}
		if next == nil {
			break
		}
		runs = append(runs, *next)
		after = *next
	}
	if len(runs) == 0 {
		return "in_the_past"
	}
	for i := 1; i < len(runs); i++ {
		if runs[i].Sub(runs[i-1]).Milliseconds() < routineMinIntervalMS {
			return "too_frequent"
		}
	}
	return ""
}

func agentRoutineProblemError(problem string) error {
	switch problem {
	case "nothing_to_do":
		return newTRPCError("BAD_REQUEST", "A routine needs a schedule or something to watch.", 400)
	case "invalid_schedule":
		return newTRPCError("BAD_REQUEST", "This schedule isn't valid.", 400)
	case "too_frequent":
		return newTRPCError("BAD_REQUEST", "A routine can run at most once an hour.", 400)
	case "in_the_past":
		return newTRPCError("BAD_REQUEST", "This schedule has no runs left.", 400)
	default:
		return nil
	}
}

func agentRoutineNextRunFor(routine *agentRoutineRow, now time.Time) *time.Time {
	if !routine.Enabled || routine.Schedule == nil {
		return nil
	}
	floor := now.Add(-routineMissedGraceMS * time.Millisecond)
	after := floor
	if routine.LastRunAt != nil {
		last := time.UnixMilli(*routine.LastRunAt)
		if last.After(floor) {
			after = last
		}
	}
	next, err := nextAgentRoutineRun(routine.Schedule, after)
	if err != nil {
		return nil
	}
	return next
}

func (s *Server) agentRoutineChanged(ctx context.Context, routineID string) error {
	routine, err := s.agentRoutineByID(ctx, routineID)
	if err != nil || routine == nil {
		return err
	}
	var next any
	if value := agentRoutineNextRunFor(routine, time.Now()); value != nil {
		next = value.UnixMilli()
	}
	_, err = s.auth.db.ExecContext(ctx, `UPDATE agent_routines SET next_run_at=? WHERE id=?`, next, routineID)
	return err
}

func (s *Server) agentRoutineRoomChannel(ctx context.Context, editorID string, routine *agentRoutineRow, raw any) (string, error) {
	room, ok := raw.(map[string]any)
	if !ok {
		return "", newTRPCError("BAD_REQUEST", "room must be an object", 400)
	}
	switch room["kind"] {
	case "dm":
		dm, err := s.auth.ensureDirectMessage(ctx, routine.CreatedByUserID, routine.AgentID)
		if err != nil {
			return "", newTRPCError("BAD_REQUEST", "The Dev can't post there.", 400)
		}
		channelID, _ := dm["channelId"].(string)
		return channelID, nil
	case "channel":
		channelID, err := requiredUUID(room, "channelId")
		if err != nil {
			return "", newTRPCError("BAD_REQUEST", "room.channelId must be a valid UUID", 400)
		}
		var organizationID, kind string
		if err := s.auth.db.QueryRowContext(ctx, `SELECT organization_id,kind FROM channels WHERE id=?`, channelID).Scan(&organizationID, &kind); err != nil || organizationID != routine.OrganizationID || kind != "channel" {
			return "", newTRPCError("BAD_REQUEST", "The Dev can't post there.", 400)
		}
		if _, _, err := s.auth.requireChannelAccess(ctx, editorID, channelID); err != nil {
			return "", newTRPCError("BAD_REQUEST", "The Dev can't post there.", 400)
		}
		if _, _, err := s.auth.requireChannelAccess(ctx, routine.CreatedByUserID, channelID); err != nil {
			return "", newTRPCError("BAD_REQUEST", "The Dev can't post there.", 400)
		}
		// Channel messages require the author to be a member. Agent permissions in
		// the cloud schema express the same constraint through authz; inserting the
		// membership is the durable self-hosted equivalent.
		if _, err := s.auth.db.ExecContext(ctx, `INSERT OR IGNORE INTO channel_members(channel_id,actor_id,role,joined_at) VALUES(?,?,?,?)`, channelID, routine.AgentID, "member", nowMillis()); err != nil {
			return "", err
		}
		return channelID, nil
	default:
		return "", newTRPCError("BAD_REQUEST", "room.kind must be dm or channel", 400)
	}
}

func (s *Server) agentRoutineUpdateAPI(ctx context.Context, userID string, input map[string]any) (map[string]any, error) {
	routineID, err := requiredUUID(input, "routineId")
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", "routineId must be a valid UUID", 400)
	}
	routine, err := s.requireAgentRoutineAccess(ctx, userID, routineID)
	if err != nil {
		return nil, err
	}
	sets := []string{}
	args := []any{}
	if raw, present := input["title"]; present {
		title, ok := raw.(string)
		title = strings.TrimSpace(title)
		if !ok || title == "" || len([]rune(title)) > routineTitleMax {
			return nil, newTRPCError("BAD_REQUEST", "title must be 1-120 characters", 400)
		}
		sets = append(sets, "title=?")
		args = append(args, title)
	}
	if raw, present := input["prompt"]; present {
		prompt, ok := raw.(string)
		prompt = strings.TrimSpace(prompt)
		if !ok || prompt == "" || len(prompt) > routinePromptMax {
			return nil, newTRPCError("BAD_REQUEST", "prompt must be 1-4000 characters", 400)
		}
		sets = append(sets, "prompt=?")
		args = append(args, prompt)
	}
	if raw, present := input["schedule"]; present {
		var schedule *agentRoutineSchedule
		if raw != nil {
			schedule, err = validateAgentRoutineScheduleInput(raw)
			if err != nil {
				return nil, err
			}
		}
		if problem := agentRoutineProblem(schedule, len(routine.Triggers), time.Now()); problem != "" {
			return nil, agentRoutineProblemError(problem)
		}
		var encoded any
		if schedule != nil {
			var rrule any
			if schedule.RRule != nil {
				rrule = *schedule.RRule
			}
			data, _ := json.Marshal(map[string]any{"dtstart": agentRoutineJSISO(schedule.DTStart), "rrule": rrule, "timezone": schedule.Timezone})
			encoded = string(data)
		}
		sets = append(sets, "schedule=?")
		args = append(args, encoded)
	}
	if raw, present := input["enabled"]; present {
		enabled, ok := raw.(bool)
		if !ok {
			return nil, newTRPCError("BAD_REQUEST", "enabled must be a boolean", 400)
		}
		sets = append(sets, "enabled=?")
		args = append(args, boolInt(enabled))
	}
	if raw, present := input["room"]; present {
		channelID, err := s.agentRoutineRoomChannel(ctx, userID, routine, raw)
		if err != nil {
			return nil, err
		}
		sets = append(sets, "channel_id=?,thread_root_id=NULL")
		args = append(args, channelID)
	}
	if len(sets) == 0 {
		return map[string]any{"id": routine.ID}, nil
	}
	sets = append(sets, "updated_at=?")
	args = append(args, nowMillis(), routine.ID)
	if _, err := s.auth.db.ExecContext(ctx, `UPDATE agent_routines SET `+strings.Join(sets, ",")+` WHERE id=?`, args...); err != nil {
		return nil, err
	}
	if err := s.agentRoutineChanged(ctx, routine.ID); err != nil {
		return nil, err
	}
	return map[string]any{"id": routine.ID}, nil
}

func (s *Server) agentRoutineDeleteAPI(ctx context.Context, userID string, input map[string]any) (map[string]any, error) {
	routineID, err := requiredUUID(input, "routineId")
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", "routineId must be a valid UUID", 400)
	}
	routine, err := s.requireAgentRoutineAccess(ctx, userID, routineID)
	if err != nil {
		return nil, err
	}
	if _, err := s.auth.db.ExecContext(ctx, `DELETE FROM agent_routines WHERE id=?`, routine.ID); err != nil {
		return nil, err
	}
	return map[string]any{"id": routine.ID}, nil
}

func agentRoutineAttr(value string) string {
	value = strings.ReplaceAll(value, "&", "&amp;")
	value = strings.ReplaceAll(value, `"`, "&quot;")
	value = strings.ReplaceAll(value, "<", "&lt;")
	value = strings.ReplaceAll(value, "\n", "&#10;")
	return value
}

var agentRoutineInstructionTag = regexp.MustCompile(`(?i)<(\s*/?\s*(?:routine|instructions)\b)`)

func agentRoutineInstructionEscape(prompt string) string {
	return agentRoutineInstructionTag.ReplaceAllString(prompt, "&lt;$1")
}

func agentRoutineReplyTarget(channelID string, threadRootID *string) string {
	if threadRootID != nil && *threadRootID != "" {
		return "channel:" + channelID + "/thread:" + *threadRootID
	}
	return "channel:" + channelID
}

type agentRoutineOccasion struct {
	Kind         string
	ScheduledFor time.Time
	RequestedAt  time.Time
	EventID      string
	Provider     string
	EventType    string
	Title        string
	URL          string
}

func agentRoutineJSISO(value time.Time) string {
	return value.UTC().Format("2006-01-02T15:04:05.000Z")
}

func (occasion agentRoutineOccasion) key() string {
	switch occasion.Kind {
	case "schedule":
		return "schedule:" + agentRoutineJSISO(occasion.ScheduledFor)
	case "manual":
		return "manual:" + agentRoutineJSISO(occasion.RequestedAt)
	default:
		return "event:" + occasion.EventID
	}
}

func (occasion agentRoutineOccasion) detail() string {
	if occasion.Kind != "event" {
		return ""
	}
	url := ""
	if occasion.URL != "" {
		url = ` url="` + agentRoutineAttr(occasion.URL) + `"`
	}
	return `<event provider="` + agentRoutineAttr(occasion.Provider) + `" type="` + agentRoutineAttr(occasion.EventType) + `" title="` + agentRoutineAttr(occasion.Title) + `"` + url + " />\n"
}

func agentRoutineText(routine *agentRoutineRow, replyTo string, now time.Time, detail string) string {
	return strings.Join([]string{
		`<routine id="` + routine.ID + `" title="` + agentRoutineAttr(routine.Title) + `" time="` + agentRoutineJSISO(now) + `" reply_to="` + agentRoutineAttr(replyTo) + `">`,
		"<instructions>\n" + agentRoutineInstructionEscape(routine.Prompt) + "\n</instructions>",
		detail + "</routine>",
		"One of your routines woke you. Follow its instructions, and reply only if there is something worth saying.",
	}, "\n")
}

func (s *Server) agentRoutineSession(ctx context.Context, routine *agentRoutineRow) (string, error) {
	var kind string
	if err := s.auth.db.QueryRowContext(ctx, `SELECT kind FROM channels WHERE id=?`, routine.ChannelID).Scan(&kind); err != nil {
		return "", err
	}
	if kind == "channel" {
		return s.auth.ensureAgentChannelSession(ctx, routine.AgentID, routine.ChannelID)
	}
	var sessionID string
	err := s.auth.db.QueryRowContext(ctx, `SELECT id FROM agent_sessions WHERE agent_id=? AND channel_id=? AND kind='dm'`, routine.AgentID, routine.ChannelID).Scan(&sessionID)
	return sessionID, err
}

func (s *Server) fireAgentRoutine(ctx context.Context, routineID string, occasion agentRoutineOccasion) (string, error) {
	routine, err := s.agentRoutineByID(ctx, routineID)
	if err != nil {
		return "", err
	}
	if routine == nil {
		return "skipped", nil
	}
	agent, err := s.auth.agentByID(ctx, routine.AgentID)
	if err != nil || agent.ArchivedAt != nil || agent.PausedAt != nil {
		return "skipped", nil
	}
	if !routine.Enabled && occasion.Kind != "manual" {
		return "skipped", nil
	}
	sessionID, err := s.agentRoutineSession(ctx, routine)
	if err != nil {
		return "", err
	}
	now := time.Now().UTC()
	text := agentRoutineText(routine, agentRoutineReplyTarget(routine.ChannelID, routine.ThreadRootID), now, occasion.detail())
	result, err := s.promptAgentSessionInThreadDurable(ctx, routine.CreatedByUserID, sessionID, "routine:"+routine.ID+":"+occasion.key(), text, nil, "", routine.ThreadRootID)
	if err != nil {
		return "", err
	}
	if occasion.Kind != "schedule" {
		if _, err := s.auth.db.ExecContext(ctx, `UPDATE agent_routines SET last_run_at=? WHERE id=?`, nowMillis(), routine.ID); err != nil {
			return "", err
		}
	}
	// A deduplicated submission means this exact occasion already executed (or
	// is executing) — the deterministic occasion key is doing its idempotency
	// job. Reporting "started" would misrecord a no-op as a fresh launch.
	if result != nil && result["deduplicated"] == true {
		return "deduplicated", nil
	}
	return "started", nil
}

func (s *Server) agentRoutineRunNowAPI(ctx context.Context, userID string, input map[string]any) (map[string]any, error) {
	routineID, err := requiredUUID(input, "routineId")
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", "routineId must be a valid UUID", 400)
	}
	routine, err := s.requireAgentRoutineAccess(ctx, userID, routineID)
	if err != nil {
		return nil, err
	}
	outcome, err := s.fireAgentRoutine(ctx, routine.ID, agentRoutineOccasion{Kind: "manual", RequestedAt: time.Now().UTC()})
	if err != nil {
		return nil, err
	}
	return map[string]any{"outcome": outcome}, nil
}

func (s *Server) fireDueAgentRoutines(ctx context.Context, now time.Time) (int, error) {
	rows, err := s.auth.db.QueryContext(ctx, agentRoutineSelect+` WHERE enabled=1 AND next_run_at IS NOT NULL AND next_run_at<=? ORDER BY next_run_at LIMIT ?`, now.UnixMilli(), routineDueBatch)
	if err != nil {
		return 0, err
	}
	due := []*agentRoutineRow{}
	for rows.Next() {
		routine, scanErr := scanAgentRoutine(rows)
		if scanErr != nil {
			rows.Close()
			return 0, scanErr
		}
		due = append(due, routine)
	}
	if err := rows.Close(); err != nil {
		return 0, err
	}
	if err := rows.Err(); err != nil {
		return 0, err
	}
	fired := 0
	for _, routine := range due {
		if routine.NextRunAt == nil {
			continue
		}
		scheduledFor := time.UnixMilli(*routine.NextRunAt).UTC()
		outcome, fireErr := s.fireAgentRoutine(ctx, routine.ID, agentRoutineOccasion{Kind: "schedule", ScheduledFor: scheduledFor})
		if fireErr != nil {
			continue
		}
		if outcome == "started" {
			fired++
		}
		last := scheduledFor.UnixMilli()
		routine.LastRunAt = &last
		oneOff := routine.Schedule != nil && routine.Schedule.RRule == nil
		var next any
		if !oneOff {
			if value := agentRoutineNextRunFor(routine, now); value != nil {
				next = value.UnixMilli()
			}
		}
		enabled := 1
		if oneOff {
			enabled = 0
		}
		_, _ = s.auth.db.ExecContext(ctx, `UPDATE agent_routines SET last_run_at=?,next_run_at=?,enabled=? WHERE id=?`, last, next, enabled, routine.ID)
	}
	return fired, nil
}
