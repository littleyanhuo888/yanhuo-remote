# 会话持久化设计（真实实现）

> 本文描述 `packages/sessions/`（`index.ts` SessionStore 主体 + `journal.ts` 日志原语 + `snapshot.ts` 快照格式）。快照 2026-12-18，2026 年更新：加入快照/检查点、分段日志轮转、撕裂尾行修复、writer lock 加固与增量回放原语。核心性质有 `tests/unit/sessions.test.ts`（27 例）、`tests/unit/core.test.ts` 的恢复用例与 `tests/integration/acp-runtime.test.ts` 的 resume/list 用例覆盖。

## 1. 事件溯源（event sourcing）JSONL

每个 session 一个目录 `~/.yanhuo-coder/sessions/<sessionId>/`：

```
events.jsonl                 # 活跃段：append-only 事件日志，一行一个事件
archive/events-upto<N>.jsonl # 归档段：轮转冻结的历史事件（N = 该段最大 seq）
snapshot.json                # 快照：某 seq 高水位处的完整 SessionRecord 状态
meta.json                    # 元数据快照（标题/cwd/mode/usage/todos 等，加速 list）
writer.lock                  # writer 锁文件（见下）
```

14 种事件 kind：`session.created`、`session.updated`、`turn.started`、`turn.completed`、`message.user`、`message.assistant`、`message.tool`、`tool.started`、`usage`、`state`、`compaction`、`permission`、`forked`、`interruption.recovered`。每个事件带单调递增 `seq`、事件 `id`、ISO 时间戳。**seq 高水位跨轮转连续**——轮转不改编号空间，归档段与活跃段拼成无空洞的链。

**持久化与运行时事件的刻意分离**：模型流的 `message.delta`、`tool.progress` 等 transient 事件**不落盘**——落盘的是完整消息。这保证日志体积可控，且回放重建的是语义状态而非 UI 状态。

每条写入走 `appendJournalLineDurable`（`journal.ts`）：open → 写循环（防 short write）→ **fsync** → fstat → close，逐行 fsync。代价是写放大，收益是崩溃时已写入的行不会丢——对于"工具副作用已经发生但结果没落盘"这类最危险的不一致，这是最底线的保证。`compaction` 事件内嵌压缩后完整消息序列（见 context-management.md 第 6 节）。

## 2. 快照、检查点与分段轮转

日志不再单调无限增长。`checkpoint(session)` 做两件事，顺序固定：

1. **先写快照**：把当前内存状态连同 seq 高水位、活跃日志字节偏移写入 `snapshot.json`（write-temp-rename 原子替换；SHA-256 校验和覆盖规范化 JSON，hand-edit/损坏可检测）；
2. **再轮转**：把活跃 `events.jsonl` **rename** 成 `archive/events-upto<seq>.jsonl`——纯改名、零字节拷贝，事件行不可能被轮转撕裂。碰撞防御：同名段已存在时加 `-dup<ts>` 后缀，重组时按 seq 去重，重叠无害。

崩溃一致性：快照已写、轮转未发生时，下次加载从快照+活跃日志尾部重建，快照之前的事件绝不重复 apply（尾部按 `seq > snapshot.seq` 过滤）；轮转已做、快照丢失时退化为全量扫描，正确性不变只是变慢。**任何崩溃交错都不丢事件、不双计。**

触发时机（全部在 sessions 内部自动完成，core 无需调用）：

- `replaceMessagesAfterCompaction`：compaction 后**总是**检查点——压缩后状态小，且这是压缩前细节转为归档的分界点；
- `turn.completed` 后评估阈值：距上次快照 ≥ `snapshotMaxEvents`（默认 500）个事件，或活跃段 ≥ `snapshotMaxJournalBytes`（默认 4 MiB）；
- 打开超大 legacy 无快照日志时顺手做一次（`repairCheckpointState`），之后的 open 不再付全量扫描成本；
- 无新事件时 checkpoint 是 no-op。

**加载路径**：`rebuild()` 优先读快照——有效则只回放活跃日志中 `seq > snapshot.seq` 的尾部（`snapshot.byteOffset` 作为校验过的快速路径，行边界/首事件 seq 验证不过就退化为整段过滤读）；快照缺失或损坏则回退全量扫描（归档段按 seq 序重组 + 活跃段）。损坏快照在带锁 open 后被隔离为 `snapshot.corrupt-<ts>.json` 并立即重写新快照——**日志始终是全量事实来源，快照只是加速缓存**。

## 3. 状态重建与单 writer

`rebuild(sessionId)` 回放事件重建 `SessionRecord`（消息、todos、usage、status、compactionCount 等）。这是唯一事实来源——内存中的 session 对象只是回放结果的缓存。

**writer lock**（加固后）：

- token = `pid:随机串`（进程级唯一）；锁文件用 `wx` 模式创建（排他创建），写完回读校验才视为持有；
- 同一个 `SessionStore` 实例可重入自己的锁；但同进程内另一个 `SessionStore` 实例会被进程内锁表拒绝，避免绕过文件锁形成第二写者；
- 锁文件已存在且属于其他进程：若记录的 pid **已死**则视为崩溃残留，删除后重试；`process.kill(pid, 0)` 返回 EPERM（无权限探测，典型如其他用户的进程）按**存活**处理，绝不误抢；
- pid 仍活着 → 抛错 `session <id> is already open by process <pid>`——**两个进程同时写同一 session 被结构性禁止**；
- 锁文件内容不可读/损坏：可能是并发启动的进程刚创建尚未写完——`lockCorruptGraceMs`（默认 5s）内的年轻损坏锁**不抢**，直接报错；超龄的才可认定为崩溃残留并回收；
- `open()` 默认取锁，`closeAll()` 释放全部；`peek()`/`list()` 用 `lock: false, recover: false` 只读回放，不与 writer 冲突。

局限（如实）：锁基于文件存在性 + pid 存活检测，不是 OS 级 flock；pid 复用竞态在理论上存在（进程死掉后 pid 被新进程复用会误判为活跃）。对单机 CLI/ACP 场景足够，daemon 化时需要重新评估（见 daemon-roadmap.md）。

## 4. 撕裂尾行修复（torn tail）

崩溃可能留下写了一半的最后一行。**每次 append 前**都做尾部检查（干净日志成本是常量——单个尾部字节探测）：

- 最后一行是完整 JSON 事件、仅缺换行符（崩溃发生在 payload 落盘后、`\n` 落盘前）：补 `\n` 救回该事件；
- 最后一行是不可解析的垃圾残片：`ftruncate` 切除。被截掉的残片从未成为完整事件，seq 链保持连续，**失败的 append 不消耗 seq**；
- 文件中段出现损坏行（非尾部）：读路径直接硬报错，**绝不静默改写历史**——中段损坏意味着磁盘/外部破坏，需要人工介入。

修复会使盘上内容与内存缓存不一致（截断可能切掉缓存已计数的事件，补行可能让日志前进），因此修复后 seq 缓存作废、从盘上重新推导高水位。

## 5. 崩溃恢复（recoverInterrupted）

`open()` 默认执行恢复（`recover !== false`）：

1. 配对信息从**物化后的消息状态**推导——凡 `role: "tool"` 且带 toolCallId 的消息都是已完成结果。这对全量回放和快照+尾部加载都成立：持久化工具结果就是状态里的 tool 消息，与它的事件还在活跃段还是已轮转无关；
2. `tool.started` 事件仅用于为合成恢复消息补充原始 input/时间戳——best-effort：快照前的 started 可能已在归档段，不重扫，此时用 assistant 消息自带的 arguments；
3. 遍历 assistant 消息的 toolCalls，凡是**没有持久化结果**的调用都算悬空——包括 started 但没写完的，和从未 started 的（assistant 消息已落盘但进程死在工具分发前）；
4. 为每个悬空调用合成 `role: "tool"`、`isError: true` 消息，内容明确："tool execution was interrupted before a durable result was recorded; it was **not retried automatically**. Verify workspace state before continuing."，带 `metadata.recovered/interruptedAt`；
5. 若 session 处于 running/thinking 等活跃状态：标记 `interrupted`、清除 `activeTurnId`、落 `state` 事件（`recovered: true`）。

**关键语义：恢复绝不重试**。工具副作用（文件写了一半、命令执行了一半）不可幂等假设，是否重做由模型在下一轮看着恢复消息自行决定。配对不变量由此保持：每个 assistant toolCall 最终都有恰好一个 tool 结果——真实的或合成的。恢复幂等：合成的 tool 消息本身已落盘，再次 open 不会重复合成。`validateSessionIntegrity`/`validateToolMessagePairing` 提供独立校验。

## 6. 增量回放原语（daemon 游标）

为 daemon-roadmap 的事件游标 `events(sessionId, afterSeq)` 准备的读取 API：

- `readEventsSince(sessionId, afterSeq)` → `{ events, latestSeq, contiguous }`：返回 seq 大于游标的全部事件。游标在快照边界之后时只读活跃段（**完全不触碰归档**）；之前则自动跨段重组。`contiguous` 要求链无空洞且抵达高水位，跟随者可以据此区分"没有新事件"和"日志受损"；
- `lastSeq(sessionId, { fresh })`：高水位游标，单调不减、跨轮转存活。写者快路径纯缓存（追加都经过本实例，缓存不可能过期）；`fresh: true` 用文件 stat（size/mtime）验证缓存，日志真的变了才重扫尾部——跨实例/跨进程跟随者轮询的代价是一次 stat 而非全量读。`readEventsSince` 内部已按 fresh 语义取值；
- `checkpoint(session)` / `archiveSegments()`：显式检查点与分段信息，供运维/调试。

seq 单调性是这些 API 的基石：追加永远取 `lastSeq + 1`，轮转不改编号，失败 append 不消耗 seq。

## 7. Fork 与 export

`fork(sessionId, { upToSeq })`：

- 复制源 session 事件到指定 seq（**排除** `session.created`/`forked` 两类），写入新 session 目录；
- 追加 `forked` 事件，metadata 记录 `forkedFrom`/`forkedAtSeq`；
- fork 出的 session 是独立事件流，之后互不影响。

`export()` 输出 `{ format: "yanhuo-coder-session-events-v1", ... }` 的完整事件包——**跨归档段重组全量历史**，格式与轮转前完全一致，消费者无感。供跨机器搬运/归档。ACP 侧的 `session/fork`（`apps/acp/src/server.ts`）就是它的协议暴露——对应旧桌面端 `forkAtMessage: true` 能力（见 acp-compatibility.md）。

### 7.1 运行时安全边界契约（AgentCore 层）

以下契约由 `packages/core` 强制执行，`tests/unit/turn-lifecycle-hardening.test.ts` 逐条回归：

- **默认 fork 边界**：`AgentCore.forkSession` 不传 `upToSeq`/`upToMessageId` 时，复制边界自动取**最后一个完全配对的日志位置**——没有任何未关闭的 turn、且所有 assistant tool call 都有持久 tool result。进行中的 turn（含它的 user prompt）整体不进副本，副本 reopen 后必然通过 `validateToolMessagePairing`。显式指定的边界完全由调用者负责（AIR 消息点契约）；无效的 `upToMessageId` 报错并列出当前有效的 fork 点 id。
- **rewind 活跃守卫**：`rewindToCheckpoint` 只允许在 session 静止时执行。turn 进行中、或 prompt/compact 工作仍排在串行链里时直接抛错（含 dryRun）——否则 restore 会在运行中的 tool executor 脚下改写文件、`truncateMessages` 会与实时追加的 tool result 交错，永久性破坏配对。调用方必须先 cancel 并等待 prompt settle。
- **幂等键去重**：`prompt` 携带 `idempotencyKey` 时，core 层保证 exactly-once——进行中/排队中的同键重试直接挂载到原执行（返回 `deduplicated: true` 的同一结果）；已完成的同键重试从持久日志重建终局（真实 text/messageId/usage），绝不重新执行、不重复追加 user 消息。被崩溃打断（interrupted）的键消耗不复用：返回命名原 turn 的响亮错误，提示换新键重试。不带键的 prompt 完全不受影响（零扫描开销）。
- **临时任务态合并**：注入模型的 `[Yanhuo task state]` 运行态绝不产生连续 user 消息——尾部已是 user 消息时合并进该消息（原文在前、分隔符 `\n\n`、任务态尾随），尾部是 tool/assistant 时才追加独立 user 消息。合并只存在于请求级视图，永不写入 `session.messages` 或日志。Anthropic 线路层会把合并块拆回"可缓存正文 + 不可缓存状态"两块，prompt-cache 断点不会落在易失状态上。
- **取消后游离执行诊断**：tool 执行Promise的取消在 JS 里是协作式的，core 无法强制。一旦 executor 在 turn 已报告取消/超时后仍然 settle（超出取消握手宽窗口、且拒绝原因不是 abort 本身），core 发出响亮的 `tool.post_cancel_completion` 诊断事件并写 stderr，指名 tool call——让"取消后落盘"这类副作用至少可观测。该事件类型刻意不在 shared 包的封闭 `AgentEvent` 联合内（该包由他人维护），按已知类型 switch 的监听器会自然忽略它。

## 8. Legacy 只读导入

`importLegacy` 路径读取旧系统 `~/.yanhuo/coder-sessions/*.json`（整 session 单 JSON、`yc-` 前缀 id）并转换为事件流导入。**只读源文件，绝不回写**；导入产物是新 id 的独立 session。限制（如实）：旧格式没有事件/seq 概念，导入是单点快照转换——`session.created` + 消息序列批量落盘，丢失原始的逐步时间线。这是 audit 文档"legacy sessions read-only"要求的落地。

## 9. 并发与容量限制

|| 限制 | 值/机制 |
|---|---|
| 单 session writer | 全局唯一（锁强制） |
| 同 session 并发 prompt | core 的 `promptChains` 串行化为队列 |
| `list()` 返回数 | 默认 100，按 updatedAt 倒序，可选 cwd 过滤 |
| sessionId 字符集 | `VALID_SESSION_ID` 正则白名单（防目录穿越） |
| meta.json | 每次关键事件后重写（write-temp-rename 原子） |
| 活跃 events.jsonl 增长 | 有界：轮转阈值 `snapshotMaxJournalBytes`（默认 4 MiB）/ `snapshotMaxEvents`（默认 500）；归档段总量随会话历史增长但不再参与常规加载 |
| open 成本 | O(快照 + 尾部)，不再 O(全量日志) |

## 10. 与旧实现对比

|| 旧 coder-sessions | 当前 |
|---|---|---|
| 存储 | 整 session JSON，每次全量重写 | append-only JSONL + fsync + 快照/分段轮转 |
| 崩溃窗口 | 写中途崩溃 = 整个文件损坏 | 最多丢最后一行尾部；尾部撕裂可修复（补行/截除） |
| 恢复 | 无概念 | 悬空配对合成 + interruption.recovered，幂等 |
| 并发 | 无保护 | writer lock（跨进程 pid 检测 + 年轻损坏锁宽限） |
| fork | 不存在 | 事件级 fork |
| 长会话加载 | — | 快照+尾部增量，归档段不参与常规加载 |

## 11. 验证状态

`tests/unit/sessions.test.ts` 27 例覆盖：快照恢复、legacy 无快照回退、损坏快照回退+重建+隔离、校验和不匹配、撕裂尾行补行/截除、失败 append 不耗 seq、中段损坏硬报错、大日志部分回放证明（归档损坏对快照加载不可见但被 export 暴露）、跨轮转 export/fork、跨轮转增量游标连续性、跨实例跟随者无重开观测追加与轮转、快照态下的中断恢复、writer lock 四例（同进程重入/跨实例拒绝/死 pid 回收/年轻损坏锁不抢）、journal 原语。恢复路径另有 `tests/unit/core.test.ts` 用例；fork/resume/list 经 ACP 集成测试覆盖。**未覆盖**的真实场景：磁盘满、掉电中多文件一致性——见 remaining-issues.md。
