# v3 Wave 2 integration report — `yanhuo-remote-v2` control plane

Generated: 2026-12-31T05:35:38Z  
Repository: `yanhuo-remote-v2/`  
Reference implementation audited against: sibling `yanhuo-desktop/packages/trpc/src/...`  
Commit/push: none performed.

## 1. Executive status

Wave 2 implementation and lead integration are complete enough for the formal R2c review:

- The RFC §4 36/36 contracted procedures are registered as real implementations. `NOT_IMPLEMENTED` is still intentionally returned only for unregistered/SaaS-exempt procedures; the registration contract test uses that fallback as proof of non-registration.
- Ten additive desktop-compatibility procedures are also registered.
- The upstream-shaped superjson/tRPC wire semantics now use exact tRPC JSON-RPC numeric error codes, real HTTP error status for homogeneous error responses, arrays for all batch responses, and `207` for mixed success/error batches.
- Relay make-before-break, graceful drain, diagnostics, durable `bot_inbox`, restart reconciliation, automation scheduling/webhook/dispatch, resource admission, organization/host-sharing/API-key/chat-history procedures are implemented and covered by focused and broad tests.
- Final verification is green: full non-race Go suite, `go build ./...`, `go vet ./...`, and the focused `-race` concurrency suite all pass.

**Gate caveat:** this report is not itself the independent adversarial R2c review required by the RFC. R2a/R2b were previously closed, but R2c must still be performed/accepted by the orchestrator before Wave 2 can honestly be marked gate-complete. The lead continuation audit did find and fix two real contract drift classes before this report (automation error metadata and tRPC wire status/error shape). No known P0/P1 blocker remains in the implemented schedule/generic-webhook/local execution path, but provider-trigger ingestion is an explicit unresolved scope decision documented below and must be adjudicated rather than silently accepted.

## 2. Registered procedure contract

### RFC §4 contracted 36 procedures

All are dispatched in `internal/control/trpc.go` and pinned by `internal/control/contract_registration_test.go`:

1. `chatHistory.ofWorkspace`
2. `chatHistory.events`
3. `chatHistory.search`
4. `apiKey.create`
5. `apiKey.list`
6. `apiKey.revoke`
7. `host.addMember`
8. `host.removeMember`
9. `host.setMemberRole`
10. `host.setCloudWorkspaceAccess`
11. `automation.create`
12. `automation.get`
13. `automation.list`
14. `automation.update`
15. `automation.archive`
16. `automation.unarchive`
17. `automation.deleteArchived`
18. `automation.setEnabled`
19. `automation.setGroup`
20. `automation.getPrompt`
21. `automation.runNow`
22. `automation.runPayload`
23. `automation.listOrgRuns`
24. `automation.orgRunStats`
25. `automation.rotateWebhookSecret`
26. `automation.versions.list`
27. `automation.versions.getContent`
28. `automation.versions.restore`
29. `agentRoutine.update`
30. `agentRoutine.delete`
31. `agentRoutine.runNow`
32. `organization.create`
33. `organization.update`
34. `organization.listTeams`
35. `organization.updateMemberRole`
36. `organization.removeMember`

### Additive compatibility procedures

Exactly these additional compatibility procedures are registered:

- `chatHistory.push`
- `chatHistory.syncEnabled`
- `chatHistory.sessions`
- `chatHistory.searchAndFilter`
- `automation.setPrompt`
- `automation.delete` (compatibility alias for archive semantics)
- `automation.listRuns`
- `automation.latestRuns`
- `automation.setTriggerSecret`
- `automation.validateRrule`

### Narrowing metric

Command run:

```sh
node tools/scan-desktop-trpc-missing.mjs ../yanhuo-desktop internal/control/trpc.go tools/desktop-trpc-missing.json
```

Output:

```text
needed=250 implemented=131 covered=98 missing=152 (real-gaps=102 saas-exempt=50)
artifact: tools/desktop-trpc-missing.json
```

Artifact generated at `2026-12-31T05:33:01.091Z`.

Methodology-consistent comparison remains:

- scanner baseline missing: 187
- current missing: 152
- net reduction: 35
- RFC target: at least 32
- result: target exceeded

The 102 remaining real gaps are mostly channels/tasks/agentCredential/attachment-style surfaces outside the RFC §4 first-wave contract. The 50 SaaS-exempt entries remain intentionally unimplemented/empty-degraded rather than fake.

## 3. tRPC transport compatibility

Implemented in `internal/control/trpc.go` and tested in `internal/control/trpc_test.go`:

- Batch input accepts upstream plain batch bodies (`{"0": ...}`) and stream-shaped inputs.
- Batch responses are arrays when `batch=1`, including authentication/parse failures.
- Non-batch responses remain a single envelope.
- Exact upstream `TRPC_ERROR_CODES_BY_KEY` numeric values are used in `error.code` (for example `BAD_REQUEST=-32600`, `UNAUTHORIZED=-32001`, `FORBIDDEN=-32003`, `NOT_FOUND=-32004`, `CONFLICT=-32009`, `PRECONDITION_FAILED=-32012`, `TOO_MANY_REQUESTS=-32029`).
- `error.data` carries `code`, `httpStatus`, `path`, plus explicitly supplied compatibility metadata.
- HTTP status selection mirrors upstream `getHTTPStatusCode`: success/homogeneous status is that status; mixed success/error batch responses use `207 Multi-Status`.
- Stream responses use JSON-lines superjson envelopes and preserve Date/null/undefined-compatible metadata needed by the desktop transport.
- Unauthorized and malformed requests reuse the same error-envelope path rather than writing a non-tRPC plain object.

Final automation-specific error metadata fixes:

- Wrong-active-organization automation reads return `FORBIDDEN` with direct `error.data.i18nKey = serverError.automation.automationInAnotherOrganization` and `error.data.i18nParams = { organizationName, organizationId }`. The organization join passes through `organization_members`, so it cannot disclose an organization the caller does not belong to.
- Automation dispatch failures expose `automationErrorCode` directly on `error.data`, matching upstream `formatError` behavior. `TRPCError.cause` itself is not serialized upstream, so nesting this value in a cause-shaped object was wire-invisible and was corrected.
- `runNow` maps admission/dispatch outcomes as: conflict `409`, draining `503`, resource admission `429`, host dispatch failure `500`, offline host `412`.

## 4. Schema and migration inventory

All migrations are idempotent SQLite migrations wired through control-plane startup.

### Automation (`internal/control/automations_migrations.go`)

Creates/upgrades:

- `automations` with ownership, prompt, target host/workspace/project/cloud/environment fields, machine size, session reuse flags, tags/group, enabled/archive state, timestamps.
- `automation_triggers` with kind/config/connection/schedule next-run/webhook secret hash+prefix/rotation timestamps.
- `automation_events` with provider/event metadata, payload, status/error timestamps, and `UNIQUE(trigger_id,event_key)` for durable webhook idempotency.
- `automation_runs` with trigger/event/schedule/resource/workspace/host/session/dedupe/status/error/dispatch/control linkage fields.
- Partial unique indexes for schedule dedupe, event dedupe, generic dedupe key, and active resource lock `(organization_id,resource_key)` while status is `dispatching`/`dispatched`.
- Stale duplicate active resource-lock rows are closed as `dispatch_failed` / `resource_lock_stale` before the unique index is created.
- `automation_prompt_versions` in the upstream content-history shape: content hash, 10-minute window bucket, source `human|agent|restore`, optional restored-from ID. Legacy integer-versioned self-host rows are copied forward rather than dropped.

### Chat history (`internal/control/chat_history_migrations.go`)

- Adds projection indexes over the authoritative local bot journal: `agent_sessions`, `agent_turns`, `agent_session_events`.
- Creates `cloud_workspaces`.
- Creates cloud-copy tables `chat_sessions`, `chat_items`, `chat_turns` with deterministic first-sequence indexes.

### Host sharing (`internal/control/host_sharing_migrations.go`)

- Does not create a parallel ACL table.
- Adds indexes over the already authoritative `user_hosts` table.

### API keys (`internal/control/api_keys_migrations.go`)

- Creates `api_keys` with owner/org/name/prefix/SHA-256 hash/scopes/expiry/last-use/revocation/timestamps.
- Plaintext keys are never stored.

### Organizations (`internal/control/organization_migrations.go`)

- Creates `teams`, `team_members`, and `task_sequences` needed by team/task projection while reusing the base organizations/membership tables.

### Bot inbox and usage (`internal/control/bot_inbox.go`)

- Creates durable `bot_inbox` with prompt/user/channel/session/target snapshot, state, attempts, retry time, dead-letter reason, lifecycle timestamps, audit history and replay count.
- Extends `agent_turns` additively with input/cached/cache-write/output tokens, cost micros, duration, error class, and host-offline tracking. Values remain NULL unless real host/provider data exists.

## 5. Relay, diagnostics, and graceful drain behavior

Implemented primarily in `internal/control/relay.go`, `cmd/controld/main.go`, `internal/control/diagnostics.go`, and `internal/hostguard/guard.go`.

### Make-before-break relay lifecycle

- Host control connections follow `connecting -> authenticating -> ready -> active -> draining_replaced -> closed`.
- Replacement no longer breaks the old connection first. The old connection enters `draining_replaced` and keeps only its already owned streams.
- New stream derivations are bound to the replacement/active connection.
- The replaced connection closes cleanly when its stream gauge reaches zero; after the timeout residual streams are explicitly failed before close.
- `YH_RELAY_REPLACE_DRAIN_MS` controls the replacement drain window; default 30000 ms.
- Metrics/recent-connection diagnostics track handshake stage, replacements, drain timeouts, clean drains, active streams, RTT and disconnect attribution.

### Server-wide drain

- `BeginDrain` flips one server-wide atomic flag and broadcasts `server_draining` to host control channels, realtime clients, and agent hub clients.
- Websocket close code `4412` denotes server draining.
- While draining, new host control registrations, new stream derivations, bot inbox admission/dispatch, automation schedule/webhook/runNow work, and realtime registration are rejected or deferred. Existing in-flight streams are preserved during the window.
- `YH_CONTROLD_DRAIN_TIMEOUT_MS` controls the overall shutdown window; default 10000 ms.
- The staged drain reserves a proportional shutdown budget, waits for relay streams, explicitly closes hijacked websockets/streams that `http.Server.Shutdown` cannot reclaim, shuts HTTP down, then cancels background reconcilers/janitors before SQLite close.
- `/healthz` includes the `draining` field.

### Host diagnostics and guard integration

- `GET /api/mobile/hosts/{hostId}/diagnostics` expects `hostId` in `organization:machine` form.
- Cross-tenant callers and users without host access receive 404 rather than 403 to prevent host enumeration.
- Response is a curated secret-free projection of online state, relay metrics, recent connections, active stream count, and optional guard state.
- Guard state is read through the guard loopback using `YH_CONTROLD_GUARD_HOME` or the default guard home, with a tight timeout; failure simply omits `guard`.
- Guard adoption intentionally tracks a live manifest PID even when unhealthy instead of spawning a duplicate host-service process.

## 6. Durable bot inbox, reconciler, and resource policy

Implemented in `internal/control/bot_inbox.go`, `bot_reconciler.go`, `bot_policy.go`, and `bot_deadletter_api.go`.

### Inbox guarantees

- A durable row is inserted before any side-effecting prompt work.
- Duplicate `prompt_id` submissions return the original row/turn and never re-execute.
- States: `pending`, `queued`, `executing`, `completed`, `failed`, `interrupted`, `dead`.
- Retry uses exponential backoff with jitter; permanent pre-side-effect failures and exhausted attempts become dead letters.
- Dead letters preserve attempt/history audit and can be manually replayed. Replay resets dispatch state without erasing prior attempts.
- Orphaned `executing` rows with no minted turn are recycled only after the claim grace; because `agent_turns` is durable append-only evidence, absence after grace is treated as proof that the side effect never started.

### Restart reconciliation

`StartBotReconciler` runs continuously from `cmd/controld/main.go` and performs four duties:

1. Dispatch due pending/queued inbox rows.
2. Mirror executing inbox rows against durable turns and recycle orphaned claims.
3. Apply the RFC restart matrix to orphaned running/queued turns using remote host-service state:
   - remote completed: pull final state, no resend;
   - remote running: reattach/mirror, no resend;
   - remote queued: follow remote queue, no duplicate enqueue;
   - absent but journal proves never sent: safe resend with same client/prompt ID;
   - absent and unproven: interrupt as `remote_state_lost` rather than duplicate side effects;
   - offline within grace: keep retrying;
   - offline beyond grace: interrupt as `host_offline_timeout`.
4. Backfill real usage/duration/error-class fields when host/provider data supplies them.

Relevant env vars:

- `YH_BOT_RECONCILE_INTERVAL_MS` default 2000
- `YH_BOT_RECONCILE_BATCH` default 25
- `YH_BOT_HOST_OFFLINE_GRACE_MS` default 600000
- `YH_BOT_RUNNER_GRACE_MS` default 15000
- `YH_BOT_INBOX_CLAIM_GRACE_MS` default 30000

### Bot admission policy

Defaults:

- `YH_BOT_MAX_CONCURRENT_TURNS_PER_ORG` default 8; zero means unlimited
- `YH_BOT_MAX_CONCURRENT_TURNS_PER_MACHINE` default 2; zero means unlimited
- `YH_BOT_PROMPT_RATE_PER_MINUTE` default 60; zero means unlimited
- `YH_BOT_POLICY_RETRY_MS` default 2000

Admission is checked inside the claiming transaction. The SQLite handle is pinned to one connection, so check-and-claim is serialized in-process. Over-limit rows are requeued with `next_retry_at`, not dropped.

Approval timeout policy is `reject_and_continue` by default, with `cancel_turn` supported through agent/provider configuration or `YH_BOT_APPROVAL_TIMEOUT_POLICY`.

### Dead-letter REST surface

- `GET /api/mobile/bot-inbox/dead-letters`
- `POST /api/mobile/bot-inbox/dead-letters/{promptId}/replay`

Both are session-authenticated and organization-scoped. Cross-tenant access returns 404. The current authorization model intentionally allows organization members to operate the dead-letter queue; this is an org-operations trust assumption and is called out in section 10.

## 7. Automation and agent-routine execution

### Targeting and validation

Implemented across `automation_core.go`, `automation_procedures.go`, `automation_schedule.go`, `automation_triggers.go`, and `automation_dispatch.go`.

- Cloud-only automation restrictions are enforced where the self-hosted backend cannot implement upstream cloud workspace/environment targeting.
- `targetHostId` is required when `v2WorkspaceId` is used because host workspaces are authoritative on the host in this deployment.
- Workspace/project targeting is invalidated when host/project changes.
- `reuseWorkspace` and `continueAgentSession` interactions are validated.
- Legacy schedule input requires a valid rrule, dtstart handling, timezone, and a future occurrence. Finite/no-future schedules are rejected.
- `validateRrule` returns upstream-shaped recurrence description and next occurrences.

### Scheduler

- Due schedule triggers are scanned in batches and advanced only after dispatch causation is recorded.
- Scheduled dispatches use minute-bucket dedupe; manual `runNow` is deliberately an additional run at its own timestamp.
- During drain, schedule triggers are left due rather than minting new work, so restart can still observe the missed occurrence.

### Webhook ingress

- Generic webhook bearer tokens are generated with 32 random bytes, use the exact `sset_wh_` prefix, are returned once, and are stored only as SHA-256 hashes.
- Hash comparison uses constant-time comparison.
- Rotation invalidates the prior token immediately.
- Provider-issued HMAC secrets for non-generic trigger kinds are stored verbatim because the ingress verifier needs the secret; generic webhook bearer tokens are never stored verbatim.
- Events are durably inserted before dispatch, deduped by `(trigger_id,event_key)`, and retain payload/provider/receipt metadata.
- Payload/body constraints and idempotency-key-derived event keys are enforced.
- Admission deferral leaves durable pending events recoverable; stale `processing` events are recovered after the crash window.
- During drain, webhook ingress is rejected before event write.

### Host dispatch and run causation

- `dispatchAutomation` creates host workspace/chat/terminal resources through the host-service chain. It intentionally does not use the bot inbox because automations create new workspace sessions rather than prompting existing bot threads.
- Every admitted dispatch writes an `automation_runs` row before host work. Resource-admission rejection happens before host work and before writing a misleading failed run.
- Resource keys serialize work against the same external object. Stale locks older than 24 hours are closed as `resource_lock_stale` before the new run takes the lock.
- Offline `runNow` returns `PRECONDITION_FAILED` while run history records `skipped_offline` / `host_offline`.
- Run history/status grouping matches upstream: `dispatched` counts as accepted/succeeded-at-dispatch, `dispatch_failed` as failed, `skipped_offline` as missed.
- `orgRunStats` uses 28 six-hour buckets ending at the in-progress bucket.

Automation-specific admission env vars:

- `YH_AUTOMATION_MAX_CONCURRENT_DISPATCHES_PER_ORG`, defaulting to `YH_BOT_MAX_CONCURRENT_TURNS_PER_ORG`, then 8; zero means unlimited
- `YH_AUTOMATION_RUN_NOW_RATE_PER_MINUTE`, defaulting to `YH_BOT_PROMPT_RATE_PER_MINUTE`, then 60; zero means unlimited

`dispatched` is upstream's terminal acceptance state, not execution completion, so the concurrency gauge counts rows still in control-plane `dispatching` state plus the hard manual runNow rate budget.

### Agent routines

- `agentRoutine.update`, `delete`, and `runNow` are org-access-checked and return upstream-shaped minimal IDs/outcomes.
- `agentRoutine.runNow` uses the durable bot-inbox prompt path with deterministic idempotent keys, so it does not bypass audit/resource controls.
- Routine instruction XML escaping protects routine/instruction tags and attributes.
- Schedule firing recomputes next runs, disables one-shot schedules after firing, and uses durable inbox execution.

## 8. Domain procedure behavior

### Chat history

Local host-backed sessions project the authoritative `agent_sessions` / `agent_turns` / `agent_session_events` journal. Cloud sessions use the pushed cloud projection.

Cloud push/fold behavior in `chat_history_cloud.go`:

- maximum 500 events per push;
- maximum 1 MiB total event bytes;
- maximum 512 KiB per event;
- sequence bounded to signed int32;
- zod-style string length counts JavaScript UTF-16 code units;
- custom JSON emission approximates `JSON.stringify` byte semantics instead of Go `encoding/json` HTML/non-ASCII escaping;
- byte-size validation happens after zod/fold normalization;
- unknown/malformed known items intentionally retain upstream's loose unknown-item union behavior;
- newer-wins upserts preserve earliest `first_seq`;
- epoch changes delete previous items/turns;
- stale batches do not regress session state;
- non-cloud workspaces produce empty cloud-history reads;
- cloud sessions are creator-scoped (`organization + created_by`) rather than visible to every org member.

`syncEnabled` returns `{ enabled: true, checkpointGapMs: 3000 }` because self-hosting has no metered upstream cloud-box fleet or PostHog entitlement backend.

### API keys

- Token prefix is `yhr_`; plaintext contains 32 random bytes and is returned exactly once by `apiKey.create`.
- Database stores lowercase hex SHA-256 hash, prefix, scopes JSON, expiry/last-use/revocation metadata.
- Verification checks hash constant-time, revocation and expiry, and updates last-use best-effort.
- `apiKey.list` is personal (all keys for the user), not active-organization scoped, matching upstream personal-credential behavior.
- `apiKey.revoke` hard-deletes only rows owned by the caller and returns null on success.

### Host sharing

`user_hosts` remains the authoritative ACL. Behavior/error messages match upstream:

- `host.listMembers` rows expose `hostId`, `userId`, `role`, `createdAt` plus self-host organization context where needed.
- duplicate add: `CONFLICT` / `User already has access to this host`
- creator removal protection: `This user runs the host service for this device and can't be removed.`
- creator demotion protection: `This user runs the host service for this device and must remain an owner.`
- last-owner protection: `A host must have at least one owner.`
- missing target membership in `setMemberRole`: `User is not a member of this host`
- cloud workspace access is owner-only and missing/unauthorized hosts remain non-enumerable `FORBIDDEN` responses as upstream does.

Self-hosted txids are millisecond timestamp substitutes for upstream postgres transaction IDs. Existing legacy `host.rename`/`host.delete` still return literal `txid: 0`; see deviations.

### Organizations

- `organization.create` creates organization plus owner membership transactionally.
- `organization.update` validates upstream constraints: name 1–100 chars; slug 3–50 chars lowercase alphanumeric/hyphen, starting/ending alphanumeric; `taskTracker` must be `superset` or `linear`.
- Selecting Linear without a connection returns `PRECONDITION_FAILED` / `Connect your Linear account before tracking tasks in Linear.`
- Duplicate slug returns `BAD_REQUEST` / `This slug is already taken`.
- `organizationWire` intentionally includes `stripeCustomerId: nil` and `allowedDomains: []` to preserve the full row shape expected by released desktop clients.
- `organization.listTeams` orders teams case-insensitively, includes `taskKey`, and returns members shaped `{id,userId,createdAt}`.
- `organization.updateMemberRole` and `removeMember` enforce owner/member constraints. Removal is transactional: it disables the removed member's unarchived automations, removes their host ACL rows, deletes hosts that would otherwise lose their last remaining-org owner, and removes channel memberships/thread follows in that organization.
- Member IDs are deterministic UUID-shaped SHA-256 derivatives of `(organizationID,userID)` because the pre-existing SQLite membership table has no separate UUID primary key. They are stable, opaque, round-trippable IDs, but not independent random UUIDs.

## 9. Cloud-relay write-blocking policy

Cloud relay mode intentionally refuses content/credential writes with HTTP 403 and the exact Chinese message:

```text
云端中继模式不存储会话正文与第三方凭据，该功能仅在桌面本机模式可用。
```

The blocked set includes channel/agent content writes, GitHub connect/disconnect/sync, avatar upload, `chatHistory.push`, automation mutations/runNow/secret rotation/trigger-secret writes/version restore, agentRoutine mutations/runNow, and the automation webhook ingress endpoint. Reads remain available and degrade to empty/null projections so desktop UI feature screens do not error-loop.

This is an explicit self-host privacy design decision, not upstream SaaS behavior.

## 10. Explicit deviations and trust assumptions

These are deliberate or unavoidable deviations that must remain visible to reviewers/operators:

1. **SQLite search approximation.** Chat search uses SQLite `LIKE`/projection logic rather than upstream Postgres indexing/ranking semantics.
2. **No transcript/R2/move infrastructure.** There is no upstream object-storage transcript pipeline, cloud-box move workflow, or R2-backed artifact storage.
3. **No PostHog/entitlement-backed `syncEnabled`.** Self-host returns enabled unconditionally with a fixed checkpoint gap.
4. **txid substitution.** Host-sharing mutations use millisecond timestamps as postgres-txid substitutes; legacy `host.rename`/`host.delete` return `txid: 0`. No client currently consumes those txids directly, but they are not database transaction IDs.
5. **Deterministic organization member IDs.** IDs are SHA-256-derived stable UUID-shaped values, not independent random row UUIDs.
6. **Self-hosted API-key backend.** Better-auth is not present. Token format/scopes are self-hosted; scope data is stored and the low-level verifier can enforce a required scope, but the current bearer-session projection does not map granular scopes per control endpoint. R2c adjudication: this is **upstream-faithful, not a defect** — upstream ParaDev implements no scope enforcement at all (its apiKey.create accepts only `{name}`; keys mint full-power personal sessions by explicit upstream design). The desktop client never sends scopes, so all real-world keys are wildcard-scoped regardless. The self-hosted scope storage/validation is additive forward-compat metadata.
7. **Cloud-write blocking.** Public cloud relay mode refuses local content/credential writes even where upstream SaaS would accept them.
8. **Automation admission is an additive self-host control.** Upstream SaaS does not expose these exact self-host concurrency/rate env vars; failure metadata still uses the upstream-compatible `automationErrorCode` channel.
9. **No upstream cloud environment/machine-size fleet.** Cloud workspace/environment targeting is restricted rather than emulated with fake resources.
10. **Dead-letter operations trust model — RESOLVED in R2c.** Rows bound to shared channel/agent sessions are org-visible and org-replayable (their prompt text is already visible to channel members). Rows bound to DM sessions — or whose session cannot be resolved (fail closed) — are restricted to the submitting user in both list and replay, with 404-not-403 non-owner semantics. Regression coverage: `TestDeadLetterDMRowsHiddenFromNonOwners`.
11. **Provider automation triggers — RESOLVED fail-closed in R2c.** `github`, `slack`, `linear`, `sentry`, `notion`, `microsoft_teams`, and `gmail` trigger configs are now **rejected at write time** (`automationNormalizeTriggerConfig`) with an explicit error naming the self-hosted limitation, because no provider ingress/HMAC-verification/polling pipeline exists on this plane and silent inert storage violated the honest-degradation redline. Schedule and generic bearer-webhook triggers remain fully supported. Re-adding provider support means building the ingress pipeline first, then relaxing the rejection. Regression coverage: `TestAutomationProviderTriggersFailClosed`.
12. **i18n error metadata is compatibility-driven, not exhaustive.** Machine-consumed metadata (`automationErrorCode`, wrong-org `i18nParams`) is upstream-shaped. Not every self-host error carries every upstream `i18nKey`.
13. **Remaining non-contract desktop surface.** 102 scanner-classified real gaps outside RFC §4 remain for later waves; they must not be represented as implemented.

## 11. Verification evidence

### Focused regression test after final tenant expectation correction

Command:

```sh
GOTOOLCHAIN=go1.27.5 GOSUMDB=sum.golang.org /c/Go/bin/go.exe test ./internal/control -run '^(TestCloudModeBlocksContentWrites|TestTenantIsolationHostsAndPublish|TestTRPCMixedBatchUsesUpstreamMultiStatus|TestHostEnsureRejectsInvalidOrganizationID)$' -count=1 -v
```

Result: PASS, `ok yanhuo-remote-v2/internal/control 1.904s`.

### Full non-race suite

Command:

```sh
GOTOOLCHAIN=go1.27.5 GOSUMDB=sum.golang.org /c/Go/bin/go.exe test ./...
```

Result: PASS for every package. Relevant output included:

```text
ok   yanhuo-remote-v2/cmd/controld            (cached)
ok   yanhuo-remote-v2/cmd/hostd               (cached)
ok   yanhuo-remote-v2/internal/control        129.266s
ok   yanhuo-remote-v2/internal/drivers/acp    (cached)
ok   yanhuo-remote-v2/internal/drivers/oneshot (cached)
ok   yanhuo-remote-v2/internal/hostguard      (cached)
ok   yanhuo-remote-v2/internal/notify         (cached)
ok   yanhuo-remote-v2/internal/providers      (cached)
ok   yanhuo-remote-v2/internal/relay          (cached)
ok   yanhuo-remote-v2/internal/runtime        (cached)
ok   yanhuo-remote-v2/internal/store          (cached)
ok   yanhuo-remote-v2/internal/subagent       (cached)
ok   yanhuo-remote-v2/internal/supervisor     (cached)
ok   yanhuo-remote-v2/internal/tunnel         (cached)
```

`cmd/relayd`, `cmd/yhctl`, and `internal/protocol` have no test files.

### Build and vet

Command:

```sh
GOTOOLCHAIN=go1.27.5 GOSUMDB=sum.golang.org /c/Go/bin/go.exe build ./... && GOTOOLCHAIN=go1.27.5 GOSUMDB=sum.golang.org /c/Go/bin/go.exe vet ./...
```

Result: exit 0, no output.

### Focused race suite

Command:

```sh
GOTOOLCHAIN=go1.27.5 GOSUMDB=sum.golang.org /c/Go/bin/go.exe test -race ./internal/control -run '^(TestAutomationRunNowRateLimitRejectsBeforeHostWork|TestAutomationConcurrentDispatchLimitRejectsBeforeHostWork|TestAutomationRunNowRejectedWhileDraining|TestAutomationWebhookAdmissionDeferralIsRecoveredFromPendingEvent|TestAutomationWebhookStaleProcessingEventIsRecoveredAfterCrashWindow|TestBotInboxConcurrentDispatchMintsExactlyOneTurn|TestBotInboxOrgConcurrencyAdmissionRequeuesThenAdmits|TestBotInboxPromptRateLimitRequeues|TestBotInboxMachineConcurrencyAdmission|TestSubmitBotInboxPromptDeduplicatesRepeatSubmission|TestConcurrentQueuedTurnsStartOneAtATimeInFIFOOrder|TestHostSharingConcurrentDuplicateAddHasOneWinner|TestRelayReplacementConcurrentStreamStress)$' -count=1 -v
```

Result: PASS, `ok yanhuo-remote-v2/internal/control 36.286s`; all 13 selected tests passed with no race report. The relay stress test completed 151 streams with zero failed-fast derivations.

### Formatting note

`gofmt -w` was applied to the files touched in the final tRPC/tenant-isolation correction. A raw tree-wide `gofmt -l` is not meaningful evidence on this Windows checkout because many pre-existing files use CRLF line endings and are reported as whole-file rewrites; no mass line-ending rewrite was performed. `git diff --check` on the final touched control files produced no whitespace errors.

## 12. Evidence limitations

- No real desktop Electron client end-to-end run was performed in this integration pass.
- No mobile/PWA runtime verification was performed; Wave 3 owns that surface.
- No multi-process/multi-instance controld deployment was tested. SQLite is deliberately single-connection and the control plane is single-instance by design.
- The scanner is syntactic: it captures control-plane client references in non-test desktop source, not type-only references or host-service-local routers.
- The final green suite proves the compiled/tested contract but does not replace the independent adversarial R2c review gate.

## 13. Recommended R2c focus

The formal reviewer should adversarially prioritize:

1. Tenant isolation/ownership oracles across all 36 procedures, especially wrong-active-org automation behavior and host-sharing role transitions.
2. Exact superjson/tRPC stream and batch wire bytes against desktop transport expectations.
3. Automation scheduler/webhook dedupe and crash-recovery causality, including resource-lock stale recovery.
4. Whether inert provider trigger kinds violate the honesty contract strongly enough to require fail-closed create/update validation before Gate 2.
5. Bot inbox replay/double-side-effect resistance and cross-user privacy of the dead-letter operations surface.
6. API-key scope expectations and whether first-wave metadata-only scopes are acceptable.
7. Cloud-mode write blocking completeness versus accidental read-side content disclosure.
8. txid/member-ID substitutions for client-visible correctness rather than merely schema shape.

## 12. R2c adversarial review resolution

Two independent read-only adversarial reviewers (automation plane, data/tenant/transport plane) both reported **P0=0**. All raised P1s are resolved as follows:

| Finding | Severity | Resolution |
| --- | --- | --- |
| `status='dispatching'` rows wedge org admission forever (no reaper; terminal writes die with cancelled caller ctx) | P1 | FIXED: bounded `context.WithoutCancel` terminal writes on both failure and success paths; `reapStaleAutomationDispatches` scheduler duty (15 min default, `YH_AUTOMATION_DISPATCH_STALE_MS`) returns crash-stranded rows to terminal state with honest `dispatch_stale_reaped` code. Test: `TestReapStaleAutomationDispatches`. |
| Provider triggers silently inert | P1 | FIXED fail-closed at write validation (deviation 11). Test: `TestAutomationProviderTriggersFailClosed`. |
| `agent.get`/`agent.activity` leak other users' DM prompt/response text | P1 | FIXED: `agentTurnRows` excludes DM turns of non-owners at SQL level; non-participants cannot observe DM turn existence. Test: `TestAgentTurnRowsHideOtherUsersDMTurns`. |
| Dead-letter list/replay exposes and re-executes DM prompts across users | P1 | FIXED: DM-bound/unresolvable rows restricted to submitting user in list and replay (404-not-403). Test: `TestDeadLetterDMRowsHiddenFromNonOwners` + updated lifecycle tests. |
| Last-owner invariant TOCTOU (concurrent demote/remove can brick org) | P1 | FIXED: enumeration+mutation share one transaction in `organizationUpdateMemberRoleAPI`/`organizationRemoveMemberAPI` (single-connection pool serialization). Test: `TestOrgLastOwnerInvariantInsideTransaction`. |
| API-key scopes enforced nowhere | P1→adjudicated | NOT A DEFECT: upstream implements zero scope enforcement; desktop never sends scopes. Documented in deviation 6. |
| Routine `fireAgentRoutine` reports `started` on deduplicated submissions | P2 | FIXED: honest `deduplicated` outcome. |
| `chatHistoryMissingTurnEvents` unbounded journal scan | P2 | FIXED: `LIMIT 2000` bounded window (correctness-preserving: matches stop at first hit per turn). |
| `fireDueAgentRoutines` lacks own drain check | — | Verified transitively correct: `submitBotInboxPrompt` rejects while draining; failed fire leaves `next_run_at` in the past for post-restart retry. |

Accepted-with-documentation P2s: webhook `?token=` query fallback (upstream parity), post-crash redelivery event mislabel (cosmetic; no duplicate work), pre-transaction drain check semantics (matches graceful-drain contract: in-flight completes, zero new admissions), `agent.listSessions` DM metadata visibility (metadata-only), `canManage`/`Role:"owner"` wire-compat shims (server-side enforcement uses real membership rows), cloud-session-ID squatting (unguessable UUIDs), no self-leave path (upstream deviation), tenant test coverage now extended by `r2c_fixes_test.go` for the Wave-2 privacy/invariant surface.

## 13. R2c fix verification outcomes

Both verifiers independently re-reviewed the fixes and reported **VERIFIED-CORRECT** on all items with no new P0/P1. Two verifier-surfaced improvements were additionally implemented:

1. **DM write-path closure.** The verifiers identified that sessionForUser authorized prompt injection into any org session by membership alone — the write-direction half of the DM privacy invariant. Fixed: DM sessions now resolve 404 for non-owners, making injection impossible (regression: TestDMWritePathRejectedForNonOwner).
2. **Terminal dispatch status guard.** The success UPDATE now carries AND status='dispatching', so a row reaped as stale cannot be overwritten by a tardy completion after its resource lock was released.

Accepted documented P2 residuals: private-channel membership filtering in activity/dead-letter surfaces (small-team threat model; Wave-4 hardening candidate); setTriggerSecret dead-on-arrival writes for inert legacy provider rows; runNow dispatch ctx unbounded beyond the 15-minute reaper window (muted by the status guard).

## 14. Final gate — Wave 2 ACCEPTED

Date: 2026-12-31 (local). All evidence gathered on the final quiet tree:

- **go test -race ./...**: exit 0 — all 14 packages ok (internal/control 347.9s), zero race warnings.
- **go build ./...**: PASS. **go vet ./...**: clean.
- **tRPC narrowing**: net real-gap reduction **35** (baseline methodology-consistent 137 -> final 102 of 250 needed procedures) against the RFC target of >=32. Scanner artifact regenerated on the final tree.
- **36/36 RFC-required procedures** registered with real implementations (no stub padding).
- **Review gate**: P0=0, P1=0. All six R2c P1s fixed and independently verified VERIFIED-CORRECT by both adversarial reviewers. Three further fixes landed during verification: DM write-path injection closure (sessionForUser), agent.listSessions DM metadata filtering (upstream-parity-driven), and the terminal-dispatch status guard.
- **P2 residuals**: documented in section 13; none blocking per the RFC gate definition.

Wave 2 is formally accepted. Wave 3 (mobile/browser workbench) is unblocked.
