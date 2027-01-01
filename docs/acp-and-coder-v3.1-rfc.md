# ACP 通用化与 yanhuo-coder v0.3.x 契约 RFC（v3.1）

状态：Wave 0 合约基线。实现期间若发现事实偏差可修订，但不得降低验收标准。  
日期：2027-01-01  
范围：`yanhuo-desktop/`、`yanhuo-coder/`、`yanhuo-remote-v2/`、根 `tools/e2e-v3/`。  
`paradev-build/` 只读备份，绝不修改。

## 0. 红线与验收不变量

1. 不触碰 `%LOCALAPPDATA%\Programs\YanhuoRemote`；不安装、不覆盖、不“临时验证”生产目录。
2. 不修改 `paradev-build/`；不执行 `git commit`、`git push`、`git reset --hard`、创建/切换分支或 git config 修改。
3. 所有模型流量使用本地确定性 Mock HTTP/SSE Model Server 与 Fake ACP CLI；禁止真实付费 LLM API。真实模型验收继续保持显式 `--yes` 锁定。
4. 桌面 / host-service / 控制面 tRPC 仅 additive 扩展；新客户端必须识别旧 host 缺失 procedure 并优雅降级。
5. `yanhuo-desktop` 新增用户可见文案必须 Lingui 化，补齐全部 18 个 `SUPPORTED_LOCALES`：`en, ja, zh-CN, fr, ko, zh-TW, es, de, pt-BR, it, ru, tr, pl, nl, id, cs, vi, uk`，并通过 `bun run check:i18n`。
6. 若修改 `yanhuo-remote-v2` 的 tRPC 路由，必须通过 `node tools/check-desktop-trpc.mjs`，缺失项不得净增加。当前基线：`tools/desktop-trpc-missing.json` 163 项。
7. Windows 下 Go 使用 `/c/Go/bin/go.exe`，显式 `GOTOOLCHAIN=go1.27.5` 与 `GOSUMDB=sum.golang.org`。
8. 严禁新增 `test.skip` / `it.skip` / `t.Skip`；严禁注水测试；不得把 Mock 或未执行步骤汇报为实机验证。
9. 子智能体必须先读本文件，且只改自身独占写权限内的文件。

## 1. Wave 0 审计事实（锁定前快照）

### 1.1 桌面 host-service / harness 分裂

- `host_agent_configs`（`yanhuo-desktop/packages/host-service/src/db/schema.ts`）当前字段：`id, presetId, iconId, label, command, argsJson, promptTransport, promptArgsJson, resumeArgsJson, forkArgsJson, envJson, displayOrder, createdAt, updatedAt`。无 ACP 专用列。最新 drizzle 迁移为 `0038_mobile_devices`。
- `installedChatAgents`（`installed-chat-agents.ts`）对 Claude/Codex **仍返回** `claude-code` / `codex`；其余 preset 走 `acpHarnessForPreset`。
- `chatLaunchTarget`（`agents.ts`）新建 chat 已走 `acpHarnessForPreset`，即 `claude-acp` / `codex-acp`。
- `mount.ts` 仍注册旧 adapter：`claude-code` → `createClaudeAdapter`，`codex` → `CodexAdapter`，同时 `acpHarnessEntries` 注册 8 个内置 ACP harness。
- `packages/chat/src/core/harness/harness.ts` 已把 `claude-code` / `codex` 标为 **display-only legacy**（`LEGACY_PRESET_BY_HARNESS`）。
- `resolveAcpLaunch` / `acpHarnessFactory` 只接受 `ACP_HARNESSES` 静态表；未知 harness 抛 `Unsupported ACP harness` 或返回 `null`。
- `LiveSessionRegistry.supports` 是 `Map.has`。自定义 harness 必须让 `mount.ts` 返回的 registry 对 `custom-acp:<configId>` 动态 `has`/`get`，无需改 chat-runtime registry 类型。
- 自定义终端 Agent 仅当 command 可解析为 `claude`/`codex`/`vibe` 时才能 chat（`resolveAgentLaunchPresetId`）。任意第三方 ACP CLI 当前不能作为 chat harness。
- 现有探针只有 `agents.yanhuoCoderEngineProbe`；没有通用 `agents.probeAcpAgent`。
- `agentLogin.ts` 目前只有 claude/codex/opencode/vibe；gemini 与 pi 缺少登录提示。
- 桌面 `AcpAdapter` 已在 `promptCapabilities.image === true` 时发送 `{ type: "image", mimeType, data }`。

### 1.2 控制面与手机网页

- `controld` 经 `/hosts/{hostId}/trpc/*` 隧道转发 host procedure，因此新增 host procedure 不必写入 `dispatchTRPC`；但 Bot/接管路径把 harness 硬编码为 8 个内置值。
- `hostHarnessForPreset("claude")` 仍返回 `claude-code`（`host_session_takeover.go` + `TestLevel5HostHarnessForPreset`）。
- `hostHarnessPresetID` 对未知 harness 做 `TrimSuffix("-acp")`，无法解析 `custom-acp:<uuid>`。
- `selectHostWorkspaceAgentConfig` 用 preset 一致性校验 `agentConfigId`；自定义 ACP 必须改为校验 `custom-acp:<configId>` 与 `agentConfigId` 相等，并确认该 config `acpEnabled`。
- 手机 `cloud.ts`：`listAgents` 只取 `{id,label,harness}`；`createSession` 默认 harness 仍是 `claude-code`，且不传 `agentConfigId`。
- `CloudApp.tsx` 新建会话只传 harness。`createSessionInputSchema` 已有可选 `agentConfigId`。
- 根目录残留未跟踪二进制：`yanhuo-remote-v2/controld.exe`（21626368 bytes，2026-12-31 12:10:31）。不得打包、引用或覆盖它。

### 1.3 yanhuo-coder

- 版本已是 `0.3.0`。`initialize.promptCapabilities.image` 仍为 `false`。
- `contentText()` 只抽取 `text` / `resource` / `resource_link`，**丢弃 image block**。空文本 prompt 直接 `{stopReason:"end_turn"}`。
- `AgentCore.prompt(sessionId, text: string)` 与 `ConversationMessage.user.content` 目前都是纯字符串。
- 三家 Provider：`openai-chat.ts`、`openai-responses.ts`、`anthropic.ts`。
- `dist/build-manifest.json`：`windows-x64` 为 0.3.0 / sourceHash `1d41e1cc…`（2027-01-01）；`linux-x64` 与 `linux-arm64` 仍为 **0.2.0** / 旧 sourceHash `02423681…`。产物漂移属实。
- `docs/acp-compatibility.md` 与 `docs/remaining-issues.md` 仍停留在 v0.2.0 / 2026-12-19 叙述（image:false、sse:false、steering:false、resume 全量 replay），与当前 v0.3 源码不符。
- Windows 命令执行已有 `windowsHide` + `taskkill /T /F` + parent-death watcher；本轮要求继续加固进程树隔离与并发孙进程零残留验证。

## 2. 自定义 ACP CLI 配置与 Harness 命名契约

### 2.1 `host_agent_configs` additive 字段

在现有表上 **只加列、不改旧列语义**：

| 列名（SQL） | Drizzle 字段 | 类型 | 默认 | 含义 |
|---|---|---|---|---|
| `acp_enabled` | `acpEnabled` | integer boolean | `0` / `false` | 是否允许该 config 作为 ACP chat harness |
| `acp_command` | `acpCommand` | text nullable | `NULL` | ACP 启动可执行文件。`NULL` 或空串时回退到 `command` |
| `acp_args_json` | `acpArgsJson` | text | `'[]'` | ACP 启动参数 JSON 字符串数组 |
| `acp_protocol_version` | `acpProtocolVersion` | text | `'auto'` | 仅允许 `'auto' \| '1' \| '2'` |
| `acp_default_mode_id` | `acpDefaultModeId` | text nullable | `NULL` | 可选默认 mode id |

迁移文件：`yanhuo-desktop/packages/host-service/drizzle/0039_host_agent_acp_fields.sql`，并同步 `drizzle/meta/_journal.json`（idx 39）。规则：

- 使用 `ALTER TABLE ... ADD COLUMN`，带上述 DEFAULT。
- 老库平滑升级：已有行全部 `acp_enabled=0`，自定义终端 Agent 行为不变。
- 禁止 table rebuild、禁止改旧列、禁止把 builtin preset 默认改成自定义 ACP。
- `agentConfigs.list/add/update` 的 Zod schema **additive** 增加这些字段。旧客户端不传时：add 使用默认值；update 不碰这些列。
- `HostAgentConfig` / `ResolvedHostAgentConfig` 输出必须带回这些字段，供渲染层与 controld 读取。旧客户端忽略未知字段。

`agentConfigs.update` patch 必须把 `acpEnabled/acpCommand/acpArgs/acpProtocolVersion/acpDefaultModeId` 视为合法更新字段。`acpProtocolVersion` 非法值拒绝。`acpArgs` 必须是 `string[]`。

### 2.2 Harness ID 规范

- 内置 ACP harness 保持现有 8 个：`yanhuo-coder-acp`、`claude-acp`、`codex-acp`、`gemini-acp`、`opencode-acp`、vibe-acp、`pi-acp`、`pdev-acp`。
- 自定义 ACP harness **唯一合法形态**：`custom-acp:<configId>`
  - 前缀大小写敏感，必须是 `custom-acp:`。
  - `<configId>` 等于 `host_agent_configs.id`（UUID）。
  - 解析函数：`parseCustomAcpHarness(harness): string | null`，非法则 `null`。
  - 构造函数：`customAcpHarnessId(configId): "custom-acp:" + configId`。
- 禁止用 `custom-acp`、`custom:<id>`、`<preset>-acp` 或把 UUID 直接当 harness。
- 历史只读 harness：`claude-code`、`codex`。它们可以出现在已存储 session.harness 上，用于展示/恢复旧会话；**新建会话不得再写入这两个值**。

### 2.3 解析协议：`resolveAcpLaunch` / `acpHarnessFactory` / `chatLaunchTarget` / `controld`

统一决策顺序（桌面 host 为权威）：

1. 若 `harness` 匹配 `custom-acp:<configId>`：
   - 读取该 config；不存在、或 `acpEnabled !== true` → 失败，错误信息包含 configId。
   - 若调用方同时给了 `agentConfigId`，必须等于 `<configId>`，否则失败（防串配置）。
   - 启动命令：`acpCommand?.trim() || command`；参数：`acpArgs`（若未配置则 `[]`，**不要**误用终端 `args`，除非 `acpArgs` 为空且实现明确记录回退；本契约规定空 `acpArgs` 就是空参数）。
   - env：沿用该 config 的 `env`（及现有 default-account overlay 若适用）。
   - Windows：复用现有 `.cmd`/`.bat` shim 包装、`windowsHide: true`、进程树清理。
   - 注入 `yanhuo-subagent` MCP 的方式与内置 ACP harness 相同。
   - `protocolVersion`：`acpProtocolVersion==='1'→1`，`'2'→2`，`'auto'→` 不强制（交给 adapter 默认协商）。
   - `defaultModeId`：`acpDefaultModeId` 若非空则传给 adapter。
2. 若 `harness` 是内置 ACP harness：保持现有 `ACP_HARNESSES` 路径。
3. 若 `harness` 是 `claude-code` 或 `codex`：**仅允许恢复/读取已有 session**。`chatLaunchTarget` 与一切新建入口不得再产出这两个值。`mount.ts` 必须继续注册这两个旧 adapter，否则历史会话无法恢复。

`chatLaunchTarget` 新建 chat：

- builtin / 可映射到 builtin 的 custom（command 为 claude/codex/vibe 且 **未** 启用独立 ACP）：继续返回对应内置 ACP harness（claude→`claude-acp`，codex→`codex-acp`）。
- `presetId` 为 custom（或无法映射 builtin）且 `acpEnabled===true`：返回 `{ harness: "custom-acp:<config.id>", agentConfigId: config.id, label, attachments }`。
- 未启用 ACP 的普通自定义终端 Agent：仍返回 `null`（走终端）。

`acpHarnessFactory(harness)`：

- 内置：现逻辑。
- `custom-acp:*`：返回动态 factory，内部 `createAcpAdapter({ command: <resolved>, launch: () => resolveAcpLaunch(...) })`。
- 其他：`null`。

`mount.ts` 的 `harnessRegistry` 必须是 `Map` 子类或等价对象，使得：

- `has("custom-acp:<id>") === true`（即使该 id 尚未校验；真正校验发生在 launch/factory 启动时，失败要变成明确错误，不能假装 harness 不存在而掉进终端）。
- `get("custom-acp:<id>")` 返回动态 factory。
- 旧 `claude-code` / `codex` 仍 `has===true`。

`controld`：

- 识别 `custom-acp:<configId>` 为合法 host workspace harness。
- `hostHarnessForPreset`：`claude` 改为 `claude-acp`（与 host `chatLaunchTarget` 对齐）。`codex` 保持 `codex-acp`。
- 列出可接管 agent 时：若 host config `acpEnabled`，harness 必须报 `custom-acp:<id>`，且 `agentConfigId` 必须是该 id。
- `/engine custom-acp:<id> <agentConfigId>`：`agentConfigId` 必须等于 `<id>`；跨租户仍按现有 organization/machine 隔离。
- `hostHarnessPresetID("custom-acp:<id>")` 不得再 TrimSuffix 成 `custom-acp:<id>` 的错误 preset；catalog 查询应使用该 config 自身（agent id = configId 或 host 已支持的 agent 键）。host `agents.models` 必须能接受 custom ACP config id。
- 不得放宽跨租户校验。

### 2.4 通用探针 `agents.probeAcpAgent`

Procedure 名锁定：`agents.probeAcpAgent`。  
类型：`protectedProcedure` mutation（会拉起隔离进程，禁止做成无副作用 query）。  
旧 host 无此 procedure 时，客户端必须识别 procedure-missing / NOT_FOUND 并降级提示，不得崩溃。

**输入 Zod（精确）：**

```ts
z.object({
  harness: z.string().min(1).optional(),
  agentConfigId: z.string().min(1).optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  protocolVersion: z.union([z.literal("auto"), z.literal(1), z.literal(2)]).optional(),
  cwd: z.string().min(1).optional(),
  timeoutMs: z.number().int().min(1000).max(60000).optional(),
}).refine(
  (v) => Boolean(v.harness || v.agentConfigId || v.command),
  { message: "harness, agentConfigId, or command is required" },
)
```

解析优先级：`agentConfigId` → `harness` → 显式 `command/args/env`。  
`timeoutMs` 默认 15000。`cwd` 默认 host 临时空目录或用户 home，禁止落到生产安装目录。

**输出 Zod（精确）：**

```ts
z.object({
  ok: z.boolean(),
  resolvedPath: z.string().nullable(),
  version: z.string().nullable(),
  protocolVersion: z.number().int().nullable(),
  agentInfo: z.object({
    name: z.string().optional(),
    version: z.string().optional(),
  }).nullable(),
  capabilities: z.record(z.string(), z.unknown()).nullable(),
  configOptions: z.array(z.unknown()).nullable(),
  models: z.array(z.object({
    id: z.string(),
    label: z.string().optional(),
  })),
  modes: z.array(z.object({
    id: z.string(),
    label: z.string().optional(),
  })),
  steps: z.array(z.object({
    id: z.enum([
      "resolve-executable",
      "spawn",
      "initialize",
      "session-new",
      "cleanup",
    ]),
    ok: z.boolean(),
    detail: z.string().optional(),
    durationMs: z.number().optional(),
  })),
  error: z.object({
    code: z.string(),
    message: z.string(),
  }).nullable(),
})
```

行为锁定：

- 隔离 spawn，不复用 live chat 进程。
- 必须完成 `initialize`；尽量完成 `session/new` 以收集 models/modes/configOptions。`session/new` 失败但 initialize 成功时 `ok=false`，仍返回已拿到的协议信息。
- stdout 非 JSON-RPC 脏数据：记入 `steps`/`error`，不得把探针进程泄漏成宿主崩溃。
- 握手超时：`error.code = "ACP_PROBE_TIMEOUT"`。
- **无论成功失败，finally 必须杀进程树**；Windows 用现有 tree-kill。测试必须断言无孤儿进程。
- 不调用真实付费模型；Fake ACP CLI 即可完成 initialize/session/new。

## 3. 桌面 / 手机 / Bot 统一路由契约

### 3.1 新建会话默认 ACP

`agents.installedChatAgents` 返回值保持至少 `{ id, label, harness }`，并 **additive** 允许：

```ts
{
  id: string;            // builtin 仍用 preset id；自定义 ACP 用 config.id
  label: string;
  harness: string;       // 新建会话必须用的 harness
  agentConfigId?: string;
  custom?: boolean;
  available?: boolean;
  unavailableReason?: string;
}
```

锁定映射：

| preset / 来源 | 旧 installedChatAgents | 新 installedChatAgents（新建） |
|---|---|---|
| claude | `claude-code` | `claude-acp` |
| codex | `codex` | `codex-acp` |
| 其他内置 | 已是 `*-acp` | 不变 |
| 自定义且 acpEnabled | 不出现 | `custom-acp:<configId>`，`id=configId`，`agentConfigId=configId`，`custom=true` |

手机 `createSession` 必须把所选 agent 的 `harness` **和** `agentConfigId`（若有）传给 host `chat-v3.createSession`。默认 harness 不得再写死 `claude-code`；无列表时优先 `yanhuo-coder-acp`，否则取返回列表第一项。

Bot `/engine` 与接管列表必须使用同一套 harness 字符串。

### 3.2 历史会话兼容

- 已存储 `harness="claude-code"` 或 `"codex"` 的 session：继续用 `mount.ts` 旧 adapter 恢复、续聊、展示。
- UI / Bot 展示通过 `presetForAnyHarness` 映射回 claude/codex。
- 禁止后台静默改写历史 session.harness。
- 从历史 Claude/Codex 会话 **fork 出的新 session**：若当前 host 已统一 ACP，新 session 使用 `claude-acp` / `codex-acp`；fork 失败则明确报错，不得写回旧 harness 充数。

### 3.3 渲染层

- `resolveChatLaunchConfig` / `useResolveOpenAsChat`：custom + `acpEnabled` → chat-capable，harness=`custom-acp:<id>`。
- 模型/模式选择器对自定义 ACP 走与内置 ACP 相同的 catalog/session options 路径。
- Settings → Agents 的 ACP 配置区只通过 additive `agentConfigs.*` 字段与 `agents.probeAcpAgent` 工作。

## 4. yanhuo-coder 多模态图片块与隔离契约

### 4.1 ACP `session/prompt` image wire

客户端（桌面 AcpAdapter）已发送、本轮服务端必须接受的标准块：

```json
{ "type": "image", "data": "<base64>", "mimeType": "image/png" }
```

兼容读取（输入）：

- `mimeType` 或 `mime_type`
- `data` 为标准 base64（可含 data-URL 前缀，服务端应剥掉 `data:<mime>;base64,`）
- 可选 `uri`：仅允许 `file:` 且必须落在 session cwd 或已导入附件根内；拒绝 `http(s):` 远程拉取

`initialize` 必须把 `promptCapabilities.image` 设为 `true`（audio 仍 false）。

安全限制（超限/非法 → JSON-RPC `-32602`，message 可读）：

- 允许 MIME：`image/png`、`image/jpeg`、`image/jpg`、`image/webp`、`image/gif`
- 单张解码后 ≤ 4 MiB
- 单次 prompt 最多 8 张
- 单次 prompt 图片解码后合计 ≤ 12 MiB
- 纯图片、无文本：合法，不得再因 `contentText()` 为空而直接 `end_turn`
- 文本 + 图片：两者都要进入模型请求

### 4.2 Core / Session / Context 传递

Additive 扩展，旧的纯字符串路径必须继续工作：

```ts
export type UserContentPart =
  | { type: "text"; text: string }
  | {
      type: "image";
      mimeType: string;
      sha256: string;
      byteLength: number;
      blobRef: string;      // session 目录内相对路径，不把 base64 写入 journal
      width?: number;
      height?: number;
    };

// ConversationMessage user 变为：
| { role: "user"; content: string | UserContentPart[]; metadata?: Record<string, unknown> }
```

规则：

- Journal / snapshot 只存 `UserContentPart` 元数据 + blob 文件；禁止把巨大 base64 重复写入 events.jsonl。
- Token 估算：文本仍按现启发式；每张图用固定估算（建议 85 + 170 * ceil(width/512)*ceil(height/512)，缺尺寸时按 1024 token），**不得**按 base64 字符串长度估算。
- 日志默认只打印 sha256 / mime / byteLength，不打印 base64。
- `AgentCore.prompt` 增加可选多模态输入，例如 `prompt(sessionId, text, { contentParts })`；ACP server 负责把 image block 落盘为 blob 再传入。
- daemon `session/prompt` 若仍只收 text，本轮至少保证 `acp --daemon` 经 ACP `session/prompt` image block 的路径可用（S15）。

### 4.3 Provider 载荷映射

发给 mock/real HTTP 时再读 blob 编码，不在 journal 里取 base64。

OpenAI Chat Completions（`openai-chat.ts`）：

```json
{
  "role": "user",
  "content": [
    { "type": "text", "text": "..." },
    { "type": "image_url", "image_url": { "url": "data:image/png;base64,..." } }
  ]
}
```

OpenAI Responses（`openai-responses.ts`）：

```json
{
  "role": "user",
  "content": [
    { "type": "input_text", "text": "..." },
    { "type": "input_image", "image_url": "data:image/png;base64,..." }
  ]
}
```

Anthropic Messages（`anthropic.ts`）：

```json
{
  "role": "user",
  "content": [
    { "type": "text", "text": "..." },
    {
      "type": "image",
      "source": { "type": "base64", "media_type": "image/png", "data": "..." }
    }
  ]
}
```

无图片时保持现有纯字符串 content，避免无谓打破旧 mock 断言；有图片时必须改用数组 content。测试必须对 mock server 收到的 HTTP body 做精确字段断言。

### 4.4 Windows 命令执行隔离

- 继续使用 `windowsHide`、进程树终止、超时收尾。
- 加固点：并发多个 command/background 任务时，取消/超时只杀自己的树；父进程退出后孙进程不得残留。
- 测试必须真实 spawn Windows 子进程+孙进程并断言结束后 PID 不存在。禁止只 mock `taskkill`。

### 4.5 构建与文档

- 重建 `windows-x64`、`linux-x64`、`linux-arm64`、`dist/bundle/yanhuo.mjs`。
- `dist/build-manifest.json` 三目标 `version` 与 `sourceHash` 必须对齐当前源码。
- `linux-arm64` 若本机无 arm64 内核，只做交叉编译 + ELF/hash 验证，并在文档诚实注明。
- 更新 `yanhuo-coder/docs/acp-compatibility.md` 与 `remaining-issues.md`，反映 daemon、steering、incremental resume、SSE MCP + 熔断器、checkpoints、image 支持与真实剩余边界。

## 5. Wave 1 文件所有权（含 Wave 0 必要补丁）

原任务清单未覆盖但否则无法落地的路径，Wave 0 明确补进对应所有者，其他人仍不得改：

**Subagent A 增补：**

- `yanhuo-desktop/packages/host-service/drizzle/**`（0039 迁移）
- `yanhuo-desktop/packages/host-service/src/chat-v3/acpCatalogue.ts`、`agentLogin.ts`、`mount.ts` 及其测试（均已在 `chat-v3/**`）
- 若 `agents.models` 需接受 custom config id，改动限制在已授权的 `model-catalog/**` 与 `trpc/router/agents/**`

**Subagent A 仍不可改：** renderer、i18n、yanhuo-coder、yanhuo-remote-v2、chat-runtime 中 `harness/acp/**` 以外的文件。动态 registry 必须在 `mount.ts` 完成。

**Subagent B：** 仅 `yanhuo-desktop/apps/desktop/src/renderer/**` 与 `yanhuo-desktop/packages/i18n/**`。

**Subagent C：** 仅 `yanhuo-coder/**`。

**Subagent D：** 仅 `yanhuo-remote-v2/internal/control/**` 与 `yanhuo-remote-v2/web/**`。必须跑 `node tools/check-desktop-trpc.mjs`。不得触碰 `yanhuo-remote-v2/controld.exe`。

**Wave 2 Subagent E：** 仅 `tools/e2e-v3/**` 新增 S13–S15，不得删改已有 S01–S12 场景语义。`run-e2e.mjs` 允许追加注册 S13–S15。

**Wave 3 Subagent R-Final：** 只读，唯一允许写入 `docs/acp-and-coder-v3.1-audit-report.md`。

## 6. 跨栈验收要点（Wave 2 预告）

- S13：Fake 第三方 ACP CLI → host-service 添加自定义 ACP Agent → `probeAcpAgent` → 建会话/发消息/批权限/切模型/恢复/关闭后零残留。
- S14：真实 controld + host-service + relay → `installedChatAgents` 见 `claude-acp`/`codex-acp` 与自定义 ACP → 云端完整回合与审批。
- S15：编译版 `yanhuo acp --daemon` + host AcpAdapter + mock provider → 图片 prompt → mock 收到完整图片载荷 → 回复落盘 → 断连增量恢复。
- 证据目录：`docs/wave5/evidence/`。

## 7. 非目标

- 不把手机网页安装进桌面生产目录。
- 不实现任意远程 URL 拉图。
- 不在本轮做 OS 级容器/Job Object 沙箱（coder 命令执行仍是应用层权限 + 进程树清理）。
- 不调用真实付费模型。
