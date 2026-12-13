# 烟火 Remote 桌面端 · 从项目页打开 Islo 远程目录并选择模型

请直接在当前仓库完成开发、打包和安装版实测。先读根目录及子目录 AGENTS.md，保留已有改动。用户需要的是在桌面 IDE 选择远程目录后，自由选择可用智能体和模型，在所选目录里实际开发。

## 已有环境与问题

- Windows OpenSSH 别名 `islo-dev` 已配置，烟火 SSH 列表里叫「Islo 开发机」。另有同名已注册开发主机，两者的功能不同。用稳定标识关联，不能按显示名猜测。
- 先检查连接状态。已在线就复用。离线时核对已登录的桌面团队、SSH 目标和远端服务，按需使用根目录 `Connect-Islo.cmd`。现有示例项目「Islo · yanhuo-demo」，工作区「Islo 开发测试」，路径 `/workspace/yanhuo-demo`。之前已在安装版编辑、保存并通过独立 SSH 读取和运行 `hello.js`，尚未验证智能体开发。
- `paradev-build/packages/cli/scripts/islo-host.ts` 在远端启用独立 HOME、随机 AUTH_TOKEN 和指向回环无服务端口的 SUPERSET_API_URL，仅配置了工作区服务。不要假定它拥有本机模型环境或烟火账号。保留 SSH 严格主机校验和隧道凭据隔离。
- `NewWorkspaceScreen.tsx` 中普通 SSH 选择状态 selectedSshHost 会禁用输入框。注册主机走 launchHostUrl、useAgentChoices、useLaunchModels。先分别复现两条路径，记录实际首个失败点，区分目录发现、模型列表、适配器启动、鉴权和首轮请求。
- `paradev-build/packages/host-service/src/chat-v3/isloDesktop.ts` 依赖 YANHUO_ISLO_ACP_BIN 和当前主机的配置。现有 Windows 桥由桌面 host-service-coordinator 注入。检查 `acpLaunch.ts` 和 `model-catalog/catalog.ts`，区分真实可用与静态回退。详见 `docs/islo-desktop.md`。
- `yanhuo-remote-v2/cmd/hostd/islo_acp.go` 现有对话忽略 ACP cwd。新 Islo 对话可能分配另一台沙箱。模型能回复并不证明它能读写当前工作区。

## 交互与实现顺序

1. 在左侧「项目」的加号菜单和项目页增加「打开远程文件夹」。复用 AddProjectMenuItems、NewWorkspaceScreen、EnvironmentPickerPill、ProjectPickerPill 和 ModelPicker。已有项目支持「在其他设备打开」，原项目保持原样。统一展示本机、已注册主机和可接入的 SSH 主机。已关联的 SSH 别名只显示一行。显示在线、需连接、需安装、不可用原因和重试。普通 SSH 必须先完成主机接入并切换到真实 hostId，不能仅解禁输入框。
2. 先选设备，再通过目标主机接口浏览真实目录。支持路径输入、上一级、刷新、最近目录。Islo 默认打开 /workspace，可选其他有权访问的路径。预览完整设备、路径和打开方式。默认打开原目录，不自动创建 worktree、克隆或同步本机项目。按组织、主机、规范路径去重，复用已有项目和工作区。现有 project.create 的 importLocal 和 workspaces.create 的 checkout=local 可作为入口。非 Git 或空仓库要明确提示限制，不得静默初始化或产生初始提交。
3. 在项目页和工作区新聊天框都提供智能体、模型两个选择项。把「文件所在设备」「智能体运行位置」「模型供应商」分开。默认推荐能操作该目录的组合。显示运行位置、是否可编辑、缺失依赖、登录或权限问题。切换设备时取消旧查询，防止过期结果覆盖。选择按组织、设备、项目记忆。旧会话保留原绑定，切换需要新会话时明确提示。仅打开文件夹也应可用。
4. 先打通一个真实可编辑组合。优先检查 Islo 是否有受支持的方式把 Codex 或 Claude Code 绑定到当前沙箱和指定目录，核对实际机器身份与路径。若无此能力，保留 Islo 云聊并标为「独立沙箱」，继续实现可编辑路径。可选用目标机上有独立授权的原生智能体，或在本机运行支持工具调用的模型，将文件、搜索、补丁和终端工具明确绑定到已授权的远端 workspaceId。禁止让仅支持本地文件工具的 CLI 在 Windows 同名目录误操作。不得自动传输本机项目、登录态、私钥、整份环境变量或 API 密钥到远端。使用模型处理文件内容时遵循用户授权，限制路径和符号链接越界。凭据缺失要给出可操作的登录入口。不要把其他供应商冒充 Islo 模型。
5. Islo 需显示账号实际返回的 Codex、Claude Code 运行环境和可用模型。目录有条目与实际可启动要分开。智能体命令中的用量、余额、会话统计注明来源、缺失状态，不能重复计费或把缺失显示为零。远程会话支持取消、恢复、错误反馈。先交付首个可用闭环，再将现有 SSH 连接器的启动、状态、重连、断开纳入桌面生命周期，无需用户手工运行脚本。避免重复进程和跨团队误连。

## 必须提供的验收证据

- 在安装版从「项目 → 打开远程文件夹」开始操作，不手工写数据库。用两个不同目录验证切换、复用、断线重连与桌面重启。只用独立测试目录，保留用户原有文件。
- 从项目页选择真实模型，收到首轮和追问回复。对 Islo Codex、Claude Code 分别记录实际模型、鉴权、可用性、是否同机及失败原因。若真实请求会产生新费用，先说明范围并取得授权。
- 独立 SSH 在测试目录创建一个含随机串的临时文件，不把随机串写入提示词。由桌面聊天里的模型自行读取它并生成能输出该串的脚本，调用远端终端运行。再通过独立 SSH 核对真实路径、内容、输出和工作区变更。核实另一个目录与 Windows 本地未被误写。人工编辑、模型口头声称成功、只列出模型都不能代替此项。
- 回归普通本机项目、普通 SSH 连接、原有 Islo 云聊、不可用模型提示、切换设备、重连和用量显示。交付安装版截图、脱敏结果、改动清单和明确未通过项。没有可编辑的模型时必须标为未完成。

## 工程边界

桌面端唯一源码为 `paradev-build/apps/desktop`。禁止将 v2/web 或其衍生物覆盖桌面端。安装仅使用 `yanhuo-remote-v2/scripts/install-original-ui-localmode.ps1`，遵守运行中任务保护。新增界面文案补齐全部 SUPPORTED_LOCALES 并执行 `bun run check:i18n`。运行相关类型检查、单测和集成测试。Windows Go 使用 `C:\Go\bin\go.exe`。不提交、不推送。旧授权只涉及既有主机运行包，新增外传或敏感配置另行确认。
