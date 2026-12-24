# Real-Model Compatibility & Acceptance Status (v0.2.0)

Status:
- **Acceptance Script & Protocol Hardening (Mock-Verified)**: `PASS`
- **Live Paid-Model Inference (Group 1 Basic + Group 2 Autonomous Coding A–G)**: `NOT TESTED` (user explicitly declined real paid-model execution during the 0.2.0 closeout round)

## 1. Independent-Check 2026-12-19 P0 Defects Resolved

All three P0 issues identified in `docs/yanhuo-coder-independent-check-20261219.md` are fixed and covered by automated regression suites:

| P0 Defect | Root Cause in 0.1.0 | Fix in 0.2.0 | Regression Suite | Status |
|---|---|---|---|---|
| P0-1: ACP v2 async completion misjudged | `scripts/real-model-acceptance.ts` checked `prompt.stopReason` on ACP v2 immediate response (`{ messageId }`) | Implemented `AcpV2TurnCorrelator` & `runAcpPromptTurn` in `scripts/real-model-acceptance-lib.ts` with v1/v2 branching, frame baselines, `messageId`/`_meta.messageId` correlation, stale-idle filtering, queued prompt isolation, exit & timeout handling | `tests/integration/real-model-acceptance.test.ts` (13 tests) | `PASS` |
| P0-2: CLI and ACP used different models | CLI passed `--model`, while ACP `session/new` used default model `m` and skipped budget flags | Wired `--model`, `--provider`, `--effort`, `--permission-mode`, `--max-steps`, `--max-total-tokens` through `acpCommand` & `runAcpStdio`; acceptance explicitly invokes `session/set_config_option` + verifies `session/options` and exact CLI/Resume/ACP model parity; `AcpServer.setConfigOption` rejects unknown models/providers/efforts with `-32602` without fallback | `tests/integration/acp-model-consistency.test.ts` (7 tests) | `PASS` |
| P0-3: Acceptance overwrote user `input.txt` & used `bypassPermissions` | Script wrote directly to supplied `--cwd` and ran `--permission-mode bypassPermissions` with non-empty file checks | Always creates an exclusive randomized child workspace & sanitized temporary home; rejects `bypassPermissions`; uses scoped permissions, randomized data, independent expected-output & workspace-diff verifiers, resume-memory verification, and redacted evidence output | `tests/integration/real-model-acceptance.test.ts` (positive + 7 negative tests) | `PASS` |

## 2. Local Configured Provider Discovery (Read-Only, Redacted)

Read-only inspection of `~/.yanhuo/providers.json` confirmed 16 configured providers covering all three supported API protocols (no API keys were read into logs or reports, and zero external requests were sent):

| Protocol | Example Configured Providers (Host Only) | Sample Models | Live Verification Status |
|---|---|---|---|
| `openai` (OpenAI Chat Completions) | `kodo` (`api.openkodo.dev`, current active), `vultr` (`api.vultrinference.com`), `tokenharbor` (`tokenharbor.ai`), `烟火站` (`api.yanhuo888.top`), `fireworks` (`api.fireworks.ai`), `基元律动` (`tokenrhythm.studio`) | `deepseek-v4.1-flash-1017`, `deepseek-v4.1-flash-1017:free`, `glm-5.3-flash`, `kimi-k3.1-pro` | `NOT TESTED` (mock unit/integration protocol tests `PASS`) |
| `openai-responses` (OpenAI Responses API) | `agentrouter` (`agentrouter.org`) | `gpt-6.2-astra`, `gpt-6.2-sol` | `NOT TESTED` (mock unit/integration protocol tests `PASS`) |
| `anthropic` (Anthropic Messages API) | `比比破甲` (`api.vst110.cn`) | `glm-5.3`, `glm-5.3-flash`, `glm-5.3-flashx` | `NOT TESTED` (mock unit/integration protocol tests `PASS`) |

## 3. Ready-to-Run Authorized Commands (When User Grants Quota Authorization)

1. **Group 1 — Basic capability + CLI/ACP model parity**:
   ```sh
   bun run acceptance:real-model -- --yes --model "<providerId>::<modelId>" --max-steps 8 --max-total-tokens 40000 --evidence-dir dist/real-model-evidence
   ```
2. **Group 2 — Autonomous coding benchmark A–G (`real` mode, separate report)**:
   ```sh
   bun run benchmark -- --mode real --yes --model "<providerId>::<modelId>" --report dist/coding-benchmark-real-report.json
   ```

> Until the commands above are executed with real model authorization, real-model coding quality, tool-call reliability against live upstream APIs, and autonomous bug-fixing capability MUST remain classified as `NOT TESTED` and MUST NOT be inferred from mock benchmark results.
