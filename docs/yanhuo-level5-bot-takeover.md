# Level 5：Bot 共享云端会话与接管（子 Agent 4）

- 日期：2026-12-19（Asia/Shanghai），最终重跑：22:45–22:49
- 工作区：`yanhuo remote/.worktrees/t-ab7166d4`（分支 `task/t-ab7166d4`，基线 `8ddb2849`）
- 证据：`docs/yanhuo-level5-bot-takeover-evidence-20261219.json`（真实 Linux Host 一次完整运行的原始脱敏 JSON）
- 结论：**Level 5 = PARTIAL**
  - **真实 Bot 后端调用链 + 真实 Linux Host + 与桌面同一 Chat Runtime / 同一 CLI 会话：场景 A–F 全部 PASS**（`TestLevel5RealLinuxHostSharedSession` 193.74s，`status: PASS`）。
  - **PARTIAL 原因（本子 Agent 未验证项）**：① 真实消息平台（Telegram/Discord/飞书等）通道未部署，**NOT TESTED**；② Electron 桌面 UI 的反向接管由子 Agent 3 验收，本 harness 的「桌面 actor」是走同一隧道/同一 chat-v3 协议的客户端，不是 Electron UI；③ 本轮真实主机验证使用回环 mock 模型（`MOCK_WRITE`/`MOCK_CMD`），未调用任何真实付费模型。

> 本文不含任何 PSK、Token 或 API Key。真实主机名、公网 IP 均未出现。

---

## 1. 现有 Bot 真实执行链路审计（修改前）

| 问题 | 审计结论（以代码为准） |
| --- | --- |
| 1. 谁执行 Bot 任务 | `controld`（Go 控制面）。`agent.promptSession` → `promptAgentSessionInThread` → 落库 `agent_turns(queued)` → `go runBotTurn`。`runBotTurn` 按冻结的 `execution_kind` 分流：`host-workspace` → `executeHostWorkspaceTurn`（模型与工具循环在**目标机器 Host Service** 内运行）；`local`/`ssh` → controld 自带的 Go 工具循环（`generateBotReplyWithToolsConfig`）。 |
| 2. 如何选择本机/远端 | `loadBotRuntimeConfig(agentId)` 读 controld 所在机器的 `~/.yanhuo/providers.json`（`defaultRuntime`）和 `~/.yanhuo/bot-configs.json`（按 Bot 覆盖）：`runtimeMode` = `local` / `ssh` / `host-workspace` / `follow-workspace`，`target{machineId, workspaceId, projectId, harness, agentConfigId, modeId, modelId, effortId}`。`seedBotTurnExecution` 在 turn 创建时把目标冻结进 `agent_turns.execution_*` 与 `executor_metadata`；`follow-workspace` 只在发起消息带 `executionTarget` 时解析，否则失败。 |
| 3. 如何定位工作区 | host-workspace：`target.workspaceId` → Host `workspace.get` → `worktreePath`（归档/不存在/projectId 不匹配直接失败）；local：`workdir` 或用户目录；ssh：`ssh-hosts.json.remoteWorkdir`。 |
| 4. 如何调用 Host Service | `hostAgentClient`：controld 为 acting user 签发控制面 JWT（`mintHostAgentJWT`），经 controld 内置 relay `relayURL/hosts/{org}:{machine}/...` → `stream:dial`（Host 端 `/v2/control` 长连接）→ Host 回连 `/v2/dial` → HTTP-over-WS（主路由 `/trpc/*` superjson 方言、`/chat-v3/trpc/*` 纯 JSON 方言）与 WS `/chat-v3/sessions/{id}/stream`。权限：组织成员 + `UserHasHost` + 机器已注册 + relay 在线。 |
| 5. 如何选择 ACP Agent | `target.harness`（默认 `yanhuo-coder-acp`）+ 可选 `agentConfigId`（按 `settings.agentConfigs.list` 校验 preset 一致）+ `modeId`（默认 `agent-default`）+ `modelId/effortId`（按 `agents.models` 校验），全部传给 chat-v3 `createSession`，由 Host 的 ACP 运行时拉起引擎。 |
| 6. 能否恢复桌面创建的会话 | **修改前：不能**。只能复用自己绑定过的会话（turn metadata 中的 `chatSessionId`/`harnessSessionId`）或按 harnessSessionId 恢复；无法按 id 接管桌面创建的任意会话，也无法跟随桌面发起的运行中 turn。 |
| 7. 是否存在两套历史/审批/状态 | **存在双轨**：Host 侧是唯一执行真相（chat-v3 `chat.db` journal、`chat_sessions_local`、`approval_request(pending/answered/stale)`、turn 状态）；控制面侧有 `agent_turns` + `agent_session_events`（`control-v1` 镜像日志，供 Bot 客户端与活动视图读取）。审批回传 `respondAgentSessionApproval` 只认镜像到自己会话里的审批，因此桌面会话的审批 Bot 无法处理。local/ssh 旧路径则完全没有 Host 审批概念（只有 `allowUnsafeExec` 开关）。 |

修改后 Bot 的主路径与桌面完全同源：

```text
Bot 客户端 ──HTTP/tRPC──▶ controld agent.*
                           │ runBotTurn / attachHostWorkspaceTurn
                           ▼
              controld 内置 relay  /hosts/{org}:{machine}/...
                           │ stream:dial（Host 端 /v2/control 隧道）
                           ▼
        目标机器 Paradev Host Service ── chat-v3（桌面同一个 Chat Runtime）
                           │ createSession / prompt / respondToApproval / cancelTurn / getItems / stream
                           ▼
        同一个 ACP 会话（harnessSessionId）──▶ 同一个 Yanhuo CLI 进程与工作区
```

没有新增任何模型工具循环：接管（attach）只读取 Host journal、跟随 Host 流、把审批/取消转发给 Host。

---

## 2. 会话身份与权限设计

### 2.1 身份链

每个 host-workspace turn 的 `executor_metadata`（`yanhuo.host-workspace-turn/v1`）固定携带：

| 字段 | 含义 | 来源 |
| --- | --- | --- |
| `target.machineId` | 目标机器（relay hostId = `org:machineId`） | 冻结的执行目标 |
| `target.workspaceId` / `projectId` | Host 上的 chat-v3 scope 与所属项目 | 冻结的执行目标，执行前 `workspace.get` 复核 |
| `target.harness` = `engine` | 引擎/适配器名（如 `yanhuo-coder-acp`） | 创建时由目标决定；接管时以会话实际 harness 为准 |
| `target.agentConfigId` / `modeId` / `modelId` / `effortId` | 启动参数 | 冻结 |
| `chatSessionId` | Host chat-v3 会话 id（桌面的"会话"） | `createSession` 或被接管的会话 |
| `harnessSessionId` | ACP/CLI 会话 id（Yanhuo CLI 的会话） | Host `getSession` |
| `hostTurnId` / `hostPromptItemId` | Host 上的 turn / prompt 条目 | 流事件 |
| `operation` | `prompt`（默认）或 `attach` | 本轮新增 |
| `explicitChatSessionId` | 调用方点名的会话，禁止被新会话替换 | 本轮新增 |
| `attachedAtMs` | 接管时间 | 本轮新增 |

新接口 `agent.hostTurnState` 把这条链原样返回给调用方；隔离测试与真实 Linux Host 测试均断言 `machineId / workspaceId / chatSessionId / harnessSessionId / engine` 在创建、接管、续聊三种 turn 上保持一致。

### 2.2 权限与防越权

每次 host-session 操作（list / state / attach / prompt 续聊 / 审批 / 取消）都经过：

1. `sessionForUser`：Bot 会话必须属于调用者的组织；
2. `validateHostWorkspaceMachine`：机器必须已注册在本组织、调用者拥有该主机（`UserHasHost`）、relay 在线（离线即拒绝，不回退本机）；
3. 会话归属：`getSession.scopeId` 必须等于目标 `workspaceId`，否则拒绝（`belongs to workspace … refusing to take it over` / `refusing to continue it under another workspace`）；
4. 会话必须存活且未被用户关闭；已 dead 的会话要求改用 `agent.promptSession + chatSessionId` 走 harnessSessionId 恢复；
5. 审批回传沿用既有 `UserHasHost` 校验，且审批必须镜像在调用者自己的 Bot 会话中。

场景 F 在隔离链路与真实 Linux Host 均覆盖：未注册机器、离线机器、其他工作区的会话、不存在的会话、已 dead 的会话、无主机权限的组织成员、跨工作区续聊——全部明确拒绝，不排队 turn、不创建替代会话、Host 侧零副作用。

---

## 3. 实现（文件所有权范围内）

### 3.1 新增 tRPC 过程（`internal/control/trpc.go`、`host_session_takeover.go`）

| 过程 | 类型 | 输入 | 作用 |
| --- | --- | --- | --- |
| `agent.listHostSessions` | query | `executionTarget{machineId, workspaceId[, harness]}` | 列出目标机器上的 chat-v3 会话（与桌面历史同一 `listSessions` 行）：`chatSessionId, harnessSessionId, engine, status, live, title, closedAt` |
| `agent.hostSessionState` | query | `chatSessionId + executionTarget` | 会话快照：身份、`activeTurn`、`pendingApprovals`（含 options）、`toolSummary`、最近用户/助手消息 |
| `agent.hostCatalog` | query | `executionTarget` | 目标机器真实提供的 ACP agent 列表与模型目录（`settings.agentConfigs.list` + `agents.models`） |
| `agent.attachHostSession` | mutation | `sessionId(Bot 会话), chatSessionId, executionTarget, promptId?` | 创建一个 **attach turn**：接管指定 Host 会话，跟随其运行中的 turn 直到结束；不创建会话、不发送 prompt |
| `agent.hostTurnState` | query | `turnId` | 返回某个 Bot turn 的身份链与 `operation` |
| `agent.promptSession`（扩展） | mutation | 新增可选 `chatSessionId` | 在点名的 Host 会话上继续对话（`explicitChatSessionId`），绝不替换成新会话 |

### 3.2 接管语义（`host_workspace_runtime.go`）

`attachHostWorkspaceTurn`：

1. 复用 prompt 路径的全部校验（机器/权限/在线/工作区）；
2. `getSession` 校验归属与存活；以会话自身的 `harness`/`agentConfigId` 作为本次接管的引擎；
3. 分页读取 Host journal（`getItems`，最多 2000 条），先按最新状态确定运行中的 turn，再把 journal 逐条喂给与实时流相同的处理器——Bot 转录因此得到桌面发起的 prompt、tool_call、plan、notice、approval_request 与文本；
4. 有运行中的 turn：从最后游标继续订阅流（断线按游标重连）直到终态；没有：立即以快照完成；
5. 接管 turn 永不自动拒绝审批（即使来自频道会话），避免 Bot 的旁观把桌面任务的审批取消掉；
6. 取消：`interruptTurn` → `cancelHostTurnAfterContext` 使用 `collection.promptTurnID`（即桌面的 hostTurnId）向 Host 发 `cancelTurn`。

### 3.3 审批仲裁与去重

- 预检：`respondAgentSessionApproval` 对镜像状态非 `pending` 的审批直接 `CONFLICT`；
- Host 仲裁：ACP 适配器对已不再 pending 的审批直接忽略，同一审批不可能执行两次；
- 事后核验：发送决策后读回 Host journal 中的审批终态，若最终生效的决策类型与 Bot 发送的不同，返回 `CONFLICT: … already answered by another client with decision …`；
- 去重：`promptId` 仍是幂等键（attach 同样适用）；attach 本身只读，不会造成重复执行；同一 Bot 会话同一时刻只有一个运行中的 turn（会话锁）。

### 3.4 其他修正

- `hostTRPCMethod` 补齐主路由的 mutation 过程（`project.create/update`、`workspaces.create`、`workspace.update`、`settings.agentConfigs.*`、`agents.yanhuoCoderEngineSet`）——此前这些过程会被错误地以 GET 发送（真实 Linux Host 返回 405）；
- `hostChatSessionRow` 增加 `terminalId / queuedCount / updatedAt`；
- `bindHostWorkspaceSession` 支持"点名会话"：匹配则复用，已关闭则按 harnessSessionId 恢复，归属不符则拒绝，绝不静默新建；
- harness 不同则采纳会话自身的 harness（桌面用 claude-code 创建的会话，Bot 默认 `yanhuo-coder-acp` 也能接管）。

---

## 4. Go 自动化回归（隔离测试入口）

```powershell
cd yanhuo-remote-v2
C:\Go\bin\go.exe vet ./...                              # 无告警
C:\Go\bin\go.exe test ./internal/control/ -run TestLevel5 -count=1
C:\Go\bin\go.exe test ./... -count=1
```

- `TestLevel5*`：15 个测试 + 5 个子测试全部 PASS；
- `TestLevel5RealIsolationGuard`：PASS（隔离 HOME 解析为 host target、本地无任何 provider、fail-fast 守卫拒绝 local/ssh/错机器/错工作区 seed）；
- `internal/control` 全量：ok（含既有 40+ host-workspace 用例，无回归）；
- 全模块 `./...`：全部 ok。

用例与需求的对应：

| 需求 | 用例 |
| --- | --- |
| 1 选择机器与工作区 | 所有场景均以显式 `executionTarget{machineId, workspaceId}` 执行 |
| 2 查看 Agent 与模型 | `TestLevel5HostCatalogListsAgentsAndModels` + 真实 Host `catalog`（7 个 ACP agent、mock 模型 2 个） |
| 3 创建远程会话 | 既有 `TestHostWorkspaceTurnExecutesThroughRelayedChatV3` + 场景 B（真实 Host） |
| 4 列出/选择已有会话 | 场景 B（`listHostSessions` 返回 Bot 会话且 `live=true`、`harnessSessionId` 一致）；attach；续聊 |
| 5 接管桌面运行中任务 | 场景 A/C/D/E |
| 6 查询进度 | 场景 A/C 的 `hostSessionState`（activeTurn / pendingApprovals / toolSummary） |
| 7 继续之前的对话 | 场景 B 的 `promptAgentSessionOnHostSession`；`TestLevel5ContinueNamedSessionRefusesOtherWorkspaceWithoutCreating` |
| 8 工具执行摘要 | 场景 A 的 `toolSummary` 与 attach 镜像的 tool_call |
| 9 审批允许/拒绝/权限选项 | 场景 A（accept）、D（桌面先答）；真实 Host 审批含 4 个 options（allow_once / allow_always / reject_once / reject_always）；既有 `validHostApprovalDecision` 覆盖 accept/accept_for_session/decline/cancel/option/form |
| 10 主动取消 | 场景 E |
| 11 断线恢复 | `TestLevel5AttachReconnectsAfterStreamDrop`、既有 `TestHostWorkspaceReconnectsStreamWithCursor` |
| 12 桌面反向接管 Bot 会话 | 场景 B（桌面 actor 重放 journal 并继续同一会话） |
| 13 身份链一致 | 场景 A/B 的 `hostTurnState` 断言 + 真实 Host `identity` 记录 |
| 14 防重复执行 | `TestLevel5AttachIsIdempotentAndNeverDuplicatesHostWork`、场景 A 的二次审批拒绝 |
| 15 防跨用户/机器/工作区 | 场景 F、续聊拒绝用例 |
| 16 双端同时在线协调 | 场景 D（桌面流实时收到 Bot 的决策；桌面先答时 Bot 被拒） |
| 17 已处理审批不再执行 | 场景 A/D + 事后核验 |

隔离测试入口说明：测试中的"桌面 actor"是一个经同一 controld relay、说同一 chat-v3 协议的第二个客户端（不是 Electron UI，也不是伪造的 Bot clientId）；"Host"是按真实方言严格编解码的 fake host。真实 Linux Host 的验证见第 5 节。

---

## 5. 真实 Linux Host 验证（重跑完成）

环境：子 Agent 2 恢复并保持运行的共享联调环境（`docs/yanhuo-linux-host-integration.md`）：Host `127.0.0.1:14879`（SSH 本地端口转发 `yanhuo001.boxd`），`machineId=linux-l4-dev-01`，回环 mock 模型 `127.0.0.1:33679`，候选 CLI `/tmp/yanhuo-level3-linux/bin/yanhuo`（SHA-256 `6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961`，运行前经 ssh 核对）。Host 引擎为 `cli` 模式且 `resolvedCliPath` 有效。

harness：`TestLevel5RealLinuxHostSharedSession`（`host_session_takeover_real_test.go`，需环境变量才运行）。一次完整运行：

```powershell
ssh -N -L 127.0.0.1:14879:127.0.0.1:14879 yanhuo001.boxd    # 隧道（未开放公网端口）
$env:YH_LEVEL5_REAL_MACHINE_ID="linux-l4-dev-01"
$env:YH_LEVEL5_REAL_SSH_ALIAS="yanhuo001.boxd"
$env:YH_LEVEL5_REAL_HOST_URL="http://127.0.0.1:14879"
$env:YH_LEVEL5_REAL_EVIDENCE="<worktree>/docs/yanhuo-level5-bot-takeover-evidence-20261219.json"
C:\Go\bin\go.exe test ./internal/control/ -run TestLevel5RealLinuxHostSharedSession -count=1 -v
# --- PASS: TestLevel5RealLinuxHostSharedSession (193.74s)
```

调用链：本机 in-process **真实 controld**（`relayAccessFixture` 起的真实 `Server`，`agent.*` 真实代码路径，经 loopback relay）→ 测试侧 relay 桥（实现 Host 端 `/v2/control` 协议：`stream:dial`、`http:request/http:end` 帧、WS 双向转发，与 Host Service 自带 `TunnelClient` / 桌面 `remote-ssh-relay-bridge` 同构，所有请求/帧原样转发）→ SSH 隧道 → 真实 Linux Host Service → chat-v3 → Chat Runtime → ACP → `yanhuo acp`（候选 CLI）→ Linux 工作区 `/tmp/yanhuo-level5-bot/project-b`。

### 5.1 隔离与 fail-fast

- 操作者真实的 `~/.yanhuo/providers.json`（含本地 runtime 与真实 provider）**未被读取**：harness 把 `HOME`/`USERPROFILE` 指向临时目录，仅写入 `defaultRuntime = {runtimeMode:"host-workspace", target:{machineId:"linux-l4-dev-01", workspaceId, projectId}}`，没有任何 provider；
- harness 断言 `loadBotModelSelection()` 返回错误（本地无可用模型 provider），并在首个 Bot turn 派发前断言 `seedBotTurnExecution` 的 seed 为 `host-workspace / linux-l4-dev-01 / <workspace>`，否则 `t.Fatalf("isolation fail-fast: …")`；
- 证据 JSON `isolation`：`homeIsolated=true, operatorProvidersRead=false, localModelSelectionAvailable=false, seedKind=host-workspace, seedMachineId=linux-l4-dev-01, seedWorkspaceId=099b076b-…, failFastVerified=true`；
- 独立单测 `TestLevel5RealIsolationGuard` 另外证明守卫会拒绝 `local` / `ssh` / 错机器 / 错工作区 seed；
- 进程内证伪：证据 `paidModelCalls=0`，全部模型请求只落在 Linux 回环 mock（`state/mock.log`）。

### 5.2 场景 A–F 实测结果（全部 PASS）

| 场景 | 结果 | 真实主机证据要点（完整见证据 JSON） |
| --- | --- | --- |
| **A** 桌面创建任务 → Bot 查询 → Bot 审批 → 桌面查看结果 | **PASS** | 桌面经隧道创建会话并 `MOCK_WRITE:/tmp/yanhuo-level5-bot/project-b/level5-a-51865.txt` 发起 turn（hostTurn `02857e33-…`）；Bot `hostSessionState` 查到 `activeTurn`、`pendingApprovals=[approval:call_mock_30 "Allow write_file (write)?" + 4 个 options]`、`toolSummary=[write_file running]`、`engine=yanhuo-coder-acp`；Bot attach 后镜像到 Bot journal 并 `respondToApproval(accept)`；桌面实时流与 journal 均看到 `approval answered/accept`、`tool_call completed`；Linux 独立核验文件内容 `LEVEL5-A-51865`，sha256 `070456c9…`；随后 mock 循环产生的 follow-up 审批被 Bot 取消，attach turn 与 host turn 均 `interrupted` |
| **B** Bot 创建任务 → 桌面恢复 → 桌面继续执行（并验证 Bot 续聊同一会话） | **PASS** | Bot 创建会话 `5706f61f-…`（harness `yc-9d662c42f6e988b1`），真实审批 `approval:call_mock_26` 经 Bot 批准后写入 `level5-b-51865.txt`（`LEVEL5-B-51865`，sha256 `527b4cce…`）；follow-up 取消（bot/host turn 均 interrupted）；`hostHistory`（`listHostSessions`）列出该会话 `live=true`、`harnessSessionId` 一致；桌面重放 journal 后在同一会话继续（hostTurn `21faa92a-…`，`MOCK_REPLY: desktop continues 51865`），`harnessSessionId` 未变；Bot attach 快照完成，`hostTurnState` 的 machineId/workspaceId/chatSessionId/harnessSessionId/engine/operation 全部一致；Bot 点名 `chatSessionId` 续聊成功（turn `be5029df-…`）且仍为同一会话 |
| **C** 桌面关闭 → Bot 继续控制 → 桌面重新连接 | **PASS** | 桌面创建会话并发出 `MOCK_WRITE:…level5-c-51865.txt` 后不打开流、不审批（模拟关闭）；Bot `hostSessionState` 看到在线活跃 turn 与 pending 审批；Bot attach + 批准后 Linux 落盘 `LEVEL5-C-51865`（sha256 `d53ccebc…`）；取消 follow-up 后 turn 均 interrupted；桌面重新连接：新流重放看到 `approval answered/accept`、journal 中 `tool_call completed`、会话仍 live，并可继续对话（`MOCK_REPLY: desktop back 51865`） |
| **D** 桌面和 Bot 同时在线 → 一方审批 → 另一方状态同步 | **PASS** | D1：Bot 批准 `approval:call_mock_35`，桌面实时流同步看到 `answered/accept`，Linux 落盘 `level5-d1-51865.txt`（`LEVEL5-D1-51865`，sha256 `be69c051…`）；D2：桌面先用直连 chat-v3 批准 `approval:call_mock_37`，Linux 落盘 `level5-d2-51865.txt`（`LEVEL5-D2-51865`，sha256 `800bac8c…`），Bot 侧 journal 同步为 `answered/accept`，Bot 随后尝试 `decline` 被拒：`approval request has already been answered`，Host 最终决策仍为 `accept`（只执行一次） |
| **E** Bot 取消任务 → Linux 工具进程退出 → 桌面状态更新 | **PASS** | 桌面创建 `MOCK_CMD:sleep 9317; echo LEVEL5-E-DONE-…` 会话；Bot attach 并批准 `approval:call_mock_*` 后，Linux 上实际出现工具进程（取消前 `pgrep -f '[s]leep 9317'` = `1145016 1145017 1145018 1145019`）；Bot `interruptTurn` 后 Bot attach turn `interrupted`，工具进程数归 `0`；桌面实时流与 journal 的 turn 状态均变为 `interrupted`（hostTurn `aaba367a-…`） |
| **F** 错误机器 / 无权限 / 跨工作区 / 未知会话 | **PASS** | 真实后端逐项拒绝：`unknown-machine`（`not registered in organization`）、`other-workspace-session`（`belongs to workspace …, not workspace …`）、`unknown-session`（`does not exist on machine`）、`no-host-access`（`does not have access to host-workspace target machine`）、`continue-other-workspace`（Bot turn `failed`，`refusing to continue it under another workspace`）；拒绝前后 Host 会话数不变（ws1 `15→15`，ws2 `1→1`），未创建替代会话 |

补充观察（证据 `bridgeRequests`）：经 relay 桥实际到达 Host 的请求计数 —— `createSession=1`、`prompt=2`（Bot 创建 + 点名续聊；桌面 prompt 走直连隧道不计）、`respondToApproval=5`、`cancelTurn=6`、`streams=7`；所有 Bot 侧调用均经 `controld → relay → 桥 → Host`，没有直连 Host 的 Bot 路径。

### 5.3 运行环境与清理

- 共享 Host 未重启、未清理、未改端口；未以相同 ORG 启动第二个 Host；未开放任何公网端口；仅复用/创建 `/tmp/yanhuo-level5-bot/project-b` 及其本地工作区（ws1 `099b076b-…`、ws2 `54bbfca7-…`），以及新增本轮的 marker 文件与聊天会话；
- harness 在 `t.Cleanup` 中通过 Host `closeSession` 关闭**本次运行自己创建**的聊天会话；运行后检查 Linux 上无本 harness 的 `yanhuo acp` 进程残留（仅剩基础设施探测会话的 CLI 进程），`sleep 9317` 无残留；
- 本轮期间未发现其他工作流中断共享 Host 或移除 CLI；`TestLevel5RealLinuxHostSharedSession` 结束后已关闭 SSH 本地端口转发。

### 5.4 历史环境事件（已恢复，记录留档）

2026-12-19 22:00:03 共享测试机上的 `yanhuo acp` 进程被外部终止且 `/tmp/yanhuo-level3-linux/bin/yanhuo` 被移除（非本 Agent 操作），导致当时未能完成真实主机场景 B–F。子 Agent 2 已恢复 CLI 与 Host；本轮重跑前经 ssh 核对 CLI SHA-256 = `6b6aa917…`、Host/mock 回环监听与健康检查正常。另外，真实主机 harness 早期版本自身修复了 4 个测试侧问题（桌面 actor 对 `getItems/getSession` 误用 POST → 改 GET；`commandId` 非 UUID → 改为 UUID；SSH 隧道 keep-alive 陈旧连接导致一次 120s 挂起 → 改用无 keep-alive 短连接并对只读查询重试一次；`pgrep -f 'sleep 9317'` 自匹配使「进程已退出」判定永假 → 使用 `[s]leep 9317` 模式），这些均只影响 harness，不影响产品代码。

---

## 6. 需要桌面端（子 Agent 3）配合的接口

1. **Bot 运行策略面板**：增加"接管已有云端会话"入口——调用 `agent.listHostSessions` 列出目标机器会话，选中后调用 `agent.attachHostSession`，并用 `agent.hostSessionState` 展示进度/待审批/工具摘要；
2. **审批卡片**：Bot 会话里的 `approval_request` 条目（含 `options`：allow_once / allow_always / reject_once / reject_always）应可直接调用既有 `agent.respondToApproval`；对 `CONFLICT … already been answered` / `approval request has already been answered` 给出"另一端已处理"的提示；
3. **会话标识展示**：桌面会话列表可显示 `harnessSessionId`/`chatSessionId`，便于用户在 Bot 侧按 id 点名接管或续聊（`agent.promptSession` 的 `chatSessionId`）；
4. **引擎配置**：共享 Linux 测试 Host 当前为 `cli` 引擎（`/tmp/yanhuo-level3-linux/bin/yanhuo`）；如桌面测试依赖 builtin，请与基础设施工作流协调同一设置；
5. **注意**：Bot 执行目标由 controld 所在机器的 `~/.yanhuo` 配置（`defaultRuntime.target` / `runtimeMode=host-workspace`）决定；桌面 `BotRuntimeControls` 必须显式选择"固定云端工作区"，否则 Bot 会在本机执行（本轮 harness 通过隔离 HOME + fail-fast 守卫规避）；
6. 新增文案需补齐全部 `SUPPORTED_LOCALES`（本轮未改桌面 renderer）。

---

## 7. 未验证项与后续

| 项 | 状态 | 说明 |
| --- | --- | --- |
| 真实消息平台（Telegram/Discord/飞书等）消息 → Bot → controld → Host 全链路 | **NOT TESTED** | 测试机未部署 `yanhuo-remote-v2` 真实消息通道；按 brief 使用隔离测试入口并通过真实 controld 后端链路验证 |
| Electron 桌面 UI 发起/接管/审批/取消的界面操作 | **NOT TESTED（本子 Agent）** | 桌面 actor 使用 Electron chat pane 相同的传输（SSH 隧道 + chat-v3 协议 + PSK）与 `SessionClient` 语义，但不是 Electron UI；真实 UI 由子 Agent 3 在同一共享 Host 上验收 |
| 真实付费模型推理 | 未调用（按约束） | 使用 Linux 回环 mock 模型（`MOCK_WRITE`/`MOCK_CMD`/`MOCK_REPLY`）；证据 `paidModelCalls=0` |
| 原生 ACP 会话内 `chatSessionId` 的原生 CLI 进程标识 | 未单独核对 | 同一性以 Host `harnessSessionId`（`yc-…`）在创建/续聊/重放中的不变性为证 |

---

## 8. 变更清单

修改：`yanhuo-remote-v2/internal/control/{agents.go, bot_llm.go, host_workspace_runtime.go, hostagent_client.go, trpc.go, host_workspace_test.go}`
新增：`internal/control/host_session_takeover.go`、`host_session_takeover_test.go`、`host_session_takeover_real_test.go`、`host_session_takeover_probe_test.go`、`docs/yanhuo-level5-bot-takeover.md`、`docs/yanhuo-level5-bot-takeover-evidence-20261219.json`

未执行 `git commit/push/reset`；未修改桌面 renderer、构建/打包脚本与 TS 测试夹具；未重启或清理共享 Linux 环境。
