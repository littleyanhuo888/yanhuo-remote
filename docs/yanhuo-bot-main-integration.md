# Yanhuo Remote — Bot Worktree Integration & Level 5 Full Takeover (Main Tree)

## Summary

Level 5 shared-session Bot takeover from read-only worktree `t-ab7166d4` (branch `task/t-ab7166d4`, baseline `8ddb284`) has been semantically merged into the main `yanhuo-remote-v2/internal/control/` package while preserving all existing main-workspace reliability, idempotency, and recovery WIP. In addition, three main-tree gaps were completed and verified:

1. **Session Identity & `chatSessionId` Drift Re-resolution (`resolveHostChatSession`)**:
   - Every takeover read/write (`agent.hostSessionState`, `agent.attachHostSession`, `agent.promptSession` with `chatSessionId`, `agent.respondToApproval`, inbound `/attach`, `/continue`, `/status`, `/approve`, `/reject`, `/cancel`) validates the full authorized identity tuple: `(organizationId, machineId, projectId, workspaceId, chatSessionId, harnessSessionId, engine, epoch)`.
   - When a Desktop restart closes an old `chatSessionId` and reopens a live session under a new `chatSessionId` sharing the same `harnessSessionId` in the exact same `(organization, machine, workspace)`, Bot re-resolves cleanly and reports `reResolved: true`, `requestedChatSessionId`, and `resolvedChatSessionId`.
   - When multiple live sessions match the same `harnessSessionId` in the same workspace, Bot **refuses explicitly** with HTTP `409 CONFLICT` (`reason: "ambiguous_successor_sessions"`) and a structured `candidates` list — never guessing or creating a replacement session.
   - Cross-workspace successors are never selected; wrong machine, missing host authorization, offline host, unknown session, and dead session (on attach) fail closed with zero local/SSH fallback.
2. **Real Bot Inbound Message Routing & Interactive Command Adapter (`bot_inbound_commands.go`)**:
   - Wired directly into `channelMessage.send` → `triggerBotsForChannelMessage` → `handleBotInboundMessage` (covering both DM messages and `@bot` channel mentions), as well as `agent.inboundMessage` and slash commands on `agent.promptSession`.
   - Persists per-session host binding (`organizationId`, `machineId`, `projectId`, `workspaceId`, `harness`, `agentConfigId`, `modelId`, `effortId`, `chatSessionId`, `harnessSessionId`, `epoch`, `explicitSession`) durably in `agent_sessions.host_target_binding`.
   - Supports `/help`, `/machines`, `/machine`, `/workspaces`, `/workspace`, `/catalog`, `/engine`, `/model`, `/sessions`, `/attach` (`/takeover`), `/continue`, `/status` (`/state`), `/approvals`, `/approve` (`/accept`), `/reject` (`/decline`), `/cancel` (`/stop`, `/interrupt`), `/results` (`/history`), and `/unbind`, plus plain non-command follow-up prompts routed directly into the durable `agent_turns` → Host `chat-v3` pipeline.
   - Duplicate inbound delivery (`channelMessage.send` with identical `clientId` → deterministic `promptId = "msg-" + triggerMessageID`) is deduplicated cleanly across `agent_turns(session_id, prompt_id)`, `channel_messages(author_id, channel_id, client_id)`, and `agent_session_events(dedupe_key)`.
3. **Host & Control-Plane Restart Recovery + Approval Idempotency**:
   - Host restart leaving a dead session refuses `attachHostSession` with `409 CONFLICT` and resumes cleanly on explicit continuation via `createSession(resume: {harnessSessionId, replacesSessionId})`.
   - `controld` restart mid-attach reconciles both already-completed and still-running Host turns via `reconcileRecoveredHostWorkspaceTurn` without re-sending prompts.
   - Duplicate identical approvals return `{responded: true, deduplicated: true, alreadyAnswered: true}` without issuing redundant Host calls; opposite decisions return `409 CONFLICT` backed by the Host journal arbiter.

## Files Changed in Main (`yanhuo-remote-v2/internal/control/`)

### Semantically Merged (Modified)
- `auth.go` — preserves main's execution metadata & `agent_session_events.dedupe_key` migrations and adds `ensureAgentSessionHostBindingColumn` (`agent_sessions.host_target_binding`).
- `bot_llm.go` — adds `HostSession *hostSessionSummary` to `botGenerationResult`.
- `hostagent_client.go` — preserves main's `stableHostCommandID` idempotent Host command IDs; adds POST classification for Host project/workspace/agent/engine mutations, `listWorkspaces`, expanded `hostChatSessionRow` (`TerminalID`, `QueuedCount`, `UpdatedAt`), paginated `readSessionJournal`, and Host-journal `approvalState`.
- `trpc.go` — adds structured error extra payload support (`newTRPCErrorWithData` / `trpcErrorExtra`), dispatches `agent.attachHostSession`, `agent.listHostSessions`, `agent.listHostWorkspaces`, `agent.hostSessionState`, `agent.hostCatalog`, `agent.hostTurnState`, `agent.inboundMessage`, and routes `agent.promptSession` optional `chatSessionId` and slash commands.
- `host_workspace_runtime.go` — preserves all main WIP (`HostPromptStarted`, pre-send marker persistence, `hostMirrorDedupeKey`, 5-attempt discovery/cancel/removeQueuedPrompt recovery); adds `resolveHostChatSession`, `findLiveHostSessionSuccessors`, `hostSessionAmbiguousError`, `attachHostWorkspaceTurn`, `collectTurnInto`, `summarizeHostSession`, `submitHostApprovalDecision`, and Host-arbiter approval verification.
- `agents.go` — preserves all main WIP (race-free INSERT dedup, queued FIFO session lock, cancellation janitor, recovery reconciliation); adds `promptAgentSessionOnHostSession`, `hostChatSessionID` propagation, `seedHostAttachExecution`, attach dispatch in `runBotTurnWithResume`, attach-aware cancel/recovery, and `handleBotInboundMessage` routing in `triggerBotsForChannelMessage`.
- `host_workspace_test.go` — preserves all main WIP fake-host reliability tests; adds `key *rsa.PrivateKey` and `channelID` to `hostWorkspaceFixture` and `workspace.list` handler to `fakeHostWorkspaceService`.

### Added
- `host_session_takeover.go` — Level 5 takeover tRPC APIs (`hostTargetInput`, `listHostWorkspacesAPI`, `listHostSessionsAPI`, `hostSessionStateAPI`, `hostCatalogAPI`, `attachHostSessionAPI`, `hostSessionTurnStateAPI`, `hostHarnessForPreset`) and durable `botSessionHostBinding` persistence.
- `bot_inbound_commands.go` — real Bot inbound message parser (`parseBotCommand`), interactive command adapter (`handleBotInboundMessage`, `handleBotInboundMessageAPI`), and deduplicated channel/DM reply posting.
- `host_session_takeover_test.go` — Level 5 fake-host Scenarios A–F, HTTP/tRPC dispatch, stream reconnect, catalog, and idempotency tests (adapted for main's per-prompt `commandId` dedup and deterministic reconnect sync).
- `host_session_takeover_extended_test.go` — Scenarios G (`chatSessionId` drift re-resolution, ambiguity refusal, cross-workspace isolation), H (full inbound Bot DM & `@bot` channel E2E), and I (Host restart resume, `controld` restart attach reconciliation, approval idempotency/conflict).
- `host_session_takeover_real_test.go` — gated real Linux Host test suite (`TestLevel5RealIsolationGuard`, `TestLevel5RealLinuxHostSharedSession`), prepared for Phase 4 without touching `yanhuo001.boxd`.
- `host_session_takeover_probe_test.go` — gated diagnostic probe (`TestLevel5RealProbeDebug`, `YH_LEVEL5_REAL_PROBE=1`).

## Verification Results (Observed Locally)

All four required Go verification commands were executed cleanly from `yanhuo-remote-v2/`:

| Command | Result | Duration / Notes |
| --- | --- | --- |
| `/c/Go/bin/go.exe vet ./...` | PASS (exit 0) | Zero warnings/errors |
| `/c/Go/bin/go.exe test ./... -count=1` | PASS (exit 0) | All 13 tested Go packages passed (`internal/control` 52.294s) |
| `/c/Go/bin/go.exe test ./internal/control/ -run TestLevel5 -count=1 -v` | PASS (exit 0) | 17 passed, 2 real-Linux gated tests skipped (`7.146s`) |
| `/c/Go/bin/go.exe build ./cmd/controld` | PASS (exit 0) | Clean build (temporary binary removed afterward) |

### Scenario Matrix

| Scenario | Test(s) | Status |
| --- | --- | --- |
| A — Desktop task, Bot attach/approve, Desktop sees result | `TestLevel5ScenarioADesktopTaskBotTakesOverApprovesDesktopSeesResult` | PASS |
| B — Bot creates session, Desktop resumes & continues | `TestLevel5ScenarioBBotCreatesDesktopResumesAndContinues` | PASS |
| C — Desktop away, Bot controls, Desktop reconnects | `TestLevel5ScenarioCDesktopAwayBotControlsDesktopReconnects` | PASS |
| D — Concurrent Desktop/Bot approval race | `TestLevel5ScenarioDConcurrentApprovalSynchronises` | PASS |
| E — Bot cancel interrupts Host turn, Desktop sees interrupted | `TestLevel5ScenarioEBotCancelInterruptsHostTurnDesktopSeesIt` | PASS |
| F — Wrong target / unauthorized / offline / cross-workspace refusal | `TestLevel5ScenarioFWrongTargetIsRefusedWithoutFallback`, `TestLevel5ContinueNamedSessionRefusesOtherWorkspaceWithoutCreating` | PASS |
| G — Desktop restart `chatSessionId` drift re-resolution, ambiguity refusal, cross-workspace isolation | `TestLevel5ScenarioGDesktopRestartChatSessionIdDriftReResolution`, `TestLevel5ScenarioGAmbiguousSuccessorSessionsRefusedExplicitly`, `TestLevel5ScenarioGCrossWorkspaceSuccessorIsNeverReResolved` | PASS |
| H — Real inbound Bot DM & `@bot` channel full takeover E2E | `TestLevel5ScenarioHInboundBotChannelAndDMFullTakeoverE2E` | PASS |
| I — Host restart resume, `controld` restart attach recovery, approval idempotency | `TestLevel5ScenarioIHostRestartAndControlPlaneRestartResumeAndIdempotency` | PASS |
| Additional — Idempotent attach, stream drop reconnect, host catalog, harness mapping, HTTP tRPC, real isolation guard | `TestLevel5AttachIsIdempotentAndNeverDuplicatesHostWork`, `TestLevel5AttachReconnectsAfterStreamDrop`, `TestLevel5HostCatalogListsAgentsAndModels`, `TestLevel5HostHarnessForPreset`, `TestLevel5ProceduresOverHTTP`, `TestLevel5RealIsolationGuard` | PASS |
| Real Linux Host (Phase 4) | `TestLevel5RealLinuxHostSharedSession`, `TestLevel5RealProbeDebug` | SKIPPED (gated by `YH_LEVEL5_REAL_MACHINE_ID` / `YH_LEVEL5_REAL_SSH_ALIAS` / `YH_LEVEL5_REAL_PROBE`) |

## Phase 4 Real-Linux Readiness & Scope Boundaries

- Source worktree `.worktrees/t-ab7166d4` remained strictly read-only and unmodified.
- `yanhuo001.boxd` was **not** modified or accessed during this integration pass.
- `paradev-build/` and desktop installation directories were **not** modified.
- Paid model calls: `0`. External messaging platform webhook integration: `NOT TESTED` (tested over real `controld` HTTP `channelMessage.send` DM and `@bot` channel mention routes).
- Phase 4 execution command (when ready against `yanhuo001.boxd`):
  ```bash
  YH_LEVEL5_REAL_MACHINE_ID=<machine-id> \
  YH_LEVEL5_REAL_SSH_ALIAS=yanhuo001.boxd \
  YH_LEVEL5_REAL_HOST_URL=http://127.0.0.1:14879 \
  YH_LEVEL5_REAL_EVIDENCE=docs/yanhuo-level5-bot-main-real-evidence.json \
  /c/Go/bin/go.exe test ./internal/control/ -run TestLevel5RealLinuxHostSharedSession -count=1 -v
  ```
  Optional unified workspace overrides: `YH_LEVEL5_REAL_SKIP_SETUP=1`, `YH_LEVEL5_REAL_PROJECT_ID`, `YH_LEVEL5_REAL_WORKSPACE_ID`.
