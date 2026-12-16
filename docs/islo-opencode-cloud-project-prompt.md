# 开发任务｜烟火桌面端的云端项目与 OpenCode

请在当前仓库直接实现、测试、构建并验收以下两个需求。先解决项目创建和目录绑定，再接入第三个智能体。先读根目录、paradev-build 和 apps/desktop 的 AGENTS.md，以及 docs/islo-recheck-20261215-1905.md。检查其他人正在修改的文件并保留现有改动。不要只输出设计方案。

## 用户要完成的操作

在「云端开发」选择 Islo 开发机，点击「新建云端项目」，填写「烟火测试站」和父目录 /workspace，看到完整目标路径。创建后直接在这个目录开发，左栏显示指定名称。也可以直接对已连接的智能体说「在云端新建项目烟火测试站，打开它并写一个首页」。两种入口共用同一个创建流程。重开桌面端后项目、目录、文件和会话仍对应同一台机器。

主入口变成 Codex / Claude Code / OpenCode。OpenCode 使用 Islo 推理网关，优先支持 Gemini 4 Carbon 和 Grok 4.7，不套用 Codex 或 Claude Code。将旧 Islo 托管桥移到「更多」供旧会话和明确选择时使用。保留 Islo 主机、套餐、历史、计费和 SSH 接入。

## 一、先复现并修复项目创建

以下路径相对于 paradev-build。记录一次失败流程的入口、实际 RPC、主机 ID、projectId、workspaceId、repoPath、worktreePath、实际 cwd 和错误阶段。不要输出令牌或用户对话。区分随机会话目录、工作树分支、沙箱机器名和项目名。不能只改 UI 名字。下列是已发现的代码线索，实际故障仍需复现。

- apps/desktop/src/renderer/routes/_authenticated/_dashboard/cloud/components/CloudWorkbench/CloudWorkbench.tsx 的 openRemoteFolder 进入已有目录导入流程。openNewChat 已有创建项目工作区及复用逻辑。
- 同一 _dashboard 下的 components/OpenRemoteFolderDialog/OpenRemoteFolderDialog.tsx 使用 findByPath、setup、importLocal 和 preserveEmpty。打开并创建工作区会再进入普通工作区表单。
- apps/desktop/src/renderer/stores/workspace-creates/useWorkspaceCreates.ts 中 projectId 为空时进入 workspaces.createSession。packages/host-service/src/trpc/router/workspace-creation/procedures/create-session.ts 在名字缺失或清理后为空时会使用随机名称和 ID 后缀，记录的 projectId 为空。这是临时会话行为，保留其原用途。
- packages/host-service/src/trpc/router/project 下 project.ts、handlers.ts、utils/resolve-repo.ts 已有 project.create、empty 和 importLocal。dirNameForEmpty 仅保留部分 ASCII 字符，纯中文会失败。initEmptyRepo 会创建初始提交，不可直接拿来实现免提交的新建流程。

具体要求

1. 将「新建云端项目」「打开已有目录」「临时会话」分开。项目选择框旁显式显示新建入口，零项目时也能用。输入项目名、可编辑目录名、远程父目录，预览最终绝对路径。默认 /workspace，先检查当前机器可写性。支持中文、空格、短横线。不得自动改成随机名、静默改路径或落到 Windows 本地。
2. 在用户选定的远端 host-service 完成创建。复用现有项目注册与事件机制，必要时增加独立的无提交创建模式。项目名和实际目录在可行时一致。新建空项目不依赖 Git 用户身份、GitHub、远程仓库、已有提交或工作树。允许空 Git 仓库直接进入原目录开发，不自动 commit、push。已有非 Git 目录未经用户同意不得初始化，已有 Git 目录不得覆盖或重置。
3. 服务端验证组织、机器、父路径权限、真实规范路径和单层目录名。拒绝路径穿越、符号链接越界、文件占位、不可写位置。原子创建，不覆盖已有目录。重名时提供打开已有项目或修改目录名。按请求 ID 幂等，双击、超时重试和断线恢复不会产生重复项目。失败只清理本次创建且确认仍为空的目录，保留任何用户文件。注册成功而工作区失败时能重试绑定。
4. 创建成功后使用真实 projectId，在同一台远端创建或复用 checkout 为 local 的原目录工作区。这里 local 指所选主机上的项目目录。显式传入用户名称，禁止走 projectId 为空的 createSession。等待后端确认可用再进入会话，刷新左栏、项目列表、最近记录、文件树、用量和当前选择。文件树、终端 pwd、工具工作目录、ACP session cwd 与实际项目根目录必须一致。切机器或项目时防止旧请求覆盖当前选择。
5. 必须支持智能体代建。检查现有 agent tools、MCP 与权限体系，提供受限的创建并打开项目操作，供三种智能体调用。通过可信会话上下文确定组织与主机，不能信任模型传入的任意 host、绝对路径或凭据。显式用户指令且目标明确时直接执行，缺名称、目标不明或有冲突才询问。仅用自然语言建议用户执行 mkdir 或只创建文件夹不算完成。
6. 工具结果返回名称、真实路径、项目和工作区 ID、打开动作及失败阶段。原会话不得偷偷换 cwd。若底层不能安全切换，在新工作区新建目标会话，交接用户明确要求的后续任务，确认工具实际在新目录运行，防止重复提交首条任务。旧会话保留。为已有随机目录提供「转为正式项目」或「导入现有目录」，默认原地注册，保留文件和历史，无需删除重建。

## 二、用 OpenCode 接入 Islo 多模型

远端已只读确认 /usr/local/bin/opencode 为 1.19.6，opencode acp --help 可用。packages/host-service/src/chat-v3/acpCatalogue.ts 已有 opencode-acp。先在真实 host-service 的隔离 HOME 和 PATH 下确认启动、initialize、session/new、模型选择及一次工具调用。命令存在不等于协议已通过。

1. 扩展 CloudWorkbench 的 LaunchPresetId、launchAgents、模型加载、按钮、恢复和项目记忆。搜索所有只列举 codex、claude、islo 的条件。新增专用于 Islo 的 OpenCode 配置，复用已有 OpenCode ACP 和 chat-v3。不要污染本机或普通远程 OpenCode。旧 islo 会话按原适配器恢复，不能重映射为 OpenCode。
2. 实际已验证的网关为 https://gateway.islo.dev/inference/openai/v1/chat/completions。用 OpenAI 兼容的 Chat Completions 接入，避免重复拼接路径。保留完整模型 ID，包括 databricks/gemini-4-carbon 和 xai/grok-4.7。仅使用远端已有 Islo 授权，密钥只在受控的远端凭据加载流程使用，不写入项目、日志、渲染器或聊天上下文，不向普通工具子进程额外注入密钥。防止项目配置改写网关或载入未授权插件。禁止静默回退其他模型、个人账号或第三方付费渠道。
3. 复用 isloApi.ts、isloNativeAgents.ts 与已有缓存，从 GET /inference/models 按 enabled、client_apis 和实际能力筛选。不能直接复用只匹配 openai/ 和 /claude- 的过滤器。相同模型不同来源要区分，精确保留选定模型，禁用不支持的思考强度和运行模式。不得将能返回文本直接标为可开发。
4. 上次仅直连测试了非流式文本，两个模型均 HTTP 200。Grok 返回字符串，Gemini 返回含 text 和 thoughtSignature 的内容数组。优先验证现有 OpenCode provider 是否正确处理。必要时在远端适配内容块、流式增量、工具参数拼接、工具结果和后续回合。协议要求的签名按原格式传回，不显示、不记录。先验证工具调用和流式兼容性再开放。若仅支持文本，明确标为仅聊天。不得以隐藏错误或切换供应商伪造成功。
5. 在发送前显示文件主机、运行主机、底层智能体、完整模型、计费来源。保留审批、停止、恢复、工具进度、文件差异、错误及重试。模型按组织、机器、项目和智能体记忆。设置用量中正确归属 OpenCode、模型、项目、会话、输入输出、缓存和请求数。一次对话可能产生多次推理，分开统计并去重。继续从 /tenants/subscription/usage 刷新套餐。直接网关请求已成功，但 Gemini 和 Grok 的 Paid by Plan 尚未核实，不能提前承诺。

## 三、验收条件

- 先写回归测试。覆盖中文、空格、重名、权限不足、越界、空仓库、并发重试、已有目录、跨项目切换、旧随机目录恢复、断线及重启。验证无项目时也可创建。保留普通临时会话的命名逻辑。
- 在授权的隔离测试区用安装版手动创建 A，另通过智能体自然语言创建 B。项目名由测试明确指定，包含中文及空格。独立 SSH 验证路径、文件、工作区关联和重启后可用性。两个项目各放不同随机串，提示词不得包含答案。用 Gemini 和 Grok 分别读取、创建一个新测试文件并验证结果，检查没有串目录。禁止改现有业务项目。
- 真实计费调用需用户授权，说明预计轮数和工具可能产生的额外推理。上次两条测试授权已用完。先完成不耗费推理的开发、测试和连接验证。不以单独 curl、CLI 或模型列表冒充安装版 ACP 验收。记录实际模型、工具结果、首个文本增量、完成状态、项目用量前后差异及官网 Paid by，缺证据标待核实。
- 只用 paradev-build/apps/desktop 构建完整 IDE，严禁使用手机 web 包替代。Go 使用 C:/Go/bin/go.exe。补齐所有 SUPPORTED_LOCALES 并运行 bun run check:i18n、相关类型检查和测试。安装只用 yanhuo-remote-v2/scripts/install-original-ui-localmode.ps1。更新会打断正在运行的任务时先确认。没有授权不要向外部机器上传本地项目、凭据或新增运行包。
- 交付修改清单、复现根因、安装版本、实际操作证据、失败项和未验证项。不要提交或推送 Git。不要将单测成功等同于实际验收。
