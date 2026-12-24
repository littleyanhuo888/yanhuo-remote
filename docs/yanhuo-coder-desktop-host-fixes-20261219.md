# Yanhuo Coder Desktop & Host Service 集成修复与 Level 3/4 推进验收报告（2026-12-19）

---

## 1. 实际工作目录与 Git 分支

本项目包含两个独立 Git 仓库，所有代码修改均直接交付在用户当前项目目录中（未执行 `git commit` / `git push` / `git reset`，未覆盖其他 Agent 的现有工作）：

| 仓库 | 实际绝对路径 | 当前分支 | HEAD Commit |
| --- | --- | --- | --- |
| 外层总仓（含文档、`yanhuo-remote-v2`、`yanhuo-coder`） | `D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote` | `fix/kimi-k3.1-pro-audit-20261219` | `8ddb284` |
| 桌面端与 Host Service 独立仓（桌面唯一合法代码源） | `D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\paradev-build` | `yanhuo-desktop` | `7b1c31197` |

**红线遵循核查**：
- 桌面端唯一代码源为 `paradev-build/apps/desktop`，未触碰 `yanhuo-remote-v2/web` 或正式安装目录 `%LOCALAPPDATA%\Programs\YanhuoRemote`。
- 默认引擎保持 `builtin`（内置 `yanhuo-coder-acp.mjs`），独立 CLI 保持为可选 Beta。
- 未修改由其他 Agent 负责的 `yanhuo-coder` Linux 验收脚本及 CLI 进程管理实现。
- 未调用任何真实付费模型、未修改任何生产服务器配置。

---

## 2. 实际修改与新增文件清单

### 2.1 `paradev-build`（本任务直接新增/修改文件）

#### Host Service / Chat-v3 / Model Catalog（P1-2、P1-3、Level 3）
- **修改** `packages/host-service/src/chat-v3/yanhuoCoderEngine.ts`
  - P1-3：实现只读配置继承的临时隔离探测 HOME（`createIsolatedYanhuoProbeHome`）、进程树终止（`killProcessTree`）、Windows EBUSY 重试目录清理（`removeDirWithRetry`）、`AbortSignal` 取消支持、以及 7 项细粒度诊断字段（`cliExists`、`version`、`doctor`、`acpInitialize`、`provider`、`models`、`sessionCreate`）。
  - P1-2：建立持久化会话引擎归属存储（JSON + 追加写 WAL journal + 并发安全写入 + v1 迁移 + `machineId`/`hostId`/`engine`/`harnessSessionId`/`workspaceId`/`parentSessionId`/`parentHarnessSessionId`），彻底移除 `yc-` 前缀猜测 `builtin` 与 2000 条 LRU 唯一依赖，支持跨机器归属冲突检测与 `YANHUO_REMOTE_USER_HOME` 远端 Linux 二进制发现。
- **修改** `packages/host-service/src/chat-v3/acpLaunch.ts`
  - 恢复历史会话时按持久化归属记录严格校验 `machineId` 与 `engine`；归属缺失时拒绝静默回退 `builtin` 并抛出可操作恢复提示；跨机器 sessionId 冲突时拒绝串线。
- **修改** `packages/host-service/src/chat-v3/mount.ts`
  - 会话创建、运行中默认引擎切换、以及会话 `fork` 时持久化并继承 `yanhuo-coder` 引擎归属记录（含 `machineId`/`workspaceId`/`parentSessionId`/`parentHarnessSessionId`）。
- **修改** `packages/host-service/src/model-catalog/catalog.ts`
  - `yanhuo-coder-acp` 模型发现改用 `createIsolatedYanhuoProbeHome`，避免模型列表探测在真实用户目录留下持久化空会话。
- **修改** `packages/host-service/src/trpc/router/agents/agents.ts`
  - 扩展 `yanhuoCoderEngineGet` / `yanhuoCoderEngineProbe` 返回 `machineId`、`hostId`、`platform` 与 7 项细粒度诊断结果（保持 tRPC 向后兼容，全量加性字段）。
- **修改** `packages/host-service/src/chat-v3/yanhuoCoderEngine.test.ts`
- **修改** `packages/host-service/src/chat-v3/acpLaunch.test.ts`
- **新增** `packages/host-service/src/chat-v3/yanhuoCoderOwnership.test.ts`
- **新增** `packages/host-service/src/chat-v3/yanhuoTwoHostBoundary.test.ts`
- **新增** `packages/host-service/scripts/level3-host-worker.ts`
- **新增** `packages/host-service/scripts/level3-linux-host-acceptance.mjs`

#### Desktop 路由与设置隔离 + 全部 18 种语言 i18n（P0-1）
- **新增** `apps/desktop/src/renderer/hooks/host-service/useTargetMachine/useTargetMachine.utils.ts`
- **新增** `apps/desktop/src/renderer/hooks/host-service/useTargetMachine/useTargetMachine.ts`
- **新增** `apps/desktop/src/renderer/hooks/host-service/useTargetMachine/useTargetMachine.test.ts`
- **新增** `apps/desktop/src/renderer/hooks/host-service/useTargetMachine/index.ts`
- **修改** `apps/desktop/src/main/lib/remote-ide-connector.ts`
  - 远端 Linux `host.env` 注入 `YANHUO_REMOTE_USER_HOME="$HOME"`（保留真实用户主目录供 Linux CLI 发现与配置继承），并继续透传 `YANHUO_MODEL_PROXY_PROVIDERS_PATH="$BASE/model-proxy-providers.json"`。
- **修改** `apps/desktop/src/renderer/routes/_authenticated/settings/agents/components/AgentsSettings/AgentsSettings.tsx`
  - 接入 `useTargetMachine` 并在全局 Agents 设置页提供显式目标机器选择器（本机 / 云端 A / 云端 B）与连接状态展示；Agent 列表与配置查询全部按当前目标 `hostUrl` 隔离。
- **修改** `apps/desktop/src/renderer/routes/_authenticated/settings/agents/components/AgentsSettings/components/AgentDetail/AgentDetail.tsx`
  - 将显式 `targetMachine`、`hostUrl` 与按 Host 隔离的 `agentsClient` 传入 `YanhuoCoderEngineCard`，不再隐式连向本机回环地址。
- **修改** `apps/desktop/src/renderer/routes/_authenticated/settings/agents/components/AgentsSettings/components/AgentDetail/components/YanhuoCoderEngineCard/YanhuoCoderEngineCard.tsx`
  - 支持多 Host 查询缓存隔离、切换机器重置表单/探测结果并丢弃过期在途异步响应（request sequence guard）、远端禁用本机文件选择器改为手动输入远端路径、远端离线/不可达明确报错且禁止回退本机、展示 7 项细粒度探测诊断状态。
- **修改** `apps/desktop/src/renderer/routes/_authenticated/settings/agents/components/AgentsSettings/components/AgentDetail/components/YanhuoCoderEngineCard/index.ts`
- **修改** `apps/desktop/src/renderer/routes/_authenticated/settings/agents/components/AgentsSettings/components/AgentDetail/components/YanhuoCoderEngineCard/YanhuoCoderEngineCard.test.tsx`
- **修改** `packages/i18n/locales/{en,cs,de,es,fr,id,it,ja,ko,nl,pl,pt-BR,ru,tr,uk,vi,zh-CN,zh-TW}/messages.po`（全部 18 个 `SUPPORTED_LOCALES` 补齐 100% 翻译，0 缺失）

#### 交付报告（外层总仓）
- **新增** `docs/yanhuo-coder-desktop-host-fixes-20261219.md`

> 注：`git status` 中其余已修改/未跟踪文件（如 `hostLiveQuery`、`useDiffStats`、`useGitStatus`、`StoredChatTranscript`、`yanhuo-remote-v2/internal/control/*` 等）均为工作区既有改动，本任务严格保留未覆盖。

---

## 3. 三个遗留问题修复前后对比

| 问题编号 | 修复前（上一轮独立验收复现的真实缺陷） | 修复后（当前交付实现） |
| --- | --- | --- |
| **P0-1：引擎设置必须跟随目标机器** | 1. `AgentDetail.tsx` 直接渲染 `<YanhuoCoderEngineCard />` 不传 `hostUrl`。<br>2. `YanhuoCoderEngineCard.tsx` 默认读取 `LocalHostServiceContext`（本机回环地址）。<br>3. 切换云端工作区或云端机器后，配置/探测/保存仍指向本机；远端可使用本机文件选择器；在途异步探测回包可污染新切换的机器 UI。 | 1. 新增统一目标机器路由 Hook `useTargetMachine`（复用现有 `useSelectedEnvironmentMachine` / `useKnownHosts` / `useHostWorkspaces` / `buildHostRoutingKey`）。<br>2. `AgentsSettings` 展示显式目标机器选择器与在线/离线状态，并将 `targetMachine`、`hostUrl` 透传给 `AgentDetail` 与 `YanhuoCoderEngineCard`。<br>3. 查询缓存严格按 `hostUrl` 隔离；本地、云端 A、云端 B 各自读写与探测对应 Host Service；远端禁用本机文件选择器并提示手动输入 Linux 路径；切换机器时重置表单并通过请求序号丢弃在途过期探测回包；远端离线/不可达明确报错，**绝不静默回退本机**。 |
| **P1-2：历史会话引擎归属误判** | 1. 独立 CLI 会话 ID 同样以 `yc-` 开头。<br>2. 仅依赖 2000 条内存/文件 LRU 映射；当归属映射缺失且磁盘目录不可见（或 HOME 迁移）时，误判回退为 `builtin`。<br>3. 未绑定 `machineId` / `workspaceId`，跨机同名 sessionId 存在串线风险；`fork` 未显式继承归属。 | 1. 建立持久化归属记录（含 `machineId`、`hostId`、`engine`、`harnessSessionId`、`workspaceId`、`parentSessionId`、`parentHarnessSessionId`），使用原子落盘 + WAL journal 重放，取消 2000 条 LRU 上限，支持并发写入与旧 v1 格式迁移。<br>2. 彻底移除 `yc-` 前缀推断 `builtin`；归属未知时**禁止默认回退 `builtin`**，返回清晰恢复提示。<br>3. 校验 `machineId` 防止跨机器串线；切换全局默认引擎不影响运行中或历史会话；`fork` 显式继承原会话引擎归属；Host 重启后归属完整保留。 |
| **P1-3：CLI 探测持久化副作用与诊断混淆** | 1. `probeYanhuoCoderCli` 与模型发现直接对真实 `YANHUO_CODER_HOME` 调用 ACP `session/new`，连续探测 20 次在真实历史目录新增 20 条空会话。<br>2. Windows 超时/取消时子进程残留易引发临时目录清理 `EBUSY`。<br>3. 无 provider 时把 ACP `initialize` 成功与 `session/new` 失败混为单一失败状态。 | 1. 引入 `createIsolatedYanhuoProbeHome`：每次探测/模型发现均使用独立临时 `YANHUO_CODER_HOME`，仅只读复制真实 `config.json` 并继承模型代理环境变量，**绝不写入或删除真实用户历史目录**。<br>2. 引入 Windows 进程树清理（`killProcessTree`）+ 目录退避重试清理（`removeDirWithRetry`）+ `AbortSignal` 取消支持，彻底消除 EBUSY 与僵尸进程。<br>3. 提供 7 项独立诊断：`cliExists`、`version`、`doctor`、`acpInitialize`、`provider`、`models`、`sessionCreate`，清晰区分协议初始化成功与缺 provider 导致的会话创建失败。 |

---

## 4. 新增与全量相关测试执行结果

| 测试/检查命令 | 覆盖范围 | 实际执行结果 |
| --- | --- | --- |
| `bun test packages/host-service/src/chat-v3/yanhuoCoderEngine.test.ts packages/host-service/src/chat-v3/yanhuoCoderOwnership.test.ts packages/host-service/src/chat-v3/acpLaunch.test.ts packages/host-service/src/chat-v3/yanhuoTwoHostBoundary.test.ts packages/host-service/src/trpc/router/agents/agents.test.ts` | P1-3（隔离探测、7 项诊断、超时/取消、EBUSY）、P1-2（>2000 条持久化、并发、HOME 迁移、WAL 重放、跨机隔离、分叉继承、重启恢复、未知归属拒回退）、Level 3 本地双 Host 真实 `yanhuo.exe` 全链路边界、Claude/Codex/Gemini 等其他 Agent 回归 | **PASS：115 pass, 0 fail (303 expect() calls, 19.37s)** |
| `bun test src/renderer/hooks/host-service/useTargetMachine/useTargetMachine.test.ts src/renderer/routes/_authenticated/settings/agents/components/AgentsSettings/components/AgentDetail/components/YanhuoCoderEngineCard/YanhuoCoderEngineCard.test.tsx src/main/lib/remote-ide-connector.test.ts`（`cwd: apps/desktop`） | P0-1 目标机器路由、本机/云端 A/云端 B 配置隔离、来回切换、远端离线拒回退、在途慢探测丢弃、远端禁本机文件选择器、真实双 HTTP tRPC Host 路由、`RemoteIdeConnector` 回归 | **PASS：51 pass, 0 fail (208 expect() calls, 9.92s)** |
| `bun run check:i18n`（`cwd: paradev-build`） | 全仓库 Lingui 提取 + 18 个 `SUPPORTED_LOCALES` 严格编译（`--strict`）+ `check-compiled-ids` | **PASS：Exit code 0，全部 18 个 locale 8290 条文案 Missing = 0** |
| `bun run --cwd packages/host-service typecheck` | `packages/host-service` 全包 TypeScript 类型检查 | **PASS：Exit code 0（0 errors）** |
| `bun run --cwd apps/desktop typecheck` | `apps/desktop` 全包 TypeScript 类型检查 | **本任务所有修改/新增文件 0 errors**（其余 4 个错误全部位于工作区既有其他 Agent 的测试文件：`hostLiveQuery.hook.test.tsx`、`useDiffStats.test.tsx`、`useGitStatus.test.tsx`、`StoredChatTranscript.test.tsx`，未越权修改） |
| `/c/Go/bin/go.exe test ./internal/control/... -run "TestHostWorkspace\|TestResolveBotEnvironment\|TestRelayChatV3"`（`cwd: yanhuo-remote-v2`） | `controld` Relay `/hosts/{hostId}/chat-v3/*` 鉴权转发与 Bot `host-workspace` 严格目标解析 | **PASS：`ok yanhuo-remote-v2/internal/control 6.974s`** |
| `bun test packages/host-service/src/chat-v3/ packages/host-service/src/model-catalog/ packages/host-service/src/trpc/router/agents/` | `host-service` 更大范围回归扫描（32 文件） | **302 pass, 5 fail**（全部 5 个失败均位于本任务未触碰的既有 Windows 平台测试：`createGitCheckpoints` Windows symlink/simple-git 及 `signs in the profile the agent launched with`；所有 Yanhuo/ACP/Model Catalog/Agents 测试 100% 通过） |

---

## 5. 真实 `yanhuo.exe` 连续探测 20 次 + 取消 10 次实测证据

使用真实编译产物 `D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\yanhuo-coder\dist\windows-x64\yanhuo.exe` 在独立隔离临时 `YANHUO_CODER_HOME` 中预置 1 条真实历史会话（`yc-existing-user-session.json`）与 `config.json`，执行真实探测脚本，实测输出如下：

```json
{
  "cliPath": "D:\\我下载的\\vibe coding\\远程访问Windows临时魔改版\\yanhuo remote\\yanhuo-coder\\dist\\windows-x64\\yanhuo.exe",
  "beforeCount": 1,
  "after20Count": 1,
  "delta20": 0,
  "pass20": 20,
  "acpInit20": 20,
  "sessionCreate20": 20,
  "noProviderDiag": {
    "ok": false,
    "acpInitialize": "pass",
    "provider": "fail",
    "sessionCreate": "fail"
  },
  "invalidCliDiag": {
    "ok": false,
    "cliExists": "fail"
  },
  "cancel10": {
    "runs": 10,
    "abortedCleanly": 10
  },
  "afterAllCount": 1,
  "seedUnchanged": true,
  "configUnchanged": true,
  "tempDirRemoved": true
}
```

**核心核验结论**：
- 真实 `yanhuo.exe` 连续探测 20 次：**20/20 成功**，真实历史会话数量从 `1` 到 `1`，**历史增量 = 0**。
- 原有历史会话文件内容与 `config.json` 内容均保持字节级不变（`seedUnchanged: true`, `configUnchanged: true`）。
- 无 provider 时明确输出 `acpInitialize: "pass"`、`provider: "fail"`、`sessionCreate: "fail"`，不再将协议握手与模型配置混为一谈。
- 无效路径明确输出 `cliExists: "fail"`。
- 连续 10 次 `AbortSignal` 取消测试全部干净中止，临时目录全部删除无 Windows `EBUSY` 残留（`tempDirRemoved: true`）。

---

## 6. 会话归属缺失与异常场景的实际行为（P1-2）

| 场景 | 实际代码行为 | 验证方式 |
| --- | --- | --- |
| 历史 `yc-*` 会话归属映射缺失且磁盘布局无法唯一定位 | `resolveYanhuoCoderSessionEngine` 返回 `engine: null, reason: "ownership-unknown"`；`resolveAcpLaunch` **直接拒绝启动并抛出带恢复提示的错误**，**绝不静默回退 `builtin`** | `acpLaunch.test.ts` + `yanhuoCoderEngine.test.ts` |
| 原会话归属记录属于另一台机器（`record.machineId !== currentMachineId`） | 识别为 `reason: "machine-mismatch"`，直接拒绝跨机器恢复并给出原机器 ID 提示，防止本地与云端同名 `sessionId` 串线 | `acpLaunch.test.ts` + `yanhuoCoderEngine.test.ts` |
| 归属记录超过 2000 条（实测写入 2050 条） | 无 LRU 淘汰，全部持久化并可跨 Host 重启完整查回 | `yanhuoCoderEngine.test.ts` |
| HOME 目录迁移 / 进程异常退出后重启 | 持久化归属文件独立于会话文件内容，且支持 WAL journal 自动重放与旧 v1 映射自动迁移 | `yanhuoCoderEngine.test.ts` |
| 并发写入多条归属记录 | 序列化追加与原子落盘，所有并发记录无丢失 | `yanhuoCoderOwnership.test.ts` |
| 持久化目录不可写 / IO 失败 | 捕获异常并保留内存兜底，返回 `persisted: false` 与告警日志，不崩溃主流程 | `yanhuoCoderEngine.test.ts` |
| 运行中切换全局默认引擎（`cli` <-> `builtin`） | 已运行会话维持原进程与引擎，新会话使用新默认引擎；对运行中 CLI 会话执行 `fork` 继承 `cli` 归属；Host 重启后恢复仍使用 `cli` | `yanhuoCoderOwnership.test.ts` + `yanhuoTwoHostBoundary.test.ts` |

---

## 7. 进程职责边界与本地/远端机器路由调用链

### 7.1 Paradev Host Service 与 `yanhuo-remote-v2` 各进程职责边界

| 进程/组件 | 所属仓库 | 职责边界 | 是否直接启动 `yanhuo acp` |
| --- | --- | --- | --- |
| **Paradev Host Service**（`host-service.js` + `packages/chat-runtime`） | `paradev-build/packages/host-service` | **真正的工作区执行与 Chat Runtime 宿主**：持有 `host.db`、`chat.db`、工作区 cwd 解析、`/trpc`（含 `agents.yanhuoCoderEngine*`）、`/chat-v3/trpc` + WebSocket 流、ACP 子进程管理（`AcpAdapter`）、权限审批回传、会话归属持久化与重启恢复。本机和每台远端 Linux 机器各自运行独立的 Host Service 实例。 | **是**（按本机/目标机的独立引擎配置启动 `builtin` 或独立 `yanhuo acp`） |
| **`RemoteIdeConnector`**（Desktop Electron Main） | `paradev-build/apps/desktop/src/main/lib/remote-ide-connector.ts` | **SSH 远端 Host 部署与隧道管理器**：通过 SSH 将 `host-service.js`、`host-worker.js`、`pty-daemon.js`、`drizzle`、`chat-migrations` 和 `model-proxy-providers.json` 部署到远端 Linux `~/.yanhuo-ide/`，设置 `YANHUO_REMOTE_USER_HOME`、`HOST_CLIENT_ID`、`YANHUO_MODEL_PROXY_PROVIDERS_PATH`，并维护 SSH 反向隧道将远端 Host Service 注册到控制面。 | 否（只负责远端 Host Service 的拉起、模型代理隧道与保活） |
| **`controld`** | `yanhuo-remote-v2/cmd/controld` + `internal/control` | **统一控制面、鉴权、设备注册与 Relay 路由 + 烟火 Bot 调度**：校验租户 JWT，维护在线 Host 注册表（`/v2/control`），将 `/hosts/{orgId}:{machineId}/trpc/*` 与 `/hosts/{orgId}:{machineId}/chat-v3/*` 转发给目标机器的 Paradev Host Service；烟火 Bot 的 `host-workspace` 模式直接以 `yanhuo-coder-acp` harness 路由至目标 Host Service 的 `/chat-v3`。 | 否（通过 `/v2/control` 转发到目标 Host Service 执行） |
| **`relayd`** | `yanhuo-remote-v2/cmd/relayd` | **独立公网中继服务**：为移动端/浏览器远程访问提供隧道中继与静态网页分发，承载 `hostd` 连接。 | 否 |
| **`hostd`** | `yanhuo-remote-v2/cmd/hostd` | **轻量直连远程代理守护进程**（面向 `yanhuo-remote-v2/web` 极简手机端，通过自带 Go ACP v1 client 直连其白名单 preset），**与 Paradev Host Service 属于两套独立运行时，严禁混淆**。 | 否（未注册 `yanhuo-coder` preset，不在本桌面端主链路中） |

### 7.2 本地与远端机器路由完整调用链

**本地机器调用链**：
```text
Desktop Renderer (useTargetMachine -> kind="local", hostUrl="http://127.0.0.1:<localPort>")
  └─ getHostServiceClientByUrl(localHostUrl)
       ├─ /trpc/agents.yanhuoCoderEngine{Get,Set,Probe}  ──▶ Local Paradev Host Service (Windows)
       └─ /chat-v3/trpc/{createSession,prompt,respondToApproval,cancelTurn}
            └─ AcpAdapter ──▶ Local yanhuo.exe acp (cwd = Local Workspace, Windows 独立配置与归属库)
```

**远端 Linux 机器调用链（Desktop IDE & Bot `host-workspace` 共用同一远端 Host Service 与会话存储）**：
```text
Desktop Renderer (useTargetMachine -> kind="remote", hostUrl="<relayUrl>/hosts/<orgId>:<remoteMachineId>")
  │   (远端离线/不可达时 hostUrl=null -> 明确报错，禁止回退本地)
  └─ getHostServiceClientByUrl(remoteHostUrl)  [携带租户 JWT]
       └─ controld (/hosts/<orgId>:<remoteMachineId>/* 鉴权 + /v2/control 隧道转发)
            └─ SSH 反向隧道 (RemoteIdeConnector)
                 └─ Remote Paradev Host Service (Linux ~/.yanhuo-ide/host-service.js)
                      ├─ 环境变量: YANHUO_REMOTE_USER_HOME, YANHUO_MODEL_PROXY_PROVIDERS_PATH, HOST_CLIENT_ID
                      ├─ /trpc/agents.yanhuoCoderEngine{Get,Set,Probe} (独立远端 Linux 配置 & 发现)
                      └─ /chat-v3/trpc/* ──▶ AcpAdapter ──▶ Linux `yanhuo acp` (cwd = 远端工作区)
                                                              ▲
Bot (`controld` host-workspace 模式, harness=yanhuo-coder-acp) ┘ (复用同一 Host Service 与持久化 sessionId)
```

**断线后会话生命周期**：
- Chat Runtime 与 ACP 子进程生命周期归属于目标机器上的 Paradev Host Service，客户端（Desktop 或 Bot）断开 HTTP/WebSocket 不销毁远端会话记录与 `chat.db` journal。
- 客户端重连或 Bot 接管时，凭 `workspaceId` + `harnessSessionId` 通过 `/chat-v3/trpc/createSession({ resume: { harnessSessionId } })` 或既有会话 ID 恢复；即使 Host Service 进程本身重启且全局默认引擎已被切换为 `builtin`，持久化归属记录仍保证恢复会话精确启动 `cli` 引擎并延续历史上下文。

---

## 8. Level 3、Level 4、Level 5 当前状态（诚实评估）

| 阶段 | 当前状态 | 详细说明与证据 |
| --- | --- | --- |
| **Level 3：远程 Host Service 启动独立 CLI 并完成 ACP 通信** | **代码链路与本地双 Host 真实 CLI 边界验证 PASSED；真实云端 Linux 实机联调待在 Linux 目标机运行验收脚本** | 1. 已补齐远端 Linux `YANHUO_REMOTE_USER_HOME` 注入、模型代理配置透传、隔离探测、持久化归属、以及完整 `/trpc` + `/chat-v3/trpc` 链路。<br>2. 在独立临时目录启动 **两个真实独立的 Paradev Host Service OS 进程**（`machine-local-win` 与 `machine-remote-sim`，启用真实 `PskHostAuthProvider` 鉴权）+ 真实编译版 `yanhuo.exe` + 本地零费用 mock OpenAI SSE 服务，**10.9s 全项通过**（鉴权 401 拦截、7 项探测 0 历史污染、双机引擎配置隔离、真实审批拒绝 `denied.txt` 未写入、真实审批允许 `marker.txt` 仅写远端工作区且本地工作区未改动、真实终端命令 `run_command`、运行中 `cancelTurn` 恢复 `idle`、进程强杀重启 + 默认切 `builtin` 后仍以 `cli` 恢复同一会话供 Desktop/Bot 接管）。<br>3. 已交付 Linux 实机单命令验收入口脚本 `paradev-build/packages/host-service/scripts/level3-linux-host-acceptance.mjs`。<br>4. **明确声明**：双 Host 本地测试属于同机多进程边界模拟验证，**不等同于真实云端 Linux 实机联调通过**。 |
| **Level 4：Desktop IDE 真实远端机器接管验收（11 项）** | **`BLOCKED`** | **具体缺失环节**：<br>1. 本机无运行中的 `controld` / 桌面开发后端栈（实测 `127.0.0.1:4881`、`127.0.0.1:4879`、`127.0.0.1:3001`、`127.0.0.1:4735` 全部 `ECONNREFUSED`）。<br>2. 本次任务受工程红线约束禁止修改生产服务器配置、禁止调用付费模型、禁止安装覆盖正式桌面端，且当前无可用的非生产测试用远端 Linux SSH 主机 + 在线 `controld` 中继实例。<br>3. 桌面侧路由逻辑、双 HTTP Host 请求路由、远端离线拒回退已在自动化测试中全部验证，但真实 Electron 桌面客户端连接真实 Linux 机器执行 11 项端到端实操需在具备非生产 Linux 测试机 + 本地/测试 `controld` 栈后执行。 |
| **Level 5：云端 Bot `host-workspace` 接管同一远端会话** | **契约与本地重启接管已验证；真实云端端到端 `BLOCKED`** | `yanhuo-remote-v2/internal/control` 的 `TestHostWorkspace*` / `TestResolveBotEnvironment*` / `TestRelayChatV3*` 全部通过（Go 测试 6.974s），且 Host Service 侧已通过 `bot-host-workspace-takeover` 客户端 ID 恢复同一会话实测；真实云端 Bot 经 `controld` -> 远端 Linux Host Service -> `yanhuo acp` 端到端实测依赖与 Level 4 相同的非生产 Linux + `controld` 联调环境，当前诚实标注 `BLOCKED`。 |

---

## 9. 真实执行、模拟执行与未测试项目明确区分

| 分类 | 具体已验证/未验证项目 |
| --- | --- |
| **真实执行（Real Execution）** | 1. 真实编译产物 `yanhuo-coder/dist/windows-x64/yanhuo.exe` 连续 20 次完整探测（`version` + `doctor --json` + ACP `initialize` + `session/new`）+ 10 次 `AbortSignal` 取消，历史增量 = 0，无 EBUSY。<br>2. 两个真实独立 Paradev `host-service` 进程（真实 SQLite + Drizzle migration + `PskHostAuthProvider` + `/trpc` + `/chat-v3/trpc` + `AcpAdapter`）驱动真实 `yanhuo.exe acp` 完成文件写/读审批（允许与拒绝）、真实 `run_command` 终端命令、运行中 `cancelTurn`、进程重启后恢复会话。<br>3. 真实 Lingui 全量提取与 18 语言严格编译（`bun run check:i18n`）。<br>4. 真实 `tsc --noEmit` 类型检查与真实 Go `internal/control` 单测/集成测。 |
| **模拟执行（Simulated / Mocked）** | 1. 模型推理层统一使用本地回环 mock OpenAI-compatible SSE HTTP 服务（严格遵守不调用真实付费模型红线）。<br>2. 双 Host 边界验证在同一 Windows 机器的两个独立 OS 进程与临时目录中完成，用于验证进程/磁盘/鉴权/工作区/配置隔离边界，不代表真实跨公网 SSH + Linux 环境。<br>3. `YanhuoCoderEngineCard.test.tsx` 在 Happy-DOM 中渲染 React 组件（其中最后一项使用真实双本地 HTTP 服务器验证 `getHostServiceClientByUrl` 真实 HTTP 路由隔离；测试日志中出现的 `127.0.0.1:4881/api/auth/token ECONNREFUSED` 为测试环境无本地 auth 服务的正常噪声，未影响 HTTP tRPC 路由断言）。 |
| **未测试 / `BLOCKED` 项目** | 1. 真实 Linux 云主机上直接运行 `level3-linux-host-acceptance.mjs`（需在 Linux 主机执行，本机为 Windows x64）。<br>2. Level 4 真实 Electron 桌面客户端 + `controld` + SSH 远端 Linux 机器 11 项实操接管。<br>3. Level 5 真实云端烟火 Bot 跨 `controld` 接管真实 Linux 远端工作区会话。<br>4. 真实付费模型端到端推理与长对话稳定性压测。 |

---

## 10. 剩余风险与复测命令

### 10.1 剩余风险
1. **工作区既有类型/Windows 测试基线问题**：`apps/desktop` 中有 4 处其他 Agent 遗留测试文件的 TS 报错，以及 `packages/host-service` 中 5 处 Windows-only 既有测试失败（`createGitCheckpoints` symlink / `signs in the profile...`），建议合并主干前由对应责任人清理，使全局 CI 绿灯。
2. **真实 Linux 实机验证闭环**：尽管 `yanhuo-coder` Linux x64 已通过 32 项独立 CLI/ACP 实机测试，且 `host-service` 的 Linux CLI 路径发现（含 `YANHUO_REMOTE_USER_HOME`）与双 Host 真实进程链路已通过单元测试和 Windows 双进程验证，但**在真实 Linux 主机上用 Paradev Host Service 拉起 `dist/linux-x64/yanhuo` 的实机跑通**仍需在目标 Linux 机器上执行下方验收脚本确认（重点观察 Linux systemd/nohup 环境下的 `PATH`、文件执行权限 `chmod +x` 及 `SIGKILL`/进程组回收）。
3. **打包版桌面端与真中继联调**：需要在非生产环境启动 `controld` + 非生产 Linux 测试机，完成 Level 4（11 项）与 Level 5 真实接管验收后再开启默认或广范围灰度。

### 10.2 一键复测命令

```bash
# 1. P1-3 / P1-2 / Level 3 双 Host 真实 CLI 边界 + Agents 全量测试（在 paradev-build 目录）
cd "D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\paradev-build"
bun test \
  packages/host-service/src/chat-v3/yanhuoCoderEngine.test.ts \
  packages/host-service/src/chat-v3/yanhuoCoderOwnership.test.ts \
  packages/host-service/src/chat-v3/acpLaunch.test.ts \
  packages/host-service/src/chat-v3/yanhuoTwoHostBoundary.test.ts \
  packages/host-service/src/trpc/router/agents/agents.test.ts

# 2. P0-1 桌面路由、引擎设置多 Host 隔离与 RemoteIdeConnector 测试
cd "D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\paradev-build\apps\desktop"
bun test \
  src/renderer/hooks/host-service/useTargetMachine/useTargetMachine.test.ts \
  src/renderer/routes/_authenticated/settings/agents/components/AgentsSettings/components/AgentDetail/components/YanhuoCoderEngineCard/YanhuoCoderEngineCard.test.tsx \
  src/main/lib/remote-ide-connector.test.ts

# 3. i18n 全量 18 语言严格编译校验 & host-service 类型检查
cd "D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\paradev-build"
bun run check:i18n
bun run --cwd packages/host-service typecheck

# 4. controld Relay / Bot host-workspace Go 测试
cd "D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\yanhuo-remote-v2"
/c/Go/bin/go.exe test ./internal/control/... -run "TestHostWorkspace|TestResolveBotEnvironment|TestRelayChatV3"

# 5. Linux 实机 Level 3 验收脚本（复制到真实 Linux x64/arm64 机器运行）
bun packages/host-service/scripts/level3-linux-host-acceptance.mjs --cli /path/to/yanhuo
```
