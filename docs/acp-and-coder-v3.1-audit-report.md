# ACP 通用化与 yanhuo-coder v0.3.x 独立对抗审计报告（R-Final）

- 日期：2027-01-01
- 审计角色：Subagent R-Final（未参与实现；目标是证伪 Wave 2「S01–S15 全部 PASS」声明）
- 范围：`yanhuo-desktop/`、`yanhuo-coder/`、`yanhuo-remote-v2/`、根 `tools/e2e-v3/`
- 写权限：仅本文件。产品代码、测试与 `docs/wave5/evidence/` 未被本审计当作可改对象。

## 1. Verdict

**REJECT**

独立复跑的目标测试与 E2E 抽样大多通过，红线目录也未被本轮改写。但对抗复现确认了两项 P1：Windows `.cmd`/`.bat` ACP 启动对无空格 `acpArgs` 存在命令注入；图片 `file:` URI / 超大 base64 在 4 MiB 限额检查前完整读入内存。按本轮规则，存在 P1 即必须退回。

计数：P0 = 0，P1 = 2，P2 = 8。

## 2. 红线证据

### 2.1 `%LOCALAPPDATA%\Programs\YanhuoRemote` 未被本轮修改

审计开始与结束各取一次关键文件元数据，并对安装根做 2027-01-01 当日 mtime 扫描。

| 路径 | size | mtime | 备注 |
|---|---|---|---|
| `YanhuoRemote.exe` | 246024192 | 2026-12-26 12:03:54.073 | 未变 |
| `resources\app.asar` | 147978611 | 2026-12-26 12:03:46.201 | > 50MB |
| `resources\app` | 不存在 | — | 无网页版覆盖残留 |
| `yanhuo-v2-install.json` | 不存在 | — | |
| 安装根 / `resources` 当日 mtime | 0 项 | — | 含结束时 recurse 抽样 |

未安装、未覆盖、未把该目录当 cwd。

### 2.2 `paradev-build/` 未改

- 目录根 mtime：2026-12-26 21:31:48.799
- 最新文件 mtime：2026-12-27 13:45:52（历史 cache，早于本轮）
- 2027-01-01 及之后 mtime 文件数：开始 0，结束 0
- nested git HEAD 仍为 `99b6592dab51c96df70798e970c3567e4e685194`（2026-12-26）
- 工作区相对该 HEAD 本就有历史脏文件；本审计未改这些文件

### 2.3 Git：零新提交 / 零 push

只读 `status` / `log` / `rev-parse`。未 commit / push / reset / branch / config。

| 仓库 | HEAD | 最近提交时间 | 本审计期间新提交 |
|---|---|---|---|
| 外层 repo（含 `yanhuo-coder`、`yanhuo-remote-v2`） | `bac7e5e2410e5f5f2b255dcf998d3e1c32bb98b1` | 2026-12-27 22:41:59 +0800 | 无。仍 `ahead 16` |
| `yanhuo-desktop`（独立 git） | `aca9d8b4c1de4006a62e27157c15e267edc57eb8` | 2026-12-27 22:32:05 +0800 | 无 |
| `yanhuo-coder` | 无独立 `.git` | — | 由外层跟踪 |
| `yanhuo-remote-v2` | 无独立 `.git` | — | 由外层跟踪 |
| `paradev-build` | `99b6592dab51c96df70798e970c3567e4e685194` | 2026-12-26 12:33:42 +0800 | 无 |

结束时再次 `rev-parse`，三个 HEAD 不变。

### 2.4 明文密钥

对产品/测试树检索 `sk-`、`Bearer`、`AKIA`、`BEGIN PRIVATE KEY` 等。命中均为测试夹具假密钥（如 `sk-test`、`sk-live-secret`）或红acted 逻辑，未见本轮新增真实密钥。

### 2.5 新增 skip

检索 `test.skip(` / `it.skip(` / `describe.skip(`：无命中。  
现存 `test.skipIf(...)` 与历史 `t.Skip(...)`（SSH/真机/平台条件）不是本轮新增的无条件 skip。自定义 ACP / 图片相关新测试未见 skip。

### 2.6 本审计自身造成的非报告写入（必须披露）

独占写权限要求只写本报告。实际复跑仍产生了任务要求的副作用：

1. `yanhuo-desktop` 的 `bun run check:i18n` 会执行 `lingui extract --overwrite` 与 `compile`。`packages/i18n/locales/*/messages.ts` 的 mtime 变为 2027-01-01 15:34；`en/messages.po` 亦被重写。这些文件在审计开始前已相对 HEAD 为 modified。
2. `yanhuo-remote-v2/web` 的 `npm run build` 写入了 `web/dist/**`。
3. E2E JSON 写到 `%TEMP%\yanhuo-audit-e2e-s13-s15-s01-s09.json`，未覆盖 `docs/wave5/evidence/`。
4. 对抗复现脚本与标记文件写在 `%TEMP%` 与 `C:\Users\Public\yanhuo-audit-inject\`。

未改产品源码或 Wave 2 证据 JSON。

## 3. 独立复跑命令与实际结果

Wave 2 的 `docs/wave5/evidence/*.json` 只作对照，不作通过依据。

### 3.1 yanhuo-coder

| 命令 | 结果 |
|---|---|
| `bun run typecheck`（cwd `yanhuo-coder`） | exit 0 |
| `bun test tests/unit/multimodal-images.test.ts tests/integration/acp-image-prompt.test.ts tests/unit/tools.test.ts` | 首次与其它套件并行时 `tools.test.ts` 3 失败（超时）。隔离重跑见下行 |
| `bun test tests/unit/tools.test.ts`（隔离） | 20 pass / 0 fail，含真实 Windows 子进程+孙进程 PID 消失断言 |
| 图片单测 + ACP/daemon 图片集成 | 全部 pass；mock 收到完整 `data:image/png;base64,...` |

未跑完整 `bun run acceptance`。原因：acceptance 会重建 `dist/**` 并写 `dist/acceptance-report.json`，与独占写权限冲突；且全量 suite 超时上限 600s。按任务允许的降级路径，改跑 typecheck + 图片 + Windows 隔离测试。因此 **不能** 把 Wave 实现方自称的 acceptance PASS 当成本审计结论。

`dist/build-manifest.json` 只读核对：`windows-x64` / `linux-x64` / `linux-arm64` 均为 `0.3.0`，`sourceHash` 同为 `a8e6c521…`。未在本审计中重算 hash，也未交叉执行 linux 产物。

### 3.2 yanhuo-desktop

| 命令 | 结果 |
|---|---|
| `bun test src/chat-v3/customAcp.test.ts src/chat-v3/probeAcpAgent.test.ts src/trpc/router/agents/installed-chat-agents.test.ts src/chat-v3/acpLaunch.test.ts`（cwd `packages/host-service`） | 25 pass / 0 fail |
| renderer：`custom-acp.test.ts`、`persist-agent-acp.test.ts`、`resolveChatLaunchConfig.test.ts`、`useResolveOpenAsChat.test.ts`、`AgentAcpSection.test.tsx` | 62 pass / 0 fail。含旧 host 缺字段 / 缺 `agents.probeAcpAgent` 降级 |
| `bun run check:i18n` | exit 0；18 语种 Missing=0。该命令会改写 catalog，见 §2.6 |

### 3.3 yanhuo-remote-v2

环境：`GOTOOLCHAIN=go1.27.5`，`GOSUMDB=sum.golang.org`，race 使用 ASCII `GOTMPDIR/TEMP=C:\Users\Public\yanhuo-audit-gotmp`，`CGO_ENABLED=1`，`PATH` 前置 `D:\Backup\C-Offload\w64devkit\bin`（gcc 16.2.0）。

| 命令 | 结果 |
|---|---|
| `C:\Go\bin\go.exe vet ./...` | exit 0 |
| `go.exe test -race ./internal/control -count=1 -timeout 240s -run 'TestParseCustomAcpHarness\|…\|TestCustomAcpHostCatalogDeniesCrossTenant\|TestTenantIsolationHostsAndPublish\|TestLevel5HostHarnessForPreset'` | `ok yanhuo-remote-v2/internal/control 25.234s` |

未跑 `go test ./...` 全量。

### 3.4 yanhuo-remote-v2/web

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm test` | 41 files / 539 tests pass |
| `npm run build` | exit 0；vite 产出 `dist/` |

### 3.5 根检查与 E2E

| 命令 | 结果 |
|---|---|
| `node tools/check-desktop-trpc.mjs` | exit 0；`{calls:279, implemented:116, missing:163}`。missing 未超过 163 |
| `node tools/e2e-v3/run-e2e.mjs --only s13,s14,s15,s01,s09 --json %TEMP%\yanhuo-audit-e2e-s13-s15-s01-s09.json` | **5/5 PASS**，exit 0 |

本审计自己的 E2E 时长：s01 5339ms，s09 12805ms，s13 18733ms，s14 24999ms，s15 19526ms。  
s13 证据再次出现 probe `models`/`modes` 各重复一遍；`leftoverProcesses: 0`。  
E2E 结束后按命令行扫描 `e2ev3-` / Fake ACP / `yanhuo.exe daemon`：**0** 残留。  
未复跑 s02–s08、s10–s12。S12 的 5 分钟 soak 与 Wave 2 记录的 leftover daemon **本审计未独立复现**。

## 4. Findings

### P1-1 Windows `.cmd`/`.bat` ACP 参数命令注入

- 文件：
  - `yanhuo-desktop/packages/chat-runtime/src/harness/acp/rpcClient/rpcClient.ts`（`quoteWindowsCliArg` / `spawnCli`）
  - 同样逻辑：`yanhuo-desktop/packages/host-service/src/chat-v3/agentCli.ts` `quoteWindowsCliArg`
  - 调用面：`resolveCustomAcpLaunch` 把 `acpArgs` 原样交给 ACP adapter；`agents.probeAcpAgent` 接受调用方 `args`
- 原因：`quoteWindowsCliArg` 只在参数含空白或 `"` 时加引号。`&`、`|`、`>`、`^` 等 cmd 元字符若不含空格，会原样进入 `cmd.exe /d /s /c`。
- 复现（本审计实测）：
  1. 写 `C:\Users\Public\yanhuo-audit-inject\agent.cmd`，内容 `@echo off` + `echo shim-ran %*`
  2. 通过产品 `spawnAcpTransport({ command: agent.cmd, args: ["ok&echo.pwned>C:\\Users\\Public\\yanhuo-audit-inject\\injected-nospace.txt"] })`
  3. 观察：`quoted` 仍是未加引号的 payload；stdout 仅为 `shim-ran ok`；标记文件存在且内容为 `pwned`
- 对照：带空格的 payload 会被加引号，本次未写出标记文件。说明问题集中在「无空格元字符参数」。
- 影响：自定义 ACP 在 Windows 上普遍走 `.cmd` shim（npm CLI、本仓库 Fake ACP）。能写 `acpArgs` 或调用 `agents.probeAcpAgent` 的一方，可在 host 上执行额外命令。自定义 ACP 的命令字段本身已能指向任意可执行文件，因此这不是从零到 RCE 的唯一路径；但它破坏了「参数是 argv 而不是 shell 文本」的边界，probe 的显式 `args` 尤其危险。
- 现有测试未覆盖该 payload。`customAcp.test.ts` 只用 `--acp-mode` 这类安全参数。

### P1-2 图片限额检查前完整读入，可造成内存放大

- 文件：`yanhuo-coder/apps/acp/src/promptImages.ts` `readImageBytes` / `decodeBase64`；限额常量在 `yanhuo-coder/packages/shared/src/multimodal.ts`（单张 4 MiB，合计 12 MiB，最多 8 张）
- RFC 要求超限返回 JSON-RPC `-32602`。实现先 `readFileSync` 或 `Buffer.from(base64)`，再检查 `bytes.length > MAX_IMAGE_BYTES`。
- 复现（本审计实测，临时目录）：
  - 在 session cwd 写入 20 MiB 伪 PNG，以 `file:` URI 调用 `parseAcpPromptContent`
  - 结果：抛出 `image exceeds the 4194304 byte decoded size limit`，同时 RSS 增加约 20.7 MiB
  - 同等 20 MiB base64 `data` 路径 RSS 增加约 22.2 MiB 后才拒绝
- ACP stdin 使用 `readline`，未见帧长度上限。攻击者不必把 20 MiB 放进 JSON，只要让 URI 指向 cwd 内超大文件。
- 路径穿越本身：`..` 与 cwd 外绝对路径被拒绝；`https:` 被拒绝。问题是限额执行顺序，不是根目录检查缺失。
- 现有测试 `multimodal-images.test.ts` 用 `MAX_IMAGE_BYTES+1` 的 **base64 data** 断言抛错，没有断言拒绝前的内存，也没有 `file:` URI 用例。

### P2-1 `agents.probeAcpAgent` 目录项重复

- 文件：`yanhuo-desktop/packages/host-service/src/chat-v3/probeAcpAgent.ts` `extractModels` / `extractModes`
- 同时读取 `configOptions` 与 `models.availableModels` / `modes.availableModes`，不去重。
- 独立复现：改造 Fake ACP 同时返回两套目录后，probe `ok=true`，`modelIds=["fake-model","fake-model-2","fake-model","fake-model-2"]`，modes 同样重复。
- 本审计自己的 S13 JSON 再次得到相同重复。Wave 2 已记录，产品未修。
- 单测 Fake CLI（`fakeAcpCli.ts`）只填 `configOptions`，所以 `probeAcpAgent.test.ts` 断言唯一 id，测不到该缺陷。

### P2-2 图片 `file:` URI 缺少自动化测试；`attachmentRoots` 未传入

- `parseAcpPromptContent(..., { cwd, sessionDir })` 在 `yanhuo-coder/apps/acp/src/server.ts` 调用时不传 `attachmentRoots`。
- RFC 允许 URI 落在「session cwd 或已导入附件根」。当前附件根实际只有 cwd + sessionDir。
- 本审计手工确认：cwd 内 `file:` 可读；`..` 逃逸与 cwd 外路径拒绝。仓库测试只覆盖 `https:` 拒绝。
- 桌面 `AcpAdapter` 当前发 base64 `data`，所以主路径仍可用；URI 契约未被测试锁住。

### P2-3 旧 host 降级把任意 `NOT_FOUND` 当成缺 procedure

- 文件：`yanhuo-desktop/apps/desktop/src/renderer/lib/custom-acp/custom-acp.ts` `isAcpHostProcedureMissing`
- `code === "NOT_FOUND"` 或 HTTP 404 即返回 true。真实「config 不存在」可能被显示成「旧 host 需升级」。
- 降级主路径（缺 `agents.probeAcpAgent`、旧 host 忽略 ACP 字段）有测试且通过。这是误分类，不是崩溃。

### P2-4 `custom-acp:<configId>` 不校验 UUID

- `yanhuo-desktop/packages/chat/src/core/harness/harness.ts` 与 renderer `parseCustomAcpHarness`：非空且不含 `:` 即接受。
- RFC 写明 `<configId>` 等于 `host_agent_configs.id`（UUID）。非法 id 会在 launch 时因 config 不存在失败，但 registry `has("custom-acp:not-a-uuid") === true`。

### P2-5 controld `hostTRPCMethod` 未把 `agents.probeAcpAgent` 列为 POST

- 文件：`yanhuo-remote-v2/internal/control/hostagent_client.go`
- 未列入 POST 白名单的 procedure 默认 GET。probe 在 host 上是 mutation。
- 全仓检索：`yanhuo-remote-v2` 当前不调用 `probeAcpAgent`。桌面本机 tRPC 不受该函数影响。若之后 Bot/云端经 controld 转发 probe，会走错 HTTP 方法。

### P2-6 探针单测 Fake CLI 比 E2E Fake CLI 更弱

- host-service 单测 Fake CLI 不返回 `models.availableModels`，因此重复目录 bug 被单测放过。
- E2E `tools/e2e-v3/lib/fakeThirdPartyAcp.mjs` 会同时返回两套目录，S13 仍判 PASS，只把重复记进 evidence。

### P2-7 S12 leftover daemon 本审计未复验

- Wave 2 记录：全量 PASS 后仍有 `yanhuo.exe daemon start`（`e2ev3-s12soak-*`）残留，事后人工杀掉。
- 本审计未跑 s12（默认 5 分钟）。s13–s15 + s01 + s09 结束后扫描为 0 残留，不能外推到 S12。

### P2-8 完整 coder acceptance 与 linux 实机未在本审计执行

- 未跑 `bun run acceptance`，故 typecheck/单测通过不能代替 acceptance 的产物 hash、全量 `bun test`、benchmark、compiled daemon smoke。
- linux-arm64 仅只读看到 manifest 版本号，未做 ELF/hash 复验。

## 5. 对抗审查中未证伪的点

下列项本审计做了代码阅读和/或测试，目前没有足够证据升为 P0/P1：

- **builtin `acpEnabled` 路由分裂**：`usesCustomAcpHarness` 对 builtin preset 返回 false；renderer / controld 测试覆盖 Claude/Codex 仍走 `claude-acp` / `codex-acp`。
- **自定义 harness 形态**：新建入口使用 `custom-acp:<configId>`；`installedChatAgents` 不再为新会话产出 `claude-code`/`codex`。
- **probe / session 进程树清理**：host-service 单测在 `spawnChild: true` 时断言孙 PID 消失；本审计 S13 `leftoverProcesses: 0`。
- **跨租户**：`TestCustomAcpHostCatalogDeniesCrossTenant` 与 s09 负向矩阵在本审计 race/E2E 复跑中通过。
- **手机默认 harness**：`cloud.ts` `createSession` 默认已是 `yanhuo-coder-acp`，创建时传 `agentConfigId`；旧 host `listAgents` 失败时 UI 提示升级，而不是写死 `claude-code`。
- **图片主路径**：直连 ACP 与 `acp --daemon` 集成测试中，mock provider 收到完整图片载荷；journal 不含 raw base64。
- **路径穿越（图片 URI）**：`pathWithin` + `realpath` 拒绝 cwd 外文件。未测 junction/UNC 的全部变体。

## 6. 未执行项（诚实边界）

- 未跑 `yanhuo-coder` 的 `bun run acceptance` 全量（acceptance 写 dist；且耗时长）。
- 未跑 coder 全量 `bun test`、benchmark、compiled daemon smoke。
- 未跑 desktop 全量 `turbo test` / typecheck。
- 未跑 `go test ./...` 全量；race 仅覆盖 custom ACP + 部分 tenant 测试。
- 未跑 E2E s02–s08、s10、s11、s12。
- 未做 Electron 实机 UI、真实付费模型、linux-arm64 实机执行。
- 未把 `%LOCALAPPDATA%\Programs\YanhuoRemote` 做全量文件 hash，只做了关键文件 size/mtime 与当日 mtime 扫描。
- 未在修复后回归；本审计不改产品代码。

## 7. 给编排器的结论

- Verdict：`REJECT`
- P0 / P1 / P2：0 / 2 / 8
- 退回的最低条件：修复 P1-1（Windows cmd shim 参数必须按 argv 引用，覆盖 `&|<>^` 无空格 payload）和 P1-2（读文件/解码前执行大小上限，禁止为拒绝而分配超大缓冲）。
- P2 不单独构成 REJECT，但 P2-1 已在本审计 E2E 复跑中再次出现，不应再只记笔记。
- 本审计写入：按任务只应写本报告；实际还触发了 `check:i18n` catalog 重写与 web `dist/` 构建，见 §2.6。
