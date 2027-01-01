# ACP 兼容性（真实实现 vs 旧系统依赖）

> 本文对照 `apps/acp/src/server.ts` / `apps/acp/src/main.ts` / `apps/acp/src/daemonRuntime.ts` 的原生 ACP 实现。验证状态以当前 v0.3.0 源码与自动化测试为准。快照 2027-01-01。

## 1. 已实现的原生 ACP 方法

| 方法 | 实现要点 | 真实 client harness 验证 |
|---|---|---:|
| `initialize` | 必须是第一个请求；协议版本协商 `clamp(requested, 1, 2)` | 是 |
| `session/new` | 校验 cwd；省略时继承 CLI workspace；应用配置的 mode/model/effort 默认值；支持按会话注入 stdio、streamable HTTP 与 SSE MCP | 是 |
| `session/load` | 加载会话；支持 `afterSeq` / cursor 增量 replay；v1 协商下返回 null，v2 返回 sessionResult | 自动化测试通过 |
| `session/resume` | 与 load 相同加载路径，总是返回 sessionResult；支持增量 cursor | 是 |
| `session/list` | 按 cwd 过滤，返回 `{sessions,nextCursor:null}`（无分页，上限继承 store） | 自动化测试通过 |
| `session/options` | 返回当前 configOptions | 自动化测试通过 |
| `session/fork` | 支持普通事件级 fork；支持真实 client 的 AIR `upToMessageId` fork；复制 session blob | 是 |
| `session/prompt` | v1 阻塞等待 turn 并返回 `{stopReason,messageId,usage}`；v2 立即返回 insertion `messageId`，经事件流报告完成/错误；并发 prompt 排队；接受 text 与 image 块 | 是 |
| `session/cancel` | 立即返回，core 侧异步 abort | 自动化测试通过 |
| `session/set_mode` | 四模式校验后切换，返回新 configOptions | 是 |
| `session/set_config_option` | 识别 `model`/`reasoning_effort`/`thought_level`/`mode` | 自动化测试通过 |
| `_session/steering` | 中途注入当前 turn；过期 `expectedTurnId` 返回 stale | 自动化测试通过 |
| `$/cancel_request` | 客户端可取消 agent 发起的权限/elicitation 请求；按 JSON-RPC id 映射后取消 pending turn/elicitation | 自动化测试通过 |

未知方法返回 `-32601 method not found`。

## 2. initialize 能力声明

实现同时发送新旧两套字段，兼容真实 Yanhuo/Superset client 的解析习惯：

- `agentInfo` 与 `info`；
- `capabilities` 与 `agentCapabilities`；
- `capabilities.session` 与 `sessionCapabilities`；
- `loadSession: true`；
- `promptCapabilities: {image:true,audio:false,embeddedContext:true}`；
- `mcpCapabilities: {http:true,sse:true}`（支持 client-injected stdio、streamable HTTP 与 legacy SSE MCP；坏服务器由熔断器隔离）；
- `authMethods: []`；
- `_meta.steering.supported:true`，并声明 `midTurnInjection` 与 `queuedTurnBoundary`；
- `_meta.yanhuo.implementation:"native-agent-core"`；
- `_meta.yanhuo.incrementalResume: {afterSeq:true, cursor:true}`；
- `_meta.yanhuo.daemon.available` 在 `yanhuo acp --daemon` 下为 true。

会话能力声明包含 list/resume/fork/compaction/configOptions.boolean，并包含子代理相关布尔位。子代理会话的 `state_update` 元数据会进一步提供 `_meta.sh.superset.subagent.controls/stopSupported/promptSupported`，其中 `promptCapabilities` 包含 `supportSteer` 与 `background`。

## 3. 多模态图片输入

`session/prompt` 接受：

```json
{ "type": "image", "data": "<base64>", "mimeType": "image/png" }
```

兼容别名：`mime_type`、data-URL 前缀、以及落在 session cwd / session 目录内的 `file:` URI。拒绝 `http(s):` 远程拉图。

限制（超限返回 JSON-RPC `-32602`）：

- MIME：`image/png`、`image/jpeg`、`image/jpg`、`image/webp`、`image/gif`
- 单张解码后 ≤ 4 MiB
- 单次 prompt 最多 8 张
- 合计解码后 ≤ 12 MiB
- 纯图片、无文本：合法，会进入模型回合，不会因空文本直接 `end_turn`

图片落盘为 session `blobs/` 文件；journal / token 估算 / 日志只保留 sha256、MIME、byteLength 与尺寸，不写入巨大 base64。发给 OpenAI Chat / Responses / Anthropic 时再读 blob 编码。无图片请求保持原有纯字符串 content。

`yanhuo acp --daemon` 经 ACP `session/prompt` 的图片路径可用：ACP 进程把 blob 写入共享 session 目录，daemon prompt 只传 contentParts 元数据。

## 4. configOptions 与真实桌面端对齐

| configId | category | 状态 |
|---|---|---|
| `model` | `model` | 与真实 client 匹配；options 来自 ProviderRegistry 全量模型目录 |
| `reasoning_effort` | `thought_level` | 与真实 client 匹配；effort 选项按当前模型能力 clamp，不支持推理时隐藏整个选项 |
| `mode` | `mode` | 与真实 client 匹配；四模式 id 与旧 harness `fullAccessModeId:"bypassPermissions"` 对齐 |

切换 model/effort/mode 后发送 `config_option_update`。sessionResult 同时提供 `modes.currentModeId/availableModes` 与 configOptions 形态。

## 5. 事件流翻译

| AgentEvent | session/update 形态 | 真实 client harness 验证 |
|---|---|---:|
| `message.delta` text/reasoning | `agent_message_chunk` / `agent_thought_chunk` | 是 |
| `tool.started` | `tool_call`（kind/rawInput） | 是 |
| `tool.progress` | `tool_call_content_chunk` | 自动化测试通过 |
| `tool.completed` | `tool_call_update`（completed/failed；diff content） | 是 |
| `plan.updated` | `plan` | 自动化测试通过 |
| `context.compacted` | `compaction_update` | 自动化测试通过 |
| `usage.updated` | `usage_update` | 自动化测试通过 |
| `subagent.updated` | `subagent_update` | 自动化测试通过 |
| `turn.started/completed/cancelled/failed` | `state_update`（running/idle + stopReason） | 是 |
| `turn.steered` | `user_message` + steering meta | 自动化测试通过 |
| `session.updated` | `session_info_update` / `config_option_update` | 自动化测试通过 |

## 6. usage/compaction 语义

真实 client `acpUsageUpdateSchema` 把 `used`/`size` 解释为**当前上下文窗口占用**，不是累计计费 token。当前实现：

- live turn 中 `used = 本次模型调用的 inputTokens + outputTokens`；
- `_meta.inputTokens/outputTokens` 保留会话累计消耗；
- compaction 完成后额外发送 usage_update；
- resume replay 没有真实 usage 时使用当前消息 token 估算，并在 `_meta.estimate:true` 标记；
- 图片 token 按尺寸启发式估算，缺尺寸时按 1024 token，不按 base64 长度估算。

## 7. 权限与反向请求

`session/request_permission` 提供四选项：`allow_once` / `allow_always` / `reject_once` / `reject_always`。权限请求可超时、可被 `session/cancel` 取消，也可被 `$/cancel_request` 按请求 id 取消。

`elicitation/create` 是 `ask_user` 工具的宿主通道。client 未声明 elicitation 能力时工具返回错误。

## 8. MCP 注入与隔离

- 支持 stdio、streamable HTTP 与 legacy SSE；
- 每个 ACP session 使用独立 `McpClientManager`；
- 单服务器故障由 circuit breaker（closed/open/half-open）隔离；
- session-scoped MCP 工具只对声明它的会话可见；
- fork 会复制原会话 MCP 配置并启动独立进程。

## 9. daemon、steering、checkpoint

- `yanhuo acp --daemon` 通过持久 daemon 拥有 session writer lock，支持多客户端 attach、幂等 prompt、审批扇出与增量 resume；
- mid-turn steering 已实现，过期 turn 返回 stale；
- 每回合 workspace checkpoint 可列出/回滚；ACP 本身不替代 CLI `checkpoints`/`rewind` 表面。

## 10. stdout/stderr 与协议纯净性

协议帧只写 stdout；日志写 stderr。集成测试末尾强制校验 stdout 中没有非 JSON-RPC 杂质。

## 11. 验证状态分级

| 级别 | 状态 |
|---|---|
| 自动化测试 | ACP server/runtime/real-client/daemon/image 集成测试覆盖 v1/v2、错误帧、排队 prompt、steering、增量 resume、stdio/HTTP/SSE MCP、图片载荷 |
| 模拟模型验证 | 通过 |
| 真实模型验证 | **未执行**（继续锁定 `--yes`） |
| 旧 ACP client 兼容 | 真实 `AcpAdapter` client harness 测试见 `tests/integration/acp-real-client.test.ts` |
| 真实桌面 Electron UI 接入 | 本仓库不修改桌面端；桌面联调由其他所有者负责 |
| linux-arm64 真机运行 | 本机无 arm64 内核时仅交叉编译 + ELF/hash 验证 |
