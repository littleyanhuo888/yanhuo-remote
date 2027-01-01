package control

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func insertAgentRoutineForTest(t *testing.T, fixture *automationTestFixture, agentID, channelID string, schedule map[string]any, triggers []any) string {
	t.Helper()
	scheduleJSON := "null"
	if schedule != nil {
		data, err := json.Marshal(schedule)
		if err != nil {
			t.Fatal(err)
		}
		scheduleJSON = string(data)
	}
	triggerJSON, err := json.Marshal(triggers)
	if err != nil {
		t.Fatal(err)
	}
	id := uuid.NewString()
	now := nowMillis()
	_, err = fixture.auth.db.Exec(`INSERT INTO agent_routines(id,organization_id,agent_id,created_by_user_id,channel_id,thread_root_id,title,prompt,schedule,triggers,enabled,next_run_at,last_run_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		id, fixture.orgID, agentID, fixture.owner.ID, channelID, nil, "Release sweep", "Check whether the release is ready.", scheduleJSON, string(triggerJSON), 1, nil, nil, now, now)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func routineTestAgentAndDM(t *testing.T, fixture *automationTestFixture) (string, string) {
	t.Helper()
	ctx := context.Background()
	agent, err := fixture.auth.CreateAgent(ctx, fixture.owner.ID, fixture.orgID, map[string]any{"name": "Routine Dev"})
	if err != nil {
		t.Fatal(err)
	}
	agentID := agent["id"].(string)
	dm, err := fixture.auth.ensureDirectMessage(ctx, fixture.owner.ID, agentID)
	if err != nil {
		t.Fatal(err)
	}
	return agentID, dm["channelId"].(string)
}

func TestAgentRoutineListWireShapeAndWatching(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	agentID, dmChannelID := routineTestAgentAndDM(t, fixture)
	channelID, err := fixture.auth.CreateChannel(ctx, fixture.owner.ID, fixture.orgID, "launch", nil, "public", nil)
	if err != nil {
		t.Fatal(err)
	}
	dtstart := time.Now().UTC().Add(2 * time.Hour).Truncate(time.Millisecond)
	routineID := insertAgentRoutineForTest(t, fixture, agentID, dmChannelID, map[string]any{
		"dtstart": dtstart.Format("2006-01-02T15:04:05.000Z"), "rrule": "FREQ=DAILY", "timezone": "UTC",
	}, []any{map[string]any{"connectionId": nil, "config": map[string]any{"kind": "channel_message", "channelId": channelID, "includeThreadReplies": true}}})
	if err := fixture.server.agentRoutineChanged(ctx, routineID); err != nil {
		t.Fatal(err)
	}
	rows, err := fixture.server.agentRoutinesAPI(ctx, fixture.owner.ID, agentID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows=%#v", rows)
	}
	row := rows[0]
	if row["id"] != routineID || row["title"] != "Release sweep" || row["createdByUserId"] != fixture.owner.ID {
		t.Fatalf("row=%#v", row)
	}
	schedule := row["schedule"].(map[string]any)
	if schedule["rrule"] != "FREQ=DAILY" || schedule["timezone"] != "UTC" || schedule["dtstart"].(time.Time).UnixMilli() != dtstart.UnixMilli() {
		t.Fatalf("schedule=%#v", schedule)
	}
	room := row["room"].(map[string]any)
	if room["channelId"] != dmChannelID || room["kind"] != "dm" || room["inThread"] != false {
		t.Fatalf("room=%#v", room)
	}
	watching := row["watching"].([]map[string]any)
	if len(watching) != 1 || watching[0]["kind"] != "channel" || watching[0]["name"] != "launch" || watching[0]["includeThreadReplies"] != true {
		t.Fatalf("watching=%#v", watching)
	}
	if row["nextRunAt"] == nil {
		t.Fatalf("nextRunAt missing: %#v", row)
	}
}

func TestAgentRoutineUpdateValidationRoomAndDelete(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	agentID, dmChannelID := routineTestAgentAndDM(t, fixture)
	routineID := insertAgentRoutineForTest(t, fixture, agentID, dmChannelID, nil, nil)

	_, err := fixture.server.agentRoutineUpdateAPI(ctx, fixture.owner.ID, map[string]any{"routineId": routineID, "schedule": nil})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "BAD_REQUEST" || !strings.Contains(procedureErr.message, "schedule or something to watch") {
		t.Fatalf("nothing-to-do err=%v", err)
	}
	tooFrequent := map[string]any{"dtstart": time.Now().UTC().Add(time.Hour).Format(time.RFC3339), "rrule": "FREQ=MINUTELY", "timezone": "UTC"}
	_, err = fixture.server.agentRoutineUpdateAPI(ctx, fixture.owner.ID, map[string]any{"routineId": routineID, "schedule": tooFrequent})
	if !errors.As(err, &procedureErr) || !strings.Contains(procedureErr.message, "at most once an hour") {
		t.Fatalf("too-frequent err=%v", err)
	}
	valid := map[string]any{"dtstart": time.Now().UTC().Add(2 * time.Hour).Format(time.RFC3339), "rrule": "FREQ=HOURLY", "timezone": "UTC"}
	updated, err := fixture.server.agentRoutineUpdateAPI(ctx, fixture.owner.ID, map[string]any{
		"routineId": routineID,
		"title":     "  Shipping checklist  ",
		"prompt":    "  Inspect the release branch.  ",
		"schedule":  valid,
		"enabled":   true,
	})
	if err != nil || updated["id"] != routineID {
		t.Fatalf("updated=%#v err=%v", updated, err)
	}
	rows, err := fixture.server.agentRoutinesAPI(ctx, fixture.owner.ID, agentID)
	if err != nil {
		t.Fatal(err)
	}
	if rows[0]["title"] != "Shipping checklist" || rows[0]["prompt"] != "Inspect the release branch." || rows[0]["nextRunAt"] == nil {
		t.Fatalf("updated row=%#v", rows[0])
	}

	channelID, err := fixture.auth.CreateChannel(ctx, fixture.owner.ID, fixture.orgID, "routine-room", nil, "public", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.server.agentRoutineUpdateAPI(ctx, fixture.owner.ID, map[string]any{"routineId": routineID, "room": map[string]any{"kind": "channel", "channelId": channelID}}); err != nil {
		t.Fatal(err)
	}
	rows, err = fixture.server.agentRoutinesAPI(ctx, fixture.owner.ID, agentID)
	if err != nil {
		t.Fatal(err)
	}
	room := rows[0]["room"].(map[string]any)
	if room["channelId"] != channelID || room["kind"] != "channel" {
		t.Fatalf("room=%#v", room)
	}
	var agentMembership int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM channel_members WHERE channel_id=? AND actor_id=?`, channelID, agentID).Scan(&agentMembership); err != nil {
		t.Fatal(err)
	}
	if agentMembership != 1 {
		t.Fatal("agent was not made a member of the routine room")
	}

	deleted, err := fixture.server.agentRoutineDeleteAPI(ctx, fixture.owner.ID, map[string]any{"routineId": routineID})
	if err != nil || deleted["id"] != routineID {
		t.Fatalf("deleted=%#v err=%v", deleted, err)
	}
	var count int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_routines WHERE id=?`, routineID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatal("routine row remains after delete")
	}
}

func TestAgentRoutineAccessIsHiddenFromOrgOutsider(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	agentID, dmChannelID := routineTestAgentAndDM(t, fixture)
	routineID := insertAgentRoutineForTest(t, fixture, agentID, dmChannelID, nil, []any{map[string]any{"connectionId": nil, "config": map[string]any{"kind": "webhook"}}})
	outsider, err := fixture.auth.CreateUser(ctx, "routine-outsider@example.com", "password-1", "Outsider")
	if err != nil {
		t.Fatal(err)
	}
	_, err = fixture.server.agentRoutineUpdateAPI(ctx, outsider.ID, map[string]any{"routineId": routineID, "title": "takeover"})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "NOT_FOUND" {
		t.Fatalf("outsider err=%v", err)
	}
}

func TestAgentRoutineRunNowPromptDedupeShapeAndPausedSkip(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	fixture.server.botTurns = newBotTurnRunner()
	fixture.server.agentHub = newAgentSessionHub()
	ctx := context.Background()
	agentID, dmChannelID := routineTestAgentAndDM(t, fixture)
	routineID := insertAgentRoutineForTest(t, fixture, agentID, dmChannelID, nil, []any{map[string]any{"connectionId": nil, "config": map[string]any{"kind": "webhook"}}})
	result, err := fixture.server.agentRoutineRunNowAPI(ctx, fixture.owner.ID, map[string]any{"routineId": routineID})
	if err != nil {
		t.Fatal(err)
	}
	if result["outcome"] != "started" {
		t.Fatalf("result=%#v", result)
	}
	var promptID, text string
	err = fixture.auth.db.QueryRow(`SELECT prompt_id,input_text FROM agent_turns WHERE agent_id=? ORDER BY created_at DESC LIMIT 1`, agentID).Scan(&promptID, &text)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(promptID, "routine:"+routineID+":manual:") || !strings.HasSuffix(promptID, ".000Z") && !strings.Contains(promptID, "Z") {
		t.Fatalf("promptID=%q", promptID)
	}
	if !strings.Contains(text, `<routine id="`+routineID+`"`) || !strings.Contains(text, "<instructions>\nCheck whether the release is ready.\n</instructions>") || !strings.Contains(text, "One of your routines woke you.") {
		t.Fatalf("text=%q", text)
	}
	var last sql.NullInt64
	if err := fixture.auth.db.QueryRow(`SELECT last_run_at FROM agent_routines WHERE id=?`, routineID).Scan(&last); err != nil {
		t.Fatal(err)
	}
	if !last.Valid {
		t.Fatal("manual run did not update last_run_at")
	}

	if err := fixture.auth.setAgentPaused(ctx, fixture.owner.ID, agentID, true); err != nil {
		t.Fatal(err)
	}
	result, err = fixture.server.agentRoutineRunNowAPI(ctx, fixture.owner.ID, map[string]any{"routineId": routineID})
	if err != nil {
		t.Fatal(err)
	}
	if result["outcome"] != "skipped" {
		t.Fatalf("paused result=%#v", result)
	}
}

func TestAgentRoutineDueOneOffRunsOnceAndDisables(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	fixture.server.botTurns = newBotTurnRunner()
	fixture.server.agentHub = newAgentSessionHub()
	ctx := context.Background()
	agentID, dmChannelID := routineTestAgentAndDM(t, fixture)
	past := time.Now().UTC().Add(-time.Minute).Truncate(time.Millisecond)
	routineID := insertAgentRoutineForTest(t, fixture, agentID, dmChannelID, map[string]any{"dtstart": past.Format(time.RFC3339), "rrule": nil, "timezone": "UTC"}, nil)
	if _, err := fixture.auth.db.Exec(`UPDATE agent_routines SET next_run_at=? WHERE id=?`, past.UnixMilli(), routineID); err != nil {
		t.Fatal(err)
	}
	fired, err := fixture.server.fireDueAgentRoutines(ctx, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if fired != 1 {
		t.Fatalf("fired=%d", fired)
	}
	var enabled int
	var next, last sql.NullInt64
	if err := fixture.auth.db.QueryRow(`SELECT enabled,next_run_at,last_run_at FROM agent_routines WHERE id=?`, routineID).Scan(&enabled, &next, &last); err != nil {
		t.Fatal(err)
	}
	if enabled != 0 || next.Valid || !last.Valid || last.Int64 != past.UnixMilli() {
		t.Fatalf("enabled=%d next=%v last=%v", enabled, next, last)
	}
	var count int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM agent_turns WHERE agent_id=?`, agentID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("turn count=%d", count)
	}
}
