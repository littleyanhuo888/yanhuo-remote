# Remaining Issues & Risk Register (v0.3.0)

Updated: `2027-01-01`
Version: `0.3.0`

> v0.3.0 已落地 daemon、daemon-backed ACP、mid-turn steering、incremental resume、SSE MCP + circuit breaker、turn checkpoints，以及 ACP 图片输入。下列条目是当前仍真实存在的边界，不是过期的 v0.2.0 叙述。

## 1. Blocker-Severity (Must Complete Before Claiming Real-Model / Full Desktop Readiness)

| Severity | Issue | Current Status | Notes |
|---|---|---|---|
| **Blocker (P0)** | **Live real-model verification not yet executed** | `NOT TESTED` | Real paid-model execution stays locked behind explicit `--yes`. Mock/protocol tests cover OpenAI Chat, OpenAI Responses, Anthropic, and image payload mapping, but live endpoints are not claimed. |
| **Blocker (P1)** | **Live packaged Electron desktop IDE & cloud Host end-to-end verification** | `NOT TESTED` | This coder tree does not modify desktop/host/control-plane code. Protocol and mock ACP paths are covered here; packaged Electron UI and real cloud takeover remain outside this round's coder ownership. |
| **Medium** | **Linux arm64 (`aarch64`) real kernel execution not yet verified** | `NOT TESTED` | If the build host has no arm64 kernel, `linux-arm64` is cross-compiled and ELF64/SHA-256 verified only. |

## 2. Medium-Severity Functional & Engineering Limitations

| Severity | Issue | Status / Mitigation |
|---|---|---|
| **Medium** | No OS-level command sandbox (`applicationLayerOnly: true`) | Permissions enforce application-layer allow/deny/ask. Windows/POSIX cleanup uses process-tree kill and post-exit descendant reaping, not Job Object/seccomp containers. |
| **Medium** | Heuristic token estimation without model-specific tokenizer | Text uses the layered estimator; each image uses `85 + 170 * ceil(w/512)*ceil(h/512)` or 1024 when dimensions are unknown. Estimates can still drift versus provider tokenizers. |
| **Medium** | Writer lock uses PID + instance token rather than OS `flock` | Daemon ownership reduces multi-writer races, but PID reuse edge cases remain theoretically possible. |
| **Medium** | Image input does not fetch remote URLs | Only inline base64 / data-URL / in-tree `file:` URIs are accepted. Audio remains unsupported (`promptCapabilities.audio:false`). |
| **Medium** | Daemon prompt frames stay metadata-only for images | ACP `--daemon` writes blobs beside the session journal, then sends contentParts without base64 so the 1 MiB daemon frame budget is preserved. A client that talks to the daemon protocol directly must persist blobs itself. |
| **Medium** | Real third-party MCP servers | Local stdio, Streamable HTTP, and legacy SSE MCP are implemented and tested with local mocks. Arbitrary third-party MCP servers are not exhaustively certified. |

## 3. Low-Severity / Operational Notes

| Severity | Issue | Notes |
|---|---|---|
| **Low** | Disk-full / power-loss multi-file atomicity (`meta.json` + `snapshot.json` + journal + blobs) | Torn-tail repair and snapshot healing are covered; full ENOSPC/power-loss injection across blob+journal is not yet tested. |
| **Low** | Manual visual inspection across Windows Terminal / PowerShell / CMD | Automated ConPTY acceptance exists; human visual sign-off remains helpful. |
| **Low** | Image dimension probing is best-effort | PNG/JPEG/GIF/WebP headers are parsed when present; unknown dimensions fall back to the 1024-token estimate. |
