// Package acp is a newline-delimited JSON-RPC 2.0 client skeleton for Agent
// Client Protocol (ACP) subprocesses such as claude-agent-acp, codex-acp,
// `gemini --acp` and `opencode acp`.
//
// The wire behaviour is not guessed; it is mirrored from the reference
// TypeScript implementation in paradev-fork:
//
//   - packages/chat-runtime/src/harness/acp/rpcClient/rpcClient.ts
//     ndjson framing (lines 103-114 read, 124-126 write), stdio pipes
//     (71-79), Windows .cmd shim (37-65), request/response correlation
//     and frame classification (196-311).
//   - packages/chat-runtime/src/harness/acp/acpAdapter.ts
//     initialize params (1095-1125), session/new (573-577, 1187-1191),
//     session/load (1142-1156), session/prompt (1291-1294),
//     session/cancel (663), permission outcomes (2591-2641),
//     session/set_config_option / session/set_mode (742-761, 837-850),
//     the serialized config-RPC chain (792-806), timeouts (225-227).
//   - packages/chat-runtime/src/harness/acp/wire.ts
//     loose zod views over every message the runtime consumes.
//
// Unknown fields are tolerated everywhere: encoding/json drops them on
// decode, and the raw frame is kept on every NormalizedEvent so nothing an
// agent sends is ever lost.
package acp
