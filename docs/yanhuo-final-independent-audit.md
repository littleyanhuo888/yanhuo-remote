# Yanhuo Remote 最终独立质量验收报告（子 Agent 5）

- 验收时间：2026-12-19 20:46 – 21:xx（Asia/Shanghai），最后一次复验时间见各节标注。
- 验收角色：独立质量验收与工程收尾（不采信其他 Agent 的成功报告，全部以独立命令、文件哈希、进程与测试输出为准）。
- 状态标记约定：
  - **已验证**：本轮由本 Agent 亲跑命令/独立读取文件或进程确认。
  - **部分验证**：核心逻辑已由本 Agent 独立实测，但真实跨机/桌面/部署链路尚待其他 Agent 交付。
  - **尚待复验**：依赖其他 Agent 本轮尚在生成的产物或环境，本轮只记录现状与复验方法。
  - **问题**：已发现并可复现的缺陷或风险，附复现步骤与建议责任方。

## 0. 结论摘要

1. **5 处已知 TypeScript 类型错误已全部按当前真实接口修复**，未删除/跳过测试、未放宽断言、未关闭类型检查、未使用 `any`/`ts-ignore`。修复后 Host Service / Chat Runtime / Desktop / 独立 CLI 四个 typecheck 均为退出码 0。
2. **12 项检查全部通过（截至 2026-12-19 21:52 的复验）**：含 121/121 Host 回归、224/224 ACP Adapter、74/74 桌面核心、406/406 CLI、6/6 Windows ConPTY、`check:i18n`、候选 CLI 与 Host runtime manifest 一致性；桌面 typecheck 在最终脚本改动后再次通过（r4，exit 0）；构建一致性测试 `copy-remote-host-service.test.ts` 10/10 复跑通过。Agent 1 在本轮中途引入的一处相对导入路径错误（导致桌面 typecheck 和 `remote-ide-connector.test.ts` 失败）已由 Agent 1 于 21:02:28 修复，本 Agent 复跑通过。
3. **子 Agent 1/2 的交付已由本 Agent 独立核验（详见 §3.2、§4、§5）**：
   - Electron 测试版（`apps/desktop/.cache/yanhuo-electron-test-20261219/release/win-unpacked/YanhuoRemote.exe`）存在且可启动（独立启动后主窗口标题「烟火Remote」，无 `resources/app`，`app.asar` 148,203,799 B = 148 MB > 50 MB；`YanhuoRemote.exe` SHA-256 `b03997d0…` 与清单一致）；打包内 remote-host 144 个文件与当前 `apps/desktop/dist/resources/remote-host` 逐字节一致，`runtime-manifest.json` SHA-256 = `96f774cc…`；`check-remote-host-runtime.ts --dir <win-unpacked>/resources/resources/remote-host --repo --linux` → OK（exit 0）。
   - Linux 运行包（`paradev-build/.yanhuo-build/yanhuo-linux-stage-20261219/`，`SHA256SUMS.txt` 149 项全部校验通过，tarball `63df780c…` 44,144,865 B，196 项、无 `node_modules`/`.node`/`.exe`）与运行中的 Linux 测试机文件逐字节一致：本 Agent 通过 SSH 独立计算远端 `host-service.js`=`24e9a670…`、`host-worker.js`=`d22c2bbf…`、`pty-daemon.js`=`f4be1725…`、`bin/yanhuo`=`6b6aa917…`；远端进程（host pid 1137897 / pty-daemon pid 1137934 / mock pid 1137987）与仅回环监听 `127.0.0.1:14879`、`127.0.0.1:33679` 已核对；`HOST_CLIENT_ID=linux-l4-dev-01`；`@lydell/node-pty-linux-x64/prebuilds/linux-x64/pty.node` 与 `better-sqlite3/prebuilds/linux-x64.node` 存在。
   - 本机 `127.0.0.1:14879` SSH 隧道进程（pid 8564）监听正常；经隧道探测：未授权/错误 token 访问 `agents.yanhuoCoderEngineGet`、`chat-v3/trpc/listSessions` 均 401；带 PSK 的 `health.check` 200（`pid=1137897, version=2.0.12`）与 `agents.yanhuoCoderEngineGet` 200（`mode=cli, resolvedCliPath=/tmp/yanhuo-level3-linux/bin/yanhuo, platform=linux, machineId=linux-l4-dev-01`）。远端只读执行 `level3-linux-preflight.sh check` → `Check PASSED`。
   - 子 Agent 2 三份 JSON：Level 3 **46/46 PASS**、真实 PTY **8/8 PASS**、P1-2 负向自测 **8/8 PASS**；本 Agent 核对了 JSON 字段、哈希、mock 诱饵 0/目标 42、E-POS/E-NEG-1/D1/D2/F1-F8 等关键断言与实时远端状态一致。
4. **红线核验**：同工作区真实恢复、跨工作区拒绝且零替代会话、云端失败不回退本机（桌面逻辑/组件级）、回环模型零污染、审批拒绝/允许各执行一次、断线后任务继续、真实 Linux 交互 PTY 8/8、ConPTY 与审批取消无孤儿进程，均有本轮独立命令、实时 SSH 核对和/或 Linux 原始 JSON 证据支撑。**真实 Electron 桌面经真实连接接管真实 Linux（Level 4，子 Agent 3）与 Bot 接管（Level 5，子 Agent 4）截至本报告完成时仍在进行/尚未交付文档，当前不能判 PASS，列为「尚待复验」。**
5. **未解决/待处理问题**：
   - **临时文件泄漏（测试卫生，FAIL/PARTIAL）**：CLI 全量测试、chat-runtime 测试、host-service 测试在 `%TEMP%` 留下大量目录；本 Agent 已清理本轮自己运行产生的目录（232 + 60 + 5 个及中断残留 468 个、失败 ConPTY scratch 1 个），但代码层面的清理缺失仍在，历史遗留 `yc-*` 约 1.4 万个，需对应负责方修复（详见 §6.2）。
   - **ConPTY 脚本冷启动等待 5s 过紧（低）**：首次冷启动因启动耗时略超 5s 等待超时失败（空 transcript），重跑 6/6 通过（详见 §6.3）。
   - **正式安装版仍携带旧 Host（按红线未动）**：`%LOCALAPPDATA%\Programs\YanhuoRemote\...\host-service.js` 仍为旧哈希 `1f667f6f…`（无 `yanhuoCoderEngineProbe`/`strictResume`）；`dist`、新测试版与 Linux 运行包均已更新为 `24e9a670…`。另有陈旧缓存 `apps/desktop/release/latest/win-unpacked/.../host-service.js` 仍为旧 `1f667f6f…`（12-18 遗留，非本轮交付路径），发布流程需避免误用/清理（详见 §6.4、§6.8）。
   - **文档小误差**：Agent 1 文档中 `runtime-manifest.json` 大小写为 29,565（实测/打包均为 29,524 B，哈希一致）、`SHA256SUMS.txt` 写 150 项（实测 149 项）；Agent 2 报告写 `agent-templates` 36 个文件（实测 stage 内 49 个，目录摘要一致）。均不影响产物正确性（详见 §6.7）。
   - **Electron 打包并发冲突已解决**：本轮早期（21:11）Agent 1 的共享 `dist` 打包因与 Agent 3 的 `electron-vite dev` 并发而失败；Agent 1 改为隔离构建输出（`build-isolated-test-edition.ts`）后已产出并复验通过（详见 §6.5）。
   - **Linux 运行包不含 `node_modules`**：tarball 仅含 `package.json` 依赖声明，由目标机 `npm install --omit=dev` 获取 Linux 原生依赖；共享 Linux 测试机上已安装并验证（`node-pty-linux-x64`、`better-sqlite3` linux-x64 预编译就位、PTY 8/8 PASS），若部署到无网络的新目标机则需提前准备依赖（详见 §3.2、§4 #12）。

## 1. 工作区、基线与协作说明

| 项目 | 事实 |
| --- | --- |
| 本任务工作树 | `…\yanhuo remote\.worktrees\t-54a4d6be`，分支 `task/t-54a4d6be`，基线 `8ddb2849` |
| 主工作区 | `…\yanhuo remote`，分支 `fix/kimi-k3.1-pro-audit-20261219`，HEAD `8ddb2849`；开工时 51 项未提交改动（前轮遗留） |
| `paradev-build/` 与 `yanhuo-coder/` | 被根仓库 `.gitignore` 忽略 / 独立目录，**只存在于主工作区**，本任务工作树不含它们。5 个待修测试夹具及全部 12 项检查均在主工作区当前代码上执行（所有 Agent 共享同一份） |
| 本报告与日志 | 报告位于本工作树 `docs/yanhuo-final-independent-audit.md`；原始日志位于本工作树 `.audit-tmp/`（未跟踪，仅作本次证据） |
| 并发修改说明 | 验收期间其他 Agent 正在同一主工作区构建（观察到 20:55、21:04 重新构建 `packages/host-service/dist`、`apps/desktop/dist/resources/remote-host`，21:04–21:08 运行 electron-vite/electron-builder，21:07 起出现对 Linux 的 ssh 进程）。因此本报告对关键项给出复验时间；若之后主工作区再变更，需要复跑相应命令 |
| 硬约束遵守 | 未执行 git commit/push/reset；未安装或覆盖正式客户端；未调用真实付费模型；未改他人负责的业务文件；测试未访问公网模型（仅本机回环 mock） |

## 2. 5 处已知 TypeScript 类型错误修复证据

修复前后对比（均只改测试夹具，不改业务逻辑与断言）：

| # | 文件与行 | 修复前错误（真实输出） | 根因 | 修复方式 | 验证结果 |
| --- | --- | --- | --- | --- | --- |
| 1 | `paradev-build/packages/chat-runtime/src/commands/commands/commandsRecovery.test.ts:504` | `TS2554: Expected 1 arguments, but got 0.` | 当前 `HarnessRegistry = Map<string, (options: HarnessFactoryOptions) => HarnessAdapter>`，`baseFactory()` 未传 `options` | 工厂改为 `(options): HarnessAdapter => { … return baseFactory(options); }` | Chat Runtime `bun run typecheck` 退出码 0；`bun test src/commands/commands/commandsRecovery.test.ts` **15 pass / 0 fail / 43 expect** |
| 2 | `apps/desktop/src/renderer/hooks/host-service/hostLiveQuery/hostLiveQuery.hook.test.tsx:77` | `TS2322: Type '{ … hostUrl: string \| null; }' is not assignable to type '{ … hostUrl: null; }'` | `renderHook` 的 `initialProps` 将 `offlineTarget.hostUrl` 推断为字面量 `null`，`rerender({ targets: [TARGET] })` 类型不兼容 | 从 `./hostLiveQuery` 导入 `HostLiveQueryTarget`；标注 `TARGET`、`offlineTarget` 类型；`renderHook` 回调参数显式标注 `{ targets: readonly HostLiveQueryTarget[] }` | Desktop `tsc --noEmit` 0 errors；该测试文件 **3 pass / 0 fail** |
| 3 | `apps/desktop/src/renderer/hooks/host-service/useDiffStats/useDiffStats.test.tsx:103` | `TS2739: Type 'Error' is missing the following properties from type 'TRPCClientError<…>': shape, data, meta` | tRPC link 的 `observer.error` 参数类型要求 `TRPCClientError` | 改为 `observer.error(TRPCClientError.from(new Error(\`unexpected tRPC call: ${op.path}\`)))`（与仓库既有测试一致），保留“非预期 tRPC 调用即报错”语义 | Desktop `tsc --noEmit` 0 errors；该测试文件 **3 pass / 0 fail** |
| 4 | `apps/desktop/src/renderer/hooks/host-service/useGitStatus/useGitStatus.test.tsx:92` | `TS2739`（同上） | 同上 | 同上 | Desktop `tsc --noEmit` 0 errors；该测试文件 **1 pass / 0 fail** |
| 5 | `apps/desktop/src/renderer/routes/_authenticated/_dashboard/workspace/$workspaceId/components/StoredChatTranscript/StoredChatTranscript.test.tsx:111` | `TS2739`（同上） | 同上 | 同上 | Desktop `tsc --noEmit` 0 errors；该测试文件 **1 pass / 0 fail** |

合规核对：

- 5 个文件均保留全部原有用例与断言（用例数未变：commandsRecovery 15；hostLiveQuery 3；useDiffStats 3；useGitStatus 1；StoredChatTranscript 1）。
- 未添加 `@ts-ignore` / `@ts-expect-error` / `any` / 关闭类型检查；未修改 `tsconfig*.json` 或 `package.json` 的类型检查脚本。
- 修复前主工作区这 5 个文件已带有前一轮对本轮无关的夹具改动（如 `hostReachable: true`、`electronTrpc.Provider` 等），本 Agent 仅做最小增量修复，未覆盖这些既有改动。

## 3. 12 项检查结果（独立执行）

以下除特别注明外，最新复验时间均为 2026-12-19 21:03–21:08（Asia/Shanghai），日志位于 `.audit-tmp/`。

| # | 检查项 | 执行命令 / 目录 | 结果 | 关键输出 / 备注 |
| --- | --- | --- | --- | --- |
| 1 | Host Service typecheck | `bun run typecheck`（`paradev-build/packages/host-service`） | **PASS**（exit 0） | `host-service-typecheck.log`，21:08 复跑 |
| 2 | Chat Runtime typecheck | `bun run typecheck`（`paradev-build/packages/chat-runtime`） | **PASS**（exit 0） | 修复前仅 `commandsRecovery.test.ts(504,13)` 1 处错误；修复后 0；`chat-runtime-recovery-recheck3.log` |
| 3 | Desktop typecheck | `bun run typecheck`（`paradev-build/apps/desktop`，含 pretypecheck `generate:icons` + `generate:routes` 后 `tsc --noEmit`） | **PASS**（exit 0；r4 复验 21:51） | 修复前 4 处已知错误；中途曾出现 Agent 1 新文件 `remote-host-runtime-manifest.ts` 的 TS2307（见 §6.1，已由 Agent 1 修复）；Agent 1 后续修改 `copy-remote-host-service.ts` 等后已 r4 复跑 exit 0；生成文件 `routeTree.gen.ts` / `file-icons/manifest.json` 运行后 `git status` 无差异 |
| 4 | 独立 CLI typecheck | `bun run typecheck`（`yanhuo-coder`） | **PASS**（exit 0） | `cli-typecheck.log`，21:08 复跑 |
| 5 | Host Service 相关全量回归 | `bun test src/chat-v3/acpLaunch.test.ts src/chat-v3/yanhuoCoderEngine.test.ts src/chat-v3/yanhuoCoderOwnership.test.ts src/chat-v3/yanhuoTwoHostBoundary.test.ts src/chat-v3/yanhuoLevel4DesktopTakeover.test.ts src/trpc/router/agents/agents.test.ts`（`packages/host-service`，PATH 含 Git `usr/bin`） | **PASS** | **121 pass / 0 fail / 403 expect**，6 文件，43.50s（`host-service-regression.log`，20:57 完成） |
| 6 | ACP Adapter 完整回归 | `bun test src/harness/acp/acpAdapter.test.ts`（`packages/chat-runtime`，PATH 前置 `C:\Users\华为\AppData\Local\Programs\Git\usr\bin`） | **PASS** | **224 pass / 0 fail / 549 expect**（`acp-adapter-test.log`，21:00）。未加 `sleep` 路径时 223/224（仅 `stops a pi background shell's process…` 失败），与独立复验记录一致；包含 `strictResume` 隔离与 Claude/Codex/Gemini 兼容回归 |
| 7 | Desktop 核心工作区测试 | `bun test` 8 个文件：`remote-ide-connector.test.ts`、`useTargetMachine.test.ts`、`environmentMachines.test.ts`、`environmentSwitch.utils.test.ts`、`environmentWorkspaceStore.test.ts`、`useEnvironmentHostProjects.utils.test.ts`、`YanhuoCoderEngineCard.test.tsx`、`isNonRetryableResumeError.test.ts`（`apps/desktop`） | **PASS** | **74 pass / 0 fail / 254 expect**，8 文件（r4 复跑 7.38s，`desktop-core-74-r4.log`，21:51）。首次运行 39 pass/1 fail/1 error（`remote-ide-connector.test.ts` 因 §6.1 模块导入错误无法加载），Agent 1 修复后复跑 74/74；Agent 1 后续脚本改动后 r4 仍 74/74。另 `scripts/copy-remote-host-service.test.ts` r2 复跑 **10 pass / 0 fail / 16 expect** |
| 8 | Go Bot 及远端路由测试 | `C:\Go\bin\go.exe test ./internal/control/... ./internal/runtime/... ./internal/store/... -count=1`（`yanhuo-remote-v2`，主工作区）；另在 Agent 4 worktree 独立复验 `go test ./internal/control/... -count=1 -v -timeout 150s` | **PASS** | 主工作区：`ok internal/control 42.601s`、`ok internal/runtime 30.016s`、`ok internal/store 3.831s`（`go-control-tests.log`）。**Agent 4 worktree（`task/t-ab7166d4`，尚未合入主工作区）**：**114 PASS / 0 FAIL / 6 SKIP**，19.035s（`go-control-agent4-verbose.log`），含全部 12 个 `TestLevel5*` 场景/幂等/重连/错误目标拒绝测试；6 个 SKIP 为既有的 real-SSH E2E（需 `YANHUO_E2E_SSH=1` / `YANHUO_BOT_SSH_E2E=1`，未设置）。**观察**：首次非 `-v` 运行静默挂起 >3.5 分钟无输出（已终止），复跑 19s 通过，偶发阻塞原因未定位，需 Agent 4 关注。**注意**：Agent 4 改动尚未合入主工作区，合并后需复跑 |
| 9 | 独立 CLI 全量测试 | `TERM=dumb`、`YANHUO_REQUIRE_REAL_ACP_CLIENT=1`、`YANHUO_ACP_BINARY=<dist-candidate-20261219/windows-x64/yanhuo.exe>`、`YANHUO_BINARY_DIST_DIR=dist-candidate-20261219`、PATH 含 Git `usr/bin`，`bun test --timeout 30000`（`yanhuo-coder`） | **PASS** | **406 pass / 0 fail / 3707 expect**，28 文件，152.12s（`cli-full-test.log`，21:02）。含真实 Paradev `AcpAdapter` 驱动 dev-ts 与候选 EXE |
| 10 | Windows ConPTY 测试 | `.venv-pty\Scripts\python.exe scripts\windows-pty-acceptance.py --binary <candidate exe>`（ASCII 目录 `C:\Users\Public\yc-audit-conpty`） | **PASS（重跑）** | **6/6 PASS**，24.26s；`child_pid=34208, orphan_alive=false`，permission 场景 `accidental_write=false`，input/eof/multiline `model_requests=0`（`conpty-ascii-2.log`）。首次冷启动运行因首屏提示超过脚本默认 5s 等待而失败（见 §6.3）；另注意脚本在中文工作区路径下直接运行同样表现为空输出超时，移至 ASCII 目录并在 ASCII `TEMP` 下运行通过 |
| 11 | i18n 严格检查 | `bun run check:i18n`（`paradev-build`） | **PASS** | exit 0；18 个 `SUPPORTED_LOCALES` × **8290 条，Missing = 0**；`lingui compile --strict` 18/18；`check-compiled-ids` 557 file builds（`i18n-check.log`，21:04）。运行前后 `git diff -- packages/i18n` 的 SHA-256 均为 `AB94B470…`，无污染 |
| 12 | 构建产物与 manifest 一致性 | 见下方 §3.1 | **PASS（已验证 Agent 1/2 交付；见 §3.2）** | 候选 CLI 三端、Host/Worker/PtyDaemon、桌面 `dist/resources/remote-host`、Electron 隔离测试版（`apps/desktop/.cache/yanhuo-electron-test-20261219`）与 Linux 运行包（`.yanhuo-build/yanhuo-linux-stage-20261219`）均与各自 manifest 一致；`copy-remote-host-service.test.ts` 10/10；tarball 149 项校验通过；远端运行中文件哈希一致。按红线未更新的正式安装目录（旧 `1f667f6f…`）与历史缓存见 §6.4、§6.8 |

### 3.1 第 12 项：构建产物与 manifest 一致性明细

**(a) 候选 CLI（已验证，21:08 复算）**

| 产物 | 大小 | 独立计算 SHA-256 | manifest 值 | 结论 |
| --- | --- | --- | --- | --- |
| `yanhuo-coder/dist-candidate-20261219/windows-x64/yanhuo.exe` | 96,820,224 | `26e1c83aaf788232aa34c82daaea68568ad710abbae4666f0496ad1e636040e6` | 同左 | 匹配 |
| `…/linux-x64/yanhuo` | 91,236,320 | `6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961` | 同左 | 匹配 |
| `…/linux-arm64/yanhuo` | 90,753,832 | `8912c80f37fb5e916ba44a77e99b26106adb869ec65e95e001d4cd1fc3b099d3` | 同左 | 匹配 |
| `…/bundle/yanhuo.mjs` | 787,984 | `6396265859430f11f97eda831fccbf84aeafb0f2f9bd1962bcdbbfc1aab4f6c9` | 三端 manifest 一致 | 匹配 |

- 直接调用 `computeSourceFingerprint(yanhuo-coder)` 复算得 `ac18182f0d8d20a7f0df06ece7c1ad09a8bfad9bce1a1bd62b68c8a89d13990d`，与三端 manifest `sourceHash` 一致；候选构建后仅 `tests/integration/acp-binary.test.ts`（不计入指纹）有改动。
- manifest `gitRevision=8ddb28491bfa`、`version=0.2.0`、`bunVersion=1.4.3` 与现场一致。

**(b) Host / Worker / PtyDaemon 与桌面资源（已验证，21:04 构建状态）**

| 文件 | 大小 | SHA-256 | 标记 | 结论 |
| --- | --- | --- | --- | --- |
| `packages/host-service/dist/host-service.js` 与 `apps/desktop/dist/resources/remote-host/host-service.js` | 7,282,234 | `24e9a670e3b7b93edd07cd498234408875e5c9695296d5acb65578d8a656f04e` | `yanhuoCoderEngineProbe=true`，`strictResume=true` | 两份一致，且与 Linux Level 3 报告记录一致 |
| `host-worker.js`（两处） | 751,111 | `d22c2bbf3039a51d7fe219551bb8f539243dd3b5aa0b334ee25b7f21cebb4196` | — | 一致 |
| `packages/pty-daemon/dist/pty-daemon.js` 与桌面资源 | 235,341 | `f4be1725ea3dcb31f4e0f671d7a70dad88a58a2e16b4f0ce147b92875505b199` | — | 一致 |

- `bun run scripts/check-remote-host-runtime.ts --repo`（`apps/desktop`）→ `OK: … matches its runtime manifest and the current build directory`（144 个文件（含 `runtime-manifest.json`）逐项校验，`runtime-manifest.json` 中 `hostService.sourceHash=fde41831…`，21:04/21:44 复验通过）。
- 本 Agent 独立复跑：`bun run scripts/check-remote-host-runtime.ts --dir dist/resources/remote-host --repo --linux` → `OK …; no Windows native artifacts`（exit 0）；`--dir dist/resources/remote-host --linux` → OK（exit 0）。负向：对正式安装目录运行同一检查 → `FAIL (…\Programs\YanhuoRemote\resources\resources\remote-host): remote host runtime manifest missing: …\runtime-manifest.json`（exit 1），说明完整性闸门能够拒绝旧版/无清单运行时（见 §6.4）。
- Agent 1 新增的构建一致性测试 `bun test scripts/copy-remote-host-service.test.ts`（`apps/desktop`）由本 Agent 独立运行：**10 pass / 0 fail / 16 expect**（`copy-remote-host-service-test.log`，2.60s），覆盖无 manifest 拒绝、bundle 被替换、旧源码构建、缺引擎/恢复标记、打包后哈希不一致、Linux 运行时混入 Windows 原生件、与当前构建目录不一致、依赖清单与桌面安装器一致、运行时目录无清单不信任。

**(c) 陈旧 Host Runtime（P0-1）（已验证开发产物；正式安装目录按红线仍为旧版）**

| 位置 | SHA-256 | 含 `yanhuoCoderEngineProbe` / `strictResume` | 结论 |
| --- | --- | --- | --- |
| `paradev-build/packages/host-service/dist/host-service.js` | `24e9a670…` | 是 / 是 | 已更新 |
| `paradev-build/apps/desktop/dist/resources/remote-host/host-service.js` | `24e9a670…` | 是 / 是 | 已更新（21:07 构建；`runtime-manifest.json` `96f774cc…`，21:42 重建后哈希不变） |
| `apps/desktop/.cache/yanhuo-electron-test-20261219/release/win-unpacked/resources/resources/remote-host/host-service.js` | `24e9a670…` | 是 / 是 | 已更新（与 dist 逐字节一致，144 文件全同） |
| `paradev-build/apps/desktop/.cache/yanhuo-electron-test-20261219/dist/resources/remote-host/host-service.js` | `24e9a670…` | 是 / 是 | 已更新 |
| `paradev-build/.yanhuo-build/yanhuo-linux-stage-20261219/host-runtime/host-service.js`（及远端运行中） | `24e9a670…` | 是 / 是 | 已更新，远端运行中文件经 SSH 独立复算一致 |
| `paradev-build/apps/desktop/release/latest/win-unpacked/resources/resources/remote-host/host-service.js` | `1f667f6f…`（2026-12-18 23:07） | 否 / 否 | **陈旧发布缓存（历史遗留，非本轮交付路径）**；见 §6.8 |
| `%LOCALAPPDATA%\Programs\YanhuoRemote\resources\resources\remote-host\host-service.js` | `1f667f6f8d34dbaccf6629419f8188f131e478f070ff80336d9760c8a35ca4ab`（2026-12-18 23:07） | 否 / 否 | **正式安装版仍为旧版；按红线本轮未覆盖，正式发布前必须更新** |

- 在 `paradev-build`（排除 `node_modules`）扫描全部 `host-service.js`：`dist`、`.cache/.../dist`、`.cache/.../release/win-unpacked`、Linux stage 均为 `24e9a670…`；仅 `apps/desktop/release/latest/win-unpacked`（旧发布缓存）与正式安装目录为 `1f667f6f…`；`apps/desktop/dist/main/host-service.js` 等为桌面内嵌版（不同用途，非远端 Host bundle）。
- 对正式安装目录运行 `check-remote-host-runtime.ts --dir …` → `FAIL: remote host runtime manifest missing`（exit 1）；对新测试版打包目录运行 `--dir <win-unpacked>/resources/resources/remote-host --repo --linux` → `OK`（exit 0）。

**(d) Electron 测试版与 Linux 运行包（已验证，2026-12-19 21:44–21:52）**

*Electron 测试版*（`paradev-build/apps/desktop/.cache/yanhuo-electron-test-20261219/`）：

| 项目 | 独立核验结果 |
| --- | --- |
| 可执行文件 | `release/win-unpacked/YanhuoRemote.exe`，246,024,192 B，SHA-256 `b03997d0e3e6e53af7f6dddbc4c524f483d30d759a5ce5e9389435728100392f`（与 Agent 1 文档一致），版本 2.0.12 |
| `resources/app.asar` | 148,203,799 B（≈148 MB > 50 MB），SHA-256 `6a9aeb7498c17ed0da4ee26c154d2c7bdf026f8f1f99bd2d5d9587b66299c400`；**不存在 `resources/app` 目录**（`Test-Path=False`） |
| `resources/resources/remote-host/` | host `24e9a670…`、worker `d22c2bbf…`、pty `f4be1725…`、`runtime-manifest.json` 29,524 B / `96f774ccf4226002081afa8a4331cc623d9ef9ba45565ef57ebcefc9b353db23`；与当前 `apps/desktop/dist/resources/remote-host` **144 个文件全等、内容差异 0** |
| `resources/resources/bin/` | `controld.exe`（19,978,752 B，`d37c0503…`）、`islo-acp.exe`、`islo-acp-linux-amd64`、`islo-acp-linux-arm64`、`superset.exe`（134,815,232 B）、`yanhuo-coder-acp.mjs`、`yanhuo-subagent-mcp.mjs` 均存在（各哈希与 `BUILD-MANIFEST.json` 一致） |
| 隔离构建清单 | `BUILD-MANIFEST.json`（3,424 B，SHA-256 `ac376b20…`）与 `SHA256SUMS.txt`（790,361 B，SHA-256 `c1538269…`）存在；隔离 `dist/main/{index,host-service,pty-daemon,terminal-host}.js` 哈希与文档一致 |
| 独立启动冒烟 | 在仅隔离 `APPDATA`（指向 `%TEMP%\yanhuo-audit-smoke-cdp\home`）、移除 `ELECTRON_RUN_AS_NODE` 后启动 `YanhuoRemote.exe`：进程存活，主窗口标题 **「烟火Remote」**；结束进程树后 `YanhuoRemote` 残留进程 0；正式客户端目录无改动。**备注 1**：我首次把 `LOCALAPPDATA`/`USERPROFILE`/`HOME` 也一并指向全新空目录时，主窗口标题曾为 “Error”（原因未深究，APPDATA-only 隔离与 Agent 3 预先创建子目录的 dev 隔离方式均可正常启动）；`--remote-debugging-port=9333` 未监听成功，故未做 CDP 内容级验证，渲染内容与交互由 Agent 3 真实桌面验收覆盖。**备注 2（透明披露）**：冒烟过程中有一次因 PowerShell 自动只读变量 `$home` 赋值失败，测试版短时（约 8 秒）以真实用户 profile 环境启动并随即结束进程树，导致 `%APPDATA%\YanhuoRemote` 缓存/日志与 `%USERPROFILE%\.paradev` 下 `app-state.json`、`local.db-shm`、既有 host 目录的日志/shm 时间戳更新；**未安装、未覆盖程序目录、未删除或改动任何既有会话/工作区/配置内容**，正式安装目录与既有 host DB 未被改写；后续冒烟均使用隔离目录并已清理 |

*Linux 运行包*（`paradev-build/.yanhuo-build/yanhuo-linux-stage-20261219/` 与 `.tgz`）：

| 项目 | 独立核验结果 |
| --- | --- |
| 目录与文件 | `bin/`、`host-runtime/`（含 `agent-templates/` 49 文件、`drizzle/`、`chat-migrations/`、`build-manifest.json`、`package.json`、`pty-daemon.js`）、`.yanhuo-stage-root.json`、`stage-manifest.json`、`SHA256SUMS.txt` |
| SHA-256SUMS | 149 条，逐项独立重算：**149 通过 / 0 失败**；`SHA256SUMS.txt` 自身 `38c86a66…`、`stage-manifest.json` `2685ea35…` |
| 关键哈希 | host `24e9a670…`、worker `d22c2bbf…`、pty `f4be1725…`、`bin/yanhuo` `6b6aa917…`（91,236,320 B）、`package.json` `1f153399…`、`build-manifest.json` `51289335…`；`stage-manifest.json` 中 `hostBuild.sourceHash=fde41831…`、`agentTemplates.files=49`、`agentTemplates.sha256=d715a768…`、`candidateCli.sha256=6b6aa917…` |
| tarball | `.yanhuo-build/yanhuo-linux-stage-20261219.tgz`：44,144,865 B，SHA-256 `63df780c47981f896d2f8ceaae9c78b5d509c0db65748c4f640b200037d56276`；`tar -tzf` 196 项；`node_modules`/`.node`/`.exe`/`.dll`/`.pdb`/`.so` 匹配 0 项 |
| 依赖声明 | `host-runtime/package.json` 8 项依赖：`@agentclientprotocol/claude-agent-acp@0.107.0`、`@agentclientprotocol/codex-acp@2.13.0`、`@lydell/node-pty@1.2.0-beta.18`、`@parcel/watcher@2.5.6`、`@xterm/headless@6.1.0-beta.313`、`better-sqlite3@13.2.0`、`node-pty@npm:@lydell/node-pty@1.2.0-beta.18`、`pi-acp@0.34.0`；tarball 本身不含 `node_modules`（禁止 Windows 原生件），由目标机 `npm install --omit=dev` 安装 |
| 远端一致性（SSH 独立复算） | 远端 `/tmp/yanhuo-level3-linux/host-runtime/` 三文件与 `bin/yanhuo` 哈希逐一等于上述值；远端运行进程 1137897（host-service）、1137934（pty-daemon）、1137987（mock，仅 127.0.0.1:33679）与监听 127.0.0.1:14879 已核对；`@lydell/node-pty-linux-x64/prebuilds/linux-x64/pty.node`、`better-sqlite3/prebuilds/linux-x64.node` 存在 |

### 3.2 其他 Agent 交付物独立核验（子 Agent 1/2）

| 交付物 | 状态 | 独立核验证据 |
| --- | --- | --- |
| `docs/yanhuo-build-runtime-audit.md`（Agent 1） | 已交付（32,842 B，21:43） | 本 Agent 逐节核对关键哈希/路径/命令声明，与独立计算结果一致；发现 2 处小误差（§6.7）与 1 处陈旧缓存（§6.8） |
| Electron 测试版（Agent 1） | 已交付并已验证到“可启动 + 资源/哈希一致” | 见 §3.1(d)；真实 UI 功能验收归 Agent 3 |
| `docs/yanhuo-linux-host-integration.md` + `docs/yanhuo-linux-real-test-report-20261219.md` + 3 份 JSON（Agent 2） | 已交付（21:25–21:28） | 本 Agent 独立读取 3 份 JSON 并核对字段：Level 3 `46/46 PASS`、PTY `8/8 PASS`、preflight 负向自测 `8/8 PASS`；E-POS（`yc-92427e19c004885d` 原样恢复，会话数 2→2，`modelReceivedHistoricalNonce=true`）、E-NEG-1（`rejected=true, sessionsDelta=0`）、D1/D2（`approvalsSeen=1`，`fileCreated=true`/`fileAbsent=true`）、C8（外部复核 `a92b5cd6…` 一致）、F1-F8（`ticks 3→16`，`taskContinuedWhileDisconnected=true`，取消后无存活）、PTY-01..08（含 pty-daemon `f4be1725…`、无泄漏进程）与 mock 隔离（目标 42 / 诱饵 0）均与报告一致 |
| 共享 Linux 联调环境（Agent 2） | 正在运行，已独立确认 | 本机隧道 pid 8564（`ssh -N -L 127.0.0.1:14879:127.0.0.1:14879 yanhuo001.boxd`）；经隧道 401/200 鉴权探测、`health.check` 与 `agents.yanhuoCoderEngineGet` 返回；远端只读 `level3-linux-preflight.sh check` 输出 `Check PASSED`（根标识、PID 身份、仅回环监听、鉴权、pty-daemon、mock、runtime/stage manifest 全部通过）。附注：`health.check` 实际为公开健康端点（无凭据返回 200，仅 status/pid/version），其余接口未授权/错误 token 均 401；这与 Agent 2 详细报告 §5 一致（集成文档第 45 行措辞略含混，以报告为准，无安全问题） |
| `level3-linux-stage.ts --out-dir` 防护 / `level3-linux-preflight.sh` 防护（Agent 2） | 已交付并有自测 | 代码核对：`assertSafeStageOutDir` 限制命名、拒绝根/仓库/家目录/符号链接、非空无归属标识目录拒绝；preflight `selftest` 8/8（T1–T8：非空无归属拒绝、哨兵保留、符号链接拒绝、归属目录清理、无关 PID/PID 复用拒绝、危险根路径拒绝、根标识不匹配拒绝） |

## 4. 独立交叉核验（红线问题）

| # | 核验项 | 结论 | 独立证据（本轮实测 / 文件核对） | 未覆盖 / 待复验 |
| --- | --- | --- | --- | --- |
| 1 | 同工作区恢复是否真实恢复 | **已验证（Windows 双 Host 独立脚本 + 子 Agent 2 真实 Linux 报告独立核对）** | 本 Agent 独立运行 `level3-linux-host-acceptance.mjs`（候选 EXE + 清单）**13/13 checks ok=true**：`originalHarnessSessionId = resumedHarnessSessionId = yc-0287ebc97d708be5`，`sessionCountBefore/After = 1/1`，模型收到重启前秘密 `HIST_b06f6c03915b80b8`（`priorToolMessages=6`），`modelBefore/After = mock-model-v3`、`effort high→high`。子 Agent 2 真实 Linux 报告 `yanhuo-linux-level3-report-20261219.json`：`E-POS-GENUINE-RESUME` 原/恢复 ID 均为 `yc-92427e19c004885d`，`modelReceivedHistoricalNonce=true`，会话数 2→2，`defaultEngineDuringResume=builtin`，运行中 host-service `24e9a670…`/CLI `6b6aa917…`（本 Agent 已 SSH 复算远端文件哈希与运行进程身份一致） | 真实 Linux 的恢复流程本身由子 Agent 2 在实机执行并产出 JSON（本 Agent 核对了 JSON、实时远端进程/哈希/鉴权，但未在共享环境上重跑会改变状态的恢复场景）；真实桌面切换与恢复待 Agent 3 |
| 2 | 不同工作区是否意外加载历史 / 是否创建替代会话 | **已验证** | 独立脚本 `experiment_cross_workspace_resume_refused_without_replacement_session`：请求 `yc-0287ebc9…` 在 `ws-level3-b` 恢复 → `crossWsFinalStatus=dead`、`crossWsReturnedHarnessId=null`、`sessionCountBefore/After=1/1`、`ownershipUnchanged=true`，错误明确提示属于 `ws-level3-a` 且“no silent replacement session is created”。Linux JSON `E-NEG-1-CROSS-WORKSPACE`：`rejected=true`、`sessionsDelta=0`、错误提示同样明确 | 真实桌面切换工作区（UI 层）待 Agent 3 |
| 3 | 云端失败是否回退本机 | **部分验证（逻辑/组件/自动化层已验证；真实跨机 UI 待 Agent 3）** | 74/74 桌面核心测试包含：`useTargetMachine` 的 “never silently falls back to local host when selected remote machine is offline or missing”；`YanhuoCoderEngineCard` 的 “shows unreachable error when remote machine is offline and NEVER falls back to local host”；`environmentMachines` 的 “a missing connector selection stays unavailable instead of falling back”“represents a missing selected machine as offline instead of falling back”；`remote-ide-connector.test.ts` 全部通过。Host 121 回归含 `resolveAcpLaunch` “no silent fallback when CLI mode is active…” | 真实 Electron 选择云端机器后断网/云端离线不回退的本机 UI 实测（Agent 3 交付） |
| 4 | 模型配置是否发生污染 | **已验证（回环 mock 环境）** | 独立脚本在故意注入诱饵 env（`YANHUO_CODER_PROVIDERS`/`YANHUO_MODEL_PROXY_PROVIDERS`/`OPENAI_*`/`ANTHROPIC_*` 等）下：`decoy_model_zero_requests_under_polluted_env` → `targetMockRequests=7, decoyRequests=0`；恢复前后模型/推理强度记录未变。Linux JSON：`targetMockRequestCount=42, decoyMockRequestCount=0`。Host 121 回归中 `yanhuoTwoHostBoundary` 含污染环境诱饵 0 请求 | 真实供应商配置未用（按红线禁止真实付费模型） |
| 5 | 测试是否访问真实模型 | **已验证（静态扫描 + 运行证据）** | 对 `paradev-build` 内全部本轮改动/新增的测试与脚本扫描外部 URL：仅出现 `relay.example(.com)`、`cloud.test`、`*.example.com`、`http://127.0.0.1` 等测试占位；无真实模型域名/Key。验收脚本在推理前执行 provider 隔离校验（独立运行中 `pre_inference_provider_gate_passed=true`）；CLI 全量测试与 Host 回归均使用本机回环 mock（`startMockModelServer`/`MockModelServer`），CLI 测试日志中无外部请求报错。运行环境仅存在无关的 `SAND_OPENROUTER_MODEL` 变量，未被测试使用 | 无 |
| 6 | 文件修改实际发生在哪台机器 | **部分验证（Linux 实机产物/写入证据已核对；真实桌面 UI 双工程待 Agent 3）** | 独立脚本在隔离临时工作区（模拟远端）验证：审批拒绝 → 目标文件不存在（`approval_deny_blocks_write`）；审批允许 → 写入工作区标记（`approval_allow_writes_workspace_marker`）。子 Agent 2 真实 Linux JSON：`D1-APPROVAL-WRITE-ALLOW` `fileCreated=true`、`D2` `fileAbsent=true`、`C8-EXTERNAL-CROSS-CHECK` 经 Host 外独立 Linux 命令核对 `external-verify-marker.txt` SHA-256 一致（`a92b5cd6e379f442ceae8b189ee8570f03f229219428d2aad7bbd346975ee9ca`）、`C6` `uname=Linux/pwdMatched/hostnameMatched`。Host 121 回归的 `yanhuoLevel4DesktopTakeover` 用两个独立 Host + 候选 EXE 验证本地/远端隔离；子 Agent 3 正在收集 `remote-readbacks.jsonl`（尚在进行） | 真实 “本机同名文件保持不变” 的桌面 UI + 真实 Linux 双工程实测待 Agent 3 交付 |
| 7 | 是否存在过期 Host Runtime | **已验证（除正式安装目录与历史发布缓存外，均已更新且远端独立核对一致）** | 见 §3.1(c)：`packages/host-service/dist`、`apps/desktop/dist/resources/remote-host`、隔离测试版 `dist` 与 `win-unpacked/resources/resources/remote-host`、Linux stage 及远端运行中文件均为 `24e9a670…` 且标记齐全；打包内 `runtime-manifest.json` = `96f774cc…` 且 144 个文件与 dist 全等，`check-remote-host-runtime --dir … --repo --linux` OK。`%LOCALAPPDATA%\Programs\YanhuoRemote\...\host-service.js` 仍为旧 `1f667f6f…`（按红线未覆盖，闸门拒绝）；陈旧缓存 `apps/desktop/release/latest/win-unpacked/...` 仍为旧 `1f667f6f…`（§6.8）。远端 `/tmp/yanhuo-level3-linux/host-runtime/host-service.js` 经 SSH 独立 `sha256sum` 复算 = `24e9a670…` | 正式发布/安装流程（§6.4）；陈旧发布缓存处理（§6.8）；真实桌面连接时资源解析由 Agent 3 验收 |
| 8 | 断线后任务是否真实持续 | **已验证（Linux 原始报告核对 + 本地自动化）** | Linux JSON `F1-F8-CLIENT-DISCONNECT-LIFECYCLE`：`ticksAtDisconnect=3` → 全部客户端断开 2s 后 `ticksAfter2sOffline=16`、`taskContinuedWhileDisconnected=true`，重连后 `reconnectedStatus=running`、`reconnectedEnvelopeCount=24`，主动取消后 `survivorsAfterExplicitCancel=[]`；`F-APPROVAL-ACROSS-DISCONNECT`：待审批跨断线保留并由重连客户端处理。Host 121 回归中 `yanhuoLevel4DesktopTakeover` 含断线不取消远端任务、新客户端重连恢复 | 本 Agent 未在真实 Linux 实时重跑；真实桌面关窗重开接管待 Agent 3 |
| 9 | 审批是否真实执行一次 | **已验证（脚本/报告层 + 代码核对 + 自动化）** | 独立脚本：拒绝审批后文件未写、允许审批后写入一次；Linux JSON `D1` `approvalsSeen=1, fileCreated=true`、`D2` `approvalsSeen=1, fileAbsent=true`、`D4-CANCEL-DURING-APPROVAL` 取消审批不误写；代码核对 `packages/chat-runtime/src/harness/acp/acpAdapter.ts:769-799`：`respondToApproval` 先从 `pendingApprovals` 取待审批项，不存在（已应答/重复投递）直接 `return`，应答后立刻 `delete` 再 `client.respond`，重复审批不会再次下发；`yanhuoLevel4DesktopTakeover.test.ts` 覆盖 DENY → ALLOW 往返与断线后仍待审批；ACP 224 回归含审批取消/表单/子代理审批用例全绿 | 桌面与 Bot 同时在线时“一方审批、另一方同步且不重复执行”的双端实机协调（Agent 3/4 交付，Level 5）；真实 Bot 通道本轮未验证 |
| 10 | 是否存在孤儿进程 | **已验证（测试与 Linux 实机范围）** | ConPTY 场景 6：取消长命令后 `child_pid=34208, orphan_alive=false`；Linux Level 3 JSON `D6` `survivorsBeforeHarnessCleanup=[]`、`D8` `aliveCount=0`、`F1-F8` `survivorsAfterExplicitCancel=[]`、`F-CONTRAST-CLI-SIGKILL` 三层进程自清理且 Host 仍健康；真实 PTY JSON `processCleanup: {stoppedOwnedPids:[1135851], leakedOwnedProcesses:[]}`，`PTY-05`/`PTY-08` 无孤儿；本 Agent 对打包测试版做启动冒烟后结束进程树，`YanhuoRemote` 残留 0、无指向测试版路径或真实 `.paradev` 的宿主进程残留；远端当前仅 1137897/1137934/1137987 三个预期进程 | 最终复验时再检查一次进程表（见 §7；Agent 3 的 dev Electron 进程尚在运行，不计入残留） |
| 11 | 是否存在临时文件泄漏 | **问题（FAIL/PARTIAL）** | 见 §6.2：测试套件系统性遗留 `%TEMP%` 目录。本 Agent 自己运行产生的 232 个 CLI/host 测试目录、60 个 chat-runtime 目录、5 个 host 测试目录、468 个中断残留、1 个失败 ConPTY scratch 已清理；但测试代码未清理的根因仍在，历史遗留约 `yc-*` 14,017 个、`chat-runtime-*` 1,967 个、`host-service-test-*` 1,673 个 | 需对应负责方修复测试清理逻辑并重跑验证 |
| 12 | 打包版是否包含实际需要的 Linux 依赖 | **已验证（共享 Linux 测试机已安装并运行 PTY 8/8；tarball 本身按设计不带 node_modules）** | stage/tarball 含 host/worker/pty-daemon、drizzle/chat-migrations、agent-templates（49 文件）、`build-manifest.json`、`package.json`（8 项依赖：`@lydell/node-pty@1.2.0-beta.18` 别名 `node-pty`、`better-sqlite3@13.2.0`、`@parcel/watcher@2.5.6`、`@xterm/headless@6.1.0-beta.313`、`@agentclientprotocol/claude-agent-acp@0.107.0`、`codex-acp@2.13.0`、`pi-acp@0.34.0`），`forbiddenLinuxArtifacts=[]`（196 项 tar 无 `node_modules`/`.node`/`.exe`/`.dll`）。**远端独立确认**：`/tmp/yanhuo-level3-linux/host-runtime/node_modules/@lydell/node-pty-linux-x64/prebuilds/linux-x64/pty.node`、`better-sqlite3/prebuilds/linux-x64.node` 存在；pty-daemon 进程运行中；子 Agent 2 PTY 验收 `8/8 PASS`（交互 shell、中文 UTF-8、snapshot/transcript、Ctrl+C 无孤儿、断线重连保持同一 shell、鉴权拒绝、killSession 无孤儿） | 依赖在目标机 `npm install --omit=dev` 时获取：新目标机若无法访问 npm 源需提前准备；Linux arm64 实机未测（NOT TESTED） |

## 5. 其他 Agent 交付物核对（截至 2026-12-19 21:55）

| Agent | 交付物（约定） | 当前状态 | 本 Agent 已核对 / 待复验 |
| --- | --- | --- | --- |
| 子 Agent 1（构建/发行包） | `docs/yanhuo-build-runtime-audit.md`、Electron 测试版、Linux Runtime 包、构建一致性测试 | **已交付**：文档（32,842 B，21:43）；Electron 测试版 `.cache/yanhuo-electron-test-20261219/release/win-unpacked`（21:38）；Linux 运行包 `.yanhuo-build/yanhuo-linux-stage-20261219/` + `.tgz`（21:17） | **已验证**：见 §3.1(d)、§3.2；文档中 2 处小误差（§6.7）与 1 处陈旧发布缓存（§6.8）；真实 Electron UI 行为由 Agent 3 验收 |
| 子 Agent 2（Linux 部署） | `docs/yanhuo-linux-host-integration.md`、`docs/yanhuo-linux-real-test-report-20261219.md`、3 份 JSON、启停/清理脚本、共享 Linux 环境 | **已交付**：文档（19,811 B / 18,371 B）与 3 份 JSON（21:25–21:28）；共享环境运行中（`127.0.0.1:14879`，machineId=`linux-l4-dev-01`） | **已验证**：JSON 46/46、8/8、8/8；本 Agent 经 SSH 独立复算远端哈希/进程/监听/原生依赖，经隧道独立 401/200 探测，远端只读 `preflight check` PASS；详细见 §3.2；报告称 `agent-templates` 36 文件与 stage 实测 49 有出入（§6.7）；Linux arm64 与真实付费模型未测（透明披露） |
| 子 Agent 3（桌面双工作区/Level 4） | `docs/yanhuo-level4-desktop-real.md`、截图与脱敏 JSON、工作区切换/断线恢复测试 | **进行中**：worktree `t-e8eb8439` 有 `tools/level4-desktop/`（CDP/launch/remote/mock 脚本）；隔离目录 `C:\Users\华为\AppData\Local\YanhuoLevel4Test` 已有截图 01–06、`remote-readbacks.jsonl`（21:51）、mock 模型 47891 与 dev Electron 进程；**文档未交付** | 尚待复验：真实 Electron UI 跨机 25 项、截图与脱敏 JSON、本地/云端同名文件隔离、断线重连、跨工作区拒绝、切回本机、离线禁回退；本 Agent 仅观察到其运行与证据文件增长，未采信任何成功声明 |
| 子 Agent 4（Bot/Level 5） | `docs/yanhuo-level5-bot-takeover.md`、Go 回归、双向接管证据 | **进行中**：worktree `t-ab7166d4` 修改 8 文件并新增 `host_session_takeover.go` / `host_session_takeover_test.go`（最后修改 21:06–21:14 左右）；**文档未交付、改动未合入主工作区** | 已做预合并独立验证：在该 worktree 运行 `go test ./internal/control/... -count=1 -v -timeout 150s` → 114 PASS / 0 FAIL / 6 SKIP（19.035s），含 12 个 `TestLevel5*` 测试（场景 A–F、跨工作区拒绝、attach 幂等、断线重连、HTTP 入口等）；这些测试使用隔离 fixture（fake-host/desktop actor 走 chat-v3 HTTP/WS），**真实 Bot 消息平台/真实通道尚未验证**（报告需明确标注）；合入主工作区后需复跑 |

## 6. 发现的问题与复现步骤

### 6.1 已修复：新模块相对导入路径错误（Agent 1，影响桌面 typecheck 与连接器测试）

- 现象（2026-12-19 20:58–21:02）：
  - `bun run typecheck`（`apps/desktop`）报 `src/main/lib/remote-host-runtime-manifest.ts(11,8): error TS2307: Cannot find module '../../../../packages/host-service/scripts/runtime-build-manifest'`，退出码 1。
  - 桌面 74 核心测试中 `remote-ide-connector.test.ts` 无法加载：`error: Cannot find module '../../../../packages/host-service/scripts/runtime-build-manifest' from '…/apps/desktop/src/main/lib/remote-host-runtime-manifest.ts'`，结果 39 pass / 1 fail / 1 error。
- 根因：文件位于 `apps/desktop/src/main/lib/`，到 `paradev-build/packages/…` 需要上溯 5 级；原导入写成 4 级 `../../../../packages/...`（解析到不存在的 `apps/packages/...`）。
- 复现：在 `apps/desktop` 执行 `bunx tsc --noEmit` 或 `bun test src/main/lib/remote-ide-connector.test.ts`。
- 处理：21:02:28 该文件被改为 `../../../../../packages/host-service/scripts/runtime-build-manifest`（Agent 1 自行修复）。本 Agent 复跑 `bun run typecheck`（exit 0）与 74 项测试（74/74 pass）确认关闭。

### 6.2 未解决：测试套件临时目录泄漏（测试卫生，需各测试负责方修复）

- 现象：多组测试每次运行都在 `%TEMP%`（本机 `C:\Users\华为\AppData\Local\Temp`）创建目录且不删除，长期累积。
- 本轮实测（均由本 Agent 运行产生并已清理，仅保留证据）：
  - CLI 全量测试（`yanhuo-coder`，`bun test --timeout 30000`）：一次运行新建 **232** 个目录（`yc-acp-*`、`yc-cli-*`、`yc-runtime-*`、`yc-sess-*`、`yc-tools-*`、`yc-work-*`、`yc-core-*`、`yc-context-*`、`yc-config-*` 等）。
  - `packages/chat-runtime` 的 `commandsRecovery.test.ts`：一次运行新建 **15** 个 `chat-runtime-*` 目录，其中 13 个来自共享 `src/testing/testRuntime/testRuntime.ts:38` 的 `createTestRuntime()`（每次调用 `mkdtempSync`，`dispose()` 不删除，SQLite 句柄在 Windows 上还会短暂 EBUSY），2 个来自该测试文件自身的 `mkdtempSync`（`commandsRecovery.test.ts:382、598`）。
  - Host Service 121 回归：新建 **5** 个（`yanhuo-level4-desktop`、`yanhuo-l4-setup-b.sh`、`acp-launch-runtime-*`、`fork-preflight-*`、`fork-worktree-*`）。
  - ConPTY 脚本失败时：新建 **1** 个 `yc-pty-acceptance-*`（`cleanup_scratch` 使用 `shutil.rmtree(..., ignore_errors=True)`，进程句柄未释放时静默失败）。
  - 历史遗留（清理本轮后仍在 `%TEMP%`）：`yc-*` 约 **14,017** 个、`chat-runtime-*` 约 **1,967** 个、`host-service-test-*` 约 **1,673** 个。
- 复现步骤（任选其一）：
  1. 记录 `Get-ChildItem $env:TEMP -Directory -Filter 'yc-*' | Measure-Object`；
  2. 在 `yanhuo-coder` 运行 `bun test tests/integration/sessions.test.ts`（或全量 `bun test --timeout 30000`）；
  3. 再次计数，可见大量新增 `yc-*` 目录。
  - chat-runtime：在 `paradev-build/packages/chat-runtime` 运行 `bun test src/commands/commands/commandsRecovery.test.ts`，对比运行前后 `chat-runtime-*` 数量，稳定新增 15 个。
- 本 Agent 的尝试与结论：曾在 `commandsRecovery.test.ts` 的两处 `dataDir` 上添加 `rmSync(dataDir, { recursive: true, force: true })`，但 5 个用例在 Windows 上因 SQLite 文件句柄未释放报 `EBUSY: resource busy or locked`，故已回退（保持测试 15/15 通过）。正确的修复应在关闭 DB（`$client.close()`）或测试结束时统一等待句柄释放后删除（带 `maxRetries/retryDelay`），或由各测试框架在 `afterAll` 中清理专用临时根目录；涉及 `testRuntime.ts`、CLI `tests/**`、host-service `test/**` 等**非本 Agent 所有权文件**。
- 建议责任方：CLI 测试维护方（`yanhuo-coder/tests/**`）、Chat Runtime 测试基础设施（`packages/chat-runtime/src/testing/testRuntime/testRuntime.ts`）、Host Service 测试（`yanhuo-level4-desktop` 等）、ConPTY 脚本（`scripts/windows-pty-acceptance.py` 的清理健壮性）。

### 6.3 未解决：Windows ConPTY 脚本冷启动/中文路径下的 5s 首屏等待过紧（低）

- 现象：首次运行 `scripts/windows-pty-acceptance.py --binary <candidate exe>` 在 `scenario_halfline_and_exit` 的 `pty.wait_for("yanhuo:")`（默认 `timeout=5.0`）失败：`AssertionError: timed out waiting for 'yanhuo:'; transcript tail:`（空 transcript），退出码 1。约 10 秒后立即重跑同一命令，6/6 通过（24.26s）。
- 本 Agent 独立诊断（`.audit-tmp/pty-diag.py`）：用 pywinpty 直接 spawn 候选 EXE，冷启动出现首屏提示约需 **4.6–5.2s**（观察两次分别为 5.18s、4.62s），与脚本 5.0s 等待处于临界；同时该脚本在原中文工作区路径 + 中文 `%TEMP%` 下首次运行也表现为空输出超时，改在 ASCII 目录（`C:\Users\Public\yc-audit-conpty`）与 ASCII `TEMP` 下重跑通过。
- 影响：验收可重复性（冷启动/慢机器/中文用户名机器上会假失败），不影响产品功能本身。
- 复现：清空相关缓存后（或重启后首次）在中文用户名/中文工作区路径直接运行 `python scripts/windows-pty-acceptance.py --binary …/yanhuo.exe`，观察首场景 5s 超时；重跑即通过。
- 建议责任方：CLI 验收脚本维护方（`yanhuo-coder/scripts/windows-pty-acceptance.py`）：首屏等待提高到 ≥15s（或对首场景单独放宽），创建临时目录/调用 `--home/--cwd` 时使用 ASCII 短路径或注意路径编码；`cleanup_scratch` 在 Windows 上先等待进程退出再 rmtree，并在失败时重试。

### 6.4 待处理：正式安装目录仍为旧 Host Runtime（P0-1 的发布面）

- 现状：`%LOCALAPPDATA%\Programs\YanhuoRemote\resources\resources\remote-host\host-service.js` SHA-256 = `1f667f6f8d34dbaccf6629419f8188f131e478f070ff80336d9760c8a35ca4ab`，不含 `yanhuoCoderEngineProbe` / `yanhuoCoderEngineSet` / `strictResume`；而 `packages/host-service/dist`、`apps/desktop/dist/resources/remote-host`、隔离 Electron 测试版、Linux 运行包及远端运行文件均已为 `24e9a670…`（本 Agent 独立核对）。
- 说明：按硬约束本轮**不得安装/覆盖正式客户端**，因此这是预期状态，但**不能把当前正式安装版当作已验收/可发布版本**；需要在正式发布流程中使用通过 `runtime-manifest.json` 校验的新构建（Agent 1 给出的隔离测试版或后续 NSIS 安装包），并核对安装后 `resources\resources\remote-host\host-service.js` 哈希不再为 `1f667f6f…`。完整性闸门对当前安装目录会报 `remote host runtime manifest missing` 并拒绝。
- 复现：`Get-FileHash "$env:LOCALAPPDATA\Programs\YanhuoRemote\resources\resources\remote-host\host-service.js" -Algorithm SHA256`，并 `Select-String -Path … -Pattern "yanhuoCoderEngineProbe|strictResume"`；或用 `bun run scripts/check-remote-host-runtime.ts --dir "$env:LOCALAPPDATA\Programs\YanhuoRemote\resources\resources\remote-host"` 观察 exit 1。

### 6.5 已解决（历史）：Electron 测试构建与并发 `electron-vite dev` 冲突导致打包失败

- 现象（2026-12-19 21:11:08）：`paradev-build/.yanhuo-build/electron-test-20261219` 打包失败，`electron-build.log` 末尾：
  `⨯ ENOENT: no such file or directory, open '…\apps\desktop\dist\main\chunks\app-environment-CuHZ8HO_.js'  failedTask=build`，`error: script "build" exited with code 1`，`BUILD_EXIT=1`。
- 根因（本 Agent 通过进程命令行与文件时间戳确认）：同一时刻子 Agent 3 的 `tools/level4-desktop/level4-launch.mjs`（PID 36268，21:10:17 起）在共享 `paradev-build/apps/desktop` 启动 `electron-vite dev`（PID 21748，21:10:21 起），重写了共享的 `apps/desktop/dist/main`（21:10:59 生成 `app-environment-COfRu-yU.js`，而 electron-builder 已快照的清单仍是旧 chunk `app-environment-CuHZ8HO_.js`）。
- 复现：在 `electron-vite dev`（或任何重写 `apps/desktop/dist` 的进程）运行期间执行共享 `dist` 的 `bun run build --dir …`，electron-builder 进入 asar 打包阶段即报 ENOENT。
- **处理结果（已验证）**：Agent 1 新增 `apps/desktop/scripts/build-isolated-test-edition.ts`，改为隔离编译输出到 `apps/desktop/.cache/yanhuo-electron-test-20261219/dist` 并从隔离目录打包（不写共享 `dist/main|preload|renderer`）；21:37–21:38 产出完整 `release/win-unpacked`。本 Agent 独立核验通过（§3.1(d)）：可执行文件/asar/runtime-manifest/远端资源哈希一致、144 个 remote-host 文件与当前 dist 全等、完整性闸门 OK、独立启动主窗口标题「烟火Remote」、结束进程树后无残留。旧的失败目录 `paradev-build/.yanhuo-build/electron-test-20261219`（不完整）仍在磁盘上，**不应作为交付物**；有效交付路径是 `.cache/yanhuo-electron-test-20261219/release/win-unpacked`。
- 遗留建议：主 Agent 在最终交付时仍应避免在 `electron-vite dev` 运行期间做共享 `dist` 的普通 `bun run build`；旧失败目录可清理或明确标记。

### 6.6 观察：Host Service 全包测试命令范围（文档/CI 口径）

- `packages/host-service` 的 `bun run test`（`bun test --pass-with-no-tests --parallel`）会扫描并执行 `test/integration/**` 等集成测试，这些用例依赖外部服务/环境，在 Windows 上并行运行时出现大量失败；本 Agent 曾误启动一次并在 20:56 中止（中止前 2611 pass / 543 fail，**非完整结果，不能作为产品结论**），并清理了该次中断残留的 468 个 `%TEMP%` 目录。
- 本轮约定的 “Host Service 相关全量回归（121 项）” 是 6 个明确文件（见 §3 第 5 行）的结果；建议在验收文档/CI 中明确区分“Host 核心回归 121”与“全包 `test/integration`（需外部依赖）”，避免误报。

### 6.7 文档小误差（不影响产物正确性）

- Agent 1 `docs/yanhuo-build-runtime-audit.md` §4.2：`apps/desktop/dist/resources/remote-host/runtime-manifest.json` 大小写为 **29,565**，实测当前 dist 与打包内均为 **29,524 B**；两者 SHA-256 均为 `96f774cc…`（正确），仅大小数字为旧值。§4.4 写 `SHA256SUMS.txt` **150 项**，实测 149 条（独立逐项校验 149/149 通过）；`stage-manifest.json` 实际 8,078 B 与文档一致。
- Agent 2 `docs/yanhuo-linux-real-test-report-20261219.md` §1.3：`agent-templates/` 写 **36 个文件**，实测 stage 内 `host-runtime/agent-templates/` 为 **49 个文件**，`stage-manifest.json` `agentTemplates.files=49`、目录摘要 `d715a768…` 与报告/远端 preflight 一致。
- Agent 2 `docs/yanhuo-linux-host-integration.md` 第 45 行写 `GET /trpc/health.check 需 Bearer`；实测 `health.check` 为公开健康端点（无凭据 200，仅返回 status/pid/version 等非敏感信息），其余受保护接口未授权/错误 token 均 401（与详细报告 §5 的“公开端点说明”一致）。建议统一文档表述，无安全问题。

### 6.8 遗留：陈旧发布缓存仍携带旧 Host `1f667f6f…`

- 位置：`paradev-build/apps/desktop/release/latest/win-unpacked/resources/resources/remote-host/host-service.js`（2026-12-18 23:07，SHA-256 `1f667f6f…`，无新标记）。该路径不是本轮交付的隔离测试版（`.cache/yanhuo-electron-test-20261219`），也未在 Agent 1 文档中列为交付物。
- 风险：容易被误当作“桌面端最新构建”而发布/对比；建议在发布流程中清理 `apps/desktop/release/latest` 或用 `check-remote-host-runtime.ts` 强制校验，避免旧缓存混入正式发布。本轮按不覆盖他人负责构建产物原则未删除。
- 复现：`Get-FileHash "paradev-build\apps\desktop\release\latest\win-unpacked\resources\resources\remote-host\host-service.js" -Algorithm SHA256`；或对其执行 `bun run scripts/check-remote-host-runtime.ts --dir …`（预期失败：manifest 缺失/标记缺失）。

## 7. 尚未验证 / 待最终复验清单

> 子 Agent 1（构建/Electron 测试版/Linux 运行包）与子 Agent 2（Linux 部署/PTY/清理加固）的交付已在本报告 §3.1、§3.2、§4 中独立核验。以下剩余项目依赖子 Agent 3/4 正在进行的真实 Electron 桌面 Level 4 与 Bot Level 5 联调，以及最终合并后的复跑；本轮不能独立给出 PASS。

1. **真实 Electron 桌面 × 真实 Linux（Agent 3，Level 4）— 尚待复验**：`docs/yanhuo-level4-desktop-real.md`、截图与脱敏 JSON、25 项 UI 实操（本地/云端同名文件隔离、编辑保存、Git、独立终端面板、模型/会话、审批拒绝/允许、断线重连恢复原会话、关闭桌面任务继续、切回本机、云端离线禁回退、三目标隔离、跨工作区恢复拒绝）。截至 21:52，Agent 3 的 `tools/level4-desktop` 正在运行（dev Electron + mock 模型 + SSH 到授权 Linux 测试机），已生成截图 01–06 与 `remote-readbacks.jsonl`，但**文档与最终结论尚未交付**；本 Agent 未采信任何中间成功声明。复验建议：核对截图/JSON 与真实远端目录内容（可经 `yanhuo001.boxd` 只读 SSH 独立核对标记文件、会话 ID、进程与 `project-b` 目录）。
2. **Bot 共享云端会话（Agent 4，Level 5）— 尚待复验**：`docs/yanhuo-level5-bot-takeover.md` 未交付；改动仍在 `task/t-ab7166d4`（未合入主工作区）。本 Agent 已在**其 worktree** 独立运行 `go test ./internal/control/... -count=1 -v -timeout 150s` → 114 PASS / 0 FAIL / 6 SKIP（含 12 个 `TestLevel5*`）；待复验项：合入主工作区后的 `go test` 复跑、场景 A–F 证据文档、是否使用真实 Bot 后端链路/真实通道（若为隔离测试入口须明确标注真实消息平台未验证）、审批跨端仅执行一次与防重复投递、跨用户/机器/工作区拒绝。
3. **主工作区最终状态复跑**：其他 Agent 停止修改后，重跑 §3 的第 1/2/3/5/7/11/12 项，确认结果仍为上述值（本报告对应主工作区 2026-12-19 20:46–21:52 的状态：Agent 1 在 21:07、21:15–21:37 修改过桌面脚本/`remote-ide-connector.ts` 等，本 Agent 已于 21:51–21:52 完成 r4 复跑：desktop typecheck exit 0、74/74、10/10、check-remote-host-runtime OK；host-service/chat-runtime/CLI 源码自 21:05 起未见变动）。
4. **进程表终检**：确认所有验收/联调结束后无残留测试进程（`yanhuo.exe` 测试版、测试产生的 `host-service`/`controld`/`pty-daemon`/`electron` 等；授权 Linux 测试机的共享 Host 与 Agent 2 的 14879 隧道按主 Agent 决定保留或清理）。
5. **临时文件清理**：确认各测试负责方修复后重跑不再新增 `%TEMP%` 目录；本 Agent 本轮自己产生的临时目录（含中断残留 468 个、测试泄漏 292 个、ConPTY scratch、smoke profile）已全部清理；历史遗留约 14,017 个 `yc-*` 等不属于本轮新增，待测试负责方统一治理。
6. **正式发布面（非本轮安装）**：正式安装目录仍为旧 Host `1f667f6f…`（§6.4）；陈旧缓存 `apps/desktop/release/latest/win-unpacked` 仍为旧 Host（§6.8）；正式发布前必须按发布流程更新并复核。
7. **未测试项**：Linux arm64 实机（Agent 2 报告已标注 NOT TESTED）、真实付费模型（红线禁止）、真实 Bot 消息平台通道（如 Agent 4 无授权通道）。

## 8. 附录：证据日志与关键命令

证据目录（本工作树，未跟踪）：`.audit-tmp/`

| 文件 | 内容 |
| --- | --- |
| `host-service-typecheck.log` | 第 1 项 typecheck（exit 0） |
| `host-service-regression.log` | 第 5 项 121/121（43.50s） |
| `acp-adapter-test.log` | 第 6 项 224/224（含首次缺 `sleep` 的 223/224 记录被覆盖为最终通过日志；失败原因已在正文记录） |
| `desktop-typecheck.log` / `desktop-typecheck-r2.log` | 第 3 项首次失败（TS2307）与修复后通过 |
| `desktop-core-74.log` / `desktop-core-74-r2.log` | 第 7 项首次 39 pass/1 fail/1 error 与修复后 74/74 |
| `cli-typecheck.log` | 第 4 项 |
| `cli-full-test.log` | 第 9 项 406/406 |
| `conpty-ascii-2.log` / `pty-diag.py` | 第 10 项 6/6 与首屏耗时诊断 |
| `i18n-check.log` / `i18n-diff-before.txt` / `i18n-diff-after.txt` | 第 11 项 |
| `go-control-tests.log` | 第 8 项 Go 测试 |
| `level3-host-acceptance.log` | 本 Agent 独立运行 13/13 checks 的完整 JSON |
| `chat-runtime-recovery-recheck.log` / `recheck2.log` / `recheck3.log` | 修复后 15/15；`rmSync` 尝试导致 EBUSY 的记录；回退后 15/15 |
| `temp-after-fullrun.txt` | 误启动全包测试中止后 472 个临时目录快照（已清理 468 个，其余为系统项） |
| `desktop-typecheck-r3.log` / `r4.log` | Agent 1 后续改动后的桌面 typecheck 复验（exit 0） |
| `desktop-core-74-r3.log` / `r4.log` | 后续复验 74/74（r4：7.38s，254 expect） |
| `copy-remote-host-service-test.log` / `-r2.log` | 构建一致性测试 10/10（r2：1.2s，16 expect） |
| `go-control-agent4-worktree.log` / `go-control-agent4-verbose.log` | Agent 4 worktree 首次静默挂起（已终止）与 `-v` 复跑 114 PASS / 0 FAIL / 6 SKIP（19.035s） |
| `smoke-error.png` | 打包 Electron 启动冒烟截图（注：截到的是环境中残留的 Explorer 位置不可用弹窗，非本应用；主窗口标题已另行通过进程属性确认「烟火Remote」） |

关键复跑命令（补充）：

```powershell
# 构建一致性测试
cd paradev-build\apps\desktop
bun test scripts\copy-remote-host-service.test.ts

# 桌面运行时完整性（正向：dist / 打包目录；负向：旧安装目录）
bun run scripts/check-remote-host-runtime.ts --dir dist/resources/remote-host --repo --linux
bun run scripts/check-remote-host-runtime.ts --dir ".cache/yanhuo-electron-test-20261219/release/win-unpacked/resources/resources/remote-host" --repo --linux
bun run scripts/check-remote-host-runtime.ts --dir "$env:LOCALAPPDATA\Programs\YanhuoRemote\resources\resources\remote-host"   # 预期 exit 1

# Linux stage 校验（tarball / SHA256SUMS / 远端哈希）
tar -tzf paradev-build\.yanhuo-build\yanhuo-linux-stage-20261219.tgz
ssh yanhuo001.boxd "cd /tmp/yanhuo-level3-linux && sha256sum host-runtime/host-service.js host-runtime/host-worker.js host-runtime/pty-daemon.js bin/yanhuo && LEVEL3_HOST_PORT=14879 LEVEL3_MACHINE_ID=linux-l4-dev-01 LEVEL3_MOCK_PORT=33679 bash level3-linux-preflight.sh check"

# 打包 Electron 启动冒烟（仅隔离 APPDATA + 移除 ELECTRON_RUN_AS_NODE）
$env:APPDATA = "<smoke>\home"; Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Start-Process "<...>\.cache\yanhuo-electron-test-20261219\release\win-unpacked\YanhuoRemote.exe"
```

关键复跑命令：

```powershell
# 1/2/3/4 typecheck
bun run typecheck  # cwd: paradev-build/packages/host-service
bun run typecheck  # cwd: paradev-build/packages/chat-runtime
bun run typecheck  # cwd: paradev-build/apps/desktop
bun run typecheck  # cwd: yanhuo-coder

# 5 Host 核心回归（PATH 需含 Git usr/bin 以提供 sleep）
$env:PATH = "C:\Users\华为\AppData\Local\Programs\Git\usr\bin;" + $env:PATH
bun test src/chat-v3/acpLaunch.test.ts src/chat-v3/yanhuoCoderEngine.test.ts src/chat-v3/yanhuoCoderOwnership.test.ts src/chat-v3/yanhuoTwoHostBoundary.test.ts src/chat-v3/yanhuoLevel4DesktopTakeover.test.ts src/trpc/router/agents/agents.test.ts

# 6 ACP Adapter
bun test src/harness/acp/acpAdapter.test.ts  # cwd: packages/chat-runtime

# 7 Desktop 74
bun test src/main/lib/remote-ide-connector.test.ts src/renderer/hooks/host-service/useTargetMachine/useTargetMachine.test.ts src/renderer/routes/_authenticated/_dashboard/utils/environmentMachines/environmentMachines.test.ts src/renderer/routes/_authenticated/_dashboard/components/NavigationRail/components/EnvironmentSwitcher/environmentSwitch.utils.test.ts src/renderer/routes/_authenticated/_dashboard/components/NavigationRail/stores/environmentWorkspaceStore/environmentWorkspaceStore.test.ts src/renderer/routes/_authenticated/_dashboard/hooks/useEnvironmentHostProjects/useEnvironmentHostProjects.utils.test.ts src/renderer/routes/_authenticated/settings/agents/components/AgentsSettings/components/AgentDetail/components/YanhuoCoderEngineCard/YanhuoCoderEngineCard.test.tsx 'src/renderer/routes/_authenticated/_dashboard/workspace/$workspaceId/hooks/usePaneRegistry/components/ChatPane/components/AcpChatPane/utils/isNonRetryableResumeError/isNonRetryableResumeError.test.ts'

# 8 Go
C:\Go\bin\go.exe test ./internal/control/... ./internal/runtime/... ./internal/store/... -count=1  # cwd: yanhuo-remote-v2

# 9 CLI 全量
$env:PATH = "C:\Users\华为\AppData\Local\Programs\Git\usr\bin;" + $env:PATH
$env:TERM = "dumb"; $env:YANHUO_REQUIRE_REAL_ACP_CLIENT = "1"
$env:YANHUO_ACP_BINARY = "<repo>\yanhuo-coder\dist-candidate-20261219\windows-x64\yanhuo.exe"
$env:YANHUO_BINARY_DIST_DIR = "dist-candidate-20261219"
bun test --timeout 30000  # cwd: yanhuo-coder

# 10 ConPTY（建议 ASCII 目录 + ASCII TEMP）
.venv-pty\Scripts\python.exe scripts\windows-pty-acceptance.py --binary <ascii>\bin\yanhuo.exe

# 11 i18n
bun run check:i18n  # cwd: paradev-build

# 12 运行时清单校验
bun run scripts/check-remote-host-runtime.ts --repo --linux  # cwd: apps/desktop

# 独立双 Host 验收（13 checks）
bun packages/host-service/scripts/level3-linux-host-acceptance.mjs --cli ../yanhuo-coder/dist-candidate-20261219/windows-x64/yanhuo.exe --manifest ../yanhuo-coder/dist-candidate-20261219/windows-x64/build-manifest.json
```

——（子 Agent 5 · 独立质量验收与工程收尾）
