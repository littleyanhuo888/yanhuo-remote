package control

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type automationFakeHostCall struct {
	Procedure string
	Method    string
	Input     map[string]any
}

type automationFakeHost struct {
	server *httptest.Server
	mu     sync.Mutex
	calls  []automationFakeHostCall
}

func decodeAutomationFakeHostInput(r *http.Request) map[string]any {
	var raw []byte
	if r.Method == http.MethodGet {
		raw = []byte(r.URL.Query().Get("input"))
	} else {
		raw, _ = readAllRequestBody(r)
	}
	var indexed map[string]json.RawMessage
	if json.Unmarshal(raw, &indexed) != nil {
		return map[string]any{}
	}
	entry := indexed["0"]
	var envelope map[string]json.RawMessage
	if json.Unmarshal(entry, &envelope) == nil {
		if inner, ok := envelope["json"]; ok {
			var input map[string]any
			if json.Unmarshal(inner, &input) == nil {
				return input
			}
		}
	}
	var input map[string]any
	if json.Unmarshal(entry, &input) == nil {
		return input
	}
	return map[string]any{}
}

func readAllRequestBody(r *http.Request) ([]byte, error) {
	defer r.Body.Close()
	buf := make([]byte, 0, 4096)
	tmp := make([]byte, 4096)
	for {
		n, err := r.Body.Read(tmp)
		buf = append(buf, tmp[:n]...)
		if err != nil {
			return buf, nil
		}
	}
}

func newAutomationFakeHost(t *testing.T) *automationFakeHost {
	t.Helper()
	fake := &automationFakeHost{}
	fake.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(r.URL.Path, "/trpc/")
		if len(parts) != 2 {
			http.NotFound(w, r)
			return
		}
		procedure := parts[1]
		input := decodeAutomationFakeHostInput(r)
		fake.mu.Lock()
		fake.calls = append(fake.calls, automationFakeHostCall{Procedure: procedure, Method: r.Method, Input: input})
		fake.mu.Unlock()
		var output any
		switch procedure {
		case "workspaces.createSession":
			output = map[string]any{"workspace": map[string]any{"id": "ws-1", "name": input["name"]}, "alreadyExists": false}
		case "sessions.capabilities":
			output = map[string]any{"supported": true}
		case "sessions.create":
			output = map[string]any{"kind": "chat", "sessionId": "chat-1", "terminalId": "terminal-1", "label": "Automation"}
		case "panes.newTab":
			output = map[string]any{"ok": true}
		case "agents.run":
			output = map[string]any{"kind": "terminal", "sessionId": "terminal-1", "label": "Automation"}
		default:
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode([]any{map[string]any{"error": map[string]any{"json": map[string]any{"message": "procedure not found", "data": map[string]any{"code": "NOT_FOUND"}}}}})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode([]any{map[string]any{"result": map[string]any{"data": map[string]any{"json": output}}}})
	}))
	t.Cleanup(fake.server.Close)
	return fake
}

func (h *automationFakeHost) snapshot() []automationFakeHostCall {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]automationFakeHostCall(nil), h.calls...)
}

func prepareAutomationOnlineServer(t *testing.T, fixture *automationTestFixture, relayURL, machineID string) {
	t.Helper()
	key, keyID, err := LoadKey(filepath.Join(t.TempDir(), "jwt-rsa.pem"))
	if err != nil {
		t.Fatal(err)
	}
	fixture.server.key = key
	fixture.server.keyID = keyID
	fixture.server.issuer = "http://control.test"
	fixture.server.relayURL = relayURL
	fixture.server.relay = newRelayState()
	host := &relayHost{}
	host.setLifecycle(relayStageActive)
	fixture.server.relay.hosts[fixture.orgID+":"+machineID] = host
}

func TestAutomationDispatchCreatesWorkspaceAndChatSession(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	machineID := "online-automation-host"
	if _, _, err := fixture.auth.EnsureHost(ctx, HostRegistration{OrganizationID: fixture.orgID, MachineID: machineID, Name: "Online host"}, fixture.owner.ID); err != nil {
		t.Fatal(err)
	}
	fake := newAutomationFakeHost(t)
	prepareAutomationOnlineServer(t, fixture, fake.server.URL, machineID)
	created := createAutomationForTest(t, fixture, map[string]any{"targetHostId": machineID, "reuseWorkspace": true, "name": "Release Automation"})
	automationID := created["id"].(string)
	result, err := automationRunNowAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID})
	if err != nil {
		t.Fatal(err)
	}
	runID := result.(map[string]any)["runId"].(string)
	calls := fake.snapshot()
	if len(calls) != 4 {
		t.Fatalf("calls=%#v", calls)
	}
	if calls[0].Procedure != "workspaces.createSession" || calls[0].Method != http.MethodPost {
		t.Fatalf("first call=%#v", calls[0])
	}
	if calls[1].Procedure != "sessions.capabilities" || calls[1].Method != http.MethodGet {
		t.Fatalf("capability call=%#v", calls[1])
	}
	if calls[2].Procedure != "sessions.create" || calls[2].Method != http.MethodPost {
		t.Fatalf("create call=%#v", calls[2])
	}
	if calls[3].Procedure != "panes.newTab" || calls[3].Input["sessionId"] != "chat-1" {
		t.Fatalf("tab call=%#v", calls[3])
	}
	prompt, _ := calls[2].Input["prompt"].(string)
	if !strings.Contains(prompt, "<automation_trigger_info>") || !strings.Contains(prompt, "Review the repository.") || !strings.Contains(prompt, `"schedule"`) {
		t.Fatalf("prompt=%q", prompt)
	}
	var status, kind, chatID, terminalID, workspaceID string
	if err := fixture.auth.db.QueryRow(`SELECT status,COALESCE(session_kind,''),COALESCE(chat_session_id,''),COALESCE(terminal_session_id,''),COALESCE(v2_workspace_id,'') FROM automation_runs WHERE id=?`, runID).Scan(&status, &kind, &chatID, &terminalID, &workspaceID); err != nil {
		t.Fatal(err)
	}
	if status != "dispatched" || kind != "chat" || chatID != "chat-1" || terminalID != "terminal-1" || workspaceID != "ws-1" {
		t.Fatalf("run status=%q kind=%q chat=%q terminal=%q workspace=%q", status, kind, chatID, terminalID, workspaceID)
	}
	var pinnedWorkspace, pinnedHost string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(v2_workspace_id,''),COALESCE(target_host_id,'') FROM automations WHERE id=?`, automationID).Scan(&pinnedWorkspace, &pinnedHost); err != nil {
		t.Fatal(err)
	}
	if pinnedWorkspace != "ws-1" || pinnedHost != machineID {
		t.Fatalf("pin workspace=%q host=%q", pinnedWorkspace, pinnedHost)
	}
}

func TestAutomationDispatchFallsBackToTerminalWhenChatUnsupported(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	machineID := "terminal-automation-host"
	if _, _, err := fixture.auth.EnsureHost(ctx, HostRegistration{OrganizationID: fixture.orgID, MachineID: machineID, Name: "Terminal host"}, fixture.owner.ID); err != nil {
		t.Fatal(err)
	}
	fake := newAutomationFakeHost(t)
	// Rewrite capabilities to unsupported after construction by wrapping the
	// fake handler is awkward; use user settings instead, which is the upstream
	// caller-side gate and must skip even the capability probe.
	if _, err := fixture.auth.UpdateUserSettings(ctx, fixture.owner.ID, boolPointer(false)); err != nil {
		t.Fatal(err)
	}
	prepareAutomationOnlineServer(t, fixture, fake.server.URL, machineID)
	created := createAutomationForTest(t, fixture, map[string]any{"targetHostId": machineID})
	automationID := created["id"].(string)
	result, err := automationRunNowAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID})
	if err != nil {
		t.Fatal(err)
	}
	calls := fake.snapshot()
	if len(calls) != 2 || calls[1].Procedure != "agents.run" {
		t.Fatalf("calls=%#v", calls)
	}
	if _, present := calls[1].Input["surface"]; present {
		t.Fatalf("terminal fallback unexpectedly requested chat surface: %#v", calls[1].Input)
	}
	var kind, terminalID string
	if err := fixture.auth.db.QueryRow(`SELECT COALESCE(session_kind,''),COALESCE(terminal_session_id,'') FROM automation_runs WHERE id=?`, result.(map[string]any)["runId"].(string)).Scan(&kind, &terminalID); err != nil {
		t.Fatal(err)
	}
	if kind != "terminal" || terminalID != "terminal-1" {
		t.Fatalf("kind=%q terminal=%q", kind, terminalID)
	}
}

func boolPointer(value bool) *bool { return &value }

func TestAutomationHostURLPathEscapesMachineID(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	fixture.server.relayURL = "http://relay.test"
	client := fixture.server.newHostAgentClient("org", "machine/with space", fixture.owner.ID)
	endpoint, err := client.relayedTRPCURL("", "agents.run")
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := url.Parse(endpoint)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(parsed.EscapedPath(), "machine%2Fwith%20space") {
		t.Fatalf("endpoint=%s escaped=%s", endpoint, parsed.EscapedPath())
	}
}

func automationWebhookTokenForTest(t *testing.T, fixture *automationTestFixture, automationID string) string {
	t.Helper()
	detail, err := automationGetAPI(fixture.server, context.Background(), fixture.owner, fixture.orgID, map[string]any{"id": automationID})
	if err != nil {
		t.Fatal(err)
	}
	webhookID := ""
	for _, trigger := range detail.(map[string]any)["triggers"].([]map[string]any) {
		if trigger["kind"] == "webhook" {
			webhookID = trigger["id"].(string)
		}
	}
	if webhookID == "" {
		t.Fatal("automation has no webhook trigger")
	}
	rotated, err := fixture.server.automationRotateWebhookSecretAPI(context.Background(), fixture.owner, fixture.orgID, webhookID)
	if err != nil {
		t.Fatal(err)
	}
	token, _ := rotated.(map[string]any)["token"].(string)
	if token == "" {
		t.Fatalf("rotate result=%#v", rotated)
	}
	return token
}

func prepareAutomationRunNowAdmissionTest(t *testing.T, machineID string) (*automationTestFixture, *automationFakeHost, string) {
	t.Helper()
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	if _, _, err := fixture.auth.EnsureHost(ctx, HostRegistration{OrganizationID: fixture.orgID, MachineID: machineID, Name: "Admission host"}, fixture.owner.ID); err != nil {
		t.Fatal(err)
	}
	fake := newAutomationFakeHost(t)
	prepareAutomationOnlineServer(t, fixture, fake.server.URL, machineID)
	created := createAutomationForTest(t, fixture, map[string]any{"targetHostId": machineID})
	return fixture, fake, created["id"].(string)
}

func TestAutomationRunNowRateLimitRejectsBeforeHostWork(t *testing.T) {
	t.Setenv("YH_AUTOMATION_MAX_CONCURRENT_DISPATCHES_PER_ORG", "0")
	t.Setenv("YH_AUTOMATION_RUN_NOW_RATE_PER_MINUTE", "1")
	fixture, fake, automationID := prepareAutomationRunNowAdmissionTest(t, "rate-limit-host")
	ctx := context.Background()
	if _, err := automationRunNowAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID}); err != nil {
		t.Fatal(err)
	}
	callsBefore := len(fake.snapshot())
	_, err := automationRunNowAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "TOO_MANY_REQUESTS" || procedureErr.httpStatus != 429 {
		t.Fatalf("err=%v procedure=%#v", err, procedureErr)
	}
	if len(fake.snapshot()) != callsBefore {
		t.Fatalf("rate-limited run reached host: calls=%#v", fake.snapshot())
	}
	var runCount int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM automation_runs WHERE automation_id=?`, automationID).Scan(&runCount); err != nil {
		t.Fatal(err)
	}
	if runCount != 1 {
		t.Fatalf("runCount=%d want only the admitted first run", runCount)
	}
}

func TestAutomationConcurrentDispatchLimitRejectsBeforeHostWork(t *testing.T) {
	t.Setenv("YH_AUTOMATION_MAX_CONCURRENT_DISPATCHES_PER_ORG", "1")
	t.Setenv("YH_AUTOMATION_RUN_NOW_RATE_PER_MINUTE", "0")
	fixture, fake, automationID := prepareAutomationRunNowAdmissionTest(t, "concurrency-limit-host")
	if _, err := fixture.auth.db.Exec(`INSERT INTO automation_runs(id,organization_id,automation_id,title,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)`,
		"blocker-run", fixture.orgID, automationID, "blocking dispatch", "dispatching", nowMillis(), nowMillis()); err != nil {
		t.Fatal(err)
	}
	_, err := automationRunNowAPI(fixture.server, context.Background(), fixture.owner, fixture.orgID, map[string]any{"id": automationID})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "TOO_MANY_REQUESTS" || procedureErr.httpStatus != 429 {
		t.Fatalf("err=%v procedure=%#v", err, procedureErr)
	}
	if len(fake.snapshot()) != 0 {
		t.Fatalf("concurrency-limited run reached host: calls=%#v", fake.snapshot())
	}
	var runCount int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM automation_runs WHERE organization_id=?`, fixture.orgID).Scan(&runCount); err != nil {
		t.Fatal(err)
	}
	if runCount != 1 {
		t.Fatalf("runCount=%d want only the pre-existing dispatching blocker", runCount)
	}
}

func TestAutomationRunNowRejectedWhileDraining(t *testing.T) {
	fixture, fake, automationID := prepareAutomationRunNowAdmissionTest(t, "draining-runnow-host")
	if !fixture.server.BeginDrain() {
		t.Fatal("fixture drain did not start")
	}
	_, err := automationRunNowAPI(fixture.server, context.Background(), fixture.owner, fixture.orgID, map[string]any{"id": automationID})
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "SERVICE_UNAVAILABLE" || procedureErr.httpStatus != 503 {
		t.Fatalf("err=%v procedure=%#v", err, procedureErr)
	}
	if len(fake.snapshot()) != 0 {
		t.Fatalf("draining run reached host: calls=%#v", fake.snapshot())
	}
	var runCount int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM automation_runs WHERE automation_id=?`, automationID).Scan(&runCount); err != nil {
		t.Fatal(err)
	}
	if runCount != 0 {
		t.Fatalf("runCount=%d want no work minted while draining", runCount)
	}
}

func TestAutomationSchedulerDoesNotAdvanceDueTriggerWhileDraining(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	created := createAutomationForTest(t, fixture, nil)
	automationID := created["id"].(string)
	var triggerID string
	if err := fixture.auth.db.QueryRow(`SELECT id FROM automation_triggers WHERE automation_id=? AND kind='schedule'`, automationID).Scan(&triggerID); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-time.Minute).UnixMilli()
	if _, err := fixture.auth.db.Exec(`UPDATE automation_triggers SET next_run_at=? WHERE id=?`, past, triggerID); err != nil {
		t.Fatal(err)
	}
	fixture.server.relay = newRelayState()
	fixture.server.BeginDrain()
	if err := fixture.server.fireDueAutomationSchedules(ctx, time.Now()); err != nil {
		t.Fatal(err)
	}
	var nextAfter int64
	if err := fixture.auth.db.QueryRow(`SELECT next_run_at FROM automation_triggers WHERE id=?`, triggerID).Scan(&nextAfter); err != nil {
		t.Fatal(err)
	}
	if nextAfter != past {
		t.Fatalf("next_run_at=%d want unchanged %d while draining", nextAfter, past)
	}
	var runCount int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM automation_runs WHERE automation_id=?`, automationID).Scan(&runCount); err != nil {
		t.Fatal(err)
	}
	if runCount != 0 {
		t.Fatalf("runCount=%d want no scheduled work minted while draining", runCount)
	}
}

func TestAutomationWebhookRejectedBeforeEventWriteWhileDraining(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	created := createAutomationForTest(t, fixture, nil)
	automationID := created["id"].(string)
	token := automationWebhookTokenForTest(t, fixture, automationID)
	fixture.server.relay = newRelayState()
	fixture.server.BeginDrain()
	result, status, err := fixture.server.ingestAutomationWebhook(context.Background(), automationID, token, []byte(`{"hello":"drain"}`), "delivery-drain")
	var procedureErr *trpcProcedureError
	if status != 503 || !errors.As(err, &procedureErr) || procedureErr.code != "SERVICE_UNAVAILABLE" {
		t.Fatalf("status=%d result=%#v err=%v", status, result, err)
	}
	var eventCount int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM automation_events WHERE automation_id=?`, automationID).Scan(&eventCount); err != nil {
		t.Fatal(err)
	}
	if eventCount != 0 {
		t.Fatalf("eventCount=%d want no durable event written after pre-drain rejection", eventCount)
	}
}

func TestAutomationWebhookAdmissionDeferralIsRecoveredFromPendingEvent(t *testing.T) {
	t.Setenv("YH_AUTOMATION_MAX_CONCURRENT_DISPATCHES_PER_ORG", "1")
	t.Setenv("YH_AUTOMATION_RUN_NOW_RATE_PER_MINUTE", "0")
	fixture, fake, automationID := prepareAutomationRunNowAdmissionTest(t, "webhook-recovery-host")
	token := automationWebhookTokenForTest(t, fixture, automationID)
	if _, err := fixture.auth.db.Exec(`INSERT INTO automation_runs(id,organization_id,automation_id,title,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)`,
		"webhook-blocker-run", fixture.orgID, automationID, "blocking dispatch", "dispatching", nowMillis(), nowMillis()); err != nil {
		t.Fatal(err)
	}
	result, status, err := fixture.server.ingestAutomationWebhook(context.Background(), automationID, token, []byte(`{"hello":"recover"}`), "delivery-recover")
	if err != nil || status != 202 {
		t.Fatalf("ingest status=%d result=%#v err=%v", status, result, err)
	}
	if result["status"] != "admission_deferred" {
		t.Fatalf("ingest result=%#v", result)
	}
	if len(fake.snapshot()) != 0 {
		t.Fatalf("deferred webhook reached host: calls=%#v", fake.snapshot())
	}
	eventID := result["eventId"].(string)
	var eventStatus, eventError string
	if err := fixture.auth.db.QueryRow(`SELECT status,COALESCE(error,'') FROM automation_events WHERE id=?`, eventID).Scan(&eventStatus, &eventError); err != nil {
		t.Fatal(err)
	}
	if eventStatus != "pending" || !strings.Contains(eventError, "concurrent automation dispatch limit") {
		t.Fatalf("event status=%q error=%q", eventStatus, eventError)
	}
	if _, err := fixture.auth.db.Exec(`UPDATE automation_runs SET status='dispatch_failed',error='test complete',updated_at=? WHERE id=?`, nowMillis(), "webhook-blocker-run"); err != nil {
		t.Fatal(err)
	}
	if err := fixture.server.recoverPendingAutomationEvents(context.Background(), time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := fixture.auth.db.QueryRow(`SELECT status,COALESCE(error,'') FROM automation_events WHERE id=?`, eventID).Scan(&eventStatus, &eventError); err != nil {
		t.Fatal(err)
	}
	if eventStatus != "processed" {
		t.Fatalf("recovered event status=%q error=%q", eventStatus, eventError)
	}
	var runStatus, runEventID string
	if err := fixture.auth.db.QueryRow(`SELECT status,COALESCE(event_id,'') FROM automation_runs WHERE automation_id=? AND event_id=?`, automationID, eventID).Scan(&runStatus, &runEventID); err != nil {
		t.Fatal(err)
	}
	if runStatus != "dispatched" || runEventID != eventID {
		t.Fatalf("run status=%q event=%q", runStatus, runEventID)
	}
	if len(fake.snapshot()) != 4 {
		t.Fatalf("recovered webhook host calls=%#v", fake.snapshot())
	}
}

func TestAutomationWebhookStaleProcessingEventIsRecoveredAfterCrashWindow(t *testing.T) {
	fixture, fake, automationID := prepareAutomationRunNowAdmissionTest(t, "stale-webhook-recovery-host")
	var triggerID string
	if err := fixture.auth.db.QueryRow(`SELECT id FROM automation_triggers WHERE automation_id=? AND kind='webhook'`, automationID).Scan(&triggerID); err != nil {
		t.Fatal(err)
	}
	eventID := "stale-processing-event"
	old := nowMillis() - automationEventProcessingStaleAfterMs - 1000
	if _, err := fixture.auth.db.Exec(`INSERT INTO automation_events(id,organization_id,trigger_id,automation_id,event_key,provider,event_type,title,payload,status,created_at,received_at,dispatch_started_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		eventID, fixture.orgID, triggerID, automationID, "stale-delivery", "webhook", "webhook", "Stale webhook", `{"stale":true}`, "processing", old, old, old); err != nil {
		t.Fatal(err)
	}
	if err := fixture.server.recoverPendingAutomationEvents(context.Background(), time.Now()); err != nil {
		t.Fatal(err)
	}
	var status string
	if err := fixture.auth.db.QueryRow(`SELECT status FROM automation_events WHERE id=?`, eventID).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "processed" {
		t.Fatalf("stale event status=%q", status)
	}
	var runStatus string
	if err := fixture.auth.db.QueryRow(`SELECT status FROM automation_runs WHERE automation_id=? AND event_id=?`, automationID, eventID).Scan(&runStatus); err != nil {
		t.Fatal(err)
	}
	if runStatus != "dispatched" {
		t.Fatalf("run status=%q", runStatus)
	}
	if len(fake.snapshot()) != 4 {
		t.Fatalf("stale webhook host calls=%#v", fake.snapshot())
	}
}
