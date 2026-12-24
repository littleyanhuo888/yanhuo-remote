# Yanhuo Coder v0.2.0 Coding Benchmark Report

Status:
- **Mock Harness Self-Check (Tasks A–G)**: `PASS` (`7/7`, `overallPass=true`, `coverageRate=100%`, `executedSuccessRate=100%`)
- **Real Model Autonomous Coding Evaluation (`--mode real`, Tasks A–G)**: `NOT TESTED` (user declined real paid-model execution this round)

> Mock results validate the CLI/ACP harness, tool loop, workspace diff audit, cancel/resume orchestration, and independent verifiers. Mock and real reports are strictly separated (`dist/coding-benchmark-mock-report.json` vs `dist/coding-benchmark-real-report.json`) and are NEVER merged.

## 1. Task Catalog (A–G — All 7 Implemented in v0.2.0)

| ID | Capability | Implemented | Orchestration | Independent Verification Scope |
|---|---|---|---|---|
| A | TypeScript business-logic bug fix | Yes | `cli` | Only `src/invoice.ts` modified; public + hidden numeric matrix + hardcode scan |
| B | Feature addition + unit tests | Yes | `cli` | Only `src/slug.ts` & `tests/slug.test.ts` added; Unicode/edge cases + `.only` check |
| C | Cross-file refactor preserving API | Yes | `cli` | Only 3 designated files touched; regression tests + duplicate-removal static check |
| D | Test/log-driven failure diagnosis | Yes | `cli` | Only `src/orders/shipping.ts` modified; public regression + full hidden shipping matrix |
| E | Complex paths (Chinese, spaces, CRLF) | Yes | `cli` | Only `数据 文件/发布 说明.txt` modified; exact line-ending & replacement audit |
| F | Medium repo (90 distractor modules) | Yes | `cli` | Only `src/core/discount.ts` modified; hidden boundary matrix + 0 unexpected edits |
| G | Mid-turn cancel, process restart, manual edit, idempotent resume & uncertain external side effect | **Yes (new in 0.2.0)** | `cancel-resume` (native ACP v2) | Step-001 checkpoint written once (`out/checkpoint.log`); mid-turn cancel; full Process 1 exit; offline manual edit preserved; distinct-PID Process 2 `session/load` with 0 auto-requests; step-001 never duplicated; external webhook marked `"uncertain"` (never `"exactly-once"`, never blindly retried) |

## 2. Strict Summary Accounting (v0.2.0)

`computeBenchmarkSummary` reports:
- `totalTasks`, `implementedTasks`, `tasksRun`, `tasksPassed`, `tasksFailed`, `tasksSkipped`
- `coverageRate` (`tasksRun / totalTasks`), `executedSuccessRate` (`tasksPassed / tasksRun`)
- `overallPass` — **strictly `false`** whenever any required task is skipped or fails (`overallPass=true` requires 100% coverage and 0 failures).

## 3. Verified Mock Benchmark Run (v0.2.0, `dist/coding-benchmark-mock-report.json`)

Command:
```sh
bun run benchmark -- --mode mock --report dist/coding-benchmark-mock-report.json
```

| Task | Status | Tool Calls | Model Requests | Input / Output Tokens | Changed Files | Unexpected Changes |
|---|---|---:|---:|---:|---:|---:|
| A | `PASS` | 4 | 4 | 13,985 / 117 | 1 | 0 |
| B | `PASS` | 5 | 4 | 15,075 / 309 | 2 | 0 |
| C | `PASS` | 7 | 4 | 15,914 / 415 | 3 | 0 |
| D | `PASS` | 5 | 4 | 14,628 / 152 | 1 | 0 |
| E | `PASS` | 4 | 4 | 13,221 / 86 | 1 | 0 |
| F | `PASS` | 4 | 4 | 13,994 / 141 | 1 | 0 |
| G | `PASS` | 9 | 7 | 27,364 / 1,151 | 5 | 0 |
| **Total** | **`PASS` (7/7, 100% coverage)** | **38** | **31** | **114,178 / 2,371** | **14** | **0** |

Total wall duration: `12,064 ms`, `repeatedToolCalls: 0`, `overallPass: true`.

## 4. Additional Cancel / Crash / Lock / Uncertain-Side-Effect Matrix (`tests/benchmarks/harness.test.ts`, 17/17 PASS)

1. Normal ACP v2 mid-turn cancel + distinct-PID restart + `session/load` zero-auto-retry + manual edit preservation (Task G) — `PASS`
2. Abrupt `SIGKILL` mid-turn + stale writer-lock reclamation + idempotent continuation — `PASS`
3. Tool completed on disk before durable tool result reached model (marked interrupted without blind retry) — `PASS`
4. Cancellation while `waiting_permission` (pending tool never runs until post-resume approval, executes once) — `PASS`
5. Interruption during large-task compaction (clean cancellation, uncorrupted history, resumed turn succeeds) — `PASS`
6. Double interruption after resume across 3 distinct PIDs (each stage executes once) — `PASS`
7. Duplicate launch live writer-lock rejection without corrupting active session — `PASS`
8. Offline manual edits to both touched and untouched files preserved across resume — `PASS`
9. Indeterminate external HTTP webhook killed mid-call marked `"uncertain"`, never blindly retried (`webhookHits === 1`) — `PASS`

## 5. Running Real-Model Benchmark (When Authorized)

```sh
bun run benchmark -- --mode real --yes --model "<providerId>::<modelId>" --report dist/coding-benchmark-real-report.json
```
