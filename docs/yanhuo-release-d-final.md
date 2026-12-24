# Yanhuo Remote Release-D 最终报告

生成时间：2026-12-24（本地）  
候选：**rc-d2-20261223 / YanhuoRemote 2.0.12**  
结构化版本：`docs/yanhuo-release-d-final.json`  
最终判断：**CONDITIONAL**

> 结论含义：rc-d2 已经具备在本机 Windows 上进行**受控正式安装/灰度验证**的证据；不建议在未接受本报告列出的性能、平台、CLI 版本与测试债条件前，把它作为广泛生产正式版推送。

---

## 0. 红线执行声明

本轮全程：

- **未执行** `git commit` / `git push` / `git reset --hard` / `git clean -fd`；
- **未安装** rc-d2，未覆盖 `%LOCALAPPDATA%\Programs\YanhuoRemote`；
- **未把** `yanhuo-remote-v2/web` 或任何手机网页版 payload 放入桌面安装目录；
- **未调用**真实付费模型，未向真实外部消息平台发消息；
- 使用真实 packaged Electron、真实 Windows ConPTY、真实 Linux host、真实远端 CLI/PTY/文件系统；模型侧仅使用隔离 mock provider。

## 1. 执行摘要

Release-D 完成了本轮质量收口的核心目标：

1. **19 项重点失败：19/19 FIXED**。
2. 最终 Release-D 桌面全量回归：**9712 pass / 8 skip / 0 fail / 0 error，9720 tests / 923 files，exit=0**。
3. C2 77 项历史失败全部有最终映射：**19 FIXED、43 TEST-FIXTURE-FIXED、6 PLATFORM-SPECIFIC、9 REPLACED-WITH-EQUIVALENT-COVERAGE、0 STILL-FAILING、0 NOT-RUN**。
4. 全新 rc-d2 候选包构建并核验通过：**58/58 PASS、6699 个 SHA256SUMS 文件全部一致**。
5. Windows 本地 standalone CLI：**11/11 PASS**；Windows builtin ACP：**11/11 PASS**。
6. Linux 云端/Bot packaged e2e 最终 r2：**14/14 PASS**。
7. 热切换性能达标，跨机器泄漏 0。

但不能判定 RELEASE READY，主要因为：

- Electron 重启后的首次云端文件访问仍为 **18114.7ms**，远未达 5 秒优化目标；
- terminal/agent 面板恢复探针存在系统性 null，不能宣称全部面板恢复达标；
- macOS node-pty crash-port 防护在当前精简预编译分发中确实缺失；
- `packages/agent-setup` 的 shell-wrapper POSIX/legacy managed-binary 测试债仍未清零（已在回归报告明确披露，不属于 desktop suite 计数）；
- standalone `yanhuo.exe` 验收使用的是 2026-12-19 构建，本轮没有把独立 CLI 作为新 artifact 重建；
- Git 基线尚未入库，`paradev-build` 仍处于 detached HEAD。

## 2. 候选包身份与核验

| 项 | 值 |
|---|---|
| 候选根目录 | `paradev-build/apps/desktop/.cache/yanhuo-electron-rc-d2-20261223/` |
| 构建时间 | `2026-12-23T17:40:51.036Z` |
| 版本 | `2.0.12` |
| win-unpacked | `release/win-unpacked`（约 755 MiB） |
| 安装器 | `paradev-build/apps/desktop/.cache/yanhuo-electron-rc-d2-20261223/release/YanhuoRemote-2.0.12-x64.exe` |
| 安装器大小 | 226,492,631 bytes |
| 安装器 SHA256 | `0523b44b7ecbf5bb29d349db1a1a064a2ca501b029aeb7045427bbd4ac351803` |
| win-unpacked `YanhuoRemote.exe` SHA256 | `b03997d0e3e6e53af7f6dddbc4c524f483d30d759a5ce5e9389435728100392f` |
| `resources/app.asar` SHA256 | `1a44cf98eff5fc875b7993150501945c820b0e3c5f40adfb120b0c5d973d51c6` |
| packaged `controld.exe` SHA256 | `ac5ef2b604afa119e54fdc4c5bbeddd9056c6377dae1e26af1867a1247177a1f` |
| remote runtime hash | `5b2264fc699253559d4c2c3f48247d37ae04081dd151720680b31e3115780724` |
| remote `host-service.js` SHA256 | `42881e8c7504323f7b184725d855099c461bf57ea9ad6fd9025284efa2b64268` |
| remote `pty-daemon.js` SHA256 | `b134c82aa83e1621b4a85d80fe4aece032f3085d300cc77f2b3a02c55fd6094f` |

构建新鲜度：`reusedDist=false`、`reusedControlPlane=false`、`skippedBundles=false`。首次 d1 构建被 anti-stale host-service guard 正确阻断；rc-d2 是在重新构建 host-service 后产生的全新候选，不是复用 d1 半成品。

核验结果：`docs/rc-d-final-evidence/run-d1-20261223/build/release-d2-candidate-verification.json`：

- **58/58 PASS**；
- **6699/6699** SHA256SUMS 文件一致；
- `app.asar` 148,307,025 bytes（>50MB）；
- `resources/app` 不存在；
- `yanhuo-v2-install.json` 不存在；
- `latest.yml` sha512/size 与 blockmap 核验通过；
- asar 内 `electron-chrome-extensions@4.10.0` 的 CJS/ESM/preload 与工作区 patched install 字节一致，patch marker `.bun-tag-30b211dadd3711c7`。

## 3. 桌面全量回归与 19 项重点失败

权威报告：

- `docs/yanhuo-release-d-desktop-regression.md`
- `docs/yanhuo-release-d-desktop-regression.json`
- `docs/yanhuo-release-d-19-issues.md`
- `docs/yanhuo-release-d-19-issues.json`

最终轮原始日志：`docs/rc-d-final-evidence/run-d1-20261223/desktop-full-windows-d1-final.log`。

| 指标 | 最终值 |
|---|---:|
| pass | **9712** |
| skip | 8 |
| fail | **0** |
| error | **0** |
| tests | 9720 |
| files | 923 |
| expect() calls | 74790 |
| exit code | 0 |
| wall time | 201.73s |

迭代透明记录保留：attempt1 为 9703/8/1/1，attempt2 为 9708/8/1/1，attempt3 为 9709/8/0/1，attempt4 才是最终 9712/8/0/0。没有把这些中间失败写成“一次通过”。

### 3.1 19 项重点失败

**19/19 FIXED**：

- main-process blocking：2/2 FIXED；
- Windows shell quoting/login/argv：9/9 FIXED；
- browser extension patch assertions：8/8 FIXED。

### 3.2 C2 77 项历史失败映射

| 状态 | 数量 |
|---|---:|
| FIXED | 19 |
| TEST-FIXTURE-FIXED | 43 |
| PLATFORM-SPECIFIC | 6 |
| REPLACED-WITH-EQUIVALENT-COVERAGE | 9 |
| STILL-FAILING | 0 |
| NOT-RUN | 0 |

独立审计对 77 项映射做了系统性 cross-check：62 个 claimed-pass 在最终 raw log 中核验存在，6 个 claimed-skip 核验为 skip，9 个 not-observed 正确缺失，0 mismatch。

### 3.3 desktop suite 覆盖边界

`bun test` 数字只覆盖 `apps/desktop`，不代表 `packages/*` 每个包级测试在 Windows 全绿。独立复跑 `packages/agent-setup/src/shell-wrappers.test.ts` 仍为 **22 pass / 11 fail / 33 total**；逐项分类见 `docs/rc-d-final-evidence/run-d1-20261223/shell-wrappers-windows-classification.json`。这些失败主要是 removed managed-binary 配置的过期夹具、POSIX bash/zsh 平台边界和两个 fixture bug；不是 Release-D 引入的 Windows desktop 回归，但属于后续必须处理的跨平台测试债。

## 4. 关键技术问题闭环

### 4.1 Electron main-process blocking

结论：**本轮明确违规已解决**。

- `remote-ide-connector.ts` / `remote-ide-runtime.ts` 的同步子进程、递归文件复制/删除、tar/runtime staging 路径改为异步子进程、`fs/promises`、有界并发、generation-based cancellation 与 staging 清理。
- 独立审计扫描生产 main 非测试 TS：无 `execSync` / `spawnSync` / `execFileSync` / recursive `rmSync` / `cpSync` 非注释命中；静态 ratchet 没有提高，反而有部分 zero-tolerance 收紧。
- 代表性 runtime packaging workload 的 event-loop max delay 中位数：**2745.172ms → 31.277ms**；reverse-order control 仍为 legacy 2533.360ms vs converted 42.500ms，两种实现产物 hash 完全一致。
- 限制：这是 plain Node workload 对照，不是完整 packaged Electron IPC/Chromium 负载测量；另有小型 preference JSON 同步读写残留（低危，非秒级阻塞）。

### 4.2 Windows shell、登录与 Git env

结论：**在 Release-D scoped Windows/Linux 执行链上可信**。

已完成：

- 本地 Windows argv 与远端 POSIX shell 文本序列化分离；
- `cmd.exe` / PowerShell 使用各自可执行 argv，PowerShell 正确传导 native command exit code；
- 生成 POSIX 命令增加 `commandKind="posix"` 标记；默认 shell 为 cmd/PowerShell 时显式解析 Git Bash，找不到时 fail-closed 为 `PRECONDITION_FAILED`，不再把 POSIX 脚本静默放进 cmd；
- 登录切换、API billing、hosts add 使用真实 Git Bash/MSYS、真实 argv/env/exit-code harness 与真实 node-pty/ConPTY 验证；
- hostile `$(touch ...)`/backtick canary 未执行；假密钥未出现在 stdout；
- `GIT_CONFIG_COUNT` 只传播完整 KEY/VALUE 三元组，Windows terminal integration 标准入口恢复为 10 pass / 0 fail / 3 skip（3 skip 为 POSIX-only）。

关键验证：echo harness **16/16**、exec-chain harness **12/12**、真实 ConPTY harness **1/1**、原 9 项相关 4 文件 **41 pass / 0 fail**、shell 分类与 cmd/PowerShell argv 新增测试 **8/8 PASS**。

残余边界：

- `\server\share` 前导双反斜杠在 Windows→MSYS argv 边界实测交付为 `\server\share`，已 pinned 为通道边界；
- typed-input/stdin 的字节精确结论不能泛化到 CommandTerminal argv 通道；
- 没有完整 click-level CDP shell-chain acceptance；
- 不修改真实用户登录状态、全局 Git 配置或凭据。

### 4.3 浏览器扩展依赖与补丁

结论：**依赖版本、补丁和最终 asar 字节一致**。

- 8 个历史失败的根因不是补丁缺失，而是 Windows CRLF 使 LF-only 文本断言/bundle 提取失效；
- 验证已升级为结构化函数/语义行为检查，并增加 dependency consistency： pinned version、installed version、`patchedDependencies`、Bun lock、patch bytes、`.bun-tag` marker；
- 最终聚焦测试：**56 pass / 0 fail / 363 expects**；
- 独立审计用自写 asar parser 复核最终包：`dist/cjs/index.js`、`dist/esm/index.mjs`、`chrome-extension-api.preload.js` 与工作区 patched install 字节一致，asar 内部 integrity 9/9；
- 未通过修改 `node_modules` 作为交付，未放宽扩展权限。

### 4.4 第三方/自定义 Agent 的 Chat/Terminal 路由

结论：**effective preset 路由已统一**。

核心规则位于 `packages/shared/src/agent-models.ts` 的 `resolveAgentLaunchPresetId(presetId, command)`：

- omp/omp.exe 一律归为 `omp`；omp 无 ACP harness 时 fail-closed 到 terminal；
- custom preset 运行 claude/codex/vibe（含 `vibe-acp`、`.exe/.cmd/.bat`、引号、路径分隔符）时归为对应 CLI preset；
- 未知或 wrapper 歧义命令 fail-closed，不凭名称误判为可信 ACP Agent；
- 内建 preset 永不重新归类；
- pane `agent.id` 存生效 preset id，`agent.configId` 存配置实例 id；
- ACP chat session 采用 session-first harness 派生，后续编辑/删除配置不会让已有会话搁浅。

覆盖入口包括 new chat/open chat、preset execution、switch/fork/newChat、AcpChatPane、forked pane、surface fork source、model catalog、open-as-chat；host `launchIdentity` 使用同一 executable extraction，修复 Windows `claude.exe`/spaced path 续投匹配 latent bug。

验证：shared agent-models **109/109**、host agents **86/86（140 expects）**、resolveChatLaunchConfig **12/12**、useResolveOpenAsChat **29/29**、linkedPresetGating **15/15**，desktop/host/shared typecheck exit 0。

### 4.5 跨重启验收证据链

`rc-packaged-e2e` / CDP client 已补齐跨重启 renderer evidence：

- `renderer-evidence-index.json`：`crossRestartPreserved=true`，总事件 **8664**；
- launch1：harness 9、network 4440、input 151、automation 117；
- launch2：harness 5、network 3194、input 475、automation 273；
- 事件带 phase、evidenceSeq、targetUrl、input/automation channel，可区分 CDP automation 与 renderer 输入；
- 不记录密码、token 或敏感请求头。

准确解释：本轮 Linux run 的审批由 Bot 完成，因此 desktop renderer capture 中 `approvalRequestCount=0` 是预期现象，不表示证据缺失；桌面 UI 审批/拒绝/取消已在 Windows WLU 双引擎验收中单独实证。

## 5. 真实端到端验收

汇总：`docs/rc-d-final-evidence/run-d1-20261223/acceptance-summary.json`。三组验收都运行在**同一个 rc-d2 win-unpacked/app.asar/controld** 上。

### 5.1 Windows standalone CLI 引擎

报告：`docs/rc-d-final-evidence/run-d1-20261223/wlu-cli/wlu-report.json`  
结果：**11/11 PASS**

关键身份：

- chatSessionId `9050b977-febd-4071-8a0a-5c74ecadfd63`
- harnessSessionId `yc-fed11b79b2e81ea3`
- agentConfigId `720d41ed-c469-4529-b492-f6f7c2002a22`
- standalone CLI PID 23052，路径为隔离 HOME 下 `.yanhuo-coder\bin\yanhuo.exe`，命令含 `acp`，由 packaged host-service 托管；
- 没有把 builtin ACP 与 standalone CLI 身份混用。

覆盖：导入项目、中文/空格路径、文件读写、Git/diff、Windows 终端、ACP、模型选择、审批/拒绝、取消、重开恢复。审批后 allow 文件真实写入正确 worktree；deny 文件不存在；取消后 stream stopped。

重启恢复必须准确描述：`sessionsBeforeRelaunch=6`、`sessionsAfterRelaunch=7`、`sessionsPersisted=true`；`transcriptRestoredImmediately=false`，但激活历史 tab 后可见 `REMEMBER HIST_64312d66696e616c` 且 `transcriptVisible=true`。因此应称为**持久化恢复成功、需 tab 激活后可见**，不能称为“transcript 立即恢复”。

### 5.2 Windows builtin ACP 引擎

报告：`docs/rc-d-final-evidence/run-d1-20261223/wlu-builtin/wlu-report.json`  
结果：**11/11 PASS**

关键身份：

- chatSessionId `32fab7cb-924d-4bce-9d9c-56acfceaefbf`
- harnessSessionId `yc-a1661bd6d3315793`
- agentConfigId `6c32c203-1c91-4b93-b5d2-4e04b2ba5f2a`
- builtin ACP bundle 由 packaged `YanhuoRemote.exe` 托管，命令包含 packaged `resources/bin/yanhuo-coder-acp.mjs`；未运行 installed standalone CLI。

审批/拒绝/取消结果与 CLI 模式一致。重启后 `sessionsAfterRelaunch=6`、`transcriptRestoredImmediately=true`、`transcriptVisible=true`。

### 5.3 Linux 云端与 Bot 接管

报告：`docs/rc-d-final-evidence/run-d1-20261223/linux-e2e/rc-final-e2e-report.json`  
runId：`d2-final-linux-r2`  
结果：**14/14 PASS**

关键对象：

| 项 | 值 |
|---|---|
| machineId | `ef99a23beb8f0c656e728a459e1d82bd` |
| projectId | `f1a0c964-8c4a-4b4e-974e-33ab29b14e04` |
| workspaceId | `b0a2281b-7986-4936-9dbf-527c5e88087a` |
| chatSessionId | `593e4e44-f5c0-48f7-93e7-287970f8e90c` |
| harnessSessionId | `yc-4f7772370a0d9eeb` |
| agentConfigId | `63fc8212-a92d-432d-a019-dc9ed892a752` |
| remote host PID | 2246352 |
| remote CLI PID | 2251017 |
| counter/tool PID | 2251233 |
| running turnId | `6c297203-a278-402d-8688-0fd6337b4c50` |
| pending approvalId | `approval:call-counter-2` |

实证要点：

- 远端 host 从旧 release 切换到 rc-d2 runtime `5b2264fc…`，host/pty/runtime 文件 hash 逐项匹配；
- 桌面与 Bot 使用同一 harness session；Bot 看到同一 approval/turn；
- 单次审批只执行一次工具，重复 inbound 被去重；
- 关闭整个测试桌面后，远端 counter 从 30 持续增长到 83，host PID 不变；
- 桌面重开时 session 仍为 running 并接管同一任务；
- Bot cancel 后 counter 进程为 DEAD，计数冻结在 114；重复 cancel 返回 `No active turn to cancel.`，不会误伤其他任务；
- 错误机器/工作区拒绝，离线无本机回退执行，重连后恢复；
- 快速 local/cloud/local/cloud 切换收敛正确，泄漏 0。

诚实披露：第一次 Linux attempt 在 `yanhuoCoderIdentity` 失败。分类文件 `linux-e2e-attempt1-agent-config-assertion/attempt1-classification.json` 结论为 **ACCEPTANCE-HARNESS-FIXTURE-FIXED**：P1-1 之后新会话正确携带 seeded agentConfigId，而 harness 仍要求旧版 null shape；最终 r2 改为验证配置行身份，不是放松产品断言，也不是隐藏产品失败。

## 6. 性能结论

完整报告：`docs/yanhuo-release-d-performance.md` / `.json`。

### 6.1 热切换：达标

| 方向 | fileTree P50 | actionable P50 | actionable P95 | max | 泄漏 |
|---|---:|---:|---:|---:|---:|
| 本地 → 云端 | **372ms** | **681ms** | 2509ms | 3949ms | 0 |
| 云端 → 本地 | **270ms** | **530ms** | 620ms | 654ms | 0 |

目标 fileTree P50 ≤1000ms、actionable P50 ≤2000ms、泄漏 0，全部满足。首轮 3949ms/654ms 未从样本中删除。

限制：actionable 实证的是 editor 可交互；terminal 探针在 20/20 热切换循环为 null，agent 输入探针在 C→L 10/10 循环为 null。缺失未按 0ms 计入，因此不能宣称 terminal/agent 面板恢复达标。

### 6.2 冷启动：未达 5 秒目标

Electron 重启后显式首次云端文件访问：**18114.7ms**。

renderer hydration 最大段：

- workspaceRow → hostTarget：**11287.3ms**
- hostTarget → liveHostConfirmed：1905.2ms
- liveHost → hostServiceQuery：2536.3ms
- hostServiceQuery → fileTree：2188.1ms
- fileTree → gitReady：**-596.1ms**（时间戳顺序异常，说明不是严格 waterfall；保留而不隐藏）

### 6.3 首次部署与升级部署

Release-D runtime 的 isolated D/E n=5 已完成，`formalUnchanged=true`、errors=[]、infrastructureEvents=[]：

| 场景 | total P50 | upload P50 | install P50 | host start P50 |
|---|---:|---:|---:|---:|
| D 首次 runtime 部署 | **41546.6ms** | 11473.7ms | 13771.5ms | 5578.2ms |
| E 升级 runtime 部署 | **31578.4ms** | 11283.0ms | 4504.3ms | 5424.4ms |

该测量不包含完整 Electron renderer、controld relay registration、项目恢复或首次文件打开。第一次真实 yanhuo001 production upgrade trace 总耗时 37767.83ms（单样本，不作 n=5 基准）。

### 6.4 网络/SSH 地板

生产形状的 parallel probe+inspection wall P50：**4285.5ms**；serial baseline P50：8405ms。并行节省约 4119.5ms，但 serial inspection 有 13026ms 长尾样本。该地板只代表本次 `yanhuo001.boxd` 网络窗口，不可泛化为所有环境。

## 7. 独立审计结果

交付物：

- `docs/yanhuo-release-d-independent-audit.md`
- `docs/yanhuo-release-d-independent-audit.json`
- 原始证据：`docs/rc-d-final-evidence/run-d1-20261223/independent-audit/independent-audit-report.json`

审计 verdict：**CONCERNS**；blocking findings：**0**。

审计确认：

- 未发现制造 PASS、隐藏失败或版本不一致；
- 9712 pass 精确计数一致，无重复计数证据；
- ratchet 未提高，部分 zero-tolerance 收紧；
- SHA256SUMS 6699/6699、control-plane source fingerprint、asar integrity、source-freeze 16573/16573 均独立复核；
- WLU/Linux e2e 证据链内部一致，harness chain-of-custody 成立；
- 性能数字与原始样本一致，不利样本未被删除。

审计提出 10 项非阻断关切。主代理已做报告级处理：

- NBC-7 expect-count 外观 bug：已修正；
- NBC-1 shell-wrappers 11 项失败：已在 desktop regression report 明确披露并逐项分类；
- NBC-9 terminal/agent probe null：已在性能与最终报告中明确披露；
- NBC-10 host-service Windows full-suite 红灯：已纳入本报告风险，不作 full-suite green 宣称。

### 7.1 NBC-10 host-service Windows 测试债

审计发现 `packages/host-service` full unit suite 在 Windows 仍为红灯，但定性为**既有平台/fork 债，不是 Release-D 回归**：

- 2026-12-15 的 `.turbo/turbo-test.log` 已经有 535 fail / 163 errors / 2597 pass，早于 Release-D；
- full-suite 中 22 个 session failure 主要是 bun 单进程套件内跨文件 `SUPERSET_HOME_DIR` 污染；
- 单独运行 `background-naming.integration.test.ts` 为 53 pass / 3 fail，无 path-traversal 错误；
- 剩余 3 个 worktree failure 死在约 5000ms 默认 timeout（慢机器 git 操作）；
- direct path-guard probe 通过。

影响：不能宣称 Windows host-service full suite 绿；Windows 侧细粒度回归检测能力受限。实际生产路径已由 Windows WLU 与 Linux packaged e2e 覆盖，但这不能完全替代包级单测健康。


### 7.2 第二轮深度独立审计补充

第二轮独立深审（未参与生产代码修改的深审子代理，结构化记录：`docs/rc-d-final-evidence/run-d1-20261223/independent-audit/deep-independent-audit-report.json`）同样给出 **CONCERNS / conditional-go**，并额外做了两项关键验证：

1. **Linux e2e 从内部自洽升级为外部佐证**：只读 SSH 到 `yanhuo001.boxd` 复核，远端 `releases/5b2264fc…/host-service.js` hash、CLI hash 与证据一致；release-D host-service PID 2246352 在审计时仍存活且命令行指向该 release；远端 `shared.txt` 物理包含 c2/c3/d2 编辑标记链。
2. **attempt1 harness 修改被逐行 diff 证明为正当修正**：仅把旧 `agentConfigId === null` 形状更新为验证 seeded `yanhuo-coder/yanhuo-coder-acp` 配置行身份，生产代码确为 P1-1 刻意携带 config id；断言实际是加强而非放宽。

深审还确认：`sentry.test.ts` 断言净减是因为 `isTelemetryEnabled()` 在源码层硬编码 false，死亡 machinery 被删除且隐私不变式有新断言锁定，不属于弱化；`agent-launch-analytics` 同理在遥测关闭时早退。

深审新增或细化以下非阻断关切，已全部纳入本报告风险清单：

- remote connector 凭据 JSON 缺 restrictive 文件权限（Windows profile ACL 有缓解，但应修）；
- workspace-client `STALE_TIME_MS 5000→20000` 与 slow-procedure batching lane separation 缺端到端陈旧窗口实证；
- 有界 transitive blocking 盲区：machine-id execFileSync probe、legacy home migration 冷路径、agent-setup plugin sync-fs、ratchet 文本扫描范围；
- host-service `yanhuoCoderEngine` 文件锁最坏约 1s 同步自旋；
- host-service 测试会在仓库树留下 `packages/host-service/undefined/worktrees` 残渣；审计期间还有外部测试进程活动，但 460 个 tracked modification 零变化；
- standalone CLI 的 Dec-19 build manifest 记录 `gitDirty: true`；
- `apps/relay-node` 新增 superjson 2.2.6，pty-daemon 0.3.8→0.3.10。

## 8. 其他回归与静态检查

本轮受影响路径已完成以下验证（详细日志在 `docs/rc-d-final-evidence/run-d1-20261223/integration-evidence/` 与各 agent evidence 下）：

- desktop / host-service / shared / agent-setup / pty-daemon TypeScript typecheck：exit 0；
- Lingui strict i18n：18 locales、8291 messages each、missing=0、compile strict 与 compiled-id check 通过；
- renderer-safety 阳性对照：注入 RouterProvider 违规会精确报警；
- shell/terminal/router sweep、daemon-manager、commandTerminalErrorMessage、host terminal integration 等定向套件通过；
- Linux packaged e2e 同时实证远端 host-service、PTY daemon、workspace-client、ACP adapter、Yanhuo CLI、Bot 控制面与离线恢复；
- Windows WLU 同时实证本地 host-service、ConPTY、CLI/builtin 双引擎、文件/Git/终端/审批/取消/恢复。

限制：本轮没有把 host-service Windows full suite 宣称为零失败；原因见 NBC-10。Go control-plane 则可以合法复用 Release-C 细粒度回归：rc-d2 的 Go source fingerprint 仍为 `2e5f5f722b86645ea61d3247928782b280335f45347a6e8ddb7bcda6b2127ea2`，与 C2/C3 完全相同，且 rc-d2 `controld.exe` SHA256 `ac5ef2b604afa119e54fdc4c5bbeddd9056c6377dae1e26af1867a1247177a1f` 与 C3 字节一致；因此 Release-C 的 Go `internal/control` PASS（58.974s，exit=0）与 Bot approval stress PASS（100 race/idempotency，5.47s）对该二进制仍然适用。本轮另外用 rc-d2 packaged e2e 真实验证同一 controld 的云端/Bot/审批/取消/离线路径。

## 9. Source freeze 与 Git 状态

精确冻结：`docs/rc-d-final-evidence/run-d1-20261223/source-freeze/source-freeze-summary.json`。

| repo | HEAD | hashed files | Merkle SHA256 |
|---|---|---:|---|
| root | `8ddb28491bfa747fdcd72547242ee782cb82dff0` | 670 | `c696f187d21742ffb839111b5d93444867782b5d0cce23c396d807b7fa080368` |
| paradev-build | `9de33c96e7ded78a35d64b7120466a99ec6b1004` | 16573 | `898ecf4a7deed45e5aea03da8b643876e691a479e51ace59ab421dfd697d481b` |

注意：

- paradev-build 两个 tracked deletion（`useHostProjectIds/index.ts` 与 `useHostProjectIds.ts`）是有意删除/迁移的候选，但未来提交前必须再次确认无引用残留；
- freeze 后仅验收工具 `tools/perf-switch/coldstart-isolated-sshd.mjs` 做过 harness 健壮性修正（nested SSH reconnect/partial report），该文件 untracked 且不在 rc-d2 生产包中；最终密码学复核确认 paradev-build `16573/16573 unchanged`，root 为 `669/670 unchanged`，唯一变化就是该 harness。新旧哈希与影响分析见 `docs/rc-d-final-evidence/run-d1-20261223/independent-audit/post-final-source-freeze-delta.json`；若未来提交它，需重新 freeze 或记录新哈希；
- 本报告、审计报告、分类文件和 regression 文档修正属于文档/证据，不改变产品字节；
- root 与 paradev-build 工作区仍脏；paradev-build 是 detached HEAD；当前 release baseline 还不是 Git commit/tag。

Git 整理计划已更新：`docs/yanhuo-git-commit-plan.md`。建议保持 18 个逻辑组（Commit 01-17 加 06A）；若时间不足，至少 9 个独立 commit。不得 `git add -A`，不得提交密钥、数据库、构建缓存、worktree 副本或大体积证据。

## 10. 安装准备

报告：`docs/yanhuo-release-d-install-readiness.md`。

当前真实安装目录未被修改。只读盘点显示：

- 当前安装是完整桌面 IDE 形态，不是手机网页版降级；
- 当前 `YanhuoRemote.exe` 与 rc-d2 外壳字节相同；
- 当前 `app.asar` / `controld.exe` 与 rc-d2 不同，因此不是 Release-D 版本；
- 无 `resources/app`，无 `yanhuo-v2-install.json`。

如未来获得授权安装，建议使用受控脚本：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass `
  -File "D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\yanhuo-remote-v2\scripts\install-original-ui-localmode.ps1" `
  -BuiltDir "D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\paradev-build\apps\desktop\.cache\yanhuo-electron-rc-d2-20261223\release\win-unpacked"
```

必须先完成外部备份、hash 复核、磁盘空间检查与回退路径确认。本报告未执行该命令。

## 11. 当前仍存在的风险

1. **冷启动性能**：首次云端文件访问 18114.7ms，距 5s 目标很远；renderer/hostTarget 链是最大瓶颈。
2. **面板恢复测量缺口**：terminal 20/20 probe null、agent probe 在 C→L 10/10 null；editor actionable 达标不等于全部面板恢复。
3. **macOS 平台风险**：当前 `@lydell/node-pty` 精简预编译分发无 crash-port clearing patch；macOS terminal 子进程 crash attribution/保护存在残余风险。
4. **跨平台 shell-wrapper 测试债**：agent-setup 11 项 Windows standalone failure 已分类但未清零；POSIX shell 覆盖需在 Linux/macOS 补跑。
5. **host-service Windows full suite 红灯**：既有平台/隔离/慢机器债；细粒度 Windows 单测回归能力受限。
6. **standalone CLI artifact 版本**：WLU cli 模式使用 2026-12-19 构建的 `yanhuo.exe`；若 Release-D 要同时发布 CLI，需要单独 rebuild/reverify。
7. **OAuth 覆盖限制**：未使用真实外部账号走生产 browser-OAuth 点击流程。
8. **UNC/MSYS argv 边界**：前导双反斜杠会损失一个反斜杠；需要后续产品决策或文档化。
9. **SSH/scp 取消粒度**：单个 in-flight 命令无 hard AbortController cancellation；目前依赖 generation/stage boundary。
10. **main 小型同步 IO**：preference JSON 小型同步读写残留，低危但应后续异步化。
11. **测试时间余量**：最重 RendererRouter 拆分测试约 4.2s/5s，慢机器可能 flake。
12. **供应链/时间窗信任**：test-to-build 有 10 分钟未密码学密封窗口；虽无篡改证据且 post-freeze一致，但不是理论完美的 reproducible chain。
13. **remote connector 凭据文件权限**：bridgeToken/hostServiceSecret 所在 JSON 未设置 restrictive mode；Windows profile ACL 有缓解，但应在后续补丁修正。
14. **workspace-client 网络行为变化缺少端到端陈旧窗口实证**：STALE_TIME_MS 5000→20000 与 slow-procedure batching lane separation 目前主要是单元测试证据。
15. **有界同步/阻塞残留**：machine-id probe、legacy home migration 冷路径、agent-setup plugin sync-fs、yanhuoCoderEngine 文件锁自旋与小型 preference IO 不属于本轮秒级 main blocking 修复成果的全部覆盖范围。
16. **测试残渣/机器静默性**：host-service 测试可在仓库树留下 undefined/worktrees 残渣；审计期间存在外部测试进程，但 tracked release diff 零变化。
17. **供应链备注**：relay-node 新增 superjson 2.2.6，pty-daemon 0.3.8→0.3.10。
18. **Git 基线未入库**：release 还不是 commit/tag；paradev-build detached HEAD 需要明确分支策略。

## 12. 最终判断与安装建议

最终判断：**CONDITIONAL**。

可以成立的说法：

- rc-d2 是本轮真实构建、真实核验、真实 Windows 双引擎与 Linux/Bot 验收通过的候选包；
- 19 项重点失败已全部解决；
- 最新 desktop suite 0 fail / 0 error；
- 安装包与验收版本一致；
- Bot 与桌面能接管同一真实远端任务；
- 未观察到云端本机回退执行或跨机器数据泄漏；
- 热切换达标。

不能成立的说法：

- “所有性能目标全部达成”——冷启动未达标；
- “所有面板恢复都达标”——terminal/agent probe 未测量到恢复；
- “所有 packages 全部测试绿色”——agent-setup 与 host-service Windows 套件仍有既有债；
- “CLI artifact 是本轮新构建”——standalone CLI 用的是 2026-12-19 binary；
- “macOS 已验收”——本轮没有 macOS 验收且有 crash-port 残余风险；
- “release 已入库/tag”——本轮禁止 commit/push，尚待后续整理。

**是否建议正式安装**：对本机 Windows，建议在完成外部备份与回退准备后进行**受控正式安装/灰度验证**；不建议直接广泛推送或把它当作无条件 GA。安装命令与验证/回退步骤见 `docs/yanhuo-release-d-install-readiness.md`。

## 13. 最终收口校验

在文档修正与第二轮深审整合完成后，主代理又执行了最终只读收口校验：

- 校验脚本：`docs/rc-d-final-evidence/run-d1-20261223/final-closeout-verify.mjs`
- 结构化结果：`docs/rc-d-final-evidence/run-d1-20261223/final-closeout-verification.json`
- 结果：**38 pass / 0 fail**
- 覆盖：最终交付文件存在与 JSON 可解析、Markdown 本地证据路径存在、installer/app.asar/controld 当前哈希重新计算一致、候选包无 `resources/app` 与手机 payload marker、最终报告关键计数与验收计数一致、第二轮深审已整合。

该校验不替代独立审计；它只是防止报告收口阶段出现路径错误、JSON 损坏或候选包被意外改动。
