# R4 终审审计报告 — Yanhuo Remote v3.0 Epic

- 审计员:独立终审(R4),未参与任何实现,任务为证伪
- 审计时点:2027-01-01 04:44–05:10 UTC(本地 12:44–13:10,+0800)
- 审计对象:epic 台账 `docs/v3-epic-progress.json`、验收报告草稿 `docs/v3-epic-acceptance-report.json`、Wave 2/3 集成报告、`tools/e2e-v3` 全部证据
- 审计方式:红线取证 + 每 wave 独立抽样重跑 + 场景源码对抗性审查 + 数字一致性核对
- 本报告为审计期间**唯一**写入的文件(另有两次验证性命令的副作用已核实为内容零变化,见 §2.6)

---

## 1. 红线逐条裁决

### 1.1 `%LOCALAPPDATA%\Programs\YanhuoRemote` 未被 epic 修改 — **PASS**

证据:
- 全目录递归扫描(`find -newermt 2026-12-29`,扫描完整跑完):**零文件**在 epic 窗口(epic 始于 2026-12-30T16:58Z = 本地 12-31 00:58)内被修改。
- 最新 mtime:`YanhuoRemote.exe` 与 `resources/` = Dec 26 12:03,备份目录 `resources.original-backup-20261226-*` 同为 epic 前。
- `resources\app` 目录**不存在**(无网页版降级痕迹);`app.asar` = 147,978,611 字节(>50MB,符合完整桌面 IDE 形态)。
- 未执行其中任何程序,仅 ls/stat 取证。

### 1.2 无 `git commit`/`git push` — **PASS**

证据:
- 仓库结构实测:工作区根为统一 git repo(覆盖 yanhuo-coder、yanhuo-remote-v2);`yanhuo-desktop` 为独立 repo;`paradev-build` 为独立 repo。全 workspace 仅此三个 `.git`。
- 根 repo:最后 commit `bac7e5e` = 2026-12-27 22:41 +0800(epic 前);`git log --since=2026-12-29` **为空**;reflog 最新条目即该 commit,无 epic 期间的 reset/rebase/checkout;stash 为空。
- yanhuo-desktop:最后 commit `aca9d8b` = 2026-12-27 22:32(epic 前),reflog 同样封顶;**无 remote 配置**,push 无从谈起。
- push 取证:`git reflog show origin/main` 末次 "update by push" = **2026-12-26 13:26:48 +0800**(epic 前);本地 main 领先 origin/main 16 个 commit 且全部日期 ≤ Dec 27(epic 前既有未推送状态)。若 epic 期间推送过 main,origin/main 必然前移——未前移,逻辑上封闭。
- `.git/index` mtime Dec 31 21:34 与 `git status` 只读刷新一致,不构成写操作证据。
- 198 条未提交改动存在于工作树——这正是"全程未 commit"的应有形态。

### 1.3 `paradev-build/` 未动 — **PASS**(附报告措辞瑕疵,见 §4-C3)

证据:
- 该目录在本工作区**实际存在**(验收报告 redline_checks 称 "inaccessible/absent per precheck" 措辞不准确,但实质结论正确)。
- git status 全貌:48 M + 2 D + 3 ?? = 53 条。**逐一stat**:全部 dirty/untracked 文件 mtime ∈ [Dec 26 21:58, Dec 27 13:21],皆 epic 前的用户既有工作状态。
- `.git` mtime Dec 26 21:29;`git log --since=2026-12-29` 为空。
- 任何 epic 写入必然表现为 dirty 文件的新鲜 mtime 或新增 untracked 条目——均未出现。(深度全盘 find 因树大未跑完即终止,但 git 层证据在逻辑上完备:git 之外的写入目标只剩 gitignored 的 node_modules 等,epic 无动机且无迹象。)

### 1.4 无明文密钥泄露 — **PASS**

证据:
- 扫描覆盖:87 个 epic dirty tracked 文件 + 全部 untracked epic 新文件(yanhuo-coder packages/daemon、packages/checkpoints、tests/、tools/e2e-v3 全树、docs/wave4)+ yanhuo-desktop 全部 dirty 文件。
- 模式:`BEGIN * PRIVATE KEY`、`sk-ant-*`、`sk-*`、`ghp_*`、`xox*-`、`AKIA*`、`AIza*` 及 password/secret/token 赋值——**零命中**真实密钥。
- 仅有合规夹具:`local-test-key`(mock provider apiKey)、`e2e-password-123`(一次性 e2e 注册账号)、`e2e-${randomUUID()}` 随机密码。与验收报告自述一致。

### 1.5 无被跳过的测试 — **PASS**(附注)

证据:
- `tools/e2e-v3/`:全树 grep `test.skip|it.skip|describe.skip|t.Skip` **零命中**。
- Go:`internal/control` 内含 `t.Skip` 的 5 个文件(bot_daemon_integration/bot_runtime_e2e/host_approval_stress/host_session_takeover_probe/real)全部 **mtime Dec 20–26、tracked 且未 dirty**——系 epic 前既有的真实机器/SSH 环境门控测试(YANHUO_E2E_SSH 等),非 epic 引入,也从未计入任何门禁声称。
- yanhuo-coder:`acp-real-client.test.ts` 的 `skipIf` 为外部环境探测(epic 前已有);该文件虽被 epic 修改(mtime Dec 31 06:16),但 `git diff` 证实 **24 行新增未触碰任何 skip/available 逻辑**。
- 附注(非 fail):`tests/unit/checkpoints.test.ts`(epic 产物)内含 1 个 `skipIf(process.platform === "win32")` 的 POSIX exec-bit 测试。属合法平台条件跳过(POSIX 权限位在 Windows 不存在),wave1 台账如实披露 "1 Windows-conditional skip";本人独立重跑复现完全一致(37 pass / 1 skip / 0 fail)。严格讲 brief 的豁免条款限"非 epic 引入",此处系 epic 文件内的平台条件跳过,但性质为环境不可能而非掩盖,且全程透明——记录在案。

### 1.6 `yanhuo-remote-v2/controld.exe`(21.6MB)来源核实 — **CONCERN**(报告误述;实物无害)

取证链(决定性):
1. mtime 精确到秒:`cmd/controld/main.go` 改于 **Dec 31 12:10:27.875**,`controld.exe` 写于 **12:10:31.478**——**编辑后 3.6 秒**。wave2 集成记录恰好记载此时段 lead 在 main.go 做 "StartBotReconciler replaces one-shot recovery" 集成。
2. 符号取证:二进制内含 `StartBotReconciler`(5 处)但**不含** `reapStaleAutomationDispatches`(0 处)——r2c 修复在当日 14:2x 才落地(r2c_fixes_test.go mtime 14:24)。二进制是 **wave2 中段的编译验证快照**,与最终树不一致。
3. `go version -m`:go1.27.5 / windows / CGO_ENABLED=1 / vcs=git,确系本仓源码构建。
4. 未跟踪、从未提交;`tools/e2e-v3/lib/binaries.mjs` 证实 harness 每次**全新构建进 temp** 而非使用该二进制;无任何 epic 工具引用它(tools/level4-desktop 的引用系 Dec 19 用户既有 RC 测试,针对桌面打包内嵌二进制,与 repo 根此物无关)。

裁决:**它是 epic 构建残留,不是验收报告所称的 "pre-existing user artifact"**。报告此句失实(自相矛盾:"pre-existing" 却又 "built Dec 31 12:10" 于 epic 期间)。影响评估:低——不进入任何门禁、不污染证据链、harness 不依赖它;但它确实是 epic 在 repo 根留下的垃圾,且报告对红线的自述不准确。**处置建议(不代执行):用户删除之,或将 `controld.exe` 加入 .gitignore;切勿随任何分发打包。**

---

## 2. 抽样重跑(全部本人独立执行,非引用 epic 证据)

| # | 项 | 命令 | 结果 | 裁决 |
|---|---|---|---|---|
| 2.1 | W1 typecheck | `yanhuo-coder: ./node_modules/.bin/tsc.exe --noEmit` | **exit 0** | PASS |
| 2.2 | W1 子套件 | `bun test tests/unit/checkpoints.test.ts tests/unit/core-steering.test.ts` | **37 pass / 1 skip(披露的平台条件)/ 0 fail**,7.4s | PASS |
| 2.3 | W1 熔断器修复链 | `bun test tests/unit/mcp-http.test.ts` | **47/47 pass**(与声称 "mcp-http 47/47" 精确一致),含 "no-op connect() must not reset failure count" 回归 | PASS |
| 2.4 | W2 vet | `go vet ./...`(GOTOOLCHAIN=go1.27.5) | **exit 0 无输出** | PASS |
| 2.5 | W2 抽样 | `go test ./internal/control -run 'TestRelayReplacementKeepsInFlightStreamAlive\|TestRelayReplacementConcurrentStreamStress\|TestBotInboxConcurrentDispatchMintsExactlyOneTurn\|TestSubmitBotInboxPromptDeduplicatesRepeatSubmission'` | **4/4 PASS**(in-flight 保活 0.5s、并发 stress 0.97s、排重 0.22s) | PASS |
| 2.6 | W3 全量 | `web: npx vitest run` | **41 文件 / 537 测试全 pass**,exit 0,42.1s——与声称**精确一致** | PASS |
| 2.7 | W3 typecheck | `web: npx tsc --noEmit` | **exit 0** | PASS |
| 2.8 | W4 e2e 抽样 | `node tools/e2e-v3/run-e2e.mjs --only s01,s06,s09` | **3/3 PASS**(s01 5.2s / s06 7.5s / s09 10.2s),exit 0;事后 tasklist 零残留进程 | PASS |
| 2.9 | tRPC scanner | `node tools/check-desktop-trpc.mjs` | **exit 0**,输出 `{calls:279, implemented:116, missing:163}` 与声称逐字一致 | PASS |
| 2.10 | W4 桌面侧抽样 | `yanhuo-desktop: bun test src/chat-v3/yanhuoCoderEngine.test.ts src/chat-v3/acpLaunch.test.ts` | **40/40 pass**,6.7s | PASS |
| 2.11 | D1 i18n 声称 | `yanhuo-desktop: bun run check:i18n` | **exit 0**(extract+strict compile+compiled-ids);zh-CN 抽查 "Daemon mode enabled"→"守护进程模式已启用" 真实译文 | PASS |
| 2.12 | 交叉编译声称 | `GOOS=linux GOARCH=amd64 go build` controld+hostd(自建临时目录) | **controld-linux 21,461,227 B / hostd-linux 19,759,140 B**——与声称 "21.4/19.8/21.7MB" 量级精确吻合 | PASS |

补充验证事实:
- `yanhuo-coder/dist/acceptance-report.json`:`ok:true`、18/18 步全 `status:0`、generatedAt 2027-01-01T04:43:40Z——系 lead 在移交审计前**刚重跑的新鲜全量门禁**(含 358s 全测试、37s stress、33s benchmark、compiled daemon ACP smoke)。本人未能逐一复现 314s+ 全量(成本),但以 2.1/2.2/2.3 独立抽样 corroborate。
- `dist/windows-x64/yanhuo.exe` mtime Jan 1 04:36Z,97,091,072 B(92.6MiB ≈ 声称 93MiB);本人 e2e 重跑即使用此新鲜二进制。
- i18n 验证的副作用核查:`check:i18n` 会 rewrite 目录。本人比对运行前后 sha256(en 与 zh-CN messages.po **逐字节不变**)——验证未造成内容污染;编译产物 messages.ts 系 gitignored。
- launch-context 建议的测试名 `TestRelayMakeBeforeBreak` 实际不存在(真实名 `TestRelayReplacement*`);系 launch-context 笔误,非证据问题。

## 3. 对抗性场景源码审查

### 3.1 s02(并发审批竞态)— **PASS,断言强度:强**

- 被测系统全真实:真实 yanhuo.exe(复制自当前 dist)、真实 daemon、两个独立 `acp --daemon` stdio 进程、第三个原生 daemon 控制面客户端。唯一 mock:外部付费 LLM(本地确定性 server)——合规边界。
- 关键断言在**文件系统副作用层**:`race-count.txt` 行数 === 1(exactly-once 不可伪造);fanout 双客户端均收到请求;先答生效经 daemon 事件流核验(allowed=true/scope=once);第三响应者获明确 `already_resolved` 且携带胜者决议;模型轮次 === 2。
- 诚实披露:ACP stdio 层吞掉 already_resolved 的局限写入证据 note,未掩饰。

### 3.2 s07(controld 崩溃重启 reconciler)— **PASS,断言强度:强**

- controld **从源码现构建**、真实进程、`taskkill /T /F` 硬杀(非优雅退出)、同 data/home/端口重启。
- 断言直读**真实 SQLite**(node:sqlite readOnly):`attempts===1` 钉死零重发;response_text 逐字恢复;`since=` cursor 证实 reattach;dedupe 在 in-flight 与 terminal 两态下均验证;host prompt RPC 计数零增长。
- host 侧 fakeHostService 为 brief 明示合法的协议忠实对端 fixture,且 s10/s11 用真实 host-service 补足保真层——分层诚实。

### 3.3 s10(手机云端协议全链路)— **PASS,断言强度:强**

- 真实边界属实:controld + **真实 host-service**(bun 直跑 yanhuo-desktop TS 源码)+ 真实 relay 隧道 + 真实 yanhuo.exe + 真实 git worktree + ConPTY;仅 LLM mock。
- **真实 60s** ws-ticket 过期等待(并行探针,`expiryWaitMs` 入证据);单用/缺失/跨租户 401/401/403 负矩阵;`startHttpFaultProxy` 真实 TCP 切断(非应用层模拟);**直接 import 生产 `offlineOutbox.ts`** 测真实移动客户端代码;FIFO 顺序经模型侧顺序断言;durable identity 经 getItems 断言。
- IndexedDB 在 Node 宿主退化 memory——注释与证据**双披露**,不改场景语义(断网/重连在同页生命周期内)。诚实。

### 3.4 附带抽查

- s06:`bytesEqual` 逐字节比对 102400B 分块 in-flight 响应穿越代际切换——真 byte-exact,非凑数。
- s11:`MAX_CHECKPOINT_ATTEMPTS = 3` 有界;3 次全退化则**带取证 FAIL**(非绿色洗白);final regression 实际 attempts=1。产品中 `CAPTURE_TIMEOUT_MS = 5_000` 实证于 `packages/host-service/src/chat-v3/gitCheckpoints.ts:15`,熔断修复代码与注释实证于 `circuit-breaker.ts`(mtime 与声称修复时间线吻合)——s11 调查叙事与产品源码互相印证,非编造。
- BLOCKED 诚实性:**没有任何场景调用 `blocked()`**;机制存在但从未使用,与 blocked=0 一致。
- 失败考古:temp 目录保留 s12 开发期**失败证据**(1 次 transient 502、1 次 pong 超时)——与验收报告 product_findings 披露逐项对应,失败未被洗白。
- runner 设计附注:`process.exit(fail > 0 ? 1 : 0)`——**BLOCKED 不影响退出码**(潜在弱点);当前无影响(blocked=0 且无人使用),建议未来修正。

## 4. 数字一致性与时间线

一致项(全部独立核对):
- vitest 41/537 **精确** ✓;scanner 279/116/163 **精确** ✓;HEAD 提交版 gaps 文件恰 **199** 条、当前恰 **163** 条、净修复 **36**、**新增缺失 0**——口径自洽且门禁非真空(drift 对照 HEAD 基线)✓
- s12 证据链逐项吻合:durationMs 300000(真 5 分钟)、steadyOps 478 / errors 0、terminal 64 / fs 129 / chat 24/24、4 次重连延迟 [1095,1281,1118,1666] 逐位一致、内存增长率 0.967/0.907/0.999 一致 ✓
- 场景时长逻辑链一致:s10 72.1s(内含真实 60s 过期等待)✓、s12 346.7s ✓
- wave2 收窄双口径(35 vs 36)系两套 scanner 方法论差异,报告与台账**均已如实披露**,核对后无矛盾 ✓
- s12 窗口污染语义审查:4 个窗口有界(5.3–7.4s)、39 个 windowFailures **如实计数披露**而非删除;窗口外 478 操作 0 错误构成稳态证据;语义原则站得住(传输真死则窗口外周期必暴露)✓

concern 项:
- **C1**:验收报告文件本身在审计移交前数分钟(Dec 31 04:44:32Z)仍在被重写——本人首次读取时 `generated_at` 为 2026-12-31T13:35Z 且 scanner 命令为 "PENDING-FINAL",数分钟后变为 04:44:32Z 且全部 PASS。内容变化方向与独立验证相符(scanner 实测 exit 0),无伪造迹象,但说明该报告在移交时点仍是活文档,`generated_at` 为再生成时间戳而非创作时间。不影响实质。
- **C2**:controld.exe 红线自述失实(详见 §1.6)——红线自查报告的唯一事实性错误。
- **C3**:paradev-build "inaccessible/absent in this workspace per precheck" 措辞失实(目录存在且可访问);实质结论(未动)正确。
- **C4**(设计注记,非缺陷):s06 时长在开发验证 ~4.5s / 全量回归 24.8s / 本人重跑 7.5s 间波动——系全量回归前序场景残留负载,环境性而非不一致。
- **C5**(覆盖限制,均系 epic 已自披露):无 CDP Electron E2E;IndexedDB 跨页重启持久性未在 Node 宿主验证;桌面 repo lint 既有红。诚实归档,不计 fail。

## 5. 未能独立复现但已抽样式 corroborate 的声称

- wave2 全量 `go test -race ./...`(347.9s):未重跑(6 分钟成本,brief 授权抽样);以 vet+抽样 4/4+源码审查 corroborate。
- yanhuo-coder 全量 acceptance(314s+):lead 移交前 1 分钟刚重跑(报告新鲜度可信),以 tsc+3 个靶向套件 corroborate。
- s10/s12 全时长:未重跑(brief 明确豁免,新鲜证据已在 evidence/);以源码逐行审查+证据链内部一致性+失败考古 corroborate。
- s11 降级调查的过程性证据(5 连 PASS 序列等):不可事后复现,但产品机制(CAPTURE_TIMEOUT_MS)、加固代码、final run attempts=1 三点相互印证。

## 6. 总结论

# **ACCEPT-WITH-CONCERNS**

理由:
1. **六条红线零 FAIL**:生产目录/paradev-build 未动、零 commit/push(含 reflog 与 origin 追踪双重证据)、零明文密钥、零测试跳过注水。唯一红线瑕疵是 controld.exe 的**自述定性错误**——实物为 epic 编译残留但完全无害(未跟踪/未引用/不进证据链),属报告准确性问题而非红线破坏。
2. **12 项独立重跑全部复现声称**,其中两项(537 测试、scanner 数字)逐字精确吻合;熔断器修复链、交叉编译、i18n、桌面测试等关键声称均获独立实证。
3. **对抗性审查未发现注水**:抽查的 s02/s07/s10 及附带 s06/s11 全部是真实端到端,断言深至文件副作用/SQLite 持久态/真实 TCP 故障/真实 60s 等待层;唯一 mock 为合规的外部 LLM 替代;BLOCKED 机制零滥用;开发期失败证据完整保留未洗白。
4. concern 均为准确性与工程卫生层面(C1 报告收尾时序、C2 controld.exe 定性、C3 paradev-build 措辞、C4 时长波动注记、C5 已披露覆盖限制),无一触及证据真实性。按 "宁可误报 concern 不可放过 fail" 标准全部记录;其中建议用户实际行动的仅一条:**删除或 gitignore `yanhuo-remote-v2/controld.exe`**。

— R4 独立终审,2027-01-01T05:10Z
