# 统一 Agent 执行体系

2026-12-16 · Bot、IDE Agent、ACP 与后续 CLI 架构

## 1. 当前真实组件分工

| 组件 | 当前职责 |
| --- | --- |
| desktop renderer | 选择环境、工作区、Bot 运行策略；展示会话、审批、探测结果 |
| Go `controld` | 本地/云端 control plane；认证（含使用中自动续期）、组织/机器权限、Bot 调度、turn 生命周期、relay 路由、用户推送配置与测试 |
| Go `hostd` (`hostd guard`) | 看门程序（不再持有会话）：负责开机自启（当前用户计划任务）、托管 `host-service` 生命周期、健康检查/退避重启、防睡眠、`guard.json` 本机回环控制面及安装/回滚期间暂停恢复。旧版 `hostd` 会话代码暂保留待验收后再清理 |
| Host Service | 目标机器上唯一会话所有者；项目/工作区/终端/文件/Git/chat-v3 入口、云端隧道、本机停机接口与动态浏览器桥接 |
| chat-v3 | Host Service 内统一的会话、排队、事件、审批、取消、持久化机制 |
| ACP runtime | 启动和适配 Yanhuo Coder、Claude、Codex、OpenCode、Gemini |
| `yanhuo-coder-acp` | 自研 Agent 引擎，包含模型循环、工具、权限和会话持久化 |
| TypeScript cloud agent runtime | 上游/云 fallback；本轮显式拒绝机器作用域目标，避免错误机器执行 |
| Temporal agent-worker | 上游云常驻 Dev 执行体系；P4 可复用，不是本轮已部署能力 |

### 1.1 会话所有权与守护边界（2026-12-27）

- **唯一会话所有者是 `host-service`**：桌面端关闭后，只要处于已登录、已配置云端地址且开启 `exposeHostServiceViaRelay` 的模式，`host-service` 仍继续运行，手机端可持续读取和交互。
- **`hostd` 仅作为看门程序（`hostd guard`）**：不打开 `state.db`、不连 `relayd`，只负责计划任务开机自启、按 `.yanhuo-desktop/host/<org>/launch.json` 拉起/接管/重启 `host-service`（不带 Job Object，保证 `pty-daemon` 与 `host-service` 活过看门重启）、防睡眠和安装/回滚暂停恢复。
- **未开启远程访问或未配置云端时**保持原行为，桌面端退出即停止 `host-service`。

## 2. IDE Agent 调用链

IDE 工作区聊天复用现有 Host Service + ACP 路径：

```text
/workspace/$workspaceId
  → workspace 所属 Host Service
  → chat-v3 session
  → ACP harness 解析 agent preset、命令、环境、cwd
  → agent 进程
  → streaming updates / tool calls / approvals / cancellation
```

自研 Yanhuo Coder 的入口是：

- `apps/yanhuo-coder-acp/src/index.ts`：JSON-RPC/ACP 协议、会话生命周期、权限请求转发；
- `apps/yanhuo-coder-acp/src/engine.ts`：模型选择、系统提示词、消息循环、工具调用；
- `apps/yanhuo-coder-acp/src/sandbox.ts`：工作区边界、文件/命令工具、权限模式、进程终止。

## 3. Bot 统一执行调用链

Go control plane 现在的主路径为：

```text
agent.promptSession
  ↓
promptAgentSessionInThread
  ├─ 校验 session 所属组织与发起人权限
  ├─ prompt_id 去重
  ├─ channel session 写入 Thinking 占位消息
  ├─ seedBotTurnExecution 冻结 execution snapshot
  └─ 启动 runBotTurn
       ↓
       host-workspace → executeHostWorkspaceTurn
       local/ssh      → legacy Go tool runtime
```

`executeHostWorkspaceTurn` 的顺序：

1. 重新读取 turn 中冻结的 execution snapshot；
2. 校验 host-workspace target 完整性；
3. 校验 machine 存在于调用组织；
4. 校验发起用户拥有该 host；
5. 校验 relay 在线；
6. 在目标 Host Service 上验证 workspace；
7. 绑定或创建 chat-v3 session；
8. 使用冻结的 harness、agentConfig、mode、model、effort 启动/恢复会话；
9. 发送 prompt；
10. 通过 relay websocket 订阅 durable events；
11. 镜像文本、reasoning、tool/terminal delta、approval 到 control plane；
12. 将实际 session、workspace、workdir、channel 和执行元数据写回 turn；
13. turn 结束时按终态 conditional update，避免覆盖用户中断。

## 4. 生命周期语义

### 4.1 创建与去重

- `prompt_id` 是幂等键。
- 重复提交不会重复执行有副作用操作。
- 每个 session 同时只允许一个 running turn；后续消息排队或作为 steer 加入。

### 4.2 状态

主要状态：`queued`、`running`、`completed`、`failed`、`interrupted`。

关键修正：

- queued → running 使用条件更新；已被 interrupt 的 turn 不能再被 worker 改回 running。
- running → completed/failed 使用条件更新；不能覆盖先到达的 interrupted。
- interrupt 先登记 control-plane 状态，再 best-effort 通知目标 Host Service。
- recovery 重启时 queued turn 重新排队；running turn 标记 interrupted，并尽力取消远端 host turn，避免远端孤儿任务继续写。

### 4.3 审批

- DM 会话可镜像 host 审批，并通过 `agent.respondToApproval` 回传。
- 回传前校验用户对目标 machine 的 host 权限。
- 非 DM/channel 会话不假装可以交互审批，按拒绝处理。
- 审批与执行机器绑定，不使用桌面当前环境推断。

### 4.4 执行配置冻结

冻结内容包括 provider/model/effort、工具开关、`allowUnsafeExec`、harness/agent/mode、机器/项目/工作区/workdir。这样执行期间修改 Bot 配置不会改变已创建 turn 的目标或权限。

## 5. TypeScript fallback 的显式边界

`packages/trpc/src/router/agent/agent.ts` 的 legacy cloud runtime 没有完整 host-workspace executor。本轮没有复制一套不兼容实现，而是：

- 保留 `executionTarget` 作为可选 additive input，供 control-plane API 形状兼容；
- 在 legacy cloud runtime 中收到任何机器作用域 `executionTarget` 时直接 `BAD_REQUEST`；
- 错误信息明确说明不会 fallback 到错误机器；
- `local-bot-runtime` 对 SSH 配置也改为显式 `sshHostId`，不再沿用 active host；
- `follow-workspace`/`host-workspace` 在 legacy runtime 中明确失败。

这是有意设计：宁可在错误的后端上失败，也不能在本机或错误机器上“成功”。

## 6. 支持的 Agent 与动态能力

首批接入复用 ACP registry/harness，而不是为 Bot 重写引擎：

- Yanhuo Coder；
- Claude Code；
- Codex；
- OpenCode；
- Gemini；

桌面端 BotRuntimeControls 会按目标 Host Service 查询 agent 列表，仅显示 ACP-capable agent。模型、推理强度、权限模式来自目标机器实际 catalog；目标离线或未配置时不显示为可用。

## 7. P3：独立 Yanhuo CLI 架构预留

目标命令形态：

```text
yanhuo
yanhuo chat
yanhuo run
yanhuo acp
yanhuo agents
yanhuo models
```

### 7.1 不重写稳定引擎

本轮不重写 `yanhuo-coder-acp`。后续应先做模块边界整理，而不是大规模改造：

```text
packages/yanhuo-agent-core (新增候选)
  ├─ model catalog + provider resolution
  ├─ conversation loop
  ├─ tool definitions
  ├─ workspace sandbox
  ├─ permission policy
  └─ session persistence

apps/yanhuo-coder-acp
  └─ ACP/JSON-RPC adapter，只保留协议 framing 与 session rpc

apps/yanhuo-cli (新增候选)
  ├─ interactive chat
  ├─ one-shot run
  ├─ acp server mode
  ├─ agents/models inspection
  └─ auth/config commands
```

### 7.2 建议实施顺序

1. 把 `engine.ts` 中纯会话/模型循环抽出为库，保持现有导出的行为不变。
2. 把 `sandbox.ts` 的 WorkspaceTools 独立成核心包，继续强制执行根目录边界。
3. 把 provider/model 解析从 desktop 文件配置中抽象成 `ModelConfigProvider` 接口；桌面、CLI、cloud host 可分别实现。
4. `index.ts` 保留 ACP adapter，不直接包含模型策略。
5. 新增 CLI 先支持只读/单轮 `run` 与 `chat`，再接管道、脚本和非交互 JSON 输出。
6. Host Service、桌面、Bot 都通过同一 core + 不同 adapter 调用，避免第三套 Agent 引擎。

### 7.3 约束

- CLI 也必须显式解析 execution target；远端执行仍应走 Host Service，不应把 SSH shell 当成默认实现。
- 非交互模式必须提供 `--yes`/权限模式/超时，不得默认开启 arbitrary shell。
- session 文件需要声明机器与 cwd 绑定，禁止把另一台机器会话恢复到当前机器。

## 8. 本轮未证明的部分

- ~~Host-workspace 路径尚未在真实 SSH Host Service 上完成带模型推理的 Bot turn~~ **已真实验证通过**（2026-12-16 晚）：turn completed、云端文件 SHA-256 与独立 SSH ground truth 一致、真实 harness 进程与事件链证据齐全。同轮修复了使该路径从未真实成功的 chat-v3 序列化方言 bug（Go client 对纯 JSON 的 chat-v3 误用 superjson 信封），并把 fake host 测试严格化为按方言编解码。
- 真实验证同时暴露：chat-v3 的 query/mutation 契约此前只靠宽容 fake 维持，真实 host 严格 zod 校验——其他 relayed 调用路径应以同样的真实对照实验复核。
- 真实 UI 的流式事件、审批点击和取消按钮尚未经 CDP 验收。
- Claude/Codex/OpenCode 等其他 harness 在真实云端的 Bot turn 未逐一验证（yanhuo-coder-acp 已验证）。
- Temporal agent-worker 是上游已有能力，本轮未部署，也未与 Go controld 的 host-workspace executor 合并。
