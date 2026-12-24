# Existing Yanhuo Coder audit

This audit is based on read-only inspection of the current workspace on 2026-12-17/18. The original implementation was not modified.

## Sources inspected

- `paradev-build/apps/yanhuo-coder-acp/src/index.ts`
- `paradev-build/apps/yanhuo-coder-acp/src/engine.ts`
- `paradev-build/apps/yanhuo-coder-acp/src/sandbox.ts`
- `paradev-build/apps/yanhuo-subagent-mcp/`
- `paradev-build/apps/desktop/scripts/build-yanhuo-coder-acp.ts`
- `paradev-build/packages/shared/src/yanhuo-store.ts`
- `paradev-build/packages/shared/src/yanhuo-types.ts`
- `paradev-build/packages/host-service/src/chat-v3/acpCatalogue.ts`
- `paradev-build/packages/host-service/src/chat-v3/acpLaunch.ts`
- `paradev-build/packages/host-service/src/chat-v3/agentEnv.ts`
- `paradev-build/packages/host-service/src/chat-v3/isloNativeAgents.ts`
- `paradev-build/packages/chat-runtime/src/harness/acp/`
- `yanhuo-remote-v2/internal/control/host_workspace_runtime.go`
- `yanhuo-remote-v2/internal/control/hostagent_client.go`

## Existing capability inventory

| Area | Existing state | Evidence and assessment |
|---|---|---|
| Agent loop | Implemented | `engine.ts` `runReactTurn` is a ReAct loop: model step, tool calls, tool results, next model step. Default limit 50, role limit up to 200. |
| Streaming model output | Implemented | OpenAI chat, OpenAI Responses, Anthropic SSE streaming exist in `yanhuo-store.ts`. |
| Provider configuration | Implemented | Reads `~/.yanhuo/providers.json`, legacy `llm.json`, ZCode config, local probes, and model-proxy env injection. |
| Tool registry | Implemented but static | `sandbox.ts` defines read/list/glob/grep/git/write/edit/run/todo/subagent tools. No plugin or MCP extension. |
| Workspace boundary | Implemented | `WorkspaceTools.resolve` uses nearest existing ancestor realpath and workspace prefix checks. |
| Atomic writes | Implemented | Temporary file plus rename. |
| Local file editing | Partially reliable | Exact replacement, multi-match protection, atomic write. Missing binary/encoding handling, real unified diffs, transactional patch, modification conflict detection. |
| Command execution | Implemented | Shell execution, timeout, cancellation, process-tree termination, output truncation. Windows implementation uses cmd rather than PowerShell. |
| Permission modes | Implemented | `plan`, `default`, `acceptEdits`, `bypassPermissions`; ACP reverse permission request. |
| Permission memory | Missing | Only allow-once/reject-once. No session rule or allow-always persistence. |
| Subagents | Implemented | In-process child sessions and a separate MCP subagent server. Roles explore/coder/reviewer. Nested delegation effectively capped at one level. |
| Session persistence | Implemented | Whole-session JSON files below `~/.yanhuo/coder-sessions`. Atomic rewrite. Resume/list/fork exist. |
| Crash recovery | Partial | Each tool result is persisted quickly, but there is no event log, writer ownership, durable tool-intent recovery, or protection against multi-process writers. |
| Context compaction | Implemented but unsafe | Triggered by rough JSON-length estimate. It can split assistant tool calls from tool results and lose goal context. |
| Token accounting | Partial | Uses provider usage when supplied; no robust estimator correction or cached-token model across all protocols. |
| Parallel tools | Missing | Tool calls execute serially even when read-only and independent. |
| Infinite-loop protection | Missing | Max steps exists, but no repeated-tool-call detector. |
| ACP | Implemented | Hand-written NDJSON JSON-RPC server with initialize/new/load/resume/list/fork/prompt/cancel/mode/config options. |
| MCP client | Missing in the ACP agent | The subagent MCP process is a server, not a client for external MCP tools. |
| Hooks | Missing | No user/project hook lifecycle. |
| Skills | Missing | No filesystem skill catalog or lazy loading. |
| Memory | Missing | No explicit project/user memory system. |
| CLI | Missing | Existing artifact is only an ACP process, not a user-facing independent CLI. |
| Standalone build | Missing | Current bundle depends on monorepo source layout and is launched through Electron as Node. |

## Existing ACP behavior

The old ACP server:

- Speaks newline-delimited JSON-RPC on stdio.
- Returns protocol version 2 while implementing a mostly blocking prompt flow.
- Implements `initialize`, `session/new`, `session/load`, `session/resume`, `session/list`, `session/fork`, `session/prompt`, `session/cancel`, `session/set_mode`, and `session/set_config_option`.
- Exposes model, reasoning effort, and permission mode through `configOptions` categories `model`, `thought_level`, and `mode`.
- Uses permission mode IDs `plan`, `default`, `acceptEdits`, and `bypassPermissions`.
- Emits `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `plan_update`, `usage_update`, `compaction_update`, `session_info_update`, and `subagent_update` variants.
- Sends reverse `session/request_permission` requests with `allow_once` and `reject_once`.
- Replays stored messages during load/resume.
- Keeps stdout protocol-only and writes logs to stderr.

The desktop client additionally supports, but the old agent does not implement, AIR async tasks, steering, elicitation, richer permission options, and richer usage metadata.

## Desktop/host dependencies

The current desktop does not use a PATH-resolved `yanhuo` executable for the bundled agent. It bundles `yanhuo-coder-acp.mjs` and launches it with the Electron binary using `ELECTRON_RUN_AS_NODE=1`. `YANHUO_CODER_ACP_SCRIPT` selects the script. Remote hosts receive the same `.mjs` and a symlink under the remote host tooling directory.

A standalone `yanhuo acp` integration therefore needs a catalogue/preset change, not just a binary replacement. It must be launchable through the normal ACP CLI resolution path with executable `yanhuo` and argument `acp`.

## Cloud/model-proxy environment variables

Verified variables:

- `YANHUO_MODEL_PROXY_PROVIDERS`
- `YANHUO_MODEL_PROXY_PROVIDERS_PATH`
- `YANHUO_CODER_MODEL_TIMEOUT_MS`
- `YANHUO_SUBAGENT_POLICY_URL`
- `YANHUO_SUBAGENT_POLICY_KEY`
- `YANHUO_CODER_ACP_SCRIPT`
- `YANHUO_SUBAGENT_MCP_SCRIPT`

Model-proxy provider API keys are proxy tickets, not upstream provider keys. The new CLI preserves this distinction.

## Reuse/refactor/missing matrix

| Module | Decision for yanhuo-coder |
|---|---|
| Provider streaming protocols | Reimplemented from the verified behavior, with retries, capability adaptation, custom headers, cancellation, usage normalization, and error classification. |
| Workspace path boundary | Reimplemented with the same nearest-existing-ancestor realpath approach plus stricter cwd validation. |
| Atomic file writes | Reused as a design; implementation extended with BOM/line-ending/conflict handling. |
| ReAct loop | Refactored into a UI-independent Agent Core evented state machine. |
| Permission modes | Preserved IDs and semantics; service generalized with session-scope grants. |
| Session JSON compatibility | Old files remain read-only and can be explicitly imported. New format is append-only JSONL events plus metadata. |
| ACP shape | Reimplemented natively against the same client-visible methods and config categories. |
| Subagent role concept | Reused; execution moved into the same core with explicit role restrictions and concurrency control. |
| MCP subagent server | Not copied. It duplicated provider/tool logic and had drifted from the shared implementation. |
| Compaction | Replaced with tool-pairing-safe compaction and deterministic fallback. |
| CLI/TUI | New capability. |
| MCP client/hooks/skills/memory | New capability. |

## Regression risks addressed in the new implementation

1. Old providers must remain readable; legacy production sessions must not be modified.
2. `providerId::model` qualified IDs must remain the public model format.
3. Permission mode IDs must remain unchanged.
4. ACP stdout must never contain logs.
5. Tool-call/tool-result pairing must survive compaction and crash recovery.
6. Side-effecting tools must not be blindly repeated after process recovery.
7. Missing cwd must be an error, never an implicit home-directory fallback.
