# 剩余问题与后续实施计划

2026-12-16 · 按风险与优先级排列

## P0 / 必须先验收

### 1. ~~真实 host-workspace Bot turn 尚未端到端验证~~ 已解决（2026-12-16 晚）

**已真实验证通过**：Bot 经 host-workspace 在 Islo 云端工作区真实写入文件，SHA-256 与独立 SSH ground truth 完全一致；审批模式、中断语义、严格失败语义均获真实证据。见 `dual-workspace-acceptance.md` 第 6 节。

同轮发现并修复的关键 bug：chat-v3 tRPC 是纯 JSON 方言而 Go client 一律用 superjson 信封，导致此前 host-workspace 路径从未在真实 host 成功过。修复按前缀选择方言，fake host 测试严格化。

遗留相关项：

- 验收只覆盖 `yanhuo-coder-acp` 一个 harness 与 `acceptEdits` 模式；Claude/Codex/OpenCode 等 harness 在真实云端的 Bot turn 未逐一验证。
- interrupt/approval 镜像的 UI 点击链路、断线重连后的 turn 恢复（recover 路径）未在真实环境验证。
- 首轮被中断 turn 遗留的云端 agent 进程成为 idle 孤儿，orphan cancellation 的真实效果未验证。

### 2. 桌面端真实 UI 切换未验收

当前状态：EnvironmentSwitcher、记忆、host workspace 合并和 strict unavailable semantics 已编码并通过 focused tests/typecheck。

缺失：

- 本机 A → Islo B → 本机 A 的真实 UI 恢复；
- 快速连续切换；
- 应用重启恢复；
- 多窗口/多组织；
- 云端离线时不落本机；
- 文件树、终端、Git、聊天、用量在 UI 中逐项验证。

需要使用 `RENDERER_REMOTE_DEBUG_PORT` 的 dev build 和独立 `SUPERSET_WORKSPACE_NAME`，不能连接错并行会话的 renderer。

### 3. 安装版未包含本轮最新源码

当前安装版形态健康，`app.asar` 约 147.7 MB，`resources/app` 不存在，controld 健康。但安装产物时间早于部分源码修改。

必须先与并行 Agent 协调，再按仓库规定使用 `install-original-ui-localmode.ps1`。禁止绕过保护或覆盖其他 Agent 正在验收的实例。

## P1 / 架构一致性

### 4. TypeScript cloud runtime 与 Go control plane 仍是两套体系

本轮没有复制实现，而是让 TS legacy runtime 显式拒绝机器作用域 executionTarget。这样安全，但不是最终统一。

后续选择：

- 短期：明确桌面/自托管只走 Go controld 的 agent API，TS cloud fallback 只服务旧无目标模式；
- 中期：把 submitPrompt/turn lifecycle 的机器目标字段抽象为共享 contract；
- 长期：让云端 Temporal agent-worker 与 host-workspace executor 共用同一 target resolution、approval、event mirror 逻辑。

### 5. P4 云端常驻 Bot 未实现

当前 Bot 仍依赖本机 control plane 在线来接收/调度消息。即使工具或 Agent 在云端执行，关机后也不能继续接收新消息。

需要新增：持久 inbox/queue、cloud worker、短时凭据、reconcile、审批超时、usage/resource control、部署和 secret rotation。详细设计见 `cloud-bot-runtime.md`。

### 6. 机器身份仍不是独立证书体系

per-host loopback tunnel、OpenSSH host key、daemon service 名称和 secret 能防止常见串机，但 daemon 自身没有独立机器证书。若 SSH 配置本身被错误编辑，系统不会知道“这台机器应该是谁”。

后续可让 Host Service/machineId 注册时签发机器证书，daemon status 返回签名身份，tunnel probe 校验 machineId。

### 7. 审批超时和无人值守策略需产品化

Host/ACP 层有部分权限超时机制；control-plane 镜像审批仍需要明确策略：

- DM 审批超时时间；
- 超时后拒绝还是取消 turn；
- channel/定时任务是否允许低风险自动模式；
- 用户离线时的升级路径。

真实验收补充（2026-12-16 晚）：默认模式 `default` 下 Bot 的 write_file 会真实卡在 `approval_request pending` 并挂起回合——证明无人值守场景**必须**配置 `acceptEdits`/`bypassPermissions` 或实现审批镜像的用户响应链路。`acceptEdits` 已在真实云端验证可用（仅自动批准编辑，不放开 shell）。

### 7a. 云端连接稳定性是当前最大可用性风险（新，实测）

2026-12-16 晚间真实环境观察：

- 管理 SSH 连接反复抖动（`SSH command timed out after 15s`、`Connection timed out during banner exchange`），connector 重连退避周期达数分钟；同一时段手工 SSH 正常，疑似 islo proxy 或长连接复用问题。
- connector 重连时 `killMarkedOrphanTunnels` 先杀旧隧道，而新隧道尚未建立——kill-then-fail 窗口期内机器必然离线。
- controld 重启（dev 管道重建会触发）使在途 turn 全部 interrupted；语义诚实但可用性受损。
- host-service 控制隧道重连缓慢：失败后数分钟内反复 `connectedForMs: null` 的快速 close（5 秒周期），原因未完全定位（排除法：非 token、非 30s 超时；疑似握手在 mintJwt/上游建立前无日志地失败）。
- 建议：重连过程增加桥接层握手各阶段日志；隧道采用"先建后杀"重叠切换；controld 重启前尽量 drain 在途 turn；host-service 重连风暴增加 jitter/backoff 上限外的升级告警。

## P2 / 完整性与体验

### 8. 环境记忆的覆盖范围有限

本轮保存机器、项目、工作区。编辑器标签、终端布局、文件树展开、panel layout 仍主要依赖原有 workspace 机制，未建立跨机器统一 schema，也未真实验证迁移。

### 9. 多窗口一致性未验证

localStorage store 有上限且按组织隔离，但多窗口同时切换时的 storage event、late response 和 route race 未做 CDP adversarial test。

### 10. `selectIsloCloudMachine` 仍有兼容型 fallback

当 preferred machine 不存在时，云工作台派生逻辑会选择 connected/enabled 机器，以保证旧入口可用。全局 EnvironmentSwitcher 已改成 unavailable 表示，但 CloudWorkbench 旧路径是否可能让用户误以为仍是原机器，需要 UI 文案和真实验收确认。

### 11. workspace 删除/归档后的跨端清理不完整

memory 在导航时发现 archived 会删除；如果删除发生在其他机器或 CLI，离线 cache 可能保留一段时间。需要 host event invalidation 或 TTL/reconciliation。

### 12. Islo Gemini 未安装

只读探测显示远端有 Claude/Codex/OpenCode，缺 Gemini。UI 应只按真实 catalog 显示；不能把 Gemini 标成可用。Yanhuo Coder 的真实远端模型配置也未做付费推理验证。

## P3 / CLI 后续

### 13. Yanhuo CLI 尚未拆分

当前 `yanhuo-coder-acp` 的协议、模型循环和 sandbox 仍在 app 内。下一步应按 `unified-agent-runtime.md` 第 7 节抽 core，再做：

- `yanhuo chat`；
- `yanhuo run`；
- `yanhuo acp`；
- `yanhuo agents`；
- `yanhuo models`。

不要先写一个只支持本机 shell 的 CLI 再补远端；target resolution 应从第一天进入接口。

## 工程卫生 / 并行协作

### 14. 仓库存在大量并行未提交修改

`paradev-build` 有超过百个 tracked 文件变化，根仓库/Go 侧也有其他 Agent 的 Islo、usage、relay、OpenCode 改动。最终提交必须拆分并逐文件归因。

建议至少拆为：

1. Go control-plane execution target + host workspace runtime；
2. Go legacy SSH/tool hardening + tests；
3. desktop environment switcher/memory/host workspace visibility；
4. desktop Bot runtime controls/probe/tunnel；
5. shared types/store；
6. TS legacy runtime guard；
7. i18n catalogs；
8. docs。

### 15. Windows Git Bash 环境变量路径转换影响 real SSH tests

以 `/home/...` 开头的环境变量传给 Windows native `go.exe` 时可能被 MSYS 转成 Windows 路径。real SSH tests 需要明确文档化运行方式，或改成读取 flags/config 文件，避免错误把测试环境问题当成产品失败。

### 16. 临时验收目录仍保留

为了复查证据，以下临时目录尚未删除：

- `/tmp/yanhuo-dual-local-20261216154452/dual-acceptance`
- `/home/islo/yanhuo-dual-cloud-20261216154452/dual-acceptance`

它们只含测试 marker 和 git init 元数据。是否清理由用户决定；删除前不影响本轮结论。
