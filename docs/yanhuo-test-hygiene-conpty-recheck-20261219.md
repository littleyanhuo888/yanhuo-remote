# 测试临时目录泄漏修复与 ConPTY 冷启动稳定性复验

- **执行方**：子 Agent 6（测试工程助手）
- **日期**：2026-12-19
- **对应问题**：`docs/yanhuo-final-independent-audit.md` §6.2（测试临时目录泄漏）、§6.3（ConPTY 冷启动 5s 等待过紧）、§6.7（文档计数误差）
- **红线**：未 `git commit` / `push` / `reset`；未触碰桌面 renderer、Go Bot、构建产物、正式安装目录；未按前缀删除任何历史临时目录。

## 1. 结论

| 验收项 | 结果 | 关键证据 |
| --- | --- | --- |
| CLI 全量（406 项）单轮运行临时目录增量 | **0** | 独立 TEMP 运行 `DEDICATED_TEMP_ENTRIES=0`；默认 TEMP 运行 `yc-*` 增量 0，且 `406 pass / 0 fail / 3707 expect` |
| chat-runtime `commandsRecovery` 单轮临时目录增量 | **0** | 连跑 2 次均 `15 pass / 0 fail / 43 expect`；`chat-runtime-*` 1967 → 1967 |
| Host Service 121 回归单轮临时目录增量 | **0** | 基线实测新增 3 个（已修复）；修复后 `121 pass / 0 fail / 403 expect`；新增目录 **0** |
| ConPTY 连续重跑 | **3 × 6/6 PASS** | 中文工作区路径 + 中文 `%TEMP%` 下连跑 3 次全部 exit 0；`yc-pty-*` 增量 0 |
| 类型检查 | 全部通过 | `yanhuo-coder`、`packages/chat-runtime`、`packages/host-service` 的 `bun run typecheck` 均 exit 0（修复后） |
| 文档计数修正 | **3 处已修正并实测复核** | `runtime-manifest.json` 29,524 B、`SHA256SUMS.txt` 149 项、`agent-templates/` 49 个文件 |
| 历史遗留临时目录（仅报告，未删除） | `yc-*` **14,017**、`chat-runtime-*` **1,967**、`host-service-test-*` **1,673** | 与审计基线一致，未批量清理 |

说明：本轮基线复现时由我自己的测试运行产生的目录（227 个 `yc-*` + 3 个 Host 基线目录）已按**精确名称**清理（名称取自本轮运行前后快照差集），历史遗留目录数量未发生变化。

## 2. 修改文件

### 2.1 `yanhuo-coder`（测试夹具 / 脚本）

- 新增 `tests/helpers/tempDirs.ts`：进程内跟踪 `makeTempDir()` 创建的目录，`registerTempDirCleanup()` 在所属测试文件结束时按跟踪集合删除（不枚举、不按前缀匹配）；`EBUSY/EPERM/ENOTEMPTY/EACCES` 最多重试 12 次（退避 25–200ms），并保留 `process.on("exit")` 兜底；清理对象仅限本进程通过 `makeTempDir()` 明确创建并登记的目录。
- `tests/helpers/mockAcpAgent.ts`：仅在未提供 `YANHUO_TEST_HOME` 时自建 `yc-acp-home-*`，并在进程退出时清理该目录。
- 23 个测试文件统一接入受跟踪临时目录与 `registerTempDirCleanup()`（`afterAll`）：
  - `tests/unit/`：`core.test.ts`（顺带把 11 处内联 `fs.mkdtempSync(... "yc-work-*")` 改为 `tempDir(...)`）、`sessions.test.ts`、`cli.test.ts`、`permissions.test.ts`、`permissions-hardening.test.ts`、`persistence-hardening.test.ts`、`context.test.ts`、`core-hardening.test.ts`、`tools.test.ts`、`subagents.test.ts`、`cli-tui.test.ts`
  - `tests/integration/`：`runtime.test.ts`、`cli.test.ts`、`acp-runtime.test.ts`、`acp-server.test.ts`、`acp-binary.test.ts`、`acp-model-consistency.test.ts`、`acp-real-client.test.ts`、`context-recovery.test.ts`、`real-model-acceptance.test.ts`、`subagents-mcp-skills.test.ts`
  - `tests/stress/context-stress.ts`
- `scripts/windows-pty-acceptance.py`：
  - `wait_for` 默认等待 5.0s → **15.0s**；所有显式 `wait_for` 超时（4/5/6/8/10s）统一放宽到 **15s**；`wait_exit` 默认 4.0s → **15.0s**；所有断言保持原样，未放宽。
  - `cleanup_scratch` 改为最多 30 次 × 0.2s 重试删除，仍失败才告警；`spawn_cli` 在 spawn 失败时清理自建 scratch；`terminate()` 等待进程退出，超时则 `taskkill /F /T /PID`（非 Windows 用 SIGKILL）并关闭 pty，避免句柄占用导致目录残留。

### 2.2 `paradev-build`（独立仓库，测试夹具）

- `packages/chat-runtime/src/testing/testRuntime/testRuntime.ts`：
  - 新增并导出 `removeTestDataDir(dataDir)`：仅删除调用方传入、由 `mkdtempSync` 在本进程创建的目录；`dispose()` 先等待原 `dispose()` 关闭 SQLite（`db.$client.close()`）**之后**再删除 `dataDir`，`EBUSY/EPERM/ENOTEMPTY/EACCES` 异步退避重试最多 20 次。
  - `createTestRuntime()` 包装 `dispose()` 为幂等（重复调用复用同一 Promise），避免重复关闭 DB，并在 finally 中清理 `dataDir`。
- `packages/chat-runtime/src/testing/testRuntime/index.ts`：导出 `removeTestDataDir`。
- `packages/chat-runtime/src/commands/commands/commandsRecovery.test.ts`：2 处直接 `mkdtempSync(join(tmpdir(), "chat-runtime-"))`（`quitWithQueue` 与 “a continue that was still waiting at a quit”）登记到 `directDataDirs`，在 `close()`/用例结束时删除，并增加 `afterAll` 兜底（用例中途失败也不会残留）。
- `packages/host-service/src/chat-v3/acpLaunch.test.ts`：修复 “keeps the original path off Windows or when no installed fallback exists” 中内联 `fixture()` 未清理的 1 个 `acp-launch-runtime-*`；其余 `rmSync` 加 `maxRetries: 10, retryDelay: 50`。
- `packages/host-service/src/trpc/router/agents/agents.test.ts`：“refuses a fork of a session the harness no longer has” 中 `fork-preflight-*` 与 `fork-worktree-*` 改为 `try/finally` 精确删除，并加 `maxRetries: 10, retryDelay: 50`。
- `packages/host-service/test/helpers/createTestHost.ts`、`test/helpers/git-fixture.ts`：`host-service-test-db-*` / `host-service-test-repo-*` 的 `rmSync` 增加 `maxRetries: 10, retryDelay: 50`（历史 `host-service-test-*` 泄漏类别在夹具层的健壮性加固；121 回归未使用这两个夹具，增量仍为 0）。

### 2.3 文档

- `docs/yanhuo-build-runtime-audit.md`：
  - §4.2 `runtime-manifest.json` 大小 29,565 → **29,524**
  - §4.4 `SHA256SUMS.txt` 项数 150 → **149**
- `docs/yanhuo-linux-real-test-report-20261219.md`：
  - §1.3 `agent-templates/` 36 个文件 → **49 个文件**
- 新增本证据文档 `docs/yanhuo-test-hygiene-conpty-recheck-20261219.md`。

> 工作区说明：外层仓库 worktree 基点 `8ddb2849` 不包含 `paradev-build/`（`.gitignore` 忽略的独立仓库）、`yanhuo-coder/`（未跟踪目录）以及两份未跟踪的审计文档，因此上述文件在原地主工作区修改；worktree 内仅新增本证据文档与原始日志（`docs/evidence-test-hygiene-20261219/`）。

## 3. 复跑命令与结果

### 3.1 CLI 全量（`yanhuo-coder`，406 项）

```powershell
cd <repo>\yanhuo-coder
$env:PATH = "C:\Users\华为\AppData\Local\Programs\Git\usr\bin;" + $env:PATH
$env:TERM = "dumb"; $env:YANHUO_REQUIRE_REAL_ACP_CLIENT = "1"
$env:YANHUO_ACP_BINARY = "<repo>\yanhuo-coder\dist-candidate-20261219\windows-x64\yanhuo.exe"
$env:YANHUO_BINARY_DIST_DIR = "dist-candidate-20261219"
bun test --timeout 30000
```

- 修复前基线：`406 pass / 0 fail / 3707 expect / 28 files`（150.39s）；运行前后 `%TEMP%` 目录对比新增 **227** 个，全部为 `yc-*`（`cli-baseline.log`）。
- 修复后（默认 `%TEMP%`）：`406 pass / 0 fail / 3707 expect / 28 files`（148.12s）；新增仅 2 个且均为其他 Agent 并发 `go test` 产物（`go-*`、`TestLevel5RealLinuxHostSharedSession753905072`），**CLI 新增 `yc-*` = 0**（`cli-fixed.log`）。
- 修复后（独立空 TEMP `C:\Users\Public\agent6-cli-temp-20261219`，排除并发噪声）：`406 pass / 0 fail / 3707 expect`（145.22s），运行后该目录条目数 **`DEDICATED_TEMP_ENTRIES=0`**（`cli-fixed-isolated-temp.log`）。
- `bun run typecheck`：exit 0。

### 3.2 chat-runtime `commandsRecovery`（15 项）

```powershell
cd <repo>\paradev-build\packages\chat-runtime
bun run typecheck
bun test src/commands/commands/commandsRecovery.test.ts
```

- `bun run typecheck`：exit 0。
- 连续两次运行：`15 pass / 0 fail / 43 expect`（15.43s、15.20s）；`chat-runtime-*` 均 1967 → 1967（**增量 0**）（`chat-recovery-1.log`、`chat-recovery-2.log`）。

### 3.3 Host Service 121 回归（6 个文件）

```powershell
cd <repo>\paradev-build\packages\host-service
bun run typecheck
$env:PATH = "C:\Users\华为\AppData\Local\Programs\Git\usr\bin;" + $env:PATH
bun test src/chat-v3/acpLaunch.test.ts src/chat-v3/yanhuoCoderEngine.test.ts `
  src/chat-v3/yanhuoCoderOwnership.test.ts src/chat-v3/yanhuoTwoHostBoundary.test.ts `
  src/chat-v3/yanhuoLevel4DesktopTakeover.test.ts src/trpc/router/agents/agents.test.ts
```

- 修复前基线：`121 pass / 0 fail / 403 expect / 6 files`（48.98s）；新增 **3** 个：`acp-launch-runtime-y9W6TG`、`fork-preflight-XIbMmR`、`fork-worktree-Q1Gcp7`（`host-baseline.log`）。实测 121 回归并未产生 `host-service-test-*`（该前缀为历史其他 Host 测试夹具遗留，约 1,673 个，仅报告未删除）。
- 修复后：`bun run typecheck` exit 0；`121 pass / 0 fail / 403 expect / 6 files`（44.29s）；运行前后 `%TEMP%` 全量快照对比 **新增 0**（`host-fixed.log`）。

### 3.4 Windows ConPTY（6 场景 × 连续 3 轮）

```powershell
cd <repo>\yanhuo-coder
.venv-pty\Scripts\python.exe scripts\windows-pty-acceptance.py `
  --binary dist-candidate-20261219\windows-x64\yanhuo.exe --json-out <out>.json
```

在中文工作区路径（`D:\我下载的...\yanhuo remote\yanhuo-coder`）与中文 `%TEMP%`（`C:\Users\华为\AppData\Local\Temp`）下连续 3 轮：

| 轮次 | 结果 | 总耗时 | 场景 6 子进程 | `yc-pty-*` 新增 | 日志 |
| --- | --- | --- | --- | --- | --- |
| 1 | `6/6 PASS`，exit 0 | 9.64s | `child_pid=26964`, `orphan_alive=false` | 0 | `conpty-run1.log` / `.json` |
| 2 | `6/6 PASS`，exit 0 | 8.47s | `child_pid=32628`, `orphan_alive=false` | 0 | `conpty-run2.log` / `.json` |
| 3 | `6/6 PASS`，exit 0 | 8.81s | `child_pid=35680`, `orphan_alive=false` | 0 | `conpty-run3.log` / `.json` |

断言（中文半行 Ctrl+C、`/model` 箭头/Esc、Ctrl+D、多行取消、权限取消未写入、流式取消、长命令无孤儿进程、终端恢复、模型请求数 = 0）全部保持原样。

## 4. 文档计数核对证据

| 项目 | 文档旧值 | 实测 | 核实方式 |
| --- | --- | --- | --- |
| `apps\desktop\dist\resources\remote-host\runtime-manifest.json` 大小 | 29,565 | **29,524 B** | `(Get-Item ...).Length` = 29524；SHA-256 = `96f774ccf4226002081afa8a4331cc623d9ef9ba45565ef57ebcefc9b353db23`（与文档一致） |
| `paradev-build\.yanhuo-build\yanhuo-linux-stage-20261219\SHA256SUMS.txt` 项数 | 150 | **149** | 按换行切分非空行计数 = 149；文件大小 17,599 B；SHA-256 = `38c86a66478166ad36d14b93788febbd768f5b00207d7116f62a73908c5f72e2`（文档前缀一致） |
| stage 内 `host-runtime/agent-templates/` 文件数 | 36 | **49** | 递归文件计数 = 49；`stage-manifest.json` 中 `agentTemplates.files=49`、`sha256=d715a768093470c44591d794e7358452d9b8a26c01b85ef8e8e160fa698a6fb6`（与报告一致） |

## 5. 历史遗留临时目录统计（`%TEMP%` = `C:\Users\华为\AppData\Local\Temp`，未删除）

| 前缀 | 数量 |
| --- | --- |
| `yc-*` | 14,017 |
| `chat-runtime-*` | 1,967 |
| `host-service-test-*` | 1,673 |
| `acp-launch-runtime-*` | 34 |
| `fork-preflight-*` | 36 |
| `fork-worktree-*` | 36 |
| `yc-pty-acceptance-*`（旧残留） | 17 |

本轮基线复现时自己产生的 230 个目录（227 个 `yc-*` + `acp-launch-runtime-y9W6TG`、`fork-preflight-XIbMmR`、`fork-worktree-Q1Gcp7`）已按精确名称删除，未触碰任何其他历史目录。

## 6. 证据文件

- 原始日志：`docs/evidence-test-hygiene-20261219/`（CLI 基线/修复/独立 TEMP、chat-runtime 两次、Host 基线/修复、ConPTY 3 轮日志与 JSON）
- 文档修正：`docs/yanhuo-build-runtime-audit.md`、`docs/yanhuo-linux-real-test-report-20261219.md`
