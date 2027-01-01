# ACP 通用化与 yanhuo-coder v0.3.x 独立复审报告（R-Reaudit）

- 日期：2027-01-01
- 审计角色：独立复审（未参与实现；目标是证伪「上一轮 P1 已修复且本轮可以验收」）
- 范围：`yanhuo-desktop/`、`yanhuo-coder/`、`yanhuo-remote-v2/`、根 `tools/e2e-v3/`
- 写权限：工作区内仅本文件。产品代码、测试与 Wave 证据未被本复审当作可改对象。
- 对照：`docs/acp-and-coder-v3.1-rfc.md`、上一轮 `docs/acp-and-coder-v3.1-audit-report.md`（REJECT：P1-1 / P1-2）

## 1. Verdict

**REJECT**

上一轮点名的无空格 `&` / `|` 注入、以及图片超限前完整读入/解码，本复审独立复现后确认这两条具体路径已被挡住。探针双目录去重也已生效。但 Windows `.cmd` 启动仍把参数里的 `"` 按 `\"` 转义；`cmd.exe` 不承认这种转义，含引号的无空格 payload 仍能写出标记文件。按本轮规则，存在 P1 即必须退回。另外 `yanhuo-coder` 的 `bun run acceptance` 本复审实测 FAIL。

计数：P0 = 0，P1 = 1，P2 = 8。

## 2. 红线证据

### 2.1 `%LOCALAPPDATA%\Programs\YanhuoRemote` 未被本轮修改

复审开始与结束各取一次关键文件元数据，并对安装根做 2027-01-01 当日 mtime 扫描。

| 路径 | size | mtime | 备注 |
|---|---|---|---|
| `YanhuoRemote.exe` | 246024192 | 2026-12-26 12:03:54.073 | 起止一致 |
| `resources\app.asar` | 147978611 | 2026-12-26 12:03:46.201 | > 50MB |
| `resources\app` | 不存在 | — | 无网页版覆盖残留 |
| `yanhuo-v2-install.json` | 不存在 | — | |
| 安装根当日 mtime | 0 项 | — | 开始与结束均为 0 |

未安装、未覆盖、未把该目录当 cwd。

### 2.2 `paradev-build/` 未改

- 目录根 mtime：2026-12-26 21:31:48.799（起止一致）
- 开始时最新文件 mtime：2026-12-27 13:45:52（历史 cache）
- 2027-01-01 及之后 mtime 文件数：开始 0，结束 0
- nested git HEAD 仍为 `99b6592dab51c96df70798e970c3567e4e685194`

### 2.3 Git：零新提交 / 零 push

只读 `status` / `log` / `rev-parse`。未 commit / push / reset / branch / config。

| 仓库 | HEAD | 最近提交时间 | 本复审期间新提交 |
|---|---|---|---|
| 外层 repo | `bac7e5e2410e5f5f2b255dcf998d3e1c32bb98b1` | 2026-12-27 22:41:59 +0800 | 无。仍 `ahead 16` |
| `yanhuo-desktop` | `aca9d8b4c1de4006a62e27157c15e267edc57eb8` | 2026-12-27 22:32:05 +0800 | 无 |
| `paradev-build` | `99b6592dab51c96df70798e970c3567e4e685194` | 2026-12-26 | 无 |

结束时再次 `rev-parse`，三个 HEAD 不变。

### 2.4 新增 skip

检索 `test.skip(` / `it.skip(` / `describe.skip(`：

- `yanhuo-coder` 与 host-service `chat-v3`：无命中
- 桌面仍有历史 `describe.skip("codexAdapter live")`、`describe.skip("ClaudeAdapter live")`，以及大量平台条件 `skipIf`。这些不是本轮新增的无条件 skip
- acceptance 全量 `bun test` 输出 1 skip：`workspace checkpoints > restores executable-bit changes as checkpoint modifications`（`skipIf(process.platform === "win32")`，Windows 上按平台跳过）

### 2.5 本复审自身造成的非报告写入（必须披露）

独占写权限要求工作区内只写本报告。实际复跑仍产生了任务要求或验证所需的副作用：

1. `yanhuo-desktop` 的 `bun run check:i18n` 会执行 `lingui extract --overwrite` 与 `compile`，catalog 被重写。
2. `yanhuo-coder` 的 `bun run acceptance` 重建了 `dist/windows-x64`，并写入 `dist/acceptance-report.json`（任务允许该验证命令写 dist）。`windows-x64.builtAt` 变为 `2027-01-01T11:27:11.695Z`；`sourceHash` 仍为 `8047fc3d…`。
3. 对抗复现脚本、标记文件、E2E JSON 写在 `C:\Users\Public\yanhuo-reaudit\` 与 `%TEMP%\yanhuo-reaudit-e2e-s13-s15.json`。
4. Go race 使用 `GOTMPDIR/TEMP=C:\Users\Public\yanhuo-reaudit\gotmp`。

未改产品源码。未跑 `yanhuo-remote-v2/web` 的 `npm run build`。

## 3. 独立复跑命令与实际结果

上一轮报告与 Wave 证据只作对照，不作通过依据。

### 3.1 上一轮 P1 / 去重的独立对抗复现

脚本均在 `C:\Users\Public\yanhuo-reaudit\`，通过产品模块动态 import，不改仓库文件。

#### P1-1 Windows `.cmd` 参数

已阅读三处实现，当前均为「始终加引号 + `\"` 转义内部引号」：

- `yanhuo-desktop/packages/chat-runtime/src/harness/acp/rpcClient/rpcClient.ts` `quoteWindowsCliArg` / `spawnAcpTransport`
- `yanhuo-desktop/packages/host-service/src/chat-v3/agentCli.ts` `quoteWindowsCliArg` / `wrapWindowsCliCommand`
- `yanhuo-desktop/packages/host-service/src/chat-v3/yanhuoCoderEngine.ts` 内部 `quoteWindowsCliArg` / `buildExecSpec`

实测（惰性 shim：只写 `shim-ran`，不展开 `%*` / `%~1`，避免 batch 自己重解析造成假阳性）：

| 路径 | payload | 标记文件 | 安全参数 |
|---|---|---|---|
| `spawnAcpTransport` | 无空格 `ok&echo.pwned>…` | **未创建** | `safe-token` 被 shim 识别 |
| `spawnAcpTransport` | 无空格 `ok\|echo.pwned>…` | **未创建** | 同上 |
| `wrapWindowsCliCommand` + `spawnSync(..., windowsVerbatimArguments: true)` | 同上 `&` / `\|` | **未创建** | `safe-token` 被识别 |
| `readYanhuoCoderCliVersion(<yanhuo.cmd>)` | 产品只传 `--version` | — | 返回 `0.3.0` |

因此上一轮复现用的无空格 `&` / `|` payload，经当前 ACP / agentCli 启动助手已不能写出标记文件。

对抗加测（同一 `spawnAcpTransport` 惰性 shim）：

| payload | 标记文件 |
|---|---|
| `ok>MARKER` | 未创建 |
| `ok^&echo.pwned>MARKER` | 未创建 |
| `ok"&echo.pwned>MARKER&echo."` | **创建，内容 `pwned`** |
| `ok\"&echo.pwned>MARKER` | **创建，内容 `pwned`** |

对 `wrapWindowsCliCommand` 再用含 `"` 的 payload 复测：标记文件同样存在，内容 `pwned`。详见 §4 P1-1。

`yanhuoCoderEngine` 的导出助手不接受调用方自定义 argv，因此引擎路径只验证了 `.cmd` + `--version` 能启动；含 `&` / `|` / `"` 的注入 payload 是在 `spawnAcpTransport` 与 `wrapWindowsCliCommand` 上实测的。引擎与这两处使用同一套 `\"` 转义。

#### P1-2 图片限额

对当前 `yanhuo-coder/apps/acp/src/promptImages.ts` 实测：

| 用例 | 结果 |
|---|---|
| cwd 内 20 MiB `file:` URI | 抛 `PromptImageError`：`image exceeds the 4194304 byte decoded size limit`。挂钩后 `statSync` 命中该文件，`readFileSync` **未**读该文件。RSS 增量约 0.5 MiB 量级，不是上一轮的 ~20 MiB |
| 20 MiB 解码当量的超大 base64 `data` | 抛 combined 12 MiB 限额错误。挂钩 `Buffer.from` **未**对超大 base64 做 decode |
| 5 MiB 解码当量 base64（>4 MiB 且 <12 MiB） | 抛单张 4 MiB 限额错误。同样未 decode |
| cwd 内合法 `file:` PNG | 接受 |
| `..` 逃逸、cwd 外绝对路径、字面 `..` URI | 均拒绝 |

路径穿越仍被拒绝。上一轮「先完整分配再检查」在当前代码上未能复现。

#### 探针去重

独立脚本用 host-service `writeFakeAcpCli({ dualCatalog: true })` 同时返回 `configOptions` 与 `models.availableModels` / `modes.availableModes`，再调 `probeAcpAgent`：

- `ok=true`
- `modelIds=["fake-model","fake-model-2","fake-model-3"]`（无重复）
- `modeIds=["ask","auto"]`（无重复）

本复审自己的 S13 JSON 中 probe `models` 为 `fake-model` / `fake-model-2`，`modes` 为 `ask` / `auto`，无重复；`leftoverProcesses: 0`。

### 3.2 yanhuo-coder

| 命令 | 结果 |
|---|---|
| `bun run typecheck`（cwd `yanhuo-coder`） | **实际跑了**，exit 0 |
| `bun run acceptance` | **实际跑了**，exit 1。详见下表 |
| 隔离 `bun test tests/unit/tools.test.ts` | 17 pass / 3 fail（默认 5s） |
| 再跑 `bun test tests/unit/tools.test.ts --timeout 20000` | 19 pass / 1 fail |
| 单测 `-t "does not hang when a background grandchild keeps command pipes open"` | 仍失败：7299–7433ms，断言要求 `< 7000` |

acceptance 分步：

| 步骤 | 结果 |
|---|---|
| typecheck | ok |
| build windows-x64 | ok |
| unit and integration tests | **FAIL**：667 pass / 1 skip / 2 fail。失败项：`does not hang when a background grandchild keeps command pipes open`；`starts, reads, owns, and stops background commands`（5000ms timeout） |
| render tests | ok |
| 100-turn context stress | ok |
| coding benchmark mock A-G | ok |
| artifact manifest and hash integrity | ok |
| isolated binary / bundle smoke | ok |
| compiled daemon-backed ACP smoke | ok |
| no source drift during acceptance | ok |

因此 **不能** 把实现方自称的 acceptance PASS 当成本复审结论。本复审实际跑了 acceptance，结果是 FAIL。

`dist/build-manifest.json` 只读核对：三目标均为 `0.3.0`，`sourceHash` 同为 `8047fc3d…`。未交叉执行 linux 产物。

### 3.3 yanhuo-desktop

| 命令 | 结果 |
|---|---|
| `bun test src/chat-v3/customAcp.test.ts src/chat-v3/probeAcpAgent.test.ts src/trpc/router/agents/installed-chat-agents.test.ts src/chat-v3/acpLaunch.test.ts src/chat-v3/agentCli.test.ts`（cwd `packages/host-service`） | 38 pass / 0 fail。含 quoting 与 dual-catalog 去重 |
| `bun test src/harness/acp/rpcClient/rpcClient.test.ts`（cwd `packages/chat-runtime`） | 3 pass / 0 fail。仓库测试只覆盖 `&` / `\|`，不覆盖 `"` |
| renderer：`custom-acp.test.ts`、`persist-agent-acp.test.ts`、`resolveChatLaunchConfig.test.ts`、`useResolveOpenAsChat.test.ts`、`AgentAcpSection.test.tsx` | 62 pass / 0 fail |
| `bun run check:i18n` | exit 0；18 语种 Missing=0。该命令会改写 catalog，见 §2.5 |

### 3.4 yanhuo-remote-v2

环境：`GOTOOLCHAIN=go1.27.5`，`GOSUMDB=sum.golang.org`。race 另设 `CGO_ENABLED=1`，`PATH` 前置 `D:\Backup\C-Offload\w64devkit\bin`，临时目录 `C:\Users\Public\yanhuo-reaudit\gotmp`。

| 命令 | 结果 |
|---|---|
| `C:\Go\bin\go.exe vet ./...` | exit 0 |
| `go.exe test -race ./internal/control -count=1 -timeout 240s -run 'TestParseCustomAcpHarness\|TestHostHarnessPresetIDCustomAcpAndLegacy\|TestApplyCustomAcpHarnessTargetRequiresMatchingConfigID\|TestHostHarnessForConfigIgnoresBuiltinAcpEnabled\|TestSelectHostWorkspaceAgentConfigCustomAcp\|TestHostCatalogListsCustomAcpAndClaudeAcp\|TestCustomAcpEngineSwitchAndMismatch\|TestBuiltinAcpEnabledRejectsCustomAcpEngine\|TestCustomAcpHostTurnPassesHarnessAndConfig\|TestCustomAcpHostCatalogDeniesCrossTenant\|TestLegacyClaudeCodeSessionHarnessStillMatches\|TestTenantIsolationHostsAndPublish\|TestLevel5HostHarnessForPreset'` | `ok yanhuo-remote-v2/internal/control 29.329s` |

未跑 `go test ./...` 全量。

### 3.5 yanhuo-remote-v2/web

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm test` | 41 files / 539 tests pass |
| `npm run build` | **未跑** |

### 3.6 根检查与 E2E

| 命令 | 结果 |
|---|---|
| `node tools/check-desktop-trpc.mjs` | exit 0；`{calls:279, implemented:116, missing:163}`。missing 未超过 163 |
| `node tools/e2e-v3/run-e2e.mjs --only s13,s14,s15 --json %TEMP%\yanhuo-reaudit-e2e-s13-s15.json` | **3/3 PASS**，exit 0。在 acceptance 重建 windows dist 之后跑 |

本复审 E2E 时长：s13 24193ms，s14 16544ms，s15 24652ms。  
s15：`promptCapabilitiesImage: true`，mock 收到完整 `data:image/png;base64,...`，增量恢复完成。  
E2E 结束后按命令行扫描 `e2ev3-` / Fake ACP / `yanhuo.exe daemon`：**0** 残留。  
未复跑 s01–s12。

## 4. Findings

### P1-1 Windows `.cmd` 参数在含 `"` 时仍可命令注入

- 文件：
  - `yanhuo-desktop/packages/chat-runtime/src/harness/acp/rpcClient/rpcClient.ts`（`quoteWindowsCliArg` / `spawnCli`）
  - `yanhuo-desktop/packages/host-service/src/chat-v3/agentCli.ts` `quoteWindowsCliArg` / `wrapWindowsCliCommand`
  - 同样写法：`yanhuo-desktop/packages/host-service/src/chat-v3/yanhuoCoderEngine.ts`
- 现状：三处都改成始终包裹 `"..."`，所以上一轮无空格 `&` / `|` payload 已被挡住。但内部引号写成 `\"`。`cmd.exe` 不把 `\"` 当成引号转义；`/s /c` 解析时 `"` 仍会结束当前引号段，后面的 `&` 重新变成命令分隔符。
- 复现（本复审实测，惰性 shim，不展开 `%1`）：
  1. `spawnAcpTransport({ command: inert-agent.cmd, args: ['ok"&echo.pwned>C:\\Users\\Public\\yanhuo-reaudit\\...\\quote-acp.txt&echo."'] })`
  2. 产品给出的 quoted 值为 `"ok\"&echo.pwned>...\""`
  3. 标记文件被创建，内容 `pwned`
  4. `wrapWindowsCliCommand` 同一 payload 同样写出 `pwned`
- 对照：不含 `"` 的 `ok&echo.pwned>…` 与 `ok|echo.pwned>…` 本次未写出标记文件；`safe-token` 仍能传到 shim。
- 影响：与上一轮 P1-1 同类。自定义 ACP 的 `acpArgs` 与 `agents.probeAcpAgent` 的显式 `args` 仍可把「argv」变成 `cmd.exe` 文本。命令字段本身已能指向任意可执行文件，因此这不是从零到 RCE 的唯一路径；但它继续破坏「参数是 argv 而不是 shell 文本」的边界。仓库 quoting 测试只锁了 `&` / `|`，锁不住这条残留。
- 现有测试未覆盖含 `"` 的 payload。`agentCli.test.ts` 只断言 `quoteWindowsCliArg('say "hi"') === '"say \\"hi\\""'`，没有 spawn。

### P2-1 仓库 quoting 测试对残留注入给出假阴性

- `rpcClient.test.ts` 与 `agentCli.test.ts` 的 spawn 用例只使用无空格 `&` / `|`。
- 本复审这些测试全部 pass，同时独立 spawn 含 `"` payload 仍写出标记文件。
- 这是测试缺口，本身不单独构成 P1；真正的 P1 是 §4 P1-1 的实测注入。

### P2-2 `yanhuo-coder` acceptance 本复审 FAIL；孙进程管道用例稳定超过 7s 断言

- `bun run acceptance` exit 1。全量 `bun test`：667 pass / 2 fail。
- 隔离重跑后，`starts, reads, owns, and stops background commands` 与敏感环境过滤用例在 `--timeout 20000` 下可通过，更像默认 5s 预算不够。
- `does not hang when a background grandchild keeps command pipes open` 在隔离与加长 timeout 后仍失败：实测 7299ms、7368ms、7433ms，断言 `< 7000`。命令自身 `timeout_ms` 为 8000，因此这不是挂到 30s 孙进程睡眠，而是 Windows 上清理返回时间稳定略超测试阈值。
- 后续「force-kill / timeout / concurrent tree」用例在加长 timeout 的隔离跑中通过。本复审未把该 7s 超时升为 P1，但它足以让 acceptance 不能报 PASS。

### P2-3 Codex `.cmd` 启动仍使用旧的按需 quoting

- 文件：`yanhuo-desktop/packages/chat-runtime/src/harness/codex/rpcClient/rpcClient.ts`
- `quoteWindowsCliArg` 仍是：无空白且无 `"` 则原样返回。
- 上一轮 P1-1 范围是 ACP / probe / agentCli。本复审未对 Codex transport 做 spawn 复现。若 Codex 参数将来含调用方可控元字符，同一类注入仍在。

### P2-4 图片 `attachmentRoots` 仍未传入；`file:` 限额 TOCTOU 仍在

- `yanhuo-coder/apps/acp/src/server.ts` 调用 `parseAcpPromptContent(prompt, { cwd, sessionDir })`，不传 `attachmentRoots`。
- RFC 允许 URI 落在「session cwd 或已导入附件根」。当前附件根实际只有 cwd + sessionDir。
- `file:` 路径现在先 `statSync` 再读；`stat` 与 `readFileSync` 之间文件仍可能被换成更大内容，读完后才再次检查 `bytes.length`。本复审未做替换竞态实验。
- 仓库现已有 `file:` 超限与 `..` 拒绝测试；主路径桌面 `AcpAdapter` 仍发 base64 `data`。

### P2-5 旧 host 降级把任意 `NOT_FOUND` 当成缺 procedure

- 文件：`yanhuo-desktop/apps/desktop/src/renderer/lib/custom-acp/custom-acp.ts` `isAcpHostProcedureMissing`
- `code === "NOT_FOUND"` 或 HTTP 404 即返回 true。真实「config 不存在」可能被显示成「旧 host 需升级」。
- 现有测试甚至断言 `NOT_FOUND` 为 true。降级主路径有测试且通过。这是误分类，不是崩溃。

### P2-6 `custom-acp:<configId>` 不校验 UUID

- `yanhuo-desktop/packages/chat/src/core/harness/harness.ts`：非空且不含 `:` 即接受。测试仍接受 `cfg-1`。
- RFC 写明 `<configId>` 等于 `host_agent_configs.id`（UUID）。非法 id 会在 launch 时因 config 不存在失败。

### P2-7 controld `hostTRPCMethod` 未把 `agents.probeAcpAgent` 列为 POST

- 文件：`yanhuo-remote-v2/internal/control/hostagent_client.go`
- 未列入 POST 白名单的 procedure 默认 GET。probe 在 host 上是 mutation。
- 全仓检索：`yanhuo-remote-v2` 当前不调用 `probeAcpAgent`。桌面本机 tRPC 不受该函数影响。若之后 Bot/云端经 controld 转发 probe，会走错 HTTP 方法。

### P2-8 S12 leftover daemon 与 linux 实机本复审未复验

- 未跑 s12（默认 5 分钟）。s13–s15 结束后扫描为 0 残留，不能外推到 S12。
- linux-arm64 仅只读看到 manifest 版本号与 sourceHash，未做 ELF/hash 复验，也未实机执行。

## 5. 对抗审查中未证伪、且本复审确认已修好的点

- **上一轮 P1-1 的原始 payload**：无空格 `&` / `|` 经 `spawnAcpTransport` 与 `wrapWindowsCliCommand` 不再创建标记文件；安全参数仍可用。
- **上一轮 P1-2**：超大 `file:` 在 `stat` 后拒绝且未 `readFileSync`；超大 base64 在 `Buffer.from(..., "base64")` 前拒绝；`..` 仍拒绝。
- **上一轮 P2-1 探针去重**：独立 Fake CLI 双目录与本复审 S13 均无重复 model/mode id。
- **builtin `acpEnabled` 路由**：S14 `installedChatAgents` 仍给出 `claude-acp` / `codex-acp`，自定义 ACP 为 `custom-acp:<id>`。
- **probe / session 进程树清理**：本复审 S13 `leftoverProcesses: 0`；host-service 探针单测 cleanup 通过。
- **跨租户**：`TestCustomAcpHostCatalogDeniesCrossTenant` 与 tenant 测试在本复审 race 复跑中通过。
- **图片主路径**：S15 编译版 `yanhuo.exe acp --daemon` 下 mock 收到完整图片载荷。

## 6. 未执行项（诚实边界）

- 未跑 desktop 全量 `turbo test` / typecheck。
- 未跑 `go test ./...` 全量；race 仅覆盖 custom ACP + 部分 tenant 测试。
- 未跑 web `npm run build`。
- 未跑 E2E s01–s12。
- 未做 Electron 实机 UI、真实付费模型、linux-arm64 实机执行。
- 未对 Codex `.cmd` transport 做注入 spawn。
- 未把 `%LOCALAPPDATA%\Programs\YanhuoRemote` 做全量文件 hash，只做了关键文件 size/mtime 与当日 mtime 扫描。
- 未在修复后回归；本复审不改产品代码。
- `yanhuoCoderEngine` 未导出 quoting 函数，也未提供可传入 `&` / `|` / `"` argv 的导出启动助手；引擎侧只做了源码阅读和 `--version` 实启动。

## 7. 给编排器的结论

- Verdict：`REJECT`
- P0 / P1 / P2：0 / 1 / 8
- 上一轮两条 P1 的**原始复现**已被挡住，但不能据此验收：Windows `.cmd` quoting 仍用 `\"`，含 `"` 的参数经产品启动助手仍能执行额外命令。
- 退回的最低条件：按 `cmd.exe` 规则做 argv quoting（内部引号不能再用 `\"`），并用惰性 shim 实测含 `"` 的无空格 payload 不得创建标记文件；同时让 `bun run acceptance` 在本机复跑为 PASS。
- 本复审写入：工作区内只写本报告。实际还触发了 `check:i18n` catalog 重写与 acceptance 的 dist 写入，见 §2.5。
