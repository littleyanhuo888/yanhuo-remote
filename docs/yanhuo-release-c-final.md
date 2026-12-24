# Yanhuo Remote — Release-C 最终报告（RC-C3 候选）

日期：2026-12-23（UTC；本地时间 2026-12-23 凌晨）  
候选安装包：`paradev-build/apps/desktop/.cache/yanhuo-electron-rc-c3-20261222/release/YanhuoRemote-2.0.12-x64.exe`  
安装器 SHA256：`eb13b3dfbc3436fce6eef58d51b6f7262e4611f3ffbb381a3c8f8802322a10a7`  
最终判断：**CONDITIONAL**

---

## 1. 执行摘要

Release-C 的 P0/P1 核心验收已经完成：B3 独立审计遗留的桌面 5 项稳定失败全部处理，Agent 预设启动门控改为 fail-closed 并有真实执行入口复核；Windows 本地完整 UI 在真实 packaged Electron 上以 standalone CLI 与 builtin ACP 两种模式分别 **11/11 PASS**；Linux 云端/Bot/离线/切换权威 packaged 端到端 `c3-final-r2` **14/14 阶段 PASS**；C2→C3 字节级 delta 可解释为唯一的 builtin ACP 中文输出修复；构建新鲜度、SHA256SUMS、远端 runtime 指纹和仓库 HEAD 均有证据。

但最终判断不是 RELEASE READY，而是 **CONDITIONAL**，原因没有被隐藏：

1. **冷启动目标未达成**：暖 connector 第二次 5213ms，仍高于 5 秒；Electron 重启后显式首次文件访问上界 18.46s；D/E 隔离部署 P50 分别为 40.54s/29.81s。
2. **桌面全量回归仍有 77 项失败/1 个 error**：其中 58 项可按平台不适用、Windows 权限/文件系统语义、过期测试或夹具问题解释；19 项是不能当作噪音的真实风险/未结审计项（main-process blocking 2、Windows shell quoting 9、browser-extension patch verification 8）。
3. **性能场景覆盖不完整**：离线恢复功能已 PASS，但场景 B/C 没有完整独立性能 waterfall；renderer/workspace-client 首次文件树 hydration 尚缺生产分阶段 trace。
4. **外围 legacy/custom Agent open-as-chat 路径仍有不一致**：不影响已验收的 Yanhuo Coder 主链，但不能宣称所有第三方/自定义 Agent 入口的 chat/terminal 选择一致。
5. 按使命边界未调用付费模型、未向真实外部消息平台发送消息；这些链路不能声称已验收。

因此：该候选包适合**受控评估/灰度/技术预览**，核心远程开发链已有强证据；不建议在没有接受上述条件项的情况下直接作为广泛生产正式版覆盖安装。

本轮严格遵守：未安装、未提交、未推送、未覆盖 `%LOCALAPPDATA%\Programs\YanhuoRemote`、未删除归属不明进程或历史 worktree。

---

## 2. B3 独立审计遗留项闭环

| B3 遗留项 | Release-C 处置 | 证据 |
| --- | --- | --- |
| Agent 预设启动开关失效 | **已修复并 27/27 PASS**。真实根因见 §3.1 | `docs/rc-c-final-evidence/regression/desktop-agent-preset-c2-final.log` |
| PageWatcherPopover 夹具/agentId 不一致 | **已修复测试输入并补充双 Agent/多会话/正确 target 断言**；相关测试在全量与关键套件中通过 | `desktop-full-windows-c2-final.log` 14475-14479、14926 行附近 |
| paradevToolDisplay 路径 ENOENT | **已修复**。不再按 `/` 字符串截断 `import.meta.dir`，改为向上查找真实存在的 `packages/mcp/src/tools` | `paradevToolDisplay.test.ts`，全量日志中 5/5 PASS |
| fetchPendingCloudLaunch 偶发超时 | **已优化**。目录遍历并行化、文件内容按 64 篇批处理读取，保留“生产调用点唯一”约束；关键套件约 200-240ms 通过 | `fetchPendingCloudLaunch.test.ts`、关键套件日志 |
| Windows 本地完整 UI 缺证据 | **已补齐**。真实 UI/原生文件选择框/文件/Git/终端/Yanhuo Coder/审批/重开恢复，standalone 与 builtin 各 11/11 | `docs/yanhuo-windows-local-ui-final.md` |
| actionable 包含 1200ms 观察窗 | **测量口径已修正**。泄漏观察与交互测量并行；未简单扣减 1200ms | `docs/yanhuo-cloud-cold-start-final.md` |
| 冷启动首次文件访问慢/单样本 | **已补充生产 connect trace、网络基线、D/E n=5**。热切换达标；冷启动仍未达标，如实披露 | 同上 |
| Git 配置空值 preload 差异 | **已处理并补测**。缺失 value/空 key 清除，合法空字符串保留，不改用户全局 Git/凭据 | `task4-environment-audit.md`、git-config-env 测试 |
| Linux managed-test 驻留 CLI | **已只读归因**。14 个进程全部高置信映射到旧显式测试环境 idle 会话；无 pending approval/runaway tool；未擅自清理 | `linux-managed-cli-session-correlation.json` |

---

## 3. 桌面剩余测试修复

### 3.1 Agent 预设启动门控真实根因

根因不是“开关本身不存在”，而是**门控键控错了对象**：

- `AGENT_PRESET_FEATURE_FLAGS` 中仍有历史 gated preset（例如 `pdev`）。
- Host 不保证向 builtin catalog seed 这些 gated preset；品牌替换/Agent 删除后，`getPresetById("pdev")?.command` 可能为 `undefined`。
- 旧实现只拿 catalog 中的 command 去匹配存储命令。catalog 无 command 时，历史数据库里保存的 `pdev` 命令无法被识别，结果在开关关闭时错误放行。
- 关联 Agent 尚未加载或已删除时，旧逻辑还可能只看错误快照，而不是最终真实将执行的命令。

修复策略：

1. `gatedPresetBinaries()` 不再依赖 catalog command 存在；即使 catalog 缺失，也把 preset id 本身作为二进制名进行匹配，fail-closed。
2. 同时兼容 catalog command、Windows `.exe/.cmd/.bat` 后缀、路径分隔符、大小写、env 前缀和 shell 操作符。
3. 执行前使用 `resolvePresetLaunchCommands()` 判断**真正会执行的命令**：关联 Agent 已解析时使用 live command；未加载/已删除时使用历史 snapshot；resolved live command 为空时回退 snapshot。
4. `executePreset` 真实执行入口再次调用 `isLinkedPresetLaunchable`，不是只修 UI 显示。
5. 未启用开关时阻断 gated agent；开关启用时放行；未涉及的正常命令不误伤。

证据：`desktop-agent-preset-c2-final.log` **27 pass / 0 fail / EXIT=0**，覆盖未解析链接、已删除链接、live command 编辑、空 live command、snapshot 回退、多条命令、Windows 后缀/路径/大小写和 lookalike 排除。

### 3.2 PageWatcherPopover

问题属于测试夹具错误：`binding()` 与断言的 agentId 语义不一致。修复后覆盖：Claude/Codex 同时存在、同 Agent 多会话、用户选择第二个会话、正确 terminalId/agentId/workspaceId/hostUrl、云端不误分配本机、异步刷新不错误切换选择。全量日志中目标场景均 PASS；这不是把所有期望值机械改成当前返回值。

### 3.3 paradevToolDisplay

原测试把 Windows `import.meta.dir` 当 POSIX 字符串截断，拼出 `paradevToolDispla/packages/mcp/src/tools`。现改为从当前目录逐层向上查找第一个真实存在的 `packages/mcp/src/tools`，不硬编码本机绝对路径；仍真实检查每个注册工具都有 UI label，未删除检查。

### 3.4 fetchPendingCloudLaunch

原实现串行读整个 renderer 源码，磁盘争用时超过 Bun 5s 预算。现目录读取并行、文件内容按 64 篇有界批处理；保留生产调用点唯一约束。权威关键套件中 `only fetchPendingCloudLaunch asks a host for its pending launch` PASS，耗时约 200ms 级。

### 3.5 open-as-chat 修复范围边界（补充审计新增）

open-as-chat helper/契约测试从旧失败状态扩展到 **27/27 PASS**，且没有被削弱；但后续补充独立审计发现该 helper 没有覆盖所有真实入口，存在一个外围 legacy/custom Agent 一致性缺陷：

- `pi` 配置若把 command 改写为 `omp`/`omp.exe`，正确的 launch surface 应按 `omp`；`omp` 没有 ACP chat harness，因此应回退 terminal。但 terminal-preset/direct-chat 路径仍使用 raw `presetId=pi`，可能错误进入 `pi-acp` chat；同时 host 因 effective preset 是 `omp` 而不会套用该配置 env。
- 反向地，host 已支持 custom agent 运行 `claude`/`codex`/`vibe` 时作为对应 harness chat，但 renderer 常规入口因 raw `custom` 无 harness 而无法到达该能力。
- 已验收的 `yanhuo-coder` 主链路不受影响；没有证据表明这是 Release-C 新回归或 preset feature-gate fail-open。

因此本报告把“open-as-chat 已修正”的范围限定为：被测 helper、workspace-create 相关入口及 27/27 专项覆盖的契约。外围 legacy/custom 入口仍需后续修复，或在发布决策中明确作为已知遗留风险接受；不得用它否定本轮 Yanhuo Coder 主链验收，也不得用 27/27 宣称所有 Agent 入口一致。

---

## 4. Windows 本地完整 UI 验收

权威报告：`docs/yanhuo-windows-local-ui-final.md`

| 运行 | 引擎 | 结果 |
| --- | --- | --- |
| `run-c3-final-cli` | standalone `yanhuo.exe acp` | **11/11 PASS，overall=PASS** |
| `run-c3-final-builtin` | packaged logical resource `resources/bin/yanhuo-coder-acp.mjs`（Windows win-unpacked 物理路径为 `resources/resources/bin/yanhuo-coder-acp.mjs`） | **11/11 PASS，overall=PASS** |

真实性边界：

- 项目导入通过真实 UI 点击“打开项目”；Windows 原生 common-item-dialog 由 UIAutomation 选择目录。
- 覆盖中文路径、带空格路径、普通 Git 仓库、空 Git 仓库、已有项目、两个不同项目同名文件、重复导入。
- renderer 为 `file://...app.asar...`；packaged `controld.exe` SHA256 每轮均为 `ac5ef2b604afa119e54fdc4c5bbeddd9056c6377dae1e26af1867a1247177a1f`。
- Host API 不用于冒充用户导入；除三项明确边界外只用于独立核验最终状态。
- 三个披露的边界：离线验收环境无法完成外部浏览器 OAuth，因此 token 通过 controld 密码登录 + app 自己的 persistToken 写入；Yanhuo Coder engine 选择通过 Host 配置 API 设置；harness 还用 `workspace.update` 将自动命名的 workspace 改成短唯一名，纯属 fixture hygiene/sidebar disambiguation，不是导入或被验收交互。其余文件/Git/终端/Agent/审批/恢复均为真实 UI 或真实进程链。

覆盖结果：文件打开/编辑/保存/新建/重命名、多标签、中文文件、前导空格文件名、Git 状态/diff/分支/worktree 归属、Windows 终端中文/多行/Ctrl+C/关闭重开/多终端、Yanhuo Coder 流式输出、工具调用、权限审批/拒绝/取消、会话恢复、关闭 packaged Electron 后重开恢复。

中文乱码修复：standalone 与 builtin 两轮的 `run_command` cwd probe 精确匹配 worktree，CJK probe 均为 `中文输出测试_WLU`，`transcriptChineseMangled=false`。builtin 进程命令行精确指向 packaged `resources/resources/bin/yanhuo-coder-acp.mjs`，standalone 模式 live PID 是隔离安装的 `yanhuo.exe acp`，两者没有互相冒充。

轻微观察项：文件树右键仍显示“在Finder中显示”，属于 Windows UX 文案 polish，不影响本验收 PASS。

---

## 5. Linux 云端 / Bot / 离线权威 packaged 端到端

权威运行：`docs/rc-c-final-evidence/c3-final-r2/`  
命令记录：`RC_RUN_ID=c3-final-r2 node tools/level4-desktop/rc-packaged-e2e.mjs`  
结果：**overallVerdict=PASS，14/14 阶段 PASS**；运行 2026-12-22T16:03:18Z→16:15:39Z。

首轮透明披露：同一候选包、同一默认 SSH alias 的 `c3-final` 首次运行（2026-12-22T15:49:06Z→15:56:45Z）在 10 个前置阶段 PASS 后失败，直接证据为 boxd 网关 `Connection closed by 198.18.6.42 port 19978` 导致 Electron relaunch 后无法重连 Linux Host；失败目录与 `FAILURE-ANALYSIS.md` 完整保留。随后 harness 仅增加 SSH keepalive/隧道透明重启与 `infrastructureEvents` 记录，未放宽任何断言或 gate；权威 `c3-final-r2` 的 `infrastructureEvents=[]`。这是基础设施故障后重跑通过，不是产品链路原生一次通过，发布材料不得省略。

| 阶段 | 结果 | 关键证据 |
| --- | --- | --- |
| remoteBaseline | PASS | 远端 Host/runtime 只读基线 |
| packagedAuthenticity | PASS | `file://` packaged renderer、app.asar/controld 哈希匹配 |
| remoteLifecycleDeployment | PASS | 远端 runtime hash `a38b60bf9534…` 与包内一致；Host PID 1998812 不变 |
| remotePtyDaemonLifecycle | PASS | pty-daemon 0.3.10 already-current，hash `b134c82a…` |
| localAndCloudWorkspaces | PASS | 本地/云端 workspace 独立恢复 |
| remoteFileEditAndIsolation | PASS | 远端编辑 hash 校验，本地未被污染 |
| remoteGitStatus | PASS | 分支 `rc-cloud-ws-b`、`M shared.txt`、UI diff 证据 |
| independentTerminal | PASS | 真实 xterm、中文、Linux kernel/hostname/cwd、多行、Ctrl+C、关闭重开、daemon 归属稳定 |
| remoteCliIdentity | PASS | Linux CLI `/home/boxd/.yanhuo-ide/bin/yanhuo`，版本 0.2.0，local/remote sha256 均为 `6b6aa917…` |
| yanhuoCoderIdentity | PASS | machine/workspace/project/chat/harness/session/CLI PID 身份链完整 |
| sameSessionBotAndLongTask | PASS | Bot 审批/取消/继续/桌面关闭续跑/重开接管/越权拒绝/幂等 |
| packagedRealLinuxPerf | PASS | 热切换达标、泄漏 0、connect trace 归档 |
| rapidSwitchIsolation | PASS | 快速乱序切换 routeLeaks=0、convergenceLeaks=0、stable=true |
| offlineNoFallback | PASS | 离线 UI/写/终端/Bot 全拒绝，无本地回退；恢复后同 workspace/Host PID/ Bot binding |

### 5.1 身份连续性

- organizationId：`2debfa9c-5781-47b6-afad-458f2ed874e6`
- machineId：`ef99a23beb8f0c656e728a459e1d82bd`
- projectId：`f1a0c964-8c4a-4b4e-974e-33ab29b14e04`
- workspaceId：`b0a2281b-7986-4936-9dbf-527c5e88087a`
- chatSessionId：`1dd5cdce-3a77-4f6d-9a3e-4f9c4c33f251`
- harnessSessionId：`yc-fbd55eceb4ceaf08`，全程不变
- Host PID：`1998812`；重开/网络恢复后不变
- CLI PID：`2003598`（standalone Linux `bin/yanhuo acp` 子进程）
- 工具计数器 PID：`2003711`（明确不同于 CLI PID）
- approval id：`approval:call-counter-2`
- 长任务 turnId：`cf94de10-048c-4042-afdd-67c55412a3f5`；Bot 审批与 running turn 完全一致
- continue 新 Host turn：`5bee6b20-efe1-43b3-8c3a-fe080754cf65`

### 5.2 Bot/长任务链

- Bot 审批后工具执行数为 1；重复审批/重复入站去重后仍为 1。
- 桌面关闭期间计数 36→43→50→58 严格增长，counterPid alive，Host PID 1998812 不变。
- 桌面重开时计数 77，session status 仍 `running`，Bot `/status` 也看到 running。
- Bot `/cancel` 后 counter PID `DEAD`，计数冻结在 108；重复 `/cancel` 幂等返回 `No active turn to cancel.`，计数保持冻结。
- `/continue` 验证历史 `HIST_496549599584:TOOLS=2:MODEL=mock-model-v3`，Bot 与 packaged UI 双端可见。
- wrong-machine/wrong-workspace 均被拒绝且未创建会话。
- `duplicateInboundDeduplicated=true`。

### 5.3 审批输入取证与残余证据限制

早期失败运行曾出现 renderer 在 Bot 审批前发出 `respondToApproval`；当时取证结论为外部/人工输入污染，而不是产品自动审批。权威 C3 运行的审批功能链本身由 Host journal、Bot `/approve`、审批/运行 turnId 和工具执行计数验证：审批前 pending、Bot 审批后 answered，工具执行数为 1，重复入站不重复执行。

必须如实披露一个 harness 证据限制：`c3-final-r2/renderer-network-events.json` 与 `renderer-input-events.json` 是桌面关闭重开后重新连接的 CDP 会话产物，首条网络事件为 16:09:19Z，晚于 16:08 的审批窗口。因此它们只能证明重开后的片段中 `respondToApproval` 为 0、471 条输入事件全部 `isTrusted=true`，**不能单独证明 16:08 审批窗口没有任何 renderer 输入**。目前 harness 尚未把 network/input recorder 跨 Electron 完整重启持久化；这是验收取证缺口，不是已发现的产品失败。审批链的强证据仍来自 Host journal 与 Bot 命令时序，但“完全排除外部输入”不能过度声明。

输入取证说明：`docs/rc-c-final-evidence/approval-input-forensics.md`。

### 5.4 离线严格拒绝与恢复

- 云端 tunnel 断开后 UI 明确离线，`leakedLocalData=false`，旧云端数据不冒充可用状态。
- 离线写被拒绝、离线终端不可见/不可用、未创建本地 fallback terminal、mock model 请求数不增加。
- Bot `/status` 明确拒绝：`target machine ... is offline`。
- tunnel 恢复后同 workspace、原会话、Host PID 1998812、Bot binding 均恢复；恢复写 verified 且留在远端。

---

## 6. 性能最终口径

完整报告：`docs/yanhuo-cloud-cold-start-final.md` / `.json`

### 6.1 热切换（C3 权威，10+10）

| 方向 | fileTree P50 | actionable P50 | actionable P95 | max | 泄漏 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 本地→云端 | **430ms** | **764ms** | 2299ms | 3496ms | 0 |
| 云端→本地 | **330ms** | **640ms** | 753ms | 785ms | 0 |

目标 fileTree P50≤1000ms、actionable P50≤2000ms、泄漏 0：**达成**。但首轮本地→云端 actionable 3496ms 尾延迟如实保留；P50 达标不代表所有切换都在 2 秒内。这里的 actionable 实证的是**编辑器可交互**；热切换样本中终端/Agent 面板并非每次都恢复在探针窗口内，相关值为 null 时没有被当作 0ms，因此不能把该 P50 表述为“全部面板均可用”。

### 6.2 冷启动/重连

- 场景 A 生产 connector traces：8188ms / 5213ms；第二次接近但仍高于 5 秒目标。
- Electron 重启后显式首次文件访问上界：18.46s。主要剩余在 connector 之后的 renderer/workspace-client workspace hydrate/file-tree 加载链；该层尚缺生产分阶段 trace。
- 网络地板：Windows 每次全新 SSH 连接穿越 boxd 网关约 4.3s；ControlMaster 在实测 MSYS2/Win32 OpenSSH 环境不可用。并行 probe/inspection 已接近该测量窗口下单条全新 SSH 连接的地板；这不是普遍“理论地板”。
- D 首次 runtime 部署 n=5 total P50 **40.54s**；E 升级部署 n=5 total P50 **29.81s**；正式 `/home/boxd/.yanhuo-ide` 前后一致 `formalUnchanged=true`。D/E 只覆盖 runtime 上传/安装/Host 启动链，不包含完整 Electron renderer、relay registration、项目恢复或首次文件打开；E 使用带 whitespace sentinel 的 synthetic payload 触发重装路径。
- C2→C3 没有性能产品 delta，因此 D/E 相对 C2 参考轮变快不能宣称为优化效果，只能作为当前网络窗口真实成本。

### 6.3 测量方法真实性

1200ms 泄漏观察窗不再计入用户交互延迟；它与交互测量并行执行。没有从结果中减去 1200ms，也没有放宽泄漏断言。热切换和网络基线使用 type-7 分位数；D/E n=5 隔离部署实现使用 nearest-rank ceiling，因此 n=5 时 P95=max（方向保守）。connect trace stage 起止和 coldstart n=5 原始样本均已归档。

---

## 7. 全量回归测试矩阵

结构化汇总：`docs/rc-c-final-evidence/regression/release-c-regression-summary.json`（21 个套件条目，所有引用日志存在）。

| 套件 | 结果 | 说明/证据 |
| --- | --- | --- |
| Go `internal/control` | **PASS** | 58.974s，EXIT=0 |
| Bot approval stress | **PASS** | 100 approval race/idempotency stress，5.47s |
| Host Service Windows 全量 | **3229 pass / 89 skip / 0 fail** | 3318 tests/333 files，EXIT=0 |
| Host Service Linux 全量 | **3301 pass / 17 skip / 0 fail** | 3318 tests/333 files，EXIT=0 |
| Yanhuo CLI | **408 pass / 0 fail** | 28 files，184.88s，EXIT=0 |
| yanhuo-coder-acp post-unicode | **21 pass / 0 fail / 77 expects** | 中文输出 regression 含 packaged 验证 |
| chat-runtime Windows | **首轮 574 pass/4 skip/1 fail；复跑 575 pass/4 skip/0 fail** | 不隐瞒首轮 EXIT=1；唯一失败为一次未根因的 5000ms 预算超时，完整复跑 EXIT=0。按仓库规则视为未根因 flake/测试健康债，而不是已证明的环境问题 |
| workspace-client | **50/50 PASS** | 含离线拒绝 |
| pty-daemon unit | **197 pass / 5 skip / 0 fail** | EXIT=0 |
| pty-daemon POSIX integration on Windows | 1 pass / 58 fail，平台不适用 | POSIX-only integration 在 Windows 不作为产品失败；未删除 |
| Desktop 关键工作区窄套件 | **1343 pass / 0 fail** | 278 files |
| Desktop Agent preset 专项 | **27/27 PASS** | 预设门控修复 |
| Desktop open-as-chat 修正专项 | **27/27 PASS** | helper/契约层面修正；外围 terminal-preset/direct-chat legacy/custom 入口仍有 §3.5 不一致 |
| Desktop full `bun test` | **9593 pass / 77 fail / 1 error** | 9670 tests/920 files，exit=1；逐条分类见 §7.1 |
| Windows ConPTY acceptance | **6/6 PASS** | orphan/process tree 清理实证 |
| git-config-env | **7/7 PASS** | 空值/缺失值/完整配置语义 |
| Lingui i18n | **PASS** | 8290 messages，missing=0，strict compile 与 compiled-id 检查通过 |
| TypeScript typecheck | **PASS** | workspace-client、pty-daemon、desktop、host-service、chat-runtime、yanhuo-coder、yanhuo-coder-acp 均 EXIT=0；一次 aggregate 路径 typo 已透明记录并用 package-specific log 闭环 |
| packaged Linux/Bot e2e C3 | **14/14 PASS** | `c3-final-r2` |
| Windows local UI C3 standalone | **11/11 PASS** | `run-c3-final-cli` |
| Windows local UI C3 builtin | **11/11 PASS** | `run-c3-final-builtin` |

### 7.1 Desktop full 77 项失败的发布解释

逐条映射：`desktop-full-windows-c2-final-analysis.json/.md`。计数使用 Bun 最终失败汇总，不重复统计执行行。

- 58 项可按平台不适用、Windows 权限/文件系统语义、过期测试或测试夹具问题解释。
- 19 项不能简单当作噪音：
  - `main_process_blocking_real_concern`：2 项。静态 ratchet 发现 Electron main 进程同步子进程/递归文件操作调用点；即使多在冷路径，也可能冻结桌面 IPC，需 worker/async 重构。
  - `shell_quoting_crossplatform_risk`：9 项。Windows shell quoting/platformization 风险影响 Agent 自定义命令、SSH host add 指引、Claude/Codex 重新登录指引等手动复制命令场景。
  - `browser_extension_patch_assertions`：8 项。electron-chrome-extensions patch 验证不一致；可能是脆弱测试，也可能表示补丁未按预期应用。该链不在 Release-C 关键验收范围，但不能武断称为环境噪音。

关键验收路径没有复现这些失败，但它们是正式发布判断的条件项，不能被“平台差异”一句话掩盖。

---

## 8. 构建产物、指纹与 C2→C3 Delta

构建核验：`docs/rc-c-final-evidence/rc-c3-build/build-verification-summary.json`  
Delta 审计：`docs/rc-c-final-evidence/rc-c3-build/C2-C3-DELTA-AUDIT.md`

关键事实：

- 候选目录：`paradev-build/apps/desktop/.cache/yanhuo-electron-rc-c3-20261222/`
- 安装器：`release/YanhuoRemote-2.0.12-x64.exe`，226,469,860 bytes，SHA256 `eb13b3dfbc3436fce6eef58d51b6f7262e4611f3ffbb381a3c8f8802322a10a7`
- app.asar：148,272,244 bytes，SHA256 `792239e452f66230d7ac9d51d3219152638509b57667f2882ab624546eaf44b1`，>50MB
- `resources/app` 覆盖目录不存在；mobile web markers 为空
- controld.exe SHA256 `ac5ef2b604afa119e54fdc4c5bbeddd9056c6377dae1e26af1867a1247177a1f`
- host-service.js SHA256 `23064108e0ba183cb198e30a1ac2ad2376fdc26487c8f08426fa098e25f7d0c8`
- pty-daemon.js SHA256 `b134c82aa83e1621b4a85d80fe4aece032f3085d300cc77f2b3a02c55fd6094f`
- builtin ACP bundle SHA256 `bba1b85677abdcabe93fc0f3a77789cce28813774ff8a4080b9e91f9660548f4`
- SHA256SUMS：6699 entries，校验 exit=0
- 源码新鲜度：8613 个源码文件扫描，build 后修改数 0
- controld/control-plane：`reused=false`、`sourceStale=false`、sourceHash==currentSourceHash
- host-service artifact 与 C2 byte-identical 是指纹完全一致下的合法复用；desktop dist/control-plane 已新鲜重建
- Yanhuo CLI manifest 继承本轮“禁止提交”约束下的 `gitDirty=true` 状态；因此可复现性证据是 sourceHash/artifactHash 双端一致与文件级指纹，而不是已提交 git tag。正式发布流程若要求 clean-tag reproducibility，应在获授权提交后重新构建/复验。

C2→C3 字节级对比：两边 SHA256SUMS 各 6699 条，6682 条相同，17 条不同。唯一功能性 runtime delta 是 asar 外 `yanhuo-coder-acp.mjs`（PowerShell + UTF-8 中文修复）；其余为 installer/blockmap/latest.yml/build manifest/control-plane manifest 时间戳和未进 app.asar 的 sourcemap nonce。`app.asar`、`controld.exe`、`host-service.js`、`pty-daemon.js`、Yanhuo CLI 指纹均不变。

---

## 9. Git 与环境审计

### 9.1 仓库 HEAD

截至最终核查：

- 根仓库 HEAD：`8ddb28491bfa747fdcd72547242ee782cb82dff0`（branch `fix/kimi-k3.1-pro-audit-20261219`）
- paradev-build HEAD：`9de33c96e7ded78a35d64b7120466a99ec6b1004`（detached HEAD）

最终验收期间 HEAD 未移动。未 commit、未 push、未 reset、未 clean。

### 9.2 提交整理计划

`docs/yanhuo-git-commit-plan.md` 已完成，建议 17 个逻辑 commit；若时间不足，最小可行序列 8 个 commit。明确排除：

- `jwt-rsa.pem`、control.db、`.env`、token/credential、`*.pem`/`*.key`
- `.tmp-validation/**`、`.tmp-test/**`、`.cache/**`、构建产物、dist-candidate
- `.worktrees/**`、`historical-worktrees/**`
- 大体积证据目录与截图/jsonl 原始证据（默认作为发布 artifact，不直接入库）
- `NUL` 等垃圾文件

特别风险：`.worktrees/t-ab7166d4` 仍有与主工作区可能重叠的 Go 改动，未来提交前必须人工决断；不得自动覆盖或删除。paradev-build detached HEAD 也需要先确定分支策略。

### 9.3 Git 测试环境

- 缺失 `GIT_CONFIG_VALUE_n` 或缺失/空 key 的配置会被移除。
- 合法空字符串 value 保留，并经真实 Windows git 子进程验证。
- 完整配置重新索引，不激活声明 count 之外的 entries。
- 不修改用户全局 Git、不修改凭据、不允许测试逃逸到真实业务仓库；repo ceiling exact-root 行为 fail-closed。

### 9.4 Linux 驻留 CLI

`.yanhuo-managed-test` 是显式旧测试环境；14 个 `bin/yanhuo acp` 全部高置信映射到 distinct idle chat session。无 pending approval、无 running tool、无 unmapped live process、无当前 runaway CPU 证据。补充审计 18:33Z 只读快照显示：formal 残余 ACP 已消失，但 formal host-service/旧 pty-daemon/handoff daemon、nested sshd/host-service、managed-test host/pty-daemon/mock provider/14 个 ACP 仍存在。因属于上一轮或归属需授权确认，本轮未清理。建议未来获授权后优先走 host session-close 路径，再停止 managed-test host/mock provider 与 nested sshd。

---

## 10. 已知问题与发布条件

1. **冷启动/首次文件树 hydration 未达标**：这是最重要的用户可感知条件项。
2. **Electron main-process blocking ratchet 2 项**：真实架构风险，需要 worker/async 重构或明确风险接受。
3. **Windows shell quoting/platformization 9 项**：影响手动复制命令/Agent 自定义命令/登录指引等场景；关键验收未依赖它们，但正式发布前应专项设计。
4. **browser-extension patch verification 8 项**：不在本轮关键链，但尚未专项上游审计，不能断言安全补丁状态。
5. **B/C 性能 waterfall 缺失**：离线恢复功能 PASS，但 backoff 重连和 runtime-present 独立 C 样本性能不能声称达标。
6. **桌面 full suite 仍有平台/夹具失败**：虽已分类，但仓库在 Windows 上并非全绿；如果发布标准要求全量套件零失败，则当前不满足。
7. **真实外部 IM/付费模型未测**：按规则使用 loopback mock 和本地 Bot 后端，不能声称真实平台端到端。
8. **Windows UX 文案 polish**：`在Finder中显示` 仍有 macOS 命名残留。
9. **审批输入取证缺口**：最终 e2e 的 renderer network/input recorder 未跨 Electron 完整重启持久化，无法仅凭最终 json 完全排除审批窗口外部输入；Host journal/Bot 时序仍验证产品审批链，但 harness 后续应修复持久化。
10. **版本号仍为 2.0.12**：本轮按候选目录/哈希区分 RC-C3；若正式发布流程要求唯一版本号，应在发布工程中另行 bump 并重建/复验。
11. **远端测试机资源卫生**：formal 侧仍有 2–3 天前遗留的 pty-daemon、handoff daemon、host-service 及本轮冷启动 nested sshd/host-service；formal 残余 ACP 已在后续快照中消失，但 managed-test 环境仍有 14 个旧 idle ACP。未发现它们影响身份核验，也未擅自清理。发布或下一轮测试前应由授权人员通过 host session-close/明确清理流程处置。
12. **外围 legacy/custom Agent open-as-chat 不一致**：见 §3.5。发布前应修复，或明确作为 legacy/custom 外围路径遗留风险接受；不能把它计入 Yanhuo Coder 主链失败，也不能用 open-as-chat 27/27 宣称所有入口一致。
13. **敏感/状态文件遗留需受控**：前轮 validation 留下的 `.tmp-validation` 副本中仍存在 `jwt-rsa.pem`、`control.db`、connector token/state 类文件；本轮未读取或扩散其内容，Git 计划已排除。发布归档或提交前必须由授权流程确认不外泄/安全处置。

---

## 11. 独立审计结果与审计后修正

正式独立审计已完成：`docs/yanhuo-release-c-independent-audit.md` / `.json`。审计代理未参与本轮开发，独立复算了关键哈希、全量 6699 条 `sha256sum -c`、C2→C3 delta、热切换统计、D/E n=5 样本、harness gate 与部分截图像素内容。结论：**CONDITIONAL，置信度高**；未发现构建伪造、候选包张冠李戴或测试被削弱的证据。

审计确认的关键点：

- 安装器、app.asar、controld、host-service、pty-daemon、ACP bundle 等指纹与归档一致；全量 6699 条哈希校验独立重跑 exit=0。
- C2→C3 无新增/删除文件，17 条差异中唯一功能性变化是 builtin ACP 中文输出修复；renderer sourcemap nonce 差异不进 app.asar。
- c3-final-r2 身份链、Bot 审批幂等、桌面关闭续跑、离线拒绝/恢复、counter 物理痕迹和截图证据交叉一致。
- agent preset 门控在执行入口也有 fail-closed 防线，不只是 UI 判断；open-as-chat 断言是扩展而非削弱。
- 热切换统计与原始样本一致，1200ms 观察窗并行口径属实；D/E n=5 样本存在且载荷与 C3 runtime 字节一致。

审计提出的条件与主报告处置：

1. 顶层最终报告必须披露首轮 `c3-final` 基础设施失败、冷启动未达标、19 项真实风险、WLU 非纯 UI 边界和真实外部平台未测。**已在本报告 §5/§6/§7/§10 落地。**
2. 19 项真实风险必须作为已知问题跟踪。**已列入 §10；其中 remote connector/runtime 的 sync fs 违规需优先评估热路径影响。**
3. 暖重连 ≤5s 未达成必须如实表述。**已明确未达标；若该指标是硬发布门槛，应视为 NOT READY。**
4. 远端遗留 pty-daemon/ACP/nested sshd 需授权处置。**已列入 §10 与 §9.4；本轮遵守不杀进程约束，未擅自清理。**
5. 外围 legacy/custom Agent open-as-chat 有效 preset 解析不一致。**已作为明确范围外遗留风险披露；未在本轮构建后修改产品代码。**
6. WLU Host API 边界措辞。**已补记 `workspace.update` fixture rename；项目导入本身仍由真实 UI/原生选择框完成。**

审计后按审计意见完成的文档一致性修正：性能报告中的网络基线数值已改为原始 JSON 的 4388/4471/4294ms；D/E 分位数口径已明确为 nearest-rank ceiling（n=5 时 P95=max）；并行/串行对照已标明来自较早 warm-cache 测量窗口；`chat-runtime` 首轮超时已改述为未根因 flake/测试健康债；Git 计划已解释 C1 展开计数与 C3 折叠目录快照不可直接比较。同一独立审计代理随后做了仅限文档修正的复核：INC-1/2/3 均已闭环。

18:35Z 补充独立复核又新增两项开放发现：**INC-5**（外围 legacy/custom Agent open-as-chat 有效 preset 解析不一致，medium）与 **INC-6**（WLU Host API 边界措辞漏掉 workspace fixture rename，low）。本报告已通过 §3.5/§10.12 将 open-as-chat 的“已修正”范围收窄并作为明确已知遗留风险披露；已通过 §4/§13.3 与 Windows UI 报告补记 `workspace.update` fixture rename。INC-5 选择按“legacy/custom 外围路径遗留风险”披露/接受，而不是在本轮构建后继续修改产品代码并触发新一轮重建；若发布决策不接受该风险，则必须回到源码修复、重建和复验流程。

19:19Z 同一审计代理对上述处置做了最终只读复核：**INC-6/COND-6 已闭环**；**INC-5 为 open-accepted-risk**，**COND-5 为 disclosure-satisfied-risk-open**（披露义务闭环，产品风险未闭环）；commit-plan whitespace 文档状态也已闭环。最终 verdict 不变：**CONDITIONAL / high**。

补充审计还记录了两个不推翻 PASS、但需如实保留的证据质量弱点：

- **WLU harness custody**：两个 Windows UI run 目录没有冻结 harness copy，`wlu-harness.mjs` 在 root 仓库仍为 untracked，无法达到 c3-final-r2 三个 harness 的 post-run hash custody 强度；PASS 仍由结构化日志、截图、UI/进程/文件证据互证支持。
- **freshness scan root**：归档 freshness root 字面包含不存在的 `apps/yanhuo-subagent-mcp/src`；审计纠正 root 后独立扫描 **9805 files / postBuildModifiedCount=0**，结论仍支持无构建后源码漂移。

---

## 12. 完成标准核对

| 标准 | 状态 |
| --- | --- |
| 剩余 5 项稳定失败修复 | ✅ |
| 源码扫描测试稳定 | ✅ |
| Agent 预设禁用逻辑正确 | ✅ |
| Windows 打包版真实本地完整流程通过 | ✅ |
| Windows 终端与 CLI 通过 | ✅ |
| Linux 打包版真实云端流程通过 | ✅ |
| 桌面关闭后云端任务继续 | ✅ |
| Bot 接管同一任务通过 | ✅ |
| 云端离线拒绝与恢复通过 | ✅ |
| 冷启动性能完成实测分析和可实施优化 | ✅（分析/优化完成；目标未达成已披露） |
| 热切换计时排除人工等待污染 | ✅ |
| 真实仓库 HEAD 保持不变 | ✅ |
| 最新候选版完整构建 | ✅ |
| 安装包和源码指纹一致 | ✅ |
| 回归测试没有未解释的失败 | ✅（77 项均分类；19 项作为未解决风险披露） |
| 独立审计完成 | ✅ CONDITIONAL/high，见 `docs/yanhuo-release-c-independent-audit.md`；含 18:35Z 补充复核与 6 项条件跟踪 |
| Git 提交分组计划完成 | ✅ |
| 未安装、未提交、未推送 | ✅ |

---

## 13. 对用户 10 个问题的最终回答

### 1. 剩余桌面测试是否全部解决？

B3 独立审计点名的 5 项稳定失败已全部处理：预设门控 27/27，PageWatcher 目标场景通过，paradevToolDisplay 5/5，fetchPendingCloudLaunch 在关键套件约 200ms 级通过，open-as-chat helper/契约修正后 27/27。补充审计发现 open-as-chat 的外围 legacy/custom 入口仍有有效 preset 不一致（§3.5），因此这里的“解决”不包括所有第三方/自定义 Agent 入口。桌面 full suite 仍有 77 项失败/1 error，但已逐条分类；其中 19 项是真实风险/未结审计项，不能宣称桌面全量测试完全无问题。

### 2. Agent 预设启动问题的真实根因是什么？

根因是门控依赖 builtin catalog 的 `getPresetById(...).command`，而 gated preset 不保证存在于 catalog；当 `pdev` 无 catalog command、关联 Agent 未加载或已删除时，历史存储命令无法被识别为 gated binary，导致关闭开关时错误放行。修复后按 preset id 本身 + catalog command 双通道识别，并以真实执行前解析出的 live/snapshot command 为准 fail-closed。

### 3. Windows 本机完整用户操作是否跑通？

是。真实 packaged Electron 上，standalone CLI 与 builtin ACP 两种模式均 11/11 PASS。覆盖 UI 导入、中文/空格路径、文件、Git、终端、Yanhuo Coder、审批、取消、重开恢复。项目导入使用真实 UI 和 Windows 原生文件选择框；Host API 除三个明确边界（token persist、engine 配置、workspace fixture rename）外仅用于最终状态核验，未冒充导入或被验收交互。

### 4. 云端冷启动实际优化前后数据是什么？

热切换 C3：本地→云端 fileTree/actionable P50 430/764ms，云端→本地 330/640ms，泄漏 0。与 B3 的 actionable 数字不能直接作产品提速对比，因为 B3 口径包含串行 1200ms 观察窗；本轮主要成就是修正测量并确认当前 P50 达标。

冷启动：connector 两次 8188/5213ms；显式首次文件访问 18.46s；D 首次部署 n=5 P50 40.54s，E 升级 n=5 P50 29.81s。C2 参考轮 D/E P50 53.12/40.00s，但 C2→C3 没有性能产品 delta，不能把这差异宣称为优化效果。Windows 到 boxd 的每次全新 SSH 连接固定成本约 4.3s，是主要结构性地板。

### 5. 本地云端切换体验如何？

热切换 P50 已达目标且 20 个样本零跨机泄漏；快速交替点击也无 route/convergence 泄漏，最终状态稳定。需要注意首轮本地→云端 actionable 有 3496ms 尾延迟，P95 2299ms；体验通常在一秒内，但不是每次都在两秒内。

### 6. Bot 和云端 CLI 是否保持原有能力？

是，并且在 C3 packaged 上重新实证：同一 harness session 审批、幂等去重、桌面关闭续跑、重开接管 running、Bot cancel 真正杀死工具进程、重复 cancel 幂等、continue 恢复历史、桌面/Bot 双端可见、错误机器/工作区拒绝、离线明确拒绝、恢复后 binding 不变。Linux CLI 版本 0.2.0，路径 `/home/boxd/.yanhuo-ide/bin/yanhuo`，local/remote hash 一致；Host PID/CLI PID/工具 PID 分别记录，没有混用。

### 7. 最终全量测试结果如何？

关键 kit 全绿：Go control、审批压力、Host Windows/Linux、Yanhuo CLI、ACP、workspace-client、pty unit、ConPTY、i18n、typecheck、Windows UI 双模式、packaged Linux/Bot e2e。chat-runtime 首轮 574/4skip/1fail（一次未根因 5000ms 超时），完整复跑 575/4skip/0fail，已如实披露并列为测试健康债。Desktop full 为 9593 pass/77 fail/1 error；77 项全部有分类，其中 19 项是未解决风险或需专项审计项。

### 8. 新候选安装包位置在哪里？

`paradev-build/apps/desktop/.cache/yanhuo-electron-rc-c3-20261222/release/YanhuoRemote-2.0.12-x64.exe`

大小 226,469,860 bytes，SHA256 `eb13b3dfbc3436fce6eef58d51b6f7262e4611f3ffbb381a3c8f8802322a10a7`。本轮未安装。

### 9. Git 提交和整理建议是什么？

按 `docs/yanhuo-git-commit-plan.md` 执行：建议 17 个逻辑 commit，最小 8 个。先提交 Yanhuo CLI、Go controld/Bot、验收工具/CI；paradev-build 分 ACP/chat-runtime、远端 connector/双工作区、Windows 项目/Git/终端、性能/构建发布；最后提交文档索引。严禁 `git add -A`；排除密钥、数据库、缓存、构建产物、大体积证据、`.worktrees` 和历史副本。提交前必须处理 paradev-build detached HEAD 分支策略，并人工决断 `.worktrees/t-ab7166d4` 的重叠 Go 改动。

### 10. 是否建议正式安装？

**不建议现在作为广泛生产正式版覆盖安装。建议作为受控评估/灰度候选安装到隔离环境或测试机。**

理由：核心链路证据很强（Windows UI 双模式 11/11、Linux/Bot/offline 14/14、热切换达标），独立审计也给出 CONDITIONAL/high；但冷启动仍未达 5 秒目标，桌面 full suite 有 19 项不能当作噪音的风险/审计项，B/C 性能 waterfall 未补齐，远端测试资源也未清理，外围 legacy/custom Agent open-as-chat 路径仍有已披露的不一致。若使用范围限于已验收核心链路且能接受首次冷启动/部署成本与上述外围风险，可以在隔离环境试用；若要 RELEASE READY，应先完成或明确风险接受 §10 的条件项，并在修正后重新进行发布复核。

---

## 14. 证据索引

- packaged Linux/Bot e2e：`docs/rc-c-final-evidence/c3-final-r2/`（16 张截图、报告、输入/网络事件、counter log、chain-of-custody）
- Windows UI：`docs/rc-c-final-evidence/windows-local-ui-dev/run-c3-final-cli/`、`run-c3-final-builtin/`（各 37 张截图、日志、harness jsonl）
- 构建：`docs/rc-c-final-evidence/rc-c3-build/`
- 回归：`docs/rc-c-final-evidence/regression/`
- 冷启动：`docs/rc-c-final-evidence/coldstart-isolated/`、`docs/yanhuo-cloud-cold-start-final.md/json`
- Windows UI 总结：`docs/yanhuo-windows-local-ui-final.md`
- Delta：`docs/rc-c-final-evidence/rc-c3-build/C2-C3-DELTA-AUDIT.md`
- 审批输入取证：`docs/rc-c-final-evidence/approval-input-forensics.md`
- Git 计划：`docs/yanhuo-git-commit-plan.md`
- 独立审计：`docs/yanhuo-release-c-independent-audit.md/json`

所有证据应按 Git 计划脱敏；大体积原始证据默认作为受控 artifact 保存，不直接入库。最终关键证据目录已做定向敏感模式扫描（private key 头、Bearer、JWT 形状、token/password 赋值形态），命中数为 0；这只是模式扫描，不替代人工 artifact 发布审查。
