# YanhuoRemote V2 手机端设计方案（M1）

> 状态：设计定稿待评审。本文整合了对现有代码的逐文件核实、session runtime 后端接线设计、前端架构与 H5 交互演示三部分。
> 配套交互演示：`design/mobile-h5-demo.html`（单文件，双击即开，mock 引擎驱动完整 M1 功能矩阵）。
> 本设计不改动任何现有代码；所有对现状的论断均给出 `file:line` 引用（行号以当前工作区为准）。

---

## 1. 目标与范围

手机端 = Go 版 hostd agent 能力面的 **1:1 投影**：

- **范围内**：Tier-1 ACP 驱动的全部能力（会话创建/恢复、prompt 文本+图片、流式输出、工具调用、计划、审批、取消、模型/模式/档位切换、usage/成本、进程诊断）；relayd 通路复用；journal 游标数据面。
- **范围外**：Tier-2 oneshot（zcode/opensquilla/hermes/aider）与 Tier-3 pty（powershell）驱动尚未实现——手机 UI 落成后零成本复用；Webhook 推送（notify）、blob 分页拉取、语音输入、Diff 高亮均为 M2+。

**主体边界**：手机端完全不经过 controld。路径固定为 `PWA（relayd 托管）→ relayd /api/hosts/{id}/rpc → yamux 隧道 → hostd`。controld 只服务旧 Electron 桌面端，两套客户端并行互不干扰。

---

## 2. 现状核实摘要（设计前提）

| 事实 | 引用 | 含义 |
|---|---|---|
| relayd RPC 是单次往返，硬编码 30s 超时 | `internal/relay/server.go:198,228,236-259` | 任何等 agent 的 RPC 都会超时，**prompt 必须异步提交** |
| hostd 每流一 goroutine，RPC ctx 25s | `internal/tunnel/client.go:75,85,92` | spawn 类 RPC 预算 25s，启动超时必须显式下调 |
| dispatch 现有 9 方法，全部 CRUD，无驱动接线 | `internal/runtime/service.go:52-142` | 缺"session runtime"中间层 |
| acp.Client 10 个方法全部实现并带测试 | `internal/drivers/acp/client.go`（Start:72, Initialize:178, NewSession:219, LoadSession:241, Prompt:266, Cancel:285, RespondPermission:292, CancelPermission:299, SetConfigOption:308, SetMode:327, Events:156） | 驱动就绪，只差接线 |
| Prompt 无超时（阻塞至 agent 回包） | `internal/drivers/acp/client.go:262-266` | turn 进度只能靠 journal，不能靠 RPC 等待 |
| 20 种 NormalizedEvent kind，Raw 始终保留 | `internal/drivers/acp/events.go:15-55` | 聊天流渲染的完整素材，unknown 不丢信息 |
| command_dedupe 表已建，`RememberCommand`/`LookupCommand` 已实现（24h 窗口）但 dispatch 未接线 | `internal/store/store.go:111-157` | 幂等基础设施就绪 |
| journal seq 事务内严格递增无洞，`JournalSince` 游标重放 | `internal/store/journal.go:39-126` | 轮询天然增量；并发 append 会撞 last_seq 乐观锁（:74-76），需重试封装 |
| Turn 状态机 running→terminal 单向；`MarkInterruptedTurns` 已实现但 hostd 从未调用 | `internal/store/turn.go:96-136,157-170`；`cmd/hostd/main.go` | 重启恢复缺一行调用 |
| 进程死亡链：stdout EOF → failAll → Events close | `internal/drivers/acp/rpc.go:71-98`, `client.go:88-95` | 死亡检测免费获得 |
| Windows Job Object kill-on-close：hostd 死→agent 树亡 | `internal/supervisor/launch.go:59-99` | 重启不留孤儿进程 |
| LoadSession 会重放历史（session/update 流） | `internal/drivers/acp/client.go:241-264` | 恢复时必须抑制重放落盘，否则污染游标 |
| PWA 侧 `callHostRpc` 不支持 params，`RpcMethod` 仅两种 | `web/src/lib/api.ts:93-105`, `web/src/lib/types.ts:39` | 前端准入依赖，M1 任务清单 |

---

## 3. 总体架构与数据流

```
手机 PWA (web/dist, relayd 托管)
   │  POST /api/hosts/{hostId}/rpc   (单往返 ≤30s)
   ▼
relayd (云) ── yamux OpenStream ──▶ hostd (本机)
                                      │ dispatch
                                      ▼
                              session runtime (新中间层)
                                      │ 事件泵
                                      ▼
                        acp.Client ◀── journal.append ──▶ SQLite state.db
                          │ stdio                          ▲
                          ▼                                │ journal.since 游标轮询
                     Coding CLI 子进程 ─────────────────────┘
                (claude-agent-acp / codex-acp / ...)
```

**核心契约：异步 prompt + journal 游标消费**

1. `sessions.prompt` 立即返回 `turnId`（不等 agent）；进度、流式内容、审批、usage 全部通过 `journal.since(sessionId, sinceSeq)` 增量拉取（1~2s 间隔）。
2. 弱网写幂等：所有变更类 RPC 携带客户端生成 `commandId`，hostd 落 `command_dedupe` 去重。
3. turn 终态以 journal 事件（`turn_completed/failed/cancelled`）+ `turns.finish` 落库为准，且**先 journal 后 FinishTurn**（前端先看到终态事件，最后几帧必已到达）。

**M1.5 升级路径**：relayd 增加 `/api/hosts/{hostId}/events` WSS（把 hostd 的 yamux events 流映射为 web WS），轮询降级为断线兜底。协议常量已预留（`internal/protocol/types.go:12`）。

---

## 4. 功能覆盖矩阵（Go 能力 → 手机 UI → RPC）

| Go 能力（acp.Client） | 手机端 UI | RPC method | 幂等 |
|---|---|---|---|
| agents.list（10 预设扫描） | 新会话页选 agent（已安装高亮，未安装显 loginHint） | 已有 | - |
| NewSession(cwd) | 新会话流程：选 agent + cwd → 创建即入聊天 | **sessions.spawn**（新） | 是 |
| Prompt(text/image/resource_link) | 聊天输入栏 + 图片附件 | **sessions.prompt**（新，异步） | **必须** |
| Cancel | 运行中"停止"按钮 | **turns.cancel**（新） | 是 |
| permission_request | 全屏审批卡（options→大按钮）+ 阻塞指示 | **approvals.respond / approvals.cancel**（新） | 是 |
| SetConfigOption | 设置 sheet：模型/effort/autoCompact | **sessions.config**（新） | 是 |
| SetMode | 设置 sheet：mode 切换 | **sessions.mode**（新） | 是 |
| LoadSession | 会话点开续聊；进程死后自动恢复 | **sessions.load**（新）+ lazy resume | 是 |
| Events 20 kind | 聊天流渲染（见 §6.2 映射表） | journal.since 轮询 | - |
| PromptResult.usage + usage_update | turn 状态条（tokens/cost/耗时）+ 成本汇总 | turns.finish 数据面 | - |
| StderrTail/PID | 诊断面板（spawn 失败/崩溃排查） | **sessions.debug**（新，读） | - |

---

## 5. 后端设计：session runtime 中间层

### 5.1 新 RPC 方法面

通用约定：
- 变更类方法支持可选 `commandId`；dispatch 前查 `LookupCommand`，命中回放缓存响应；成功后 `RememberCommand` 记录 result。
- 错误码沿用 string 风格，新增：`agent_not_installed`、`spawn_failed`、`session_not_found`、`session_not_running`、`turn_in_progress`、`approval_not_found`、`agent_error`、`timeout`。
- ContentBlock wire 形状直接复用 `acp.ContentBlock`（`internal/drivers/acp/wire.go:93-107`）。

**sessions.spawn**（单方法，否决 spawn+create 组合：spawn 是"建行→拉进程→initialize→new→回写"的原子业务流，拆开则中间态无法收口；实测链路 2-8s < 25s 预算）
```json
// params
{ "commandId": "uuid", "agentId": "claude", "cwd": "D:/proj",
  "workspaceId": "default", "profileId": "claude",   // 缺省值,两列 NOT NULL
  "title": "可选", "model": "可选", "mode": "可选", "effort": "可选", "env": ["K=V"] }
// result
{ "session": { ...store.Session 全字段,含 nativeSessionId },
  "agent": { "name": "claude-agent-acp 报告名", "protocolVersion": 1, "pid": 1234 } }
```
错误：`agent_not_installed` / `spawn_failed`（message 带 StderrTail 尾部）/ `timeout`。
实现要点：`supervisor` 新增导出 `PresetCommand(agentID)`（presets 目前私有，`internal/supervisor/scan.go:23-44`）；`acp.Options.StartupTimeoutMs` 显式 **15000**（默认 120s 超 relay 25s 预算，`internal/drivers/acp/wire.go:42-45`）。

**sessions.prompt**（核心，异步）
```json
// params
{ "commandId": "uuid", "sessionId": "sess-x", "summary": "≤100字摘要,可选",
  "content": [ {"type":"text","text":"..."}, {"type":"image","mimeType":"image/png","data":"<b64>"},
               {"type":"resource_link","uri":"file:///D:/x.py","name":"x.py","mimeType":"text/x-python"} ] }
// result — 立即返回
{ "turnId": "turn-x", "sessionId": "sess-x" }
```
错误：`session_not_found` / `session_not_running`（lazy resume 失败时）/ `turn_in_progress`（串行闸门）/ `agent_error`（同步窗口内可测的拒绝）。
**幂等必须**：弱网重发同 commandId 不得重复提交 prompt，dedupe 命中返回同一 turnId。

**turns.cancel**：`{commandId, sessionId}` → `{ok:true, turnId?}`；无 running turn 也返回 ok（cancel 天然幂等）。实现走 `client.Cancel`（notification 不等待，`client.go:285-287`），收尾由 promptWorker 在 Prompt 返回 `stopReason=="cancelled"` 后落盘。M1 为尽力而为：agent 不响应 cancel 时 turn 停留 running，写入 API 文档；M1.1 加 `sessions.kill` 兜底（见决策 D3）。

**approvals.respond / approvals.cancel**
```json
{ "commandId": "uuid", "sessionId": "...", "approvalId": "appr-x", "optionId": "allow" }
```
关键设计：ACP request id 是**原始 JSON token**（`events.go:102-129`，`rpc.respond` 要求原样回写，`rpc.go:229-233`）。runtime 收到 `permission_request` 时生成自有 `approvalId`，内存表 `approvalId→rawID`；journal 事件只暴露 `approvalId + title + description + options[]`，raw id 不出 hostd。响应时查表还原。错误 `approval_not_found`（已被响应/被 agent 撤回/turn 结束清理/进程重启丢失）。

**sessions.config**：`{commandId, sessionId, configId:"model|effort|…", value:<任意JSON>}` → `{ok:true}`；走 `SetConfigOption`（内部 configMu 已串行），成功后回写 session 行 `active_model/active_effort`（store 新增方法）。

**sessions.mode**：`{commandId, sessionId, modeId}` → `{ok:true}`；走 `SetMode`。v2 agent 已删该方法——若 agent 返回 method-not-found 类错误，透传 `agent_error`，前端结合 `config_option_update` 事件降级到 `sessions.config`（hostd 保持薄，见决策 D7）。

**sessions.load**（恢复入口）：`{commandId, sessionId, cwd?}` → `{ok:true, nativeSessionId, replayed:false}`。registry 无进程时：Launch→Initialize→`LoadSession(nativeSessionId, cwd)`；`SessionMissing`（`wire.go:81-88`）则回落 `NewSession` 并回写；journal 写 `session_resumed`。

**sessions.debug**（读）：返回 `{running, pid, agentId, agentName, protocolVersion, startedAt, stderrTail(4000字尾), activeTurnId, pendingApprovals[]}`。另建议 `sessions.get` 顶层合并动态字段 `{running, pid, activeTurnId}`（旧字段不动，前端零破坏，决策 D6）。

### 5.2 模块布局（全部落在 internal/runtime，不新增顶层包）

```
internal/runtime/
  service.go   现有;Service 增加 rt *Runtime;dispatch 增新 case
  runtime.go   Runtime struct(注册表)、spawn/resume 编排、Shutdown
  events.go    事件泵:NormalizedEvent→journal(blob 分流/审批挂起/usage 聚合)
  turn.go      prompt worker、turn 状态映射、cancel
  approvals.go pending 审批表 + respond/cancel
  config.go    config/mode 转发 + session 行回写
  debug.go     sessions.debug / sessions.get 动态字段
  dedupe.go    commandId 幂等 wrapper(Lookup→执行→Remember)
  errors.go    错误码常量与 acp.Error→RPCError 映射
internal/store/            新增 UpdateSessionNativeID / UpdateSessionConfig
internal/supervisor/scan.go 新增导出 PresetCommand(agentID)
```

### 5.3 核心类型（示意，可直接落地）

```go
type Runtime struct {
    store   *store.Store
    blobDir string                     // <configDir>/blobs
    mu    sync.Mutex                   // 仅保护 procs 增删查
    procs map[string]*sessionProc      // sessionId → 活进程
}

type sessionProc struct {
    rt        *Runtime
    sessionID string
    agentID, agentName string          // agentName ← InitializeResult.AgentName()
    protoVer  int
    cwd       string
    client    *acp.Client
    turnMu     sync.Mutex
    activeTurn *turnState              // nil=空闲;CAS 占位防并发双 turn
    apprMu    sync.Mutex
    pending   map[string]*pendingApproval  // approvalId → 挂起审批
    apprByRaw map[string]string            // raw id → approvalId
    resuming  atomic.Bool              // LoadSession 重放抑制开关
    dead      chan struct{}
}

type turnState struct {
    turnID string
    done   chan struct{}
    usageMu sync.Mutex
    usage   *acp.PromptUsage           // 事件泵从 usage_update 聚合
    cost    json.RawMessage
}

type pendingApproval struct {
    approvalID string
    rawID      json.RawMessage        // 原样回传 RespondPermission
    ev         acp.PermissionEvent
    turnID     string
    createdAt  time.Time
}
```

**锁模型**（自顶向下，绝不跨 RPC 持有）：
1. `Runtime.mu`：map 读写即放。
2. `sessionProc.turnMu`：prompt 占位/收尾互斥闸。
3. `sessionProc.apprMu`：审批表。
4. acp.Client 自带：configMu 串行化 config/mode（`client.go:308-315`）、rpcConn.mu 帧写互斥（`rpc.go:39-44,249-264`）、eventQueue 无界缓冲（慢消费者不阻塞 stdio 读泵，`client.go:390-437`）。
5. store：sqlite 单连接 + `AppendJournalEvent` last_seq 乐观锁；**事件泵与 RPC handler 并发 append 同一 session 会撞锁**（`journal.go:74-76`）→ runtime 封装 `appendJournalRetry`（指数退避 ×3，仍失败降级 inline 追加）。

### 5.4 spawn 时序（同步完成，预算 25s）

```
1. dedupe 查 LookupCommand ──── 命中→回放缓存 result
2. supervisor.PresetCommand(agentId) → 未安装 → agent_not_installed
3. store.CreateSession({WorkspaceID:"default", ProfileID:agentId, ...})  // 行先建
4. acp.Start(Options{Spec{Path,Args,Dir:cwd,Env}, StartupTimeoutMs:15000})
5. Initialize → 失败→ Close() + UpdateSessionStatus(id,"error") + 返回 spawn_failed
6. NewSession(ctx, cwd) → nativeSessionId;  params 指定 mode/model 时此处下发
7. store.UpdateSessionNativeID + UpdateSessionConfig
8. registry 注册 + 启动事件泵 goroutine
9. journal: session_started{agentName,pid,protocolVersion,cwd}  (seq=1)
10. RememberCommand(result) → 返回 {session, agent}
```
失败路径统一：Close()（stdin→2s grace→kill）→ status="error" → journal `spawn_failed{stage,error,stderrTail}` → 返回错误。**行保留不删**（手机端可看诊断；清理策略 M2，决策 D4）。

### 5.5 事件泵（events.go）

```
go pumpEvents(proc):
  for ev := range proc.client.Events():
    if proc.resuming.Load() { continue }        // 重放抑制
    eventType := string(ev.Kind)                // 直接用 ACP kind 裸值
    turnID := proc.currentTurnID()              // running turn 盖戳,孤儿事件留空
    payload := marshal(精简视图 + Raw)
    if len(payload) > 4096:                     // store.InlinePayloadLimit
        写 <configDir>/blobs/<sessionId>/<seq>.json → LargeBlobPath
        (写文件失败→回退 inline)
    appendJournalRetry(...)
    分支:
      EventPermissionRequest     → 分配 approvalId 登记双表;journal payload 只含 approvalId
      EventServerRequestCancelled→ apprByRaw 反查;撤 pending;journal permission_cancelled
      EventUsageUpdate           → activeTurn.setUsage(ev.Usage)
  // Events close(stdout EOF/failAll)
  markProcessExited(proc)
```

**eventType 命名**：ACP 裸 kind（`agent_message_chunk`/`agent_thought_chunk`/`tool_call`/`tool_call_update`/`usage_update`/`current_mode_update`/`config_option_update`/`notice`/`unknown_update`…）+ runtime 合成事件：`user_prompt`、`turn_completed`/`turn_failed`/`turn_cancelled`、`permission_request`、`permission_resolved`、`permission_cancelled`、`process_exit`、`session_started`、`session_resumed`、`spawn_failed`。

**turnId 盖戳**：只盖当前 running turn；turn 结束后迟到的孤儿帧 turnID 为空，前端归会话流不归 turn。

### 5.6 prompt → turn 生命周期（turn.go）

```
dispatch(sessions.prompt):
  proc := rt.get(sessionId)   // 无 → lazy resume(§5.8) 或 session_not_running
  turnMu.Lock(); activeTurn != nil → turn_in_progress
  turn := store.StartTurn({SessionID, UserPromptSummary})
  activeTurn = &turnState{turnID}; appendJournal(user_prompt, turnID)
  go promptWorker(...); turnMu.Unlock(); return {turnID}

promptWorker:
  result, err := client.Prompt(ctx, nativeSessionId, content)   // 无超时
  分类:
    err==nil && stopReason ∈ {"end_turn",""}(含 null result) → completed
    err==nil && stopReason=="cancelled"                        → cancelled
    err 是 *acp.Error                                           → failed(stopReason=ACP message)
    err 是 io/rpc closed(进程死)                                → failed(process_exit)
  usage/cost: 优先 result.Usage;cost 取事件泵聚合的 usage_update
  appendJournal(turn_completed|failed|cancelled{stopReason,usage,costUsd,durationMs})
  store.FinishTurn(...)          // 先 journal 后 FinishTurn
  activeTurn = nil
  孤儿审批清理: pending 中 turnID 匹配项逐个 CancelPermission + permission_cancelled
```

### 5.7 进程死亡处理

链路：stdout EOF → `failAll`（`rpc.go:71-98`）→ Events close → `markProcessExited`：
1. registry 摘除；
2. 挂起审批逐个 journal `permission_cancelled{reason:"process_exit"}` 后清空；
3. journal `process_exit{stderrTail}`；
4. running turn 由 promptWorker 兜底为 `turn_failed{process_exit}`（死亡发生在 Prompt 发出前窄窗口的，写入端已封死同样收敛）；
5. session 行 status 保持 active（死亡是运行时事实，`sessions.debug.running=false` 表达；恢复靠 lazy resume）。

### 5.8 hostd 重启恢复 / lazy resume

- 启动时新增：`store.MarkInterruptedTurns(ctx)`（遗留 running → interrupted/host_restart）+ shutdown 路径 `rt.Shutdown()`（逐 proc `client.Close()`）——补上目前缺失的进程清理（`cmd/hostd/main.go:105-109` 现在只关 HTTP）。
- **lazy resume**：`sessions.prompt`/`sessions.load` 发现行在库、registry 无进程 → respawn：Launch→Initialize→`LoadSession(nativeSessionId, cwd)`；`SessionMissing` 回落 NewSession 并回写。总时长 spawn(2-8s)+load(1-3s) < 25s 预算。
- **重放抑制**（关键）：agent 的 session/load 会把历史以 session/update 重放（`client.go:241-264`）。journal 已是唯一真相源，重放会重复历史事件、污染游标 → `resuming` 原子标志在 LoadSession 期间丢弃重放帧，只落一条 `session_resumed`。前端游标继续，历史完整无重复。

### 5.9 并发分析

| 场景 | 收敛机制 |
|---|---|
| 同会话并发 prompt | turnMu + activeTurn 占位：第二个得 `turn_in_progress`（排队语义交给 PWA）；同 commandId 重试由 dedupe 回放 |
| 取消遇到挂起审批 | 三个入口（turns.cancel / approvals.cancel / agent `$/cancel_request`）都收敛：pending 删除幂等（后到者 `approval_not_found`）；turn 终态由 FinishTurn 乐观检查唯一化（`turn.go:118-120`） |
| 两台设备同会话 | 读：游标各持互不干扰；写：prompt 闸门串行、审批表先到先得、config 走 configMu；最终一致收敛到同一 journal 序列 |
| yamux 多流并发 | 每请求独立流+goroutine，慢 spawn 不阻塞其他会话轮询；竞争点仅 sqlite 单连接（短查询足够）与 last_seq 撞锁（appendJournalRetry 兜底） |

### 5.10 时序走查（两条关键路径）

**① prompt → 流式 → 审批阻塞 → 批准 → 完成**
spawn（3-8s，journal seq=1 `session_started`）→ prompt 占位返回 turnId（<1s，seq=2 `user_prompt`）→ agent 流式（seq=3,4,5… chunk/thought/tool_call，PWA 1-2s 轮询渲染）→ agent 发 request_permission（seq=N `permission_request`，approvalId=A1，agent 阻塞）→ PWA 轮询到、弹审批卡 → `approvals.respond`（`RespondPermission(rawID)`，seq=N+1 `permission_resolved`）→ agent 继续 → Prompt 返回 `{end_turn, usage}` → seq=M `turn_completed` + FinishTurn。 

**② turn 进行中 hostd 重启**
t0: T1 running，journal 到 seq=37。t1: hostd 死——WAL 已落盘（每事件独立事务）；Job Object kill-on-close 连带 agent 树亡（现成行为）；T1 留在 running。t2: 重启——`MarkInterruptedTurns` → T1=interrupted/host_restart；registry 空（内存态）；journal 不补写（turns 行状态表达中断）。t3: PWA 继续 `journal.since{37}`，无新事件。t4: 用户继续聊 → prompt 触发 lazy resume → 重放帧全丢弃 → seq=38 `session_resumed` → seq=39 `user_prompt`(T2) → 流式 seq=40+。游标无重复无跳号。

### 5.11 测试策略（复用 acp fake agent）

fakeServer/fakeTransport（`fakeserver_test.go:47-196`）可脚本化内存 agent：`handleMethod` 装方法脚本、`askClient` 模拟审批、`markExited` 模拟死亡；经 `CommandFactoryFunc`（`command.go:52-58`）注入。障碍：fake 在 `_test.go`（包内私有）。**建议**：提升为导出测试支持文件（同包零重写），runtime 测试注入 `acp.CommandFactory`（Runtime 构造接受 factory，生产传 nil 走 ExecCommandFactory）。

测试矩阵（11 项）：spawn 成功/失败（status=error+事件+Close）、prompt→流式→turn_completed（seq 连续+turnId 盖戳+FinishTurn usage+终态事件在最后）、审批全链（outcome 帧形状断言）、`$/cancel_request` 后 respond→`approval_not_found`、turns.cancel、进程死亡（failed+`process_exit`+registry 摘除）、重启模拟（重放丢弃+`session_resumed`+游标无重复）、幂等（同 commandId 二发无重复 Prompt 帧）、并发（N prompt 恰 1 成功；append 撞锁重试）、e2e（relayd+hostd+yhctl `rpc --params`，`cmd/yhctl/main.go:63-90` 已支持 params）。

### 5.12 工作量估算

| 部分 | 估算 |
|---|---|
| 薄壳：dispatch 新 case + dedupe wrapper + approvals/config/mode 转发 + sessions.debug + store 两个方法 + PresetCommand + main.go 三处 | ~1.5 天 |
| 中等：spawn/resume 编排 + promptWorker + turn 映射 | ~2 天 |
| 复杂：事件泵全链 + 死亡/恢复竞态收口 | ~2.5 天 |
| 测试（fake 提升 + 11 项矩阵） | ~3 天 |
| **hostd 合计** | **~9 个工作日** |

---

## 6. 前端设计

### 6.1 视图结构（移动优先单栏）

```
主机列表(升级现有 HostsPanel:状态灯+运行中 Agent 指示)
 └─ 会话列表(agent 徽章/标题/状态灯/最近摘要/累计成本/中断横幅)
     └─ 聊天视图
         ├─ 消息流:气泡 + 思考折叠卡 + 工具卡 + 计划卡 + 系统横幅
         ├─ turn 状态条:运行中/等待审批/已完成/已中断 + tokens/cost/耗时
         ├─ 全屏审批卡(options→大按钮)
         ├─ 会话设置 sheet:modes + model/effort + commandId 幂等说明
         └─ 粘性底部输入栏:文本 + 图片附件 + 发送/停止
 演示控制(debug,demo 独有):手动触发 20 种 kind + 速度 + 帧日志 + 重置
```

### 6.2 事件 kind → UI 映射（20 种全落位）

| kind | UI | kind | UI |
|---|---|---|---|
| agent_message_chunk | 代理气泡流式打字 | plan / plan_update | 计划卡勾选清单 |
| agent_message | 整条落盘去光标 | usage_update | 状态条 ctx/cost |
| agent_thought_chunk / agent_thought | 折叠"思考"卡 | current_mode_update | 设置 sheet 模式高亮 |
| user_message(_chunk) | 用户气泡（含图片） | config_option_update | 模型/档位回执 |
| tool_call / tool_call_update | 工具卡（状态补丁） | available_commands_update | 设置 sheet 可用指令 |
| tool_call_content_chunk | 工具卡实时输出区 | session_info_update | 标题更新 |
| permission_request | 全屏审批卡+阻塞条 | notice | 三色系统提示卡 |
| server_request_cancelled | 撤回审批卡→警告 | unknown_update | 原始 JSON 折叠块兜底 |

### 6.3 PWA 改造任务（M1 前端清单）

1. `callHostRpc` 支持 params（`web/src/lib/api.ts:93-105`），`RpcMethod` 扩展（`web/src/lib/types.ts:39`）——准入依赖。
2. journal.since 轮询引擎：游标持久化（localStorage/内存）、1-2s 自适应间隔、断网退避重连后从 lastSeq 续传。
3. 聊天视图组件集：MessageStream / ToolCard / PlanCard / ApprovalCard / TurnStatusBar / ChatComposer（发送带 commandId）。
4. 会话列表 + 新会话流程（agents.list 渲染 + cwd 输入）。
5. 设置 sheet（modes/configOption 数据来自 NewSession result.Raw + config_option_update 事件）。
6. 状态管理：每会话 `events[]` + `lastSeq`；turn 聚合（chunk→message 合并、usage 聚合、pending 审批表）。

### 6.4 H5 交互演示（design/mobile-h5-demo.html）

**这就是本文档的可点击版本**——mock 引擎用真实 ACP kind 名 emit 事件（线格式镜像 `events.go`，含信封 `{sessionId, update:{sessionUpdate:…}}` 与归一化步骤），同时充当活规格。2238 行单文件，双击即开，含：

- 主机列表（2 台 mock，在线/离线守卫）→ 会话列表（中断横幅/累计成本）→ 完整聊天视图
- 脚本化模拟：任意文本触发"思考→工具→审批/中断分支→回答→usage"；关键词：`删/危险/测试`→审批、`报错/失败`→中断、`计划/方案`→计划卡、`撤回`→审批自动撤回
- 演示控制抽屉：手动触发全部 20 种 kind、速度 0.5×–3×、线格式实时帧日志、重置
- 会话设置 sheet（modes/模型/effort + commandId 说明）；localStorage 持久化会话列表
- 自查：JS `node --check` 通过；fake DOM 端到端 4 场景 19/19 断言通过

---

## 7. 分期计划

| 阶段 | 内容 | 依赖 |
|---|---|---|
| **M1-a 后端** | session runtime 全模块 + 9 个新 RPC + fake 测试矩阵（~9 天） | 无 |
| **M1-b 前端** | params 支持 + 轮询引擎 + 聊天 UI 全套（以 demo 为规格，~5-7 天，可与 M1-a 并行开发、联调收尾） | M1-a 联调 |
| **M1.5** | relayd `/api/hosts/{id}/events` WSS + PWA 订阅，轮询降级兜底 | M1 |
| **M2** | internal/notify Webhook 推送（Bark/飞书/Telegram，审批与 turn 终态秒推）、blob 分页拉取、PWA manifest/SW、sessions.kill、Diff 高亮 | M1 |

---

## 8. 待拍板决策点

| # | 决策 | 建议 |
|---|---|---|
| D1 | 一进程一会话 vs 一进程多会话 | M1 一进程一会话（隔离/崩溃语义最简）；M2 评估共享 |
| D2 | LoadSession 重放事件处理 | 丢弃（journal 是唯一真相源；代价是 hostd 重启后 agent 侧视角不可审计，可接受） |
| D3 | agent 不响应 cancel 时 turn 永远 running | M1 尽力而为+文档写明；M1.1 加 sessions.kill |
| D4 | spawn 失败的 session 行 | 保留 status=error，手机端看 stderrTail；清理 M2 |
| D5 | lazy resume 自动触发 | 自动（移动体验优先；25s 预算足够） |
| D6 | sessions.get 返回形状 | 顶层合并动态字段（旧字段不动） |
| D7 | SetMode 的 v2 回落 | hostd 透传 agent_error，前端降级 sessions.config |
| D8 | commandId 必填 vs 可选 | 可选（yhctl 调试友好）；PWA 端强制带 |
| D9 | blob 文件生命周期 | M1 不清理；M2 随会话关闭清理 |
| D10 | journal.append 继续对 PWA 开放 | 保留（调试/注水），文档约定 runtime 保留 eventType 集合 |
| D11 | StartupTimeoutMs=15000 | 必须（默认 120s 超 relay 25s 预算） |
| D12 | profileId/workspaceId 语义 | 建议即本设计：workspaceId 缺省 "default"，profileId ≡ agent 预设 id；一 session 锁定一 agent（换 agent = 新会话） |

---

*附：交互演示与本方案同目录。demo 为纯 mock，不连真实后端；M1-b 完成后由真实 PWA 替代。*
