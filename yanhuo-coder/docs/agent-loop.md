# Agent Loop 设计（真实实现）

> 本文描述 `packages/core/src/index.ts` 中 `AgentCore` 的真实行为（约 920 行单文件），对应测试：`tests/unit/core.test.ts`、`tests/integration/runtime.test.ts`。快照日期 2026-12-18。

## 1. 状态机

`AgentState`（`packages/shared/src/types.ts`）共 11 个状态：

```
idle → running → thinking → executing_tool → thinking → … → completed
                     ↘ waiting_permission ↗    ↘ waiting_user（ask_user）↗
                     ↘ compacting（压缩期间不执行工具）
任意运行态 → cancelled（宿主取消）/ interrupted（崩溃恢复标记）/ failed（异常）
```

状态转换只发生在 `runTask` 内部几个固定点：

- turn 开始：`setState(session, "running")`（第 436 行）；
- 每次模型请求前：`thinking`；压缩时：`compacting`，压缩完回 `thinking`（第 487-499 行）；
- 工具执行前：`executing_tool`；权限等待时：`waiting_permission`，decision 返回后恢复 `executing_tool`（第 700-710 行）；
- `ask_user` 等待时：`waiting_user`，恢复后继续 `executing_tool`（第 772-791 行）；
- 结束：`completed`/`cancelled`/`failed` 之一，`finally` 块统一收尾（第 890-913 行）。

每次转换都发 `state.changed` 事件并调用 `store.recordState()` 落盘，即状态历史本身是可恢复的持久化事件。

## 2. 主循环（runTask）

每个 step 的顺序（第 449-846 行）：

1. `persistedMessages = store.getMessages(session.id)` —— 每步从 store 重读全量消息（这是恢复语义的基石：内存中没有第二份消息副本）；
2. 保存压缩前的估算 token 供 `usage.updated` 对比；
3. 若需要压缩：先压缩（见下）再重读消息；
4. `buildSystemPrompt(session)` **每个 step 重建**——todo 列表、skills 目录变化会即时反映进 prompt；
5. `streamModelStepWithTimeout`：向 provider 发流式请求，delta 回调累积 text/reasoning 并直接 emit `message.delta`；
6. 完整的 assistant message（含 toolCalls）`store.appendMessage` 落盘，然后 `message.completed`；
7. 无 tool calls → `stopReason` 由 provider 的 finishReason 决定（`end_turn`/`max_tokens`/`refusal`），循环结束；
8. 有 tool calls → `executeToolCalls` 串行执行 → 每个结果作为 `role: "tool"` 消息落盘 → `steps += 1`，回到 1。

退出保护有三层：① `maxSteps`——core 默认 100 步（第 231 行），subagent 角色通过 `session.metadata.maxSteps` 收紧（explore/reviewer 24、coder 40，见 `packages/subagents/src/index.ts`），session 级配置只能比 core 默认值更严（`Math.min`，第 411-412 行）；达到最后一步时循环强制收尾，`stopReason: "max_turn_requests"`（第 487-489 行）；② `maxTotalTokens`——累计 token 超预算（默认 2,000,000）直接抛错使 turn 失败（第 415-416 行），是硬熔断而非优雅停止；③ `taskTimeoutMs`——整个 turn 的总时长熔断，默认 8 小时，到期 abort 控制器（第 389 行）。

## 3. 工具执行策略：只读并行、其余串行

`executeToolCalls`（第 639-661 行）对同一个 assistant message 里的多个 tool call 分两档：

- **全部只读**（每个 definition `readOnly === true` 且不带 `write`/`command`/`destructive` 标记）且数量 > 1 → `Promise.all` **并行执行**；
- **任一写操作/命令/破坏性工具混入** → 严格按顺序**串行执行**，每个执行前检查 `signal.throwIfAborted()`。

判定基于工具声明的元数据而非名字硬编码。文件编辑与命令执行之间存在隐式依赖，串行保证副作用顺序可预测；并行只用于 read_file/grep/glob/git_inspect 这类无依赖探测。配对完整性在两条路径下都成立：每个 call 的结果独立落盘，交错只影响事件顺序不影响 pairing。

单个 tool call 的执行管线：

```
executeOneTool（真实顺序，第 696-740 行）
  → input.__parse_error 检查（arguments JSON 解析失败直接报错给模型）
  → unknown tool / 重复调用计数检查
  → PreToolUse hook（deny 时抛错，工具不执行，错误文本进 tool 结果）
  → PermissionService.decide（ask_user 与 todo 两个工具跳过此管线；其余一律走权限）
      · 每次 decide 前都 emit permission.requested、decide 后 emit permission.resolved
        并落盘 permission 事件——自动批准同样留痕，审批历史完整可审计
      · ask 情况下进入宿主回调，decision.allowed === false 抛错
  → executeToolWithTimeout：handler 本体，两层控制
      1. Math.min(definition.timeoutMs, toolTimeoutMs) 超时
      2. 取消传播：session 级 AbortController 串进工具 signal
  → PostToolUse hook（observe-only，不能改结果）
```

工具结果统一为 `CoreToolResult`：`output`（文本）、`metadata`、`isError`、`diff`（write_file/edit_file 的 unified diff）。schema 校验失败、handler 抛异常、hook deny、权限拒绝都变成 `isError: true` 的 tool 消息而不是 turn 失败——**模型能看到自己的错误并自我修正**，这是 agentic loop 的基本要求。

## 4. 取消、超时与重复调用保护

**取消链**：`prompt()` 创建 per-session `AbortController`（`controllers` map）。`cancel(sessionId)`（第 371-381 行）触发 abort → 传播到三个地方：模型请求（`linkCancellation` 合并进 fetch signal）、工具执行 signal、权限/ask_user 等待（pending 回调被 reject 为 cancelled）。turn 以 `turn.cancelled` 结束，`stopReason: "cancelled"`。

**模型不活跃超时**：`modelInactivityTimeoutMs` 默认 5 分钟（第 233 行）。注意是**不活跃**超时而非总超时：`streamStepWithTimeout`（第 522-556 行）为每次模型请求创建独立 AbortController，每收到一个 SSE delta 就 `resetTimer()` 重置计时器，长回复流不会误杀；但模型完全静默超过阈值就 abort 并 reject，避免无限挂起。当前实现状态：core 不读取任何超时环境变量，超时只能通过 `AgentCoreOptions` 注入；旧系统的 `YANHUO_CODER_MODEL_TIMEOUT_MS` 在新代码库中**尚不存在**（如实记录，见 remaining-issues.md）。

**工具超时**：每个 tool call 的超时取 `Math.min(definition.timeoutMs ?? toolTimeoutMs, toolTimeoutMs)`（第 867 行），即工具可以声明更长的超时（如 `delegate_subagent` 声明 30 分钟、`read_subagent` 600 秒）但不能突破 core 上限 `toolTimeoutMs`（默认 10 分钟）。超时的工具返回 `isError` 结果，turn 继续。`run_command` 自身还有独立超时与进程树杀除（见 tool-runtime.md）。

**重复调用检测**：`executeOneTool` 用 `工具名:stableStringify(input)` 作签名，在 turn 级 `repeatCounts` map 中计数（第 686-688 行）。同一签名第 **3** 次出现：该次调用不执行，直接以 `isError` 结果"repeated identical tool call detected; change strategy…"反馈给模型（模型可见、可自我修正）；第 **4** 次出现：置 `duplicateLoop` 并中断本 step 剩余工具，turn 以 `stopReason: "max_turn_requests"` 收尾。测试 `stops repeated identical tool calls without breaking tool pairing` 验证：即使中途停止，已落盘的 assistant toolCalls 与 tool 结果消息保持配对完整，不产生孤儿 tool call。

## 5. 恢复语义（崩溃安全的核心）

设计原则：**副作用已在工具执行时发生，恢复时绝不盲目重放**。

`recoveredMessages` 流程（`tests/unit/core.test.ts` 的 `recovers an interrupted assistant tool call without re-executing it` 验证）：

- 每个 assistant message 落盘先于其工具执行；tool 结果消息在工具完成后落盘；
- 崩溃后重开 session，`validateSessionIntegrity`（`packages/sessions` 内 `validateToolMessagePairing`）扫描出"有 toolCalls 但缺对应 tool 结果"的悬空调用；
- 对悬空 tool call 合成一条 `role: "tool"`、`isError: true`、内容说明"interrupted before completion, do not assume the side effect happened"的恢复消息；
- 模型下一轮看到这条消息，自行决定重做还是放弃——**决策权在模型，core 不做幂等假设**；
- session 事件流里同时落 `interruption.recovered` 事件（见 session-design.md），UI 可展示"上次中断已恢复"。

同理，`permission` 事件落盘保证审批历史可审计；`context.compacted` 事件记录压缩点，恢复后摘要消息（`metadata.compaction`）就在消息流中，无需重新压缩。

## 6. 事件流（宿主可见）

19 个 `AgentEvent` variant 的发射点都在 core 内。宿主（ACP server 的 `forwardEvent`）消费时序大致为：

```
session.created → turn.started → state.changed(running)
  → [每 step] state.changed(thinking) → message.delta × N → message.completed
    → [每 tool] state.changed(executing_tool) → tool.started
      → [permission.requested → permission.resolved]（如需审批）
      → tool.progress × N → tool.completed
  → usage.updated / context.compacted / plan.updated / subagent.updated（按需）
→ turn.completed(stopReason, usage) 或 turn.cancelled / turn.failed
```

`plan.updated` 由 `todo` 工具触发（core 特判 `isTodoTool`）；`subagent.updated` 由 `SubagentManager` 的 `onUpdate` 转发；`usage.updated` 每个 step 结束发一次，含压缩前后的 token 对比（`estimateContextTokens` 计算）。

## 7. 与旧实现的差异（如实记录）

| 方面 | 旧 yanhuo-coder-acp | 当前 core |
|---|---|---|
| 循环位置 | 嵌在 ACP 进程内 | 独立 package，宿主无关 |
| 工具并行 | read-only 可并行 | 全只读时并行，混入写操作即整组串行 |
| 重复检测 | 无系统化实现 | 有，且保证 pairing 完整 |
| 恢复 | 整 session JSON 重写，无事件溯源 | 事件溯源 + 悬空配对恢复 |
| 状态机 | 隐式 | 显式 11 状态 + 持久化 state 事件 |

## 8. 已知边界

- 并行只读工具的事件流（tool.started/progress/completed）会交错，宿主 UI 必须按 `toolCallId` 归并而不是假设顺序；ACP server 的翻译层已按 id 跟踪（`apps/acp/src/server.ts`）；
- `max_turn_requests` 复用为重复调用停止与步数耗尽两种场景的 stopReason，语义略宽；
- core 无重试整个 turn 的机制——模型流失败的错误以 `turn.failed` 终止，重试决策留给宿主/用户；
- `maxTotalTokens` 超限目前直接 fail 整个 turn，没有"先强制压缩再续行"的宽限。
