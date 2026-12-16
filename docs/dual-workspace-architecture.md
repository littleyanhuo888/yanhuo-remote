# Yanhuo Remote 双工作区架构

2026-12-16 · 本轮重构后的源码状态说明

本文描述当前代码中的目标架构与已实现边界。它不是验收报告；真实验证证据见 `dual-workspace-acceptance.md`，未完成项见 `remaining-issues.md`。

## 1. 核心模型

### 1.1 机器、连接、工作区、执行目标分离

当前系统严格区分四类对象：

| 概念 | 含义 | 不能混同于 |
| --- | --- | --- |
| `machineId` | Host Service 所在机器的稳定身份，也是任务执行归属 | SSH 主机配置 ID、模型供应商 |
| `sshHostId` | 桌面端保存的一条 SSH 连接配置 | 机器本身；同一机器重装或换连接后可变化 |
| `workspaceId` | 某台 Host Service 机器上的工作区 | 本地目录名或云端项目名 |
| `ExecutionTarget` | 一次任务在创建时冻结的执行位置与 Agent 运行参数 | 当前窗口后来切换到的环境 |

Bot 使用的目标形态在 `paradev-build/packages/shared/src/yanhuo-types.ts` 中定义为：

- `local`：本机旧式 Go 工具执行通道。
- `remote`：显式 SSH 主机上的兼容工具执行通道。
- `host-workspace`：目标机器 Host Service 中的指定工作区，经 chat-v3/ACP 启动真实 Agent。

`follow-workspace` 是 Bot 的运行策略，不是最终执行目标。它必须在消息发起时结合明确工作区上下文解析成 `host-workspace`；缺少上下文时失败，不允许猜测当前窗口。

### 1.2 执行目标冻结

Go control plane 在 `agent.promptSession` 收到请求后创建 `agent_turns` 记录，并把以下信息冻结到该 turn：

- 执行模式与目标 kind；
- `machineId`、`sshHostId`、`projectId`、`workspaceId`；
- harness、agent config、权限模式、模型、推理强度；
- 工作目录、执行通道元数据、工具开关和 `allowUnsafeExec`；
- 发起人、会话、prompt id、触发消息。

此后即使用户在桌面端切换环境，在途任务仍按创建时的快照执行。模型和工具相关的运行时覆盖也随 turn 冻结，不再在执行中途读取全局配置。

## 2. 桌面端环境切换

### 2.1 全局环境切换器

入口：`paradev-build/apps/desktop/src/renderer/routes/_authenticated/_dashboard/components/NavigationRail/components/EnvironmentSwitcher/EnvironmentSwitcher.tsx`。

切换器位于现有导航轨中，使用当前 IDE 的原生菜单、主题和状态徽章。它列出：

- 本机；
- 已通过 Remote IDE Connector 登记的 SSH/云机器；
- 当前路由工作区所属但尚未出现在连接器列表中的临时云机器；
- 添加机器；
- 管理机器。

它不会把用户送到一个独立的简陋网页。`/cloud` 保留为机器管理、诊断、用量和项目管理页面。

### 2.2 机器列表来源

`environmentMachines` 工具将以下数据合并：

- 本机 Host Service 的 `machineId`；
- `yanhuoSsh.list` 中的 SSH 主机；
- `remoteIde.statuses` 中的连接器状态、真实 `machineId`、legacy machine id、连接状态与错误。

关键规则：

- UI 显示的是连接器报告的真实机器身份，不把 SSH 配置 ID 当成机器 ID。
- legacy id 只作为迁移和兼容别名，不作为新任务的首选身份。
-  remembered machine 从列表消失时，用显式 unavailable/offline 表示，不再自动改选第一台机器或本机。

### 2.3 环境记忆

`environmentWorkspaceStore` 按组织与机器保存：

- 最近选择的机器；
- 最近项目；
- 最近工作区。

存储有明确上限：最多 20 个组织的机器选择、50 条机器工作区记忆。它兼容 legacy machine id，并通过 cloud workbench 的 continuation 做迁移补充，但不反向覆盖较新的导航轨选择。

切换机器时：

1. 先记录目标机器；
2. 离线 SSH 机器触发 connector restart，但不改选其他机器；
3. 查找该机记忆工作区；
4. 工作区已归档时删除该条记忆；
5. 工作区存在则进入完整 `/workspace/$workspaceId` IDE；
6. 没有工作区时进入新机创建流程，并带上 host/project 默认上下文。

### 2.4 数据源隔离

工作区列表由 `useHostWorkspaces` 汇总本机和远端 Host Service。其实现要点：

- 按 host 分别 fan out，不用单一全局列表混淆机器；
- 离线时使用 IndexedDB 快照保持“已知但不可达”的可见性；
- 追踪 legacy machine id 别名；
- 只有在线远端 host 才使用 relay URL；
- 区分 sandbox host；
- 同一工作区被两个 host 短暂重复报告时，优先 reachable copy；
- 规范 `lastActivityAt` 与 `hostReachable`。

工作区路由本身已经按 workspace 的 host 建立文件、终端、Git、聊天和 Agent 会话上下文。切换器只负责把用户带到正确的 workspace，不复制仓库、不终止旧机器任务、不把云端路径当 Windows 本地路径。

## 3. 云端机器与连接

### 3.1 Remote IDE Connector 优先

云端完整 IDE 能力优先复用 Remote IDE Connector / Host Service，而不是为 Bot 或文件操作再造一套协议。SSH 只作为：

- 初次部署和诊断；
- 不具备 Host Service 能力机器的显式兼容模式；
- Bot legacy SSH tool channel。

### 3.2 Bot daemon 隧道隔离

桌面端 `yanhuo-ssh.ts` 的 cloud bot tunnel 已改为：

- 每次连接在 loopback 上动态申请空闲端口；
- 远端仍可使用固定 4980；
- 端口先持久化到该 host 的 `cloudBotLocalPort`，再启动 SSH 进程；
- `-L` 只绑定 `127.0.0.1`；
- `ExitOnForwardFailure=yes`；
- 收集所有 host 已占用端口、local forwards、活跃 tunnel 端口，避免多机冲突；
- tunnel 停止时清理端口归属。

`yanhuo-cloud-bot.ts` 探测时优先使用 per-host `cloudBotLocalPort`，先验证 `/healthz` 的 service 名称，再携带 secret 调 `/v1/status`。鉴权失败返回明确 `authFailed`，不再被当作在线。

## 4. 工作区数据路径

理想路径：

```text
用户切换环境
  → EnvironmentSwitcher 固定 machineId
  → HostWorkspacesProvider 按该机器解析 workspace
  → /workspace/$workspaceId
  → workspace 所属 Host Service
  → files / terminals / git / chat-v3 / ACP
```

Bot 固定工作区路径：

```text
Bot 消息
  → control plane agent.promptSession
  → 冻结 ExecutionTarget
  → 校验组织、机器、host 权限、relay 在线状态和 workspace
  → relay websocket
  → 目标机器 Host Service chat-v3
  → ACP harness
  → Yanhuo Coder / Claude / Codex / OpenCode / Gemini / Islo Agent
```

旧 SSH 兼容路径：

```text
Bot 消息
  → control plane
  → 显式 sshHostId + workdir 校验
  → bot-daemon(优先)或直接 SSH
  → read/list/write/run_command 工具
```

旧路径只用于显式选择 SSH 兼容模式的机器；它不是云端完整 IDE 的替代品。

## 5. 异常语义

必须失败而不是回退的情况：

- 显式 SSH host id 不存在；
- SSH host 离线或认证失败；
- 配置的工作目录不存在、不可读或不是目录；
- host-workspace 缺少 machineId/workspaceId/harness；
- follow-workspace 消息没有明确 workspace 上下文；
- 目标机器从机器列表消失；
- 目标 workspace 已删除或归档；
- 目标 Host Service relay 离线；
- legacy TypeScript cloud runtime 收到机器作用域 executionTarget。

连接中断后 UI 保留原机器并显示 offline/connecting，可触发重连。不会把该环境静默替换为本机或第一台可用机器。

## 6. 当前边界

- 环境切换器覆盖“进入正确工作区”的主路径；编辑器标签、终端布局和文件树展开状态仍主要由现有 workspace 自身机制保存，本轮没有为它们另建跨机器统一格式。
- 云端完整 IDE 的 UI 切换已经 CDP 部分验收（2026-12-16）：环境切换器真实选中 Islo 机器、localStorage 记忆正确持久化、renderer 经 relay 真实读取云端目录与文件内容并与 SSH ground truth 一致；快速连切、多窗口并发、重启恢复未系统验收。
- Bot host-workspace 路径已真实验证（见 `dual-workspace-acceptance.md` 第 6 节），但云端连接稳定性是当前主要可用性风险（`remaining-issues.md` 7a）。
- Host Service 与 relay 的在线状态依赖本机 control plane 与桌面端在线；这不等于 P4 云端常驻 Bot。
- 多窗口、多账号、多组织的单元边界已有存储隔离，但真实多窗口并发切换未验收。
