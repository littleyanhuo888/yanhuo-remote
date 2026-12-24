# Provider 设计（真实实现）

> 本文描述 `packages/providers/src/`（registry、streamer、openai-chat、openai-responses、anthropic、capabilities、http、errors、sse、think、tool-accumulator、discovery）与 `packages/config/src/manager.ts` 的 provider 状态解析。对应测试：`tests/unit/providers.test.ts`（12 个用例，2026-12-18 实测通过）。

## 1. Provider 状态来源与优先级

`ConfigManager.loadProvidersState()`（`packages/config/src/manager.ts` 第 316-360 行）按以下优先级取第一个命中的来源，**不做合并**：

1. `YANHUO_CODER_PROVIDERS` / `YANHUO_CODER_PROVIDERS_PATH`（产品原生注入，env 内嵌 JSON 或指向 JSON 文件）；
2. `YANHUO_MODEL_PROXY_PROVIDERS` / `YANHUO_MODEL_PROXY_PROVIDERS_PATH`（model-proxy 票据注入——这是旧桌面端 `acpLaunch.ts` 已有的注入机制，新实现直接兼容）；
3. `config.json` 的 `providers` 数组（用户主配置）；
4. 旧系统 `~/.yanhuo/providers.json`（**只读**导入）；
5. 旧系统 `~/.yanhuo/llm.json`（**只读**导入）；
6. zcode 配置导入；
7. 显式空状态。

代码注释明确写了原则："Legacy files are never written back or migrated as a side effect"。归一化入口 `normalizeProvidersStateLike` 接受多种历史字段形态并打上 `source` 标记（env/model-proxy/config/legacy/zcode），宿主 UI 可展示来源。

对于 `YANHUO_MODEL_PROXY_PROVIDERS_PATH` 指向的文件，runtime 会记录 mtime+size 签名，并在每次解析模型前检查；签名变化时重建 `ProviderRegistry`。这覆盖了旧桌面端用 `YANHUO_PROVIDERS_REVISION` 表达的"providers 文件已更新"语义，但实现方式是按文件内容签名轮询而不是监听 env 本身（env 在进程生命周期内不可能变化）。已有集成测试 `reloads an injected model-proxy provider catalog after the file changes`。文件暂时消失时保留最后一次成功加载的目录，避免在原子替换的中间窗口静默回退到其他 provider。

## 2. ProviderRegistry：绝不静默切换

`resolveModel(qualified?)`（`packages/providers/src/registry.ts` 第 69-116 行）的语义：

- 限定名格式 `providerId::model`（`::` 分隔）；裸模型名只在**当前 active provider** 内解析；
- 源码注释原话："this method deliberately never scans other providers or substitutes a fallback vendor"；
- 错误类型明确：`provider_not_found`（无 active 或 id 不存在）、`provider_disabled`、`model_required`、`invalid_qualified_model`。全部以异常抛出，由 core 终止 turn 并展示给用户——**不存在"模型不存在就换一家重试"的逻辑**。

`listModels()` 聚合所有 provider 的模型目录（id、label、contextWindow、maxOutputTokens、efforts、meta），供 ACP `session/new` 的 model configOptions 与 CLI 展示。

## 3. 三种 wire 协议

`streamer.ts` 按 provider 的 `protocol` 字段分发：

| protocol | 端点 | 解析器 | 备注 |
|---|---|---|---|
| `openai-chat`（默认） | `POST {baseUrl}/chat/completions` | SSE `choices[].delta` | 非 SSE content-type 时回退按普通 JSON 响应解析 |
| `openai-responses` | `POST {baseUrl}/responses` | SSE `response.*` 事件族 | 收到 HTTP 404/405 时**同 provider 内**回退 chat-completions 重试一次 |
| `anthropic` | `POST {baseUrl}/messages` | SSE `message_start/content_block_*/message_delta` | thinking blocks 带 signature 累积 |

协议归一化细节（全部真实代码）：

- **OpenAI chat**：`openai-chat.ts` 把内部 `ConversationMessage` 转成 `messages` 数组；system 消息置顶；tool 结果转 `role: "tool"` + `tool_call_id`；assistant 的 toolCalls 转 `tool_calls` 数组。reasoning 字段同时认 `reasoning_content`/`reasoning`/`thinking` 三种上游命名。`parallel_tool_calls` 仅当模型 meta 声明支持时发送。
- **OpenAI responses**：system prompt 进 `instructions` 字段；消息转 `input` items；工具调用用 `function_call`/`function_call_output` item 类型；`ResponsesToolKeyer` 处理 `item_id`/`call_id`/`output_index` 三种 keying 的混用（上游实现不一致的现实）。
- **Anthropic**：system 抽成顶层字段；`thinking` blocks 与 signature 跨 delta 累积；`tool_use`/`tool_result` 与内部格式互转；`thinking.budget_tokens` 按 effort 映射。认证头由 `anthropicAuthHeaders` 选择：官方 `api.anthropic.com` + 普通 API key 只发送 `x-api-key`；`sk-ant-oat*` OAuth token 只发送 `authorization: Bearer`；自定义网关默认兼容双发；provider 配置可用 `authType: "x-api-key" | "bearer" | "both" | "auto"` 显式覆盖。不再对所有 Anthropic 请求无条件双发同一密钥。

## 4. 流式解析的三个底层组件

- **`sse.ts`**：SSE 解析器，处理 LF/CR/CRLF 三种行尾、注释行（`:` 开头）、多行 data 拼接、`data: [DONE]` 终止。按 spec 实现但不依赖第三方库；
- **`think.ts`**：增量 `<think>` 标签解析器。兼容类 DeepSeek 上游把推理包在文本流 `<think>...</think>` 内而非独立字段的情况；跨 chunk 的不完整标签会被扣住等待完整匹配，不会把半个标签泄漏到正文；
- **`tool-accumulator.ts`**：OpenAI 流式 tool_calls 的 id/name/arguments 分片按 index 归并拼接。测试 `accumulates fragmented OpenAI tool calls across multiple indexes` 覆盖多 index 交错场景。

## 5. 能力适配（capabilities.ts）

发送参数前按模型 meta 裁剪：

- `reasoningEffort` 被 clamp 到模型 `reasoningVariants` 允许的集合；`supportsReasoning === false` 或 effort 为 off 时**完全不发送** reasoning 参数（测试 `omits reasoning and tool parameters for models that do not support them`）；
- `maxOutputTokens` = min(请求值, meta 上限)；
- `supportsTools === false` 时不发送 tools 参数。

**推理降级重试**：若上游以 400 拒绝 reasoning 参数（`isReasoningUnsupportedError`：HTTP 400 + 错误文本同时含 reasoning/thinking 关键词与 unsupported 类关键词），streamer 自动以 effort "off" 重试一次，结果标记 `reasoningDowngraded: true` 供 UI 提示。这是唯一被允许的"自动换参重试"，且严格限定在同一 provider、同一模型、仅去掉 reasoning 参数（测试 `downgrades reasoning once when the selected model rejects that parameter`）。

## 6. HTTP 层：错误分类、重试、脱敏

`http.ts` 的 transport：

- **响应头超时**：默认 120 秒。HTTP 层用手动 linked `AbortController` 合并调用方取消信号与超时器，**收到响应头后立即解除该超时器**，因此慢速但持续 streaming 的响应体不会被误杀；core 层另有模型不活跃超时，每收到一个 delta 就重置。曾因原生 `AbortSignal.timeout` 分支未在响应头后解除而导致长流式响应中段被误判取消，现有 `response-header timeout does not abort a slow streaming body` 回归测试；
- **重试**：默认 2 次（上限 5），退避 250ms × 2^n + jitter、单上限 10 秒；`Retry-After` 头会被遵守但 cap 在 60 秒。仅对 retryable 错误重试：`rate_limit`/`upstream`（5xx）/`timeout`/`network`（测试 `retries a retryable 429 and honors retry-after`）；
- **错误分类**（`errors.ts`）：`auth`（401/403）/`model_not_found`/`rate_limit`（429）/`upstream`/`timeout`/`network`/`cancelled`/`bad_request`（400）/`invalid_response`/`http`/`unknown`；
- **脱敏**：`sanitizeErrorText`/`redactSecrets`（`packages/shared/src/utils.ts`）对所有上游错误文本做模式脱敏——`sk-` 开头 key、Bearer token、`key/token/secret/password/authorization` 字段值一律打码（测试 `classifies authentication errors and redacts secrets from upstream details`）。脱敏发生在错误对象构造时，下游任何日志/UI 拿到的已是安全文本；
- **header 合并**：`mergeProviderHeaders` 允许 provider 配置自定义 headers，但自定义值**不能覆盖**强制认证头（防配置误删 auth）。

## 7. 模型发现（discovery.ts）

`GET /models` 拉取 OpenAI/Anthropic 兼容目录；ollama 族 provider 先尝试 native `/api/tags` 回退。发现的模型归一化成 `ModelMeta`（contextWindow/maxOutputTokens/supportsReasoning/reasoningVariants/supportsTools 等）。当前实现状态：发现逻辑已编码并接入 CLI（`yanhuo models --discover`，带 8 秒超时，`apps/cli/src/commands.ts` 第 131-167 行），doctor 的 local-provider-discovery 检查项也走这条路；但**无专门单元测试**，真实端点形态未验证。

## 8. 用量统计与回退

上游返回 usage 时以 `usage.updated` 事件透传。事件中有意区分两类数值：`usage` 是会话累计消耗（用于统计），`stepUsage` 是单次模型调用消耗，`contextTokens` 是本次请求估算出的当前上下文占用（ACP `usage_update.used` 使用它，因为桌面端把它解释为 context window usage）。压缩成功后 `contextTokens` 会刷新为压缩后的估算占用。上游不给 usage 时，core 用 `estimateTokens`（JSON 序列化长度 / 4）做**粗估**并在压缩决策中使用——这意味着无 usage 上报的便宜网关下，压缩阈值是估算值，可能偏早或偏晚，属于已知取舍（见 context-management.md）。

## 9. 验证状态

| 项 | 状态 |
|---|---|
| OpenAI chat 流式 + reasoning + usage + 能力裁剪 | 模拟服务器测试通过 |
| OpenAI responses 流式 + 404/405 回退 | 模拟服务器测试通过 |
| Anthropic 流式 + thinking + tool_use 转换 | 模拟服务器测试通过 |
| Anthropic 认证头选择（官方/API key/OAuth/网关/显式 override） | 单元测试通过，真实端点未验证 |
| 响应头超时与慢速 streaming body | 单元回归测试通过 |
| 429 重试 + Retry-After + auth 错误分类 + 脱敏 | 模拟服务器测试通过 |
| reasoning 降级重试 | 模拟服务器测试通过 |
| model-proxy providers 文件热重载 | 集成测试通过 |
| 真实 OpenAI/Anthropic/DeepSeek/兼容网关 | **未验证**（无真实 key 的授权测试） |
| ollama `/api/tags` | 已编码，**未测试** |
