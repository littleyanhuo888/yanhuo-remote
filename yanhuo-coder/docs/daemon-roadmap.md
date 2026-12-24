# Daemon 路线图（设计稿，本轮不部署）

> 本文是**纯设计文档**。当前实现状态：**daemon 不存在、本轮不部署**。文中描述的现有机制（writer lock、事件 seq、prompt 串行化）都是真实代码，它们是为 daemon 化预留的地基；但任何"daemon 已具备某能力"的解读都是错误的。快照 2026-12-18。

## 1. 四种宿主形态的职责差异

| 形态 | 进程生命周期 | session 所有权 | 适用场景 |
|---|---|---|---|
| **CLI**（`apps/cli`，已编码、未经人工验证） | 随终端会话生灭 | 进程独占（writer lock） | 本地交互式开发 |
| **ACP stdio**（已实现） | 随客户端（IDE/中继）生灭 | 进程独占 | IDE 集成、远程中继 |
| **SDK**（`createAgentRuntime`，已实现） | 随宿主应用生灭 | 进程独占 | 嵌入式自动化 |
| **Daemon**（不存在） | 长驻，跨客户端生灭 | daemon 独占，客户端只是"附着" | 云端、长任务、多客户端、断点续传 |

前三者共享同一限制：**进程死 = 进行中的 turn 中止**。事件溯源保证了崩溃后状态可恢复、配对完整（session-design.md 第 3 节），但"turn 跑到一半客户端断开，之后重新附着看实时进度"在当前架构下不可能——因为 core 的 `AbortController`、`promptChains`、subagent 槽位全是进程内存态。

## 2. Daemon 要解决的核心问题

**Session 所有权**：当前 writer lock（`pid:随机` token + pid 存活检测，`packages/sessions/src/index.ts` 第 347-384 行）已经保证"同一时刻只有一个进程写某 session"。Daemon 化后这个机制天然升级：daemon 是唯一 writer，锁永驻；CLI/ACP 客户端变成 daemon 的 RPC client，不再直接 open session。需要重新评估的点（设计时）：pid 复用竞态在多进程长期共存下概率上升，应考虑换成 OS 级 flock 或 Unix socket 单实例机制。

**事件游标（event cursor）**：客户端断线重连后不需要全量 replay。事件已有单调 `seq`（真实机制），daemon 只需暴露 `events(sessionId, afterSeq)` 拉取接口。当前的 v1 式全量 replay（`apps/acp/src/server.ts` 的 `replay()`）是游标机制的退化形态。调研文档中 ACP v2 的 `session/resume` cursor 语义与此对齐——daemon 是落地它的前提。

**幂等性**：客户端重发 prompt（网络重试、用户双击）不能产生两个 turn。设计要求：prompt 接口接受客户端生成的 `idempotencyKey`，daemon 在 `turn.started` 事件中记录它，重复 key 直接返回原 turn 的游标位置。当前 core **没有**此机制（`prompt()` 每次调用都开新 turn）——这是 daemon 前置工作清单中的一项。

**单 writer 与串行化**：`promptChains`（`packages/core/src/index.ts`）已把同 session 的 prompt 串行化为 promise 链。daemon 化时这个内存队列变成持久队列：客户端断开不影响队列执行，重连后从游标继续读。多客户端同时向同一 session 发 prompt 的语义需要产品决策（排队 vs 拒绝 vs 打断），代码层三种都可行。

**重附着（reattach）**：客户端断连时 turn 继续跑。重连流程：`session/list`（已有）→ `session/resume` 带游标 → 增量事件流。进行中的 turn 状态（running/thinking/executing_tool）都在持久化 `state` 事件里（真实机制），daemon 重建内存态后可直接续播。

**权限路由**：这是最难的部分。审批是交互的，而客户端可能已断开：

- 当前设计（真实）：`PermissionService` 超时默认 10 分钟，超时即拒绝（fail-closed）——daemon 场景下这个行为天然正确：客户端不在线，审批超时拒绝，turn 继续或终止，绝不静默放行；
- daemon 新增需求：审批请求需要**路由到所有附着的客户端**（任一客户端应答即生效），无人附着时排队等待 + 可配置的总超时；桌面和手机同时附着时的"谁先答谁生效"语义；
- `bypassPermissions` 模式在 daemon/云端场景的风险放大：无人值守时等同无防护。设计要求 daemon 侧支持组织级策略强制上限（hook 层已有 fail-closed 否决能力，可复用）。

## 3. 本轮已有的地基（真实代码清单）

| 机制 | 位置 | daemon 化的作用 |
|---|---|---|
| 事件溯源 + seq | `packages/sessions` | 游标重连的唯一事实源 |
| writer lock | `sessions.acquireLock` | 单 writer 语义已在 |
| prompt 串行化 | `core.promptChains` | 队列语义原型 |
| 持久化 state 事件 | `store.recordState` | 跨进程状态重建 |
| 悬空配对恢复 | `recoverInterrupted` | daemon 重启后 turn 收尾 |
| fail-closed 审批 | `permissions/service.ts` | 无人值守时的安全底线 |
| hooks 强制层 | `packages/hooks` | 组织策略注入点 |

## 4. 缺失项（daemon 前置工作清单）

1. **幂等 key**：prompt/工具审批的客户端去重；
2. **事件拉取接口**：`events(afterSeq)` 分页拉取 + 实时订阅通道（WebSocket/SSE）；
3. **审批路由与多附着**：pending 审批的持久化与扇出；
4. **daemon 生命周期管理**：单实例锁、优雅退出（drain 进行中 turn 还是立即 abort 的语义决策）、日志；
5. **RPC 层**：stdio 不再适用，需要 socket/named pipe 传输，协议可复用 ACP 帧格式；
6. **锁升级**：pid 检测 → OS flock；
7. **认证**：多客户端连 daemon 需要本地认证机制（token 文件 / peer credential）——当前完全不存在。

## 5. 明确不在本轮的事项

- daemon 不部署、不编码；
- CLI/ACP/SDK 继续以进程独占模式工作——对单用户单机场景这是正确且足够的形态；
- 云端接入（remote-host-integration.md）依赖本路线图的断连续传能力，因此云端排期在 daemon 之后。

## 6. 风险声明

若在没有 daemon 的情况下强行做云端/长任务场景：客户端断连即 turn 中止（`AbortController` 随进程死亡），虽然恢复语义保证状态一致，但用户体感是"任务被杀了"。这是当前架构的固有上限，不是 bug——文档与验收中不得暗示断连续传已存在。
