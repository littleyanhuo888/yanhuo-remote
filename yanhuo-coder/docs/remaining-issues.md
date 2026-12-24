# Remaining Issues & Risk Register (v0.2.0)

Updated: `2026-12-19`
Version: `0.2.0`

> Items fixed and regression-tested in v0.2.0 (including the 3 P0 issues from `docs/yanhuo-coder-independent-check-20261219.md`, `TERM=dumb` rendering failures, Task G placeholder, performance benchmark ACP v2 bug, late-session context constraint eviction, Skills collision precedence inversion, Windows ConPTY `readline` listener leak, and `paradev-build` dual-engine wiring) are closed and recorded in `docs/v0.2.0-changelog.md`.

## 1. Blocker-Severity (Must Complete Before Making Standalone CLI the Default Engine)

| Severity | Issue | Current Status | Notes |
|---|---|---|---|
| **Blocker (P0)** | **Live real-model verification not yet executed** | `NOT TESTED` | User explicitly declined real paid-model execution this round. All mock/protocol tests and P0 harness fixes pass, but real OpenAI Chat, OpenAI Responses, and Anthropic endpoints + autonomous coding benchmark A–G (`--mode real`) must be run after quota authorization before claiming real-model coding readiness. |
| **Blocker (P1)** | **Live packaged Electron desktop IDE & cloud Host end-to-end verification** | `NOT TESTED` | Host Service dual-engine, `AcpAdapter`, `probeYanhuoCoderCli`, tRPC, React settings UI, and 18-locale i18n all pass automated tests, and `linux-x64` binary passed 7/7 live Ubuntu 22.04 runtime tests, but a live packaged Electron app launch (outside production `%LOCALAPPDATA%\Programs\YanhuoRemote`) and real cloud Host (`hostd`/`relayd` + mobile/web approval) have not been tested end-to-end. |
| **Medium** | **Linux arm64 (`aarch64`) real kernel execution not yet verified** | `NOT TESTED` | `linux-x64` passed 7/7 live Ubuntu 22.04.5 LTS runtime checks (`EXIT=0`), while `linux-arm64` is cross-compiled and ELF64/SHA-256 verified only (no arm64 host available this round). |

## 2. Medium-Severity Functional & Engineering Limitations

| Severity | Issue | Status / Mitigation |
|---|---|---|
| **Medium** | No OS-level command sandbox (`applicationLayerOnly: true`) | Permissions enforce application-layer allow/deny/ask and exact-command grants, but approved shell commands run with user OS privileges. True isolation requires container/JobObject/seccomp sandboxing in a future release. |
| **Medium** | Heuristic token estimation without model-specific tokenizer | When upstream APIs omit `usage`, context compaction and token-budget triggers rely on serialized-length estimates, which can drift on dense CJK or JSON tool outputs. |
| **Medium** | Writer lock uses PID + instance token rather than OS `flock` | Handles same-process, cross-process live lock, junction paths, and dead-PID recovery; PID reuse edge cases remain theoretically possible until upgraded to native file locks or a daemon coordinator. |
| **Medium** | ACP `session/resume` / `session/load` replays full history rather than incremental cursor | `SessionStore` provides snapshot+tail fast opens (`37.1 ms` for 2,000 messages) and `readEventsSince`/`lastSeq`, but ACP replay still emits full session history on resume; incremental cursor wiring is a future optimization. |
| **Medium** | Steering & AIR async tasks not yet implemented | Explicitly advertised as `_meta.steering.supported: false`; queued v2 prompts execute sequentially without mid-turn steering. |
| **Medium** | Real third-party MCP servers & SSE MCP transport | Independent real local stdio MCP server (`tests/helpers/localMcpServer.ts`) and Streamable HTTP MCP are verified; third-party MCP servers (e.g. filesystem/git/github servers) and legacy SSE transport are not yet verified/implemented. |
| **Medium** | Unrelated pre-existing TypeScript test errors in `paradev-build/apps/desktop` | 4 pre-existing errors in files touched by other agents (`hostLiveQuery.hook.test.tsx:77`, `useDiffStats.test.tsx:103`, `useGitStatus.test.tsx:92`, `StoredChatTranscript.test.tsx:111`); 0 errors in all Yanhuo Coder dual-engine files. |

## 3. Low-Severity / Operational Notes

| Severity | Issue | Notes |
|---|---|---|
| **Low** | Independent Git repository management for `yanhuo-coder/` | `yanhuo-coder/` is currently an untracked directory inside the outer workspace and does not yet have its own `.git` repository (per redlines, no `git init`/`commit`/`push` was executed). `.gitignore` has been hardened (excluding `dist/`, `node_modules/`, `.venv*/`, `.tmp*/`, local configs, credentials, logs, and temp benchmark/evidence dirs). Recommended next step when authorized: initialize an independent repo or dedicated submodule for `yanhuo-coder/` cleanly after verifying `git status`. |
| **Low** | Disk-full / power-loss multi-file atomicity (`meta.json` + `snapshot.json` + journal) | Torn-tail repair, corrupt snapshot fallback/healing, and write-failure `seq` integrity are covered; full simulated ENOSPC/power-loss fault injection is not yet tested. |
| **Low** | Manual visual inspection across Windows Terminal / PowerShell / CMD | Automated 6-scenario real ConPTY acceptance passes on compiled `yanhuo.exe` v0.2.0 (`6/6`, 7.74s); human visual sign-off across terminal emulators remains helpful before promoting CLI out of Beta. |
