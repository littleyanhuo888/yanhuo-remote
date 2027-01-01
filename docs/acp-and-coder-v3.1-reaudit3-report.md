# ACP 通用化与 yanhuo-coder v0.3.x 第三次独立复审报告（R-Reaudit3）

- 日期：2027-01-01
- 审计角色：新的独立复审（未参与实现；目标是证伪「剩余 P1 已修复且本轮可以验收」）
- 范围：`yanhuo-desktop/`、`yanhuo-coder/`、`yanhuo-remote-v2/`、根 `tools/e2e-v3/`
- 写权限：工作区内仅本文件。产品代码、测试与 Wave 证据未被本复审当作可改对象。
- 对照：`docs/acp-and-coder-v3.1-rfc.md`、上一轮 `docs/acp-and-coder-v3.1-reaudit2-report.md`（REJECT：Windows `run_command` 在返回后仍留下孙进程，且 `processTreeCleanupVerified=true`）

## 1. Verdict

**ACCEPT-WITH-CONCERNS**

上一轮点名的剩余 P1 本复审未能再复现。独立脚本先跑一条普通 PowerShell `run_command`，再跑与单测相同的 `hold-pipes.ps1`（leader 立刻退出，孙进程 `Start-Sleep -Seconds 30`）。`run_command` 返回后孙 PID 已消失；`processTreeCleanupVerified===true` 时 `processExists` 与 CIM 均判定该 PID 不存在。同一路径连跑 4 轮均无泄漏。`bun test tests/unit/tools.test.ts` 第 1、第 3 次全文件 PASS；`bun run acceptance` 本复审实测 PASS。Windows `.cmd` quoting 仍使用 `""`，惰性 shim 下 `&` / `|` / `"` payload 未写出标记文件。超大 `file:` / base64 图片仍在完整读入或 decode 前被拒绝。

但不能报无保留 ACCEPT。`tools.test.ts` 第 2 次全文件跑 FAIL，失败点不是 hang-test 的 PID 消失断言，而是另外两条进程树用例：`enumerateProcessTree` 当时看不到仍存活的孙 PID，以及并发 background 取消 A 后 B 的孙 PID 被判定已消失。这两条在随后的隔离重跑、独立 CIM 复现和全文件第 3 次中均通过，本复审未能把它们稳定复现成产品泄漏或串杀。另有若干上一轮已记录的 P2 仍在。按本轮规则，仅剩 P2 时结论为 ACCEPT-WITH-CONCERNS。

计数：P0 = 0，P1 = 0，P2 = 8。

## 2. 红线证据

### 2.1 `%LOCALAPPDATA%\Programs\YanhuoRemote` 未被本轮修改

复审开始与结束各取一次关键文件元数据，并对安装目录做全量 recurse 当日 mtime 扫描。未把该目录当 cwd，未安装、未覆盖。

| 路径 | size | mtime | 备注 |
|---|---|---|---|
| `YanhuoRemote.exe` | 246024192 | 2026-12-26 12:03:54.073 | 起止一致 |
| `resources\app.asar` | 147978611 | 2026-12-26 12:03:46.201 | > 50MB |
| `resources\app` | 不存在 | — | 无网页版覆盖残留 |
| `yanhuo-v2-install.json` | 不存在 | — | |
| 安装目录全量 recurse 当日 mtime | 0 项 | — | 开始与结束均为 0 |

### 2.2 `paradev-build/` 未改

- 目录根 mtime：2026-12-26 21:31:48.799（起止一致）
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
- 桌面仍有历史 `describe.skip("codexAdapter live")`、`describe.skip("ClaudeAdapter live")`。这些不是本轮新增的无条件 skip
- hang-test / quoting / probe 相关测试未见 skip
- `yanhuo-coder` 仍有平台条件 `test.skipIf(...)`，例如 `workspace checkpoints > restores executable-bit changes as checkpoint modifications`（`skipIf(process.platform === "win32")`）。这不是本轮新增的无条件 skip

hang-test 源码仍断言 `processExists(grandchildPid)===false`。新增用例 `prior PowerShell command does not hide a later Start-Process grandchild` 同样断言 PID 消失；若 `processTreeCleanupVerified===true` 会再断言一次 PID 消失。未见改成 skip 或只检查超时。

### 2.5 本复审自身造成的非报告写入（必须披露）

独占写权限要求工作区内只写本报告。实际复跑仍产生了任务要求或验证所需的副作用：

1. `yanhuo-desktop` 的 `bun run check:i18n` 会执行 `lingui extract --overwrite` 与 `compile`。`packages/i18n/locales/en/messages.ts` mtime 变为 2027-01-01 21:38:32.575。
2. `yanhuo-coder` 的 `bun run acceptance` 重建了 `dist/windows-x64`，并写入 `dist/acceptance-report.json`。`windows-x64.builtAt` 变为 `2027-01-01T13:38:50.857Z`；`sourceHash` 仍为 `2a7c11327a228b5b6435f9b8bb5ec5fdc558431c7b5afd743bb24df60edccb37`。`yanhuo.exe` mtime 变为 2027-01-01 21:38:49.381。
3. 对抗复现脚本、标记目录、E2E JSON 写在 `C:\Users\Public\yanhuo-reaudit3\`。
4. 孤儿范围复现结束后，本复审对自己拉起的无关 sleeper PID 执行了 `taskkill /F`，避免把 45s sleeper 留在本机。这是清理本复审自己拉起的进程，不是改产品代码。

未改产品源码。未跑 `yanhuo-remote-v2/web` 的 `npm run build`。

## 3. 独立复跑命令与实际结果

上一轮报告与 Wave 证据只作对照，不作通过依据。对抗脚本均在 `C:\Users\Public\yanhuo-reaudit3\`，通过产品模块动态 import，不改仓库文件。隔离单跑 hang-test 通过不足以关闭上一轮 P1；本复审以全文件 `tools.test.ts`、acceptance 全量 `bun test`、以及「先前 PowerShell 命令 + hold-pipes 孙进程」独立复现为准。

### 3.1 Windows 孙进程清理（上一轮剩余 P1）

已阅读当前实现：`yanhuo-coder/packages/tools/src/command.ts`。leader 退出后会保留存活期间的 lineage snapshot，并用 `adoptOrphansFromSeenParents` / `adoptOrphansWithSeenPids` 收养父进程已退出的后代；`stopWindowsProcessTree` 改为 fresh WMI snapshot，再 `taskkill /T /F`。`executeCommand` 在 Windows 上还会做最终 descendant scan，若仍有 live PID 则把 `verified` 置 false。

测试断言（只读核对，未改）：

- `does not hang when a background grandchild keeps command pipes open`：仍 `expect(processExists(grandchildPid)).toBe(false)`，时间上限 12000ms
- `prior PowerShell command does not hide a later Start-Process grandchild`：仍断言 PID 消失；`processTreeCleanupVerified===true` 时再次断言 PID 消失

| 命令 | 结果 |
|---|---|
| `bun test tests/unit/tools.test.ts` 第 1 次 | **21 pass / 0 fail**，78.37s。hang-test 8846.40ms；prior-PowerShell 用例 13604.93ms |
| `bun test tests/unit/tools.test.ts` 第 2 次 | **19 pass / 2 fail**，71.35s。hang-test 与 prior-PowerShell 用例均 pass。失败项见 §4 P2-6 |
| `bun test tests/unit/tools.test.ts` 第 3 次 | **21 pass / 0 fail**，84.96s。hang-test 10882.72ms；prior-PowerShell 用例 15502.61ms |
| 隔离 hang-test | pass，9493.78ms。仅作对照，不作为关闭 P1 的依据 |
| 隔离 prior-PowerShell 用例 | pass，15776.65ms |
| 独立脚本：先 `Write-Output warmup-prior-powershell`，再 hold-pipes | `elapsedMs=10866`，`exitCode=0`，`timedOut=false`，**`cleanupVerified: true`**，孙 PID 38856 的 `processExists===false`，tasklist 无匹配；1s 后仍不存在 |
| 独立 4 轮循环：每轮先 warmup PowerShell，再 hold-pipes | 4/4 孙 PID 消失；`cleanupVerified` 均为 true；`anyLeak=false`。耗时 11582 / 6976 / 8696 / 11939ms |
| 独立孤儿范围：先拉起无关 Start-Process sleeper（父进程已退出），再跑 hold-pipes `run_command` | 命令孙 PID 41660 消失；无关孤儿 PID 21948 仍存活。`cleanupVerified=true` |

上一轮独立复现中的「返回后孙进程仍在、cleanup 自称 verified」本复审未能再复现。第 2 次全文件失败没有打在 hang-test 的 PID 断言上。

### 3.2 Windows `.cmd` quoting

已阅读当前实现：

- `yanhuo-desktop/packages/chat-runtime/src/harness/acp/rpcClient/rpcClient.ts`：`quoteWindowsCliArg` 为 `` `"${arg.replaceAll('"', '""')}"` ``
- `agentCli.ts` / `yanhuoCoderEngine.ts` 复用同一导出助手
- `wrapWindowsCliCommand` 仍走 `cmd.exe /d /s /c` + `windowsVerbatimArguments`

惰性 shim 内容仅为 `@echo off` + `exit /b 0`，**不**展开 `%*` / `%~1`。

命令：

```text
bun C:\Users\Public\yanhuo-reaudit3\quote-inject.mjs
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

仓库测试：

| 命令 | 结果 |
|---|---|
| `bun test src/harness/acp/rpcClient/rpcClient.test.ts`（cwd `packages/chat-runtime`） | 3 pass / 0 fail |
| `bun test src/chat-v3/agentCli.test.ts` 等（见 §3.5） | quoting spawn 用例 pass |

### 3.3 图片限额

命令：`bun C:\Users\Public\yanhuo-reaudit3\image-limits.mjs`（cwd `yanhuo-coder`）。exit 0。挂钩 `fs.statSync` / `fs.readFileSync` / `Buffer.from`。

| 用例 | 结果 |
|---|---|
| cwd 内 20 MiB `file:` URI | 抛 `PromptImageError`：`image exceeds the 4194304 byte decoded size limit`。`statSync` 命中该文件，`readFileSync` **未**读该文件。RSS 增量 86016 字节，不是整文件 20 MiB |
| 20 MiB 解码当量超大 base64 `data` | 抛 combined 12 MiB 限额错误。超大 base64 **未**进入 `Buffer.from(..., "base64")`。RSS 增量 0 |
| 5 MiB 解码当量 base64（>4 MiB 且 <12 MiB） | 抛单张 4 MiB 限额错误。同样未 decode |
| cwd 内合法 `file:` PNG | 接受 |
| `..` 逃逸、cwd 外绝对路径、字面 `..` URI | 均拒绝 |

路径穿越仍被拒绝。上一轮「先完整分配再检查」在当前代码上未能复现。

### 3.4 yanhuo-coder typecheck / acceptance

| 命令 | 结果 |
|---|---|
| `bun run typecheck`（cwd `yanhuo-coder`） | **实际跑了**，exit 0 |
| `bun run acceptance` | **实际跑了**，exit 0。`[acceptance] PASS (v0.3.0)` |

acceptance 分步：

| 步骤 | 结果 |
|---|---|
| typecheck | ok（5957ms） |
| build windows-x64 | ok（2609ms） |
| unit and integration tests | ok（442841ms） |
| render tests | ok |
| 100-turn context stress | ok |
| coding benchmark mock A-G | ok |
| artifact manifest and hash integrity | ok |
| isolated binary / bundle smoke | ok |
| compiled daemon-backed ACP smoke | ok |
| no source drift during acceptance | ok |

`dist/acceptance-report.json`：`ok: true`，`sourceHash` 为 `2a7c11327a228b5b6435f9b8bb5ec5fdc558431c7b5afd743bb24df60edccb37`，与任务给出的当前 claimed sourceHash 一致。`dist/build-manifest.json` 三目标均为 `0.3.0`，`sourceHash` 同为该值。未交叉执行 linux 产物。

因此上一轮本机 acceptance FAIL 的结论，本复审不能再沿用。本复审实际跑了 acceptance，结果是 PASS。

### 3.5 yanhuo-desktop

| 命令 | 结果 |
|---|---|
| `bun test src/chat-v3/customAcp.test.ts src/chat-v3/probeAcpAgent.test.ts src/trpc/router/agents/installed-chat-agents.test.ts src/chat-v3/acpLaunch.test.ts src/chat-v3/agentCli.test.ts`（cwd `packages/host-service`） | 38 pass / 0 fail。含 quoting spawn 与 dual-catalog 去重 |
| `bun test src/harness/acp/rpcClient/rpcClient.test.ts`（cwd `packages/chat-runtime`） | 3 pass / 0 fail |
| `bun run check:i18n` | exit 0；18 语种 Missing=0。该命令会改写 catalog，见 §2.5 |
| 独立 `probe-dedup.mjs`（Fake CLI `dualCatalog: true`） | `ok=true`；models `fake-model` / `fake-model-2` / `fake-model-3`；modes `ask` / `auto`；无重复；cleanup step `ok=true` |

未跑 renderer 全量测试。本轮任务清单要求的是 quoting/probe 测试与 `check:i18n`。

### 3.6 yanhuo-remote-v2

环境：`GOTOOLCHAIN=go1.27.5`，`GOSUMDB=sum.golang.org`，`C:\Go\bin\go.exe`。

| 命令 | 结果 |
|---|---|
| `C:\Go\bin\go.exe vet ./...` | exit 0 |
| `go.exe test ./internal/control -count=1 -timeout 240s -run 'TestParseCustomAcpHarness\|TestHostHarnessPresetIDCustomAcpAndLegacy\|TestApplyCustomAcpHarnessTargetRequiresMatchingConfigID\|TestHostHarnessForConfigIgnoresBuiltinAcpEnabled\|TestSelectHostWorkspaceAgentConfigCustomAcp\|TestHostCatalogListsCustomAcpAndClaudeAcp\|TestCustomAcpEngineSwitchAndMismatch\|TestBuiltinAcpEnabledRejectsCustomAcpEngine\|TestCustomAcpHostTurnPassesHarnessAndConfig\|TestCustomAcpHostCatalogDeniesCrossTenant\|TestLegacyClaudeCodeSessionHarnessStillMatches\|TestTenantIsolationHostsAndPublish\|TestLevel5HostHarnessForPreset'` | `ok yanhuo-remote-v2/internal/control 1.871s` |

本轮任务要求 focused custom ACP tests，未强制 `-race`。未跑 `go test ./...` 全量，也未复跑 race。

### 3.7 根检查与 E2E

| 命令 | 结果 |
|---|---|
| `node tools/check-desktop-trpc.mjs` | exit 0；`{calls:279, implemented:116, missing:163}`。missing 未超过 163 |
| `node tools/e2e-v3/run-e2e.mjs --only s13,s14,s15 --json C:\Users\Public\yanhuo-reaudit3\e2e-s13-s15.json` | **3/3 PASS**，exit 0。在 acceptance 重建 windows dist 之后跑。当时 `yanhuo.exe` mtime 为 2027-01-01 21:38:49 |

本复审 E2E 时长：s13 17709ms，s14 12646ms，s15 20705ms。  
s13：`custom-acp:<uuid>`，probe models/modes 无重复，`leftoverProcesses: 0`。  
s14：`installedChatAgents` 含 `claude-acp` / `codex-acp` 与 `custom-acp:<id>`。  
s15：`promptCapabilitiesImage: true`，mock 收到完整 `data:image/png;base64,...`，增量恢复完成。  
E2E 结束后按命令行扫描 `e2ev3-` / Fake ACP / `yanhuo.exe daemon` / `hold-pipes` / `Start-Sleep -Seconds 30|45|60`：**0** 残留。  
未复跑 s01–s12。

## 4. Findings

### P2-1 Codex `.cmd` 启动仍使用旧的按需 quoting 与 `\"`

- 文件：`yanhuo-desktop/packages/chat-runtime/src/harness/codex/rpcClient/rpcClient.ts`
- `quoteWindowsCliArg` 仍是：无空白且无 `"` 则原样返回；内部引号写成 `\"`。
- 上一轮 P1 范围是 ACP / probe / agentCli。本复审未对 Codex transport 做 spawn 复现。ACP 主路径已改用 `""`。若 Codex 参数将来含调用方可控元字符，同一类注入仍在。

### P2-2 图片 `attachmentRoots` 仍未传入；`file:` 限额 TOCTOU 仍在

- `yanhuo-coder/apps/acp/src/server.ts` 调用 `parseAcpPromptContent(prompt, { cwd: session.cwd, sessionDir })`，不传 `attachmentRoots`。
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

### P2-6 `tools.test.ts` 全文件第 2 次失败，随后未能稳定复现

- 第 2 次全文件 `bun test tests/unit/tools.test.ts`：19 pass / 2 fail。
- 失败 1：`force-kills direct child and grandchild trees, then verifies no survivors`。`processExists(grandchildPid)===true`，但 `enumerateProcessTree(direct.pid)?.has(grandchildPid)` 为 false。这是枚举看不见仍存活孙进程，不是 hang-test 泄漏。
- 失败 2：`concurrent background tasks cancel only their own child+grandchild tree`。停掉 A 后 `processExists(childB)===true`，但 `processExists(grandB)===false`。
- 同一次跑里，两条 hang-test / prior-PowerShell PID 消失断言都通过。失败后扫描 `Start-Sleep` / `hold-pipes` 残留为 0。
- 随后隔离重跑这两条失败用例均 pass；独立 CIM 并发隔离脚本连跑 2 次，foreground 与 background 都保持 B 树存活；独立 `enumerateProcessTree` 脚本在孙进程仍存活时能看到该 PID，`stopProcessTree` 后 PID 消失；全文件第 3 次 21 pass。
- 因此本复审不能把第 2 次失败升级为已证实的 P1 泄漏或串杀，但全文件进程树测试仍不够稳。`enumerateProcessTree` 走可缓存的 WMI snapshot（250ms），background `rememberedRows` 会 merge 全表 snapshot；这些实现细节增加了时序敏感面。
- 上一轮「hang-test 隔离跑与全文件跑结果不一致」本复审未再看到：三次全文件跑里 hang-test 都 pass。

### P2-7 hang-test 12000ms 上限余量偏紧

- 全文件第 3 次 hang-test 耗时 10882.72ms；独立 4 轮循环最慢 11939ms，均低于 12000ms，但已接近上限。
- prior-PowerShell 用例本身不断言 12000ms，全文件第 1/3 次分别耗时 13604.93ms / 15502.61ms，隔离跑 15776.65ms。WMI 多次 fresh snapshot 会把正确清理路径拉长。
- 本条是时序余量，不是 PID 仍存活。第 2 次失败也不是超过 12s。

### P2-8 S12 leftover daemon 与 linux 实机本复审未复验

- 未跑 s12（默认 5 分钟）。s13–s15 结束后扫描为 0 残留，不能外推到 S12。
- linux-arm64 仅只读看到 manifest 版本号与 sourceHash，未做 ELF/hash 复验，也未实机执行。
- 本轮 Go focused tests 未加 `-race`。

补充观察（未单列为更高优先级）：`adoptOrphansWithSeenPids` 在 `recent && parentGone` 时，只要 PID 或 PPID 出现在命令期间见过的全表 `seenPids` 中就会收养。本复审用「无关已孤儿化 sleeper + 随后 hold-pipes run_command」做了一次范围检查，无关孤儿存活。一次通过不能证明该收养条件在所有并发负载下都不会误伤，故记入 P2-6 的时序/范围关注，不升为 P1。

## 5. 对抗审查中未证伪、且本复审确认已修好或仍成立的点

- **上一轮剩余 P1（Windows 孙进程泄漏且 cleanup 自称 verified）**：独立「先前 PowerShell + hold-pipes」复现、4 轮循环、三次全文件中的 hang-test / prior-PowerShell 用例、以及 acceptance 全量测试，均未再看到返回后仍存活的孙 PID。`processTreeCleanupVerified===true` 时独立复现中的孙 PID 已消失。
- **上一轮 cmd quoting P1**：当前助手使用 `""`。无空格 `&` / `|`、`ok"&echo.pwned>MARKER&echo."`、`ok\"&echo.pwned>MARKER` 经 `spawnAcpTransport` 与 `wrapWindowsCliCommand` 均未创建标记文件；安全参数仍可用。
- **上一轮图片 P1**：超大 `file:` 在 `stat` 后拒绝且未 `readFileSync`；超大 base64 在 decode 前拒绝；`..` 仍拒绝。
- **探针去重**：独立 Fake CLI 双目录与本复审 S13 均无重复 model/mode id。
- **builtin ACP 路由**：S14 `installedChatAgents` 仍给出 `claude-acp` / `codex-acp`，自定义 ACP 为 `custom-acp:<id>`。
- **probe / session 进程树清理（ACP 路径）**：本复审 S13 `leftoverProcesses: 0`；host-service 探针单测 cleanup 通过。
- **跨租户**：`TestCustomAcpHostCatalogDeniesCrossTenant` 与 tenant 测试在本复审 focused 复跑中通过。
- **图片主路径**：S15 编译版 `yanhuo.exe acp --daemon` 下 mock 收到完整图片载荷。
- **acceptance**：本复审实测 PASS，sourceHash 与 claimed 值一致。

## 6. 未执行项（诚实边界）

- 未跑 desktop 全量 `turbo test` / typecheck，也未跑 renderer 五件套。
- 未跑 `go test ./...` 全量；focused custom ACP 测试未加 `-race`。
- 未跑 web `npm run typecheck` / `npm test` / `npm run build`。
- 未跑 E2E s01–s12。
- 未做 Electron 实机 UI、真实付费模型、linux-arm64 实机执行。
- 未对 Codex `.cmd` transport 做注入 spawn。
- 未把 `%LOCALAPPDATA%\Programs\YanhuoRemote` 与 `paradev-build/` 做全量文件 hash。全树当日 mtime recurse 已完成，结果为 0。
- 未在修复后回归；本复审不改产品代码。
- `yanhuoCoderEngine` 未单独传入 `&` / `|` / `"` argv 做 spawn；它复用已实测的 `quoteWindowsCliArg`。引擎路径本身只做了源码阅读。
- 未把 `tools.test.ts` 全文件跑到第 4 次及以后。第 2 次失败后，隔离重跑、独立复现与第 3 次全文件均通过。

## 7. 给编排器的结论

- Verdict：`ACCEPT-WITH-CONCERNS`
- P0 / P1 / P2：0 / 0 / 8
- 上一轮退回的 Windows 孙进程泄漏 P1，本复审按任务要求做了全文件复跑（不止隔离 hang-test）和独立「先前 PowerShell + hold-pipes」复现，未能再证实泄漏；`processTreeCleanupVerified===true` 时独立复现中的孙 PID 已消失。
- cmd quoting 与图片超限拒绝仍成立。`bun run typecheck` 与 `bun run acceptance` 本复审实测均为 PASS；claimed sourceHash `2a7c11327a228b5b6435f9b8bb5ec5fdc558431c7b5afd743bb24df60edccb37` 与 acceptance / manifest 一致。
- 不能报无保留 ACCEPT 的原因：只剩 P2。其中本轮新观察到 `tools.test.ts` 第 2 次全文件失败，但失败断言随后未能稳定复现；hang-test 12000ms 余量偏紧；上一轮若干 P2 仍在。
- 本复审写入：工作区内只写本报告。实际还触发了 `check:i18n` catalog 重写与 acceptance 的 dist 写入，见 §2.5。
