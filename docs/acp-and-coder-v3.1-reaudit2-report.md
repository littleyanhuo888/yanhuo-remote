# ACP 通用化与 yanhuo-coder v0.3.x 第二次独立复审报告（R-Reaudit2）

- 日期：2027-01-01
- 审计角色：新的独立复审（未参与实现；目标是证伪「剩余 P1 已修复且本轮可以验收」）
- 范围：`yanhuo-desktop/`、`yanhuo-coder/`、`yanhuo-remote-v2/`、根 `tools/e2e-v3/`
- 写权限：工作区内仅本文件。产品代码、测试与 Wave 证据未被本复审当作可改对象。
- 对照：`docs/acp-and-coder-v3.1-rfc.md`、`docs/acp-and-coder-v3.1-audit-report.md`、上一轮 `docs/acp-and-coder-v3.1-reaudit-report.md`（REJECT：残留 P1 为 cmd quoting `\"`；acceptance FAIL）

## 1. Verdict

**REJECT**

上一轮点名的 Windows `.cmd` quoting 残留（内部引号写成 `\"`）本复审独立复现后确认已被挡住：当前助手使用 cmd 双写引号 `""`，惰性 shim 下无空格 `&` / `|`、`ok"&echo.pwned>MARKER&echo."`、`ok\"&echo.pwned>MARKER` 均未创建标记文件，安全参数仍能到达 shim。图片超限前完整读入/解码、以及探针双目录去重，也仍成立。

但不能据此验收。`yanhuo-coder` 的 `bun run acceptance` 本复审实测 **FAIL**。失败点不是把孙进程挂起用例的时间上限从 7000ms 抬到 12000ms 之后“变绿”，而是该用例仍保留真实的 PID 消失断言，并且该断言抓到了仍存活的孙进程。独立复现中，`run_command` 在约 3.2s 返回且 `processTreeCleanupVerified: true`，`tasklist` 仍能看到孙进程 `powershell.exe` 在执行 `Start-Sleep -Seconds 30`。RFC §4.4 要求父进程退出后孙进程不得残留，测试必须断言结束后 PID 不存在。按本轮规则，存在 P1 即必须退回。

计数：P0 = 0，P1 = 1，P2 = 7。

## 2. 红线证据

### 2.1 `%LOCALAPPDATA%\Programs\YanhuoRemote` 未被本轮修改

复审开始与结束各取一次关键文件元数据。安装根与 `resources` 做了 2027-01-01 当日 mtime 扫描。随后一次全量 recurse 完成：安装目录当日 mtime 文件数为 0。未把该目录当 cwd，未安装、未覆盖。

| 路径 | size | mtime | 备注 |
|---|---|---|---|
| `YanhuoRemote.exe` | 246024192 | 2026-12-26 12:03:54.073 | 起止一致 |
| `resources\app.asar` | 147978611 | 2026-12-26 12:03:46.201 | > 50MB |
| `resources\app` | 不存在 | — | 无网页版覆盖残留 |
| `yanhuo-v2-install.json` | 不存在 | — | |
| 安装根 / `resources` 当日 mtime | 0 项 | — | 开始与结束均为 0 |
| 安装目录全量 recurse 当日 mtime | 0 项 | — | 扫描完成，exit 0 |

### 2.2 `paradev-build/` 未改

- 目录根 mtime：2026-12-26 21:31:48.799（起止一致）
- 根目录当日 mtime：开始 0，结束 0
- `.turbo` 递归当日 mtime：0
- 全树 recurse：最新文件为 `apps\desktop\.cache\yanhuo-rc-20261227-final\SHA256SUMS.txt`，mtime 2026-12-27 13:45:52.419；2027-01-01 及之后 mtime 文件数为 0
- nested git HEAD 仍为 `99b6592dab51c96df70798e970c3567e4e685194`
- 未改该目录任何文件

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

- `yanhuo-coder`：无命中
- 桌面仍有历史 `describe.skip("codexAdapter live")`、`describe.skip("ClaudeAdapter live")`，以及大量平台条件 `skipIf`。这些不是本轮新增的无条件 skip
- quoting / probe / hang-test 相关新测试未见 skip
- acceptance 全量 `bun test` 输出 1 skip：`workspace checkpoints > restores executable-bit changes as checkpoint modifications`（`skipIf(process.platform === "win32")`）

### 2.5 本复审自身造成的非报告写入（必须披露）

独占写权限要求工作区内只写本报告。实际复跑仍产生了任务要求或验证所需的副作用：

1. `yanhuo-desktop` 的 `bun run check:i18n` 会执行 `lingui extract --overwrite` 与 `compile`。`packages/i18n/locales/en/messages.ts` mtime 变为 2027-01-01 20:16:33。
2. `yanhuo-coder` 的 `bun run acceptance` 重建了 `dist/windows-x64`，并写入 `dist/acceptance-report.json`。`windows-x64.builtAt` 变为 `2027-01-01T12:17:59.998Z`；`sourceHash` 仍为 `26e0d8e2…`。
3. 对抗复现脚本、标记目录、E2E JSON 写在 `C:\Users\Public\yanhuo-reaudit2\`。
4. Go race 使用 `GOTMPDIR/TEMP=C:\Users\Public\yanhuo-reaudit2\gotmp`。
5. 独立复现泄漏后，本复审对残留孙进程 PID 27200 执行了 `taskkill /F`，避免把 30s sleeper 留在本机。这是清理本复审自己拉起的进程，不是改产品代码。

未改产品源码。未跑 `yanhuo-remote-v2/web` 的 `npm run build`。

## 3. 独立复跑命令与实际结果

上一轮报告与 Wave 证据只作对照，不作通过依据。对抗脚本均在 `C:\Users\Public\yanhuo-reaudit2\`，通过产品模块动态 import，不改仓库文件。

### 3.1 Windows `.cmd` quoting

已阅读当前实现：

- `yanhuo-desktop/packages/chat-runtime/src/harness/acp/rpcClient/rpcClient.ts`：`quoteWindowsCliArg` 为 `` `"${arg.replaceAll('"', '""')}"` ``
- `agentCli.ts` / `yanhuoCoderEngine.ts` 复用同一导出助手
- `wrapWindowsCliCommand` 仍走 `cmd.exe /d /s /c` + `windowsVerbatimArguments`

惰性 shim 内容仅为 `@echo off` + `exit /b 0`，**不**展开 `%*` / `%~1`。

命令：

```text
bun C:\Users\Public\yanhuo-reaudit2\quote-inject.mjs
```

cwd：`yanhuo-desktop/packages/host-service`。exit 0。

产品给出的 quoted 值示例：

- 无空格 `&`：`"ok&echo.pwned>…"`
- 含 `"` payload：`"ok""&echo.pwned>…&echo."""`（双写引号，不是 `\"`）
- 安全参数：`"safe-token"`

| 路径 | payload | 标记文件 | 安全参数 |
|---|---|---|---|
| `spawnAcpTransport` | 无空格 `ok&echo.pwned>…` | **未创建** | `safe-token` 出现在 `%cmdcmdline%` |
| `spawnAcpTransport` | 无空格 `ok\|echo.pwned>…` | **未创建** | 同上 |
| `spawnAcpTransport` | `ok"&echo.pwned>MARKER&echo."` | **未创建** | 同上 |
| `spawnAcpTransport` | `ok\"&echo.pwned>MARKER` | **未创建** | 同上 |
| `wrapWindowsCliCommand` + `spawnSync(..., windowsVerbatimArguments: true)` | 同上四条 | **未创建** | `safe-token` 被识别 |

加测 `quote-extra.mjs`：`^`、`>`、payload 内 `""`、尾部 `\"`、单独嵌入 `"` 等，标记文件同样未创建。上一轮残留的含 `"` 注入本复审未能复现。

仓库测试：

| 命令 | 结果 |
|---|---|
| `bun test src/harness/acp/rpcClient/rpcClient.test.ts`（cwd `packages/chat-runtime`） | 3 pass / 0 fail。现已覆盖含 `"` 与 `\"` payload |
| `bun test src/chat-v3/agentCli.test.ts` 等（见 §3.4） | quoting spawn 用例 pass |

### 3.2 图片限额

命令：`bun C:\Users\Public\yanhuo-reaudit2\image-limits.mjs`（cwd `yanhuo-coder`）。exit 0。挂钩 `fs.statSync` / `fs.readFileSync` / `Buffer.from`。

| 用例 | 结果 |
|---|---|
| cwd 内 20 MiB `file:` URI | 抛 `PromptImageError`：`image exceeds the 4194304 byte decoded size limit`。`statSync` 命中该文件，`readFileSync` **未**读该文件。RSS 增量 491520 字节，不是整文件 20 MiB |
| 20 MiB 解码当量超大 base64 `data` | 抛 combined 12 MiB 限额错误。超大 base64 **未**进入 `Buffer.from(..., "base64")`。RSS 增量 86016 字节 |
| 5 MiB 解码当量 base64（>4 MiB 且 <12 MiB） | 抛单张 4 MiB 限额错误。同样未 decode |
| cwd 内合法 `file:` PNG | 接受 |
| `..` 逃逸、cwd 外绝对路径、字面 `..` URI | 均拒绝 |

路径穿越仍被拒绝。上一轮「先完整分配再检查」在当前代码上未能复现。

### 3.3 探针去重

命令：`bun C:\Users\Public\yanhuo-reaudit2\probe-dedup.mjs`（cwd host-service）。独立脚本用 `writeFakeAcpCli({ dualCatalog: true })` 同时返回 `configOptions` 与 `models.availableModels` / `modes.availableModes`，再调 `probeAcpAgent`：

- `ok=true`
- `modelIds=["fake-model","fake-model-2","fake-model-3"]`（无重复）
- `modeIds=["ask","auto"]`（无重复）
- cleanup step `ok=true`

本复审自己的 S13 JSON 中 probe `models` 为 `fake-model` / `fake-model-2`，`modes` 为 `ask` / `auto`，无重复；`leftoverProcesses: 0`。S13 在记录该字段前已断言 Fake ACP PID / 子 PID / 命令行残留为 0。

### 3.4 yanhuo-coder typecheck / acceptance / 孙进程断言

| 命令 | 结果 |
|---|---|
| `bun run typecheck`（cwd `yanhuo-coder`） | **实际跑了**，exit 0 |
| `bun run acceptance` | **实际跑了**，exit 1。详见下表 |
| 隔离 `bun test tests/unit/tools.test.ts -t "does not hang when a background grandchild keeps command pipes open"` | 多次 pass，耗时约 5062–7007ms；5 个 expect 仍包含 `processExists(grandchildPid) === false` |
| 全文件 `bun test tests/unit/tools.test.ts` | **两次均 FAIL**。失败断言是 `expect(processExists(grandchildPid)).toBe(false)`，实测 `Received: true`。耗时 3508.76ms 与 3427.03ms，远低于 12000ms 上限 |
| 独立脚本：先跑一条普通 powershell `run_command`，再跑 hang-test 同款 `hold-pipes.ps1` | `elapsedMs=3230`，`exitCode=0`，`timedOut=false`，**`processTreeCleanupVerified: true`**，孙 PID 27200 的 `processExists===true`，`tasklist` 显示 `powershell.exe` 27200 仍在；1s 后仍在。命令行：`Start-Sleep -Seconds 30` |

acceptance 分步：

| 步骤 | 结果 |
|---|---|
| typecheck | ok |
| build windows-x64 | ok |
| unit and integration tests | **FAIL**：668 pass / 1 skip / 1 fail。失败项：`does not hang when a background grandchild keeps command pipes open`（3854.39ms） |
| render tests | ok |
| 100-turn context stress | ok |
| coding benchmark mock A-G | ok |
| artifact manifest and hash integrity | ok |
| isolated binary / bundle smoke | ok |
| compiled daemon-backed ACP smoke | ok |
| no source drift during acceptance | ok |

因此 **不能** 把实现方自称的 acceptance PASS 当成本复审结论。本复审实际跑了 acceptance，结果是 FAIL。

关于「把上限从 7000ms 抬到 12000ms 是否还留下真实 PID 断言、有没有掩盖泄漏」：

- 源码仍断言 `Date.now() - started < 12000`，并且仍断言 `processExists(grandchildPid) === false`。PID 断言没有被删掉。
- 本复审看到的失败耗时约 3.4–3.9s，失败原因是 PID 仍在，不是超过 12s。
- 隔离跑该用例时，命令返回后 PID 常常已经消失，用例可以通过。全文件顺序或先跑过一条 powershell 命令后，孙进程可以在 `run_command` 已返回、且 cleanup 自称 verified 之后继续存活。
- 因此 12000ms 上限本身没有把这次失败“测绿”；真正的问题是孙进程泄漏，以及 cleanup 校验与 `tasklist` 不一致。把时间上限抬高不能修复该泄漏。

`dist/build-manifest.json` 只读核对：三目标均为 `0.3.0`，`sourceHash` 同为 `26e0d8e2…`。未交叉执行 linux 产物。

### 3.5 yanhuo-desktop

| 命令 | 结果 |
|---|---|
| `bun test src/chat-v3/customAcp.test.ts src/chat-v3/probeAcpAgent.test.ts src/trpc/router/agents/installed-chat-agents.test.ts src/chat-v3/acpLaunch.test.ts src/chat-v3/agentCli.test.ts`（cwd `packages/host-service`） | 38 pass / 0 fail。含 quoting spawn 与 dual-catalog 去重 |
| `bun test src/harness/acp/rpcClient/rpcClient.test.ts`（cwd `packages/chat-runtime`） | 3 pass / 0 fail |
| `bun run check:i18n` | exit 0；18 语种 Missing=0。该命令会改写 catalog，见 §2.5 |

未跑 renderer 全量测试。本轮任务清单要求的是 quoting/probe 测试与 `check:i18n`。

### 3.6 yanhuo-remote-v2

环境：`GOTOOLCHAIN=go1.27.5`，`GOSUMDB=sum.golang.org`。race 另设 `CGO_ENABLED=1`，`PATH` 前置 `D:\Backup\C-Offload\w64devkit\bin`，临时目录 `C:\Users\Public\yanhuo-reaudit2\gotmp`。

| 命令 | 结果 |
|---|---|
| `C:\Go\bin\go.exe vet ./...` | exit 0 |
| `go.exe test -race ./internal/control -count=1 -timeout 240s -run 'TestParseCustomAcpHarness\|TestHostHarnessPresetIDCustomAcpAndLegacy\|TestApplyCustomAcpHarnessTargetRequiresMatchingConfigID\|TestHostHarnessForConfigIgnoresBuiltinAcpEnabled\|TestSelectHostWorkspaceAgentConfigCustomAcp\|TestHostCatalogListsCustomAcpAndClaudeAcp\|TestCustomAcpEngineSwitchAndMismatch\|TestBuiltinAcpEnabledRejectsCustomAcpEngine\|TestCustomAcpHostTurnPassesHarnessAndConfig\|TestCustomAcpHostCatalogDeniesCrossTenant\|TestLegacyClaudeCodeSessionHarnessStillMatches\|TestTenantIsolationHostsAndPublish\|TestLevel5HostHarnessForPreset'` | `ok yanhuo-remote-v2/internal/control 19.838s` |

未跑 `go test ./...` 全量。

### 3.7 根检查与 E2E

| 命令 | 结果 |
|---|---|
| `node tools/check-desktop-trpc.mjs` | exit 0；`{calls:279, implemented:116, missing:163}`。missing 未超过 163 |
| `node tools/e2e-v3/run-e2e.mjs --only s13,s14,s15 --json C:\Users\Public\yanhuo-reaudit2\e2e-s13-s15.json` | **3/3 PASS**，exit 0。在 acceptance 重建 windows dist 之后跑。当时 `yanhuo.exe` mtime 为 2027-01-01 20:17:58 |

本复审 E2E 时长：s13 17506ms，s14 13047ms，s15 20753ms。  
s15：`promptCapabilitiesImage: true`，mock 收到完整 `data:image/png;base64,...`，增量恢复完成。  
E2E 结束后按命令行扫描 `e2ev3-` / Fake ACP / `yanhuo.exe daemon` / `hold-pipes` / `Start-Sleep -Seconds 30`：**0** 残留。  
未复跑 s01–s12。

## 4. Findings

### P1-1 Windows `run_command` 在 leader 退出后仍可留下孙进程，且 cleanup 自称 verified

- 文件：
  - `yanhuo-coder/packages/tools/src/command.ts`（leader 退出后的进程树清理与 `processTreeCleanupVerified`）
  - `yanhuo-coder/tests/unit/tools.test.ts` 用例 `does not hang when a background grandchild keeps command pipes open`
- RFC §4.4：父进程退出后孙进程不得残留；测试必须真实 spawn Windows 子进程+孙进程并断言结束后 PID 不存在。
- 现状：时间上限已从 7000ms 改为 12000ms，但 PID 消失断言仍在。acceptance 与两次全文件 `tools.test.ts` 都死在该 PID 断言上，不是死在 12s 超时。
- 独立复现（本复审实测）：
  1. 先执行一条普通 powershell `run_command`
  2. 再执行与单测相同的 `hold-pipes.ps1`（leader 立刻退出，孙进程 `Start-Sleep -Seconds 30`）
  3. `run_command` 3230ms 返回，`exitCode=0`，`timedOut=false`，`processTreeCleanupVerified=true`
  4. 孙 PID 27200 仍被 `processExists` 与 `tasklist` 判定存活，命令行是 `Start-Sleep -Seconds 30`
- 对照：单独隔离跑 hang-test 时，多次在返回后看不到该 PID，用例可以通过。泄漏与执行顺序/前序 powershell 命令有关，但不是“偶发到可以忽略”：acceptance 全量 `bun test` 与两次 `tools.test.ts` 全文件都失败。
- 影响：命令工具在 Windows 上可以把仍在运行的孙进程留给后续步骤，同时向调用方报告清理已验证。这违反 RFC 的零残留要求，也让 acceptance 不能报 PASS。
- 12000ms 上限没有掩盖该泄漏；它只是让“清理较慢但 PID 已消失”的路径更容易通过。当前失败路径是 PID 仍在。

### P2-1 Codex `.cmd` 启动仍使用旧的按需 quoting 与 `\"`

- 文件：`yanhuo-desktop/packages/chat-runtime/src/harness/codex/rpcClient/rpcClient.ts`
- `quoteWindowsCliArg` 仍是：无空白且无 `"` 则原样返回；内部引号写成 `\"`。
- 上一轮 P1 范围是 ACP / probe / agentCli。本复审未对 Codex transport 做 spawn 复现。ACP 主路径已改用 `""`。若 Codex 参数将来含调用方可控元字符，同一类注入仍在。

### P2-2 图片 `attachmentRoots` 仍未传入；`file:` 限额 TOCTOU 仍在

- `yanhuo-coder/apps/acp/src/server.ts` 调用 `parseAcpPromptContent(prompt, { cwd, sessionDir })`，不传 `attachmentRoots`。
- RFC 允许 URI 落在「session cwd 或已导入附件根」。当前附件根实际只有 cwd + sessionDir。
- `file:` 路径现在先 `statSync` 再读；`stat` 与 `readFileSync` 之间文件仍可能被换成更大内容。本复审未做替换竞态实验。
- 主路径桌面 `AcpAdapter` 仍发 base64 `data`。

### P2-3 旧 host 降级把任意 `NOT_FOUND` 当成缺 procedure

- 文件：`yanhuo-desktop/apps/desktop/src/renderer/lib/custom-acp/custom-acp.ts` `isAcpHostProcedureMissing`
- `code === "NOT_FOUND"` 或 HTTP 404 即返回 true。真实「config 不存在」可能被显示成「旧 host 需升级」。
- 本复审未重跑 renderer 测试。这是误分类，不是崩溃。

### P2-4 `custom-acp:<configId>` 不校验 UUID

- `yanhuo-desktop/packages/chat/src/core/harness/harness.ts`：非空且不含 `:` 即接受。
- RFC 写明 `<configId>` 等于 `host_agent_configs.id`（UUID）。非法 id 会在 launch 时因 config 不存在失败。

### P2-5 controld `hostTRPCMethod` 未把 `agents.probeAcpAgent` 列为 POST

- 文件：`yanhuo-remote-v2/internal/control/hostagent_client.go`
- 未列入 POST 白名单的 procedure 默认 GET。probe 在 host 上是 mutation。
- 全仓检索：`yanhuo-remote-v2` 当前不调用 `probeAcpAgent`。桌面本机 tRPC 不受该函数影响。若之后 Bot/云端经 controld 转发 probe，会走错 HTTP 方法。

### P2-6 hang-test 隔离跑与全文件跑结果不一致

- 隔离跑多次 PASS；全文件 `tools.test.ts` 两次 FAIL。
- 这说明泄漏依赖前序命令或进程枚举时序。单靠隔离重跑 hang-test 会得到假阴性。
- 本条是测试观察，真正的 P1 是 §4 P1-1 的存活孙进程。

### P2-7 S12 leftover daemon 与 linux 实机本复审未复验

- 未跑 s12（默认 5 分钟）。s13–s15 结束后扫描为 0 残留，不能外推到 S12。
- linux-arm64 仅只读看到 manifest 版本号与 sourceHash，未做 ELF/hash 复验，也未实机执行。

## 5. 对抗审查中未证伪、且本复审确认已修好的点

- **上一轮残留 P1（cmd `\"` quoting）**：当前助手使用 `""`。无空格 `&` / `|`、`ok"&echo.pwned>MARKER&echo."`、`ok\"&echo.pwned>MARKER` 经 `spawnAcpTransport` 与 `wrapWindowsCliCommand` 均未创建标记文件；安全参数仍可用。
- **上一轮图片 P1**：超大 `file:` 在 `stat` 后拒绝且未 `readFileSync`；超大 base64 在 decode 前拒绝；`..` 仍拒绝。
- **探针去重**：独立 Fake CLI 双目录与本复审 S13 均无重复 model/mode id。
- **builtin ACP 路由**：S14 `installedChatAgents` 仍给出 `claude-acp` / `codex-acp`，自定义 ACP 为 `custom-acp:<id>`。
- **probe / session 进程树清理（ACP 路径）**：本复审 S13 `leftoverProcesses: 0`；host-service 探针单测 cleanup 通过。这不能外推到 coder `run_command` 孙进程路径。
- **跨租户**：`TestCustomAcpHostCatalogDeniesCrossTenant` 与 tenant 测试在本复审 race 复跑中通过。
- **图片主路径**：S15 编译版 `yanhuo.exe acp --daemon` 下 mock 收到完整图片载荷。

## 6. 未执行项（诚实边界）

- 未跑 desktop 全量 `turbo test` / typecheck，也未跑 renderer 五件套。
- 未跑 `go test ./...` 全量；race 仅覆盖 custom ACP + 部分 tenant 测试。
- 未跑 web `npm run typecheck` / `npm test` / `npm run build`。
- 未跑 E2E s01–s12。
- 未做 Electron 实机 UI、真实付费模型、linux-arm64 实机执行。
- 未对 Codex `.cmd` transport 做注入 spawn。
- 未把 `%LOCALAPPDATA%\Programs\YanhuoRemote` 与 `paradev-build/` 做全量文件 hash。全树当日 mtime recurse 已完成，结果为 0。
- 未在修复后回归；本复审不改产品代码。
- `yanhuoCoderEngine` 未单独传入 `&` / `|` / `"` argv 做 spawn；它复用已实测的 `quoteWindowsCliArg`。引擎路径本身只做了源码阅读。

## 7. 给编排器的结论

- Verdict：`REJECT`
- P0 / P1 / P2：0 / 1 / 7
- 上一轮退回的 cmd quoting P1 本复审未能再复现；图片限额与探针去重也仍成立。
- 不能验收的原因：Windows `run_command` 在 leader 退出后仍可留下孙进程，cleanup 还报告 verified；`bun run acceptance` 本复审实测 FAIL。把 hang-test 上限从 7000ms 抬到 12000ms 之后，PID 消失断言仍在，并且正是该断言失败。
- 退回的最低条件：`run_command` 在 Windows 上于返回前真正杀掉并确认孙 PID 消失，且 `processTreeCleanupVerified` 不得在孙进程仍存活时为 true；随后 `bun run acceptance` 与全文件 `tools.test.ts` 在本机复跑为 PASS。隔离单跑 hang-test 通过不足以关闭本条。
- 本复审写入：工作区内只写本报告。实际还触发了 `check:i18n` catalog 重写与 acceptance 的 dist 写入，见 §2.5。
