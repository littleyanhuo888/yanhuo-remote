# Yanhuo Remote 桌面端与独立 CLI 云端接管验收报告（Level 3 修复 + Level 4 推进）

- **日期**：2026-12-19
- **外层仓库**：`D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote`（分支：`fix/kimi-k3.1-pro-audit-20261219`，HEAD `8ddb284`）
- **桌面与 Host Monorepo**：`D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\paradev-build`（分支：`yanhuo-desktop`，HEAD `7b1c31197`）
- **红线合规确认**：
  - 未执行 `git commit` / `git push` / `git reset`。
  - 默认引擎保留 `builtin`，独立 CLI 继续为可选 Beta。
  - 桌面端唯一代码源严格为 `paradev-build/apps/desktop`，未使用 `yanhuo-remote-v2/web`，未安装或覆盖 `%LOCALAPPDATA%\Programs\YanhuoRemote`。
  - 未修改另一个 Agent 负责的独立 CLI 核心源码、`yanhuo-coder/scripts/linux-acceptance.sh` 及 Linux 可靠性脚本。
  - 未调用真实付费模型、未修改生产服务器配置、未覆盖 `yanhuo-coder/dist-candidate-20261219/` 与 `yanhuo-coder/dist/` 原始产物。
  - 全部新增文案已补齐 18 个 `SUPPORTED_LOCALES`，`bun run check:i18n` 严格编译通过（Exit code 0）。

---

## 1. 三个遗留问题的实际修复

### 1.1 阶段一 P0：修复跨工作区恢复假成功

**根因定位**：
1. `packages/host-service/src/chat-v3/yanhuoCoderEngine.ts` 原归属解析仅校验 `machineId`/`hostId`，未强制校验 `workspaceId`、`projectId` 与 `cwd`；且当已记录归属与请求工作区冲突时，仍会继续沿 `harnessSessionId` / `chatSessionId` 命中旧记录。
2. `packages/host-service/src/chat-v3/acpLaunch.ts` 在 `session/resume` 真正成功之前就提前落盘更新归属映射，导致恢复失败、启动失败、取消或超时后污染原始归属。
3. `packages/chat-runtime/src/harness/acp/acpAdapter.ts` 在 `session/resume` 返回 `session not found` 时默认回退调用 `session/new` 创建替代会话，且未区分「要求严格恢复（`strictResume`）」与其它 ACP Agent 的历史兼容路径。
4. `packages/host-service/scripts/level3-linux-host-acceptance.mjs` 旧 mock 模型在收到 `ACTION_RESUME_CHECK` 后无条件返回 `RESUMED_OK`，即使 CLI 实际新建了空会话也能假阳性通过。
5. `apps/desktop/.../AcpChatPane.tsx` 对恢复失败未区分不可重试的严格恢复错误（跨工作区/跨主机/未知归属/CLI 缺失），存在触发自动重试或覆盖恢复语义的风险。

**实际修复**：
- **身份与归属严格校验**（`packages/host-service/src/chat-v3/yanhuoCoderEngine.ts`）：
  - 归属记录完整持久化 `machineId`、`hostId`、`engine`、`harnessSessionId`、`workspaceId`、`projectId`、`cwd`、`parentSessionId`、`parentHarnessSessionId`、`createdAt`/`updatedAt`。
  - `resolveYanhuoCoderSessionEngineOwnerDetailed` 依次校验 `machineId`/`hostId`、`workspaceId`、`projectId`、`cwd`：
    - 跨机器冲突返回 `reason: "machine_mismatch"`；
    - 同机跨工作区返回 `reason: "workspace_mismatch"`；
    - 同机跨项目返回 `reason: "project_mismatch"`；
    - 工作目录不一致返回 `reason: "cwd_mismatch"`；
    - 旧记录缺失 `workspaceId` 时仅在原目录 / 显式迁移条件满足时受控兼容，绝不跨项目串线。
- **禁止恢复失败后自动 `session/new`**（`packages/chat-runtime/src/harness/acp/acpAdapter.ts` + `packages/host-service/src/chat-v3/acpLaunch.ts`）：
  - 为 `AcpAdapter` 增加 `strictResume` 选项；Yanhuo Coder 显式恢复已有历史会话时启用 `strictResume: true`。
  - `session/resume` 返回 `session not found` 或任何启动/协议错误时，直接终止并返回明确可识别错误，**禁止调用 `session/new` 创建替代会话**。
  - Claude Code、Codex、Gemini、OpenCode、Islo 等其他 ACP Agent 保持原有 `strictResume: false` 兼容行为（`acpAdapter.test.ts` 224/224 全绿验证）。
- **成功后才落盘与返回 ID 校验**（`packages/host-service/src/chat-v3/acpLaunch.ts` + `mount.ts`）：
  - 启动/恢复前不覆写旧归属记录；仅在 ACP `session/resume` 真正成功且校验返回的 `harnessSessionId` 与请求一致后，才通过成功回调落盘。
  - 恢复失败、CLI 启动崩溃、取消或超时均保持原映射、原工作区及历史文件 100% 不变。
- **桌面端错误分类**（`apps/desktop/.../AcpChatPane/utils/isNonRetryableResumeError/isNonRetryableResumeError.ts` + `AcpChatPane.tsx`）：
  - 明确识别跨工作区、跨主机、未知归属、CLI 缺失等严格恢复错误为不可自动重试，引导用户返回原工作区、显式迁移或手动新建会话，不静默替换。
- **消除假阳性**（`packages/host-service/scripts/level3-acceptance-helpers.ts` + `level3-linux-host-acceptance.mjs`）：
  - 第一轮生成不可预测随机令牌 `HIST_<16hex>` 写入历史；恢复后新 prompt **不包含**该令牌。
  - mock 模型仅扫描**最后一条用户消息之前的历史消息**（排除当前 prompt），确认真实收到了原始随机令牌与工具调用历史，否则直接返回失败；同时独立断言前后 `harnessSessionId` 相等、会话目录增量 `=== 0`、`cwd`/`model`/`effort` 一致。

---

### 1.2 阶段二 P0：彻底隔离 Host 联调模型环境

**根因定位**：
旧版 Level 3 脚本、`level3-host-worker.ts` 及双 Host 边界测试均通过 `{ ...process.env, ... }` 继承父进程环境变量，导致宿主机中设置的 `YANHUO_CODER_PROVIDERS`、`YANHUO_CODER_PROVIDERS_PATH`、`YANHUO_MODEL_PROXY_PROVIDERS`、`OPENAI_API_KEY`、HTTP 代理等直接穿透进 Host Service 和 `yanhuo acp` 子进程。

**实际修复**（`packages/host-service/scripts/level3-acceptance-helpers.ts`、`level3-host-worker.ts`、`level3-linux-host-acceptance.mjs`、`yanhuoTwoHostBoundary.test.ts`、`yanhuoLevel4DesktopTakeover.test.ts`）：
1. **严格白名单构造子进程环境**（`buildIsolatedAcceptanceEnv`）：
   - 仅透传必要操作系统运行键（如 `PATH`、`SYSTEMROOT`、`COMSPEC`、`WINDIR`、`LANG` 等）。
   - 显式剥离全部可能污染模型来源的变量：`YANHUO_CODER_PROVIDERS`、`YANHUO_CODER_PROVIDERS_PATH`、`YANHUO_MODEL_PROXY_PROVIDERS`、`YANHUO_MODEL_PROXY_PROVIDERS_PATH`、`YANHUO_PROVIDERS_REVISION`、`YANHUO_CODER_ENGINE_CONFIG_PATH`、`YANHUO_CODER_SESSION_ENGINES_PATH`、`YANHUO_CODER_CLI_PATH`、`ELECTRON_RUN_AS_NODE`、主流大模型 `*_API_KEY`/`*_BASE_URL` 以及 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`。
   - 全部状态目录隔离到本轮独立临时目录：`HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`XDG_CONFIG_HOME`、`XDG_DATA_HOME`、`XDG_CACHE_HOME`、`TMPDIR`/`TEMP`/`TMP`、`SUPERSET_HOME_DIR`、`PARADEV_HOME_DIR`、`YANHUO_CODER_HOME`。
2. **首轮推理前硬门禁**（`verifyPreInferenceProviderGate`）：
   - 在任何模型请求发出前，校验实际生效的 `providerId`、`modelId`、`effort`、`baseUrl`（必须是本轮分配的 `127.0.0.1` 回环端口）、`source` 与 `providerCount === 1`，无法确认来源时立即阻断。
3. **内外双重诱饵模型污染实测**：
   - 在脚本内部和外部父进程同时注入指向独立回环诱饵 HTTP 服务的 `YANHUO_CODER_PROVIDERS`、`YANHUO_MODEL_PROXY_PROVIDERS`、`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`ANTHROPIC_API_KEY`。
   - 覆盖 Host 首次启动、探测、聊天、审批、Host 强杀重启、CLI 重启及恢复全过程，断言诱饵服务收到请求数 **严格为 0**。
4. **不改变产品环境优先级**：生产代码 `yanhuoCoderEngine.ts` 与 `acpLaunch.ts` 的正常模型配置优先级未做削弱或改写。

---

### 1.3 阶段三 P1：统一候选构建与 manifest / SHA-256 强校验

**根因定位**：
`yanhuo-coder/dist/` 中 Windows 为新版而 Linux 为旧版；此前脚本未校验 `build-manifest.json` 的 `platform`/`arch`/`version`/`artifactHash`/`artifactSize`/`sourceHash`，且显式路径无效时可能静默回退到旧版 `dist/` 或 `PATH` 中的系统安装。

**实际修复**（`packages/host-service/scripts/level3-acceptance-helpers.ts`、`level3-linux-host-acceptance.mjs`、`yanhuoTwoHostBoundary.test.ts`、`yanhuoLevel4DesktopTakeover.test.ts`）：
1. 默认与优先候选目录切换为 `yanhuo-coder/dist-candidate-20261219/<target>/`。
2. 支持显式 `--cli <path>` 与 `--manifest <path>`（及环境变量 `YANHUO_CODER_CLI_PATH` / `YANHUO_CODER_MANIFEST_PATH`）。
3. **Fail-Closed 策略**：显式路径不存在、不可执行或 manifest 任一字段校验不通过时**立即退出（Exit code 1）**，绝不回退旧 `dist/` 或系统 `PATH`。
   - 实测负例：`bun packages/host-service/scripts/level3-linux-host-acceptance.mjs --cli /nonexistent/path/yanhuo-invalid.exe`
   - 实测输出：Exit code `1`，`"ok": false`，`"error": "Explicit CLI binary does not exist or is not a file: ... Refusing to fall back to old dist/ or system installations."`，`"decoyRequests": 0`。
4. **全量元数据校验**：同时校验 `platform`、`arch`、`version`（并与真实执行 `<cli> --version` 输出比对）、`artifactSize`、`artifactHash`（实时计算 SHA-256 比对）、`sourceHash` 及 `bundleHash`。
5. 不通过重新生成 manifest 掩盖不一致，也不覆盖 `dist-candidate-20261219/` 和 `dist/` 原有产物。

**未来统一正式 `dist/` 的独立构建与校验方案（本轮不安装正式客户端）**：
1. 在干净检出且锁定同一 commit / `sourceHash` 的环境下，分别构建 `bundle/yanhuo.mjs` 与 `windows-x64`、`linux-x64`、`linux-arm64` 三端可执行文件。
2. 对每一目标产物先独立计算字节大小与 SHA-256，再写入同目录 `build-manifest.json`（包含统一 `sourceHash`、`bundleHash`、`artifactHash`、`artifactSize`、`version`、`platform`、`arch`）。
3. 以原子替换方式（写入 `dist-staging/` → 全三端执行 `resolveAndVerifyCandidateCli` 校验 `sourceHash` 一致性及哈希匹配 → 切换至 `dist/`）更新，禁止局部覆盖单平台产物造成跨平台版本漂移。
4. 在 Windows 与 Linux 目标机分别跑通 `level3-linux-host-acceptance.mjs --cli dist/<target>/... --manifest dist/<target>/build-manifest.json` 后，再允许进入正式桌面客户端打包与安装流程（且桌面端安装仍严格遵守 `install-original-ui-localmode.ps1` 红线）。

---

## 2. 同工作区与跨工作区恢复对照实验（及 3. 真实 `sessionId` / 4. 模型收到历史验证）

### 2.1 Windows 实机真实 Host Service + 候选 `yanhuo.exe` 对照实验（本轮实测）

执行命令：
```bash
bun packages/host-service/scripts/level3-linux-host-acceptance.mjs \
  --cli ../yanhuo-coder/dist-candidate-20261219/windows-x64/yanhuo.exe \
  --manifest ../yanhuo-coder/dist-candidate-20261219/windows-x64/build-manifest.json
```

| 维度 | 对照组：同工作区恢复（Workspace A） | 实验组：同机跨工作区恢复（Workspace B / Project B） |
| --- | --- | --- |
| 目标机器 / `machineId` | `l3-host-516e0fa0` | `l3-host-516e0fa0`（相同机器与相同 `YANHUO_CODER_HOME`） |
| 重启后默认引擎设置 | 已切回 `builtin` | 已切回 `builtin` |
| 请求恢复的原始 `harnessSessionId` | `yc-bdc8e3886c831301` | `yc-bdc8e3886c831301` |
| 恢复后真实 `harnessSessionId` | **`yc-bdc8e3886c831301`（完全一致）** | **`null`（会话状态 `dead`，拒绝恢复）** |
| 是否创建替代会话 | 否（`sessionCountBefore: 1 -> sessionCountAfter: 1`，增量 `0`） | **否**（`sessionCountBefore: 1 -> sessionCountAfter: 1`，增量 `0`） |
| 实际收到历史验证（模型侧） | **通过**：新 prompt 不含令牌，模型从前置历史消息中精准提取 `HIST_883b90f9b0ba9711` 且检测到 `priorToolMessages: 6`，返回 `HISTORY_VERIFIED:HIST_883b90f9b0ba9711:TOOLS=6:MODEL=mock-model-v3` | N/A（请求在启动阶段即被归属拦截，未触发模型推理，未调用 `session/new`） |
| `cwd` / `model` / `effort` 保持 | `cwd`: `.../workspace-a`；`model`: `mock-model-v3 -> mock-model-v3`；`effort`: `high -> high`；`qualifiedModel`: `level3-loopback-mock::mock-model-v3` | 原始 Workspace A 归属映射保持不变（`ownershipUnchanged: true`），原会话数据未被破坏 |
| 明确错误提示 | 无错误（恢复成功） | `Cannot resume Yanhuo Coder session "yc-bdc8e3886c831301" in workspace "ws-level3-b" because it belongs to workspace "ws-level3-a" on host "l3-host-516e0fa0". Return to the original workspace, explicitly migrate the session, or start a new session; no silent replacement session is created.` |

> 注：随后在外部注入污染环境变量的二次复测中同样 100% 复现一致结论：原始 ID `yc-98230e3604aacbe8` → 同工作区恢复 ID `yc-98230e3604aacbe8`（`sameWorkspaceHistoryVerified: true`，`delta: 0`）；跨工作区恢复 `dead`（`crossWorkspaceReplacementCreated: false`，`delta: 0`）。

### 2.2 真实 Linux x64 宿主机对照实验交叉印证（来自 `docs/yanhuo-coder-level3-linux-report-20261219.json`）

在 Ubuntu 24.04.5 LTS（Linux 6.18.0+ x86_64，Node v24.22.2，真实 `node host-service.js` + 候选 Linux x64 `yanhuo`）上，Linux Agent 基于本轮修复后的 Host Service 归属/严格恢复逻辑跑通了全部 46/46 项测试，关键对照数据如下：
- **正例 `E-POS-GENUINE-RESUME`**：
  - 原始 `harnessSessionId`：`yc-6fed5f1b5e07e94c`
  - Host 重启且默认引擎切回 `builtin` 后恢复 `harnessSessionId`：**`yc-6fed5f1b5e07e94c`**（CLI PID `1126824`）
  - `modelReceivedHistoricalNonce: true`，`sessionsCountBefore: 2 -> sessionsCountAfter: 2`（增量 `0`），`wireModel: "linux-l3-m2"`，`wireEffort: "high"`，`toolExecutionCountAfterResume: 1`（历史工具未重复执行）。
- **负例 `E-NEG-1-CROSS-WORKSPACE`**（同机 `workspaceB` 尝试恢复 `workspaceA` 的 `yc-6fed5f1b5e07e94c`）：
  - `rejected: true`，`via: "session_dead"`，`sessionsDelta: 0`，明确返回工作区冲突错误。
- **负例 `E-NEG-2` ~ `E-NEG-6`**（原目录删除、`YANHUO_CODER_HOME` 不可用、不存在的 `yc-nonexistent-...`、异机归属 `yc-foreign-...`、CLI 崩溃退出 code 42）：
  - 全部 `rejected: true`、`sessionsDelta: 0`、零静默回退 `builtin`、零孤儿/僵尸进程。

---

## 5. 模拟模型污染测试（诱饵请求数 = 0）

| 测试场景 | 注入的污染变量 | 正常回环 Mock 收到请求数 | 诱饵模型服务收到请求数 | 结果 |
| --- | --- | --- | --- | --- |
| Windows `level3-linux-host-acceptance.mjs` 内置污染实测 | 脚本向子进程隔离前环境同时注入 `YANHUO_CODER_PROVIDERS` 等指向内部诱饵服务 | `7` | **`0`** | **PASS** |
| Windows 外部父进程污染注入实测（调用 `level3-linux-host-acceptance.mjs` 时从外部 shell 注入） | 外部父进程注入 `YANHUO_CODER_PROVIDERS`、`YANHUO_MODEL_PROXY_PROVIDERS`、`OPENAI_API_KEY="sk-ext-decoy"`、`OPENAI_BASE_URL=<extDecoy>`、`ANTHROPIC_API_KEY="sk-ant-decoy"` | `7` | 外部诱饵 **`0`** / 内部诱饵 **`0`** | **PASS** |
| `yanhuoTwoHostBoundary.test.ts` 双 Host 污染实测 | Host A / Host B 均在污染父环境下拉起 + 重启 | 正常回环收到全部预期请求 | **`0`** | **PASS** |
| `yanhuoLevel4DesktopTakeover.test.ts` 双 Host + WebSocket 实测 | Host A（Project A）与 Host B（Project B）在污染父环境下运行并重启 | 正常回环收到全部预期请求 | **`0`** | **PASS** |
| Linux x64 实机报告 `ISO-ENV-WHITELIST` | `YANHUO_CODER_PROVIDERS` / `YANHUO_CODER_PROVIDERS_PATH` / `YANHUO_MODEL_PROXY_PROVIDERS` / `YANHUO_MODEL_PROXY_PROVIDERS_PATH` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `OPENAI_BASE_URL` | `42` | **`0`** | **PASS** |

---

## 6. 最终使用的二进制、Manifest 与 SHA-256

所有哈希均经本轮现场读取磁盘计算并与 `build-manifest.json` 比对完全一致：

| 产物角色 | 文件路径 | 大小 (Bytes) | 实测 SHA-256 | Manifest `version` / `sourceHash` |
| --- | --- | --- | --- | --- |
| **本轮 Windows 实测候选 CLI** | `yanhuo-coder/dist-candidate-20261219/windows-x64/yanhuo.exe` | `96,820,224` | `26e1c83aaf788232aa34c82daaea68568ad710abbae4666f0496ad1e636040e6` | `0.2.0` / `ac18182f0d8d20a7f0df06ece7c1ad09a8bfad9bce1a1bd62b68c8a89d13990d` |
| Windows 候选 Manifest | `yanhuo-coder/dist-candidate-20261219/windows-x64/build-manifest.json` | — | 校验通过（`format: 2`, `win32/x64`, `gitRevision: 8ddb28491bfa`） | 同上 |
| **Linux x64 实测候选 CLI** | `yanhuo-coder/dist-candidate-20261219/linux-x64/yanhuo` | `91,236,320` | `6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961` | `0.2.0` / `ac18182f0d8d20a7f0df06ece7c1ad09a8bfad9bce1a1bd62b68c8a89d13990d` |
| Linux x64 候选 Manifest | `yanhuo-coder/dist-candidate-20261219/linux-x64/build-manifest.json` | — | 校验通过（与 `yanhuo-coder-level3-linux-report-20261219.json` 完全一致） | 同上 |
| Linux arm64 候选 CLI | `yanhuo-coder/dist-candidate-20261219/linux-arm64/yanhuo` | `90,753,832` | `8912c80f37fb5e916ba44a77e99b26106adb869ec65e95e001d4cd1fc3b099d3` | `0.2.0` / `ac18182f0d8d20a7f0df06ece7c1ad09a8bfad9bce1a1bd62b68c8a89d13990d` |
| 候选共享 Bundle | `yanhuo-coder/dist-candidate-20261219/bundle/yanhuo.mjs` | `787,984` | `6396265859430f11f97eda831fccbf84aeafb0f2f9bd1962bcdbbfc1aab4f6c9` | `bundleHash` 与三端 manifest 全部一致 |
| 旧 `dist/` Linux x64（核对未覆盖） | `yanhuo-coder/dist/linux-x64/yanhuo` | `91,232,224` | `36a232a6ca1b78bd6c1837c79c9dc91a25391d49bff7a60cff1cec2f7a900788` | 未被覆盖，保持原样 |

---

## 7. 桌面与远程 Host 的真实调用链（Level 4 十六项链路逐项核查）

### 7.1 端到端真实架构调用链

```text
Desktop IDE (paradev-build/apps/desktop)
  ├── 1. 环境/机器选择：EnvironmentSwitcher + environmentSwitch.utils.ts + environmentWorkspaceStore
  │     └── 选择 Local / SSH / Cloud 机器；记录 selectedMachineId / selectedConnectorId；
  │         按 machineId 自动打开目标机器 Project B 工作区；切回本机恢复 Project A；
  │         云端离线且无远端工作区时严禁回退打开本机 Project A（跳转到 /new-workspace 离线态）
  ├── 2. 机器发现与远程连接：RemoteIdeConnector (main/lib/remote-ide-connector.ts)
  │     └── SSH 探针 → 原子部署 ~/.yanhuo-ide/ host-service.js → 启动远端 Host Service
  │         → 建立 SSH 反向隧道连接 controld (/hosts/{orgId}:{machineId}/*) → 保活与重连
  ├── 3. 目标机器上下文路由：useTargetMachine + resolveLaunchHost + useWorkspaceHostUrl
  │     └── 本地直连 http://127.0.0.1:<localPort>；远端走 ${cloudHostBase}/hosts/${orgId}:${machineId}
  │         + Bearer PSK/JWT 鉴权；远端离线返回 hostUrl=null + reachable=false，绝不静默回退本机
  ├── 4. 远端工作区能力（全部绑定目标 Host URL，workspaceId 严格限定目标机器）：
  │     ├── 项目与目录树：/trpc/project.list, filesystem.listDirectory / browseHost
  │     ├── 文件读写保存：/trpc/filesystem.readFile, filesystem.writeFile
  │     ├── Git 状态/分支/Diff：/trpc/git.getStatus, git.getBranches, git.getDiff
  │     ├── 远程终端：/trpc/terminal.* (独立 PTY 守护进程，位于目标宿主机)
  │     └── 引擎与模型设置：/trpc/agents.getYanhuoCoderEngine, setYanhuoCoderEngine,
  │                          probeYanhuoCoderCli, listAgentModels (按 hostUrl 独立缓存，远端禁本地文件选择器)
  └── 5. 远程聊天与 ACP 生命周期（主机侧托管，独立于桌面窗口存活）：
        ├── /chat-v3/trpc/createSession | prompt | respondToApproval | cancelTurn | getSession | getItems
        ├── ws(s)://${hostUrl}/chat-v3/sessions/${sessionId}/stream?token=...&deltas=text
        │     └── 断线重连携带游标回放；客户端断开/关闭窗口绝不向 CLI 发送 cancel；
        │         仅用户显式调用 cancelTurn 才终止远端任务
        └── Host Service → Chat Runtime (AcpAdapter, strictResume=true) → yanhuo acp (目标机独立 CLI) → 目标工作区
```

### 7.2 Level 4 十六项能力与特殊场景核对矩阵

| # | 验收项 | 代码链路实现状态 | 验证方式与结论 |
| --- | --- | --- | --- |
| 1 | 本地/云端机器选择 | 已完整实现（`EnvironmentSwitcher.tsx` + `environmentSwitch.utils.ts`） | **已通过单测**（`environmentSwitch.utils.test.ts` 5/5、`environmentMachines.test.ts` 6/6、`environmentWorkspaceStore.test.ts` 7/7） |
| 2 | Host Service 发现和连接 | 已完整实现（`useTargetMachine.ts` + `useWorkspaceHostUrl.ts`） | **已通过单测与双 Host HTTP 实测**（`useTargetMachine.test.ts` 4/4、`YanhuoCoderEngineCard.test.tsx` 12/12） |
| 3 | SSH / 已有远程连接机制 | 已复用现有 `RemoteIdeConnector` + `controld` 中继 | **已通过单测**（`remote-ide-connector.test.ts` 35/35）；真实云端 SSH 实机联调 `BLOCKED` |
| 4 | 远程服务启动与状态检测 | 已实现（`health.check` + SSH 探针 + 隧道保活） | **已通过实测**（Linux 实机 `A1-A8` 全部通过；Windows 双 Host 实测通过） |
| 5 | 机器身份与鉴权 | 已实现（`machineId` + Bearer PSK/JWT 401 拒绝） | **已通过实测**（Windows & Linux 实机 401/有效 Token 全部通过） |
| 6 | 工作区自动加载（本地 A ↔ 云端 B） | 已补齐（切换至云端自动展示 B，等待连接完成自动拉起 B，切回本机恢复 A，云端离线禁落回 A） | **已通过单测**（`environmentSwitch.utils.test.ts` 5/5）+ 双 Host 实测（`yanhuoLevel4DesktopTakeover.test.ts`） |
| 7 | 工作目录与目录树 | Host `filesystem.listDirectory` 严格按目标 `workspaceId` | **已通过实测**（Project A 仅见 `a-only.txt`，Project B 仅见 `b-only.txt`） |
| 8 | 文件读取、编辑、保存（隔离性） | Host `filesystem.readFile` / `writeFile` | **已通过实测**（在 Host B 修改 `shared.txt` 与创建云端文件，Host A 同名 `shared.txt` 字节 0 变化） |
| 9 | Git 状态、分支及差异 | Host `git.getStatus` / `git.getBranches` / `git.getDiff` | **已通过实测**（Host B 分支 `cloud-b` 与脏文件 diff 独立于 Host A 分支 `local-a` 干净状态） |
| 10 | 远程终端 | Host `run_command` / PTY 均绑定目标工作区目录 | **已通过实测**（Windows 双 Host & Linux 实机 `C6`/`D3`/`D6` 均在目标工作区真实执行） |
| 11 | Agent 引擎设置 | 按 `hostUrl` 独立持久化（A=`builtin`，B=`cli`）；远端禁本机文件选择器 | **已通过单测与双 Host 实测**（`YanhuoCoderEngineCard.test.tsx` + `yanhuoLevel4DesktopTakeover.test.ts`） |
| 12 | 模型列表与聊天 | `probeYanhuoCoderCli` + `listAgentModels` + `/chat-v3/trpc` + WebSocket 流 | **已通过实测**（本地与云端聊天历史完全独立，模型列表来自目标 Host） |
| 13 | ACP 审批回传（拒绝 & 允许） | `respondToApproval` (`decline` / `accept`) | **已通过实测**（拒绝后 `denied-cloud.txt` 不存在；允许后 `cloud-marker.txt` 仅写 B 且 A 未受影响） |
| 14 | 断线与重连（断线不取消、主动取消生效） | 远端任务由 Host 托管；Client 1 断连不取消任务；Client 2 重连恢复状态/审批/历史；显式 `cancelTurn` 停止任务 | **已通过实测**（`yanhuoLevel4DesktopTakeover.test.ts` + Linux 实机 `F1-F8`、`F-APPROVAL-ACROSS-DISCONNECT`） |
| 15 | 会话恢复（Host 重启 + 严格校验） | 重启 Host 且默认切 `builtin` 后以原 ID + 真历史恢复；跨工作区严格拒建替代会话 | **已通过实测**（Windows & Linux 实机全部通过） |
| 16 | 运行中任务与客户端生命周期 / 离线禁回退 | Host B 停止后桌面路由直接失败，绝不回退执行 Host A；远端任务存活不依赖桌面 WebSocket | **已通过实测**（`yanhuoLevel4DesktopTakeover.test.ts` + `useTargetMachine.test.ts` + `environmentSwitch.utils.test.ts`） |

---

## 8. 修改文件及新增测试

### 8.1 本轮修改的既有文件（`paradev-build/`）

| 文件 | 变更摘要 |
| --- | --- |
| `packages/chat-runtime/src/harness/acp/acpAdapter.ts` | 新增 `strictResume` 选项；开启时 `session/resume` 失败直接报错，禁止自动回退 `session/new`；保持其他 ACP Agent 兼容。 |
| `packages/chat-runtime/src/harness/acp/acpAdapter.test.ts` | 新增 `strictResume` 回归测试（含 `session not found` 不触发 `session/new`、其他 ACP Agent 兼容回退、合法 `session/fork` 等）。 |
| `packages/host-service/src/chat-v3/yanhuoCoderEngine.ts` | 强化持久化归属记录（含 `workspaceId`/`projectId`/`cwd`）、`resolveYanhuoCoderSessionEngineOwnerDetailed` 严格区分 `machine_mismatch`/`workspace_mismatch`/`project_mismatch`/`cwd_mismatch`、旧数据迁移兼容、WAL 重放与零副作用探测。 |
| `packages/host-service/src/chat-v3/acpLaunch.ts` | 恢复前严格校验归属、启用 `strictResume: true`、移除恢复前提前写入归属的缺陷、仅在 ACP 实际返回一致 `sessionId` 成功后才回调落盘。 |
| `packages/host-service/src/chat-v3/mount.ts` | 接入 `onSessionReady` 成功落盘回调与 `session/fork` 归属继承，校验返回 `harnessSessionId` 一致性。 |
| `packages/host-service/src/model-catalog/catalog.ts` | 使用隔离临时 HOME 执行侧效应为零的 Yanhuo CLI 模型发现。 |
| `packages/host-service/scripts/level3-host-worker.ts` | 支持预置多工作区（Project A / Project B）、真实 Git 仓库初始化与白名单隔离环境启动。 |
| `packages/host-service/scripts/level3-linux-host-acceptance.mjs` | 接入严格候选 CLI + manifest 校验、白名单隔离 + 诱饵 0 请求验证、首轮推理前门禁、同工作区真历史恢复对照与跨工作区拒绝无替代会话实验。 |
| `apps/desktop/src/renderer/routes/_authenticated/_dashboard/components/NavigationRail/components/EnvironmentSwitcher/EnvironmentSwitcher.tsx` | 接入 `environmentSwitch.utils.ts`：切云端自动加载云端工作区 B、连接完成后自动切换、切回本机恢复 A、云端离线绝不回退本机 A。 |
| `apps/desktop/src/renderer/routes/_authenticated/_dashboard/workspace/$workspaceId/hooks/usePaneRegistry/components/ChatPane/components/AcpChatPane/AcpChatPane.tsx` | 接入 `isNonRetryableResumeError`：遇到跨工作区/跨主机/未知归属/CLI 缺失等严格恢复错误时不触发静默重试或替代创建。 |
| `apps/desktop/src/renderer/routes/_authenticated/settings/agents/components/AgentsSettings/AgentsSettings.tsx` | 接入目标机器选择与显式机器状态展示，避免全局设置页悄悄连本机。 |
| `apps/desktop/src/renderer/routes/_authenticated/settings/agents/components/AgentsSettings/components/AgentDetail/AgentDetail.tsx` | 向 `YanhuoCoderEngineCard` 透传目标机器 `hostUrl` 与在线状态。 |
| `packages/i18n/locales/*/messages.po`（18 个语种） | 补齐全部 `SUPPORTED_LOCALES` 翻译并通过 `bun run check:i18n` 严格编译。 |

### 8.2 本轮新增的模块与测试文件（`paradev-build/`）

| 文件 | 用途 |
| --- | --- |
| `packages/host-service/scripts/level3-acceptance-helpers.ts` | 白名单环境隔离、候选 CLI + manifest 全字段/SHA-256 校验、诱饵模型服务、真历史校验 mock 模型服务、首轮推理前门禁。 |
| `packages/host-service/src/chat-v3/acpLaunch.test.ts` | 12+ 项严格归属与恢复回归测试（同工作区、跨工作区、跨项目、跨机器、原目录消失、原工作区迁移、CLI 启动失败、取消/超时、失败后原映射不变、合法 fork 等）。 |
| `packages/host-service/src/chat-v3/yanhuoCoderEngine.test.ts` | 引擎配置、CLI 发现、无效路径不回退 PATH、20 次零副作用探测、10 次取消清理、归属严格校验与迁移测试。 |
| `packages/host-service/src/chat-v3/yanhuoCoderOwnership.test.ts` | 归属生命周期、WAL 恢复与并发写入测试。 |
| `packages/host-service/src/chat-v3/yanhuoTwoHostBoundary.test.ts` | 本地双真实 Host Service + 候选 CLI 边界验证（含 manifest 篡改 fail-closed、污染环境诱饵 0 请求、同工作区真历史恢复、跨工作区零替代会话拒绝）。 |
| `packages/host-service/src/chat-v3/yanhuoLevel4DesktopTakeover.test.ts` | Level 4 双真实 Host Service（Local Project A vs Remote Project B）+ 候选 `yanhuo.exe` + 真实 HTTP tRPC & WebSocket 接管端到端测试（覆盖目录/文件/Git/终端/引擎设置/模型/聊天/审批拒绝与允许/断线不取消远端任务/新客户端重连恢复/主动取消/重启恢复/离线拒回退）。 |
| `apps/desktop/src/renderer/routes/_authenticated/_dashboard/components/NavigationRail/components/EnvironmentSwitcher/environmentSwitch.utils.ts` + `.test.ts` | 本地 Project A ↔ 云端 Project B 自动工作区切换、连接后自动打开与离线禁回退纯函数与 5 项单测。 |
| `apps/desktop/src/renderer/routes/_authenticated/_dashboard/workspace/$workspaceId/hooks/usePaneRegistry/components/ChatPane/components/AcpChatPane/utils/isNonRetryableResumeError/`（`ts` + `index.ts` + `.test.ts`） | 不可重试严格恢复错误分类工具与 3 项单测。 |

---

## 9. 全部已执行测试及失败项目（完整真实记录）

| 序号 | 执行命令 | 结果 | 详情 / 失败说明 |
| --- | --- | --- | --- |
| 1 | `bun test src/chat-v3/acpLaunch.test.ts src/chat-v3/yanhuoCoderEngine.test.ts src/chat-v3/yanhuoCoderOwnership.test.ts src/chat-v3/yanhuoTwoHostBoundary.test.ts src/chat-v3/yanhuoLevel4DesktopTakeover.test.ts src/trpc/router/agents/agents.test.ts`（`packages/host-service`） | **PASS** | **121 pass, 0 fail, 403 expect()**（45.79s）；随后修改 `yanhuoLevel4DesktopTakeover.test.ts` 消除跨包类型引用后单独重跑 **1 pass, 0 fail, 37 expect()**（29.83s）。 |
| 2 | `bun test src/harness/acp/acpAdapter.test.ts`（`packages/chat-runtime`） | **PASS** | **224 pass, 0 fail, 549 expect()**（含严格恢复回归及 Claude/Codex/Gemini 等既有 ACP Agent 全套回归）。 |
| 3 | `bun test` 桌面端 6 个核心套件（`remote-ide-connector`、`useTargetMachine`、`environmentMachines`、`environmentSwitch.utils`、`YanhuoCoderEngineCard`、`isNonRetryableResumeError`）+ 2 个环境存储套件（`environmentWorkspaceStore`、`useEnvironmentHostProjects.utils`） | **PASS** | 合计 **74 pass, 0 fail, 254 expect()**（65 pass + 9 pass）。 |
| 4 | `bun packages/host-service/scripts/level3-linux-host-acceptance.mjs --cli ../yanhuo-coder/dist-candidate-20261219/windows-x64/yanhuo.exe --manifest ../yanhuo-coder/dist-candidate-20261219/windows-x64/build-manifest.json` | **PASS** | **13/13 checks PASS**，`ok: true`，`decoyRequests: 0`，同工作区 ID `yc-bdc8e3886c831301` 一致且历史验证通过，跨工作区 `dead` 且增量 `0`。 |
| 5 | 外部父进程污染注入实测（注入 `YANHUO_CODER_PROVIDERS` / `YANHUO_MODEL_PROXY_PROVIDERS` / `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `ANTHROPIC_API_KEY` 后运行上述脚本） | **PASS** | Exit code 0，`ok: true`，`externalDecoyHits: 0`，`internalDecoyHits: 0`，`targetMockRequests: 7`。 |
| 6 | 显式无效 CLI 负例实测（`--cli /nonexistent/path/yanhuo-invalid.exe`） | **PASS（预期失败拦截）** | Exit code 1，`ok: false`，立即报错并拒绝回退旧 `dist/` 或系统安装，`decoyRequests: 0`。 |
| 7 | `bun run check:i18n`（`paradev-build` 根目录） | **PASS** | Exit code 0；18 个 `SUPPORTED_LOCALES` 共 8290 条文案 **0 missing**；`lingui compile --strict` 与 `check-compiled-ids.ts`（557 file builds）全通过。 |
| 8 | `bun run --cwd packages/host-service typecheck` | **PASS** | Exit code 0，**0 errors**。 |
| 9 | `/c/Go/bin/go.exe test ./internal/control/... -run "TestHostWorkspace\|TestResolveBotEnvironment\|TestRelayChatV3"`（`yanhuo-remote-v2`） | **PASS** | Exit code 0。 |
| 10 | `bun run --cwd packages/chat-runtime typecheck` | **FAIL（既有非本任务文件）** | 仅 1 处错误：`src/commands/commands/commandsRecovery.test.ts(504,13): error TS2554: Expected 1 arguments, but got 0.`（该文件未由本任务修改，属其他 Agent 既有测试改动；本任务修改的 `acpAdapter.ts` / `acpAdapter.test.ts` **0 errors**）。 |
| 11 | `bun run --cwd apps/desktop typecheck` | **FAIL（4 处既有非本任务测试文件）** | 仅 4 处既有测试文件错误：`hostLiveQuery.hook.test.tsx(77,24)`、`useDiffStats.test.tsx(103,22)`、`useGitStatus.test.tsx(92,22)`、`StoredChatTranscript.test.tsx(111,22)`（均未由本任务修改，不越权改动；本任务全部修改与新增桌面文件包括 `EnvironmentSwitcher.tsx`、`environmentSwitch.utils.ts`、`AcpChatPane.tsx`、`useTargetMachine.ts`、`YanhuoCoderEngineCard.tsx` 等 **0 errors**）。 |
| 12 | 真实 Linux x64 Level 3 集成验收（由 Linux Agent 在 Ubuntu 24.04.5 LTS 执行，报告见 `docs/yanhuo-coder-level3-linux-report-20261219.json`） | **PASS（交叉引用实机证据）** | **46 pass, 0 fail, 0 blocked**；真实 `node host-service.js` + 候选 Linux x64 `yanhuo`（SHA-256 `6b6aa917...`），`decoyMockRequestCount: 0`。 |

---

## 10. Level 3、Level 4、Level 5 的实际状态

| 级别 | 定义 | 当前状态 | 事实依据 |
| --- | --- | --- | --- |
| **Level 3** | 远程 Linux Host Service 启动独立 Linux `yanhuo acp` 并完成完整 ACP、文件、终端、审批、取消、重启恢复、跨工作区拒绝与模型隔离 | **PASS（已在真实 Linux x64 46/46 实测通过 + Windows 双 Host 边界与脚本 100% 通过）** | `docs/yanhuo-coder-level3-linux-report-20261219.json`（Ubuntu 24.04.5 LTS，46/46 PASS，0 FAIL，诱饵 0 请求）+ 本轮 Windows 实测（`yanhuoTwoHostBoundary.test.ts`、`level3-linux-host-acceptance.mjs` 全部 PASS）。 |
| **Level 4** | 真实 Electron 桌面 IDE 界面（CDP/实机操作）经现有远程连接/中继接管真实远端 Linux Host Service 上的独立 CLI（16 项全流程） | **PARTIAL / 实机桌面+云端联调 BLOCKED** | **已完成并实测通过部分**：桌面侧路由、自动工作区切换、离线禁回退、不可重试恢复分类、多机独立引擎设置单测全绿；`yanhuoLevel4DesktopTakeover.test.ts` 已通过双真实 Host Service + 候选 CLI + 真实 HTTP/WebSocket 客户端验证全部 16 项后端协议与隔离行为。<br>**未完成/阻塞部分**：尚未启动独立开发态 Electron 桌面窗口经真实 `controld` + 真实 SSH 远端 Linux 测试机完成真人/CDP 端到端 UI 操作验收（不将双 Host 本地实测冒充真实云端桌面联调）。 |
| **Level 5** | 云端「烟火 Bot」（`controld` `host-workspace` 模式）与桌面端共同接管同一远端 Linux `yanhuo acp` 会话 | **BLOCKED（代码与单测就绪，缺实机联调栈）** | `yanhuo-remote-v2/internal/control` Go 测试通过，Host Service 重启后同一 `harnessSessionId` 可被不同客户端接管已实测；缺少在线非生产 `controld` + 远端 Linux 测试机 + Bot 通道实机联调。 |

---

## 11. 未完成事项及明确阻塞原因

1. **真实 Electron 桌面 UI（CDP）+ 在线 `controld` + 非生产 Linux SSH 主机端到端联调（Level 4 实机闭环）**：
   - **当前阻塞证据**：本轮实测本机开发后端栈端口 `127.0.0.1:3001`、`4735`、`4879`、`4881` 全部返回 `ECONNREFUSED`（本地桌面自宿主后端未运行）；同时仓库红线禁止修改生产服务器配置、禁止使用真实付费推理、禁止覆盖正式桌面客户端 `%LOCALAPPDATA%\Programs\YanhuoRemote`。
   - **解除阻塞所需的外部条件**：
     1. 启动本地非生产 `controld` 与桌面自宿主后端（例如独立开发环境变量下启动 `start-backend.cmd` 并设置独立 `SUPERSET_WORKSPACE_NAME` 避免干扰正式客户端）；
     2. 提供一台非生产 Linux x64/arm64 测试机的 SSH 连接信息（并已放入 `dist-candidate-20261219/linux-x64/yanhuo` 及本地回环 mock 或非付费测试模型）；
     3. 在取消 `ELECTRON_RUN_AS_NODE` 后使用独立开发目录启动 `paradev-build/apps/desktop`（`RENDERER_REMOTE_DEBUG_PORT`）通过 CDP 逐项实操验证 16 项 UI 交互（本机 Project A ↔ 云端 Project B 切换、云端改文件不影响 A、审批弹窗拒绝/允许、关窗重开不中断云端任务、主动点取消终止、断网/云端离线不回退本机）。
2. **其他 Agent 既有测试文件中的 TypeScript 类型报错（共 5 处）**：
   - `packages/chat-runtime/src/commands/commands/commandsRecovery.test.ts:504`（1 处）；
   - `apps/desktop` 中 4 个既有测试文件（`hostLiveQuery.hook.test.tsx`、`useDiffStats.test.tsx`、`useGitStatus.test.tsx`、`StoredChatTranscript.test.tsx`）。
   - 因约束不得越权改动其他 Agent 的工作成果，本轮未修改上述 5 个文件；待对应分支合并/修复后，全仓 `typecheck` 即可全绿。
3. **正式 `yanhuo-coder/dist/` 三端统一发布与真实付费模型烟雾验证**：
   - 本轮严格保留 `dist-candidate-20261219/` 与原 `dist/` 不做覆盖，且零真实付费推理；正式切流前需按第 1.3 节独立构建与校验方案统一 `dist/` 并由人工在授权测试账号下完成真实模型冒烟。

---

## 附录：关键复测命令

```bash
# 1. Host Service 全部核心与 Level 3/Level 4 测试（121 tests）
cd "D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\paradev-build\packages\host-service"
bun test src/chat-v3/acpLaunch.test.ts src/chat-v3/yanhuoCoderEngine.test.ts src/chat-v3/yanhuoCoderOwnership.test.ts src/chat-v3/yanhuoTwoHostBoundary.test.ts src/chat-v3/yanhuoLevel4DesktopTakeover.test.ts src/trpc/router/agents/agents.test.ts

# 2. Chat Runtime ACP 严格恢复与多 Agent 兼容回归（224 tests）
cd "D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\paradev-build\packages\chat-runtime"
bun test src/harness/acp/acpAdapter.test.ts

# 3. 桌面端机器路由 / 环境切换 / 引擎卡片 / 严格恢复错误分类测试（74 tests）
cd "D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\paradev-build\apps\desktop"
bun test \
  src/main/lib/remote-ide-connector.test.ts \
  src/renderer/hooks/host-service/useTargetMachine/useTargetMachine.test.ts \
  src/renderer/routes/_authenticated/_dashboard/utils/environmentMachines/environmentMachines.test.ts \
  src/renderer/routes/_authenticated/_dashboard/components/NavigationRail/components/EnvironmentSwitcher/environmentSwitch.utils.test.ts \
  src/renderer/routes/_authenticated/_dashboard/components/NavigationRail/stores/environmentWorkspaceStore/environmentWorkspaceStore.test.ts \
  src/renderer/routes/_authenticated/_dashboard/hooks/useEnvironmentHostProjects/useEnvironmentHostProjects.utils.test.ts \
  src/renderer/routes/_authenticated/settings/agents/components/AgentsSettings/components/AgentDetail/components/YanhuoCoderEngineCard/YanhuoCoderEngineCard.test.tsx \
  'src/renderer/routes/_authenticated/_dashboard/workspace/$workspaceId/hooks/usePaneRegistry/components/ChatPane/components/AcpChatPane/utils/isNonRetryableResumeError/isNonRetryableResumeError.test.ts'

# 4. Level 3 候选 CLI + 诱饵隔离 + 同/跨工作区对照验收脚本
cd "D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\paradev-build"
bun packages/host-service/scripts/level3-linux-host-acceptance.mjs \
  --cli ../yanhuo-coder/dist-candidate-20261219/windows-x64/yanhuo.exe \
  --manifest ../yanhuo-coder/dist-candidate-20261219/windows-x64/build-manifest.json

# 5. i18n 严格校验 & Host Service Typecheck
bun run check:i18n
bun run --cwd packages/host-service typecheck
```
