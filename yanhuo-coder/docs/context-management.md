# 上下文管理（真实实现）

> 本文描述 `packages/context/src/index.ts`（预算、压缩切割、摘要）与 `packages/core/src/index.ts` 的压缩触发路径。对应测试：`tests/unit/context.test.ts`（3 个用例通过）。快照 2026-12-18。

## 1. Token 估算与校正

底层估算器 `estimateTokens`（`packages/shared/src/utils.ts` 第 13-14 行）极其简单：`Math.ceil(JSON.stringify(value).length / 4)`。设计上有意为之：

- 不依赖任何 tokenizer 库，对中英文混合都给出保守估计（中文实际 token 密度更高，4 字符/token 对中文偏乐观，但 JSON 结构符的开销反向补偿一部分）；
- **上游 usage 是校正源**：只要 provider 返回 usage，`usage.updated` 事件携带的就是真实 token 数；core 在压缩决策时用 `session.usage` 的真实累计值做预算熔断（`maxTotalTokens`），用消息级估算做压缩阈值判断；
- 模型不上报 usage 时（部分兼容网关），一切决策回退到纯估算——这是已知精度损失，压缩可能偏早或偏晚，但不会出错（只在体验层）。

## 2. 上下文预算（computeContextBudget）

`computeContextBudget(messages, contextWindow, outputReserve = 8192)`（第 36-56 行）：

```
inputBudget        = contextWindow − 8192（输出预留）
compactionThreshold = inputBudget × 82%
toolResultBudget   = max(4096, contextWindow × 8%)
```

含义：模型窗口先扣掉输出预留，剩余输入空间的 82% 是触发压缩的阈值。`contextWindow` 来源顺序：`session.contextWindow ?? resolved.contextWindow`（core 第 561 行），即 session 一旦从某次真实响应学到窗口值就固定使用。`toolResultBudget` 当前主要在压缩摘要输入侧做参考，**不是**对工具输出的硬截断——工具输出的硬截断在工具层（见 tool-runtime.md 上限表）。

## 3. 压缩触发

core 在每个 step 模型调用之前执行 `compactIfNeeded`（`autoCompact` 默认 true，第 421 行）：`shouldCompact` 判定为 `estimatedTokens >= inputBudget × 0.82`。压缩期间状态机进入 `compacting`，**此时不执行任何工具**——压缩只发生在 step 边界、工具全部完成之后，不存在"压缩穿插在工具执行中间"的窗口。手动压缩已通过 core 的 `compact()` 与交互模式 `/compact` 暴露；它与普通 prompt 共用同一条 per-session 串行链，因此不会和进行中的 turn 并发重写消息（有 `serializes manual compaction behind a running prompt` 回归测试）。

压缩摘要本身是一次模型调用：用**当前会话同一模型**、`reasoningEffort: "off"`、固定的 summarize 指令（要求保留 original goal、latest requirements、plan state、files changed、commands run、errors、tests、decisions、pending approvals、next steps，且明确 "Do not invent facts"）。摘要调用的 usage 也 `recordUsage` 计入会话统计——压缩成本对宿主可见。

## 4. 切割安全：绝不拆散工具配对

这是本系统上下文管理最重要的不变量。`isSafeCompactionCut`/`findSafeCompactionCut`（context 包）保证：

- assistant 消息的 `toolCalls` 与其对应 `role: "tool"` 结果消息**永远在同侧**——切割点只能在完整配对的边界上；
- `compact` 流程：`keepRecentMessages` 默认保留最近 **14** 条消息（core 选项 `keepRecentMessagesAfterCompaction`），且要求被压缩的旧消息段至少 4 条（`oldCount < 4` 直接放弃压缩）；从期望切点向前回退到最近的安全边界；
- 找不到安全边界 → 放弃压缩，发 `context.compacted` `status: "failed"` + `error: "no safe compaction boundary"`，**turn 继续 uncompressed**——压缩失败不是致命错误。

测试覆盖：`does not split assistant tool calls from their results`（context 单元测试）、`auto-compacts inside AgentCore, records observable token changes, and does not execute tools while compacting`（core 集成）。

## 5. 摘要内容与 fallback

模型摘要成功：摘要文本被组织成一条带 `metadata.compaction` 标记的消息，连同保留的最近消息组成新消息序列。模型摘要失败/返回空 → `deterministicConversationSummary`（第 110-142 行）确定性回退：从消息中提取结构化事实，包含三个关键段：

- "Original user goal"——第一条 user 消息；
- "Latest user request"——最近一条 user 消息；
- 明确的防重复副作用警告："Continue from the preserved recent messages without repeating completed side-effecting tool calls."

回退摘要不需要模型可用，保证压缩在摘要模型也超时/报错时仍然能完成。测试 `falls back to a deterministic summary without splitting tool call pairs when summarization fails` 覆盖。

## 6. 持久化形态

压缩通过 `store.replaceMessagesAfterCompaction`（`packages/sessions/src/index.ts` 第 452-463 行）落盘：**完整的压缩后消息序列被嵌入 `compaction` 事件本体**（连同 `beforeTokens/afterTokens/compactionCount`）。事件溯源回放时遇到 compaction 事件直接采用其内嵌消息序列，因此恢复后的会话天然处于压缩后状态，不需要重新压缩。`context.compacted` 运行时事件同时携带 before/after token，UI 可以展示压缩收益（测试验证了 observable token changes）。压缩完成后还会额外发出 `usage.updated`，其中 `contextTokens` 是压缩后的当前上下文占用；这与累计计费式 usage 明确分离，ACP `usage_update.used` 使用的是当前上下文占用而非累计 token。

## 7. 硬上限

- `maxTotalTokens`（core 选项，默认 2,000,000）：**累计** token 超预算直接抛错 fail 掉 turn（见 agent-loop.md）。这是最后的熔断——压缩失效或会话无限增长的兜底；
- `maxSteps`（默认 100）：间接限制上下文增长速率；
- 工具输出各上限（tool-runtime.md 第 6 节）：单条消息体积的第一道控制。

## 8. 已知限制（如实）

- 估算器粗糙，对中文偏乐观；无 tiktoken/真实 tokenizer 接入；
- 压缩阈值 82% 与保留 14 条是经验值，未做真实模型回归调参；
- 摘要质量依赖当前会话模型——弱模型的摘要可能丢失关键约束，确定性回退只保留骨架；
- 压缩后旧消息**在事件日志中仍然存在**（compaction 事件只是追加快照），events.jsonl 会单调增长；尚无日志压缩/归档机制（见 session-design.md 与 remaining-issues.md）；
- `toolResultBudget` 已计算但主要作参考，未在发送给模型前对历史 tool 消息做二次压缩（如"旧工具输出折叠为摘要"）——这是调研文档中提到但尚未实现的优化。
