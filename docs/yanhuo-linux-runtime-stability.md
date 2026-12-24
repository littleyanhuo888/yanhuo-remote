# Yanhuo Remote — Linux Stable Managed Deployment & Background Task Lifecycle Report

- **Generated At (UTC)**: `2026-12-20T05:15:00Z`
- **Target Linux Test Host**: `yanhuo001.boxd` (Ubuntu 24.04.5 x64, kernel `6.18.0+`, non-root user `boxd`, loopback-only services accessed via SSH local forwarding)
- **Overall Verdict**: **PASS**
  - Preflight Safety Selftest: **10 / 10 PASS**
  - Level 3 Linux Real Integration (against stable deployment): **46 / 46 PASS** (`targetMockRequests=42`, `decoyMockRequests=0`)
  - Linux PTY Terminal Acceptance (against stable deployment): **8 / 8 PASS** (`leakedOwnedProcesses=0`)
  - Real Background Counter 12-Step & Fault-Resilience Suite: **6 / 6 PASS**
  - Real Windows SSH Tunnel Drop/Reconnect & Remote-Unreachable Suite: **2 / 2 PASS**
  - Hourly `ir-hourly-check.timer` (`05:00:00..05:00:08 UTC`) Survival Observation: **PASS** (managed binary + live `yanhuo acp` child survived untouched)

> **Security & Secret Hygiene**: No PSK, bearer token, private key, credential value, or real public IP is included anywhere in this report or in its companion JSON. The Host Service PSK exists solely inside `/home/boxd/.yanhuo-managed-test/state/host.env` (mode `0600`) and is retrieved locally via SSH when needed.

---

## 1. Read-Only Audit of Pre-Existing `yanhuo001.boxd` Environment

Before deploying any changes, a strictly read-only audit was executed against `yanhuo001.boxd` without killing or altering any existing processes:

| Component | Path / Binding | Observed State During Audit | Disposition |
| --- | --- | --- | --- |
| Legacy Shared Host Service | `/tmp/yanhuo-level3-linux`, `127.0.0.1:14879` | Running (`PID 1137897`, `machineId=linux-l4-dev-01`) | Left running & untouched |
| Legacy PTY Daemon | `pty-daemon.js` (parent `1137897`) | Running (`PID 1137934`) | Left running & untouched |
| Legacy Mock Provider | `127.0.0.1:33679` | Running (`PID 1137987`) | Left running & untouched |
| Legacy Shared CLI Binary | `/tmp/yanhuo-level3-linux/bin/yanhuo` | **MISSING** (`bin/` dir mtime `2026-12-19 15:00:03.721651533Z`; only `build-manifest.json` remained) | Root cause investigated (§2) |
| Desktop-Scoped CLI Binary | `/home/boxd/.yanhuo-ide/bin/yanhuo` | **INTACT** (`91,236,320` bytes, SHA-256 `6b6aa917...`) | Untouched |
| Host Bundle Hashes (Legacy) | `host-service.js`, `host-worker.js`, `pty-daemon.js` | `24e9a670...`, `d22c2bbf...`, `f4be1725...` | Verified identical to build |
| Legacy Host Error Logs | `/tmp/yanhuo-level3-linux/state/host.log` | Explicitly reported `"Standalone Yanhuo Coder CLI engine is selected but unavailable ... no silent fallback is performed."` | Confirms fail-closed behavior |

---

## 2. Root-Cause Investigation: Why `/tmp/yanhuo-level3-linux/bin/yanhuo` Disappeared Twice

### 2.1 Verified Facts (Direct Evidence)
1. **Mount & tmpfiles policy**: `/tmp` is mounted as `tmpfs` (`rw,relatime`). `systemd-tmpfiles-clean` is configured for 30-day age expiration on `/tmp` (`D /tmp 1777 root root 30d` / `q`), which cannot explain removal of a binary hours after staging.
2. **Exact deletion & process-kill timestamps**:
   - Legacy Host Service logs recorded `yanhuo acp` child exits at `2026-12-19T14:00:03.857Z` and `2026-12-19T14:00:03.966Z`.
   - Directory metadata on `/tmp/yanhuo-level3-linux/bin/` recorded removals at `2026-12-19T14:00:03.888Z` and again after re-staging at `2026-12-19T15:00:03.721Z` — both precisely **~3.7–3.9 seconds past the top of the hour (`HH:00:03Z`)**.
   - Meanwhile, the Node.js processes (`host-service.js` PID `1137897`, `pty-daemon.js` PID `1137934`, `mock-provider.mjs` PID `1137987`) remained alive with unchanged PIDs, and `/home/boxd/.yanhuo-ide/bin/yanhuo` (outside `/tmp`) was never touched.
3. **Repository & worktree audit**: Searching `paradev-build/`, `yanhuo-remote-v2/`, and `.worktrees/` found no test teardown, exit hook, or cron job scheduled on `HH:00:03Z` that deleted `/tmp/yanhuo-level3-linux/bin/yanhuo`. Existing `level3-linux-preflight.sh` cleanup is strictly ownership-marker-gated and does not delete only `bin/yanhuo`.
4. **Systemd hourly timer match**: `systemctl status ir-hourly-check.timer ir-hourly-check.service` revealed an enabled root systemd timer:
   - Unit: `ir-hourly-check.timer` ("每小时触发 ir-hourly-check", enabled since `2026-12-08 03:22:32 UTC`), triggering `ir-hourly-check.service` ("每小时入侵检测与活动审计") every hour on the hour (`HH:00:00 UTC`), running `/usr/local/sbin/ir-hourly-check.sh` (~1.5–3.1s CPU duration, completing around `HH:00:05–08 UTC`).
5. **Live empirical survival proof (`2026-12-20 05:00:00..05:00:08 UTC`)**:
   - After deploying our new home-scoped managed environment under `/home/boxd/.yanhuo-managed-test` and spawning a live `yanhuo acp` child (`PID 1226644`), we observed `ir-hourly-check.service` (`PID 1229226`) fire on schedule and exit `0/SUCCESS` at `2026-12-20T05:00:08Z`.
   - Across that exact hourly run, `/home/boxd/.yanhuo-managed-test/current/bin/yanhuo` (`91,236,320` bytes, SHA-256 `6b6aa917...`), Host Service (`PID 1225513`), PTY daemon (`PID 1225562`), Mock provider (`PID 1225603`), AND the live `yanhuo acp` child (`PID 1226644`, `etimes=426s`) **all survived completely untouched**.

### 2.2 Epistemic Boundary (Verified vs. Unproven)
- **Proven**: The volatile `/tmp/yanhuo-level3-linux/bin/yanhuo` path collided with an hourly `HH:00:03 UTC` host-side mechanism that killed `yanhuo acp` and removed `bin/yanhuo` inside `/tmp`, while binaries and running `yanhuo acp` processes under `/home/boxd/.yanhuo-managed-test` and `/home/boxd/.yanhuo-ide` are unaffected and empirically survived the `2026-12-20 05:00 UTC` `ir-hourly-check.service` cycle.
- **Unproven (explicitly marked)**: `/usr/local/sbin/ir-hourly-check.sh` is `root`-owned with mode `0700` and cannot be read by non-root `boxd` (and `sudo` is unavailable/prohibited). Therefore, while `ir-hourly-check.service`'s exact `HH:00:00..08 UTC` execution window strongly correlates with the `14:00:03.888Z` and `15:00:03.721Z` removals (classic intrusion-detection quarantine/kill of unsigned ELF executables in `/tmp`), direct line-by-line confirmation inside `/usr/local/sbin/ir-hourly-check.sh` was not possible.

---

## 3. Stable Managed Deployment Architecture (Out of `/tmp`)

All managed deployment scripts were upgraded within the owned directory `paradev-build/packages/host-service/scripts/`:
- `level3-linux-deploy.ps1` — supports home-scoped stable root (`/home/boxd/.yanhuo-managed-test`), creates ownership marker `.yanhuo-test-root.json`, installs into immutable versioned release directory `releases/v2.0.12-24e9a670-cli6b6aa917/`, atomically updates `current` symlink, verifies SHA-256 of CLI + runtime bundles + manifests, and keeps `state/` and `workspaces/` outside release directories.
- `level3-linux-preflight.sh` — enforces safe root policy (allows `/home/<user>/.yanhuo-managed-test` or `/tmp/yanhuo-*` while rejecting system roots, symlinks, path traversal, unowned non-empty directories, and PID-identity mismatches), preserves `releases/`, `current`, `workspaces/`, and unmanaged files during `clean`, supports `LEVEL3_REUSE_ENV=1` to preserve random PSK/credentials across restarts, and writes `state/host.env` with mode `0600`.
- `level3-linux-mock-provider.mjs` — adds deterministic test triggers (`MOCK_ONCE_CMD:<timeoutMs>:<cmd>`, `MOCK_ONCE_BG:<timeoutMs>:<cmd>`, `MOCK_ONCE_WRITE`, `MOCK_SLOW_STREAM`, `MOCK_RECALL`) and fixes a Node 24 SSE streaming bug (`res.destroyed` instead of `req.destroyed`, which had prematurely aborted non-tool-call streams after `req` finished reading).
- `level3-linux-real-integration.sh` / `.mjs` & `level3-linux-pty-terminal.mjs` — updated to accept stable managed roots cleanly while isolating run workspaces under `$ROOT/work/run-*`.
- `linux-background-lifecycle.mjs` & `linux-ssh-tunnel-resilience.mjs` — real end-to-end background counter lifecycle, multi-client takeover, fault-resilience, and Windows-to-Linux SSH tunnel drop/reconnect acceptance suites.

### 3.1 Live Unified Managed Deployment Snapshot (Left Running for Phase 4)

| Property | Verified Value |
| --- | --- |
| Managed Root | `/home/boxd/.yanhuo-managed-test` (mode `0700`, `boxd:boxd`) |
| Root Ownership Marker | `/home/boxd/.yanhuo-managed-test/.yanhuo-test-root.json` (mode `0600`, `magic: yanhuo-linux-test-root`) |
| Active Versioned Release | `/home/boxd/.yanhuo-managed-test/releases/v2.0.12-24e9a670-cli6b6aa917` |
| `current` Pointer | `/home/boxd/.yanhuo-managed-test/current -> releases/v2.0.12-24e9a670-cli6b6aa917` |
| Host Service Bind & Port | `127.0.0.1:14889` (loopback only, verified via `ss -ltnp`) |
| Machine ID (`HOST_CLIENT_ID`) | `linux-rc-unified-01` |
| Organization ID | `00000000-0000-4000-8000-000000000404` |
| Mock Provider Bind & Port | `127.0.0.1:33689` (`http://127.0.0.1:33689/v1`, loopback only) |
| Unified Workspace Path | `/home/boxd/.yanhuo-managed-test/workspaces/unified-project` (clean git repo) |
| Unified Workspace ID | `0fc703a7-d897-4b36-95f6-c61a7f58fce5` |
| Host Environment File | `/home/boxd/.yanhuo-managed-test/state/host.env` (mode `0600`) |
| Host SQLite DB | `/home/boxd/.yanhuo-managed-test/state/db/host.db` |
| Chat v3 SQLite DB | `/home/boxd/.yanhuo-managed-test/state/db/chat.db` |
| Isolated Coder Home | `/home/boxd/.yanhuo-managed-test/state/coder-home` |
| Engine Configuration | `mode=cli`, `customCliPath=/home/boxd/.yanhuo-managed-test/releases/v2.0.12-24e9a670-cli6b6aa917/bin/yanhuo` |
| Live Host Service PID | `1233968` |
| Live PTY Daemon PID | `1234064` (`--socket=/tmp/superset-ptyd-69f0d386371e.sock`) |
| Live Mock Provider PID | `1234146` |
| Persistent Startup Items / Global Changes | **None** (zero crontab, zero systemd user/system units, zero `/etc` modifications) |

### 3.2 Canonical Artifact SHA-256 Hashes

| Artifact | Size / Version | Verified SHA-256 |
| --- | --- | --- |
| `current/bin/yanhuo` | `91,236,320` bytes, `yanhuo 0.2.0` | `6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961` |
| `current/host-runtime/host-service.js` | `v2.0.12` | `24e9a670e3b7b93edd07cd498234408875e5c9695296d5acb65578d8a656f04e` |
| `current/host-runtime/host-worker.js` | `v2.0.12` | `d22c2bbf3039a51d7fe219551bb8f539243dd3b5aa0b334ee25b7f21cebb4196` |
| `current/host-runtime/pty-daemon.js` | `v2.0.12` | `f4be1725ea3dcb31f4e0f671d7a70dad88a58a2e16b4f0ce147b92875505b199` |
| `current/host-runtime/build-manifest.json` | — | `512893351cf62e94bb3711a99cf779e2153ead8c6253b578b0f0592739412619` |
| `current/stage-manifest.json` | — | `2685ea35da7bc4fbd59c92b151440f5b269493ac2cfb75ee217d681477883072` |

---

## 4. Long-Running Background Counter Task (12-Step Acceptance)

### 4.1 Mechanism Selected (No Default Timeout Hack)
Inspection of `yanhuo-coder`'s `run_command` implementation confirmed:
- Foreground `run_command` defaults to `120,000 ms` (2 minutes) and supports explicit `timeout_ms` up to `600,000 ms` (10 minutes) with POSIX parent-death supervision (`yanhuo-cmd-supervisor` kills the child process group cleanly if the parent pipe/ACP exits).
- `background: true` creates a session-owned managed background task (default 10 minutes) managed via `background_tasks` list/read/stop.
- For this acceptance, we passed an explicit `timeout_ms: 300000` (5 minutes) on `run_command` without weakening the 120s default safety timeout. (We also empirically observed during debugging that a `timeout_ms: 300000` counter task exceeded 144 seconds after client exit, confirming it runs cleanly past the 120s default.)

### 4.2 Verified 12-Step Execution Evidence (`BG-LONG-RUNNING-12-STEP` — PASS, `16,718 ms`)

| Step | Requirement | Verified Evidence |
| --- | --- | --- |
| 1 | Client A initiates counter task in `default` approval mode and approves | `chatSessionId=e7f102dd-2989-4445-9ee0-c9906a999cfd`, `harnessSessionId=yc-7936cc363217291d`, `turnId=2d879f13-c733-484a-9b32-56d3952e57e5`, `approvalId=approval:call_mock_1` accepted (`decision: { type: "accept" }`) |
| 2 | Confirm real Linux PID tree | 3-level process tree alive: `SHELL=1233569`, `CHILD=1233571`, `GRANDCHILD=1233572` under `yanhuo acp` |
| 3 | Independently read counter file before disconnect | `counterBeforeDisconnect = 2` lines (monotonic counter + UTC ISO timestamps) |
| 4 | Disconnect Client A completely | Client A WS closed cleanly (`code=1000`) and client handle disposed |
| 5 | 4x independent Linux reads across ~12s while disconnected | Sample 1 (`05:10:18.230Z`): `5`; Sample 2 (`05:10:21.233Z`): `8`; Sample 3 (`05:10:24.237Z`): `11`; Sample 4 (`05:10:27.238Z`): `14` — all 3 PIDs alive on every sample |
| 6 | Client B observes exact same running turn | Client B observed `status=running`, identical `turnId=2d879f13-c733-484a-9b32-56d3952e57e5`, `harnessSessionId=yc-7936cc363217291d`, `runningToolsCount=1` |
| 7 | Client A reconnects while task is STILL `running` (not timed out) | Reconnected Client A (`?since=<cursor>`) observed `status=running`, matching `turnId`/`chatSessionId`/`harnessSessionId`, `counterAtReconnect=14` |
| 8 | Actively cancel via Client B | `cancelTurn` invoked by Client B succeeded |
| 9 | Confirm entire process tree exits | `residualPidsAfterCancel = []` (all 3 PIDs `1233569`, `1233571`, `1233572` dead) |
| 10 | Confirm counter file stops incrementing | Frozen across 2.5s window at exact `14` lines / `327` bytes |
| 11 | Both Client A and Client B observe interrupted status | `clientAFinalTurnStatus="interrupted"`, `clientBFinalTurnStatus="interrupted"`, `sawInterruptedOnStreamA=true`, `sawInterruptedOnStreamB=true` |
| 12 | Follow-up turn in same session completes cleanly | `turnId=6f661c56-0ffa-4161-b39c-5b954aeff01a`, `status="completed"`, unchanged `harnessSessionId=yc-7936cc363217291d`, reply echoed `FOLLOWUP_OK_630a4b7d` |

---

## 5. Fault-Resilience Matrix & Regression Verification

| Case ID | Scenario | Verdict | Key Verified Evidence |
| --- | --- | --- | --- |
| `BG-LONG-RUNNING-12-STEP` | Clean client disconnect (`code=1000`), offline continuation, multi-client takeover, cancel & follow-up | **PASS** | Counter `2 -> 5 -> 8 -> 11 -> 14`, 0 residual PIDs, frozen at `327` bytes |
| `TUN-01-SSH-DROP-AND-RECONNECT` | Real Windows `ssh -N -L` tunnel killed mid-task & re-established | **PASS** | Dropped tunnel failed immediately; counter kept ticking `4 -> 13` while tunnel down; fresh tunnel saw same Host PID `1233968` (`hostNotReplaced=true`) & same running `turnId=68af9ca2...`; cancel froze counter at `19` & exited shell PID |
| `FR-02-WS-JITTER-CURSOR-RECONNECT` | Mid-stream WS disconnect & `?since=<epoch>:<seq>` cursor catch-up | **PASS** | Dropped at cursor `...:8`, resumed cleanly at `minSeqAfterCursor=9` (zero gap/overlap), `finalReplyMatches=true` |
| `FR-03-PENDING-APPROVAL-ACROSS-DISCONNECT` | Disconnect while approval is pending, reconnect & resolve | **PASS** | `approval:call_mock_4` persisted across 2s disconnect; answered on reconnect; file written on Linux with verified SHA-256 `f994b966...` |
| `FR-04-CLI-SIGKILL-CRASH-RECOVERY` | External `SIGKILL` on `yanhuo acp` (`PID 1233641`) | **PASS** | Session transitioned cleanly to `dead`; 3-level tool tree (`1233652/1233654/1233655`) self-reaped (`residualToolPids=[]`); Host PID unchanged; explicit resume on `yc-c2dc477994b2ad9e` recalled `CRASH_MEM_630a4b7d` |
| `FR-05-HOST-RESTART-CREDS-PRESERVED-NO-RERUN-RESUME` | Controlled Host restart (`LEVEL3_REUSE_ENV=1`) | **PASS** | `oldHostPid=1233115 -> newHostPid=1233968`; PSK hash & `machineId=linux-rc-unified-01` preserved; side-effect count stayed `1 -> 1 -> 1` (zero re-execution); resumed `yc-ef17b5f6fcf8e977` recalled `HOST_RESTART_MEM_630a4b7d`; reconnect did not replace Host |
| `FR-06-MISSING-CLI-NO-SILENT-FALLBACK` | Missing CLI binary path configured | **PASS** | Rejected with HTTP 400 (`Yanhuo CLI executable was not found...`), zero silent fallback to builtin, canonical CLI restored & probe `ok: true` |
| `TUN-02-REMOTE-UNREACHABLE-NO-LOCAL-FALLBACK` | Unreachable remote loopback endpoint (`127.0.0.1:50951`) | **PASS** | Explicit `fetch failed (ECONNREFUSED)`, `localFallbackOccurred=false` |
| `PREFLIGHT-SELFTEST` | Safety, symlink, marker, PID reuse & preservation checks | **10/10 PASS** | Protected releases, workspaces, unowned dirs, and unrelated PIDs |
| `LEVEL3-LINUX-REAL-INTEGRATION` | Full Level 3 suite against stable deployment | **46/46 PASS** | `targetMockRequests=42`, `decoyMockRequests=0` |
| `PTY-TERMINAL-ACCEPTANCE` | Interactive Linux PTY terminal suite | **8/8 PASS** | UTF-8 Chinese I/O, Ctrl-C tree cleanup, reconnect, auth rejection, `leakedOwnedProcesses=0` |

---

## 6. Unified Phase 4 Connection Recipe (Desktop + Bot)

Both Desktop and Bot should connect to this **single running unified Linux Host** so they share the exact same Host process, workspace (`unified-project`), standalone CLI, SQLite state (`host.db` + `chat.db`), and credentials:

1. **Open SSH Local Port Forward from Windows**:
   ```powershell
   ssh -4 -N -o BatchMode=yes -o ExitOnForwardFailure=yes `
     -L 127.0.0.1:14889:127.0.0.1:14889 yanhuo001.boxd
   ```
2. **Retrieve PSK Locally (Never Commit or Paste into Logs)**:
   ```powershell
   ssh -4 -o BatchMode=yes yanhuo001.boxd "grep '^HOST_SERVICE_SECRET=' /home/boxd/.yanhuo-managed-test/state/host.env | cut -d= -f2-"
   ```
3. **Target Endpoints & Identifiers**:
   - Host Base URL (via tunnel): `http://127.0.0.1:14889`
   - Machine ID: `linux-rc-unified-01`
   - Organization ID: `00000000-0000-4000-8000-000000000404`
   - Unified Workspace ID: `0fc703a7-d897-4b36-95f6-c61a7f58fce5`
   - Unified Workspace Path (Linux): `/home/boxd/.yanhuo-managed-test/workspaces/unified-project`
   - Mock Model Provider (Linux loopback only): `http://127.0.0.1:33689/v1` (`linux-mock-m1`, `linux-mock-m2`)
4. **Health & Restart Command (Credential-Preserving)**:
   ```bash
   LEVEL3_ROOT_DIR=/home/boxd/.yanhuo-managed-test bash /home/boxd/.yanhuo-managed-test/scripts/level3-linux-preflight.sh check
   ```
