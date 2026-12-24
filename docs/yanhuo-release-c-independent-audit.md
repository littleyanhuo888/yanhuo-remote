# Yanhuo Remote Release-C 独立审计报告

审计时间：2026-12-22T16:31Z–19:27Z（UTC；含 17:37Z 审计后修正复核、18:35Z 补充复核、19:19Z INC-5/6 处置复核与 19:27Z metadata nit 复查）
审计人：独立审计子代理（未参与本轮开发）
对象候选包：`paradev-build/apps/desktop/.cache/yanhuo-electron-rc-c3-20261222/`
安装器：`release/YanhuoRemote-2.0.12-x64.exe`，期望 SHA256 `eb13b3dfbc3436fce6eef58d51b6f7262e4611f3ffbb381a3c8f8802322a10a7`
方法：不采信开发代理自述；对哈希全部独立复算，对统计数字从原始样本重算，对 harness 做源码级 gate 审查，对截图做目视核验。

> **审计后修正复核（2026-12-22T17:37Z）**：主 Agent 已按本报告意见完成文档修正，复核结论与裁定变化见文末 **§11**。复核仅覆盖文档一致性修正，未重跑任何测试/端到端；裁定 **CONDITIONAL 不变**。
> **补充复核（2026-12-22T18:35Z）**：进一步的只读交叉核验发现 2 项新开放项（外围 Agent open-as-chat 有效预设解析不一致；WLU Host API 边界措辞过度收窄）和若干证据状态更新，见文末 **§12**。裁定仍为 **CONDITIONAL**，发布条件由 4 项更新为 6 项。
> **INC-5/6 处置复核（2026-12-22T19:19Z）**：主 Agent 对上述两项的文档处置经只读核查属实；INC-6/COND-6 已闭环，INC-5 按明确披露的 legacy/custom 外围风险接受但产品缺陷未修复，COND-5 为 disclosure-satisfied-risk-open。见 **§12.6**；裁定仍为 **CONDITIONAL/high**。

---

## 0. 总体裁定

**裁定：CONDITIONAL（有条件可发布）**，置信度：高。

- **C3 候选包可信。** 构建真实性、字节级 delta、端到端身份连续性、Bot 审批语义、离线严格拒绝、性能测量口径均经独立复算确认，未发现伪造或张冠李戴。
- **未发现测试被削弱的证据。** 相反发现多处加固：open-as-chat 测试从 5 个失败契约为 27 个扩展断言；main-process blocking ratchet 阈值未被提高（测试仍然失败并如实披露）；1200ms 观察窗口径修正未改动任何 gate 阈值；harness 在两次运行间的唯一 diff 是纯基础设施加固（详见 2.4）。补充复核同时发现：open-as-chat 扩展测试本身未覆盖所有真实调用路径，存在一个外围有效预设解析不一致（§12.2，INC-5）；这是覆盖缺口/产品一致性问题，不是测试被故意削弱。
- **核心验收链路无必须立即阻断发布的产品证据缺陷**，但存在 6 项条件/开放风险（见下）；在所需披露、处置或书面接受完成前，不应宣布正式发布。

**发布条件（CONDITIONAL 的"条件"）：**

1. **顶层最终报告缺失**【✅ 已满足，见 §11.2】：`docs/yanhuo-release-c-final.md/.json` 初始审计时不存在；现已产出并复核。发布前必须产出该报告，且必须包含：c3-final 首次失败及其基础设施归因、暖重连 ≤5s 目标未达成、19 项未解决真实风险（main-process blocking 2 / Windows shell quoting 9 / browser extension patch 8）、WLU 非纯 UI 边界（persistToken 登录、engine API 设置；后由 COND-6 补记第三项 workspace fixture rename）、`realExternalMessagingPlatform=NOT TESTED` 的范围限制。
2. **19 项未解决真实测试风险必须作为已知问题随发布披露并立项跟踪**，不得在任何发布材料中被表述为"全部通过"。其中 `main/lib/remote-ide-connector.ts (3>0)`、`main/lib/remote-ide-runtime.ts (4>0)` 的 sync recursive fs 违规就在本轮新增的远程运行时代码内，与 Release-C 功能直接相关，建议发布前至少完成严重性评估（冷路径 vs 热路径）。
3. **暖重连/冷启动性能目标未达成必须如实对外表述**：场景 A 两次 connected 为 8188ms/5213ms（>5s），Electron 重启后显式首次文件访问 18463ms，D 首次部署 P50 40.54s。若"暖重连 ≤5s"属于硬发布指标，则据此单条应改判 NOT_READY；本审计按"披露型指标"处理为条件项。
4. **远端测试机资源遗留需决定处置**：审计时快照中的 2 个残余 formal `yanhuo acp` 会话（2000070/2003598）在 18:33Z 只读复查时已消失；但 formal 侧 5 个 2–3 天前旧 release pty-daemon、handoff pty-daemon 1702577、host-service 1998812 仍在，nested 冷启动 sshd 2006510 与 nested host-service 2009862 仍在，managed-test host 1233968 及其 pty-daemon/mock provider/14 个 `yanhuo acp` 也仍在。开发方未擅自清理是正确的（遵守不杀进程约束），但发布前应由授权人员决定清理或书面接受。
5. **外围 Agent 的 open-as-chat 有效启动预设解析不一致已明确披露并作为 legacy/custom 外围风险接受，但产品缺陷仍未修复**【披露义务已满足/风险开放，见 §12.6】：`pi` 配置被改写为 `omp` 时，terminal-preset/direct-chat 路径仍按原始 presetId `pi` 进入 `pi-acp`，而不是按 `resolveAgentLaunchPresetId` 判定的 `omp` 回退终端；host 端还会因 `chatLaunchPresetId(config)=omp` 与 harness preset `pi` 不匹配而不套用该配置 env。反向地，host 端明确支持 custom agent 运行 claude/codex/vibe 时 chat，但 renderer 常规入口无法到达。这不影响已验收的 yanhuo-coder 主链路，也未证明是 Release-C 新回归；主 Agent 已选择按范围外遗留风险披露/接受，而不是构建后改源码。若未来发布决策不接受该风险，则必须源码修复、重建和复验（§12.2/§12.6）。
6. **WLU Host API 边界措辞需小修正**【✅ 已满足，见 §12.6】：harness 除 persistToken 与 engine API 外，还用 `workspace.update` API 重命名工作区做 fixture disambiguation（`tools/windows-local-ui/wlu-harness.mjs:659-674`）。这不是冒充导入或验收交互；最终报告/Windows UI 报告已补记该第三项 fixture 写入，并把 Host API 边界改述为“除三项明确边界外只用于核验”，原措辞问题闭环（§12.3/§12.6）。

---

## 1. 构建/新鲜度/结构（rc-c3-build）

### 1.1 独立复算确认（recomputed）

| 项 | 期望/归档值 | 本审计复算 | 结果 |
|---|---|---|---|
| 安装器 SHA256 | `eb13b3df…10a7` | `eb13b3dfbc3436fce6eef58d51b6f7262e4611f3ffbb381a3c8f8802322a10a7` | ✓ 一致 |
| 安装器大小 | 226,469,860 | 226,469,860 | ✓ |
| `app.asar` SHA256 / 大小 | `792239e4…44b1` / 148,272,244 | 同左 | ✓ >50MB |
| C2 `app.asar` SHA256 | 与 C3 相同 | `792239e4…44b1`（C2 实测） | ✓ C2/C3 字节相同 |
| `controld.exe`（C2 与 C3） | `ac5ef2b6…7a1f` | 两侧均 `ac5ef2b6…7a1f` | ✓ |
| `yanhuo-coder-acp.mjs`（dist 与 release 两份） | `bba1b856…48f4` | 两份均一致 | ✓ |
| `host-service.js` / `pty-daemon.js` / `host-worker.js` | `23064108…` / `b134c82a…` / `1092c4e6…` | 全部一致 | ✓ |
| SHA256SUMS.txt 条数 | 6699 | 6699 | ✓ |
| **全量 `sha256sum -c`（6699 条）** | 归档日志 exit 0 | **本审计独立重跑：exit=0，6699 条全部 `: OK`，零失败** | ✓ 强确认 |
| `resources/app` 覆盖目录 | 不存在 | 不存在（win-unpacked 下无 `resources/app`） | ✓ 无网页版降级红线问题 |
| 手机 web 标记 | `mobileWebMarkers:[]` | 抽查 resources 结构仅 bin/migrations/remote-host 等正常内容 | ✓ |

### 1.2 C2→C3 delta 独立复核（recomputed）

本审计不依赖归档的 `c2-c3-sha256sums-delta.json`，直接用 `join/comm` 独立比对两个候选包的 SHA256SUMS.txt：

- 两边各 6699 条，**无新增/删除文件**，**恰好 17 条哈希不同**，差异文件清单与归档 JSON 完全一致。
- 功能性差异仅 `dist/resources/bin/yanhuo-coder-acp.mjs` 及其 release copy（C2 `5780cc73…` → C3 `bba1b856…`）；其余 15 条为安装器/blockmap/latest.yml/builder-debug.yml/BUILD-MANIFEST/control-plane-manifest 时间戳派生物及 8 个 renderer `.js.map`。
- `.js.map` 差异实质核验：diff 显示仅 `import.meta.ROLLDOWN_FILE_URL_<nonce>` 虚拟模块名不同（如 `ykb1zIozoJBMq4UvQnlhcQ` → `6MQCagmCrZzS5dHPKhXWKQ`）。解析 app.asar 头部（7089 个文件）确认 **`.js.map` 文件数 = 0**，因此 sourcemap nonce 差异不影响 asar 字节——归档解释成立。同时暴露构建非严格 bitwise 可重现（归档已自行披露为后续工程项）。
- Unicode 修复实质核验：C3 bundle 含 `powershell.exe`（2 处）与 `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=…` 前缀，**无 `cmd.exe` 残留**；C2 bundle 使用 `cmd.exe` 且无 powershell。源码 `paradev-build/apps/yanhuo-coder-acp/src/sandbox.ts:317-321` 与 bundle 一致。修复为真。

### 1.3 新鲜度（读取归档 + 独立复扫）

`post-build-source-freshness.json`：扫描 14 个源码根、8613 个文件，构建结束后修改数 0。扫描根明确包含 `apps/yanhuo-coder-acp/src`（本轮修复对象）。补充复核中，本审计用独立 Node 递归遍历同一批 roots（并把归档中实际不存在的 `apps/yanhuo-subagent-mcp/src` 纠正为真实包根 `apps/yanhuo-subagent-mcp`）扫描 **9805 个当前文件**，`mtime > buildEnd+1s` 的数量仍为 **0**。归档计数 8613 与本审计全文件递归计数不可直接比较（归档扫描脚本的过滤规则未随证据保存），且归档字面 root `apps/yanhuo-subagent-mcp/src` 不存在；这属于证据质量瑕疵而非反证，因为纠正后的实际包根 2 个文件也被本审计覆盖且均早于构建。抽查源码/harness 当前状态与构建产物一致（如 sandbox.ts 与 bundle 内容对应、yanhuo-coder linux-x64 artifact `6b6aa917…` 与远端运行 CLI 哈希一致，见 2.6）。

---

## 2. 最终 packaged Linux/Bot/离线端到端（c3-final-r2）

### 2.1 总体结构

`docs/rc-c-final-evidence/c3-final-r2/rc-final-e2e-report.json`：14 个阶段全部 PASS，`overallVerdict=PASS`；运行窗口 16:03:18–16:15:39Z。harness gate 源码审查（`tools/level4-desktop/rc-packaged-e2e.mjs`，93 处 hard-throw）确认：`overallVerdict` 要求**每个** step 均 PASS，任何硬断言失败即整体 FAIL 且 exit=1；未发现 softFail/allowFailure 类弱化模式。

chain-of-custody 核验：三个 harness 文件（rc-packaged-e2e.mjs / cdp-client.mjs / mock-model-server.mjs）当前磁盘哈希与 custody 记录**逐字节一致**（运行后未被修改）；根仓库 HEAD `8ddb28491bfa…`、paradev-build `9de33c96e7…`（detached）与本审计 `git rev-parse` 实测一致。

### 2.2 身份连续性与 Bot 语义（读取归档 + 交叉一致性复核）

- 机器/工作区/会话身份链：`machineId=ef99a23beb…`（离线截图目视一致）、`workspaceId=b0a2281b…`、`chatSessionId=1dd5cdce…`、`harnessSessionId=yc-fbd55eceb4ceaf08` 贯穿 yanhuoCoderIdentity 与 sameSessionBotAndLongTask；Host PID 1998812 全程不变。
- 审批链：`pendingApprovalId=approval:call-counter-2`，`runningTurnId=botApprovalTurnId=botRunningTurnId=cf94de10…`；`counterToolCallsAfterApprove=1`、重复 approve 后仍 `=1`、`duplicateInboundDeduplicated=true`。审批取证 journal（approval-forensics-after-approve.json）中该 approval 呈 `answered` 终态。
- 桌面关闭后继续运行：4 次离线采样 36→43→50→58 严格增长；`remote-counter-final.log` 逐秒连续（16:08:15Z 起 1 行/秒，pid=2003711 恒定）；重开时 count=77、sessionStatus=running、Host PID 不变——"运行中接管"而非事后读历史。取消后冻结 108→108、pid DEAD、重复取消幂等（"No active turn to cancel"）。`/continue` 产生新 turn `5bee6b20…` 且 `continueCreatedNewHostTurn=true`，`HISTORY_VERIFIED:HIST_496549599584` 在 Bot 与 packaged UI 双侧可见。
- 时间线交叉核验无矛盾：审批回复到达 harness（16:08:17）晚于 counter 首行（16:08:15）可由 Bot 回复链路延迟解释（approval 先在 host journal 落账，回复经 relay 轮询返回），approval-forensics 时间戳（before 16:08:10 / after 16:08:19）与此兼容。
- 错误目标拒绝：`/machine unauthorized-machine-999`、`/workspace unauthorized-workspace-999` 均被拒绝且未创建会话。
- 截图目视核验（本审计直接查看像素内容）：`09-electron-pending-approval-before-bot.png` 显示真实审批对话框，命令文本含 `c3-final-r2` 计数器命令、HIST token 与报告一致；`14-packaged-cloud-offline-no-fallback.png` 显示"暂时无法连接/主机已离线"、主机ID `ef99a23beb8f0c656e728a459e1d82bd`、无任何本地回退内容。16 张 PNG 均为 2878×1824 真实截屏、大小各异。
- `mock-model-requests.jsonl` 3 条请求与 REMEMBER→ACTION_COUNTER_LONG→ACTION_VERIFY_HISTORY 时序一致；`paidModelCalls=0`；离线前后 mock 请求数 3==3（离线期间无模型流量）。

### 2.3 离线严格拒绝与恢复

`offlineNoFallback`：`offlineUiShown=true`、`leakedLocalData=false`、`staleTargetDataRemainedVisible=false`、`offlineWriteRejected=true`、终端拒绝（visibleXterms=0）、无新终端/会话创建、Bot `/status` 被明确拒绝（"target machine … is offline"）；恢复后同工作区、原会话、Host PID 不变、Bot 绑定恢复、恢复写入经独立 SSH 核验留在远端。editor 内容尾部可见 `RC_PACKAGED_EDIT_c3-final`（失败运行）与 `RC_PACKAGED_EDIT_c3-final-r2` 等历史标记序列——跨运行的物理痕迹链一致，难以伪造。

### 2.4 首次失败运行的处置（重点核查）

- c3-final（15:49:06–15:56:45Z，`overallVerdict=FAIL`）与 c3-final-r2（16:03:18–16:15:39Z）使用**同一候选包、同一默认 alias**（报告字段核实）。
- 失败直接证据核实：`c3-final/harness-stdout.log` 第 71–78 行确为多次 `Connection closed by 198.18.6.42 port 19978`（boxd 官方别名 `yanhuo001.boxd` 的网关地址），错误为 `Failed to reconnect to Linux Host after Packaged Electron relaunch`，10 个前置阶段 PASS 后中断——与 `c3-final/FAILURE-ANALYSIS.md` 叙述一致，失败目录完整保留，**未隐瞒**。
- harness 两次运行间 diff（本审计直接 diff 两个 harness-snapshot 副本，981 字节差）：仅 (1) `RC_SSH_ALIAS` 环境变量覆盖（默认值不变）、(2) ssh keepalive 参数、(3) `ensureHop1Tunnel()` 透明重启 + `infrastructureEvents` 记录、(4) relaunch 前后两处调用。**无任何断言、阈值或 gate 改动**——属合法基础设施加固，非测试削弱。r2 的 `infrastructureEvents=[]` 与 keepalive 生效后隧道未再断开自洽。
- **披露缺口（计入 inconsistency）**：c3-final-r2 的权威报告 JSON 本身完全未提及首次失败（无 `priorRun`/`c3-final` 引用）；`release-c-regression-summary.json` 亦仅注 "Authoritative … is RC-C3 run c3-final-r2"。披露目前仅存在于证据目录层面（FAILURE-ANALYSIS.md 与同目录保留的 FAIL 报告）。由于顶层 `yanhuo-release-c-final.md` 在初始审计时尚不存在，"最终报告是否披露首次失败"当时无法验证——这是发布条件 1 的核心内容【✅ 已于 17:37Z 闭环，见 §11.2】。

### 2.5 已在报告中注意到的测量/设计要点（非缺陷但须知情）

- relaunch 后工作区恢复观测使用 `requireFileTree:false`（harness 注释说明：pane active-tab 是窗口本地状态，不跨进程重启保留），文件访问改由独立硬断言 oracle 完成（`relaunchCloudFileAccess.correctTree=true`）；代价是首次文件访问耗时 **18462.6ms** 被如实记录但无门限。该设计有源码内注释支撑，非暗中放行，但 18.5s 的冷恢复体验须随发布披露。
- 热切换 20 个 cycle 中 `terminalUsableSinceClickMs` 全为 null（"no terminal surface restored in this workspace within probe window"），`agentUsableSinceClickMs` 10/20 为 null——即热切换"actionable"实测的是**编辑器可交互**，终端/agent 面板的恢复延迟未被测量。测量方法段落对此有如实说明（"absence is not zero"），但发布材料不得把 actionable P50 表述为"全部面板可用"。
- renderer 的 network/input recorder 不跨完整 Electron relaunch 持久化：最终报告 §5.3 已披露 `renderer-network-events` 首条为 16:09:19.526Z、输入记录更晚，因此 16:08 审批窗口不能被这些 json 单独取证。471/471 `isTrusted=true` 与 `respondToApproval=0` 仍是重连后窗口的阳性证据，但不能单独排除审批瞬间的外部输入；审批结论主要依赖 host journal、Bot 时序、mock 请求、counter 物理输出与截图多链互证。

### 2.6 远端运行时与 CLI 指纹

- `actualRemoteRuntimeHashes` 与候选包内 `resources/remote-host` 完全一致（含修复后的 `yanhuo-coder-acp.mjs bba1b856…`）。
- 远端 standalone CLI `/home/boxd/.yanhuo-ide/bin/yanhuo` 哈希 `6b6aa917…` 与本地 `yanhuo-coder/dist-candidate-20261219/linux-x64/yanhuo` **本审计实测一致**；build-manifest `sourceHash=ac18182f…` 与当前源码哈希一致（报告字段），probe version 0.2.0。

---

## 3. Windows 本地完整 UI（WLU）

- 两份报告 `run-c3-final-cli` / `run-c3-final-builtin` 均为 11/11 PASS、`overall=PASS`。harness（`tools/windows-local-ui/wlu-harness.mjs`，41 处 hard-throw）gate 审查：`overall` 要求 failCount=0 且 partialCount=0，严格。
- 身份区分核验：cli 模式 `engineMode=cli`，进程 `yanhuo.exe` pid 9788 为 host-service 直接子进程；builtin 模式 `engineMode=builtin`，**无外部 yanhuo.exe**，agent 进程命令行精确指向 packaged win-unpacked 物理路径 `resources/resources/bin/yanhuo-coder-acp.mjs`（即 logical resource `resources/bin/yanhuo-coder-acp.mjs` 在 Windows win-unpacked 布局下的物理位置；wlu-report.json 命令行证据为 `release\win-unpacked\resources\resources\bin\yanhuo-coder-acp.mjs`）——两种模式非互相冒充，与 `docs/yanhuo-windows-local-ui-final.md` 第 3/4 节一致。
- 真实 UI 核验：项目导入经 Windows 原生 common-item-dialog（`wlu-folder-dialog.ps1` 存在且被引用），覆盖普通/中文路径/带空格/空仓库/重名/重复导入 6 例；文件树/编辑/Ctrl+S/右键新建重命名/git 状态-diff-分支-worktree 归属/终端中文多行 Ctrl+C 重开多终端/审批 Allow once/Deny/取消/重开恢复均有结构化证据。`groundTruth.gitStatus`（`M hello.txt` + untracked）与 changesPane 一致。
- 中文乱码修复核验：builtin 与 cli 两轮 `cjkProbe.decoded` 均为 `中文输出测试_WLU`（matchesExpected=true），`transcriptChineseMangled=false`，transcript 摘录含未乱码中文；cwd probe 精确匹配 worktree。与 ACP 源码级 21/21 测试互证。
- 非纯 UI 边界嵌入机器可读证据：`authNote`（controld 密码登录 + 应用自有 electronTRPC persistToken，因生产 UI 仅提供外部浏览器 OAuth）与 `configurationNote`（engine 选择经 host API 设置）——这两项披露属实，未冒充完整 OAuth/设置界面验收。补充复核发现还有第三项 fixture 写入：harness 用 `workspace.update` 给自动命名工作区重命名以便 sidebar 精确点击（源码内注释称 test-fixture hygiene，见 `wlu-harness.mjs:659-674`）；它不影响“导入本身经真实 UI”的结论，但在 18:35Z 时未纳入两份最终报告“Host API 只用于核验最终状态”的概述，计 INC-6/COND-6；19:19Z 复核确认该披露已补正并闭环（§12.6）。
- mock-model-requests 时序（REMEMBER×2→WRITE_ALLOW→WRITE_DENY→SYSINFO…）与工具测试流程一致；两轮各 37 张截图。
- WLU harness chain-of-custody 弱点：两个 run 目录均未冻结 `wlu-harness.mjs` 副本；当前文件 mtime 为 15:41:42Z，落在 cli run（15:40:40–15:43:49Z）内。Node 在进程启动时已加载 harness，因此 cli run 实际执行的是启动时读取的字节内容（可能等于当前内容，也可能是编辑前版本），但该启动时内容未归档；builtin run（15:45:22Z 起）按 mtime 推断使用当前内容，却无哈希快照可字节证明；且该 harness 当前在 root 仓库为 untracked，无 Git 对象身份锚点。两个 run 的结构化日志、截图、进程/文件证据仍互证通过，本项不推翻 WLU PASS，但证据链强度低于 c3-final-r2 三个 harness 的 frozen-hash custody。
- 轻微项（已自行披露）：文件树右键仍显示 macOS 残留"在Finder中显示"。

---

## 4. 性能

### 4.1 热切换（独立从原始样本重算）

- 样本量：`cycles` 数组 20 条，方向交替，**恰好 10 cloud-to-local + 10 local-to-cloud** ✓。
- P50 重算（type-7）：L2C tree 429.55 vs 报告 430、actionable 763.85 vs 764；C2L tree 329.7 vs 330、actionable 640.25 vs 640——全部一致（ rounding 内）。原始 samplesMs 与 cycles 逐条核对一致。
- 泄漏：`leakWindows` 全空、`postCorrectWrong` 全 0、`correctFinalStable` 全 true；报告 crossMachineLeaks=0 ✓。
- 1200ms 观察窗未计入 actionable：harness 源码确认 `observerLocal.firstCorrect` 之后 `Promise.all([measureFileOpenInteraction, measureSurfaceReadiness, observerLocal.done])` **并行**推进，交互测量不等 trailing window 结束；gate 阈值未变（tree p50≤1000 / actionable p50≤2000 / leaks=0）。
- 尾延迟：L2C actionable max **3496.2ms**（首轮）、P95 2299ms——保留在样本中未删除，`yanhuo-cloud-cold-start-final.md` 第 1/3 节如实披露。
- 限制：终端/agent 面板恢复未测（见 2.5）；route==fileTree 逐样本相同（热路径下首帧即正确，与原始 cycle 数据一致，非编造）。

### 4.2 冷启动 n=5（独立重算 + 载荷指纹复核）

- 目标文件 `docs/rc-c-final-evidence/coldstart-isolated/coldstart-c3-n5-final.json` **存在且完整**（completedAt 16:26:49Z，errors=[]，runner log EXIT=0）；无需等待轮询。
- D（首次部署）n=5、E（升级部署）n=5；本审计从原始样本重算：D total P50 40543.58ms（报告同值）、E total P50 29806.24ms（报告同值）；`formalUnchanged=true`。
- **分位数方法不一致（计入 inconsistency；✅ 已于审计后修正解决，见 §11.3）**：D/E 摘要使用 nearest-rank（`Math.ceil`），n=5 时 P95 恒等于 max；而 `yanhuo-cloud-cold-start-final.md` 第 2 节方法学声明"分位数使用 type-7 线性插值"。方向保守（高估尾部），不构成粉饰，但方法表述与实现不完全一致。
- 载荷真实性：本审计解压证据 tgz 并复算——`host-service.js 23064108…`、`pty-daemon.js b134c82a…`、`yanhuo-coder-acp.mjs bba1b856…`（含 Unicode 修复）、`host-worker.js 1092c4e6…`，与 C3 候选包运行时**逐字节一致**。测量确为 C3 载荷。
- 范围如实：`limits.whatThisDoesNotMeasure` 明确不含 Electron renderer/controld relay/反向隧道/首次文件打开；`syntheticUpgradePayload=true` 有标注。

### 4.3 connect trace 场景覆盖（核查是否夸大）

- c3-final-r2 report `connectTraces.attempts` **仅 2 条，全部为场景 A**（8188ms/5213ms，均 connected）。B–F 无生产 waterfall 样本。
- `yanhuo-cloud-cold-start-final.md` 第 8 节如实声明：B 不声称性能达标、C 未单独制造样本"不夸大覆盖"、A 有 n=2、F 由热切换实测覆盖。**未发现夸大表述**。
- 网络归因：`tools/perf-switch/network-baseline.json` 原始样本支持结论——`ssh true` p50 4343.38ms（本审计从 8 个样本按 type-7 重算一致）、并行 probe+inspection 4208ms vs 串行 8218.5ms；ControlMaster 在 Windows 不可用的结论有实测记录。归因有数据支撑。
- **目标未达成如实披露**：暖重连 ≤5s 未达成（5213ms 仍超），报告明示"不能虚报"——此为本审计发布条件 3 的依据。

---

## 5. 回归汇总核对（regression）

逐项与原始日志核对：

| 套件 | 汇总声明 | 原始日志核验 | 结果 |
|---|---|---|---|
| desktop-full（Windows） | 9593 pass / 77 fail / 1 error / 9670 tests / 920 files / exit=1 | 日志尾部逐字一致 | ✓ |
| 77 失败分类 | 13 组覆盖 77、0 unassigned、19 项真实风险披露 | 重算分组计数合计=77；failure-names 77 条全部被分组覆盖（模糊匹配 0 遗漏） | ✓ |
| main-process blocking 2 | 未解决真实风险 | failure-excerpts 显示 `terminal-host/client.ts 3>2`、`windows-child-process-patch.ts 3>0`、`windows-console-hide-preload.ts 3>0`、`remote-ide-connector.ts 3>0`、`remote-ide-runtime.ts 4>0`；ratchet 阈值**未**提高（测试仍失败） | ✓ 未隐瞒 |
| shell quoting 9 / browser-ext patch 8 | 未结案/需专项审计 | 分类原文如实标注 D/E 与 E 级，未归入噪音 | ✓ |
| desktop-critical-workspace | 1343/0 | 日志一致（1343 pass, 278 files, EXIT=0） | ✓ |
| desktop-agent-preset | 27/27 | 日志一致；测试含"catalog absent 时仍 gate"等 fail-closed 用例 | ✓ |
| open-as-chat | 27/27 | 日志一致；9 chat preset 正反向 + 非 chat agent 不进 chat + "not limited to terminal builtin catalog"——断言较旧契约**扩展**，无削弱 | ✓ |
| yanhuo-coder | 408/0 | 日志一致 | ✓ |
| yanhuo-coder-acp（post-unicode） | 21/0/77 expects | 日志一致 | ✓ |
| host-service Windows full | 3229/0（c1 日志复用） | 日志一致；复用合法性：c1 e2e 证据中 host-service.js 已为同一哈希 `23064108…`，跨 C1/C2/C3 字节相同、sourceHash 未变，属指纹精确复用 | ✓ |
| host-service Linux full | 3301/0 | 日志一致 | ✓ |
| chat-runtime | 首跑 574+1fail → 完整重跑 575/0 | 两份日志均一致；唯一失败为 5000ms 预算超时，未删测试未提 timeout——flaky 事实披露（按仓库规约"flaky 即 broken"，属测试健康债，非发布阻断） | ✓（附注） |
| pty-daemon integration（POSIX on Windows） | 1 pass/58 fail，PLATFORM_INAPPLICABLE | 分析如实，未声称通过；Windows 侧由 197/0 unit + packaged UI 终端、Linux 侧由 packaged e2e 真实 PTY 覆盖。**注意**：未见 Linux 上跑该 integration 套件本身的记录，Linux PTY 语义覆盖依赖 e2e 单路径 | ✓（附注） |
| go internal/control | ok 58.974s | 日志一致；含审批压力测试 TestHostApprovalStressIdempotencyAndConcurrency（源码核实 rounds=100、4 种竞态场景、journal 级不变量断言，非空转） | ✓ |
| windows-conpty | 6/6 | json 与日志一致 | ✓ |
| git-config-env | 7/7 | 日志一致 | ✓ |
| i18n | 8290 消息、全 locale missing=0、strict compile | 日志表格逐行一致（18 个 locale 全 0） | ✓ |
| typechecks | 全部 exit 0 | 聚合日志中 yanhuo-coder 因路径笔误 EXIT=1 如实保留，分包日志 EXIT=0；`yanhuo-coder-acp-typecheck-c3-final.log` 含 EXIT=0（另有一 15 字节 `-after-unicode.log` 无 EXIT 行，证据质量小瑕疵但非权威件） | ✓（附注） |

---

## 6. Agent preset 根因修复（源码级审查）

- `packages/shared/src/host-agent-presets.ts`：`AGENT_PRESET_FEATURE_FLAGS` 将 `pdev` 映射到 feature flag；注释明确"catalog miss 时消费者必须把 key 本身当二进制名，使 gate 失败关闭"。
- `apps/desktop/src/renderer/lib/agent-launch-command.ts`：`gatedPresetBinaries()` 无条件以 `normalizeProgramName(presetId)` 为种子（catalog miss 时 preset id 即二进制名），再叠加 catalog command；`runsGatedAgent` 对 POSIX 与 Windows 路径/后缀/大小写双路解析，shell 操作符/env 前缀均可穿透。
- **执行入口防线**（非仅 UI）：`usePresetExecution.ts` 中 `allPresets` 过滤（UI 层）与 `executePreset()` 开头再次 `isLinkedPresetLaunchable` 检查（执行层）双重 gate；`isLinkedPresetLaunchable` 解析的是"实际将执行的命令"（live agent command 优先于其快照）。
- 测试覆盖对应风险：`gates the binary even when the preset is absent from the builtin catalog`、`checks each stored command of a deleted link`、`blocks a resolved agent whose live command was edited to a gated binary` 等 27 例全 pass。
- 结论：就“被 feature-flag gate 的 preset binary 是否会被误启动”而言，fail-closed 设计真实实现且双层设防，非仅 UI 修补。
- **补充复核发现的边界缺陷（INC-5/COND-5）**：open-as-chat 的“有效启动 preset”解析在不同入口不一致。`useResolveOpenAsChat`/`agentLaunchPreset` 的契约本身正确，`useAgentChoices` 也计算 `launchPresetId`；但 `usePresetExecution.ts:207-218` 直接用 `linkedAgent.presetId` 调 `acpHarnessForPreset`，`useAgentSessionLauncher.ts:85-99` 又把同一 raw presetId 存入 chat pane，`AcpChatPane.tsx:197/283-291` 据此发送 raw harness 与 configId。于是 `presetId=pi, command=omp --yolo` 的配置会进入 `pi-acp` chat，而不是按 `resolveAgentLaunchPresetId`（`packages/shared/src/agent-models.ts:778-787`）解析为 `omp` 后回退 terminal；host 的 `packages/host-service/src/chat-v3/agentEnv.ts:68-79` 又因 `chatLaunchPresetId(config)=omp` 与 harness preset `pi` 不一致而不套用该配置 env。反向地，`packages/host-service/src/trpc/router/agents/agents.ts:727-775` 与 `packages/host-service/src/terminal-agents/agent-config.ts:112-130` 明确支持 custom agent 运行 claude/codex/vibe 时作为对应 harness chat，但 renderer 的 `resolveAgentLaunchPresetId` 只特殊解析 OMP，`acpHarnessForPreset("custom")` 为空，常规 UI 入口无法到达该 host 能力。该问题不影响 yanhuo-coder 主验收链路，也不是 gate fail-open；但说明 27/27 open-as-chat 测试只覆盖被测 helper/入口，不覆盖所有真实调用路径。

---

## 7. Git/提交计划

- HEAD 实测：根 `8ddb28491bfa747fdcd72547242ee782cb82dff0`（branch fix/kimi-k3.1-pro-audit-20261219）、paradev-build detached `9de33c96e7ded78a35d64b7120466a99ec6b1004`——与预期及 custody 一致。本审计未修改任何 Git 状态。
- `docs/yanhuo-git-commit-plan.md` 审查：
  - C3 关键修复**未遗漏**：Commit 06 明确纳入 sandbox.ts PowerShell/UTF-8 修复及测试；Commit 15 纳入 RC-C3 harness 真实性修正；性能优化（Commit 11）、离线拒绝（Commit 07）、双工作区隔离（Commit 08）等均在分组内。
  - 排除项明确且与实物核对一致：`jwt-rsa.pem`（实际存在）、`NUL`（实际存在）、`.cache/dist-candidate/.worktrees/historical-worktrees/.tmp-*`、大体积证据目录均列入排除；`install-desktop-package.ps1` 硬封死源码核实（目标匹配 `Programs\YanhuoRemote` 即 throw）。
  - 敏感文件名扫描仅 2 处命中，均为测试文件名（ConfigFileSessionTokenSource.test.ts / LocalGitCredentialProvider.test.ts），非密钥。
  - **过时引用（计入 inconsistency；✅ 已于审计后修正解决，见 §11.3）**：计划头部口径快照仍指向 `git-inventory-c1/status-summary-final.json`（2026-12-22T13:34Z，untracked 1793 全展开计数），而 c3-final 盘点（00:03–00:13）为折叠目录计数（root 82+35、paradev 79+398 行），两处数字口径不可直接比较；但计划第 7 节本身要求提交前重新盘点，且文件 mtime（00:36）表明内容已在 C3 完成后修订——属轻微内部不一致，不构成误导。
  - `paradev diff --check` rc=2 实质：141 条 LF/CRLF 警告 + 1 处真实 whitespace error（`packages/host-service/test/setup-env.ts:35` 文件末尾空行）——证据捕获时属实。18:33Z 复查：当前 root/paradev `git diff --check` 均为 rc=0，文件末尾空行已不存在；`setup-env.ts` 当前 diff 包含 test-only git-ceiling guard，且文件 mtime 在构建后（00:03:58），但现有证据不能证明 guard 本体何时引入。计划第 420 行现已更正为“当前 rc=0，但提交前必须重跑”；19:19Z 处置复核再次只读确认两个 diff-check 均 rc=0。不影响候选包 product runtime。
  - 计划引用的 `docs/yanhuo-release-c-final.md/.json` 在初始审计时不存在；现已产出并复核（见 §11.2）。

---

## 8. 已知遗留/资源

- `postrun-remote-process-readonly.txt`（只读快照） transparently 披露：formal 侧 5 个 2–3 天前遗留 pty-daemon（旧 release `5d4397d3…`）、当前 handoff daemon 1702577、host-service 1998812、当时 2 个残余 `yanhuo acp` 会话进程（2000070/2003598）及其 subagent-mcp 子进程；nested 侧冷启动隔离环境 pty-daemon 2006073 与嵌套 sshd 2006510 仍在监听。
- 18:33Z 只读复查（`ps`，未杀进程/未写远端）：formal 侧两个 `yanhuo acp` 已消失；5 个旧 pty-daemon、handoff daemon 1702577、formal host-service 1998812 仍在；nested sshd 2006510 与 nested host-service 2009862 仍在，但当时无子进程，原 nested pty-daemon 2006073 与 18:06 左右短暂出现过的 2023543 均已消失；managed-test host 1233968、其 pty-daemon/mock provider 与 14 个 `yanhuo acp` 仍在。
- `baseline-20261222T0545Z/linux-managed-cli-session-correlation.json`：14 个驻留 CLI 进程全部匹配到已知 idle 会话（unmatchedLiveProcesses=[]），无无主进程。
- 未发现未经授权的清理/误杀证据；亦无证据表明这些驻留进程影响了验收结论（e2e 的进程计数与身份核验均按 workspace 精确关联）。**但**：旧 daemon、nested sshd/host-service 与 managed-test 驻留进程的长期存在是测试环境资源卫生问题，且意味着远端机器并非干净基线——发布条件 4。

---

## 9. 证据充分性分级汇总

**已独立复算/复核（recomputed/verified-at-source）：** 安装器与全部关键二进制哈希；全量 6699 条 sha256sum -c（本审计独立重跑 exit=0）；C2→C3 delta 17 条及文件清单；.js.map nonce 差异实质与 asar 零 sourcemap；Unicode 修复 bundle/源码实质；Linux e2e harness 文件 post-run 未改；c3-final↔r2 harness diff；热切换 P50/泄漏/样本量；冷启动 D/E P50 与 n=5 完整性；冷启动载荷与 C3 运行时逐字节一致；网络基线 ssh true P50；post-build mtime 独立全文件递归扫描（9805/0）；桌面全量 77 失败计数与分组覆盖；各套件 pass/fail 计数与原始日志；agent preset fail-closed 源码与执行入口；open-as-chat 有效 preset 调用链源码；WLU Host API 写入点源码；git HEAD；approval stress 测试实质；截图 2 张目视。

**仅读取归档（read-archive，未发现内部矛盾）：** renderer-network-events.jsonl（1.1MB，未逐行重放）；approval journal 细粒度语义；WLU UIAutomation 交互真实性（有截图与流程证据旁证）；host-service Windows C1 复用测试的执行环境。

**未能验证（insufficient-evidence）：** 冷启动 n=5 的测量机网络状态在测量窗口内是否平稳（无对照）；`realExternalMessagingPlatform` 全链路（真实外部消息平台）未测——三份报告均如实标注 NOT TESTED，属范围限制而非证据缺陷，但发布材料不得暗示已覆盖；WLU cli run 实际执行的 harness 启动时字节内容未冻结归档；16:08 审批瞬间的 renderer 输入/网络取证因 recorder 不跨 relaunch 而不可直接重建（最终报告已披露）。

---

## 10. 结论性回答

1. **C3 候选是否可信？** 可信。证据链在构建指纹、运行时指纹、身份连续性、物理痕迹（counter/编辑器历史/截图）四个独立维度互锁，且关键项均经本审计独立复算。
2. **是否有证据表明测试被削弱？** 没有。逐处核查结果均为未削弱或加固：gate 阈值未动、ratchet 未放水、harness diff 纯基础设施、失败运行完整保留、open-as-chat 断言扩张、口径修正用重采样而非减法。补充复核发现的 INC-5 是“扩展测试未覆盖所有真实调用路径”的产品一致性缺陷，不是断言或阈值被削弱。
3. **是否有必须阻断发布的问题？** 核心验收链路无证据级阻断项。最接近阻断的是：(a) 顶层最终报告缺失导致关键披露无法落地——以发布条件 1 处理【✅ 已满足，见 §11】；(b) 若 ≤5s 暖重连被定义为硬指标则应改判 NOT_READY——本审计未见该指标被定义为硬 gate 的证据，按披露型处理；(c) INC-5 是真实用户路径一致性缺陷，但位于外围 legacy/custom Agent 路径，不影响 yanhuo-coder 主验收证据，按条件 5 处置而非直接 NOT_READY。
4. **CONDITIONAL 的条件**：见第 0 节六条。核心是把已经在证据层诚实存在的内容，在发布级文档中同等诚实地呈现，并对 19 项真实风险、远端遗留、外围 Agent open-as-chat 一致性与 WLU 边界措辞做出处置决定。截至 19:19Z 处置复核：WLU 措辞问题已闭环；open-as-chat 的披露/范围接受分支已满足，但对应产品一致性风险仍开放。

---

## 11. 审计后修正复核（2026-12-22T17:37Z）

### 11.1 复核范围与方法

主 Agent 于本审计完成后（文档 mtime 2026-12-23 01:26–01:30 本地 / 17:26–17:30Z）按本报告意见完成一轮**仅文档层面**的修正。本节为对该修正的只读复核，复核时间约 2026-12-22T17:30–17:37Z。**未重跑任何测试、构建或端到端；未修改任何产品/测试/harness 源码；未做任何 git 变更；未安装/删除/杀进程。** 复核对象为修正后的文档与已归档原始证据之间的只读比对。

### 11.2 发布条件 1（COND-1 / INC-1）——✅ 已满足

`docs/yanhuo-release-c-final.md`（427 行）与 `docs/yanhuo-release-c-final.json` 现已存在。逐项核对本审计要求的披露：

| 本审计要求 | 落地位置 | 复核 |
|---|---|---|
| c3-final 首次失败及基础设施归因 | §5 开头首轮透明披露段 + json `packagedLinuxBotE2e.firstRunTransparency` | ✓ 失败窗口 15:49:06Z→15:56:45Z、10 个前置阶段 PASS、`Connection closed by 198.18.6.42 port 19978`、"基础设施故障后重跑通过，不是产品链路原生一次通过，发布材料不得省略"——与本审计独立核验的事实逐字吻合 |
| 暖重连 ≤5s 未达成 | §6.2、§10.1、§13.4 | ✓ 明确"未达标"，且 §11 写明"若该指标是硬发布门槛，应视为 NOT READY" |
| 19 项未解决真实风险 | §7.1、§10.2/3/4 | ✓ 三组计数与分类与本审计核验一致，未被归入噪音 |
| WLU 非纯 UI 边界 | §4 真实性边界 | ✓ persistToken/engine API 两边界明确披露 |
| 外部平台/付费模型未测 | §1.4、§10.7、§13.7 | ✓ 范围限制明确 |

**超出本审计要求的正向发现**：§5.3 新增披露一项本审计未发现的 harness 取证缺口——renderer network/input recorder 未跨 Electron 完整重启持久化，无法仅凭最终 json 完全排除 16:08 审批窗口的外部输入。本审计对该新声明中的事实数据做了独立核验：`renderer-network-events.json` 首条事件 epoch ms 1797955759526 = **16:09:19.526Z**，与报告声称的"16:09:19Z"精确一致；471 条输入事件逐条检查 `isTrusted=true` 计数=471；`respondToApproval` 出现 0 次——声明属实，且该缺口同时被列入 §10.9 已知问题。这增强了最终报告的诚实性置信度。

### 11.3 INC-2 / INC-3——✅ 已解决；INC-4 不变

- **INC-2（git 计划盘点口径）**：`docs/yanhuo-git-commit-plan.md` 第 5 行现明确标注 C3 快照"使用 Git 默认折叠 untracked 目录，行数不能与 C1 的 `-uall` 展开计数直接比较"；第 420 行补充记录 `setup-env.ts:35` EOF whitespace 为已知未处理琐碎项及处置要求。✅ 解决。
- **INC-3（分位数口径）**：`yanhuo-cloud-cold-start-final.md` 第 25/113 行现明确"D/E n=5 隔离部署样本的实现使用 nearest-rank ceiling，n=5 时 P95=max，方向偏保守"，type-7 声明已限定于热切换/网络基线；json `performance.methodology.quantileMethod` 改为 `mixed-see-quantileMethods`。表述与实现现已一致。✅ 解决。
- **INC-4**（审批回执时序，info 级）：不受修正影响，维持原状。

### 11.4 修正内容的事实准确性核验（非仅存在性）

复核不限于"是否有这句话"，对修正后的关键数值回查原始证据：

| 修正项 | 报告现值 | 本审计回查原始证据 | 结果 |
|---|---|---|---|
| ssh echo roundtrip P50 | ≈4388ms | `network-baseline.json` 原始样本 type-7 重算 4387.80ms | ✓ |
| 生产 probe 形状 P50 | ≈4471ms | 原始值 4471.27ms | ✓ |
| 生产 inspection 形状 P50 | ≈4294ms | 原始值 4293.74ms | ✓ |
| ssh true P50 | ≈4343ms（未变） | 4343.38ms | ✓ |
| 340ms RTT 归因 | 标注"二次归因；来自 `ssh -v` 逐跳时间戳分析，非本次 n=8 基线的直接 RTT 样本" | json `effectiveEndToEndRttEvidence` 同义表述 | ✓ 不再混为直接测量 |
| 并行/串行对照窗口 | 标明来自 `warm-path-live.json` 06:23Z、runtimeAlreadyVerified 暖缓存形状，"不是 C3 最终 n=5 部署样本本身" | json `parallelSerialComparison` 含 source/measuredAt/shape 三要素 | ✓ |
| E synthetic payload | "带 whitespace sentinel 的 synthetic payload（`syntheticUpgradePayload=true`），不是一次真实版本号升级" | json `limits.syntheticUpgradePayload=true` | ✓ |
| chat-runtime 首轮超时 | 改述"没有完成根因定位，不能把它证明为'环境时敏'……未根因 flake/测试健康债" | `small-suites-rc1-analysis.md` 第 8 行（mtime 01:27，确为审计后修订）；regression summary 仍保留 `FAIL_FIRST_THEN_PASS_RERUN` 结构与首跑 exit=1 | ✓ 未隐藏首跑失败 |
| 证据副本完整性 | `coldstart-isolated/network-baseline.json` 被引用为基线来源 | 与 `tools/perf-switch/network-baseline.json` sha256 逐字节相同（`1b0149ff…`） | ✓ |

另核验：修正未引入回归——C2 参考轮 D/E 对比（53.12/40.00s，n=3）现明确标注"C2→C3 没有性能产品 delta……不能宣称为优化效果"，与本审计第 4 节口径一致；热切换表数值（430/764/2299/3496、330/640/753/785）未被改动。

### 11.5 复核结论

- **在 17:37Z 该次复核范围内未发现新的不一致**；全部 6 项声称的修正均核验为真实落地且数值准确。后续更宽范围补充复核发现的 INC-5/INC-6 见 §12。
- **verdict 不变：CONDITIONAL，置信度高。** 理由：修正全部为文档一致性层面，不改变任何实质条件项——19 项真实风险仍未解决（COND-2 的披露义务已落地但风险本身开放）、暖重连 ≤5s 仍未达成（COND-3 披露已落地）、远端遗留资源仍待授权处置（COND-4 已列入最终报告 §9.4/§10.11 但物理处置未发生）。COND-1（文档缺口）已闭环，剩余条件项的性质从"披露缺失"转为"已如实披露的实质开放项"，这正是 CONDITIONAL 裁定的本义。
- 轻微后续项（非不一致）：`release-c-final.json` 的 `independentAudit.postAuditCorrectionsNotFullyReaudited=true` 与 md §11/§12 中"尚未再经同一独立审计代理全量复核"的表述在撰写时属实，本节复核完成后该表述已过时；主 Agent 可选择更新该标志，不影响任何结论。
- 最终元数据复核（2026-12-22T17:52Z）：`release-c-final.json` 的 evidenceIndex 新增 independentAuditMarkdown/Json 两条路径（指向真实存在的本审计文件）、generatedAt 更新、final.md 敏感扫描措辞改为"token/password 赋值形态"——均为元数据级变更，只读确认无新增不一致（详见 json `postAuditReReview.minorCorrections` MINOR-1/MINOR-2）；裁定 CONDITIONAL 不变。

---

## 12. 补充复核（2026-12-22T18:35Z）

### 12.1 范围与方法

本节为 17:37Z 文档复核之后的进一步只读交叉核验。范围：agent open-as-chat 调用链源码、WLU harness 边界与 custody、post-build freshness、全量 sha256sum 复跑、git diff-check 当前状态、远端进程新鲜状态、敏感文件遗留。未重跑测试/构建/e2e，未修改产品/测试/harness 源码，未做 git mutation，未杀进程，未写远端。

补充复核中本审计重新执行的关键只读命令/检查：

- 在候选包目录重跑全量 `sha256sum -c SHA256SUMS.txt`：**exit=0，6699/6699 OK，bad=0**。
- 用独立 Node 递归扫描 post-build freshness roots（纠正 `yanhuo-subagent-mcp` root 后）：**9805 files，postBuildModifiedCount=0**。
- 用独立 Node 对 C2/C3 `SHA256SUMS.txt` 再比对：**c2=6699，c3=6699，different=17，added=0，deleted=0**，差异清单与 §1.2 一致。
- 18:33Z 通过 SSH 对远端执行只读 `ps` 快照；未做任何进程处置。

### 12.2 INC-5 / COND-5：open-as-chat 有效 preset 解析在部分入口不一致

事实链（全部为当前源码只读核验）：

1. `resolveAgentLaunchPresetId`（`packages/shared/src/agent-models.ts:778-787`）明确约定：`pi` preset 的 command 若实际是 `omp`/`omp.exe`，能力/launch surface 应按 `omp`；`omp` 没有 ACP chat harness。`useResolveOpenAsChat.test.ts:67-75` 也断言“an omp command on a pi config launches as omp, which has no chat”。
2. `useAgentChoices.ts:35-39` 正确计算 `launchPresetId`，多条 workspace-create 路径也正确使用它。
3. 但 terminal preset 执行路径 `usePresetExecution.ts:207-218` 直接用 `linkedAgent.presetId` 判断 `acpHarnessForPreset`；`useAgentSessionLauncher.ts:85-99` 又用 raw `config.presetId` 填充 chat pane；`AcpChatPane.tsx:197/283-291` 用 raw preset 推导 harness并把 `agentConfigId` 发给 host。
4. host 的 chat-v3 `createSession` 路径按客户端传来的 harness 建 session；`acpCatalogue.ts:100-108` 的 `pi-acp` binary 是 `pi`。因此在 ACP chat enabled 时，`pi` config overridden to `omp` 会经上述入口尝试 Pi chat，而不是 OMP terminal。若 Pi 不存在则用户看到启动失败；若 Pi 存在则启动错误 agent。
5. 环境叠加也不一致：`packages/host-service/src/chat-v3/agentEnv.ts:68-79` 只允许 `chatLaunchPresetId(config) === presetId` 的配置 env；此时前者是 `omp`、后者是 `pi`，所以即便错误进入 Pi chat，原配置 env 也不会套用。
6. 反向不一致：host `packages/host-service/src/trpc/router/agents/agents.ts:727-767` 与 `packages/host-service/src/terminal-agents/agent-config.ts:112-130` 明确支持 custom agent 运行 claude/codex/vibe 时 chat（`agents.test.ts` 覆盖 claude/codex 路径），但 renderer 的 `resolveAgentLaunchPresetId` 只特殊解析 OMP，`acpHarnessForPreset("custom")` 为空，所以常规 UI 入口不会把这些 custom agent 打开为 chat。host 能力与 renderer 可达性不一致。

审计判断：

- 这不是 yanhuo-coder 主链路缺陷；WLU 与 Linux/Bot e2e 使用的 `yanhuo-coder` harness 不受影响。
- 这不是 preset feature-gate fail-open；§6 原结论对 pdev/gated binary 仍成立。
- 这也不是测试被削弱；相反是扩展后的 helper 测试没有覆盖所有真实入口。
- 但它是真实用户路径的一致性缺陷，且直接与“open-as-chat 契约已修正”的宽泛发布表述相关。因此在 18:35Z 新增 COND-5：发布前应修复，或明确作为 legacy/custom 外围路径遗留风险披露并限定“已修正”的范围。19:19Z 复核确认主 Agent 选择了后一披露/范围接受分支，但产品缺陷仍未修复（§12.6）。

### 12.3 INC-6 / COND-6：WLU Host API 边界措辞过度收窄

`tools/windows-local-ui/wlu-harness.mjs:659-674` 在 importProjects 后通过 `workspace.update` POST 重命名每个自动命名 workspace，源码注释明确用途是 fixture hygiene/sidebar disambiguation，而非 interaction under test；两份 run report 中 workspace 名均已是 `wlu-*` 形态，证明该路径实际执行。该事实没有削弱“项目导入本身经真实 UI 与原生 common-item-dialog”的结论；但它是对应用状态的 Host API 写入。

在 18:35Z 复核时，`docs/yanhuo-windows-local-ui-final.md:24` 与 `docs/yanhuo-release-c-final.md:92/376` 概括为“Host API 只用于独立核验最终状态”，同时又只列出 persistToken 与 engine API 两个边界。字面上这与 `workspace.update` 不符。正确披露应类似：Host API 除三项明确边界（token persist、engine 配置、workspace fixture rename）外只用于独立核验最终状态。故新增 COND-6；严重性低，属于必要的发布文档准确性修正。该修正已在 19:19Z 处置复核中确认落地（§12.6）。

### 12.4 证据状态更新

- **WLU harness custody**：两个 run 目录没有 frozen harness copy；当前 `wlu-harness.mjs` mtime 15:41:42Z 落在 cli run 内。cli run 执行的是进程启动时读取的字节（可能等于当前内容，也可能是编辑前版本），该启动时字节未归档；builtin run 按 mtime 推断使用当前字节。此外，`wlu-harness.mjs` 当前在 root 仓库是 **untracked**（`git status --short` 为 `??`，`git ls-files` 无匹配），没有 Git 对象身份可作为 custody 锚点。这不推翻 WLU PASS（结构化日志、截图、UI/进程/文件证据互证），但无法达到 c3-final-r2 三个 harness 的 post-run hash custody 强度。
- **post-build freshness**：归档 8613/0 结论得到本审计独立扫描支持（纠正 root 后 9805/0）。归档 root 字面包含不存在的 `apps/yanhuo-subagent-mcp/src`，属证据质量瑕疵；实际包根两个文件 mtime 为 Dec 15，远早于构建。
- **diff-check whitespace**：证据捕获时 `packages/host-service/test/setup-env.ts:35` blank line at EOF 属实；当前该 blank line 已消失，root/paradev `git diff --check` 均 rc=0。`docs/yanhuo-git-commit-plan.md:420` 现已更正为“当前 rc=0，但提交前必须重跑”；19:19Z 处置复核再次只读执行两个 `git diff --check` 均为 rc=0。`setup-env.ts` 是 test-only 文件，其当前 diff 主要是 git-ceiling 安全 guard，不进入 product runtime；文件 mtime 在构建后，但现有证据不能证明 guard 本体何时引入。
- **远端新鲜状态（18:33Z）**：formal `yanhuo acp` 残余已消失；formal host-service 1998812、5 个旧 pty-daemon、handoff daemon 1702577 仍在；nested sshd 2006510 与 host-service 2009862 仍在但无子进程；managed-test host 1233968、pty-daemon/mock provider 与 14 个 `yanhuo acp` 仍在。COND-4 仍未物理闭环。
- **敏感/状态文件遗留**：`yanhuo-remote-v2/.tmp-validation/control-copy/jwt-rsa.pem`、`control.db` 与 `paradev-build/.tmp-validation/connector-2cycle-after-token.json` 仍存在，mtime 为 Dec 18，属前轮 validation 副本，不是 Release-C 构建产物。commit plan 已排除 `.tmp-*`/密钥/数据库类路径；发布归档或提交前仍应由授权流程确认不外泄。本审计未读取 pem/key 或 token 文件内容，只核验存在性、mtime 与大小。

### 12.5 补充复核结论

- 新发现 **INC-5**（medium，产品一致性问题）与 **INC-6**（low，文档准确性问题）；另记录 WLU harness custody 与 freshness-root 两个证据质量弱点。
- 没有发现任何证据表明 C3 构建、e2e 结果、审批语义或性能数据被伪造；也没有发现测试削弱。
- **verdict 不变：CONDITIONAL，置信度高。** 条件数由 4 变为 6：COND-1 已闭环；COND-2/3/4 仍是实质开放项；在 18:35Z 时点，COND-5/6 是本轮新增开放项，其 19:19Z 处置结果见 §12.6。

### 12.6 INC-5/INC-6 处置复核（2026-12-22T19:19Z）

本节仅复核主 Agent 的文档处置；**未重跑测试/构建/e2e，未修改任何产品/测试/harness 源码，未做 git mutation，未杀进程**。核查方式为只读阅读最终文档/JSON、只读 `git diff --check`（非测试）以及敏感文件存在性/mtime/size 核验。

1. **INC-5 / COND-5：披露义务满足，产品风险仍开放。** `docs/yanhuo-release-c-final.md:77-85` 准确描述 pi→omp 应回退 terminal 但 terminal-preset/direct-chat raw presetId 缺陷，以及 custom claude/codex/vibe host chat 能力 renderer 不可达；`:226`、`:324`、`:385`、`:427` 同步收窄；`:352` 明确选择按 legacy/custom 外围路径遗留风险披露/接受，而不是构建后改源码。`docs/yanhuo-release-c-final.json` 的 `desktopRemainingFixes.openAsChat.status=helper-contract-fixed-peripheral-entrypoints-open`、`judgementReasons[6]` 与 `independentAudit.supplementalReview.inc5Disposition` 一致。该处置满足 COND-5 的“明确披露并范围接受”分支，因此 COND-5 状态改为 **disclosure-satisfied-risk-open**；INC-5 状态为 **open-accepted-risk**。**这不是源码修复**，发布材料不得把该缺陷说成已修复。
2. **INC-6 / COND-6：文档修正足够，闭环。** `docs/yanhuo-release-c-final.md:103-104` 与 `:393`、`docs/yanhuo-windows-local-ui-final.md:24-30` 均明确列出第三项 Host API 边界：`workspace.update` 仅将自动命名 workspace 改为 `wlu-*` 短唯一名用于 sidebar fixture disambiguation，不是导入或被验收交互；final.json `windowsLocalUi.disclosures[2]`/`hostApiBoundary` 同步。`tools/windows-local-ui/wlu-harness.mjs:667-672` 的 fallback 与报告“失败时降级为按位置点击”一致。INC-6 **resolved**，COND-6 **satisfied**。
3. **相关文档状态。** `docs/yanhuo-git-commit-plan.md:420` 已更正 setup-env EOF whitespace：本复核只读执行 `git diff --check` 与 `git -C paradev-build diff --check` 均 rc=0；提交前重跑要求仍保留。`docs/yanhuo-release-c-final.md:305-309/323/325` 与 final.json `gitAndEnvironment` 对远端遗留和 `.tmp-validation` 状态披露同 18:33Z 快照一致；三个 `.tmp-validation` 文件仍存在（只核验存在性/mtime/size，未读内容）。COND-4 与 NB-11 的实质状态不变。
4. **残余文档 nit 已后续修正（2026-12-22T19:27Z 极小只读复核）**：`docs/yanhuo-release-c-final.json` 可解析，`independentAudit.postAuditCorrectionsNotFullyReaudited` 已为 `false`，且 `independentAudit.postSupplementalDispositionReview` 摘要已存在；此前 metadata nit 消失，verdict 不受影响。

**结论**：INC-6/COND-6 闭环；INC-5 按明确接受的外围风险保留开放，COND-5 披露义务闭环但产品风险未闭环。未发现新的证据级矛盾；verdict 仍为 **CONDITIONAL/high**。
