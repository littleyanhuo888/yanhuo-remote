# Yanhuo Remote 最终集成报告（主 Agent 最终集成与交付汇总）

- **报告任务**：`t-034cfb82`（角色：集成报告助手；主 Agent 最终集成与交付汇总）
- **报告时间**：2026-12-20 00:50（Asia/Shanghai）
- **工程工作区**：`D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote`（下文记为 `<REPO>`）
- **本任务隔离工作树**：`<REPO>\.worktrees\t-034cfb82`（分支 `task/t-034cfb82`，基线 `8ddb2849`）
- **机器可读附件**：[yanhuo-remote-final-integration-report.json](yanhuo-remote-final-integration-report.json)
- **报告范围**：汇总本轮的构建、Linux 真机、Level 4 真实 Electron 桌面、Level 5 真实 Bot 后端、独立质量验收与测试卫生收尾成果；数据来源于各交付件和原始证据，并由本任务重新计算关键 SHA-256、核对路径/数量、以及通过只读 SSH 核对 Linux 测试环境当前状态。
- **红线声明**：本任务及其汇总的交付未执行 `git commit` / `git push` / `git reset`；未安装或覆盖 `%LOCALAPPDATA%\Programs\YanhuoRemote` 正式客户端；未调用真实付费模型；未改动其他子 Agent 的业务代码；未向真实联系人发送消息；未修改生产服务器配置；未开放公网端口。

> **路径与链接约定**：本报告现位于主检出 `docs/`（与 worktree `.worktrees\t-034cfb82\docs\` 中的副本内容一致，仅相对链接按位置适配）；文中所有相对链接均按主检出 `docs\` 位置编写并已核对可解析：`./` 指向主检出 `docs/`，`../paradev-build/` 指向构建目录。`yanhuo-level4-desktop-real.md/.json`、`level4-desktop-evidence/`（88 张截图 + 9 份日志）、`yanhuo-level5-bot-takeover.md` 与 `yanhuo-level5-bot-takeover-evidence-20261219.json` 已从对应 worktree 原样同步至主检出 `docs/`（SHA-256 逐文件一致）；原始工具目录仍位于 `.worktrees\t-e8eb8439\tools\level4-desktop\`，其他子 Agent 的原始 worktree 交付件保留不动。
>
> **脱敏约定**：全文与 JSON 不含 PSK、Token、API Key、真实公网 IP；`127.0.0.1` 均为回环地址；测试机以已授权别名 `yanhuo001.boxd` / `yanhuo001` 表示，凭据仅保存在测试机本地 `state/host.env`（未复制）。

---

## 0. 执行结论（先读）

| 级别 | 结论 | 核心理由与边界 |
| --- | --- | --- |
| **Level 1** Linux 独立 CLI 运行 | **PASS** | 候选 Linux x64 CLI `yanhuo 0.2.0` 在真实 Ubuntu 24.04 x64 测试机启动、doctor 与 ACP 通信正常；CLI 全量 406/406、ConPTY 6/6（修复后连续 3 轮）。 |
| **Level 2** Linux 原生 ACP v2 通信 | **PASS** | 真实 Linux Host Service 经 ACP Adapter 拉起 `yanhuo acp`，`session/new`、`session/resume`、模型/推理强度线级核对、真实 WS 流式输出通过（Level 3 `B1–B10`）。 |
| **Level 3** 真实 Linux Host Service 接管独立 CLI | **PASS** | 真实 Linux Level 3 46/46 PASS；真实交互 PTY 8/8 PASS；P1-2 清理/停止安全自测 8/8 PASS；诱饵模型 0 请求。 |
| **Level 4** 真实 Windows Electron IDE 接管真实 Linux 工作区与 Agent | **PASS（25/25，含说明）** | 真实完整 Electron IDE（`electron-vite dev` + CDP，隔离 home）经真实 `RemoteIdeConnector` SSH 通道接管真实 Linux Host + 独立 CLI，25 项全 PASS；但第 25 项是在真实渲染进程内用桌面自身 `chatTransportFor` 触发（非鼠标点击入口），且证据来自开发版 Electron，不是 `.cache` 打包测试版。 |
| **Level 5** 真实 Bot 后端与桌面接管同一远端 Agent 会话 | **PARTIAL** | 真实 `controld` 后端 + 真实 Linux Host + 与桌面同一 Chat Runtime / 同一 CLI 会话，场景 A–F 全部 PASS；但**真实消息平台 NOT TESTED**，Electron UI 反向接管 Bot 会话未作为端到端 UI 用例验证，桌面端由 Level 4/后续验收覆盖。 |
| 正式桌面更新准备度 | **有条件达到“准备”条件，未达到直接发布/安装条件** | 架构与核心链路已具备候选基础；正式发布前必须完成“打包版重建（含 P0 修复）+ 复验、Level 5 代码合入主工作区、安装包/回滚方案、旧缓存清理、共享测试机恢复”等前置项（见 §16–17）。 |

**本任务新发现（必须纳入发布/复跑决策）**：

1. **Electron 隔离测试版早于 Level 4 的 P0 修复构建**：测试版 `BUILD-MANIFEST.json` 的 `builtAt=2026-12-19T13:38:08.040Z`（上海 21:38），`app.asar` 修改时间 21:37:59；而 `hostLiveQuery.ts` 的 React Compiler P0 修复修改时间为 22:45:30。**因此 `.cache/yanhuo-electron-test-20261219` 打包件不含该 P0 修复，发布前必须重新构建并重跑冒烟/关键回归。**
2. **共享 Linux 测试机的 `bin/yanhuo` 再次缺失**：除 22:00:03（上海）首次外部删除并恢复外，只读 SSH 核对发现 `bin/` 目录 mtime 为 **2026-12-19 15:00:03.721Z（上海 23:00:03）**，当前只剩 `build-manifest.json`。共享 Host / Host Worker / PTY Daemon 哈希与进程仍正常（Host PID 1137897、PTY PID 1137934、mock PID 1137987，仅回环监听 `127.0.0.1:14879`/`127.0.0.1:33679`，磁盘上 Host/Worker/PTY 哈希正确），桌面自有运行目录 `~/.yanhuo-ide/bin/yanhuo` 仍存在且哈希正确。Level 5 最终重跑发生在 22:45–22:49，早于第二次缺失；复跑 Level 5 前必须先恢复共享 CLI。
3. **独立验收报告未覆盖后续改动**：`t-54a4d6be` 的独立验收完成于 21:54（Level 4/5 文档尚未交付），其结论已被后续 Level 4/5 交付推进；Level 4 的 `hostLiveQuery` P0 修复（22:45）与 Agent 6 的测试卫生修复均在独立验收之后，**独立验收未覆盖，建议列为发布前复验项**。

---

## 1. 最终真实系统架构图

以下为**本轮实际验证到**的最终架构。桌面端唯一代码源为 `paradev-build/apps/desktop`；`yanhuo-remote-v2/web` 仅用于手机/浏览器远程访问，未覆盖桌面端。

```text
                         ┌──────────────────────────────┐
                         │        桌面 IDE (Windows)     │
                         │  Electron Renderer (React UI) │
                         │  ├─ 工作区/文件树/Git/编辑器   │
                         │  ├─ 独立 xterm 终端面板        │
                         │  └─ 聊天面板 / 审批卡片        │
                         └──────────────┬───────────────┘
                                        │ IPC / tRPC / chatTransportFor
                         ┌──────────────┴───────────────┐
                         │ Electron Main Process         │
                         │ ├─ RemoteIdeConnector         │
                         │ │   （SSH 探针/部署/隧道/校验）│
                         │ ├─ 资源完整性校验             │
                         │ └─ 远端模型反向代理           │
                         └───────┬──────────────┬───────┘
                                 │              │
                 内置 controld  │              │ 真实 SSH 通道（已授权测试机）
                 (127.0.0.1:4881)              │
                                 │              ▼
        ┌────────────────────────┴───┐   ┌─────────────────────────────────────┐
        │  Windows 本机 Host Service │   │   Linux 云端测试机 (Ubuntu 24.04)   │
        │  Chat Runtime / ACP Adapter │   │   Host Service（仅 127.0.0.1 监听）  │
        │  ├─ 本机 builtin 引擎       │   │   ├─ chat-v3 HTTP + WS 流           │
        │  ├─ 本机 Yanhuo CLI / 其他  │   │   ├─ Chat Runtime + Host Worker     │
        │  └─ 本机 Project A 工作区   │   │   ├─ PTY Daemon + SQLite 迁移       │
        └────────────┬───────────────┘   │   └─ ACP Adapter                    │
                     │                   │        └─ yanhuo acp (独立 CLI)     │
                     │                   │             └─ Project B / B2       │
                     │                   └──────────────┬──────────────────────┘
                     │                                  ▲
                     │ 桌面反向模型代理                  │ relay / /v2/control 长连接隧道
                     ▼                                  │ （宿主端 stream:dial）
        ┌──────────────────────────────┐   ┌────────────┴──────────────────────┐
        │ 回环模拟模型（零付费）        │   │  Bot / 远程通道                    │
        │ Windows 127.0.0.1:47891      │   │  Bot 客户端 ──HTTP/tRPC──▶ controld│
        │ Linux   127.0.0.1:33679      │   │  controld agent.* ─▶ relay ─▶ Host │
        └──────────────────────────────┘   │  （与桌面同一 chat-v3 / CLI 会话）  │
                                           └───────────────────────────────────┘
```

**实际部署实例（相互隔离）**：

| 实例 | 位置 | 说明 |
| --- | --- | --- |
| Windows 本地 Host | 桌面内嵌/托管 | Level 4 本机 Project A、本机会话；Local A 与云端隔离 |
| Level 4 桌面部署的 Linux Host | 测试机 `~/.yanhuo-ide/releases/5d4397d3…/`（`machineId=ef99a23beb8f0c656e728a459e1d82bd`） | Level 4 专用，仅回环监听 + 反向隧道；独立 CLI `/home/boxd/.yanhuo-ide/bin/yanhuo`（`6b6aa917…`） |
| 共享 Linux 联调 Host | 测试机 `/tmp/yanhuo-level3-linux/`（`machineId=linux-l4-dev-01`，`127.0.0.1:14879`） | Level 3 46/46、PTY 8/8、Level 5 场景 A–F 使用；回环 mock `127.0.0.1:33679` |
| Level 5 Bot 控制面 | 本机进程内真实 `controld` + loopback relay | 测试侧实现 Host 端 `/v2/control` 协议的转发桥，逐帧转发至真实 Linux Host；未用模拟 `clientId` 冒充 Bot |

**验证边界**：模型层全部使用本机/Linux 回环 mock（OpenAI-compatible SSE），未调用真实付费模型；真实外部消息平台（Telegram/Discord/飞书等）通道未部署、未验证。

---

## 2. 各子 Agent 任务完成情况

| 任务 / 角色 | 结论 | 主要交付与核验 |
| --- | --- | --- |
| `t-d63eea86` 子 Agent 1：构建、桌面发行包与资源一致性 | **DONE** | 定位并修复 P0-1（`dist` 陈旧且复制无门禁）；构建 manifest、复制/校验门禁、运行时完整性校验、隔离测试版构建脚本、Linux 运行包打包脚本；构建一致性测试 10/10；产出完整 Electron 测试版与 Linux 运行包；[构建审计](./yanhuo-build-runtime-audit.md)。 |
| `t-91d57e3d` 子 Agent 2：Linux 真机部署与远程基础设施 | **DONE / 环境 READY（但 CLI 当前缺失，见 §15）** | 隔离测试环境与启停/清理/自测脚本；P1-2 清理/停止加固；真实 Linux Level 3 **46/46 PASS**、PTY **8/8 PASS**、preflight 自测 **8/8 PASS**；[集成文档](./yanhuo-linux-host-integration.md)、[实测报告](./yanhuo-linux-real-test-report-20261219.md) 及原始 JSON；记录 22:00 外部删除与恢复。 |
| `t-e8eb8439` 子 Agent 3：桌面双工作区与 Level 4 真实验收 | **DONE（Level 4 PASS 25/25，含说明）** | 真实 Electron IDE 25 项 UI 实操；发现并修复 React Compiler 导致 Host 永久不可达的 P0（`hostLiveQuery.ts`，+2 回归测试）；增强隔离 home；[Level 4 报告](./yanhuo-level4-desktop-real.md)、[JSON](./yanhuo-level4-desktop-real.json)、88 张截图 + 9 份日志、`tools/level4-desktop/`。代码修复落在主检出 `paradev-build`；报告/证据已同步到主检出 `docs/`，取证工具仍在 worktree。 |
| `t-ab7166d4` 子 Agent 4：Bot 共享云端会话与 Level 5 接管 | **DONE（Level 5 PARTIAL）** | 审计 Bot 真实执行链；实现 `attachHostSession` 等接管接口、审批仲裁/去重、幂等与权限校验；Go 回归与真实 Linux Host 场景 A–F 全部 PASS；[Level 5 报告](./yanhuo-level5-bot-takeover.md)、[证据 JSON](./yanhuo-level5-bot-takeover-evidence-20261219.json)。**代码仍在 worktree，未合入主工作区**。 |
| `t-54a4d6be` 子 Agent 5：独立质量验收与工程收尾 | **DONE（截至 21:54 时点）** | 修复 5 处 TypeScript 测试夹具错误；4 个 typecheck、Host 121/121、ACP 224/224、Desktop 74/74、CLI 406/406、ConPTY 6/6、i18n、构建一致性等 12 项检查 PASS；独立复核 Linux 交付与 46/46、8/8、8/8；[独立验收报告](./yanhuo-final-independent-audit.md)。**Level 4/5 当时尚在进行，后续改动未覆盖。** |
| `t-55e58dae` 子 Agent 6：测试工程收尾 | **DONE** | 修复 CLI / chat-runtime / Host 测试临时目录泄漏（修复后单轮增量 0）；ConPTY 等待 5s→15s、清理健壮化并连续 3×6/6 PASS；修正 3 处文档计数；[测试卫生报告](./yanhuo-test-hygiene-conpty-recheck-20261219.md) 与 13 份原始日志。 |
| `t-034cfb82` 集成报告助手（本任务） | **DONE** | 新增本报告与机器可读 JSON；重新计算关键产物哈希、核对路径/数量/证据索引，只读 SSH 复核 Linux 环境，汇总 17 项交付内容。 |

---

## 3. 修改 / 新增文件清单

> 说明：外层仓库与 `paradev-build` 在本轮开工前已有大量共享 WIP（主检出开工时 60 项未提交改动；`paradev-build` 还有前轮 `.tmp-*` 等未跟踪文件）。下表只列本轮各子 Agent 交付所声明并经交叉核对的**本轮修改/新增**，不把历史 WIP 算作本轮成果。所有改动均未 commit。

### 3.1 子 Agent 1（构建与资源一致性）

`paradev-build` 修改：
- `packages/host-service/build.ts`
- `packages/pty-daemon/build.ts`
- `packages/host-service/scripts/level3-linux-stage.ts`（后续由 Agent 2 补充 `--out-dir` 防护）
- `apps/desktop/scripts/copy-remote-host-service.ts`
- `apps/desktop/scripts/check-runtime-dependencies.ts`
- `apps/desktop/scripts/validate-native-runtime.ts`
- `apps/desktop/src/main/lib/remote-ide-connector.ts`（仅资源解析/导入部分；后续 Agent 3 又加 2 行隔离 home 逻辑）
- `apps/desktop/package.json`（scripts）

新增：
- `packages/host-service/scripts/runtime-build-manifest.ts`
- `packages/host-service/scripts/yanhuo-linux-runtime-pack.ts`
- `apps/desktop/scripts/check-remote-host-runtime.ts`
- `apps/desktop/scripts/copy-remote-host-service.test.ts`
- `apps/desktop/scripts/build-isolated-test-edition.ts`
- `apps/desktop/src/main/lib/remote-host-runtime-manifest.ts`
- `docs/yanhuo-build-runtime-audit.md`

构建输出（未跟踪/忽略）：`packages/host-service/dist/*`、`packages/pty-daemon/dist/*`、`apps/desktop/dist/resources/remote-host/`、`.yanhuo-build/yanhuo-linux-stage-20261219/` 与 `.tgz`、`apps/desktop/.cache/yanhuo-electron-test-20261219/`。

### 3.2 子 Agent 2（Linux 联调基础设施）

修改/新增（`paradev-build/packages/host-service/scripts/`）：
- `level3-linux-stage.ts`（`--out-dir` 归属与递归删除防护）
- `level3-linux-preflight.sh`（全生命周期加固 + 负向 `selftest`）
- `level3-linux-real-integration.mjs`（根归属校验、run 标识、随机 `ORGANIZATION_ID`、精确回收本轮 daemon）
- `level3-linux-deploy.ps1`（新增）
- `level3-linux-pty-terminal.mjs`（新增）
- `level3-linux-mock-provider.mjs`（新增）

文档与 JSON：`docs/yanhuo-linux-host-integration.md`、`docs/yanhuo-linux-real-test-report-20261219.md`、`docs/yanhuo-linux-level3-report-20261219.json`、`docs/yanhuo-linux-pty-report-20261219.json`、`docs/yanhuo-linux-preflight-selftest-20261219.json`、`docs/yanhuo-linux-restore-probe-20261219.json`。

### 3.3 子 Agent 3（Level 4）

- `paradev-build/apps/desktop/src/renderer/hooks/host-service/hostLiveQuery/hostLiveQuery.ts`（P0 React Compiler 快照修复）
- `paradev-build/apps/desktop/src/renderer/hooks/host-service/hostLiveQuery/hostLiveQuery.test.ts`（+2 回归测试；该目录在主检出为未跟踪）
- `paradev-build/apps/desktop/src/main/lib/local-control-plane.ts`（`YANHUO_DESKTOP_HOME` 隔离）
- `paradev-build/apps/desktop/src/main/lib/remote-ide-connector.ts`（`remote-ide-connectors.json` home 隔离 2 行）
- worktree `t-e8eb8439` 新增：`tools/level4-desktop/`（18 个启动/CDP/mock/取证脚本）、`docs/yanhuo-level4-desktop-real.md`、`docs/yanhuo-level4-desktop-real.json`、`docs/level4-desktop-evidence/screenshots/`（88 张）、`docs/level4-desktop-evidence/logs/`（9 份）。

### 3.4 子 Agent 4（Level 5，仍在 worktree `t-ab7166d4`，未合入主工作区）

修改（`yanhuo-remote-v2/internal/control/`）：
- `agents.go`、`bot_llm.go`、`host_workspace_runtime.go`、`hostagent_client.go`、`trpc.go`、`host_workspace_test.go`

新增：
- `yanhuo-remote-v2/internal/control/host_session_takeover.go`
- `yanhuo-remote-v2/internal/control/host_session_takeover_test.go`
- `yanhuo-remote-v2/internal/control/host_session_takeover_real_test.go`
- `yanhuo-remote-v2/internal/control/host_session_takeover_probe_test.go`
- `docs/yanhuo-level5-bot-takeover.md`、`docs/yanhuo-level5-bot-takeover-evidence-20261219.json`

### 3.5 子 Agent 5（独立验收）

修改 5 个测试夹具（主检出 `paradev-build`）：
- `packages/chat-runtime/src/commands/commands/commandsRecovery.test.ts`
- `apps/desktop/src/renderer/hooks/host-service/hostLiveQuery/hostLiveQuery.hook.test.tsx`
- `apps/desktop/src/renderer/hooks/host-service/useDiffStats/useDiffStats.test.tsx`
- `apps/desktop/src/renderer/hooks/host-service/useGitStatus/useGitStatus.test.tsx`
- `apps/desktop/src/renderer/routes/_authenticated/_dashboard/workspace/$workspaceId/components/StoredChatTranscript/StoredChatTranscript.test.tsx`

新增：`docs/yanhuo-final-independent-audit.md`；原始日志在 `t-54a4d6be/.audit-tmp/`（未跟踪）。

### 3.6 子 Agent 6（测试卫生与 ConPTY 复验）

`yanhuo-coder`：
- 新增 `tests/helpers/tempDirs.ts`
- 修改 `tests/helpers/mockAcpAgent.ts`
- 接入受跟踪临时目录清理的 23 个测试/压力/基准脚本文件（`tests/unit/` 11 个、`tests/integration/` 10 个、`tests/stress/context-stress.ts`、`tests/benchmarks/harness.test.ts`；另含 `tests/helpers/tempDirs.ts` 辅助模块）
- `scripts/windows-pty-acceptance.py`（等待 15s、清理重试、spawn 失败清理、进程终止等待）

`paradev-build`：
- `packages/chat-runtime/src/testing/testRuntime/testRuntime.ts`、`.../testRuntime/index.ts`
- `packages/chat-runtime/src/commands/commands/commandsRecovery.test.ts`
- `packages/host-service/src/chat-v3/acpLaunch.test.ts`
- `packages/host-service/src/trpc/router/agents/agents.test.ts`
- `packages/host-service/test/helpers/createTestHost.ts`、`test/helpers/git-fixture.ts`

文档：`docs/yanhuo-test-hygiene-conpty-recheck-20261219.md`、`docs/evidence-test-hygiene-20261219/`（13 份日志）；并修正主检出构建审计与 Linux 实测报告中的 3 处计数（见 §15）。

### 3.7 本任务新增

- `docs/yanhuo-remote-final-integration-report.md`（本文件）
- `docs/yanhuo-remote-final-integration-report.json`

---

## 4. 本地、云端与 Bot 的真实调用链

### 4.1 本地（Windows 本机）

```text
Electron Renderer（工作区/聊天/终端/审批 UI）
  → IPC / tRPC（桌面主进程）
  → 内置 controld（127.0.0.1:4881）
  → 本机 Host Service（桌面托管）
  → Chat Runtime → ACP Adapter → 本机 builtin / Yanhuo CLI / 其他 ACP Agent
  → 本机 Project A 工作区（文件/Git/终端/会话/模型配置独立）
  → 回环模拟模型 127.0.0.1:47891（Level 4 本机侧）
```

Level 4 实测：本地 Project A（`%LOCALAPPDATA%\YanhuoLevel4Test\project-a-src`，分支 `local-a`，标记 `A_e9c169d3341f4a8c`，含 `a-only.txt`）通过应用内 UI 导入/创建工作区 `d49464cf-…`，流式回复正常（mock 请求 #1）。

### 4.2 云端（真实 Electron 桌面 → 真实 Linux Host）

```text
Electron Renderer（真实 UI；CDP 9229；隔离 home）
  → Electron Main：RemoteIdeConnector
      ├─ SSH 探针/部署/校验 remote-host 运行包（SHA-256 门禁）
      ├─ 远端启动 Host Service（仅 127.0.0.1 监听）
      └─ SSH 反向隧道 / 内置 controld relay 通路
  → 真实 Linux Host Service（~/.yanhuo-ide/releases/5d4397d3…）
  → chat-v3 HTTP/WS → Chat Runtime → Host Worker / PTY Daemon
  → ACP Adapter → /home/boxd/.yanhuo-ide/bin/yanhuo acp
  → 云端工作区 /tmp/yanhuo-level4-desktop/project-b（Project B，cloud-b）
      └─ 云端 Project B2：worktree 分支 pineapple-pink-0d47a269
  → 模型请求经桌面反向模型代理回到本机回环 mock 127.0.0.1:47891
```

关键实测事实：桌面部署的远端 Host/Worker/PTY 哈希与构建产物逐字节一致（`24e9a670…` / `d22c2bbf…` / `f4be1725…`）；桌面自有 CLI `~/.yanhuo-ide/bin/yanhuo` 为候选 Linux x64（`6b6aa917…`，`yanhuo 0.2.0`）；远端 `~/.yanhuo-ide` 运行目录约 1.1 GB，Host RSS 223–274 MB；桌面仅在隔离 home 读写连接器凭据（`YANHUO_DESKTOP_HOME` 覆盖）。

### 4.3 Bot（真实 `controld` 后端 → relay → 真实 Linux Host）

```text
Bot 客户端（隔离测试入口；真实消息平台 NOT TESTED）
  → HTTP/tRPC：controld agent.listHostSessions / hostSessionState / hostCatalog
               attachHostSession / hostTurnState / promptSession(chatSessionId) / respondToApproval / interruptTurn
  → controld：真实 Server 与 agent.* 代码路径
      ├─ runBotTurn：host-workspace 目标冻结进 agent_turns.execution_*
      └─ attachHostWorkspaceTurn：只读 Host journal + 跟随 Host 流，不新建模型工具循环
  → controld 内置 relay：/hosts/{org}:{machine}/...（/v2/control stream:dial）
  → 测试侧 relay 桥（实现 Host 端 /v2/control 协议：http:request/http:end + WS 双向转发，逐帧转发）
  → SSH 隧道 → 真实 Linux Host Service（共享环境 127.0.0.1:14879，machineId=linux-l4-dev-01）
  → chat-v3 → 同一 Chat Runtime → 同一 ACP 会话（harnessSessionId）→ 同一 Yanhuo CLI 进程
  → 云端工作区 /tmp/yanhuo-level5-bot/project-b
  → Linux 回环 mock 127.0.0.1:33679（零付费模型）
```

关键实测事实：最终重跑 `TestLevel5RealLinuxHostSharedSession` 用时 193.74s、`status=PASS`；经 relay 桥到达 Host 的请求计数 `createSession=1`、`prompt=2`、`respondToApproval=5`、`cancelTurn=6`、`streams=7`；没有 Bot 直连 Host 的旁路；`paidModelCalls=0`；`hostRestarts=0`。测试侧“桌面 actor”经同一隧道/同一 chat-v3 协议以桌面传输语义操作，但**不是 Electron UI**。

---

## 5. 完整 Electron 测试版路径

| 项目 | 值 |
| --- | --- |
| 可启动程序 | [YanhuoRemote.exe](../paradev-build/apps/desktop/.cache/yanhuo-electron-test-20261219/release/win-unpacked/YanhuoRemote.exe) |
| 绝对路径 | `<REPO>\paradev-build\apps\desktop\.cache\yanhuo-electron-test-20261219\release\win-unpacked\YanhuoRemote.exe` |
| 版本 / 形态 | win32-x64，桌面版本 2.0.12，解包目录测试版（`--dir win-unpacked`，约 752.3 MB 目录） |
| 隔离构建清单 | [BUILD-MANIFEST.json](../paradev-build/apps/desktop/.cache/yanhuo-electron-test-20261219/BUILD-MANIFEST.json)（3,424 B，`builtAt=2026-12-19T13:38:08.040Z`） |
| 文件清单 | [SHA256SUMS.txt](../paradev-build/apps/desktop/.cache/yanhuo-electron-test-20261219/SHA256SUMS.txt)（6,693 行） |
| `resources/app.asar` | 148,203,799 B（≈148 MB > 50 MB 门禁）；不含 `resources/app` 目录 |
| 打包内 remote-host | 144 个文件，与 `apps/desktop/dist/resources/remote-host` 逐字节一致；host `24e9a670…`、worker `d22c2bbf…`、pty `f4be1725…`、`runtime-manifest.json` `96f774cc…` |
| 启动冒烟 | 隔离 profile 启动通过，主窗口标题「烟火Remote」，退出后无残留；需移除 `ELECTRON_RUN_AS_NODE` 并隔离 `APPDATA`/`YANHUO_DESKTOP_HOME` 等 |
| 不当作交付物 | `paradev-build\.yanhuo-build\electron-test-20261219`（早期并发构建失败的残缺目录） |

**重要限制**：

1. **未生成 NSIS 安装包/自动更新清单**，本轮只产出解包测试目录；未执行正式安装。
2. **测试版早于 Level 4 P0 修复**（`builtAt` 13:38Z / `app.asar` 21:37:59 vs `hostLiveQuery.ts` 修复 22:45:30）。Level 4 的 25 项 UI 验收是在主检出 `electron-vite dev` 上完成的，不是在上述打包件上完成的。正式发布前须用 `build-isolated-test-edition.ts` 重新构建并复验（见 §15–17）。

---

## 6. Linux 完整运行包路径

| 项目 | 值 |
| --- | --- |
| 目录 | [yanhuo-linux-stage-20261219/](../paradev-build/.yanhuo-build/yanhuo-linux-stage-20261219) |
| 压缩包 | [yanhuo-linux-stage-20261219.tgz](../paradev-build/.yanhuo-build/yanhuo-linux-stage-20261219.tgz)（44,144,865 B，196 项） |
| 绝对目录 | `<REPO>\paradev-build\.yanhuo-build\yanhuo-linux-stage-20261219\` |
| 内容 | `bin/yanhuo`（候选 Linux x64 CLI）+ `bin/build-manifest.json`、`host-runtime/{host-service.js,host-worker.js,pty-daemon.js,package.json,build-manifest.json,drizzle/,chat-migrations/,agent-templates/}`（49 个模板文件）、`.yanhuo-stage-root.json`、`stage-manifest.json`、`SHA256SUMS.txt`（149 项） |
| 依赖策略 | 包内**不含** `node_modules` / `.node` / `.dll` / `.exe` / `.pdb`；`host-runtime/package.json` 声明 8 项 Linux 依赖，目标机执行 `npm install --omit=dev` 拉取 Linux x64 预构建（`@lydell/node-pty-linux-x64`、`better-sqlite3` linux-x64 等） |
| 部署实例 | 共享测试机 `/tmp/yanhuo-level3-linux/`（机器 ID `linux-l4-dev-01`，Host 仅回环 `127.0.0.1:14879`）；Level 3 / PTY / Level 5 在部署实例上实测通过 |
| 当前注意 | 共享测试机 `host-runtime/` 三件套与磁盘哈希一致、进程仍运行；**`bin/yanhuo` 当前缺失**（第二次外部删除 23:00:03，见 §15），恢复需从本包 `bin/yanhuo` 重新上传并执行 `preflight check`。桌面自有副本 `~/.yanhuo-ide/bin/yanhuo` 存在且哈希正确 |

---

## 7. CLI、Host 与 Worker 的 SHA-256

以下哈希均由本任务 2026-12-20 00:44–00:49 在主检出/构建产物上重新计算，与交付文档和 manifest 一致。

### 7.1 CLI 候选产物（`yanhuo-coder\dist-candidate-20261219`，未重建）

| 产物 | 大小（B） | SHA-256 |
| --- | ---: | --- |
| `linux-x64\yanhuo`（本轮实际部署/验收） | 91,236,320 | `6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961` |
| `windows-x64\yanhuo.exe` | 96,820,224 | `26e1c83aaf788232aa34c82daaea68568ad710abbae4666f0496ad1e636040e6` |
| `linux-arm64\yanhuo`（仅产物哈希校验，无实机） | 90,753,832 | `8912c80f37fb5e916ba44a77e99b26106adb869ec65e95e001d4cd1fc3b099d3` |
| `bundle\yanhuo.mjs` | 787,984 | `6396265859430f11f97eda831fccbf84aeafb0f2f9bd1962bcdbbfc1aab4f6c9` |
| 源码指纹 `sourceHash` | — | `ac18182f0d8d20a7f0df06ece7c1ad09a8bfad9bce1a1bd62b68c8a89d13990d` |

### 7.2 Host Service / Host Worker / PTY Daemon 与运行包

| 产物（构建目录 / 桌面资源 / Linux stage / 测试版内均同哈希） | 大小（B） | SHA-256 |
| --- | ---: | --- |
| `host-service.js` | 7,282,234 | `24e9a670e3b7b93edd07cd498234408875e5c9695296d5acb65578d8a656f04e` |
| `host-worker.js` | 751,111 | `d22c2bbf3039a51d7fe219551bb8f539243dd3b5aa0b334ee25b7f21cebb4196` |
| `pty-daemon.js` | 235,341 | `f4be1725ea3dcb31f4e0f671d7a70dad88a58a2e16b4f0ce147b92875505b199` |
| `runtime-manifest.json` | 29,524 | `96f774ccf4226002081afa8a4331cc623d9ef9ba45565ef57ebcefc9b353db23` |
| `host-service` `build-manifest.json` | 193,862 | `512893351cf62e94bb3711a99cf779e2153ead8c6253b578b0f0592739412619` |
| `pty-daemon` `build-manifest.json` | 8,661 | `f450ece1f57ec32b67b7049e211f68c268dd9e3e74e1bbb8bb51e7f2a74be607` |
| Linux stage `bin\yanhuo` | 91,236,320 | `6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961` |
| `yanhuo-linux-stage-20261219.tgz` | 44,144,865 | `63df780c47981f896d2f8ceaae9c78b5d509c0db65748c4f640b200037d56276` |
| `SHA256SUMS.txt`（Linux stage，149 项） | 17,599 | `38c86a66478166ad36d14b93788febbd768f5b00207d7116f62a73908c5f72e2` |
| `host-service` 源码指纹 / 构建标记 | — | `fde41831754869ce8228662a54ef065a750f6c92a1effa8dedb938c711512b78`；`yanhuoCoderEngineProbe=true`、`yanhuoCoderEngineSet=true`、`strictResume=true` |
| `pty-daemon` 源码指纹 | — | `9f0cc4c62505efd92e210b4666477402853b585b7fa7221b1ed321ac3d2f57ba` |

### 7.3 Electron 测试版与旧版对照

| 产物 | 大小（B） | SHA-256 |
| --- | ---: | --- |
| `YanhuoRemote.exe` | 246,024,192 | `b03997d0e3e6e53af7f6dddbc4c524f483d30d759a5ce5e9389435728100392f` |
| `resources\app.asar` | 148,203,799 | `6a9aeb7498c17ed0da4ee26c154d2c7bdf026f8f1f99bd2d5d9587b66299c400` |
| `BUILD-MANIFEST.json` | 3,424 | `ac376b20b033bcc90050aa468bd9572c8752cb8ce5aa8b6b1693f4d75dec3772` |
| `SHA256SUMS.txt`（Electron 测试版） | 790,361 | `c15382691883e1ce3747d1940abbe14cf01f34a87a8b72333736d02bc693a09c` |
| 旧版 Host（**正式安装目录** `%LOCALAPPDATA%\Programs\YanhuoRemote\...\host-service.js`） | 7,198,405 | `1f667f6f8d34dbaccf6629419f8188f131e478f070ff80336d9760c8a35ca4ab` |
| 旧版 Host（陈旧缓存 `apps\desktop\release\latest\win-unpacked\...\host-service.js`） | 7,198,405 | `1f667f6f8d34dbaccf6629419f8188f131e478f070ff80336d9760c8a35ca4ab` |

> 旧版 `1f667f…` 缺少 `yanhuoCoderEngineProbe`、`yanhuoCoderEngineSet`、`strictResume`；本任务用字符串检查确认正式安装目录与陈旧缓存三标识均为 false，新构建三标识均为 true。`check-remote-host-runtime.ts` 对正式安装目录预期 exit 1（缺 `runtime-manifest.json`）。

---

## 8. 真实桌面截图与跨机运行证据索引

- **证据根目录**：`docs\level4-desktop-evidence\`（已从 `.worktrees\t-e8eb8439\docs\level4-desktop-evidence\` 原样同步；相对链接：`./level4-desktop-evidence/`）
- **截图**：`screenshots/` 共 **88 张**（本任务实际计数）；关键证据映射见下；完整文件清单见 JSON `evidenceIndex.screenshotFiles`。
- **日志**：`logs/` 共 **9 份**：`results.json`（25 项逐条记录，timestamp 含完整证据键）、`remote-readbacks.jsonl`（53 条独立 SSH 只读核查）、`mock-model-requests.jsonl`（16 条回环模型请求，零付费）、`cross-workspace-resume.json`（第 25 项请求/拒绝原文与断言）、`metrics.json`、`main-process-filtered.log`、`console.jsonl`、`wslog-reload.json`、`wslog-reload2.json`。
- **工具**：`.worktrees\t-e8eb8439\tools\level4-desktop\`（18 个脚本，启动/CDP/mock/取证）。
- **跨机环境**：Windows 隔离 home `%LOCALAPPDATA%\YanhuoLevel4Test\home`；Linux Project B `/tmp/yanhuo-level4-desktop/project-b`；Project A 本地 `...\YanhuoLevel4Test\project-a-src`；远端部署 `~/.yanhuo-ide/releases/5d4397d3…`；独立 CLI `~/.yanhuo-ide/bin/yanhuo`。

| 验收项 | 关键截图 / 证据 | 跨机实测要点 |
| --- | --- | --- |
| 1 本地机器启动 | [15-workspace-a-opened.png](./level4-desktop-evidence/screenshots/15-workspace-a-opened.png) | 本机 controld + Host 启动、本地回环 mock 流式回复 |
| 2 选择云端机器 | [07-environment-switcher-connected.png](./level4-desktop-evidence/screenshots/07-environment-switcher-connected.png)、[17-cloud-machine-selected.png](./level4-desktop-evidence/screenshots/17-cloud-machine-selected.png) | SSH 通道建立、云端在线；首次部署 99.4 s，复用 Host 9.2 s |
| 3 自动加载远端工作区 | `23`–`25`、`30-cloud-files-pane.png` | 远端创建 project-b 与工作区 `faa4caaa-…`（cloud-b） |
| 4 项目列表独立 | 读取远端 host.db | 本机项目 A vs 云端项目 B；侧边栏仅显示目标机器项目 |
| 5 目录树自动更新 | `30`、`31`–`33` | 云端 Files 含 `b-only.txt`、无 `a-only.txt`；保存后 Changes +1→+2 |
| 6 打开/编辑/保存远端文件 | [31-cloud-shared-txt-open.png](./level4-desktop-evidence/screenshots/31-cloud-shared-txt-open.png)、[33-cloud-shared-txt-edited-saved.png](./level4-desktop-evidence/screenshots/33-cloud-shared-txt-edited-saved.png) | 追加 `edited via desktop UI L4_DESKTOP_EDIT_a1467368` 并 Ctrl+S |
| 7 独立远端读回 | `remote-readbacks.jsonl` | `shared.txt` SHA-256 `c249482ac33c63f3ee8f78704aacfcdb2de190d84728a681c31c3015ad63b5bf` |
| 8 本机同名文件不变 | 本机读取 | 本机 `shared.txt` 仍为 `A_e9c169d3341f4a8c`，无云端编辑行 |
| 9 Git 状态/分支/diff | [26-cloud-changes-tab.png](./level4-desktop-evidence/screenshots/26-cloud-changes-tab.png)、`27` | 分支 `cloud-b`、未暂存 `shared.txt`，与远端 git 读回一致 |
| 10 独立终端面板 | [35-cloud-terminal-commands.png](./level4-desktop-evidence/screenshots/35-cloud-terminal-commands.png) | 真实 xterm + 远端 pty-daemon：`pwd`、`uname -srm`、`hostname`、中文回显 |
| 11 选择目标机器独立 CLI | `37`–`43b`（含 [43b-engine-cli-active-probed.png](./level4-desktop-evidence/screenshots/43b-engine-cli-active-probed.png)） | 远端路径 `/home/boxd/.yanhuo-ide/bin/yanhuo`，版本 0.2.0，Doctor/ACP/模型/会话创建均通过 |
| 12 选择模型并创建新会话 | [48-new-chat-yanhuo-mock-model.png](./level4-desktop-evidence/screenshots/48-new-chat-yanhuo-mock-model.png) | `mock-model-v3 (loopback) High`；`harnessSessionId=yc-93dd1879832f77ed` |
| 13 实际流式输出 | [49-cloud-cli-session-streaming.png](./level4-desktop-evidence/screenshots/49-cloud-cli-session-streaming.png)、`58` | 本地/云端 SSE 分片；60 段慢流逐段显示 |
| 14 桌面发起文件修改 | [53-approval-allow-card.png](./level4-desktop-evidence/screenshots/53-approval-allow-card.png) | 远端 `yanhuo acp` 发起 `write_file`，桌面弹出审批卡片 |
| 15 审批拒绝 | [52-approval-denied.png](./level4-desktop-evidence/screenshots/52-approval-denied.png)、`52b` | `denied.txt` 远端不存在；本机也无该文件 |
| 16 审批允许 | [54-approval-allowed-result.png](./level4-desktop-evidence/screenshots/54-approval-allowed-result.png)、`54b` | 远端 `cloud-marker.txt` 内容 `L4_ALLOW_0cbf1344ab`（20 B）；本机无该文件 |
| 17 长命令取消 | `55`–`57` | `sleep 420` 进程树真实运行后被取消，远端 ps 确认无残留 |
| 18 网络异常断开 | [59-network-disconnected.png](./level4-desktop-evidence/screenshots/59-network-disconnected.png) | 强杀 SSH hop-1 后桌面显示断线，未回退本机 |
| 19 重连恢复原会话 | `60`–`62`、[62-history-verified-after-reconnect.png](./level4-desktop-evidence/screenshots/62-history-verified-after-reconnect.png) | 自动重连回原工作区/原会话；模型侧 `HISTORY_VERIFIED` 证明同一历史 |
| 20 关闭桌面远端继续 | 远端 ps 读回 | 23:56:48 关闭全部桌面进程；23:57:04、23:57:19 远端 Host/CLI/supervisor/sleep 仍存活 |
| 21 重启桌面接管 | `69`–`71`、[71-relaunch-takeover-running.png](./level4-desktop-evidence/screenshots/71-relaunch-takeover-running.png) | 复用既有远端 Host（`reusedHostEnv=true`），恢复待审批卡片/任务/原会话 |
| 22 切回本机 | [72-switched-back-local.png](./level4-desktop-evidence/screenshots/72-switched-back-local.png)、`79`–`80` | 回到本地工作区 `d49464cf-…` 并恢复本地会话；cloud→local 6.56 s、local→cloud 6.27 s |
| 23 云端离线禁回退 | `73`–`74`、[74-offline-cloud-click-no-fallback.png](./level4-desktop-evidence/screenshots/74-offline-cloud-click-no-fallback.png) | 离线云端显示断线/重试，未打开本地 Project A，本机 mock 无新增请求 |
| 24 三目标状态隔离 | `72`、`76`–`78` | 本地 A / 云端 B1（cloud-b 就地）/ 云端 B2（worktree 分支）文件、Git、会话互不串扰 |
| 25 跨工作区恢复拒绝 | `logs/cross-workspace-resume.json`、`remote-readbacks.jsonl` | B2 请求恢复 B1 会话被拒绝：`status=dead`、`harnessSessionId=null`、无替代会话、归属记录不变、mock 请求数不变；**通过真实渲染进程内 `chatTransportFor` 触发，非鼠标点击入口** |

代表截图（均来自上述 88 张真实窗口截图）：

![云端 CLI 会话流式输出与文件树](./level4-desktop-evidence/screenshots/49-cloud-cli-session-streaming.png)

![云端工作区独立终端面板执行 pwd/uname/hostname/中文](./level4-desktop-evidence/screenshots/35-cloud-terminal-commands.png)

![桌面审批拒绝与允许结果](./level4-desktop-evidence/screenshots/54-approval-allowed-result.png)

---

## 9. 文件与工作区隔离验证

| 验证项 | 结果 | 证据 |
| --- | --- | --- |
| 本地 Project A 与云端 Project B 同名文件不同内容 | **PASS** | `shared.txt`、`README.md`、`src/app.js`、`notes/中文笔记.md` 均同名不同内容；本地标记 `A_e9c169d3341f4a8c`、云端 `B_41a6fb3b4ee54487` |
| 编辑云端文件不影响本机同名文件 | **PASS** | 云端 `shared.txt` 追加桌面编辑行并保存；本机同名文件仍为 Project A 内容，无 `cloud-marker.txt` |
| 本地/云端项目列表独立 | **PASS** | 本机 `project-a-srcproject-a`，云端 `project-b`；切换环境仅显示目标机器项目 |
| 云端 A / 云端 B / 本地三目标隔离 | **PASS** | 本地 A（local-a、`a-only.txt`、本地会话）、云端 B1（cloud-b、改动 + marker）、云端 B2（worktree 分支、干净 Project B、独立会话）互不串扰 |
| 跨工作区恢复旧会话拒绝 | **PASS** | Level 3 `E-NEG-1`（`rejected=true`、`sessionsDelta=0`）；Level 4 #25 Host 明确报归属错误、无替代 CLI 会话；Level 5 场景 F 续聊/接管跨工作区均拒绝 |
| 跨机器/跨用户/不存在会话拒绝 | **PASS** | Level 5 场景 F：`unknown-machine`、`other-workspace-session`、`unknown-session`、`no-host-access`、`continue-other-workspace` 均拒绝；Host 会话数前后不变（ws1 15→15，ws2 1→1） |
| 云端离线不静默回退本机 | **PASS** | Level 4 #23：离线云端工作区显示断线；本机 Project A 与本地 mock 无打开/新增；Host 121 回归与 Desktop 74 含对应单测 |
| 测试环境隔离 | **PASS（有 2 项过程披露）** | 桌面隔离 home `%LOCALAPPDATA%\YanhuoLevel4Test`；Linux 根 `/tmp/yanhuo-level3-linux`（归属标识 + 仅属主）；在 `YANHUO_DESKTOP_HOME` 下使用独立 controld 数据目录与 connector 凭据；但见 §15 关于 Agent 5 冒烟短时真实 profile 与 Agent 4 早期 harness provider 配置的披露 |
| 测试台隔离与清理安全 | **PASS** | P1-2 `selftest` 8/8；无归属非空目录拒绝清理并保留哨兵；PID 身份/复用校验；Level 3 每轮随机 `ORGANIZATION_ID` 避免干扰共享 daemon |

---

## 10. 后台持续运行验证

| 场景 | 结果 | 实测证据 |
| --- | --- | --- |
| Linux Host 管理的任务在客户端断开后继续 | **PASS** | Level 3 `F1-F8-CLIENT-DISCONNECT-LIFECYCLE`：0 客户端 2 s 内 tick `3→16`，`taskContinuedWhileDisconnected=true`；重连后状态 `running`、24 条事件；显式取消后进程树清空 |
| 断线期间待审批保留、重连后可处理 | **PASS** | `F-APPROVAL-ACROSS-DISCONNECT`；重连读取 `running` 与挂起审批，审批后可继续；显式取消无残留 |
| 关闭桌面后远端任务继续 | **PASS** | Level 4 #20：关闭全部桌面进程后两次独立远端 `ps` 确认 Host、`yanhuo acp`、`yanhuo-cmd-supervisor`、`sleep 420` 继续存活；另一轮 00:17:05 关闭后 00:17:30 仍存活 |
| 重启桌面后接管运行中/待审批任务 | **PASS** | Level 4 #21：`reusedHostEnv=true`、`existingHostWaitMs=2023`、无 `remoteHostServiceStartMs`；重启后同一会话出现待审批卡片并恢复结果（远端 Host PID 1154293 未重启） |
| 桌面离线期间 Bot 继续控制同一远端任务 | **PASS** | Level 5 场景 C：桌面不打开流/不审批（模拟离线），Bot attach + 审批后 Linux 落盘 `LEVEL5-C-51865`；桌面重连看到 `approval answered/accept`、工具完成并继续对话 |
| 桌面/桌面开发进程关闭后远端会话可继续 | **PASS** | Level 4 #20/#21 与 Level 5 场景 C 互相印证（Level 5 的“桌面关闭”是协议 actor，不是 Electron UI 进程级关闭） |
| 远端 `yanhuo acp` 被强杀对比 | **PASS** | Level 3 `F-CONTRAST-CLI-SIGKILL-VS-DISCONNECT`：CLI 被 SIGKILL 时三层工具树自清理、Host 仍健康；与普通客户端断开任务继续区分明确 |

**限制说明**：Host 对 `run_command` 默认 120 s 超时，`sleep 420; echo LONG_DONE` 在 120 s 被工具层终止（`command timed out after 120000ms`）；这不影响“桌面关闭期间任务持续运行”的结论，但长任务受该超时约束。

---

## 11. 桌面与 Bot 双向接管验证

**总结论：Level 5 = PARTIAL**。真实 `controld` 后端 + 真实 Linux Host + 与桌面同一 Chat Runtime / 同一 CLI 会话的 **场景 A–F 全部 PASS**；但真实消息平台未验证，Electron UI 反向接管未作为端到端 UI 用例验证（由 Level 4/后续验收覆盖）。

| 场景 | 结果 | 实测摘要（最终重跑证据） |
| --- | --- | --- |
| **A** 桌面创建任务 → Bot 查询 → Bot 审批 → 桌面查看结果 | **PASS** | 桌面经隧道创建会话并发送 `MOCK_WRITE:…level5-a-51865.txt`；Bot `hostSessionState` 见 `activeTurn`、`pendingApprovals`（4 个 options）、`toolSummary`、`engine=yanhuo-coder-acp`；Bot attach 后 `respondToApproval(accept)`；桌面流与 journal 看到 `answered/accept` 与 `tool_call completed`；Linux 独立核验 `LEVEL5-A-51865`（sha256 `070456c9…`）；后续审批被取消，turn 均 `interrupted` |
| **B** Bot 创建任务 → 桌面恢复 → 桌面继续执行；Bot 续聊同一会话 | **PASS** | Bot 创建会话 `5706f61f-…`（`harnessSessionId=yc-9d662c42f6e988b1`），批准真实审批后写入 `level5-b-51865.txt`；`listHostSessions` 列出该会话 `live=true`；桌面 actor 重放 journal 后在同一会话继续（`MOCK_REPLY: desktop continues 51865`），`harnessSessionId` 不变；Bot 点名 `chatSessionId` 续聊成功且仍在同一会话 |
| **C** 桌面关闭 → Bot 继续控制 → 桌面重新连接 | **PASS** | 桌面 actor 创建任务后不打开流、不审批（模拟关闭）；Bot attach + 批准后 Linux 落盘 `LEVEL5-C-51865`；取消 follow-up；桌面重连看到审批已答、工具完成、会话 live 并继续对话 |
| **D** 桌面与 Bot 同时在线，一方审批另一方同步 | **PASS** | D1：Bot 批准，桌面实时流同步看到 `answered/accept`，落盘 `LEVEL5-D1-51865`；D2：桌面先直连 chat-v3 批准，Linux 落盘 `LEVEL5-D2-51865`；Bot 侧 journal 同步为已答，随后 Bot 的 `decline` 被拒（`approval request has already been answered`），Host 最终决策仍为 `accept`（仅执行一次） |
| **E** Bot 取消任务 → Linux 工具进程退出 → 桌面状态更新 | **PASS** | 桌面创建 `MOCK_CMD:sleep 9317; echo LEVEL5-E-DONE…`；Bot attach 并批准后，Linux 工具进程 4 个（1145016–1145019）；Bot `interruptTurn` 后进程数归 0，Bot attach turn 与桌面流/journal 的 host turn 均为 `interrupted` |
| **F** 错误机器 / 无权限 / 跨工作区 / 未知会话 | **PASS** | 5 类拒绝全部明确失败：`not registered in organization`、`belongs to workspace …, not workspace …`、`does not exist on machine`、`does not have access to host-workspace target machine`、`refusing to continue it under another workspace`；Host 会话数前后不变，无替代会话 |

**身份链一致性**：创建、接管、续聊三类 turn 的 `machineId / workspaceId / chatSessionId / harnessSessionId / engine / operation` 经 `agent.hostTurnState` 断言一致；`explicitChatSessionId` 禁止被新会话替换；`promptId` 幂等键防重复投递；attach 只读跟随、不重复执行工具。

**边界与透明披露**：

1. **真实消息平台 NOT TESTED**：测试机未部署 `yanhuo-remote-v2` 真实消息通道（Telegram/Discord/飞书等）；按任务许可使用隔离测试入口，走真实 `controld` 后端与真实 Linux Host。
2. **桌面 actor 非 Electron UI**：Level 5 的“桌面侧”是经同一隧道/同一 chat-v3 协议/同一 `SessionClient` 语义的第二个客户端（真实桌面传输），不是 Electron UI 的鼠标操作；**真实 Electron UI 反向接管 Bot 创建的会话**未在 Level 5 中端到端执行。
3. **Electron UI 侧已覆盖的部分**：Level 4 用真实 Electron UI 验证了桌面创建会话、Bot 同源 Host 协议可接管的会话形态（同一 `chat-v3`/`chat_sessions_local`/`harnessSessionId`）、真实 UI 审批/取消/断线重连/重启接管；但 Level 4 是桌面自建会话，并非 Bot 先创建后由 Electron UI 接管。
4. **真实付费模型未调用**：全部使用 Linux 回环 mock（`MOCK_WRITE`/`MOCK_CMD`/`MOCK_REPLY`），`paidModelCalls=0`。

---

## 12. 审批、取消与断线恢复验证

| 验证面 | 结果 | 关键证据 |
| --- | --- | --- |
| 审批拒绝不修改文件 | **PASS** | Linux `D2-APPROVAL-WRITE-DENY`（`fileAbsent=true`、`approvalsSeen=1`）；Level 4 #15（`denied.txt` 远端不存在，UI 显示 Deny/权限拒绝）；独立脚本 `approval_deny_blocks_write` |
| 审批允许正确修改目标机器文件 | **PASS** | Linux `D1-APPROVAL-WRITE-ALLOW`（`fileCreated=true`）；Level 4 #16（`cloud-marker.txt` 内容 `L4_ALLOW_0cbf1344ab`）；独立脚本 `approval_allow_writes_workspace_marker` |
| 审批仅执行一次 / 重复审批防护 | **PASS** | Linux `D1/D2` `approvalsSeen=1`；Level 5 场景 A/D 二次审批被拒；ACP Adapter 待审批项应答前 `delete`、Host 仲裁忽略非 pending 审批；独立验收代码核对确认 |
| 双端在线审批协调 | **PASS** | Level 5 场景 D1/D2：一方审批后另一方实时流/journal 同步；晚到方得到明确拒绝，不重复执行 |
| 审批期间取消不误写 | **PASS** | Linux `D4-CANCEL-DURING-APPROVAL` |
| 模型流式期间取消 | **PASS** | Linux `D5-CANCEL-DURING-MODEL-STREAM`（mock 侧确认 abort） |
| 长命令取消与进程树清理 | **PASS** | Linux `D6`（`survivorsBeforeHarnessCleanup=[]`、tick 冻结 14 B）、`D8`（3 个工具 PID `aliveCount=0`）；Level 4 #17 远端 `ps` 无残留；PTY `PTY-05` Ctrl+C 无孤儿；Level 5 场景 E 进程数 4→0；ConPTY 场景 6 `orphan_alive=false` |
| 取消后仍可用 | **PASS** | Linux `D7-USABLE-AFTER-CANCEL` |
| 同工作区真实恢复原会话 | **PASS** | Linux `E-POS-GENUINE-RESUME`：原/恢复 `harnessSessionId=yc-92427e19c004885d`，`modelReceivedHistoricalNonce=true`，会话数 2→2；Level 4 #19 `HISTORY_VERIFIED:HIST_…:TOOLS=6`；独立双 Host 13/13 checks |
| 跨工作区/缺失工作目录/CLI home 不可用/会话不存在/跨机归属/网络错误 | **PASS** | Linux `E-NEG-1..6` 全部严格失败关闭且 `sessionsDelta=0`；Level 4 #25；Level 5 场景 F |
| 网络断开后任务持续、重连恢复原会话/历史 | **PASS** | Linux `F1-F8`（断线续跑、重连 running、显式取消无残留）；Level 4 #18/#19（桌面显示断线、不回退本机；自动重连回原工作区/原 CLI 会话并校验历史） |
| 断线期间审批保留 | **PASS** | Linux `F-APPROVAL-ACROSS-DISCONNECT`；Level 4 #21 重启后待审批卡片恢复 |
| 云端离线禁止静默回退本机 | **PASS** | Level 4 #23；Desktop 74/74 与 Host 121/121 中离线回退单测；Linux CLI 模式无静默回退 |
| 取消/断线后无孤儿进程 | **PASS（测试范围）** | Level 3/PTY/ConPTY 证据；独立验收核验测试结束无残留；Linux 当前共享环境仍有共享 Host/PTY/mock 与桌面运行目录 Host 进程（属于保留的联调环境，非测试泄漏；详见 §15） |

---

## 13. TypeScript、Go、i18n 与自动化测试结果

### 13.1 类型检查（独立验收 21:08–21:51 复跑；Desktop 在 Level 4 交付时再次通过）

| 检查 | 结果 | 说明 |
| --- | --- | --- |
| Host Service `bun run typecheck` | **PASS（exit 0）** | 独立验收 21:08 复跑 |
| Chat Runtime `bun run typecheck` | **PASS（exit 0）** | 5 处已知错误之一修复后通过 |
| Desktop `bun run typecheck` | **PASS（exit 0）** | 独立验收 r4 21:51 通过；Level 4 报告在 P0 修复后再次确认 `bun run --cwd apps/desktop typecheck` PASS |
| 独立 CLI `bun run typecheck` | **PASS（exit 0）** | 21:08 复跑 |

### 13.2 自动化回归与检查

| # | 检查项 | 结果 | 备注 |
| --- | --- | --- | --- |
| 1 | Host Service 核心回归（6 文件） | **121 pass / 0 fail / 403 expect** | 6 文件；Agent 6 修复后 44.29s，临时目录增量 0 |
| 2 | ACP Adapter 完整回归 | **224 pass / 0 fail / 549 expect** | 需 PATH 含 Git `usr/bin` 提供 `sleep`；未加时 223/224（1 个已知环境用例） |
| 3 | Desktop 核心工作区测试（8 文件） | **74 pass / 0 fail / 254 expect** | `remote-ide-connector`、`useTargetMachine`、`environmentMachines`、`environmentSwitch.utils`、`environmentWorkspaceStore`、`useEnvironmentHostProjects.utils`、`YanhuoCoderEngineCard`、`isNonRetryableResumeError` |
| 4 | Desktop hostLiveQuery（含 P0 修复回归） | **12 pass / 0 fail** | Level 4 修复后；其中 +2 条新回归（快照引用稳定 + 激活后重建） |
| 5 | Desktop 连接/路由/环境补充 | **44 pass / 0 fail** | `remote-ide-connector.test.ts`、`useTargetMachine.test.ts`、`environmentSwitch.utils.test.ts` |
| 6 | 构建一致性测试 | **10 pass / 0 fail / 16 expect** | `copy-remote-host-service.test.ts`，覆盖 10 类防陈旧/篡改/跨平台负向 |
| 7 | CLI 全量测试 | **406 pass / 0 fail / 3707 expect / 28 files** | 基线 150.39s；Agent 6 修复后 148.12s（默认 TEMP）/145.22s（独立空 TEMP，条目 0） |
| 8 | chat-runtime `commandsRecovery` | **15 pass / 0 fail / 43 expect** | 连续 2 次；`chat-runtime-*` 临时目录增量 0 |
| 9 | Windows ConPTY | **6/6 PASS（修复后连续 3 轮）** | 9.64s / 8.47s / 8.81s；冷启动等待 5s→15s；`yc-pty-*` 增量 0；原独立验收首次 5s 超时候重跑 6/6 |
| 10 | i18n 严格检查 | **PASS（exit 0）** | 18 个 `SUPPORTED_LOCALES` × 8290 条，Missing=0；`lingui compile --strict` 18/18；`check-compiled-ids` 557 file builds；Level 4 未新增界面文案，复跑同样 PASS |
| 11 | Go 主检出（`./internal/control/... ./internal/runtime/... ./internal/store/...`） | **PASS** | 独立验收 21:xx：`internal/control` 42.601s、`internal/runtime` 30.016s、`internal/store` 3.831s |
| 12 | Go Agent 4 worktree（未合入主检出） | **PASS** | 独立验收在 `t-ab7166d4` 跑 `go test ./internal/control/... -count=1 -v -timeout 150s`：**114 PASS / 0 FAIL / 6 SKIP**（19.035s；6 SKIP 为需 `YANHUO_E2E_SSH=1` 的既有 real-SSH E2E）；Level 5 最终报告：`go vet ./...` 无告警、`TestLevel5*` 15 测试 + 5 子测试 PASS、`internal/control` 与全模块 `./...` 全部 ok；首次非 `-v` 运行曾静默挂起 >3.5 分钟（已终止，原因未定位，见 §15） |
| 13 | 真实 Linux Level 3 | **46/46 PASS** | `docs/yanhuo-linux-level3-report-20261219.json`；目标 mock 请求 42、诱饵 0 |
| 14 | 真实 Linux PTY | **8/8 PASS** | `docs/yanhuo-linux-pty-report-20261219.json`；无泄漏归属进程 |
| 15 | P1-2 preflight 负向自测 | **8/8 PASS** | `docs/yanhuo-linux-preflight-selftest-20261219.json` |
| 16 | Level 4 真实 Electron UI | **25/25 PASS** | `results.json` 25 项全 PASS；含 3 条关键说明 |
| 17 | Level 5 真实 Linux Host 场景 A–F | **6/6 PASS** | `TestLevel5RealLinuxHostSharedSession` 193.74s；真实后端 + 真实 Host |
| 18 | 构建产物/清单一致性 | **PASS** | `check-remote-host-runtime.ts --repo --linux`、打包目录 `--dir` 校验 OK；Linux stage `SHA256SUMS` 149/149；Electron 144 个 remote-host 文件与 dist 全等；tarball 196 项无禁用原生产物 |
| 19 | 测试卫生（临时目录） | **PASS（新增 0）** | CLI / chat-runtime / Host 121 回归 / ConPTY 单轮增量均为 0；历史遗留未清理（见 §15） |

> **口径提醒**：`packages/host-service` 的 `bun run test` 会扫描 `test/integration/**`，依赖外部服务，在 Windows 并行运行会大量失败；独立验收中曾误启动并中止（2611 pass / 543 fail，**非完整/非产品结论**）。本轮“Host 121/121”指明确列出的 6 个核心测试文件。

---

## 14. 各级别 PASS / PARTIAL / FAIL / BLOCKED / NOT TESTED 状态

| 项目 | 状态 | 依据 / 边界 |
| --- | --- | --- |
| Level 1 Linux 独立 CLI 运行 | **PASS** | 真实 Linux x64 CLI 0.2.0；CLI 全量 406/406；ConPTY 6/6（3 轮） |
| Level 2 Linux 原生 ACP v2 | **PASS** | Level 3 B1–B10；真实 `yanhuo acp` 子进程、session/new、resume、WS 流 |
| Level 3 真实 Linux Host Service | **PASS** | 46/46 + PTY 8/8 + 安全自测 8/8 |
| Level 4 真实 Electron 桌面接管真实 Linux | **PASS（25/25，含说明）** | 真实 UI 开发版；第 25 项在渲染进程内用 `chatTransportFor` 触发而非 UI 入口；打包测试版早于 P0 修复，需重建复验 |
| Level 5 真实 Bot 后端共享云端会话 | **PARTIAL** | 真实后端 + 真实 Linux Host 场景 A–F PASS；真实消息平台 NOT TESTED；Electron UI 反向接管未作为端到端 UI 用例；模型为回环 mock |
| `linux-arm64` 实机 | **NOT TESTED** | 无 aarch64 实机；仅校验候选产物哈希与 manifest 一致 |
| 真实付费模型/真实外部供应商 | **NOT TESTED（红线禁止）** | 全部回环 mock；最终证据 `paidModelCalls=0`、诱饵请求 0；按约束不测试 |
| 真实消息平台（Telegram/Discord/飞书等） | **NOT TESTED** | 未部署授权真实通道；Level 5 使用隔离测试入口 |
| 正式安装目录中的旧 Host（`1f667f…`） | **FAIL（现状）/待发布处理** | 按红线未覆盖；不具备本轮新接口；`check-remote-host-runtime.ts` 对其 exit 1 |
| NSIS 安装包 / 自动更新 | **NOT TESTED / 未产出** | 仅解包测试版 `win-unpacked` |
| 正式桌面发布 / 安装 | **未执行（本任务禁止）** | 仅给出 §16–17 准备判断与建议 |

---

## 15. 未解决问题与实际复现方法

### 15.1 发布前必须处理（P0/P1）

1. **正式安装目录仍是旧 Host `1f667f…`，且陈旧发布缓存仍带旧 Host**
   - 现状：`%LOCALAPPDATA%\Programs\YanhuoRemote\resources\resources\remote-host\host-service.js` 与 `paradev-build\apps\desktop\release\latest\win-unpacked\resources\resources\remote-host\host-service.js` 哈希均为 `1f667f6f8d34dbaccf6629419f8188f131e478f070ff80336d9760c8a35ca4ab`，不含新三标识；按红线未覆盖正式目录。
   - 复现：
     ```powershell
     Get-FileHash "$env:LOCALAPPDATA\Programs\YanhuoRemote\resources\resources\remote-host\host-service.js" -Algorithm SHA256
     Get-FileHash "paradev-build\apps\desktop\release\latest\win-unpacked\resources\resources\remote-host\host-service.js" -Algorithm SHA256
     # 在 apps/desktop 下（预期旧版 exit 1）：bun run scripts/check-remote-host-runtime.ts --dir "$env:LOCALAPPDATA\Programs\YanhuoRemote\resources\resources\remote-host"
     ```
   - 处置建议：正式发布通过 `install-original-ui-localmode.ps1` 重新安装经校验的新包；清理或隔离 `apps/desktop/release/latest` 旧缓存；不得把当前正式客户端当作已验收版本。

2. **Electron 隔离测试版早于 Level 4 P0 修复，且未生成 NSIS 安装包**
   - 现状：`BUILD-MANIFEST.json.builtAt=2026-12-19T13:38:08.040Z`、`app.asar` 21:37:59；`hostLiveQuery.ts` 修复 22:45:30。打包测试版不包含 React Compiler P0 修复；Level 4 25 项在 `electron-vite dev` 上完成。
   - 复现：
     ```powershell
     (Get-Item "paradev-build\apps\desktop\.cache\yanhuo-electron-test-20261219\release\win-unpacked\resources\app.asar").LastWriteTime
     (Get-Item "paradev-build\apps\desktop\src\renderer\hooks\host-service\hostLiveQuery\hostLiveQuery.ts").LastWriteTime
     ```
   - 处置建议：先完成代码合入/清理，再无并发 dev 进程时用 `bun run scripts\build-isolated-test-edition.ts --out ...` 重建隔离测试版；在打包版上重跑冒烟与关键回归（含新建工作区、Host 可达性、云端连接）并生成 NSIS 安装包（另行在不安装的前提下校验）。

3. **共享 Linux 测试机 `bin/yanhuo` 两次外部缺失；当前仍未恢复**
   - 第一次：2026-12-19 14:00:03 UTC（22:00:03 上海），`bin/yanhuo` 被删、两个 `yanhuo acp` 退出；Agent 2 于 14:24–14:25 UTC 用 tarball 恢复（校验 `6b6aa917…`），随后 Level 5 最终重跑 22:45–22:49 通过。集成文档记录时间线高度相关于 Level 5 测试写入后约 13 s，最可能是某测试收尾/清理逻辑误删（未最终定位责任主体）。
   - **第二次**：本任务 2026-12-20 00:45–00:48 只读 SSH 核对发现 `/tmp/yanhuo-level3-linux/bin` mtime 为 `2026-12-19 15:00:03.721651533Z`（23:00:03 上海），目录仅剩 `build-manifest.json`；`bin/yanhuo` 不存在。共享 Host/PTY/mock 进程 PID 仍为 1137897/1137934/1137987，监听仅 `127.0.0.1:14879`、`127.0.0.1:33679`，`host-service.js`/`host-worker.js`/`pty-daemon.js` 哈希仍正确；桌面自有 `~/.yanhuo-ide/bin/yanhuo` 存在（`6b6aa917…`，`yanhuo 0.2.0`）。第二次缺失原因未定位；目前共享 Host 无法启动新的 CLI 会话（未验证是否仍可 builtin，不以此宣称可用）。
   - 复现（只读）：
     ```powershell
     ssh yanhuo001.boxd "ls -la --full-time /tmp/yanhuo-level3-linux/bin; sha256sum /tmp/yanhuo-level3-linux/host-runtime/host-service.js /tmp/yanhuo-level3-linux/host-runtime/host-worker.js /tmp/yanhuo-level3-linux/host-runtime/pty-daemon.js"
     ```
   - 处置建议：由 Agent 2/主 Agent 从 `.yanhuo-build\yanhuo-linux-stage-20261219\bin\yanhuo` 重新上传恢复并执行 `preflight check`；排查并停止任何按通用名称/共享路径清理的外部脚本；在恢复前不要复跑依赖共享 CLI 的 Level 5。

4. **Level 5 改动未合入主工作区，且真实消息平台未验证**
   - 现状：`host_session_takeover.go` 等 10 个文件只在 `.worktrees\t-ab7166d4`；主检出 `yanhuo-remote-v2` 没有这些文件。合并后必须重跑 `go vet` / `go test ./...` 与 `TestLevel5*`；真实消息平台通道仍未部署验证。
   - 复现：`Test-Path yanhuo-remote-v2\internal\control\host_session_takeover.go`（当前 `False`）；在 Agent 4 worktree 中 `C:\Go\bin\go.exe test ./internal/control/ -run TestLevel5 -count=1`。
   - 处置建议：由主 Agent 统一合入并解决冲突、复跑；在发布说明中明确“真实消息平台未验证”，并安排得到授权后的真实通道验收。

5. **独立验收未覆盖后续改动（P0 修复与测试卫生修复）**
   - 独立验收报告完成于 21:54；Level 4 报告 00:41、Level 5 最终重跑 22:45–22:49、`hostLiveQuery.ts` 修复 22:45、Agent 6 测试卫生修复 22:15 均在其后/边沿；`docs/yanhuo-final-independent-audit.md` 未回写更新。
   - 处置建议：把桌面 `hostLiveQuery` 修复纳入正式构建回归；对打包版与合入 Level 5 后的主工作区重跑独立验收清单，更新验收结论与时间戳。

6. **过程偏差披露（必须如实记录）**
   - **子 Agent 4 早期 harness 误用真实 provider 配置**：据主 Agent 过程中披露，Agent 4 真实主机 harness 早期版本曾误用操作者的真实 provider 配置；最终版改为把 `HOME`/`USERPROFILE` 指向临时目录、仅写入 `host-workspace` 目标、无任何 provider，并加 fail-fast 守卫；最终证据 JSON 记录 `homeIsolated=true`、`operatorProvidersRead=false`、`localModelSelectionAvailable=false`、`seedKind=host-workspace`、`failFastVerified=true`、`paidModelCalls=0`。**现有最终报告未单列该早期偏差，早期阶段是否触发真实付费调用缺少独立审计证据；本报告按任务要求披露，发布前应以该偏差为风险提示，不将最终零付费结论外推到早期运行。**
   - **子 Agent 5 冒烟短时使用真实 user profile**：独立验收 §3.1(d) 备注 2 记录，因 PowerShell 只读自动变量 `$home` 赋值失败，测试版冒烟曾短时（约 8 秒）以真实用户 profile 环境启动并随即结束进程树；导致 `%APPDATA%\YanhuoRemote` 缓存/日志与 `%USERPROFILE%\.paradev` 下 `app-state.json`、`local.db-shm`、既有 host 目录日志/shm 时间戳更新；未安装/覆盖程序目录，未删除或改动既有会话/工作区/配置内容，正式安装目录与既有 host DB 未被改写；后续冒烟均隔离并清理。
   - **Agent 4 桌面 actor 非 Electron UI、Level 5 的“桌面关闭”非真实关闭 Electron 进程**：见 §11；真实 Electron UI 关闭/重连由 Level 4 覆盖，但两条链未合并为同一场真实 UI+Bot 联调。
   - **Level 4 第 25 项方式**：真实 Electron 渲染进程内 `chatTransportFor(hostUrl)` 触发，不是鼠标点击入口（UI 本身按 workspace 过滤历史，无跨工作区入口）。
   - **测试环境历史遗留临时目录**：截至本任务核对（2026-12-20 00:44），`%TEMP%` 仍保留历史目录：`yc-*` 14,017、`chat-runtime-*` 1,967、`host-service-test-*` 1,673、`acp-launch-runtime-*` 34、`fork-preflight-*` 36、`fork-worktree-*` 36、`yc-pty-acceptance-*` 17。修复后新运行增量为 0，但历史目录未批量删除（禁止按前缀盲删）。
     ```powershell
     foreach($pre in 'yc-','chat-runtime-','host-service-test-','acp-launch-runtime-','fork-preflight-','fork-worktree-','yc-pty-acceptance-'){ "$pre $((Get-ChildItem $env:TEMP -Directory -Filter "$pre*" | Measure-Object).Count)" }
     ```

### 15.2 其他问题 / 观察

7. **Go 测试一次静默挂起**：独立验收首次非 `-v` 运行 `go test ./internal/control/...` 曾无输出挂起 >3.5 分钟（已终止），加 `-v` 复跑 19.035s 通过；原因未定位。复现：在 `t-ab7166d4/yanhuo-remote-v2` 运行 `C:\Go\bin\go.exe test ./internal/control/... -count=1` 并观察是否长时间无输出；合入后需重点观察。
8. **文档小误差/时点差异**：
   - 主检出 `docs/yanhuo-build-runtime-audit.md` 已将 `runtime-manifest.json` 大小修正为 29,524 B、`SHA256SUMS.txt` 为 149 项，主检出 `docs/yanhuo-linux-real-test-report-20261219.md` 已为 `agent-templates/` 49 个文件（本任务实测与 49 个文件一致）；但 worktree `t-91d57e3d` 的报告副本仍写 36 个文件，`t-d63eea86` 的构建审计副本仍写 29,565 / 150 项。以主检出当前值、实际产物与本报告为准。
   - `docs/yanhuo-linux-host-integration.md` 第 45 行写 `health.check` 需 Bearer，实际 `health.check` 为公开健康端点（无凭据 200，仅 status/pid/version）；其余受保护接口未授权/错误 token 均 401（与实测报告 §5 一致，无安全问题）。
   - Agent 2 集成文档截至 22:26 记录 CLI 已恢复；本任务发现 23:00:03 再次缺失（见上），文档需补记。
9. **工具 120 s 超时**：Host `run_command` 默认 120 s 超时，`sleep 420` 会在 120 s 被终止；长任务体验需在产品说明/配置中明确。
10. **共享 Linux 测试环境仍有运行进程与测试数据**：Host 1137897、pty-daemon 1137934、mock 1137987，以及桌面部署的 Host 1154293、`yanhuo acp` 进程与 `/tmp` 测试工作区保留供复核；测试机新目标机部署仍需 `npm install --omit=dev`（依赖包未随 tarball 分发），离线目标机需预置 npm 缓存/内网源。
11. **未 git commit / push**：主检出、`paradev-build` 与各 worktree 改动均未提交；`paradev-build` 有 299 项未跟踪条目（含历史 `.tmp-*` 等），主检出开工时有 60 项未提交改动；`t-034cfb82` 仅新增本两份报告。
12. **未验证项**：`linux-arm64` 无实机；真实付费模型按红线未调用；真实外部消息平台未验证；原生 ACP 会话内 `chatSessionId` 与 CLI 进程标识未单独核对（以 `harnessSessionId` 不变性为证）。

---

## 16. 是否达到可以准备正式桌面更新的条件

**结论：有条件达到“准备正式桌面更新”的条件；尚未达到“直接发布/正式安装”的条件。**

满足“准备”的依据：

- Level 1/2/3 全部 PASS（真实 Linux CLI/ACP/Host/PTY/安全自测），Level 4 PASS 25/25（真实 Electron 开发版 ↔ 真实 Linux），Level 5 真实后端与真实 Linux Host 场景 A–F PASS。
- Host Service P0-1 根因已修复：构建 manifest + 复制门禁 + 运行时完整性校验 + Linux stage 校验 + 隔离打包脚本，新构建 `host-service.js`/`host-worker.js`/`pty-daemon.js`/CLI 哈希在源码、构建目录、桌面资源、Linux 运行包、远端部署与桌面部署间一致（`24e9a670…`/`d22c2bbf…`/`f4be1725…`/`6b6aa917…`）。
- 自动化回归、类型检查、i18n、测试卫生与构建一致性检查均有可复现证据；没有发现真实付费模型调用（最终证据），红线项（正式目录、web 覆盖、commit）遵守。

**尚不能直接发布/安装的原因（发布前门槛）**：

1. 需用包含 `hostLiveQuery` P0 修复的源码重新构建 Electron 打包件，并在打包件上重跑关键冒烟/回归；当前 `.cache` 测试版早于修复。
2. 需将 Agent 4 的 Level 5 改动合入主工作区并复跑 Go 全量/独立验收；明确真实消息平台验证计划与范围（当前 PARTIAL）。
3. 需清理/隔离陈旧缓存 `apps/desktop/release/latest/win-unpacked` 与失败构建目录；正式安装目录仍是旧 Host `1f667f…`，需按发布流程生成 NSIS 安装包并验证安装/升级/回滚。
4. 需恢复共享测试机 `bin/yanhuo`（当前缺失）并排查外部删除来源；`linux-arm64` 仍需实机或明确发布支持范围。
5. 需由主 Agent/独立验收对 P0 修复、Agent 6 测试卫生修改与合入后的代码做最终复验并更新独立验收报告。

---

## 17. 正式发布、升级及回滚建议（仅建议，不执行安装或发布）

### 17.1 发布前冻结与构建

1. **冻结并整理代码**：把 `t-ab7166d4`（Level 5）与各 worktree 交付按主 Agent 计划合入/归档；保留其他 Agent 既有修改；清理 `paradev-build/.tmp-*`、失败目录 `.yanhuo-build/electron-test-20261219` 与陈旧 `apps/desktop/release/latest/win-unpacked`（或移出发布路径）；对未跟踪测试产物做明确忽略/归档。不要在本轮由集成助手执行 commit/安装。
2. **版本与清单**：正式包版本号、Host Service 版本、CLI 版本、依赖锁定与构建 manifest 同步升级；在 CI/发布脚本中强制：
   - `host-service`/`pty-daemon` 先重新构建并生成 `build-manifest.json`；
   - `copy-remote-host-service.ts` + `check-remote-host-runtime.ts --repo --linux` 作为 `compile:app`/`prepackage` 门禁；
   - 打包后校验 `app.asar > 50 MB`、`resources/app` 不存在、`resources/resources/remote-host` 通过 manifest 且含 `yanhuoCoderEngineProbe/Set`、`strictResume`；
   - 不在 `electron-vite dev` 运行期间写共享 `apps/desktop/dist`，使用隔离构建或独立 CI 机。
3. **打包版复验**：在全新隔离 profile 启动重建后的 `win-unpacked`/安装包，至少复跑：新建本地/云端工作区（验证 React Compiler P0 修复）、目录树/编辑读写、Git、独立终端、远端 CLI 探测、流式输出、审批拒绝/允许、取消、断网重连、重启接管、离线禁回退；同时记录打包版哈希与截图。
4. **NSIS/安装包**：在无并发 dev 的干净环境生成 NSIS 安装包与校验清单；若本轮范围不需要 NSIS，正式发布必须另行补齐，不能把 `win-unpacked` 直接当正式安装包。

### 17.2 正式安装与升级步骤建议

1. **安装入口唯一**：仅使用 `yanhuo-remote-v2/scripts/install-original-ui-localmode.ps1`（校验 `app.asar > 50 MB`，强制清理目标 `resources/app` 与 `yanhuo-v2-install.json` 残留）；禁止 `install-desktop-package.ps1` 或任何用 `yanhuo-remote-v2/web` 覆盖正式客户端的操作。
2. **升级前备份**：备份用户数据目录（`%APPDATA%\YanhuoRemote`、`%USERPROFILE%\.paradev` 下的 `projects/`、`host.db`/`chat.db`、connector 偏好与工作区/会话数据，以及远端 `~/.yanhuo-ide` 的数据库/会话）；确认没有正在运行的远端任务，或与用户约定可接受的重启窗口（重置连接器凭据会在重启时替换远端 Host，可能终止运行中任务，应在发布说明中提示）。
3. **金丝雀/灰度**：先在隔离目录/测试机验证安装与升级；确认 `%LOCALAPPDATA%\Programs\YanhuoRemote\resources\resources\remote-host\host-service.js` 哈希为新值（不是 `1f667f…`）、`runtime-manifest.json` 存在且通过 `check-remote-host-runtime.ts --dir`；再小范围升级，观察 Host/连接器/会话迁移日志。
4. **安装后验收**：本地工作区、云端连接、独立 CLI 探测、审批/取消、断线恢复、内置 builtin 默认可用、其他 ACP Agent 未被破坏；核对 app.asar 版本与发布清单 SHA-256。
5. **远端运行时升级**：桌面升级包携带新 Host/Worker/PTY 后，已部署的远端 `~/.yanhuo-ide/releases/<hash>` 需按受控流程更新；保留旧 release 目录以支持回退，更新前避免影响运行中 CLI 任务；新目标机按 `host-runtime/package.json` 准备 Linux 依赖（离线环境预置缓存/镜像）。

### 17.3 回滚建议

1. **保留可回滚工件**：每个正式版本保留安装包、`win-unpacked`、`BUILD-MANIFEST.json`/`SHA256SUMS.txt`、对应 Host/Worker/PTY/CLI 产物与哈希、远端 host release 目录；建立“上一个已知良好（且包含运行时完整性清单）”的版本基线。**不要把旧 `1f667f…` 作为正式回滚目标**（缺少本轮接口且无 manifest；若必须回滚，只能作为临时降级并明确功能缺口）。
2. **回滚触发条件**：安装后出现阻断性工作区/连接/审批/会话恢复故障、Host 完整性校验失败、数据迁移异常或严重性能退化；保留日志与截图证据。
3. **回滚操作顺序（建议）**：
   - 停止客户端与相关 controld/远端任务（保留证据日志）；
   - 备份故障状态数据（数据库、connector 偏好、远端 release/host DB/chat DB）；
   - 用上一个已验证安装包通过 `install-original-ui-localmode.ps1` 重新安装（或按其发布流程回退），核对 `resources/app` 不存在、`app.asar` 大小/哈希、`remote-host` 清单与哈希；
   - 如升级涉及不可逆 SQLite 迁移，用升级前备份恢复数据（不能只降级二进制而保留新 schema 数据库）；
   - 远端 Host 回滚到对应旧 release 目录或重新部署对应运行包；恢复连接器凭据/环境后做本地/云端快速冒烟；
   - 回滚后记录版本、哈希、用户影响与根因，补充回归用例（特别是 React Compiler P0 与跨工作区恢复保护）。
4. **发布说明必写事项**：当前 Level 5 为 PARTIAL（真实消息平台未测）；重置 connector 凭据会触发远端 Host 替换；`run_command` 120 s 默认超时；`linux-arm64` 支持范围；历史临时目录清理与升级前备份提示。

---

## 附录 A：17 项交付要求对照

| # | 要求 | 本报告位置 |
| --- | --- | --- |
| 1 | 最终架构图 | §1 |
| 2 | 各子 Agent 任务完成情况 | §2 |
| 3 | 修改/新增文件清单 | §3 |
| 4 | 本地/云端/Bot 真实调用链 | §4 |
| 5 | 完整 Electron 测试版路径 | §5 |
| 6 | Linux 完整运行包路径 | §6 |
| 7 | CLI/Host/Worker SHA-256 | §7 |
| 8 | 真实桌面截图与跨机证据索引 | §8 |
| 9 | 文件与工作区隔离验证 | §9 |
| 10 | 后台持续运行验证 | §10 |
| 11 | 桌面与 Bot 双向接管验证 | §11 |
| 12 | 审批/取消/断线恢复验证 | §12 |
| 13 | TS/Go/i18n/自动化测试结果 | §13 |
| 14 | 各级别 PASS/PARTIAL/FAIL/BLOCKED/NOT TESTED | §14 |
| 15 | 未解决问题与复现方法 | §15 |
| 16 | 是否达到准备正式桌面更新的条件 | §16 |
| 17 | 正式发布、升级及回滚建议 | §17 |

## 附录 B：关键交付件索引

- [构建、桌面发行包与资源一致性审计](./yanhuo-build-runtime-audit.md)
- [Linux 真机联调环境与远程基础设施](./yanhuo-linux-host-integration.md)
- [Linux 真机实测报告](./yanhuo-linux-real-test-report-20261219.md)
- Linux 原始 JSON：[Level 3 46/46](./yanhuo-linux-level3-report-20261219.json)、[PTY 8/8](./yanhuo-linux-pty-report-20261219.json)、[preflight 自测 8/8](./yanhuo-linux-preflight-selftest-20261219.json)、[恢复探测](./yanhuo-linux-restore-probe-20261219.json)
- [Level 4 报告](./yanhuo-level4-desktop-real.md)、[Level 4 JSON](./yanhuo-level4-desktop-real.json)
- [Level 5 报告](./yanhuo-level5-bot-takeover.md)、[Level 5 证据 JSON](./yanhuo-level5-bot-takeover-evidence-20261219.json)
- [最终独立质量验收报告](./yanhuo-final-independent-audit.md)
- [测试临时目录泄漏修复与 ConPTY 稳定性复验](./yanhuo-test-hygiene-conpty-recheck-20261219.md)
- 机器可读汇总：[yanhuo-remote-final-integration-report.json](yanhuo-remote-final-integration-report.json)
