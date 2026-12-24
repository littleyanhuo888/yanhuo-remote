# Yanhuo Remote Desktop Dual-Engine Integration Readiness (v0.2.0)

Status:
- **Host Service Dual-Engine Abstraction, Discovery, Probe, Isolation & tRPC (`paradev-build/packages/host-service`)**: `PASS`
- **Desktop Settings UI & 18-Locale Lingui i18n (`paradev-build/apps/desktop` & `packages/i18n`)**: `PASS`
- **Real `paradev-build` `AcpAdapter` -> Compiled `yanhuo.exe` v0.2.0**: `PASS`
- **Live Packaged Electron Desktop App End-to-End UI Click-Through**: `NOT TESTED` (production `%LOCALAPPDATA%\Programs\YanhuoRemote` intentionally untouched per repository redlines)
- **Cloud Host Remote Deployment & End-to-End Mobile/Web Relay Approval**: `NOT TESTED`

## 1. Architecture & Coexistence Guarantees

The incremental integration inside `paradev-build/` preserves the existing built-in engine completely while adding optional machine-local switching to standalone `yanhuo` CLI:

| Requirement | Implementation | Verified |
|---|---|---|
| Preserve `harnessId = "yanhuo-coder-acp"` | Unchanged in `packages/host-service/src/chat-v3/acpCatalogue.ts` & `acpLaunch.ts` | `PASS` |
| Default engine remains built-in `yanhuo-coder-acp.mjs` | `YanhuoCoderEngineMode = "builtin" | "cli"`, defaults to `"builtin"` when config absent/corrupt | `PASS` |
| Legacy `yanhuo-coder-acp.mjs` intact | Untouched; `host-service-coordinator.ts` preserves `YANHUO_CODER_ACP_SCRIPT` and adds optional `YANHUO_CODER_CLI_PATH` | `PASS` |
| Machine-local configuration isolation | Stored atomically per host at `$SUPERSET_HOME_DIR/yanhuo-coder-engine.json` (never shared across machines via `localStorage` or cloud DB) | `PASS` |
| Cross-OS path hygiene | `validateYanhuoCoderCliPath` rejects Windows paths (`C:\...`, `\\...`, `*.exe/*.cmd/*.bat`) on Linux/macOS hosts and rejects POSIX paths on Windows hosts | `PASS` |
| Ordered CLI discovery & zero silent fallback | `customCliPath` -> `YANHUO_CODER_CLI_PATH` -> `PATH` -> well-known paths; invalid `customCliPath` or missing CLI in `"cli"` mode throws actionable error without silently falling back to `"builtin"` | `PASS` |
| Safe subprocess probing & env isolation | Explicit argv arrays (`--version`, `doctor --json`, `acp`), bounded timeouts, process-tree cleanup, strips `ELECTRON_RUN_AS_NODE` for standalone CLI while forwarding provider proxy env | `PASS` |
| Per-session engine ownership & resume isolation | `yanhuo-coder-session-engines.json` (2000-entry LRU) + `mount.ts` `harnessSessionId` binding + disk-layout inference; resuming an old session always uses its owning engine even after switching the global default, and switching never kills running sessions | `PASS` |
| Backward-compatible additive tRPC | Added `agents.yanhuoCoderEngineGet`, `agents.yanhuoCoderEngineSet`, `agents.yanhuoCoderEngineProbe`, and desktop `window.selectExecutableFile`; UI degrades gracefully on `NOT_FOUND` against older hosts | `PASS` |
| Full Lingui 18-locale coverage | 47 new message IDs extracted & translated across all 18 `SUPPORTED_LOCALES` | `PASS` |

## 2. Files Added / Modified in `paradev-build/`

- **Added**:
  - `packages/host-service/src/chat-v3/yanhuoCoderEngine.ts`
  - `packages/host-service/src/chat-v3/yanhuoCoderEngine.test.ts`
  - `apps/desktop/src/renderer/routes/_authenticated/settings/agents/components/AgentsSettings/components/AgentDetail/components/YanhuoCoderEngineCard/YanhuoCoderEngineCard.tsx`
  - `apps/desktop/src/renderer/routes/_authenticated/settings/agents/components/AgentsSettings/components/AgentDetail/components/YanhuoCoderEngineCard/YanhuoCoderEngineCard.test.tsx`
  - `apps/desktop/src/renderer/routes/_authenticated/settings/agents/components/AgentsSettings/components/AgentDetail/components/YanhuoCoderEngineCard/index.ts`
- **Modified (additive only)**:
  - `packages/host-service/src/chat-v3/acpLaunch.ts` & `acpLaunch.test.ts`
  - `packages/host-service/src/chat-v3/mount.ts`
  - `packages/host-service/src/chat-v3/index.ts`
  - `packages/host-service/src/trpc/router/agents/agents.ts` & `agents.test.ts`
  - `apps/desktop/src/main/lib/host-service-coordinator.ts`
  - `apps/desktop/src/lib/trpc/routers/window.ts`
  - `apps/desktop/src/renderer/routes/_authenticated/settings/agents/components/AgentsSettings/components/AgentDetail/AgentDetail.tsx`
  - `packages/i18n/locales/*/messages.po` (all 18 locales)

## 3. Desktop & Host Service Verification Results

| Check | Command | Result | Details |
|---|---|---|---|
| Host Service typecheck | `bun --filter @superset/host-service typecheck` | `PASS` | Exit 0, 0 errors |
| Host Service dual-engine + ACP + agents + chat-runtime ACP tests | `bun test packages/host-service/src/chat-v3/yanhuoCoderEngine.test.ts packages/host-service/src/chat-v3/acpLaunch.test.ts packages/host-service/src/trpc/router/agents/agents.test.ts packages/chat-runtime/src/harness/acp` | `PASS` | 360 pass, 2 skipped (existing platform-guarded `rpcClient.test.ts`), 0 fail, 4,151 assertions |
| Desktop `YanhuoCoderEngineCard` component tests | `bun test ...YanhuoCoderEngineCard.test.tsx` | `PASS` | 5 pass, 0 fail, 20 assertions |
| Live probe of compiled `yanhuo.exe` v0.2.0 | `probeYanhuoCoderCli({ cliPath: ".../dist/windows-x64/yanhuo.exe" })` | `PASS` | `ok: true`, `version: "0.2.0"`, `doctor.ok: true` (6 checks, 0 failures), `handshakeOk: true`, `protocolVersion: 2`, model list returned |
| Desktop i18n check | `bun run check:i18n` | `PASS` | 0 missing across all 18 locales (`8281 / 8281`), `compile --strict` & `check-compiled-ids` passed |
| Desktop `apps/desktop` typecheck | `tsc --noEmit` in `apps/desktop` | `PARTIAL` | 0 errors in all dual-engine files; 4 pre-existing unrelated test errors left untouched from other agents (`hostLiveQuery.hook.test.tsx:77`, `useDiffStats.test.tsx:103`, `useGitStatus.test.tsx:92`, `StoredChatTranscript.test.tsx:111`) |

## 4. Readiness Verdict: Can Standalone CLI Replace the Built-in Engine as Default Yet?

**NO — Keep Built-in Engine (`yanhuo-coder-acp.mjs`) as Default, Expose Standalone CLI as Opt-In Beta.**

Reasons:
1. Real paid-model end-to-end validation (Group 1 basic + Group 2 autonomous coding A–G) has not been executed yet (`NOT TESTED`).
2. Linux arm64 (`aarch64`) real host execution has not been verified yet (`NOT TESTED`; `linux-x64` passed 7/7 on real Ubuntu 22.04.5 LTS).
3. Live packaged Electron desktop IDE manual click-through and cloud Host relay deployment have not been verified yet (`NOT TESTED`).
4. Opt-in Beta via the new dual-engine switch lets users test `yanhuo.exe` v0.2.0 safely with one-click fallback to the stable built-in engine and zero risk to historical sessions.
