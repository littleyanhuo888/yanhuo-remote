# Yanhuo Coder 总体架构

> 本文基于 2026-12-18 对 `yanhuo-coder/` 工作区的真实代码阅读写成。CLI、MCP 接线、SDK 正在由其他代理并行实现，文中凡涉及未完成部分均明确标注“当前实现状态”。配套阅读：`docs/existing-agent-audit.md`（旧实现审计）、`docs/agent-architecture-research.md`（架构调研）。

## 1. 设计目标与形态

Yanhuo Coder 是一个独立的 coding agent，目标是同时服务三种宿主形态：

- **CLI**：`apps/cli/`（main/args/commands/interactive/run/render/io/runtime 共约 1900 行，2026-12-18 期间落地；命令树含 run/resume/sessions/models/providers/config/doctor/acp/skills/mcp/memory，构建已通过，但除 doctor/--version/acp 握手外未经人工验证——见 acceptance.md 第 4/5 节）；
- **ACP stdio 进程**：`apps/acp/src/main.ts` + `apps/acp/src/server.ts`，已实现并被集成测试覆盖；
- **SDK**：以 `packages/runtime` 的 `createAgentRuntime()` 作为嵌入式编程接口，独立 SDK 包尚未单独抽取。

三种形态共用同一个 **Agent Core**（`packages/core/src/index.ts` 的 `AgentCore` 类）。Agent Core 不依赖任何 UI、stdio 协议或终端交互，只依赖注入的四个接口：`SessionStore`（持久化）、`CoreProviderAdapter`（模型）、`CoreToolExecutor`（工具）、`PermissionFactory`（权限），外加可选的 `hooks`、`subagents`、`askUser` 回调。这是"UI-independent evented loop"的落地：ACP server 是 core 事件的一个订阅者，CLI/TUI 未来也是。

## 2. 包边界（packages/ 真实依赖方向）

```
shared  ←  context          ←  core  ←  runtime  ←  apps/acp、apps/cli
shared  ←  sessions         ↗        ↗
shared  ←  providers        ↗        ↗
shared  ←  tools            ↗        ↗
shared  ←  permissions      ↗        ↗
skills  ←  prompts          ↗        ↗
memory  ────────────────────┘        ↗
hooks ───────────────────────────────┘
subagents ─→ core（反向 coreFor 回调，避免循环依赖）
config ─→ shared（legacy/state/manager）
mcp（独立，当前未接入 runtime）
```

各包职责（均为真实文件）：

| 包 | 职责 | 关键文件 |
|---|---|---|
| `shared` | 全部公共类型（`AgentEvent`、`AgentState`、`ConversationMessage`、`ToolDefinition` 等）与工具函数（atomic write、realpath、token 估算、脱敏） | `packages/shared/src/types.ts`、`utils.ts` |
| `core` | Agent Loop 状态机、turn 编排、工具调度、权限管线、压缩触发、取消/超时 | `packages/core/src/index.ts`（单文件约 920 行） |
| `sessions` | 事件溯源 JSONL 持久化、writer lock、崩溃恢复、fork/export/legacy import | `packages/sessions/src/index.ts` |
| `context` | token 估算、上下文预算、tool-pairing 安全的压缩切割、确定性回退摘要 | `packages/context/src/index.ts` |
| `providers` | Provider registry、三种 wire 协议流式解析、错误分类、重试、模型发现 | `packages/providers/src/*.ts` |
| `tools` | 工具注册表、JSON Schema 校验、workspace 边界、文件编辑/patch/命令执行/git 只读 | `packages/tools/src/*.ts` |
| `permissions` | 四种 mode 决策、workspace/sensitive 判定、session grant 记忆 | `packages/permissions/src/*.ts` |
| `prompts` | 分层 system prompt 构建、预算装配、untrusted 边界标记 | `packages/prompts/src/builder.ts` |
| `skills` | SKILL.md 扫描、目录、按需加载 | `packages/skills/src/registry.ts` |
| `memory` | 用户偏好/项目事实/会话摘要记忆，写入前脱敏 | `packages/memory/src/index.ts` |
| `hooks` | SessionStart/UserPromptSubmit/PreToolUse/PostToolUse/Stop/SessionEnd shell hooks | `packages/hooks/src/*.ts` |
| `subagents` | explore/coder/reviewer 角色、并发槽、工具策略强制 | `packages/subagents/src/index.ts` |
| `config` | `config.json` 管理、provider 状态优先级、legacy/zcode 只读导入 | `packages/config/src/*.ts` |
| `runtime` | 把以上组装成 `AgentRuntime`：这是 CLI/ACP/SDK 共用的装配层 | `packages/runtime/src/index.ts` |
| `mcp` | MCP stdio client 与多服务器管理（`client.ts`、`manager.ts`、`naming.ts`、`result.ts`、`process.ts`） | 已接入 runtime（`refreshMcpTools()` 注入工具循环，CLI/交互/ACP 启动均触发）；有 fixture 测试（`tests/unit/mcp.test.ts` + runtime 端到端），未经验证真实第三方服务 |

包间直接以相对路径源码 import（如 `../../core/src/index`），无构建期包解析，靠 bun 直接运行 TypeScript。

## 3. 运行时装配（runtime 层数据流）

`AgentRuntime`（`packages/runtime/src/index.ts`）构造顺序：

1. `ConfigManager` 解析 home 目录（默认 `~/.yanhuo-coder`，可用 `YANHUO_CODER_HOME` 覆盖，见 `packages/shared/src/utils.ts` 的 `resolveHomeDir`），创建 `sessions/`、`logs/`、`cache/`、`memory/` 子目录；
2. `SessionStore` 指向 `~/.yanhuo-coder/sessions`；
3. `loadProvidersState()` 按优先级解析 provider（见 provider-design.md），构造 `ProviderRegistry` 与 `createProviderStreamer`；
4. `createWorkspaceToolRegistry()` 创建工具注册表，额外注入 `load_skill`（有 handler）和 `delegate_subagent`/`read_subagent`（声明由 core 特判执行）；`McpClientManager` 按 `config.mcpServers` 构造，`refreshMcpTools()` 发现各服务器工具后以 `mcp__server__tool` 命名注入工具循环（CLI `run` 在任务开始前调用，发现错误按服务器收集写 stderr 而不阻断）；
5. `PermissionService` 按 session 创建， ACP/CLI 通过 `permissionRequest` 回调接入审批 UI；
6. `PromptBuilder` 每个模型 step 重建 system prompt（分层 + 预算 + untrusted 边界）；
7. `AgentCore` 把以上接线，`SubagentManager` 通过 `coreFor: () => core` 反向引用打破循环依赖。

一次 prompt 的数据流：

```
宿主(CLI/ACP) → core.prompt(sessionId, text)
  → UserPromptSubmit hook（可 deny/改写）
  → store.appendMessage(user) ＋ turn.started 事件
  → loop: 压缩检查 → system prompt 重建 → providers.streamStep（SSE 流）
      → message.delta 事件流（text/reasoning）
      → tool calls → PreToolUse hook → PermissionService.decide
        →（必要时）宿主审批回调 → 工具执行（超时/取消包裹）
      → tool result 追加为 message → 下一 step
  → turn.completed / turn.cancelled / turn.failed 事件 + JSONL 持久化
```

同一 session 的 prompt 通过 `promptChains`（`packages/core/src/index.ts` 第 355-361 行）串行化：新 prompt 挂在前一个 promise 链尾，保证单 session 内不存在并发 turn。

## 4. 配置目录布局

`~/.yanhuo-coder/`（`YANHUO_CODER_HOME` 可覆盖）：

```
config.json      # 主配置（version 3）：providers、active 选择、mcpServers、permissionDefaults、hooks、memory、trustedProjects、ui
sessions/<id>/   # 每会话目录：events.jsonl + meta.json + writer.lock
logs/ cache/ memory/
memory/memory.json   # MemoryStore 实际使用（runtime 层）
skills/          # 用户级 skills 根目录之一
```

项目级配置：`<cwd>/.yanhuo/hooks.json`（项目 hooks，需 trustedProjects 信任才执行）、`<cwd>/.yanhuo/instructions.md`、`<cwd>/.yanhuo/skills/`、`<cwd>/.agents/skills/`、向上递归的 `AGENTS.md`（仅作 untrusted prompt 输入）。旧系统目录 `~/.yanhuo/`（providers.json、llm.json、coder-sessions）只读，绝不回写（`packages/config/src/legacy.ts`）。

## 5. 事件模型

两类事件必须区分：

**运行时事件 `AgentEvent`**（`packages/shared/src/types.ts` 第 119-139 行）：内存Pub/Sub，`core.onEvent(listener)` 订阅。19 个 variant：`session.created/updated`、`turn.started/completed/failed/cancelled`、`state.changed`、`message.delta/completed`、`tool.started/progress/completed`、`permission.requested/resolved`、`user_input.requested/resolved`、`context.compacted`、`usage.updated`、`plan.updated`、`subagent.updated`。listener 抛异常只写 stderr，不影响 core（第 250-258 行）。ACP server 的 `forwardEvent`（`apps/acp/src/server.ts` 第 465-560 行）把它们逐项翻译成 `session/update` 通知。

**持久化事件 `StoredSessionEvent`**（`packages/sessions/src/index.ts`）：append-only JSONL，带单调 `seq`，是恢复与 fork 的唯一事实来源。刻意不等同于运行时事件——transient delta 从不落盘，消息、usage、state、compaction、permission、tool.started 落盘。详见 session-design.md。

## 6. 关键架构决策（与调研文档一致）

- **单 writer**：每个 session 一个 writer lock 进程，多进程并发写被拒绝（详见 session-design.md），这也是未来 daemon 化的预埋约束；
- **权限在应用层**：workspace 边界靠 realpath 校验，不是 OS sandbox；
- **provider 永不静默切换**：`ProviderRegistry.resolveModel` 只解析显式选中的 provider（`packages/providers/src/registry.ts` 第 69-73 行注释明确写了这个意图）；
- **ACP stdout 纯净**：协议帧之外的任何输出只能去 stderr，集成测试 `validateCleanStdout()` 强制保证。

## 7. 当前实现状态总览

| 层 | 状态 |
|---|---|
| shared/core/sessions/context/providers/tools/permissions/prompts/skills/memory/hooks/subagents/config/runtime | 已编码 + 自动化测试通过（最终计数以 acceptance.md 为准；2026-12-18 acceptance 实测通过） |
| ACP server | 已编码 + 模拟模型端到端验证；真实 `paradev-build` `AcpAdapter` client harness 端到端测试通过（不等于桌面 UI 集成） |
| CLI | 已编码，Windows 构建与隔离目录冒烟通过（`dist/windows-x64/yanhuo.exe`，约 92 MiB），非交互路径有自动化测试（unit+integration cli.test.ts），doctor/--version/acp 握手冒烟通过；**交互模式未人工验证** |
| MCP client/manager | 已接入 runtime 工具循环，fixture 测试通过（真实第三方服务未验证） |
| SDK 独立包、daemon | 未开始（runtime 的 `createAgentRuntime` 是事实上的嵌入式 SDK） |
| 真实模型、真实桌面端、云端接入 | 未验证、未授权、未接入 |
