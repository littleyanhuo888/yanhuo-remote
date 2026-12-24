# Yanhuo Remote Git 提交整理计划（仅计划，不执行）

生成时间：2026-12-24（Release-D 收口后修订）  
Release-D 精确内容冻结：`docs/rc-d-final-evidence/run-d1-20261223/source-freeze/source-freeze-summary.json`

> 本文件只给出未来提交分组、纳入/排除边界与执行前检查。**本轮未执行、也不得执行 `git commit` / `git push` / 历史改写 / 分支重建。**

---

## 1. 当前仓库拓扑与 HEAD 约束

| 仓库 | 路径 | 当前 HEAD / 分支 | 角色 |
| --- | --- | --- | --- |
| 根仓库 | `yanhuo remote/` | `8ddb28491bfa747fdcd72547242ee782cb82dff0`，`fix/kimi-k3.1-pro-audit-20261219` | Go controld/Bot/relay、Yanhuo CLI、验收工具、文档 |
| 独立仓库 | `paradev-build/` | `9de33c96e7ded78a35d64b7120466a99ec6b1004`，detached HEAD | Electron IDE、host-service、chat-runtime、pty-daemon、workspace-client |
| 非独立目录 | `yanhuo-remote-v2/` | 无自身 `.git`，属于根仓库 | Go 控制平面与手机/网页远程访问 |
| 非独立目录 | `yanhuo-coder/` | 无自身 `.git`，当前完全未被根仓库跟踪 | Yanhuo CLI 与自研 Agent Runtime |
| 非独立目录 | `yanhuo-chat/` | 部分文件已被根仓库跟踪 | chat-runtime 宿主/旧集成 |

约束：最终验收期间两个真实仓库 HEAD 均未变化。未来若获授权提交，必须先再次确认 HEAD 与发布策略；**不得在 detached HEAD 上无意中遗失 paradev-build 工作**。如需保分支，应先由用户明确分支策略。

## 2. 当前工作区规模（Release-D 最终文档完成后快照）

| 仓库 | status 行（`-uall`） | tracked modified/deleted | untracked | 文本 diff |
| --- | ---: | ---: | ---: | --- |
| 根仓库 | 2794 | 35 / 0 | 2759 | 21 files，+4299 / −428 |
| paradev-build | 836 | 460 / 2 | 374 | 451 files，+24635 / −5181 |

注意：

1. 根仓库 35 个 status 修改里只有 21 个文件出现在文本 diff 中；其余可能是 stat/换行/racily-clean 状态。未来暂存前必须用 `git diff --name-only`、`git diff --check` 和刷新后的 status 再确认，不能盲目 `git add -A`。
2. Git 对大量文件提示 “LF will be replaced by CRLF”。本轮不擅自做全仓库换行归一化；未来提交应按现有仓库换行策略处理，避免格式化噪声。
3. `paradev-build` 的两个 tracked deletion 是 `apps/desktop/src/renderer/react-query/projects/useHostProjectIds/index.ts` 与 `useHostProjectIds.ts`。提交前必须确认这是预期移动/删除而非误删。
4. `paradev-build` 当前 374 个 untracked 中，source-freeze 纳入了 107 个源码/脚本/测试候选；新增量包含最终文档/证据与 host-service `undefined/` 测试残渣，其余主要是 `.cache`、`.yanhuo-build`、`.tmp-test`、`.tmp-validation` 等产物。
5. 根仓库当前 2759 个 untracked 中，绝大多数是验收证据、历史证据、worktree 目录和 Yanhuo Coder 新源码；不能用一个 `git add .` 处理。`git status` 当前还会因个别 backup 深路径发出 `Filename too long` 警告，提交前必须用 `-c core.longpaths=true` 并人工确认这些目录绝不入暂存区。
6. 当前 root/paradev-build `git diff --check` 均为 rc=0（仍有 LF/CRLF 提示但不构成 whitespace error）。提交前必须重跑，因为工作区会继续变化。

## 3. Release-D 精确内容冻结（非 git commit）

| 仓库 | tracked files | 纳入的 untracked 源码/工具 | hashed files | Merkle SHA256 | 缺失 |
|---|---:|---:|---:|---|---:|
| 根仓库 | 454 | 216 | 670 | `c696f187d21742ffb839111b5d93444867782b5d0cce23c396d807b7fa080368` | 0 |
| paradev-build | 16468 | 107 | 16573 | `898ecf4a7deed45e5aea03da8b643876e691a479e51ace59ab421dfd697d481b` | 2 个 tracked deletion |

该冻结是在禁止 commit 的红线下能做到的最强内容指纹，不是 Git 提交，也不替代未来正式 commit。source-freeze 生成后仅验收工具 `tools/perf-switch/coldstart-isolated-sshd.mjs` 做过一次 harness 健壮性修正（嵌套 SSH forward 断线重连与 partial report 落盘）；该文件是 untracked 测试工具、不影响 rc-d2 生产包。若未来把它纳入提交，应在提交前重新生成 source-freeze 或至少单独记录其新哈希。

最终复核结果已落盘：`paradev-build` 16573/16573 unchanged，root 669/670 unchanged，唯一变化仍为上述测试 harness；详见 `docs/rc-d-final-evidence/run-d1-20261223/independent-audit/post-final-source-freeze-delta.json`。

## 4. 总提交原则

1. **产品和对应测试同组提交**。不要把“测试修复”全部剥成最后一个无上下文 commit；纯验收 harness 可以独立提交。
2. **根仓库与 paradev-build 独立提交链**。两边不存在原子提交；发布说明必须记录两侧匹配的项目指纹/哈希。
3. **先源码、后构建/文档**。源码逻辑 commit 在前，构建与发布基础设施在中，最终报告/证据索引在最后。
4. **不提交密钥、数据库、二进制、缓存、用户数据、临时仓库、worktree 内副本。**
5. **不将失败诊断运行全部入库**。保留最终报告、关键小型 JSON/日志和索引；大体积原始证据以受控 artifact 目录保存。
6. i18n 文案修改应尽量与对应功能同 commit；如果无法拆 hunk，则在功能组提交时同时添加完整 locale 文件，避免中间提交 `check:i18n` 失败。
7. 如果 connector/性能文件无法按逻辑 hunk 干净拆分，**不要硬拆**。合并成可编译、可审查的较大 commit 优于制造不可编译中间态。

## 5. Release-D 分组修订说明

Release-D 在 C3 计划基础上新增/改变的逻辑应按下面方式归组：

- P0-1 Electron Main / remote runtime 异步化：并入 Commit 07 与 Commit 11。
- P0-2 POSIX 序列化、CommandTerminal shell family argv、missing-bash `PRECONDITION_FAILED`、18 locale 文案：并入 Commit 06 或 Commit 09；i18n 优先随功能 commit。
- P1-2 Git config env 三元组清理：并入 Commit 09。
- P0-3 扩展补丁语义验证：并入 Commit 13 或独立小型 test commit。
- P1-1 effective preset 与 Chat/Terminal 路由统一：建议独立逻辑 commit（见 Commit 06A）。
- P1-3 跨重启 renderer 取证与审批时间线：并入 Commit 15。
- Release-D 全量回归夹具修复、renderer scan 性能化、node-pty crash-port 分发契约测试：按文件所属功能并入 Commit 07/08/09/12/13；不得作为一个“delete failing tests”commit。
- Release-D 最终文档使用 `yanhuo-release-d-*`；Release-C 文件只作为历史参考。

## 6. 建议提交分组（依赖顺序）

### Commit 01 — Yanhuo CLI / Agent Runtime 初次纳入（根仓库）

范围：`yanhuo-coder/apps/**`、`packages/**`、`tests/**`、`scripts/**`、`package.json`、`bun.lock`、`tsconfig.json`、`.gitignore`、`README.md`。

建议主题：`feat(yanhuo-coder): add Yanhuo CLI agent runtime`

排除：`dist-candidate-20261219/**`、`dist/**`、`.venv*/**`、验收输出、缓存、二进制。内部 `.github/workflows/quality.yml` 只有在拆成独立仓库时才保留；作为根仓库子目录时使用根 workflow。

### Commit 02 — Go controld / Bot 接管与审批仲裁（根仓库）

范围：`yanhuo-remote-v2/internal/control/agent_api.go`、`agent_session_runtime*.go`、`agents.go`、`bot_*.go`、`bot_inbound_commands.go`、`host_workspace_runtime.go`、`host_workspace_test.go`、`host_session_takeover*.go`、`host_approval_stress_test.go`、`hostagent_client.go`、`realtime*.go`、`relay*.go`、`trpc*.go`、`internal/store/**`、`internal/runtime/service.go`、`cmd/controld/main.go`。

建议主题：`feat(control): support bot takeover and idempotent approval arbitration`

### Commit 03 — 远端主机接入、通道与 Windows 执行兼容（根仓库）

范围：`internal/control/auth.go`、`channels.go`、`cloud.go`、`exec_other.go`、`exec_windows.go`、`github*.go`、`hosts.go`、`misc.go`、`superjson.go`、`internal/supervisor/launch_unix.go`、必要的 `yanhuo-chat/host.mjs`。

建议主题：`feat(remote-control): harden host channel execution and windows runtime`

如审查后发现与 Commit 02 不可拆，应合并，不强行拆分。

### Commit 04 — 桌面安装安全防呆（根仓库）

范围：`yanhuo-remote-v2/scripts/install-original-ui-localmode.ps1`、`install-desktop-package.ps1` 的硬 guard。

建议主题：`fix(install): prevent mobile web payload from replacing the desktop IDE`

这是防止 `%LOCALAPPDATA%\Programs\YanhuoRemote` 被手机网页版覆盖的安全红线，必须独立可审查。

### Commit 05 — ACP / chat-runtime 会话与审批核心（paradev-build）

范围：`packages/chat-runtime/src/harness/acp/**`、`sessions/**`、`commands/**`、对应测试；`packages/host-service/src/chat-v3/acp*.ts`、`chatAgentProcessRegistry.*`、`yanhuoLevel4DesktopTakeover.test.ts`、`yanhuoTwoHostBoundary.test.ts`；必要协议/shared 类型。

建议主题：`feat(chat-runtime): arbitrate acp sessions approvals and takeover`

### Commit 06 — Yanhuo Coder 引擎接入与 CLI 生命周期（paradev-build）

范围：`apps/yanhuo-coder-acp/**`、host-service `yanhuoCoderEngine.*`、`acpLaunch.*`、`agentCli.*`、`agentLogin.test.ts`、`idleSessionReaper.*`、`resolveCwd.*`、desktop Yanhuo engine 设置卡片、model catalog、agent registry，以及 Release-D 的 CommandTerminal `commandKind="posix"` 调用点、missing-bash 错误链和相关测试。

建议主题：`feat(yanhuo-coder): integrate engine lifecycle with host and desktop`

包含：builtin ACP Windows `run_command` UTF-8/PowerShell 语义、Release-D shell 家族 argv 与本地化 missing-bash 文案。若 i18n hunk 无法拆分，完整 locale 文件随本 commit。

### Commit 06A — 第三方/自定义 Agent effective preset 路由（paradev-build，Release-D 新增）

范围：`packages/shared/src/agent-models.ts` 与测试、host-service agents 路由测试、renderer `resolveChatLaunchConfig`、`useAgentSessionLauncher`、`AcpChatPane`、`ChatPane`、`ChatPaneTitle`、`usePresetExecution`、`useSurfaceForkSource`、`useAgentModelCatalog`、fork/open-as-chat 相关文件。

建议主题：`fix(agents): route chat launch by effective preset`

核心语义：omp-on-pi 永不误开 pi-acp chat；custom 运行 claude/codex/vibe 时可进入对应 chat；未知/wrapper 命令 fail-closed 到 terminal；pane `agent.id` 存生效 preset、`configId` 存配置实例；已有 session 的 harness 优先于后改配置。

### Commit 07 — 远端机器、SSH connector 与离线拒绝（paradev-build）

范围：`apps/desktop/src/main/lib/remote-ide-connector.*`、`remote-connection-state.*`、`remote-host-runtime-manifest.ts`、`remote-ide-runtime.*`、`remote-ssh-relay-bridge.*`、`remote-model-proxy.ts`、routers remote-ide、workspace-client connector/offline、relay-node、host-service tunnel。

建议主题：`feat(remote-ide): harden ssh connector lifecycle and offline rejection`

Release-D 的异步文件/子进程、runtime staging、取消/并发生命周期也归入此组。

### Commit 08 — 双工作区路由、环境切换与数据隔离（paradev-build）

范围：host-service client hooks、HostProjectsProvider、HostTagFoldersProvider、EnvironmentSwitcher、WorkspaceRemoteHostOfflineState、workspace route/layout、fileDocumentStore、workspace-fs、workspace-switch-perf renderer instrumentation。

建议主题：`feat(workspaces): isolate local and remote workspace state`

### Commit 09 — Windows 路径、项目导入、Git、终端与 shell env（paradev-build）

范围：path-identity、projects、git router、terminal、terminal integration、`scripts/git-config-env.*`、`scripts/test-preload.ts`、`packages/host-service/test/setup-env.ts`、shell wrappers、daemon-manager shell substitution、posix-shell resolver、terminal errors、workspace-cleanup 测试修正。

建议主题：`fix(host-windows): normalize paths projects git and shell execution`

包含 Release-D：`GIT_CONFIG_COUNT` 完整三元组清理、cmd/PowerShell 退出码传导、生成 POSIX 命令显式 bash 替代或 `PRECONDITION_FAILED`、真实 argv/env/exit-code harness。

### Commit 10 — Bot 桌面/云端控制面集成（paradev-build）

范围：BotRuntimeControls、window/yanhuo-cloud-bot routers、离线状态展示与恢复同步。

建议主题：`feat(bot): surface cloud bot control and offline state in desktop`

### Commit 11 — 性能测量口径、冷启动优化与生产 tracing（paradev-build）

范围：remote connector 性能优化、`RemoteConnectTracer`、renderer workspace-switch perf、hydration trace、热切换计时与测试。

建议主题：`perf(remote-ide): parallelize warm connects and add connect tracing`

如无法与 Commit 07 拆出，合并 Commit 07+11。

### Commit 12 — PTY daemon 生命周期与 Windows 终端底层（paradev-build）

范围：`packages/pty-daemon/**`、host-service daemon lifecycle、Windows ConPTY 相关测试、node-pty 分发契约测试。

建议主题：`fix(pty-daemon): manage lifecycle upgrades and idle shutdown`

macOS crash-port 限制必须在 commit message 或 release note 中如实说明：当前 `@lydell/node-pty` 精简分发不包含旧源码补丁树，Windows 验收不代表 macOS 保护已恢复。

### Commit 13 — 构建、打包、扩展补丁与发布基础设施（paradev-build）

范围：build-isolated-test-edition、build-control-plane、check-remote-host-runtime、copy-remote-host-service、validate-native-runtime、runtime-build-manifest、yanhuo-linux-runtime-pack、host-service build、desktop/relay package metadata、`bun.lock`、`patches/electron-chrome-extensions@4.10.0.patch` 一致性测试。

建议主题：`build(release): add isolated reproducible desktop candidate pipeline`

明确排除：`.electron-vite.isolated-*.config.ts`（含本机绝对路径，是构建时生成物）。

### Commit 14 — i18n catalog 同步（paradev-build；或并入各功能 commit）

范围：`packages/i18n/locales/*/messages.po` 与同步文件。

建议主题：`i18n: sync desktop remote workspace copy`

优先方案是按功能并入 Commit 05-09；无法可靠拆 hunk 时才独立同步，并在提交说明列出对应功能字符串。

### Commit 15 — 验收自动化工具（根仓库）

范围：`tools/level4-desktop/*.mjs`、`tools/windows-local-ui/*.mjs/.ps1/README`、`tools/extract-bun-failures.py`、`tools/perf-switch/*.mjs`、必要的 coldstart 工具说明。

建议主题：`test(release): add packaged desktop and windows ui acceptance harnesses`

Release-D 必须包含：跨重启 renderer diagnostic events 持久化、launch1/launch2 timeline、approval correlation、automation input source、offline/network instrumentation、WLU 双引擎身份核验、coldstart nested SSH reconnect/partial report。不要把 `tools/perf-switch/*.json` 中间测量输出全部入库。

### Commit 16 — Yanhuo Coder CI（根仓库）

范围：`.github/workflows/yanhuo-coder-quality.yml`。

建议主题：`ci(yanhuo-coder): run windows and linux quality gates`

前置决策：Yanhuo Coder 是否长期作为根仓库子目录；若拆为独立仓库则迁移其内部 workflow。

### Commit 17 — 文档与必要验收记录（根仓库）

范围：

- `docs/yanhuo-release-d-final.md/.json`
- `docs/yanhuo-release-d-independent-audit.md/.json`
- `docs/yanhuo-release-d-desktop-regression.md/.json`
- `docs/yanhuo-release-d-19-issues.md/.json`
- `docs/yanhuo-release-d-install-readiness.md`
- `docs/yanhuo-git-commit-plan.md`
- 有持续价值的小型历史报告/索引

建议主题：`docs(release): record release-d acceptance and audit evidence index`

证据入库策略：只提交小型、脱敏、最终态 JSON/文本索引；大体积截图、jsonl、重复失败诊断运行不进入 git，保留为发布 artifact。若团队政策要求完整证据入库，只收最终 packaged 端到端 run `linux-e2e`（runId `d2-final-linux-r2`）、WLU 最终 run `wlu-cli`/`wlu-builtin`、Release-D coldstart 最终 n=5 采样，剔除中间失败重复运行。

## 7. 明确不应提交的文件/目录

### 7.1 敏感或可能敏感

- `yanhuo-remote-v2/.tmp-validation/control-copy/jwt-rsa.pem` — **RSA 私钥**，即使测试生成也不得入库。
- `yanhuo-remote-v2/.tmp-validation/control-copy/control.db*` — 本地数据库。
- 任何 `.env`、token、credential、cookie、auth、`*.pem`、`*.key`。
- 标称脱敏的临时 connector/token 验证产物也按临时文件处理，不入库。

### 7.2 垃圾/临时/统计文件

- `NUL`（空文件，疑似 Windows 重定向事故）
- `git-diff-stat-paradev-final.txt`、`git-status-paradev-final.txt`
- `paradev-build/remote-pty-cleanup-verification.txt`
- `paradev-build/.tmp-test/**`、`.tmp-validation/**`
- `paradev-build/packages/host-service/.tmp-test/**`
- `paradev-build/packages/host-service/undefined/**` — host-service 测试因环境/home 路径缺陷留下的 fixture worktree 残渣；这是测试产物和待修 bug 现象，不是 Release-D 源码，不得入库（本轮也不擅自删除归属不完全明确的外部测试产物）。

这些文件可由确认归属者在仓库外清理；本轮不擅自删除历史归属不明文件。

### 7.3 构建产物与生成物

- `paradev-build/apps/desktop/.cache/**`
- `paradev-build/apps/desktop/release/**`
- `paradev-build/apps/desktop/.electron-vite.isolated-*.config.ts`
- `paradev-build/.yanhuo-build/**`
- `yanhuo-coder/dist/**`、`dist-candidate-*/**`、`.venv*/**`
- 生成的 `.d.ts` / `.d.ts.map`（若确需类型产物应由构建生成；源码 `.ts` 可提交）

### 7.4 worktree 与历史副本

- `.worktrees/**` — git worktree 登记目录，不是普通源码目录，不得 `git add`。
- `historical-worktrees/**` — 历史 worktree/副本，不得混入主仓库提交。
- paradev-build 内部或外部的任何 agent 临时 checkout。

特别注意：`.worktrees/t-ab7166d4` 仍有 `yanhuo-remote-v2/internal/control` 修改，可能与主工作区 Go 变更重叠。未来提交前应人工决定它是废弃实验、已合并到主工作区，还是需要单独 salvaging；不得直接覆盖或删除。

### 7.5 大体积验收证据

默认不入库：`docs/rc-final-evidence/**`、`docs/rc-c-final-evidence/**`、`docs/rc-d-final-evidence/**` 的大体积运行目录、`docs/rc-b-final-evidence/**`、`docs/level4-desktop-evidence/**`、截图、完整 renderer network jsonl、重复失败诊断 run、大型测试日志。

可入库替代物：最终 Markdown/JSON 报告、哈希清单、关键小日志、证据索引及 artifact 保存位置说明。

## 8. `.gitignore` 未来补充建议（需单独审查）

根仓库建议增加或确认：

```gitignore
.worktrees/
historical-worktrees/
yanhuo-coder/dist-candidate-*/
```

paradev-build 建议确认是否需要：

```gitignore
apps/desktop/.electron-vite.isolated-*.config.ts
```

不建议简单把 `docs/rc-*-evidence/` 全部 ignore 后又全量 add；应先决定证据发布策略。

## 9. 未来实际提交前检查清单（授权后执行）

1. 再次记录根仓库与 paradev-build HEAD、branch、status。
2. `git diff --check` 与 `git -C paradev-build diff --check` 无 whitespace error。
3. 对 stat-only/换行噪声文件逐一确认，不盲目加入。
4. 对每个 commit 使用明确 pathspec 暂存，禁止 `git add -A` / `git add .`。
5. 每个逻辑 commit 至少运行其对应测试；最终源码态重跑关键 gate。
6. 检查是否误暂存：`*.pem`、`.env`、数据库、`dist-candidate`、`.cache`、`.tmp-*`、`.worktrees`、截图证据。
7. 在 paradev-build detached HEAD 状态下先决定发布分支策略；不得让提交只停留在无引用 detached HEAD。
8. 不要修改历史 worktree，不要自动清理其他 agent 资源。
9. 确认两个 tracked deletion 是有意删除/迁移。
10. 不执行推送，除非用户再次明确授权。

## 10. 推荐的最小可行提交序列

如果时间不允许拆成 17+1 个精细 commit，建议至少保持以下 9 个独立 commit：

1. 根仓库：Yanhuo CLI 源码。
2. 根仓库：Go controld/Bot/审批/远端控制。
3. 根仓库：验收工具与 CI。
4. paradev-build：ACP/chat-runtime/Yanhuo Coder 生命周期。
5. paradev-build：effective preset/第三方 Agent 路由。
6. paradev-build：远端 connector/双工作区/离线隔离。
7. paradev-build：Windows 项目/Git/终端/shell env/PTY 兼容。
8. paradev-build：性能优化与构建发布基础设施。
9. 根仓库：最终文档与证据索引。

低于这个粒度会显著降低可审查性；尤其是 Bot 审批、双工作区隔离、Windows 终端/shell 行为和性能优化不应混成一个巨型 commit。

## 11. 当前版本完整备份建议

在未来正式提交前，建议至少保留三类仓库外备份：

1. **补丁备份**：根仓库与 paradev-build 的 `git diff` 二进制补丁、untracked 源码清单及 tar 包。
2. **候选包备份**：完整 rc-d2 `.cache/yanhuo-electron-rc-d2-20261223/` 或至少 `release/`、`BUILD-MANIFEST.json`、`SHA256SUMS.txt`。
3. **证据备份**：`docs/rc-d-final-evidence/run-d1-20261223/` 的最终证据子集，尤其 linux-e2e、wlu-cli、wlu-builtin、build、source-freeze、最终 regression log。

这些备份应放在仓库外或受控 artifact storage；不要把大体积备份重新复制进工作区。
