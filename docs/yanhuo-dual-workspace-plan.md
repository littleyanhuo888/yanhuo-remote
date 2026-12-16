# Yanhuo Remote 双工作区与 Bot 执行方案

2026-12-15 · 源码检查、本机配置核对和只读 SSH 复验

## 现场结论

桌面安装目录包含 app.asar、controld.exe、yanhuo-coder-acp.mjs、islo-acp.exe 和 Linux 版 Islo 桥。此次检查没有改变运行配置、部署服务或发起模型请求。源码分析没有逐项比对安装包内代码。

| 检查对象 | 观察 | 能得出的结论 |
| --- | --- | --- |
| Islo 开发机 | islo-dev 别名和 Bot 所用主机名均能 SSH 登录，远端存在 ~/.yanhuo-ide 和 /home/islo，SSH 配置提供代理 | 当前机器具备直接 SSH 条件。IDE 的 Islo 专用连接参数与 Go Bot 的 SSH 参数仍有差异，换机需复验 |
| Bot 目标 | 全局默认本机。三条覆盖配置为两条本机、一条 SSH。SSH 项指向另一台机器，启用了工具，模型供应商走 OpenAI 兼容协议 | 切到 Islo 工作台不会让这条 Bot 自动改绑 |
| 当前 SSH Bot | 两次尝试分别在握手期间超时、被对端关闭，未进入工作目录验证 | 当前直连未通，无法据此确定目标是否安装服务、密钥是否有效 |
| Bot 隧道 | 7 条主机记录均使用 4980。本机未发现该监听端口，Islo 远端回环地址 4980 拒绝连接 | 本次未见可用的默认隧道。端口相同会影响多机并发，本次没有证据表明发生了端口冲突 |
| 验证范围 | Desktop 11 项、Host Service ACP 30 项、Go Bot 7 项通过。首次从仓库根跑 Bun 缺 Electron 预加载，已按子包配置复跑 | 测试覆盖选择、状态记忆、适配器和模拟工具通道。真实消息到远端文件仍待端到端验证 |

[此前的安装版验收](islo-recheck-20261215-1905.md)记录了远程 Codex 和 Claude 读取两个项目文件并与 SSH 哈希相符。该证据属于此前构建的 IDE 聊天链路。

## 现有链路与代码入口

以下桌面与 Host 路径相对 paradev-build，Go 路径相对 yanhuo-remote-v2。

| 链路 | 代码与职责 |
| --- | --- |
| 导航 | 桌面 _dashboard/hooks/useDashboardNavigation 打开 /cloud。NavigationRail/components/AgentSwitcher 读取 defaultRuntime。BotRuntimeControls 单独写主机和目录，切至 SSH 时可能选列表第一台 |
| 工作区 | _dashboard/hooks/useIsloCloudMachines 只收 .islo，按组织和机器生成 hostUrl。cloudWorkbenchStore 保存一个继续目标和分项目偏好。useAccessibleWorkspaces 已支持特定主机查询，另有独立的托管云筛选 |
| 远端连接 | apps/desktop/src/main/lib/remote-ide-connector.ts 管理远端运行时和连接。packages/shared/src/yanhuo-store.ts 处理 Islo 代理。Go Bot 直连依赖系统 SSH 配置补足差异 |
| IDE 聊天 | packages/host-service/src/chat-v3/acpCatalogue.ts 登记入口，acpLaunch.ts 解析实际命令、环境、版本和 cwd。packages/chat-runtime/src/harness/acp/acpAdapter.ts 负责会话、增量、工具和审批 |
| 自研 Agent | apps/desktop/scripts/build-yanhuo-coder-acp.ts 用 Bun 打包 apps/yanhuo-coder-acp/src/index.ts。engine.ts 维护会话、调用 streamLlmStep、处理工具循环，sandbox.ts 负责工作区工具及权限 |
| Islo | cmd/islo-acp 与 internal/islo/bridge.go 经 Islo CLI 调用 factory agent-chats，按条件挂载工作区 MCP。另一路由 isloNativeAgents.ts 给原生 Codex、Claude 配置 Islo 推理，两种方式要分开诊断 |
| 频道 Bot | internal/control/agents.go → bot_llm.go → bot_runtime.go。本机负责模型请求和循环，工具优先走隧道 /v1/exec，服务探测失败时尝试 SSH。密码登录依赖隧道。Anthropic 协议分支提前返回，未进入此工具循环 |
| Bot 服务 | apps/desktop/src/lib/trpc/routers/yanhuo-ssh.ts 内嵌 Node 服务源码、部署和端口转发。yanhuo-cloud-bot.ts 即使 /v1/status 鉴权失败也可能返回 ok，界面会误判在线 |

## 建议实施顺序

### P0 先确保目标正确

1. 保存配置和运行前均解析目标。显式 SSH 主机失效、绑定缺失、目录不存在或无权限时停止，给出具体原因。删除远端命令中忽略 cd 失败的逻辑。工作区文件操作按远端真实根目录约束路径和符号链接。
2. 把连接测试放进实际执行工具的进程，按 Bot 的有效配置探测。分别显示 IDE 连接、SSH、服务鉴权、目录、模型工具支持。直连可用时允许无守护进程。禁止仅凭 healthz 或远程进程存在宣称可执行。
3. 本地转发端口按连接动态分配，远端可保留 4980。用主机 ID 映射连接，鉴权并核对目标身份。执行请求已发出后不自动重试写操作。旧配置保留原绑定，无法解析的记录提示重新选择。

### P1 让本机和云端各自恢复现场

1. 顶栏设置「本机 | 云端 ▾」。首期接入已验证的 Islo，其他 SSH 机器在具备 IDE 连接能力后列入。仅有 SSH 的机器可显示为仅支持 Bot。保留云端管理页作为连接、用量与新建入口。
2. 当前窗口独立持有目标。按账号、组织、机器保存最近项目、工作区、会话与面板布局。使用稳定 machineId，sshHostId 只用于连接，hostUrl 由当前连接取得。迁移已有云端记忆时验证归属。
3. 切换时先锁定目标，连接成功后只查该机器。恢复上次仍存在的工作区，否则展示该机项目列表。断线留在原目标，显示重连。切换不自动复制仓库、不终止旧任务、不自动发送消息。
4. 侧栏、搜索、新建、文件、Git、终端、聊天与用量共用目标。以组织、机器、工作区隔离缓存和订阅，拒绝过期请求回写。保留跨机器总览作为显式入口。不能直接把现有托管云筛选当成 Islo。

### P2 统一 Bot 与 IDE 的执行目标

新增「跟随当前工作区」「固定工作区」「固定本机」三种策略。已有 Bot 保留既有选择。跟随模式仅在有明确工作区上下文时可用。发起时把机器、工作区、会话、发起人和权限记录到任务，后续切换不改变在途任务。频道、定时任务和多端消息缺少上下文时要求固定目标或已绑定的线程。

优先让 controld 将任务投递给目标 Host Service，由 Host 校验工作区归属并解析真实 cwd，再复用 ACP 会话、审批、取消和事件流。Bot 保留身份、频道、提示词、模型偏好与消息回写。旧 SSH 工具通道供未安装 Host 的主机显式选用。模型来源、工具执行位置和任务调度位置分别展示。

若要求关掉电脑后 Bot 仍工作，另行部署常驻任务消费者和消息入口，持久化队列、幂等键、取消、权限、凭据与结果回传，并消除对桌面模型代理和隧道的依赖。现有远程命令服务单独不能满足这一目标。

## 上线验收

- 本机和云端创建同名测试项目，放不同内容的只读标记文件。分别通过 IDE、终端和 Bot 读取，比对独立 SSH 结果和任务记录中的机器、目录、执行通道。
- 本机 A → 云端 B → 本机 A，重启再切换。项目、标签和聊天恢复正确，快速切换时无旧列表回写，B 的在途任务仍留在 B。
- 模拟主机删除、目录失效、断网、服务鉴权失败、两机同端口和不支持工具的模型，确认无本机误执行、错误目录写入或假在线。
- 若建设常驻能力，关闭桌面和本机代理后从外部入口发起任务，验证回执、重试去重和重连补发。
