# Coding-agent architecture research

Research date: 2026-12-17. Sources are public documentation and public source code only. No leaked proprietary source was used.

## Projects studied

- OpenCode (MIT)
- OpenAI Codex CLI (Apache-2.0)
- Gemini CLI (Apache-2.0)
- Pi Coding Agent / pi-mono (MIT)
- Cline (Apache-2.0)
- Claude Code / Agent SDK public documentation (closed-source product; architecture concepts only)
- Agent Client Protocol specification and TypeScript SDK documentation (Apache-2.0)
- Model Context Protocol specification and TypeScript SDK documentation (MIT)

## Deep findings

### OpenCode

OpenCode has two generations of loop design. The older loop is database-driven and reconstructs the next action from persisted message parts. The newer core separates prompt admission from execution: input is first durably admitted, then a runner promotes it at a safe provider-turn boundary. This gives clean crash recovery and explicit steer-versus-queue semantics.

Important ideas:

- Persisted session events are the source of truth.
- A processor reduces model stream events into durable parts and UI events from the same stream.
- Models are data-driven through a registry rather than one class per vendor.
- Permissions are ordered `{action, resource, effect}` rules; last match wins.
- Subagent write restrictions are enforced by the engine rather than only by prompts.

Cost: the Effect architecture and dual loop implementation are too complex to copy wholesale.

### OpenAI Codex CLI

Codex uses a Rust core with a particularly disciplined persistence design. Rollout items are append-only JSONL, and a single exhaustive policy function decides which event variants are durable. Transient deltas and approval requests are never persisted; execution markers, model items, usage, and turn boundaries are.

Important ideas:

- Compaction happens only when work remains and the prompt no longer fits; it is not a background cosmetic task.
- Compaction itself is represented as a first-class turn event.
- OS-level sandboxing is separate from model-visible permissions.
- Token usage records are durable items.

Cost: deep coupling to OpenAI Responses semantics and Rust implementation.

### Gemini CLI

Gemini CLI's most useful design is checkpointing through git primitives. It maintains snapshots using a shadow git repository and maps file-mutating tool calls to commit hashes.

Important ideas:

- Checkpoint/undo can be implemented without a database by using git object storage.
- Snapshot operations need path locking to avoid concurrent writers.

Cost: the main loop and permission design are less rigorous than OpenCode/Codex.

### Pi Coding Agent

Pi has a very small provider-independent agent loop and a tree-shaped JSONL session model. Every entry has an id and parent pointer; resuming an old entry naturally creates a branch. It separates `pi-ai`, agent core, and CLI cleanly.

Important ideas:

- A minimal double loop can handle turn continuation and follow-up input without a heavy framework.
- Tree sessions unify undo, fork, time travel, and recovery.
- Skills should keep only descriptions resident and load bodies on demand.

Cost: permissions, sandboxing, and subagents are thin.

### Cline

Cline's newer checkpoint design evolved from shadow git repositories to worktree stash commits in private refs, avoiding user stash pollution and reducing repeated hashing with a session-specific index.

Important ideas:

- PreToolUse hooks should not slow down approval UX unnecessarily; ordering matters.
- PostToolUse hooks observe but do not normally intercept.
- Repeated tool-call loop detection is essential.

Cost: recursive loop structure makes steering and queueing harder.

### Claude Code / Agent SDK

Claude Code is closed-source, but the public Agent SDK documentation exposes important product semantics.

Important ideas:

- Subagents are valuable primarily because their intermediate context is isolated; only final results return to the parent.
- Skills are filesystem artifacts with descriptions resident and bodies lazily loaded.
- Hooks exist both as user-configured shell hooks and programmatic in-process hooks.
- System prompt layers must be explicit: minimal, preset, append, or full custom.

No Claude Code implementation code is reused.

## ACP findings

ACP uses newline-delimited JSON-RPC 2.0 over stdio. Agent stdout must contain protocol frames only. Request IDs are strings or integers and both directions can independently initiate requests.

Important compatibility points:

- `initialize` must be first.
- `session/new` requires absolute `cwd` and returns `sessionId`, modes, models/config options.
- `session/prompt` is blocking in v1 semantics; v2 moves toward non-blocking completion plus `state_update`.
- Streaming happens through `session/update` notifications.
- Tool calls use `tool_call` then `tool_call_update`; final status must be `completed`, `failed`, or `cancelled`.
- Permission uses reverse `session/request_permission` and outcomes `selected` or `cancelled`.
- Config options use categories such as `model`, `mode`, and `thought_level`.
- `session/cancel` is a notification in normal client behavior.
- v1 uses `session/load` replay; v2 favors `session/resume` with replay cursors.
- `session/list` and `session/fork` must only be advertised when truly implemented.

Yanhuo Remote's real client sends both v1/v2-shaped capability fields and accepts `agentInfo`/`info` and `capabilities`/`agentCapabilities` compatibility shapes. It does not advertise fs or terminal client capabilities, so Yanhuo Coder must implement file and command tools locally.

## MCP findings

The MCP TypeScript client lifecycle is:

1. Spawn server through stdio transport.
2. Send `initialize` with protocol version and client capabilities.
3. Validate server protocol/capabilities.
4. Send `notifications/initialized`.
5. Use `tools/list` with pagination and `tools/call`.
6. Cancel requests through `notifications/cancelled`.
7. Close stdin, terminate, then kill the process if needed.

Important details:

- Tool execution failure is a normal result with `isError: true`, not necessarily a JSON-RPC error.
- Server stdout must be protocol-only.
- Child-process cleanup is part of correctness, especially on Windows.
- Environment inheritance is restricted by default in official clients; explicit configuration is safer.

## Comparative decision matrix

| Mechanism | Best reference | Yanhuo Coder decision |
|---|---|---|
| Agent loop | Pi + OpenCode admission ideas | UI-independent evented loop in Agent Core; prompt calls are serialized per session. |
| Durable sessions | Codex policy + Pi tree ideas | Append-only JSONL events with semantic event kinds and fork support. |
| Context compaction | Codex timing + pairing requirement | Compact only when needed or manual; never split tool-call/result pairs; deterministic fallback. |
| Permissions | OpenCode rules + existing ACP modes | Preserve ACP modes, add session-scope grants, keep decisions application-layer and documented. |
| Subagents | Claude semantics + OpenCode enforcement | Isolated child sessions, role tool policy enforced in engine, concurrency limits. |
| Skills | Claude/Pi | Catalog descriptions in prompt; load SKILL.md bodies on demand. |
| Hooks | Claude/Cline | User-configured/trusted hooks only; PreToolUse can deny, PostToolUse observes. |
| Checkpoints | Cline/Gemini | P2 roadmap; not claimed as implemented in P0. |
| ACP | Official spec + Yanhuo client audit | Native hand-written NDJSON server matching the existing client. |
| MCP | Official spec | Minimal stdio client with strict process lifecycle. |

## Licensing and reuse

- OpenCode and Pi are MIT; architecture and limited code ideas may be reused with attribution.
- Codex, Gemini CLI, Cline, and ACP are Apache-2.0; attribution/notice requirements apply when copying code. This project primarily reimplements behavior rather than copying files.
- MCP SDK is MIT.
- Claude Code is closed-source; only public product semantics inform design.

## Non-goals for the first implementation

- OS-level sandboxing is not claimed. Workspace enforcement is application-layer path validation.
- Background daemon task ownership is designed but not deployed.
- Multi-client live attach is a roadmap item, not a side effect of spawning `yanhuo acp`.
- Checkpoints/undo are not part of the P0 acceptance claim.
