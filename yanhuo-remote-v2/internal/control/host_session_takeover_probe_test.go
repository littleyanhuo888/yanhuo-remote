package control

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// TestLevel5RealProbeDebug is a diagnostic for the shared Linux environment:
// it walks the relay → bridge → host chain one call at a time and prints
// timings and raw stream frames. Gated by YH_LEVEL5_REAL_PROBE=1.
func TestLevel5RealProbeDebug(t *testing.T) {
	if os.Getenv("YH_LEVEL5_REAL_PROBE") != "1" {
		t.Skip("set YH_LEVEL5_REAL_PROBE=1 to run the relay probe")
	}
	env := level5RealEnvironment(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	httpServer, control, key, auth, ownerID := relayAccessFixture(t)
	control.relayURL = httpServer.URL
	user, err := auth.UserByID(ctx, ownerID)
	if err != nil {
		t.Fatal(err)
	}
	orgs, err := auth.OrganizationsForUser(ctx, user.ID)
	if err != nil || len(orgs) == 0 {
		t.Fatal(err)
	}
	orgID := orgs[0].ID
	if _, _, err := auth.EnsureHost(ctx, HostRegistration{OrganizationID: orgID, MachineID: env.machineID, Name: "Linux shared host"}, user.ID); err != nil {
		t.Fatal(err)
	}
	jwt := mintControlJWT(t, key, "http://control.test", user.ID, []string{orgID})
	bridge := startLevel5RealBridge(ctx, t, control, httpServer.URL, orgID+":"+env.machineID, jwt, env)
	client := control.newHostAgentClient(orgID, env.machineID, user.ID)
	step := func(name string, fn func() error) {
		start := time.Now()
		err := fn()
		t.Logf("%s: %v (%s) bridgeRequests=%v", name, err, time.Since(start).Round(time.Millisecond), bridge.requestCount(""))
		if err != nil {
			t.FailNow()
		}
	}
	step("workspace.get", func() error {
		_, err := client.workspace(ctx, "abe7e686-a4ae-4c62-8a1a-913a78a1e642")
		return err
	})
	step("agents.models", func() error {
		_, _, err := validateHostWorkspaceCatalogSelection(ctx, client, botExecutionTarget{Kind: botExecutionTargetHostWorkspace, MachineID: env.machineID, WorkspaceID: "abe7e686-a4ae-4c62-8a1a-913a78a1e642", Harness: defaultHostWorkspaceHarness})
		return err
	})
	step("engine.get", func() error {
		var state map[string]any
		if err := client.callTRPC(ctx, "", "agents.yanhuoCoderEngineGet", map[string]any{}, &state); err != nil {
			return err
		}
		t.Logf("engine=%v", state)
		return nil
	})
	step("engine.set cli", func() error {
		var state map[string]any
		return client.callTRPC(ctx, "", "agents.yanhuoCoderEngineSet", map[string]any{"mode": "cli", "customCliPath": "/tmp/yanhuo-level3-linux/bin/yanhuo"}, &state)
	})
	var sessionID string
	step("createSession", func() error {
		created, err := client.createSession(ctx, hostChatCreateSessionInput{WorkspaceID: "abe7e686-a4ae-4c62-8a1a-913a78a1e642", Harness: defaultHostWorkspaceHarness, ModeID: hostChatAgentDefaultMode})
		if err == nil {
			sessionID = created.SessionID
			t.Logf("session=%s epoch=%s", created.SessionID, created.Epoch)
		}
		return err
	})
	step("prompt MOCK_WRITE", func() error {
		_, err := client.prompt(ctx, sessionID, "probe-bot", []hostChatUserContent{{Type: "text", Text: "MOCK_WRITE:/tmp/yanhuo-level5-bot/project-b/probe.txt|PROBE"}})
		return err
	})
	step("stream 45s", func() error {
		conn, err := client.openStream(ctx, sessionID, nil)
		if err != nil {
			return err
		}
		defer conn.Close(websocket.StatusNormalClosure, "done")
		deadline := time.Now().Add(45 * time.Second)
		for time.Now().Before(deadline) {
			readCtx, cancelRead := context.WithDeadline(ctx, deadline)
			_, data, err := conn.Read(readCtx)
			cancelRead()
			if err != nil {
				return fmt.Errorf("stream read: %w", err)
			}
			var envelope hostChatEnvelope
			if json.Unmarshal(data, &envelope) == nil {
				kind := ""
				if len(envelope.Event) > 0 {
					var event struct {
						Type string        `json:"type"`
						Turn *hostChatTurn `json:"turn"`
						Item *hostChatItem `json:"item"`
					}
					_ = json.Unmarshal(envelope.Event, &event)
					kind = event.Type
					if event.Turn != nil {
						kind += ":" + event.Turn.Status
					}
					if event.Item != nil {
						kind += ":" + event.Item.Kind + ":" + event.Item.Status + ":" + event.Item.ID
					}
				}
				t.Logf("frame seq=%d %s", envelope.Cursor.Seq, kind)
			}
		}
		return nil
	})
}
