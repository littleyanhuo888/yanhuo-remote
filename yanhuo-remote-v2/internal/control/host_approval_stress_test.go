package control

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand"
	"strings"
	"sync"
	"testing"
	"time"
)

// hostApprovalJournalState counts approval_request items in one fake host
// session journal by status, plus how many distinct turns reached "completed".
func hostApprovalJournalState(fake *fakeHostWorkspaceService, sessionID, approvalID string) (pending, answered, stale int, decisions []map[string]any, completions int) {
	fake.mu.Lock()
	defer fake.mu.Unlock()
	session := fake.sessions[sessionID]
	if session == nil {
		return 0, 0, 0, nil, 0
	}
	completedTurns := map[string]bool{}
	for _, stored := range session.events {
		var envelope hostChatEnvelope
		if json.Unmarshal([]byte(stored.data), &envelope) != nil || len(envelope.Event) == 0 {
			continue
		}
		var event hostChatDurableEvent
		if json.Unmarshal(envelope.Event, &event) != nil {
			continue
		}
		if event.Type == "item" {
			var item hostChatItem
			if json.Unmarshal(event.Item, &item) != nil || item.ID != approvalID || item.Kind != "approval_request" {
				continue
			}
			switch item.Status {
			case "pending":
				pending++
			case "answered":
				answered++
				var decision map[string]any
				if len(item.Decision) != 0 {
					_ = json.Unmarshal(item.Decision, &decision)
				}
				decisions = append(decisions, decision)
			case "stale":
				stale++
			}
		}
		if event.Type == "turn" && event.Turn != nil && event.Turn.Status == "completed" {
			completedTurns[event.Turn.ID] = true
		}
	}
	completions = len(completedTurns)
	return pending, answered, stale, decisions, completions
}

// TestHostApprovalStressIdempotencyAndConcurrency is the 100+ round approval
// race campaign for the Bot approval hardening work. Each round raises one
// real pending approval on the fake host (which implements true arbiter
// semantics: responses for non-pending approvals are dropped), fires
// concurrent submitHostApprovalDecision calls through the real
// websocket-backed host client, then verifies execution invariants on the
// host journal rather than on reply text:
//
//   - exactly one answered approval item per logical approval
//   - exactly one turn completion (one tool execution) per logical approval
//   - same-decision responders succeed or dedup; different-decision responders
//     always fail with a conflict error
//   - reusing an approval id on a later turn must still reach the host
func TestHostApprovalStressIdempotencyAndConcurrency(t *testing.T) {
	if testing.Short() {
		t.Skip("stress campaign")
	}
	fixture := newHostWorkspaceFixture(t, nil)
	ctx := context.Background()
	target := botExecutionTarget{
		Kind:        botExecutionTargetHostWorkspace,
		MachineID:   fixture.machineID,
		WorkspaceID: "ws-1",
		Harness:     defaultHostWorkspaceHarness,
	}
	rounds := 100
	rng := rand.New(rand.NewSource(20261221))
	type outcome struct {
		res map[string]any
		err error
	}
	failures := []string{}
	for round := 0; round < rounds; round++ {
		scenario := round % 4
		created := fixture.fake.handleTRPC("createSession", map[string]any{
			"workspaceId": "ws-1",
			"harness":     defaultHostWorkspaceHarness,
		})
		sessionID, _ := created.(map[string]any)["sessionId"].(string)
		if sessionID == "" {
			t.Fatalf("round %d: no session created", round)
		}
		fixture.fake.handleTRPC("prompt", map[string]any{
			"sessionId": sessionID,
			"clientId":  fmt.Sprintf("stress-%d", round),
			"content":   []any{map[string]any{"type": "text", "text": "approval-needed stress"}},
		})
		approvalID := fixture.fake.pendingApprovalID(sessionID)
		if approvalID == "" {
			t.Fatalf("round %d: no pending approval", round)
		}

		var decisions []map[string]any
		switch scenario {
		case 0:
			for i := 0; i < 5; i++ {
				decisions = append(decisions, map[string]any{"type": "accept"})
			}
		case 1:
			decisions = []map[string]any{
				{"type": "accept"}, {"type": "decline"}, {"type": "accept"},
				{"type": "decline"}, {"type": "accept_for_session"},
			}
		case 2:
			decisions = []map[string]any{{"type": "accept"}}
		default:
			decisions = []map[string]any{{"type": "decline"}}
		}

		results := make([]outcome, len(decisions))
		jitters := make([]time.Duration, len(decisions))
		for i := range jitters {
			jitters[i] = time.Duration(rng.Intn(4)) * time.Millisecond
		}
		var wg sync.WaitGroup
		for i, decision := range decisions {
			wg.Add(1)
			go func(index int, dec map[string]any) {
				defer wg.Done()
				if scenario != 2 {
					time.Sleep(jitters[index])
				}
				res, err := fixture.server.submitHostApprovalDecision(ctx, fixture.userID, fixture.orgID, target, sessionID, "", approvalID, dec)
				results[index] = outcome{res, err}
			}(i, decision)
		}
		wg.Wait()

		if scenario == 2 {
			// Sequential duplicate: the second identical response must dedup
			// without reaching the host again.
			before := len(fixture.fake.approvalInputs)
			res, err := fixture.server.submitHostApprovalDecision(ctx, fixture.userID, fixture.orgID, target, sessionID, "", approvalID, map[string]any{"type": "accept"})
			if err != nil {
				failures = append(failures, fmt.Sprintf("round %d seqdup: %v", round, err))
			} else if res["deduplicated"] != true {
				failures = append(failures, fmt.Sprintf("round %d seqdup: not deduplicated: %v", round, res))
			}
			if len(fixture.fake.approvalInputs) != before {
				failures = append(failures, fmt.Sprintf("round %d seqdup: duplicate reached host", round))
			}
		}

		if scenario == 3 {
			// The first decline batch is in flight/complete; now raise the same
			// approval id again on a later turn. A fresh response must reach
			// the host and answer the new pending item, not dedup against the
			// answered item of the earlier turn.
			fixture.fake.mu.Lock()
			session := fixture.fake.sessions[sessionID]
			turnID := fmt.Sprintf("host-turn-reuse-%d", round)
			session.currentTurnID = turnID
			session.pendingTurns[turnID] = true
			session.pendingApprovals[approvalID] = turnID
			fixture.fake.appendTurnLocked(session, turnID, "running", nil)
			fixture.fake.appendEventLocked(session, map[string]any{
				"type":   "item",
				"turnId": turnID,
				"item": map[string]any{
					"id":          approvalID,
					"kind":        "approval_request",
					"title":       "Approve dangerous command?",
					"status":      "pending",
					"startedAtMs": float64(1400),
				},
			})
			fixture.fake.mu.Unlock()
			before := len(fixture.fake.approvalInputs)
			res, err := fixture.server.submitHostApprovalDecision(ctx, fixture.userID, fixture.orgID, target, sessionID, "", approvalID, map[string]any{"type": "accept"})
			if err != nil {
				failures = append(failures, fmt.Sprintf("round %d reuse: %v", round, err))
			} else if res["deduplicated"] == true {
				failures = append(failures, fmt.Sprintf("round %d reuse: wrongfully deduplicated against earlier turn", round))
			}
			if len(fixture.fake.approvalInputs) != before+1 {
				failures = append(failures, fmt.Sprintf("round %d reuse: response did not reach host (before=%d after=%d)", round, before, len(fixture.fake.approvalInputs)))
			}
		}

		pending, answered, _, appliedDecisions, completions := hostApprovalJournalState(fixture.fake, sessionID, approvalID)
		if scenario == 3 {
			// The reuse scenario answers two logical approvals sharing one id:
			// one decline on the first turn, one accept on the second.
			if answered != 2 {
				failures = append(failures, fmt.Sprintf("round %d reuse: answered items=%d, want exactly 2", round, answered))
				continue
			}
			if completions != 2 {
				failures = append(failures, fmt.Sprintf("round %d reuse: completed turns=%d, want exactly 2 executions", round, completions))
			}
			continue
		}
		if answered != 1 {
			failures = append(failures, fmt.Sprintf("round %d scenario %d: answered items=%d, want exactly 1 (pending=%d)", round, scenario, answered, pending))
			continue
		}
		if completions != 1 {
			failures = append(failures, fmt.Sprintf("round %d scenario %d: completed turns=%d, want exactly 1 execution", round, scenario, completions))
		}
		if len(appliedDecisions) != 1 {
			failures = append(failures, fmt.Sprintf("round %d: no applied decision recorded", round))
			continue
		}
		appliedType, _ := appliedDecisions[0]["type"].(string)
		for index, out := range results {
			wantType, _ := decisions[index]["type"].(string)
			if wantType == appliedType {
				if out.err != nil {
					failures = append(failures, fmt.Sprintf("round %d responder %d: matching decision errored: %v", round, index, out.err))
				}
			} else {
				if out.err == nil {
					failures = append(failures, fmt.Sprintf("round %d responder %d: conflicting decision %q succeeded though %q was applied", round, index, wantType, appliedType))
				} else if !strings.Contains(out.err.Error(), "answered") {
					failures = append(failures, fmt.Sprintf("round %d responder %d: conflict error did not mention answered: %v", round, index, out.err))
				}
			}
		}
	}
	if len(failures) > 0 {
		if len(failures) > 12 {
			failures = append(failures[:12], fmt.Sprintf("... and %d more", len(failures)-12))
		}
		t.Fatalf("approval stress invariants violated:\n%s", strings.Join(failures, "\n"))
	}
}
