package control

import (
	"context"
	"errors"
	"testing"
)

func TestAutomationPromptVersionsListGetContentRestoreAndCoalesce(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	created := createAutomationForTest(t, fixture, nil)
	automationID := created["id"].(string)
	// Move the creation edit into the previous ten-minute bucket so the first
	// manual edit is a separate row, as it would be in real use across time.
	if _, err := fixture.auth.db.Exec(`UPDATE automation_prompt_versions SET window_bucket=window_bucket-1 WHERE automation_id=?`, automationID); err != nil {
		t.Fatal(err)
	}

	if _, err := automationSetPromptAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID, "prompt": "Second instructions"}); err != nil {
		t.Fatal(err)
	}
	if _, err := automationSetPromptAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID, "prompt": "Third instructions"}); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM automation_prompt_versions WHERE automation_id=?`, automationID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 2 {
		t.Fatalf("same-window edits should coalesce; count=%d", count)
	}
	listed, err := automationVersionsListAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"automationId": automationID, "limit": 10})
	if err != nil {
		t.Fatal(err)
	}
	versions := listed.([]map[string]any)
	if len(versions) != 2 {
		t.Fatalf("versions=%#v", versions)
	}
	latest := versions[0]
	if latest["contentHash"] == "" || latest["authorUserId"] != fixture.owner.ID || latest["authorName"] != fixture.owner.Name || latest["source"] != "human" {
		t.Fatalf("latest=%#v", latest)
	}
	if _, leaked := latest["content"]; leaked {
		t.Fatalf("list leaked content: %#v", latest)
	}
	content, err := automationVersionsGetContentAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"versionId": latest["id"].(string)})
	if err != nil {
		t.Fatal(err)
	}
	if content.(map[string]any)["content"] != "Third instructions" {
		t.Fatalf("content=%#v", content)
	}
	initial := versions[1]
	restored, err := automationVersionsRestoreAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"versionId": initial["id"].(string)})
	if err != nil {
		t.Fatal(err)
	}
	restoreRow := restored.(map[string]any)
	if restoreRow["source"] != "restore" || restoreRow["restoredFromVersionId"] != initial["id"] || restoreRow["content"] != "Review the repository." {
		t.Fatalf("restored=%#v", restoreRow)
	}
	prompt, err := automationGetPromptAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID})
	if err != nil {
		t.Fatal(err)
	}
	if prompt.(map[string]any)["prompt"] != "Review the repository." {
		t.Fatalf("prompt=%#v", prompt)
	}
	if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM automation_prompt_versions WHERE automation_id=?`, automationID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 3 {
		t.Fatalf("restore should append a distinct row; count=%d", count)
	}
}

func TestAutomationArchiveUnarchiveAndDeleteArchived(t *testing.T) {
	fixture := newAutomationTestFixture(t)
	ctx := context.Background()
	created := createAutomationForTest(t, fixture, nil)
	automationID := created["id"].(string)

	if _, err := automationDeleteArchivedAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID}); err == nil {
		t.Fatal("deleteArchived accepted a live automation")
	} else {
		var procedureErr *trpcProcedureError
		if !errors.As(err, &procedureErr) || procedureErr.code != "PRECONDITION_FAILED" {
			t.Fatalf("delete live err=%v", err)
		}
	}
	archived, err := automationArchiveAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID})
	if err != nil || archived.(map[string]any)["ok"] != true {
		t.Fatalf("archive=%#v err=%v", archived, err)
	}
	var enabled int
	var archivedAt any
	if err := fixture.auth.db.QueryRow(`SELECT enabled,archived_at FROM automations WHERE id=?`, automationID).Scan(&enabled, &archivedAt); err != nil {
		t.Fatal(err)
	}
	if enabled != 0 || archivedAt == nil {
		t.Fatalf("enabled=%d archivedAt=%v", enabled, archivedAt)
	}
	listed, err := automationListAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	if len(listed.([]map[string]any)) != 0 {
		t.Fatalf("archived automation remained in list: %#v", listed)
	}
	if _, err := automationRunNowAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID}); err == nil {
		t.Fatal("runNow accepted archived automation")
	}
	if _, err := automationUnarchiveAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID}); err != nil {
		t.Fatal(err)
	}
	if err := fixture.auth.db.QueryRow(`SELECT enabled,archived_at FROM automations WHERE id=?`, automationID).Scan(&enabled, &archivedAt); err != nil {
		t.Fatal(err)
	}
	if enabled != 0 || archivedAt != nil {
		t.Fatalf("unarchive should restore paused: enabled=%d archivedAt=%v", enabled, archivedAt)
	}
	if _, err := automationSetEnabledAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID, "enabled": true}); err != nil {
		t.Fatal(err)
	}
	if _, err := automationArchiveAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID}); err != nil {
		t.Fatal(err)
	}
	deleted, err := automationDeleteArchivedAPI(fixture.server, ctx, fixture.owner, fixture.orgID, map[string]any{"id": automationID})
	if err != nil || deleted.(map[string]any)["ok"] != true {
		t.Fatalf("deleted=%#v err=%v", deleted, err)
	}
	for _, table := range []string{"automations", "automation_triggers", "automation_prompt_versions", "automation_runs", "automation_events"} {
		var count int
		column := "automation_id"
		if table == "automations" {
			column = "id"
		}
		if err := fixture.auth.db.QueryRow(`SELECT COUNT(*) FROM `+table+` WHERE `+column+`=?`, automationID).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 0 {
			t.Fatalf("%s still has %d rows", table, count)
		}
	}
}
