# Binary & Desktop ACP Compatibility Report (v0.2.0)

Overall Status: `PASS`

## 1. Dual-Entrypoint ACP Matrix (`tests/integration/acp-real-client.test.ts`)

Both entrypoints were tested with `YANHUO_REQUIRE_REAL_ACP_CLIENT=1` (fail-closed if `paradev-build` or the compiled binary is absent) against the freshly built `v0.2.0` Windows artifact (`dist/windows-x64/yanhuo.exe`, SHA-256 `fd75feaaa487417ea1b3e65802cd69ab6a1e07989462761b8d11d51976f660b9`):

1. **TypeScript development entrypoint**: `bun apps/acp/src/main.ts`
2. **Compiled Windows standalone executable**: `dist/windows-x64/yanhuo.exe acp` (configurable via `YANHUO_ACP_BINARY`)

| Verification Suite | Entrypoint(s) | Result | Details |
|---|---|---|---|
| `tests/integration/acp-binary.test.ts` (`bun run test:binary`) | Compiled `yanhuo.exe` v0.2.0 | `PASS` | 8 pass, 0 fail, 51 assertions; manifest v2, `version: "0.2.0"`, `sourceHash`, and `artifactHash` all verified |
| `tests/integration/acp-real-client.test.ts` — Protocol Matrix | Both `[dev-ts]` & `[compiled-exe]` | `PASS` | All v1 & v2 methods, permissions, diffs, fork, resume, cancel, queuing, concurrency, subagents, MCP, stdout purity |
| `tests/integration/acp-real-client.test.ts` — Real `paradev-build` `AcpAdapter` | Both `[dev-ts]` & `[compiled-exe]` | `PASS` | Real `paradev-build/packages/chat-runtime/src/harness/acp/acpAdapter.ts` drives `yanhuo.exe acp` end-to-end (tool calls, approval, file edit, session resume) |
| `tests/integration/acp-runtime.test.ts` & `acp-server.test.ts` | Runtime & server layer | `PASS` | 14 pass, 0 fail (including `$/cancel_request` on `ask_user` elicitation) |
| `paradev-build` `probeYanhuoCoderCli` against compiled `yanhuo.exe` v0.2.0 | Compiled `yanhuo.exe` v0.2.0 | `PASS` | `ok: true`, `version: "0.2.0"`, `doctor.ok: true`, `handshakeOk: true`, `protocolVersion: 2`, `agentName: "Yanhuo Coder"`, models discovered |

## 2. ACP Protocol Coverage Checklist

| Method / Capability | v1 | v2 | Status |
|---|---|---|---|
| `initialize` (version negotiation + `agentInfo.version = "0.2.0"`) | Blocking | Async insertion | `PASS` |
| `session/new` (default cwd, configOptions, model catalog, MCP injection) | Supported | Supported | `PASS` |
| `session/load` (history replay, O(N) tool-result pairing) | Supported | Supported | `PASS` |
| `session/resume` (cross-process restart recovery) | Supported | Supported | `PASS` |
| `session/fork` (AIR `upToMessageId` message-point fork excluding later turns) | Supported | Supported | `PASS` |
| `session/prompt` (blocking `stopReason` in v1; immediate `messageId` + `_meta.messageId` on `state_update` in v2) | Supported | Supported | `PASS` |
| `session/cancel` & `$/cancel_request` (including pending permission & `ask_user` elicitation) | Supported | Supported | `PASS` |
| `session/update` (`user_message`, `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update` with unified diff, `tool_call_content_chunk`, `plan_update`, `usage_update`, `state_update`, `subagent_update`) | Supported | Supported | `PASS` |
| `session/request_permission` (approval + denial) | Supported | Supported | `PASS` |
| `session/set_mode` (`plan`, `default`, `acceptEdits`, `bypassPermissions`) | Supported | Supported | `PASS` |
| `session/set_config_option` (`model`, `reasoning_effort`, `mode`, strict `-32602` validation, zero silent fallback) | Supported | Supported | `PASS` |
| Queued back-to-back prompts & multiple concurrent sessions in one ACP process | Supported | Supported | `PASS` |
| Client-injected stdio & Streamable HTTP MCP servers with per-session isolation & zero orphan processes on stdin EOF | Supported | Supported | `PASS` |
| Stdout JSON-RPC protocol purity (diagnostics stderr-only) | Verified | Verified | `PASS` |

## 3. Fail-Closed Missing Client / Binary Guard

Verified explicitly:
- With `YANHUO_REQUIRE_REAL_ACP_CLIENT=1` and a missing binary (`YANHUO_ACP_BINARY=/nonexistent/yanhuo.exe`), compiled-exe tests **FAIL** loudly rather than silently reporting green.
- Without `YANHUO_REQUIRE_REAL_ACP_CLIENT=1`, missing optional artifacts log an explicit `[SKIPPED]` diagnostic rather than silently masquerading as tested.
