# 权限设计（真实实现）

> 本文描述 `packages/permissions/src/`（service、classify、paths、types）与 core 权限管线。对应测试：`tests/unit/permissions.test.ts`（4 个用例通过）+ `tests/integration/runtime.test.ts` 的 hook 介入用例。快照 2026-12-18。

## 1. 四种模式与十种动作

`PermissionMode`：`plan` / `default` / `acceptEdits` / `bypassPermissions`——模式名与旧桌面端 harness 的 `fullAccessModeId: "bypassPermissions"` 完全一致（见 acp-compatibility.md），这是刻意的迁移兼容。

`PermissionAction`：`read`/`write`/`edit`/`delete`/`command`/`network`/`outside_workspace`/`sensitive`/`subagent`/`ask_user`。工具到动作的映射在 `classify.ts`：只读工具族（read_file/list/glob/grep/git_inspect）→ `read`；run_command → `command`；write_file → `write`；edit_file → `edit`；apply_patch → `edit` 或（含删除文件时）`delete`；网络类工具名模式 → `network`；subagent 类 → `subagent`；兜底 → `sensitive`（未知工具默认按敏感处理，fail-closed）。`refineBuiltinAction`（service.ts 第 90-97 行）对 edit_file/apply_patch 做精化。**MCP 工具（`mcp__*`）当前落入 sensitive 兜底**——每次都询问，无只读识别；这是安全但繁琐的默认，是否引入 MCP annotations 驱动的分类未评审（remaining-issues.md 1.2）。

## 2. 模式评估矩阵（evaluateMode，第 156-215 行真实逻辑）

| 场景 | plan | default | acceptEdits | bypassPermissions |
|---|---|---|---|---|
| workspace 内 read | allow | allow | allow | allow |
| workspace 外/敏感 read | ask | ask | ask | allow |
| workspace 内 write/edit | **deny** | ask | **allow**（有路径时） | allow |
| workspace 外或敏感 write/edit | **deny** | ask | ask | allow |
| delete | **deny** | ask（总是） | ask（总是） | allow |
| command | **deny** | ask | ask | allow |
| network/subagent | **deny** | ask | ask | allow |
| ask_user | allow | allow | allow | allow |

要点：plan 模式对一切非 read 动作是 **deny 而非 ask**——计划模式下模型根本没有"请求破例"的通道；`bypassPermissions` 全放行但 reason 文本对敏感目标会记录 "allowed by bypassPermissions despite sensitive target"，留审计痕迹。测试 `plan mode denies writes and allows workspace reads`、`acceptEdits auto-approves workspace edits but still asks for commands` 覆盖两行关键行为。

## 3. Workspace 与敏感判定（paths.ts）

`assessWorkspacePath(cwd, path)` 输出 canonicalPath + insideWorkspace + sensitive + sensitiveReason。敏感规则：

- `.env*`（但 `.env.example/.env.sample/.env.template` 例外）；
- 精确文件名：id_rsa、credentials、kubeconfig 等；
- 扩展名：`.pem/.key/.p12/.pfx` 等；
- 路径段：`.ssh/.gnupg/.aws/.kube/.docker` 出现在任何一级都算；
- 含 credential 类词的正则兜底。

敏感判定与 workspace 判定**相互独立**：workspace 内的 `.env` 依然是敏感目标，workspace 外的普通文件依然算 outside。两者叠加进 reason 文本。

## 4. Session grant：一次批准、本会话复用

用户选择 scope 为 `session` 的批准后，grant 存入 per-session map（进程内存，不落盘——重启会话需重新批准，这是刻意的）：

- **路径 grant**：key 为 canonicalPath（Windows 小写归一）。目录 grant 对其子树生效（`pathWithin` 前缀），文件 grant 只精确匹配同一文件——测试 `session file grants apply only to the approved file`；
- **命令 grant**：key 为归一化命令全文（trim + 空白折叠 + Windows 小写）。匹配规则：`candidate.startsWith(prefix)` 且**prefix 后第一字符必须是空白或结尾**——批准 `npm test` 后 `npm test -- --watch` 可复用，但 `npm testify` 不行；
- **shell 控制字符熔断**：候选命令或已授权前缀含 `[;&|`<>\r\n]` 任一字符时前缀匹配**整体禁用**，必须逐条批准——防止 `npm test && curl evil` 借用 `npm test` 的授权。测试 `shell control characters prevent command prefix grant reuse` 覆盖；
- 多路径操作（apply_patch 多文件）**不建立 grant**（`assessments.length === 1` 才建），避免一次批准隐式覆盖一大片；
- grant 可按 action/toolName 过滤清除（`clearGrants`）。

## 5. 审批交互的结果矩阵

decide() 的完整 decisionSource 枚举（全部真实）：

| decisionSource | 含义 | allowed |
|---|---|---|
| `mode` + automatic | 模式自动放行 | true |
| `mode` | 模式拒绝（plan 的 deny） | false |
| `session_grant` | 命中已有 grant | true |
| `callback_missing` | 需要 ask 但宿主没注册回调 → **拒绝**（fail-closed） | false |
| `timeout` | 审批超时（默认 **10 分钟**） | false |
| `cancelled` | turn 取消/用户取消 | false |
| `callback_error` | 回调抛异常 → 拒绝 | false |
| `callback_invalid` | 回调返回非法结构（allowed 非 boolean 或 scope 非法）→ 拒绝 | false |
| `user` | 用户真实选择 | 按选择 |

所有拒绝路径都是 fail-closed：宿主 UI 崩溃、断连、超时、返回垃圾——结果都是拒绝执行，而不是放行。core 侧每次 decide 都 emit `permission.requested`/`permission.resolved` 并落盘 `permission` 事件（含 decision 全文），自动批准同样留痕。

## 6. 边界声明：应用层防护，不是 OS sandbox（重要）

`decide()` 返回的 metadata 里有一行自标注：`applicationLayerOnly: true`。含义必须说清：

- 权限系统约束的是**agent 通过工具能做什么**，不是**进程能做什么**；
- `run_command` 执行的命令一旦获批，就在宿主用户的完整权限下运行——命令本身可以读任何文件、访问网络、修改系统；
- workspace 边界靠 realpath 校验实现，对恶意构造的命令行（`cat ../.ssh/id_rsa`）只能在审批 UI 展示时让用户看见——`cat` 批准的 command grant 也阻止不了参数变化（命令 grant 是前缀匹配且包含参数，所以实际比听起来严格，但 `bash`/`powershell` 这类解释器命令一旦被批准等同于放行一切）；
- 真正的 OS 级隔离（沙箱、seccomp、容器）在调研文档中被列为未来方向，**当前实现状态：不存在**。见 remaining-issues.md。

## 7. Hooks 与权限的关系

`PreToolUse` hook 在权限评估**之前**执行（core 第 704-705 行）：hook deny 直接阻止，不进入审批。测试 `configured PreToolUse hooks can deny a write even in bypassPermissions mode` 验证了关键性质——**hooks 比 bypassPermissions 更强**：即使模式全放行，项目/用户配置的 hook 仍可否决。这是给组织级安全策略留的口子，也是 hook 系统 fail-closed 设计（hook 超时/异常按 deny 处理）的原因。

## 8. 验证状态

模式矩阵、grant 匹配、shell 熔断均有单元测试；bypass+hook 交互有集成测试。真实桌面端审批 UI 的对接（ACP `session/request_permission` 反向请求）在 `apps/acp/src/server.ts` 已实现并经模拟 ACP client 验证（见 acp-compatibility.md），但**未与真实桌面端联调**。
