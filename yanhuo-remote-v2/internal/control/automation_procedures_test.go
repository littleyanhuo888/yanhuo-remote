package control

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

type automationTestFixture struct {
	server *Server
	auth   *AuthStore
	owner  *User
	orgID  string
}

func newAutomationTestFixture(t *testing.T) *automationTestFixture {
	t.Helper()
	ctx := context.Background()
	auth, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { auth.Close() })
	owner, err := auth.DefaultUser(ctx)
	if err != nil {
		t.Fatal(err)
	}
	orgID, err := auth.FirstOrganization(ctx, owner.ID)
	if err != nil {
		t.Fatal(err)
	}
	return &automationTestFixture{server: &Server{auth: auth}, auth: auth, owner: owner, orgID: orgID}
}

func automationScheduleDraft(rrule string) map[string]any {
	return map[string]any{"config": map[string]any{
		"kind":     "schedule",
		"rrule":    rrule,
		"dtstart":  time.Now().UTC().Add(10 * time.Minute).Format(time.RFC3339),
		"timezone": "UTC",
	}}
}

func automationWebhookDraft() map[string]any {
	return map[string]any{"config": map[string]any{"kind": "webhook"}}
}

func createAutomationForTest(t *testing.T, fixture *automationTestFixture, extra map[string]any) map[string]any {
	t.Helper()
	input := map[string]any{
		"name":   "Nightly review",
		"prompt": "Review the repository.",
		"agent":  "claude",
		"triggers": []any{
			automationScheduleDraft("FREQ=HOURLY"),
			automationWebhookDraft(),
		},
	}
	for key, value := range extra {
		input[key] = value
	}
	created, err := automationCreateAPI(fixture.server, context.Background(), fixture.owner, fixture.orgID, input)
	if err != nil {
		t.Fatal(err)
	}
	row, ok := created.(map[string]any)
	if !ok {
		t.Fatalf("created=%T %#v", created, created)
	}
	return row
}

func TestAutomationCreateGetListAndLegacySchedule(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	created, err := automationCreateAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{
		"name":     "Legacy daily",
		"prompt":   "Run the daily check.",
		"agent":    "claude",
		"rrule":    "FREQ=DAILY",
		"dtstart":  time.Now().UTC().Add(time.Hour).Format(time.RFC3339),
		"timezone": "UTC",
		"group":    "  Launch   Watch  ",
		"tags":     []any{" Automation ", "release"},
	})
	if err != nil {
		t.Fatal(err)
	}
	row := created.(map[string]any)
	if row["rrule"] != "FREQ=DAILY" || row["timezone"] != "UTC" {
		t.Fatalf("created=%#v", row)
	}
	if _, exists := row["triggerCount"]; exists {
		t.Fatalf("mutation output leaked read-only triggerCount: %#v", row)
	}
	if row["group"] != "Launch Watch" {
		t.Fatalf("group=%#v", row["group"])
	}
	// Upstream create/update return the full mutation row (including prompt),
	// while list/get omit the large prompt body and expose it separately via
	// automation.getPrompt.
	if row["prompt"] != "Run the daily check." {
		t.Fatalf("create mutation output prompt=%#v", row)
	}
	id := row["id"].(string)

	detail, err := automationGetAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": id})
	if err != nil {
		t.Fatal(err)
	}
	triggers := detail.(map[string]any)["triggers"].([]map[string]any)
	if len(triggers) != 1 || triggers[0]["kind"] != "schedule" {
		t.Fatalf("triggers=%#v", triggers)
	}
	if detail.(map[string]any)["nextRunAt"] == nil {
		t.Fatalf("detail=%#v", detail)
	}
	prompt, err := automationGetPromptAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": id})
	if err != nil {
		t.Fatal(err)
	}
	if prompt.(map[string]any)["prompt"] != "Run the daily check." {
		t.Fatalf("prompt=%#v", prompt)
	}
	listed, err := automationListAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"name": "legacy"})
	if err != nil {
		t.Fatal(err)
	}
	rows := listed.([]map[string]any)
	if len(rows) != 1 || rows[0]["id"] != id {
		t.Fatalf("listed=%#v", listed)
	}
	if _, exists := rows[0]["prompt"]; exists {
		t.Fatalf("list row leaked prompt: %#v", rows[0])
	}
}

func TestAutomationTriggerSetPreservesIDsWebhookSecretAndSchedule(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	created := createAutomationForTest(t, fixture, nil)
	automationID := created["id"].(string)
	detail, err := automationGetAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID})
	if err != nil {
		t.Fatal(err)
	}
	triggers := detail.(map[string]any)["triggers"].([]map[string]any)
	if len(triggers) != 2 {
		t.Fatalf("triggers=%#v", triggers)
	}
	var scheduleID, webhookID string
	var originalNext any
	for _, trigger := range triggers {
		if trigger["kind"] == "schedule" {
			scheduleID = trigger["id"].(string)
			originalNext = trigger["nextRunAt"]
		}
		if trigger["kind"] == "webhook" {
			webhookID = trigger["id"].(string)
		}
	}
	rotated, err := fixture.server.automationRotateWebhookSecretAPI(ctx, fixture.owner, fixture.orgID, webhookID)
	if err != nil {
		t.Fatal(err)
	}
	rotation := rotated.(map[string]any)
	token, _ := rotation["token"].(string)
	if token == "" || rotation["prefix"] == "" {
		t.Fatalf("rotation=%#v", rotation)
	}

	var scheduleConfig, webhookConfig any
	for _, trigger := range triggers {
		if trigger["kind"] == "schedule" {
			scheduleConfig = trigger["config"]
		}
		if trigger["kind"] == "webhook" {
			webhookConfig = trigger["config"]
		}
	}
	replacement := []any{
		map[string]any{"id": scheduleID, "config": scheduleConfig},
		map[string]any{"id": webhookID, "config": webhookConfig},
	}
	if _, err := automationUpdateAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID, "name": "Renamed", "triggers": replacement}); err != nil {
		t.Fatal(err)
	}
	after, err := automationGetAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID})
	if err != nil {
		t.Fatal(err)
	}
	afterTriggers := after.(map[string]any)["triggers"].([]map[string]any)
	seen := map[string]bool{}
	for _, trigger := range afterTriggers {
		seen[trigger["id"].(string)] = true
		if trigger["id"] == webhookID && trigger["secretPrefix"] != rotation["prefix"] {
			t.Fatalf("webhook secret metadata lost: %#v", trigger)
		}
		if trigger["id"] == scheduleID && originalNext != nil && trigger["nextRunAt"] != originalNext {
			// DeepEqual is not useful for time.Time locations; compare Unix millis.
			if originalNext.(time.Time).UnixMilli() != trigger["nextRunAt"].(time.Time).UnixMilli() {
				t.Fatalf("schedule next run moved: before=%v after=%v", originalNext, trigger["nextRunAt"])
			}
		}
	}
	if !seen[scheduleID] || !seen[webhookID] {
		t.Fatalf("trigger ids not preserved: %#v", afterTriggers)
	}
	var hash string
	if err := fixture.auth.db.QueryRow(`SELECT webhook_secret_hash FROM automation_triggers WHERE id=?`, webhookID).Scan(&hash); err != nil {
		t.Fatal(err)
	}
	if !automationWebhookTokenMatches(token, hash) {
		t.Fatal("stored webhook hash does not match rotated token")
	}
}

func TestAutomationRejectsBadInputAndCrossOwnerMutation(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	created := createAutomationForTest(t, fixture, nil)
	automationID := created["id"].(string)
	member, err := fixture.auth.CreateUser(ctx, "automation-member@example.com", "password-1", "Member")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.auth.db.Exec(`INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`, fixture.orgID, member.ID, "member", nowMillis()); err != nil {
		t.Fatal(err)
	}
	// Reads are organization-scoped.
	if _, err := automationGetAPI(fixture.server, ctx, member, fixture.orgID, map[string]any{"id": automationID}); err != nil {
		t.Fatal(err)
	}
	// Mutations are owner-scoped and deliberately look missing.
	_, err = automationUpdateAPI(fixture.server, ctx, member, fixture.orgID, map[string]any{"id": automationID, "name": "Takeover"})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "NOT_FOUND" {
		t.Fatalf("cross-owner update err=%v", err)
	}
	_, err = automationCreateAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{
		"name": "Bad", "prompt": "x", "agent": "claude",
		"triggers": []any{map[string]any{"config": map[string]any{"kind": "schedule", "rrule": "FREQ=HOURLY;COUNT=2", "dtstart": time.Now().UTC().Format(time.RFC3339), "timezone": "UTC"}}},
	})
	if !errors.As(err, &procedureErr) || procedureErr.code != "BAD_REQUEST" {
		t.Fatalf("finite schedule err=%v", err)
	}
	_, err = automationValidateRRuleAPI(ctx, map[string]any{"rrule": "FREQ=DAILY;UNKNOWN=1", "timezone": "UTC"})
	if !errors.As(err, &procedureErr) || procedureErr.code != "BAD_REQUEST" {
		t.Fatalf("bad rrule err=%v", err)
	}
}

func TestAutomationWrongActiveOrgErrorCarriesUpstreamI18nParams(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	created := createAutomationForTest(t, fixture, nil)
	automationID := created["id"].(string)
	second, err := organizationCreateAPI(fixture.server, ctx, fixture.owner, map[string]any{"name": "Automation Elsewhere", "slug": "automation-elsewhere"})
	if err != nil {
		t.Fatal(err)
	}
	secondOrgID := second.(map[string]any)["id"].(string)
	_, err = automationGetAPI(fixture.server, ctx, fixture.owner, secondOrgID, map[string]any{"id": automationID})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "FORBIDDEN" {
		t.Fatalf("wrong-org err=%v", err)
	}
	if procedureErr.extra["i18nKey"] != "serverError.automation.automationInAnotherOrganization" {
		t.Fatalf("wrong-org extra=%#v", procedureErr.extra)
	}
	params, ok := procedureErr.extra["i18nParams"].(map[string]any)
	if !ok || params["organizationId"] != fixture.orgID || params["organizationName"] == "" {
		t.Fatalf("wrong-org params=%#v extra=%#v", params, procedureErr.extra)
	}
	if _, legacyPresent := procedureErr.extra["params"]; legacyPresent {
		t.Fatalf("wrong-org error used legacy params envelope: %#v", procedureErr.extra)
	}
}

func TestAutomationOfflineRunHistoryAndStats(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	hostID := "automation-host"
	if _, _, err := fixture.auth.EnsureHost(ctx, HostRegistration{OrganizationID: fixture.orgID, MachineID: hostID, Name: "Automation host"}, fixture.owner.ID); err != nil {
		t.Fatal(err)
	}
	created := createAutomationForTest(t, fixture, map[string]any{"targetHostId": hostID})
	automationID := created["id"].(string)
	_, err := automationRunNowAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "PRECONDITION_FAILED" || procedureErr.extra["automationErrorCode"] != "host_offline" {
		t.Fatalf("runNow err=%v extra=%#v", err, procedureErr.extra)
	}
	runs, err := automationListRunsAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"automationId": automationID})
	if err != nil {
		t.Fatal(err)
	}
	runRows := runs.([]map[string]any)
	if len(runRows) != 1 || runRows[0]["status"] != "skipped_offline" || runRows[0]["errorCode"] != "host_offline" {
		t.Fatalf("runs=%#v", runs)
	}
	latest, err := automationLatestRunsAPI(fixture.server, ctx, fixture.owner, fixture.orgID)
	if err != nil {
		t.Fatal(err)
	}
	if len(latest.([]map[string]any)) != 1 {
		t.Fatalf("latest=%#v", latest)
	}
	orgRuns, err := automationListOrgRunsAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"limit": 10})
	if err != nil {
		t.Fatal(err)
	}
	orgResult := orgRuns.(map[string]any)
	if len(orgResult["runs"].([]map[string]any)) != 1 || orgResult["nextCursor"] != nil {
		t.Fatalf("orgRuns=%#v", orgRuns)
	}
	first := orgResult["runs"].([]map[string]any)[0]
	if first["canRetry"] != true || first["hasPayload"] != false {
		t.Fatalf("org run=%#v", first)
	}
	stats, err := automationOrgRunStatsAPI(fixture.server, ctx, fixture.owner, fixture.orgID)
	if err != nil {
		t.Fatal(err)
	}
	if stats.(map[string]any)["missed"] != 1 {
		t.Fatalf("stats=%#v", stats)
	}
}

func TestAutomationWebhookAuthIdempotencyPayloadAndRun(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	created := createAutomationForTest(t, fixture, nil)
	automationID := created["id"].(string)
	detail, err := automationGetAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID})
	if err != nil {
		t.Fatal(err)
	}
	var webhookID string
	for _, trigger := range detail.(map[string]any)["triggers"].([]map[string]any) {
		if trigger["kind"] == "webhook" {
			webhookID = trigger["id"].(string)
		}
	}
	rotated, err := fixture.server.automationRotateWebhookSecretAPI(ctx, fixture.owner, fixture.orgID, webhookID)
	if err != nil {
		t.Fatal(err)
	}
	token := rotated.(map[string]any)["token"].(string)
	_, status, err := fixture.server.ingestAutomationWebhook(ctx, automationID, "wrong-token", []byte(`{"hello":"world"}`), "delivery-1")
	var procedureErr *trpcProcedureError
	if status != 401 || !errors.As(err, &procedureErr) || procedureErr.code != "UNAUTHORIZED" {
		t.Fatalf("bad token status=%d err=%v", status, err)
	}
	result, status, err := fixture.server.ingestAutomationWebhook(ctx, automationID, token, []byte(`{"hello":"world"}`), "delivery-1")
	if err != nil || status != 202 {
		t.Fatalf("ingest status=%d result=%#v err=%v", status, result, err)
	}
	if result["status"] != "skipped_offline" || result["runId"] == "" {
		t.Fatalf("ingest=%#v", result)
	}
	duplicate, status, err := fixture.server.ingestAutomationWebhook(ctx, automationID, token, []byte(`{"hello":"world"}`), "delivery-1")
	if err != nil || status != 202 || duplicate["duplicate"] != true {
		t.Fatalf("duplicate status=%d result=%#v err=%v", status, duplicate, err)
	}
	var eventCount, runCount int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM automation_events WHERE automation_id=?`, automationID).Scan(&eventCount); err != nil {
		t.Fatal(err)
	}
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM automation_runs WHERE automation_id=?`, automationID).Scan(&runCount); err != nil {
		t.Fatal(err)
	}
	if eventCount != 1 || runCount != 1 {
		t.Fatalf("events=%d runs=%d", eventCount, runCount)
	}
	payload, err := automationRunPayloadAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"runId": result["runId"].(string)})
	if err != nil {
		t.Fatal(err)
	}
	body := payload.(map[string]any)["payload"].(map[string]any)
	if body["hello"] != "world" || payload.(map[string]any)["provider"] != "webhook" {
		t.Fatalf("payload=%#v", payload)
	}
}

func TestAutomationSchedulerAdvancesDueTriggerAndRecordsMiss(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	created := createAutomationForTest(t, fixture, nil)
	automationID := created["id"].(string)
	var triggerID string
	var next sql.NullInt64
	if err := fixture.auth.db.QueryRow(`SELECT id,next_run_at FROM automation_triggers WHERE automation_id=? AND kind='schedule'`, automationID).Scan(&triggerID, &next); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-time.Minute).UnixMilli()
	if _, err := fixture.auth.db.Exec(`UPDATE automation_triggers SET next_run_at=? WHERE id=?`, past, triggerID); err != nil {
		t.Fatal(err)
	}
	if err := fixture.server.fireDueAutomationSchedules(ctx, time.Now()); err != nil {
		t.Fatal(err)
	}
	var status string
	if err := fixture.auth.db.QueryRow(`SELECT status FROM automation_runs WHERE automation_id=? AND trigger_id=?`, automationID, triggerID).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "skipped_offline" {
		t.Fatalf("status=%s", status)
	}
	var advanced sql.NullInt64
	if err := fixture.auth.db.QueryRow(`SELECT next_run_at FROM automation_triggers WHERE id=?`, triggerID).Scan(&advanced); err != nil {
		t.Fatal(err)
	}
	if !advanced.Valid || advanced.Int64 <= time.Now().UnixMilli() {
		t.Fatalf("advanced=%v", advanced)
	}
}
