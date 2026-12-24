# Yanhuo Remote release-b 证据链独立复核报告

日期：2026-12-22 01:15 +08:00  
范围：`docs/yanhuo-release-b-final.md`、`docs/yanhuo-windows-compatibility-final.md`、`docs/yanhuo-git-safety-audit.md` 及其引用的 release-b/b1 原始证据。  
方法：只读复核原始日志、构建清单、Git 对象与源码；另在不编辑源码、不提交 Git 的前提下，重跑了若干关键定向测试。新增复核产物统一放在 `docs/rc-b-independent-evidence-audit/`。

---

## 0. 执行结论

**总体判定：release-b 报告的核心产品行为“大部分后来被独立补证为成立”，但报告当时呈现的证据链并不完整，且多处最终数字与归档原始证据冲突。**

最重要的结论是：

1. **Windows host-service 权威 oracle 的总数本身准确**：a11 为 3167/85/38/3290，b1 为 3228/89/1/3318；原始日志行号见下文。
2. **“38 项不再失败 / STILL=0”在严格字面意义上成立**，但“FIXED=38、38/38 全部修复”是过度表述：35 个原测试名精确通过，3 个原测试名在 Windows 上仅表现为 skip；这 3 个均有 Windows 专用替代测试通过。
3. **background-naming、审批竞态、离线拒绝、chat-runtime 压线失败的关键行为，经本轮独立重跑均通过**：
   - background-naming 12s 全文件 56/56 通过；
   - Go 审批 100 轮 race 定向测试通过；
   - offline-rejection 16/16 通过且 honeypot 测试通过；
   - chat-runtime 那项 oracle 超时测试隔离连跑 3/3 通过。
4. **但是原报告引用的若干决定性原始日志并不存在或未被归档**；尤其是 background-naming 的 2778ms 隔离复跑、3206ms 复证、以及“原轮 100 轮 race 压测”的 verbose/race 原始输出。
5. **最终报告存在明确数字错误/陈旧数字**：
   - chat-runtime 报告称 575 pass / 0 fail，但归档终态日志是 574 pass / 4 skip / 1 fail / EXIT=1；
   - yanhuo-coder 报告称 408 pass，但归档终态日志是 406 pass / 0 fail；
   - git 安全报告称 13 个 rogue 提交的 tree“全为 `73dbeaa3…` 且为空 tree”，两者均不准确。
6. **发布可复现性不足**：`paradev-build` 仍是大尺度脏工作树，根仓库也同样脏；审计期间 `yanhuo-remote-v2` 还被并行 b2 工作继续修改。当前没有一个不可变源码快照能把“测试源码、构建源码、报告结论”三者闭合。
7. **b1 构建本身的清单与 SHA256 证据较强**，但 b1 runtime 内 pty-daemon 是 0.3.9，而当前源码已是 0.3.10；因此 b1 不应被视为最终候选，b2 完成后的全新证据链才是发布门。

**发布建议：暂缓以现有 release-b/b1 报告直接放行。** 这不是因为已发现确定的产品缺陷，而是因为发布门证据不满足可审计、可复现、数字一致的基本要求。完成本报告第 12 节的整改后，可以重新评估为“有条件放行”。

---

## 1. 本轮独立复核执行过的关键步骤

以下命令均在工作区执行；未编辑产品源码、未执行 `git commit` / `git push`。

| 复核项 | 关键命令/方法 | 新增证据 |
|---|---|---|
| Windows oracle 逐条解析 | 用 Python 按 LF 行号解析 a11/b1 原始日志、38 项 baseline、skip 集合与指定文件事件 | `docs/rc-b-independent-evidence-audit/windows-oracle-rereview.json` |
| SHA256 抽样 | 固定种子 `20261222` 从 6699 条 SHA256SUMS 抽 20 条重算；同时复核 manifest 字段 | `docs/rc-b-independent-evidence-audit/build-manifest-rereview.json` |
| offline-rejection | `cd paradev-build/packages/workspace-client && bun test src/lib/offline-rejection.integration.test.ts` | `docs/rc-b-independent-evidence-audit/workspace-client-offline-rejection-rerun.log` |
| Go 审批竞态 race | `cd yanhuo-remote-v2 && /c/Go/bin/go.exe test ./internal/control -run '^TestHostApprovalStressIdempotencyAndConcurrency$' -race -v -count=1 -work` | `docs/rc-b-independent-evidence-audit/go-control-host-approval-stress-race-rerun-work.log` |
| background-naming 单项 | `cd paradev-build/packages/host-service && bun test test/integration/background-naming.integration.test.ts --test-name-pattern 'worktree: creation returns before naming and keeps its folder when AI names arrive'` | `docs/rc-b-independent-evidence-audit/background-naming-isolated-default-timeout-rerun.log` |
| background-naming 全文件 | `bun test test/integration/background-naming.integration.test.ts --timeout=12000` | `docs/rc-b-independent-evidence-audit/background-naming-full-file-12s-rerun.log` |
| chat-runtime 压线项 | 同一 `bun test ... --test-name-pattern ...` 隔离连跑 3 次 | `docs/rc-b-independent-evidence-audit/chat-runtime-resume-background-isolated-x3-rerun.log` |
| Git 仓库状态 | `git -C paradev-build rev-parse HEAD`、`git log`、`git diff`、`git status --porcelain=v1`、`git worktree list --porcelain` | `docs/rc-b-independent-evidence-audit/git-safety-rereview.json` |

说明：第一次 Go race 定向运行中测试本体已经 `--- PASS`，但 Go 工具链在 Windows 清理临时 `control.test.exe` 时遇到文件锁并以 1 退出；随后用 `-work` 保留临时目录的方式重跑，测试与命令退出码均干净通过，临时目录已删除。这属于 Windows 文件锁/杀软环境噪声，不影响第二次有效证据。

---

## 2. 问题 1：38 项“清零”是否真实？

**判定：部分成立。**

### 2.1 可以独立确认的事实

原始全量日志汇总数字完全吻合：

- a11：`3167 pass / 85 skip / 38 fail / 3290 tests`，见 `docs/rc-final-evidence/host-service-test-win-full-a11-era.log:8292-8297`。
- b1：`3228 pass / 89 skip / 1 fail / 3318 tests`，见 `docs/rc-b-final-evidence/host-service-test-win-full-b1-2x.log:7592-7596`。

本轮对 38 项 authoritative baseline 逐条重解析的结果是：

- **35 项：原测试名在 b1 中精确 pass**；
- **3 项：原测试名在 b1 中只有 skip，没有 pass**；
- **0 项：原测试名仍以 fail 出现**。

机器可读结果：`docs/rc-b-independent-evidence-audit/windows-oracle-rereview.json:3-7`。

3 个 skip-only 项均为 POSIX 终端测试；对应 Windows 专用替代测试在 oracle 中通过：

- `createSession sends the configured shell ... (Windows)`：pass，见复核 JSON `windows-oracle-rereview.json:469-478`，原始 b1 行 6894。
- `createSession never hands the daemon ... (Windows)`：pass，见复核 JSON `:480-488`，原始 b1 行 6900。
- `terminal disposal cleans up detached ... (Windows)`：pass，见复核 JSON `:490-498`，原始 b1 行 6912。

### 2.2 报告表述为什么不完全成立

`STILL=0` 可以成立：没有任何原 baseline 测试名继续失败。

但 `FIXED=38` / “38/38 全部修复”不是严格证据事实。`win-full-b1-2x-analysis.json` 自己使用的字段名是 **`fixed_or_absent`**（`docs/rc-b-final-evidence/integration-verify/win-full-b1-2x-analysis.json:33`），随后才汇总为 `fixed_count: 38`（同文件 `:186`）。也就是说，分析器把“原测试名未通过但已不运行/skip”也计入了 fixed。

更准确的发布表述应是：

> 38 项权威失败无一仍以原测试名失败；其中 35 项原测试名直接通过，3 项被平台正确门禁为 POSIX-only，并由 Windows 专用替代测试覆盖通过。

### 2.3 分析器自身缺陷

`win-full-b1-2x-analysis.json` 还有三个方法学问题：

1. `skip_lines: 178`（同文件 `:7-10`）是 Bun 明细 skip + 末尾 recap skip 的物理行数，不是唯一测试数；唯一 skip 是 89。
2. `failure_count: 2`（`:11`）把同一个 background-naming 失败在明细和 recap 中重复计数。
3. 第二个 failure 被归到 `test\migration-0019-preserves-terminal-links.test.ts`（`:18-22`），这是解析器在 recap 区仍沿用错误 current-file 的伪影；真实失败文件是 `test\integration\background-naming.integration.test.ts`，原始行 `docs/rc-b-final-evidence/host-service-test-win-full-b1-2x.log:3860`。

这些缺陷没有推翻 oracle 总结果，但说明自动化分析件不能直接当作发布事实源。

---

## 3. 问题 2：是否有测试削弱迹象？

**判定：未发现明确削弱证据；但由于源码基线不可复现，不能给出完全否定证明。**

支持“未见削弱”的证据：

1. 测试总数从 3290 增至 3318，pass 从 3167 增至 3228；不是单纯删除测试导致 fail 消失。
2. a11 的 85 个唯一 skip 在 b1 中全部仍存在；skip 集合 overlap=85，未出现“原本跳过的问题测试被删除”之外的异常收缩。见 `windows-oracle-rereview.json:515-525`。
3. b1 新增 4 个唯一 skip：
   - 3 个 POSIX-only terminal 测试；
   - 1 个 `samePathIdentity` POSIX symlink 测试新进入 skip 集合。
4. 3 个 POSIX terminal skip 都有 Windows 替代测试通过，且替代测试不是空断言。例如：
   - Windows shell 测试断言 `meta.shell` 等于配置的 `pwsh` 路径、`argv` 为空、环境变量正确，见 `paradev-build/packages/host-service/test/integration/terminal.integration.test.ts:238-300`；
   - hermetic shell 测试断言不能继承 `/usr/bin/bash`、HOME 必须来自 pinned snapshot，见同文件 `:315-374`；
   - Windows 进程树清理测试使用真实 pty-daemon bundle 和 detached helper，见同文件 `:535-613`。
5. 抽查当前测试源码未发现新增的硬 `.skip()` 替代失败断言；平台差异主要使用 `test.skipIf`，例如同文件 `:124`、`:193`、`:238`、`:315`、`:387`、`:535`。

限制：release-b 的大量修改仍体现在脏工作树中，而不是一个可审计的提交序列或不可变源码快照。`paradev-build` 当前有 464 条 porcelain 状态（386 modified、2 deleted、76 untracked 快照），见 `docs/rc-b-independent-evidence-audit/git-safety-rereview.json:134-139`。因此无法完整复核“a11 源码到 release-b 源码”的权威 diff，只能基于当前源码和日志做抽查。

结论：**没有发现测试被削弱的直接迹象；但“零测试削弱”仍是超出证据强度的绝对化表述。**

---

## 4. 问题 3：background-naming 唯一失败是否能定性为环境噪声？

**判定：产品行为定性基本成立；原报告的证据链不完整，本轮已独立补证。**

原 oracle 中确实只有该文件 1 项失败：

- `(fail) worktree: creation returns before naming ... [5000.57ms]`，见 `docs/rc-b-final-evidence/host-service-test-win-full-b1-2x.log:3860`；
- 同文件其余事件为 55 pass / 0 skip / 1 fail，见 `windows-oracle-rereview.json:534-548`。

原报告声称：

- 隔离复跑 2778ms 通过；
- `skips 2 occupied` 曾在默认预算 5000.32ms 超时、12s 预算 3206ms 通过；
- 12s 全文件 56/56 通过。

这些文字只出现在二手记录 `docs/rc-b-final-evidence/integration-verify/scoped-verification-log.md:63-67` 和最终报告中；未找到对应原始命令输出、exit code 或逐测试日志。因此，**报告当时的证据链不足以支撑这些精确数字**。

本轮独立补证结果：

1. 默认 5s 预算隔离重跑目标测试：**4285.44ms 通过，EXIT=0**，见 `docs/rc-b-independent-evidence-audit/background-naming-isolated-default-timeout-rerun.log:13-20`。
2. 12s 预算全文件重跑：**56 pass / 0 fail / EXIT=0**，见 `docs/rc-b-independent-evidence-audit/background-naming-full-file-12s-rerun.log:350-354`。
3. 目标测试在 12s 全文件中为 **3937.48ms 通过**，见同文件 `:35`；`skips 2 occupied` 为 5908.23ms 通过，见同文件 `:327`。

这支持“逻辑正确、Windows 机器时序贴近 5s 天花板导致偶发压线”的定性。注意：它同时也说明该文件在 Windows 上仍具有真实 flaky 风险；不能把它写成已经完全消灭的不确定性。

---

## 5. 问题 4：b1 构建清单与 SHA256 是否可信？

**判定：b1 构建产物完整性证据成立；但 b1 不是最终候选，且源码可复现性不足。**

### 5.1 构建清单核实

`BUILD-MANIFEST.json` 中关键字段为：

- `controlPlane.reused=false`、`sourceStale=false`；
- `sourceHash == currentSourceHash == b0826655…`；
- `sourceFileCount=102`；
- installer `YanhuoRemote-2.0.12-x64.exe` size 226472317、sha256 `afa993f8…`；
- `skippedBundles=false`、`reusedDist=false`、`reusedControlPlane=false`、`builtInstaller=true`。

本轮复核 JSON 摘录见 `docs/rc-b-independent-evidence-audit/build-manifest-rereview.json:128-169`；原始 manifest 对应行 `paradev-build/apps/desktop/.cache/yanhuo-electron-rc-b1-20261221/BUILD-MANIFEST.json:13-24`、`:61-74`。

构建日志也显示 control plane 是从 `yanhuo-remote-v2` 新鲜重建，而非复用：

`docs/rc-b-final-evidence/build-b1.log:2425-2430`。

### 5.2 SHA256 抽样核实

本轮从 6699 条 `SHA256SUMS.txt` 中固定种子抽取 20 条，20/20 全部匹配，见 `build-manifest-rereview.json:2-5` 及 `:6-127` 的逐条 expected/actual。

既有全量校验件也显示 `total=6699 / verified=6699 / missing=0 / mismatch=0`，见 `docs/rc-b-final-evidence/integration-verify/sha256-verify-b1.json`。

installer 本体重算结果与 manifest 一致：`afa993f8af4a322d7c22773af534589644bbb53741158341a277bdd2f3684f97`。

### 5.3 源码哈希的时间性限制

审计早期按 `build-control-plane.ts` 相同算法复算 `yanhuo-remote-v2` 得到 `b082665511d6…`、102 files，与 manifest 匹配。之后并行 b2 工作继续修改源码：`internal/control/bot_inbound_commands.go` mtime 为 2026-12-22 00:46:29 +08:00，导致当前复算值变为 `2e5f5f72…`。时间线与解释见：

- `docs/rc-b-independent-evidence-audit/control-plane-source-drift-note.json:2-17`
- `docs/rc-b-independent-evidence-audit/build-manifest-rereview.json:171-177`

这不否定 b1 构建时的新鲜性，但突出一个发布工程问题：**构建后源码继续变化，且没有不可变源码快照；事后第三方无法重新复算同一输入。**

### 5.4 b1 的适用范围

b1 runtime manifest 内 pty-daemon 版本是 **0.3.9**（`.../runtime-manifest.json:16-21`），当前源码 package 已是 **0.3.10**（`paradev-build/packages/pty-daemon/package.json:1-4`）。因此 b1 只能作为阶段一/对照候选，不应作为最终发布候选。

---

## 6. 问题 5：审批竞态 100 轮 race 压测是否可信？

**判定：当前实现经本轮独立重跑成立；原报告当时证据链不足。**

源码中确实存在 100 轮压测：

- 测试名 `TestHostApprovalStressIdempotencyAndConcurrency`；
- 注释明确写入 100+ round approval race campaign、真实 fake host 仲裁语义和四项不变量；
- `rounds := 100`；
- `testing.Short()` 时会跳过。

见 `yanhuo-remote-v2/internal/control/host_approval_stress_test.go:60-86`，不变量检查见 `:210-244`。

但是 release-b 归档中没有找到该测试的 verbose/race 原始输出。`go-control-test-final-count1.log` 只有一行 `ok ... 51.446s`，没有命令行、`-race`、`-run` 或逐测试输出，且早于 stress 文件当前 mtime；无法证明最终版本的 100 轮 race 已执行。

本轮独立执行结果：

```
/c/Go/bin/go.exe test ./internal/control -run '^TestHostApprovalStressIdempotencyAndConcurrency$' -race -v -count=1 -work
```

结果：

- `--- PASS: TestHostApprovalStressIdempotencyAndConcurrency (33.53s)`
- `ok yanhuo-remote-v2/internal/control 39.889s`
- `EXIT=0`
- 无 race detector 输出。

见 `docs/rc-b-independent-evidence-audit/go-control-host-approval-stress-race-rerun-work.log:1-9`。

因此：报告的产品行为结论现在可以认为有证据；但“release-b 当时已经完成并归档了该证据”不成立。此外，一次 100 轮 race 运行是强负证据/回归证据，不是数学意义上的“零产品竞态”全称证明。

---

## 7. 问题 6：云端离线 16/16 与 honeypot 零命中是否可信？

**判定：成立；但报告中的“9 类操作”数字不准确。**

原始归档 `workspace-client-b1.log` 只有总摘要：50 pass / 0 fail / 50 tests / 5 files（见该文件 `:1-4`）。结合当前 5 个测试文件的测试数可以推导 offline 文件为 16 个测试，但归档件没有逐测试明细，证明力间接。

当前源码结构清楚地给出 16 个测试：

- `OPERATIONS` 数组中 **8** 个 tRPC 操作，见 `paradev-build/packages/workspace-client/src/lib/offline-rejection.integration.test.ts:253-328`；
- presence 1 个，见 `:351`；
- WebSocket/whoowns 3 个，见 `:365`、`:392`、`:414`；
- honeypot 1 个，见 `:423-426`；
- online control 2 个，见 `:493`、`:524`；
- host drop 1 个，见 `:547`。

合计 8+1+3+1+2+1=16。

本轮独立重跑结果逐条可见：

- 8 个 tRPC unreachable pass：`docs/rc-b-independent-evidence-audit/workspace-client-offline-rejection-rerun.log:4-11`；
- presence/WS/whoowns pass：`:12-15`；
- honeypot pass：`:16`；
- online control 与 host drop pass：`:17-19`；
- 汇总 16 pass / 0 fail / EXIT=0：`:21-25`。

所以“16/16 与 honeypot 零命中”成立。报告的“9 类操作全部 unreachable”不成立：源码只有 8 个 tRPC operation 条目；其余是 presence、WS、控制组或断连场景，不能算作第 9 类 unreachable operation。

---

## 8. 问题 7：Git HEAD、rogue init 与四点加固是否成立？

**判定：窄义成立；报告存在事实性措辞错误，且仍有一个固件级残余绕过点。**

### 8.1 HEAD 与 rogue init

本轮复核时：

- `paradev-build` HEAD 仍是 `9de33c96e7ded78a35d64b7120466a99ec6b1004`；
- 处于 detached HEAD；
- 最新提交时间仍是 2026-12-21 08:25:11 +08:00；
- 本轮审计和定向测试后 HEAD 未移动。

机器可读证据：`docs/rc-b-independent-evidence-audit/git-safety-rereview.json:2-5`、`:8-14`。

从正常提交 `281fff5f3…` 到当前 HEAD 的链上有 12 个空 diff `init` 提交；加上 12-14 分支上的首个 `02ebf21b…`，总数确为 13。`281fff5f3..HEAD` diff 为 0 字节。链内计数见 `git-safety-rereview.json:5`，总数与零 diff 见 `:125-126`。

但 `docs/yanhuo-git-safety-audit.md:9` 的措辞有两处错误：

1. 13 个提交的 tree 并非全为 `73dbeaa3…`；首个 `02ebf21b…` 的 tree 是 `4d0e9718…`，见 `git-safety-rereview.json:127-132`。
2. `73dbeaa3…` 不是 Git 空 tree；真正空 tree 是 `4b825dc642cb6eb9a060e54bf8d69288fbee4904`。这些提交是“相对父提交空 diff”，不是“tree 对象为空”。

事故遗留物仍存在：`feature` 分支与 `historical-worktrees/e8fd2f41-...-feature` worktree 仍出现在 `git worktree list` 中。

### 8.2 四点加固源码确实落地

- `createUserSimpleGit` 拒绝空白 baseDir：`paradev-build/packages/host-service/src/runtime/git/simple-git.ts:22-25`。
- 生产 `readGitToplevel` 空输出抛 `GitToplevelResolutionError`：`paradev-build/packages/host-service/src/trpc/router/project/utils/resolve-repo.ts:53-61`。
- host-service preload 设置 `GIT_CEILING_DIRECTORIES` 并清洗 Git config：`paradev-build/packages/host-service/test/setup-env.ts:39-55`；根 preload 同类逻辑见 `paradev-build/scripts/test-preload.ts:34-57`。
- preload 已配置：`paradev-build/bunfig.toml:1-4`、`paradev-build/packages/host-service/bunfig.toml:1-3`。

`resolve-repo.test.ts` 在 b1 oracle 内为 46 pass / 4 skip / 0 fail，见 `windows-oracle-rereview.json:550-555`。这与 git 报告“46 pass / 0 fail”一致，只是报告省略了 4 个 skip。

### 8.3 残余绕过点

`project-import.test.ts` 的 `createTempUnbornGitRepo` 仍直接执行：

```ts
return resolve((await git.revparse(["--show-toplevel"])).trim());
```

见 `paradev-build/packages/host-service/test/integration/project/project-import.test.ts:44-56`，关键行 `:55`。

如果 `revparse` 返回空字符串，`resolve("")` 会在进入 `createUserSimpleGit` 空 baseDir 守卫之前就解析为当前工作目录。当前主要依靠 ceiling preload 物理兜底。建议在固件内显式断言非空，这是纵深防御最内层；git 报告自己也把它列为“尚未实施”的建议。

---

## 9. 问题 8：两份报告中的数字与原始证据一致性

**判定：存在多处不一致，不能只修文档措辞而需要重出证据索引。**

| # | 报告声明 | 原始证据复核 | 判定 |
|---|---|---|---|
| 1 | host-service a11/b1 汇总数字（compat 报告 `:13-17`） | 与原始日志完全一致：a11 `8292-8297`；b1 `7592-7596` | 成立 |
| 2 | `FIXED=38 / STILL=0 / NEW=1`（compat `:17`） | STILL=0 成立；FIXED=38 过度聚合，严格为 35 exact-pass + 3 skip-only；NEW=1 成立 | 部分成立 |
| 3 | terminal `10 pass / 3 skip / 0 fail ×3 连跑`（compat `:42`） | oracle 内 10/3/0 成立，见 `windows-oracle-rereview.json:527-532`；未找到 ×3 连跑原始日志 | 部分成立 |
| 4 | background 隔离 2778ms、3206ms、56/56（compat `:87-88`） | 原归档无这些原始日志；本轮独立重跑确认 56/56，但目标耗时是 3937.48/4285.44ms，不是报告精确数字 | 原证据不成立；定性后被补证 |
| 5 | 13 个 rogue init、tree 全为 `73dbeaa3`（git 报告 `:9`） | 13 总数成立；tree 统一说法错误，首个 commit 的 tree 为 `4d0e9718` | 部分成立 |
| 6 | resolve-repo `46 pass / 0 fail`（git 报告 `:60`） | oracle 内确实 46 pass / 4 skip / 0 fail | 成立（skip 被省略但未误报） |
| 7 | chat-runtime “575 测试/通过”（git 报告 `:85`；release-final 也沿用） | 归档终态为 574 pass / 4 skip / 1 fail / EXIT=1，见 `report-numeric-source-summaries.json:2-27` | 不成立/陈旧 |
| 8 | yanhuo-coder “408 pass / 0 fail”（git 报告 `:85`） | 归档终态日志为 406 pass / 0 fail，见 `report-numeric-source-summaries.json:28-45`；未找到 408 原始日志 | 不成立或缺证 |
| 9 | offline `16/16`、`9类操作` | 16/16 本轮直接复跑成立；但 unreachable tRPC operation 是 8 类，不是 9 类 | 部分成立 |
| 10 | Go 100轮 race 压测 | 原归档无 verbose/race 证据；本轮独立 `-race` 定向运行 PASS/EXIT=0 | 原证据不成立；当前行为被补证 |

chat-runtime 的那项失败并非一定代表产品缺陷：本轮隔离连跑 3 次全部通过（1741.63ms、1740.94ms、1721.74ms，均 EXIT=0），见 `docs/rc-b-independent-evidence-audit/chat-runtime-resume-background-isolated-x3-rerun.log:5-36`。但报告不能因此把终态 574/4/1 写成 575/0；正确写法应区分“较早一轮结果”“终态 oracle 结果”“隔离复核结果”。

---

## 10. 新发现问题（按严重度排序）

### S1 高：发布源码与证据链不可复现

- `paradev-build` 当前有 464 条 porcelain 状态，其中 386 modified、2 deleted、76 untracked；见 `git-safety-rereview.json:134-139`。
- 根仓库同样处于脏状态；最终快照（已包含本报告与复核产物）为 110 条，见 `docs/rc-b-independent-evidence-audit/workspace-status-final-snapshot.txt`。
- `yanhuo-remote-v2` 在审计期间继续被并行 b2 修改，导致 control-plane source hash 从审计早期与 manifest 匹配变为当前不匹配。
- 没有 tarball、commit、tag 或完整 content manifest 能把 release-b 的源码输入固定下来。

影响：即使多数测试行为真实通过，第三方也无法严谨回答“这些测试到底是在哪一份源码上跑的”。

### S2 高：最终报告数字与终态原始日志冲突

chat-runtime 和 yanhuo-coder 数字错误/陈旧是最直接的例子。它们不是排版细节，而是发布门数字。尤其 chat-runtime 终态 `EXIT=1` 被最终报告写成零失败。

### S3 中：自动化分析件存在重复计数和错误归因

详见 §2.3：skip 物理行 178 被放在 `skip_lines`，同一 fail 被计两次，第二个伪 failure 还归错文件。这会让下游审计者误判失败数量和文件分布。

### S4 中：background/chat 等测试在 Windows 默认 5s 预算附近运行，flaky 风险仍未根除

本轮虽然证明逻辑通过，但 background 目标测试在隔离默认预算下耗时 4285ms，只剩约 715ms 余量；chat 压线项隔离也约 1.7-2.4s。报告可以定性为环境噪声，但不能把它写成已经完全无风险。

### S5 中：Git 测试固件仍有空 revparse 输出的 `resolve("")` 绕过点

详见 §8.3。中心函数与 ceiling 已大幅降低风险，但最内层断言尚未补上。

### S6 中：b1 已被源码版本演进淘汰

b1 runtime 的 pty-daemon 是 0.3.9，而当前源码是 0.3.10。即便 b1 证据完全可信，也不能替代 b2 最终验证。

### S7 低：git 安全报告的事实措辞错误

“tree 全为空 tree `73dbeaa3`”应改成“除首个位于较早源码 tree `4d0e9718` 外，后续链上空 diff 提交共享 tree `73dbeaa3`；这些不是 Git 空 tree，而是相对父提交零变更”。该错误不影响根因链主线，但影响报告可信度。

---

## 11. 残余风险

1. 本轮没有重新执行完整 host-service 3318 测试 oracle；定向补证不能替代完整 oracle。
2. 本轮没有复核阶段五反向 SSH 转发、b2 端到端 UI、安装器安装结果或云端真实环境行为。
3. Go race 100 轮通过不能证明所有并发路径永远无竞态，只能证明该测试活动覆盖路径在当次运行未触发 race/invariant failure。
4. Windows 本机的杀软/spawn 开销结论有量化旁证，但本审计没有重新测量 spawn 成本或杀毒软件挂钩。
5. 审计期间工作区仍在并行演进；本报告结论以 2026-12-22 01:15 +08:00 左右的文件状态为准。

---

## 12. 发布建议与最低整改门

**当前建议：暂缓放行 release-b/b1。** 可按以下最低门槛整改后再放行评估：

1. **冻结源码输入**：在用户明确授权后提交，或至少生成包含全部源码文件的只读 tarball/zip + SHA256 manifest；记录根仓库与 `paradev-build` 嵌套仓库双方 HEAD、status、diff hash。
2. **以冻结源码重建 b2/final**：确保 pty-daemon 0.3.10 进入 runtime manifest；重新生成 BUILD-MANIFEST、SHA256SUMS、全量校验。
3. **重跑发布门测试并归档原始输出**：
   - host-service Windows `--parallel=2` 全量；
   - chat-runtime 全量；
   - yanhuo-coder 全量；
   - Go control 全量及 `TestHostApprovalStressIdempotencyAndConcurrency` 的 `-race -v` 输出；
   - offline-rejection 逐测试输出；
   - 必要的打包 e2e/反向转发验证。
4. **修正报告数字**：区分初轮、终态、隔离复跑；所有精确数字必须有原始文件、行号、命令和 exit code。
5. **修复分析器**：唯一测试计数与物理行计数分开；recap 不重复计 failure；正确保留失败文件归属。
6. **补固件最内层空根断言**：在 `project-import.test.ts` revparse 后立即 fail-fast，而不是依赖 ceiling 兜底。
7. **处理或明确接受 Windows 5s 预算 flaky 风险**：优先降低测试串行 git 链成本；至少把“压线项隔离复跑 + 12s 全文件复证”写成正式门，而不是事后口头解释。

完成 1-6 后，若 b2/final oracle 与 e2e 结果稳定，可以把当前“暂缓”调整为“有条件放行”。

---

## 13. 关键证据索引

### 原始 release-b/a11 证据

- `docs/rc-final-evidence/host-service-test-win-full-a11-era.log:8292-8297`
- `docs/rc-b-final-evidence/host-service-test-win-full-b1-2x.log:3860`、`:7592-7596`
- `docs/rc-b-final-evidence/integration-verify/win-full-b1-2x-analysis.json:7-23`、`:33-45`、`:186-188`
- `docs/rc-b-final-evidence/build-b1.log:2425-2430`
- `paradev-build/apps/desktop/.cache/yanhuo-electron-rc-b1-20261221/BUILD-MANIFEST.json:13-24`、`:61-74`
- `docs/rc-b-final-evidence/integration-verify/sha256-verify-b1.json`
- `docs/rc-b-final-evidence/integration-verify/chat-runtime-win-b1.log:806-811`
- `yanhuo-coder-test-final.log:465-468`

### 本轮新增独立复核证据

- `docs/rc-b-independent-evidence-audit/windows-oracle-rereview.json`
- `docs/rc-b-independent-evidence-audit/build-manifest-rereview.json`
- `docs/rc-b-independent-evidence-audit/control-plane-source-drift-note.json`
- `docs/rc-b-independent-evidence-audit/git-safety-rereview.json`
- `docs/rc-b-independent-evidence-audit/workspace-status-final-snapshot.txt`
- `docs/rc-b-independent-evidence-audit/report-numeric-source-summaries.json`
- `docs/rc-b-independent-evidence-audit/background-naming-isolated-default-timeout-rerun.log`
- `docs/rc-b-independent-evidence-audit/background-naming-full-file-12s-rerun.log`
- `docs/rc-b-independent-evidence-audit/go-control-host-approval-stress-race-rerun-work.log`
- `docs/rc-b-independent-evidence-audit/workspace-client-offline-rejection-rerun.log`
- `docs/rc-b-independent-evidence-audit/chat-runtime-resume-background-isolated-x3-rerun.log`
