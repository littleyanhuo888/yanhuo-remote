# ACP 兼容性（真实实现 vs 旧系统依赖）

> 本文对照 `apps/acp/src/server.ts` / `apps/acp/src/main.ts` 的原生 ACP 实现，与旧系统真实 client：`paradev-build/packages/chat-runtime/src/harness/acp/acpAdapter.ts`、`wire.ts`、`rpcClient.ts`。验证状态：**真实 `AcpAdapter` client harness 端到端通过（mock model）；真实桌面 Electron UI 未联调**。快照 2026-12-19。

## 1. 已实现的原生 ACP 方法

| 方法 | 实现要点 | 真实 client harness 验证 |
|---|---|---:|
| `initialize` | 必须是第一个请求；协议版本协商 `clamp(requested, 1, 2)` | 是 |
| `session/new` | 校验 cwd；省略时继承 CLI workspace；应用配置的 mode/model/effort 默认值；支持按会话注入 stdio 与 streamable HTTP MCP | 是 |
| `session/load` | 加载 + 全量 replay；v1 协商下返回 null，v2 返回 sessionResult | 自动化测试通过 |
| `session/resume` | 与 load 相同加载路径，总是返回 sessionResult；replay 历史 | 是 |
| `session/list` | 按 cwd 过滤，返回 `{sessions,nextCursor:null}`（无分页，上限继承 store） | 自动化测试通过 |
| `session/options` | 返回当前 configOptions | 自动化测试通过 |
| `session/fork` | 支持普通事件级 fork；支持真实 client 的 AIR `upToMessageId` fork | 是 |
| `session/prompt` | v1 阻塞等待 turn 并返回 `{stopReason,messageId,usage}`；v2 立即返回 insertion `messageId`，经事件流报告完成/错误；并发 prompt 排队 | 是 |
| `session/cancel` | 立即返回，core 侧异步 abort | 自动化测试通过 |
| `session/set_mode` | 四模式校验后切换，返回新 configOptions | 是 |
| `session/set_config_option` | 识别 `model`/`reasoning_effort`/`thought_level`/`mode` | 自动化测试通过 |
| `$/cancel_request` | 客户端可取消 agent 发起的权限/elicitation 请求；按 JSON-RPC id 映射后取消 pending turn/elicitation | 自动化测试通过 |

未知方法返回 `-32601 method not found`。

## 2. initialize 能力声明

实现同时发送新旧两套字段，兼容真实 Yanhuo/Superset client 的解析习惯：

- `agentInfo` 与 `info`；
- `capabilities` 与 `agentCapabilities`；
- `capabilities.session` 与 `sessionCapabilities`；
- `loadSession: true`；
- `promptCapabilities: {image:false,audio:false,embeddedContext:true}`；
- `mcpCapabilities: {http:true,sse:false}`（支持 client-injected stdio 与 streamable HTTP MCP；不支持 SSE transport）；
- `authMethods: []`；
- `_meta.steering.supported:false`；
- `_meta.yanhuo.implementation:"native-agent-core"`。

会话能力声明包含 list/resume/fork/compaction/configOptions.boolean，并包含子代理相关布尔位。子代理会话的 `state_update` 元数据会进一步提供 `_meta.sh.superset.subagent.controls/stopSupported/promptSupported`，其中 `promptCapabilities` 包含 `supportSteer` 与 `background`。这部分是按真实 client 的 zod schema 补齐的；桌面 UI 实际呈现仍未人工确认。

## 3. configOptions 与真实桌面端对齐

| configId | category | 状态 |
|---|---|---|
| `model` | `model` | 与真实 client 匹配；options 来自 ProviderRegistry 全量模型目录 |
| `reasoning_effort` | `thought_level` | 与真实 client 匹配；effort 选项按当前模型能力 clamp，不支持推理时隐藏整个选项 |
| `mode` | `mode` | 与真实 client 匹配；四模式 id 与旧 harness `fullAccessModeId:"bypassPermissions"` 对齐 |

切换 model/effort/mode 后发送 `config_option_update`。sessionResult 同时提供 `modes.currentModeId/availableModes` 与 configOptions 形态。真实 harness 测试已验证 `setMode("default")` 可以驱动服务端切换。

## 4. 事件流翻译

| AgentEvent | session/update 形态 | 真实 client harness 验证 |
|---|---|---:|
| `message.delta` text/reasoning | `agent_message_chunk` / `agent_thought_chunk`（reasoning 与 text 使用不同 messageId，避免合并冲突） | 是 |
| `tool.started` | `tool_call`（kind/rawInput） | 是 |
| `tool.progress` | `tool_call_content_chunk` | 自动化测试通过 |
| `tool.completed` | `tool_call_update`（completed/failed；diff content） | 是 |
| `plan.updated` | `plan` | 自动化测试通过 |
| `context.compacted` | `compaction_update`（before/after tokens 在 `_meta`） | 自动化测试通过 |
| `usage.updated` | `usage_update`（见第 5 节语义修正） | 自动化测试通过 |
| `subagent.updated` | `subagent_update`（`_meta.sh.superset` + terminal/status 字段） | 自动化测试通过 |
| `turn.started/completed/cancelled/failed` | `state_update`（running/idle + stopReason） | 是 |
| `session.updated` | `session_info_update` / `config_option_update` | 自动化测试通过 |

`turn.failed` 的 `state_update` 按真实 client schema 以 stopReason `"error"` 表示，错误文本放在兼容 meta 字段中；非 schema 扩展字段不会破坏真实 client 解析。

## 5. usage/compaction 语义

真实 client `acpUsageUpdateSchema` 把 `used`/`size` 解释为**当前上下文窗口占用**，不是累计计费 token。当前实现：

- live turn 中 `used = 本次模型调用的 inputTokens + outputTokens`（对 OpenAI 风格 API，prompt_tokens 已包含该步历史上下文，因此近似当前上下文占用）；
- `_meta.inputTokens/outputTokens` 保留会话累计消耗，`stepUsage` 保留单步消耗；
- compaction 完成后额外发送 usage_update，`used = afterTokens`；
- resume replay 没有真实 usage 时使用当前消息 token 估算，并在 `_meta.estimate:true` 标记；
- `size` 仅在模型 meta 提供 contextWindow 时发送。

compaction 事件按真实 schema 发送 `in_progress/completed/failed`。当前不支持 steering，因此不存在真实 client 为 steering 而等待 compaction 的额外交互。

## 6. 权限与反向请求

`session/request_permission` 提供四选项：

| 选项 | 服务端语义 |
|---|---|
| `allow_once` | 本次允许 |
| `allow_always` | session-scope allow grant |
| `reject_once` | 本次拒绝 |
| `reject_always` | session-scope deny grant（同一文件，或原始命令全文+cwd+shell+background 完全匹配时自动拒绝） |

权限请求可超时、可被 `session/cancel` 取消，也可被 `$/cancel_request` 按请求 id 取消。回归测试 `client cancellation of a pending permission request completes the turn as a denial` 覆盖了权限取消路径。

`elicitation/create` 是 `ask_user` 工具的宿主通道。client 未声明 elicitation 能力时工具返回错误。`$/cancel_request` 也已接入 elicitation 等待路径，但直接回归测试强度弱于权限路径。

## 7. MCP 注入与隔离

真实桌面端会在 `session/new/resume/fork` 参数中注入 MCP server 配置。当前实现：

- 支持 stdio `{name,command,args,env}` 与 streamable HTTP `{name,url,headers}` 形态；
- 每个 ACP session 使用独立 `McpClientManager`；
- session-scoped MCP 工具只对声明它的会话可见，权限定义与实际执行使用同一会话的工具对象；
- fork 会复制原会话 MCP 配置并启动独立进程，避免父子共享；
- 会话/运行时关闭时清理进程，stdio 超限帧会关闭失败传输而不是持续累积内存；
- 测试覆盖桌面格式 stdio 注入和 streamable HTTP MCP 的会话隔离。

仍不支持 SSE MCP transport。MCP annotations 只用于收紧限制，`readOnlyHint` 不再免除命令审批。

## 8. stdout/stderr 与协议纯净性

协议帧只写 stdout；日志写 stderr。`tests/helpers/acpClient.ts` 的 `validateCleanStdout()` 在所有集成测试末尾强制校验 stdout 中没有非 JSON-RPC 杂质。真实 `AcpAdapter` harness 测试也验证了进程能正常启动、事件流能解析、无 harness_error。

## 9. 与旧桌面端依赖的逐项对照

| 桌面端依赖 | 当前状态 |
|---|---|
| harness id `yanhuo-coder-acp`，protocolVersion 2，forkAtMessage true，fullAccessModeId `bypassPermissions` | 协议、fork、mode id 已兼容；harness id 只是客户端目录标识，可保留 |
| 启动命令 | 旧版启动 `yanhuo-coder-acp.mjs`；新版应为 `yanhuo acp` 或 bundle/二进制入口。桌面端文件未修改 |
| `YANHUO_MODEL_PROXY_PROVIDERS_PATH` / inline JSON | 已兼容读取 |
| providers 文件热重载/`YANHUO_PROVIDERS_REVISION` 语义 | 已实现为文件 mtime+size 轮询重载；真实桌面端时序未冒烟 |
| AIR message-point fork | 已通过真实 `AcpAdapter` 测试 |
| AIR async tasks / steering | 未实现，steering 显式声明 unsupported |
| v2 非阻塞 prompt + cursor 增量 resume | v2 insertion/排队 prompt 已实现；resume/load 仍全量 replay，cursor 增量尚未接入 ACP |

## 10. 验证状态分级

| 级别 | 状态 |
|---|---|
| 自动化测试 | ACP server/runtime/real-client 集成测试覆盖 v1/v2、错误帧、排队 prompt、session 默认值、stdio/HTTP MCP；最新全量结果见 acceptance 文档与报告 |
| 模拟模型验证 | 通过 |
| 真实模型验证 | **未执行** |
| 旧 ACP client 兼容 | **真实 `AcpAdapter` client harness 通过**，测试文件 `tests/integration/acp-real-client.test.ts`：initialize/new、mode、权限审批、write_file、桌面格式 MCP 注入、AIR message-point fork、resume replay |
| 真实桌面 Electron UI 接入 | **未实现/未验收**；`paradev-build` 桌面端业务代码未修改 |
| 真实云端接入 | **未实现/未验收** |

因此可以谨慎表述为：**协议层和真实 client harness 层兼容已通过；真实桌面端接入未通过**。
