# 云端 Bot 运行架构

2026-12-16 · 当前实现、执行通道与 P4 常驻方案

## 1. Bot 运行策略

桌面端 `BotRuntimeControls` 现在提供四类选择：

1. **Follow / 跟随当前工作区**：只在消息带有明确 workspace 上下文时解析；频道、定时任务或无上下文消息失败。
2. **Local Machine / 固定本机**：使用本机 legacy Go tool runtime。
3. **Workspace / 固定云端工作区**：使用目标机器 Host Service + chat-v3 + ACP。
4. **SSH Cloud Host / 显式 SSH 兼容模式**：使用显式 `sshHostId` 的 daemon/SSH 工具通道。

SSH 模式切到该分类时不再自动绑定列表第一台机器。没有显式 host 时探测按钮不可用；配置失效时后端报错。

## 2. host-workspace 主路径

```text
用户/频道消息
  ↓
controld agent.promptSession
  ↓
执行目标解析 + 冻结
  ↓
组织/用户/host 权限校验
  ↓
relay 在线状态与 workspace 校验
  ↓
目标机器 Host Service chat-v3
  ↓
ACP runtime 启动真实 Agent
  ↓
事件、审批、取消、结果经 relay 回传
```

此路径中：

- 模型推理可由目标 Agent 自己使用的配置/网关完成；
- 文件和命令在目标 workspace 内执行；
- 审批是 Host Service/ACP 的真实审批，不是 SSH 工具旁路；
- 任务目标不随桌面环境切换改变；
- 失败时保留原目标并返回原因。

## 3. legacy SSH 路径

当用户显式选择 SSH 兼容模式时：

```text
controld
  ├─ 优先 tunnel → yanhuo-bot-daemon /v1/exec
  └─ daemon 不可用且密钥/agent SSH 可用 → 直接 ssh
```

严格规则：

- 必须存在显式 `sshHostId`；
- host 不存在则失败；
- active SSH host 不再是 fallback；
- workdir 为空、不存在、不可读或不是目录则失败；
- `cd` 失败立即退出，不继续执行；
- 文件路径经 remote realpath 和 base boundary 校验；
- `../` 逃逸失败；
- `run_command` 默认关闭，只有显式 `allowUnsafeExec` 或明确环境开关才启用；
- daemon `/healthz` 必须证明服务身份，鉴权失败不得视为在线；
- 密码登录 host 只能靠 tunnelled daemon，不会假装能 BatchMode SSH。

## 4. 多机隧道

多台机器允许远端都监听 4980；本机 loopback 端口不再固定。每个 host：

- 独立分配 `cloudBotLocalPort`；
- tunnel map 以 hostId 为键；
- 本地端口只允许 loopback；
- 启动前持久化端口，probe 优先使用该端口；
- 鉴权失败、进程退出和端口冲突都明确报告；
- 不使用“某端口有服务”证明目标机器正确。

真正的机器身份保证来自：hostId 对应的 SSH 配置、OpenSSH host key 校验、per-host tunnel 以及 daemon service/auth 检查。尚不是独立的机器证书体系，见 `remaining-issues.md`。

## 5. 执行能力探测

`agent.testExecutionTarget` 是 control-plane 的真实探测，不用 mock：

- 解析 runtimeMode/target；
- 验证本机路径或远端 workdir；
- 返回实际 channel、user、actualWorkdir、writable；
- host-workspace 下创建短期 Host Service 会话以验证 ACP 启动面，然后关闭；
- 返回模型 tool-loop 支持信息；
- 显示失败阶段和检测时间。

它不会执行破坏性命令，也不进行付费模型推理。

## 6. 配置与权限冻结

Bot 配置仍可按 Bot 覆盖 provider/model/effort/runtime/target，但 turn 创建后冻结。特别是：

- `allowUnsafeExec` 不在执行中途漂移；
- 工具开关不随全局配置漂移；
- 固定工作区不受 IDE 当前环境切换影响；
- follow-workspace 只使用发起消息时的上下文。

模型供应商密钥、SSH 私钥和登录凭据不写入普通日志，也不暴露给 renderer。Host Service 调用使用现有认证和 relay 加密通道。

## 7. 三种“云端 Bot”必须分开

### 模式 A：本机调度，云端工具执行

当前 legacy SSH/host-workspace 路径已接近此模式：

- controld 在本机运行；
- 消息入口和任务调度在本机；
- 文件/命令在云端执行；
- 关掉本机后 Bot 停止。

### 模式 B：Agent 进程运行在云端

host-workspace 路径已经按此方向设计：

- ACP agent 在目标机器 Host Service 中运行；
- control plane 仍负责消息接入、调度、权限和结果回写；
- 关掉本机后，新消息不会被接收或派发；已运行的远端进程也不应被视为可恢复队列。

### 模式 C：整个 Bot 常驻云端

这才是“关闭本机后仍可接收消息、执行任务和返回结果”。当前尚未实现，也不应把模式 A/B 误称为模式 C。

## 8. P4：云端常驻 Bot 后续设计

### 8.1 可复用资产

| 现有资产 | 可复用点 |
| --- | --- |
| `apps/agent-worker` + Temporal | 持久 workflow、重试、steer、interrupt、session 恢复、reconcile schedule |
| `agentWorkerRouter` | worker 凭据、turn token、settleTurn、retry 记录 |
| Host Service | 目标机器 workspace、ACP、审批、事件和命令执行 |
| controld | 组织/用户/机器权限、host registry、relay 控制面 |
| relayd | control plane 与 host 的安全连接 |
| chat-v3 | 会话排队、事件持久化、取消、审批 |
| yanhuo-agent-core（P3 候选） | 自研 Agent 复用核心 |

### 8.2 建议架构

```text
外部消息入口 / channel webhook / mobile / desktop
  ↓
cloud control plane API
  ↓
持久化 bot_inbox(prompt_id, org, agent, user, target, payload)
  ↓
durable queue / Temporal workflow
  ↓
cloud bot worker
  ├─ 解析冻结 ExecutionTarget
  ├─ 获取短时 host credential
  ├─ 经 relay 调用目标 Host Service
  ├─ 管理审批、取消、恢复、重试去重
  └─ 写回 channel/session/usage
```

### 8.3 必备能力

1. **持久化队列**：消息先落库，worker 拉取；内存 goroutine 不能作为常驻队列。
2. **幂等键**：`prompt_id` 贯穿入口、队列、host session、结果回写；重试不重复写文件或发消息。
3. **短时凭据**：worker 不保存长期用户 token；按 turn 签发 host/model/channel 范围凭据。
4. **目标锁**：turn 创建时冻结 machine/project/workspace/agent/model/permission。
5. **审批桥**：需要人审批时在 channel/DM 中显式等待，超时拒绝或取消，不能无限挂起。
6. **恢复与 reconcile**：worker 重启后扫描 running/queued turn，查询 host 真实状态；不能盲目重发副作用操作。
7. **资源控制**：按 org/machine/agent 限流、并发上限、token/usage 归属和成本统计。
8. **生命周期管理**：cloud worker 的部署、升级、健康检查、日志和 secret rotation。
9. **离线语义**：目标机器离线时任务保持 queued/failed with reason，不转其他机器。
10. **隐私边界**：channel 内容、diff、文件内容只在授权范围内存储或转发。

### 8.4 不建议的路径

- 不建议把现有 `yanhuo-bot-daemon` 直接暴露到公网。
- 不建议让每台云机器各自轮询所有 channel 消息；这会放大权限面并造成重复执行。
- 不建议只把当前 controld 原样搬到云端：它仍混合桌面本地配置、SSH 文件状态和本机模型配置。
- 不建议在 P4 前继续扩展 legacy SSH tool runtime；新能力应进入 Host Service/ACP 统一路径。

## 9. 当前上线判断

当前代码已经具备并**真实验证通过**：**在本机 control plane 在线时，Bot turn 经 host-workspace 路径在云端 Islo 机器真实执行模型推理与文件写入**（2026-12-16 晚，SHA-256 ground truth 一致，证据见 `dual-workspace-acceptance.md` 第 6 节）。同轮修复了此前使该路径从未在真实 host 成功的 chat-v3 序列化方言 bug。

已验证的真实行为还包括：

- 目标机器/工作区不存在、机器离线均显式失败，无回本机/他机回退；
- 默认权限模式下写入真实触发云端审批请求（权限系统不是摆设）；
- controld 重启时在途 turn 诚实标记 interrupted；
- `acceptEdits` 模式可完成无人值守写入（仅自动批准编辑）。

当前主要可用性风险：**连接稳定性**——管理 SSH 抖动、隧道 kill-then-fail 窗口、controld 重启中断在途 turn、host 控制隧道重连需数分钟。详见 `remaining-issues.md` 7a。

当前完全未实现：**关闭本机后仍可接收并执行消息的 P4 常驻 Bot**。即使 Agent 进程在云端，消息入口、调度、turn 生命周期仍依赖本机 control plane 在线。
