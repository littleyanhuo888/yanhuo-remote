# Context Stress, Permissions & Session Recovery Report (v0.2.0)

Overall Status: `PASS`

## 1. Formal Test Commands Added in v0.2.0

| Command | Scope | Latest Result |
|---|---|---|
| `bun run test:context` | `tests/unit/context.test.ts` + 100-round `tests/stress/context-stress.ts` | `PASS` (`6 pass, 36 assertions` + `1 pass, 117 assertions, 19.16s`) |
| `bun run test:recovery` | `tests/unit/sessions.test.ts` + `tests/integration/context-recovery.test.ts` | `PASS` (`36 pass, 0 fail, 415 assertions`) |
| `bun run test:permissions` | `tests/unit/permissions.test.ts` + `tests/unit/permissions-hardening.test.ts` | `PASS` (`14 pass, 0 fail, 56 assertions`) |
| `bun run test:subagents` | `tests/unit/subagents.test.ts` + `tests/integration/subagents-mcp-skills.test.ts` | `PASS` (`41 pass, 0 fail, 296 assertions`) |

`bun run acceptance` now executes `bun run test:context` as a mandatory release gate, so the 100-round stress suite can no longer be bypassed during release verification.

## 2. 100-Round Context Stress Verification (`tests/stress/context-stress.ts`)

- **Scenario**: 100 scripted programming rounds with repeated large tool outputs, multiple automatic compactions, tool calls, todo/plan updates, critical user constraints, and session persistence reload.
- **Verified Invariants**:
  - Original user goal retained through all compaction cycles.
  - Critical user constraints and latest user instructions preserved.
  - Tool-call / tool-result message pairing invariant (`validateToolMessagePairing`) holds on every round and after reload.
  - Large tool outputs folded cleanly (`foldLargeToolOutputs`) so compaction converges within context budget.
  - **Result**: `PASS` (117 assertions, ~19.2s).

## 3. Production Defect Found & Fixed During Formal Regression

During v0.2.0 formal regression (`tests/integration/context-recovery.test.ts`, test `1b`), a genuine production bug was uncovered in `packages/context/src/index.ts`:
- **Symptom**: After 16+ routine user turns, `mergeBoundedStrings([prior.userRequirements ?? [], pinned, recent], 16)` stopped at 16 oldest-first entries and permanently dropped critical constraints added later in the session.
- **Fix**: Rebuilt `collectContinuationState` and `userRequirementDigest` to separate `priorPinned` / `newPinned` constraints from routine turns, keep up to 10 newest pinned constraints first, keep newest recent turns after them, and cap the digest at 3,600 chars so `Summary of earlier work` is never truncated on small context windows.
- **Verified**: Both test `1b` (late critical constraints after 16+ routine turns) and test `8` (small-window summarizer fallback) pass deterministically.

## 4. Recovery, Crash & Concurrency Regression Matrix (`tests/integration/context-recovery.test.ts`)

| # | Scenario | Status |
|---|---|---|
| 1 | Multi-compaction long session preserves critical constraints, latest requirements, tool pairing, and folded large outputs | `PASS` |
| 1b | Late-session critical constraints (English + Chinese) retained after 16+ prior routine turns and 3+ compactions | `PASS` |
| 2 | Mid-session model switch recalculates context window budget and triggers compaction cleanly | `PASS` |
| 3 | Permission approval/denial state remains consistent across task cancellation and re-entry | `PASS` |
| 4 | Mid-turn interruption and recovery prevent duplicate execution of completed tools and preserve user file edits | `PASS` |
| 5 | Large event log recovery, snapshot generation, and journal rotation match full replay identically (including corrupt snapshot fallback/healing) | `PASS` |
| 6 | Cross-process file lock contention rejects concurrent writers and cleanly reclaims + recovers after `SIGKILL` crash | `PASS` |
| 7 | Write failure recovery prevents duplicate or corrupted event sequence numbers (`seq`) | `PASS` |
| 8 | Summarizer timeout, 503 error, and empty summary all fall back deterministically without losing continuity or crashing turns | `PASS` |

## 5. Subagents, Real Local MCP & Skills Capability Matrix (`tests/integration/subagents-mcp-skills.test.ts`)

| Subsystem | Verified Capabilities | Status |
|---|---|---|
| Subagents (5 integration + 29 unit tests) | Parallel delegation with isolated contexts & parent aggregation; parent cancel cascade vs individual child cancel preserving siblings; concurrent same-file write lock conflict rejection (`beforeToolExecution` guard); token budget, step budget, max concurrency FIFO queue, max recursion depth; permission-mode inheritance preventing escalation | `PASS` |
| Real Local Stdio MCP (`tests/helpers/localMcpServer.ts`, 3 tests) | Independent child-process MCP server (`2024-11-05`); tool discovery & execution (`compute_sha256`, `inspect_workspace_file`); default-mode permission gating even with `readOnlyHint: true`; timeout & `AbortSignal` (`notifications/cancelled`); crash disconnect detection (~6–9ms) & auto-reconnect; cross-server tool name collision disambiguation; zero orphan child PIDs on `closeAsync()` | `PASS` |
| Streamable HTTP MCP (1 integration + unit tests) | Real `Bun.serve` HTTP MCP discovery, tool invocation, per-session isolation, error handling, and clean `DELETE` shutdown | `PASS` |
| Skills (3 integration tests) | User, `.yanhuo`, and `.agents` discovery with YAML frontmatter; Chinese/space paths; on-demand `load_skill` context injection; collision precedence `.yanhuo > .agents > user` (fixed in `packages/skills/src/registry.ts:293`); untrusted project symlink escape blocked and permission non-elevation enforced | `PASS` |
