# 烟火 Remote 桌面端开发任务书 · Islo 云端开发

请在当前仓库直接实现、测试、打包，并用安装版做真实验收。先读根目录和涉及目录的 AGENTS.md、docs/islo-remote-project-handoff.md、docs/islo-remote-project-acceptance-20261213.md。历史报告是复测清单，以当前代码、运行包和实测为准。保留其他人的改动。

## 一、用户要看到什么

把左侧一级「子智能体」入口换成「云端开发」，默认进入 Islo。原角色管理保留在「设置 → 子智能体」，保留原数据、机器人、子任务、MCP、已有深链和本机项目。原一级入口只渲染了一次 SubagentsSettings，可以复用导航位置或让旧路由重定向。无需另起一个客户端。

点击后立即渲染上次的机器、项目、会话列表和最近额度快照，后台检查连接。只有一台已授权的在线机时直接进入。多台时记住上次选择。机器休眠时若唤醒可能计费且未获授权，显示「唤醒并连接」及费用提示。首次需要安装、登录或重新授权时提供明确动作。不得因浏览页面发付费提示、创建新云对话、换机或重复部署。重复点击复用同一连接。

- 左栏上方放机器切换、在线状态、区域和重连。下面显示项目与会话历史，按项目折叠，支持新建、恢复、搜索。左栏底部固定「账户与额度」，显示当前计费来源、套餐剩余或状态、重置时间、预付余额和刷新时间。点卡片直达现有用量页并预选当前项目。
- 中间顶部显示机器、实际目录、分支。首屏放 Codex、Claude Code 两个启动入口，各自显示安装、认证、是否可编辑及额度来源。点击后直接进入原生烟火聊天。输入框旁可切智能体、模型、思考强度和权限。只显示当前组合支持的选项，别给用户一排只有图标的空页签。输入过的草稿按项目保存。切换不兼容的模型时，提示新建会话，保留旧会话。
- 右栏复用远程文件树、编辑器、Git 差异和终端。工具调用结果能点开相应文件或 diff。窄窗口可折叠，不能挤掉停止按钮、输入框和额度。侧栏与项目页打开同一项目时复用对应工作区和聊天记录。
- 第一次无项目时直接浏览 /workspace，支持输入绝对路径、面包屑、刷新和最近目录。显式区分「仅打开文件夹」和「开始对话」。不要求空发消息。默认就地打开，显示「原目录」和远程路径，不新建 worktree。空仓库、非 Git 目录不得静默初始化、提交、上传或克隆。

## 二、先证明运行链路，再做界面

1. 2026-12-13 只读检查中，islo-dev 的 SSH shell 能找到 codex、claude、islo，两个适配器在 ~/.yanhuo-ide/node_modules/.bin/ 下可执行，未加入该 shell 的 PATH。这仅证明有程序。分别在实际 host-service 的用户、隔离 HOME、PATH 和项目 cwd 中探测版本、适配器、认证状态、模型配置及套餐来源。通过适配器受支持的方式启动，优先明确的远端可执行路径。不得复制 Windows 登录目录、打印令牌或通过改 HOME 暴露无关账号文件。
2. **主路径**为桌面渲染器 → 已授权的主机连接 → Islo 机器上的 host-service → 远端 codex-acp 或 claude-agent-acp → 所选项目。直接复用现有聊天 RPC、已有事件订阅和权限弹窗。ACP 用于智能体协议，SSH 用于主机连接。每个会话需要固定组织、机器、项目、工作区、规范路径、运行方式、智能体以及底层会话 ID。不要让全局选中的机器改变已运行任务的目标。
3. **Islo 托管对话**单列。机内 CLI 授权和 Islo 平台套餐可能不同。如果用户要使用 Islo 套餐，验证官方支持的托管调用和订阅选择，检查实际消耗来源。仓库现已有可选 Linux islo-acp、workspace_binding.go 和 workspace_mcp.go。核实构建产物、远端实际版本、配置、首轮绑定和恢复。托管对话若在另一台沙箱通过工具访问目录，标注「Islo 托管 · 工具连接」；无绑定则显示「独立对话，不能编辑本项目」。当前实现可能在首轮创建 sandbox share，任何新增外部分享必须先告知目录、文件读取/写入和执行权限、有效期并取得明确授权。优先无需共享的机内直连。不得把有 shell 执行能力的工具宣称为完全隔离。绑定失效时停止写入、提示重新确认并撤销过期分享。
4. **烟火自有模型**保留为用户主动选择的第三种方式。不得在 Islo 不可用时静默替换为 Yanhuo Coder、其他供应商或独立 Claude 账号。每次发送前可见「文件所在机器、智能体运行位置、模型、计费来源」。无法核实来源时标记「待确认」，禁止误标或静默改用付费渠道。
5. 先交一张真实能力表，按 Codex 机内、Claude Code 机内、Islo 托管、Yanhuo Coder 分行填入运行位置、认证、模型发现、流式、恢复、文件能力、计费来源与证据。某路径缺少官方能力时说明缺口，继续完成其余可行路径。

## 三、流式与会话

按 ACP 能力协商实现 initialize、按需认证、session/new、受支持的 session/load、session/prompt、session/update、session/cancel。按适配器返回的配置选项选择模型和推理强度，禁止硬编码型号。已有消息按会话、轮次、事件顺序去重合并。区分正文增量、工具调用与进度、权限请求、文件改动、终端结果、错误及结束原因。不能泄露隐私推理。支持取消、追问、切页保持任务、重新进入读取进度。重连先恢复快照，再补事件，不能自动重发上次 prompt。断开不等于取消。旧会话只读时明确提示。

检查 Go bridge.go 的轮询和末尾 chunk。若上游仅返回完成稿，显示「等待结果」和真实进度。禁止切字动画伪造流式。机内流式验收需记录首个真实增量、后续增量、完成的相对时间。若会话列表只能列出烟火管理的会话，明确标注范围，不宣称已同步所有 CLI 历史。

## 四、额度与用量

- 在同一个账户服务中复用官方授权，按组织、租户和订阅区分缓存。GET /subscriptions 提供订阅状态、耗尽及重置相关数据，核对实际 window_snapshot 字段、单位和时间戳后才渲染剩余百分比。GET /credits/balance 是租户预付余额，按币种和最小货币单位转换。用真实返回确定是否有周限额、短周期、重置和套餐名称。缺失就显示「服务未提供」，保留上次成功值和过期标记。零余额、未知、已耗尽含义不同。不得把共享余额重复算到每个模型或用 token 推算套餐余量。
- 左栏展示当前付费主体。机内独立订阅、Islo 托管和烟火供应商用各自数据。没有可信关联时单列「Islo 账户概览」。进入页面、手动刷新和轮次结束时合并刷新请求，限制频率，离线使用标注时间的缓存。切换账号或团队立即隔离旧值。
- 扩展现有「设置 → 用量」的项目详情，增加「当前项目」筛选、设备、运行方式、智能体、模型、时间范围和会话下钻。显示输入、输出、缓存读写、请求数、会话数、实际费用及覆盖率。用量不可得时显示未知；部分数据只合计已报告轮次并显示覆盖范围。缓存字段是否包含在输入中按上游定义处理。官方实扣、价格表估算、订阅内含、计算资源消耗分开列出，币种不同不直接合计。
- 复用现有历史采集。记录 orgId、hostId、projectId、workspaceId、sessionId、turnId、供应商请求 ID、运行方式、模型、时间、来源和单位。按稳定请求 ID 或明确的轮次及子请求 ID 幂等写入。累计快照取差量；重连、补发、终态更新不能重复记账；失败或取消已计费用量不丢失。不能把请求数等同于对话轮数。账户总余额差不归给某一项目。没有可信映射的历史记「未归属」，离线和跨设备合并不能重复计数。不存正文或凭据。

## 五、代码入口及兼容性

- paradev-build/apps/desktop/src/renderer/routes/_authenticated 下的 _dashboard/subagents/page.tsx、settings/subagents、components/RemoteIdeConnectorSync、_dashboard/components/OpenRemoteFolderDialog、DashboardNewWorkspaceModal、工作区 ChatSession 和 ModelPicker、settings/usage 下的 UsageView、UsageHistorySection、UsageProjectBars。
- apps/desktop/src/main/lib 下的 remote-ide-connector.ts、remote-ide-runtime.ts、remote-model-proxy.ts。统一项目页和聊天页的模型发现、权限及首选项。复测鼠标点远程文件夹自动关闭、SSH 和旧主机同名重复。旧脚本与新版机器 ID 不同，靠已验证关联迁移并保留原会话，不按名称强行合并。
- paradev-build/packages/host-service/src 下的 chat-v3/acpLaunch.ts、acpCatalogue.ts、isloDesktop.ts、model-catalog/catalog.ts、trpc/router/usage。必要时扩展 yanhuo-remote-v2/internal/islo 中的 bridge.go、desktop.go、mapping.go、workspace_binding.go、workspace_mcp.go。接口增量兼容，数据库迁移保留旧数据。
- 只用完整桌面 IDE 源码和允许的 install-original-ui-localmode.ps1 安装。禁止用 v2/web 覆盖。遵守仓库工具链，补齐所有语言并运行 bun run check:i18n、相关类型检查、单测、集成测试。禁止 git commit、push。不得中断用户正在生成的任务。真实请求可能扣费须先交代范围并获准。

## 六、验收与交付

1. 在安装版鼠标点击「云端开发」直达在线机器，切回本机再进入，重启桌面复测。确认无重复连接、误唤醒、额外会话和扣费。原子智能体设置、原有项目和普通 SSH 正常。
2. 独立 SSH 在两个测试项目分别生成不同随机串，提示词不能包含答案。Codex 和 Claude Code 分别在指定项目读取、生成小脚本并运行，独立 SSH 核对输出、真实路径、差异和另一目录无误写。只动授权测试文件。明确记录走了哪个适配器、哪个模型、哪种授权。Islo 套餐路径必须另证。不能用另一条路径的成功代替。
3. 给出真实增量时间线、工具卡片、会话追问、取消、断网恢复、模型切换与权限拒绝证据。验证会话切换不串内容、重连不重复执行。机器重建或 cwd 不一致必须提醒重绑。
4. 对比左栏和官方同一来源、同一周期返回的数据。验证真实零值、缺值、额度耗尽、重置、离线和切换账号。用量页按 A、B 项目分别核对真实请求并回放重复事件，验证去重。不得为了验收耗尽账号额度，边界用模拟数据测试并标注。
5. 提交改动清单、安装版路径与版本、用户操作路径、脱敏截图、测试命令与结果、未通过项。能列模型、能 SSH、能手动改文件均不能单独判定通过。

## 官方参考

- [ACP 会话与能力协商](https://agentclientprotocol.com/protocol/v1/session-setup)
- [ACP 流式更新与工具事件](https://agentclientprotocol.com/protocol/v1/prompt-turn)
- [Islo 订阅列表](https://docs.islo.dev/api-reference/subscriptions/list-provider-subscriptions)
- [Islo 预付余额](https://docs.islo.dev/api-reference/credits/get-credit-balance)
