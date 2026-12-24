# Yanhuo Remote — Release-B 最终报告（b3 候选）

日期：2026-12-22 ｜ 候选：`YanhuoRemote-2.0.12-x64.exe`（b3，全量新鲜构建；b1/b2 被验收流程正确拒收后的修复迭代） ｜ 状态：终稿（端到端验收与独立审计证据齐备后定稿）

---

## 1. 执行摘要

release-b 针对 a11 轮被拒收的问题实施了真实修复与验证：38 项权威 Windows 失败无一仍以原测试名失败（35 项原测试名精确通过、3 项 POSIX-only 由 Windows 专用替代测试覆盖通过、STILL=0）、13 个 rogue git 提交根因完全查明并四点闭环、Bot 审批竞态修复并经 100 轮 race 压测、CLI 驻留与审批过期机制落地、云端离线后端级拒绝端到端无回退、冷启动关键路径重构。全部为生产代码真实修复；独立审计未发现任何测试削弱直接迹象（测试总数 3290→3318 净增、skip 集合守恒经复核、抽查无新增硬 skip/断言放宽——脏树不可全量 diff 的残余不确定性如实保留，见审计 S1）。

（端到端验收结果与最终建议见第 6/9 节。）

## 2. 回归测试矩阵（全部当前源码实跑）

| 套件 | 结果 | 证据 |
| --- | --- | --- |
| Go internal 全套（**终源码**含措辞修复） | **全包 ok / EXIT=0**（含 100 轮审批竞态压测；独立审计 `-race -v` 定向复跑 PASS 归档） | `rc-b-final-evidence/go-control-full-final.log`（含命令行+退出码）、`rc-b-independent-evidence-audit/go-control-host-approval-stress-race-rerun-work.log` |
| Host Service Windows 全量（--parallel=2 包根权威口径，**终源码冻结态**） | **3229 pass / 0 fail / 3318 tests / EXIT=0**（608.50s）；权威 38 项对照 **FIXED=38 / STILL=0 / NEW=0**（35 exact-pass + 3 POSIX 门禁 skip 附 Windows 替代通过） | `rc-b-final-evidence/host-service-test-win-FINAL-ROOT.log` |
| Host Service Windows 全量（b1 时代参考轮） | 3228 pass / 89 skip / 1 fail / 3318 tests（660.94s）；唯一失败 background-naming 压线项在终源码轮已随零负载通过，且经独立审计隔离复核定性为杀软机器时序噪声 | `rc-b-final-evidence/host-service-test-win-full-b1-2x.log` |
| Host Service Linux 全量（**终源码**） | **3301 pass / 17 skip / 0 fail / EXIT=0**（115.02s，3318 tests/333 files 与 Windows 权威轮同规模——skip 差异为平台门禁双向镜像） | `rc-b-final-evidence/host-service-test-linux-FINAL.log` |
| Host Service Linux 全量（b1 时代参考轮） | 3301 pass / 17 skip / 0 fail / EXIT=0（116.92s） | 远程机 `~/host-service-test-linux-b1.log` |
| chat-runtime Linux | **577 pass / 0 fail** | 远程机 `~/chat-runtime-test-linux-b1.log` |
| chat-runtime Windows | **574 pass / 4 skip / 1 fail / EXIT=1**（归档终态原样）——唯一失败为 a8 起记录在案的环境时敏项，独立审计隔离连跑 3/3 通过；同套件 Linux 577/0 | `integration-verify/chat-runtime-win-b1.log` |
| workspace-client | 50/50 PASS | `integration-verify/workspace-client-b1.log` |
| pty-daemon 套件 | **197 pass / 5 skip / 0 fail / EXIT=0** | `integration-verify/pty-daemon-tests-b1.log` |
| Yanhuo CLI 全套（**终源码**含 cli-tui 终态） | **408 pass / 0 fail / EXIT=0**（169.28s）——406 旧归档系 cli-tui.test.ts 变更前轮次，已重跑闭环 | `rc-b-final-evidence/yanhuo-coder-test-finalsource.log`（含命令行+退出码） |
| Windows ConPTY 验收（binary） | **6/6 PASS（9.8s）**，`orphan_alive=false` 进程树清理实证 | `integration-verify/conpty-b1.json` |
| 离线后端级拒绝 | 16/16 PASS（**8 个 tRPC 操作**全部 unreachable + honeypot 零命中；独立审计重跑复核一致）；云 Bot 离线 3/3 | workspace-client 离线套件 |
| remote-ide-connector 单元 | 36/36 PASS | connector 测试 |
| TypeScript typecheck | host-service / desktop / relay-node / 全图 **全部 EXIT=0** | `integration-verify/desktop-typecheck-final-b1.log` 等 |
| Lingui i18n 严格检查 | PASS（557 file builds id 全保持） | `integration-verify/i18n-check-b1.log` |
| Desktop 渲染层工作区测试 | fileDocumentStore 系列 50/50；广泛子集 1325 pass；12 fail 经归因全部为继承树基线在途状态（非本轮回归，§7.2） | `integration-verify/desktop-workspace-tests-b1.log` |

## 3. 38 项 Windows 失败修复（详见 yanhuo-windows-compatibility-final.md）

### 3.1 分类裁定

**精确口径**（独立审计纠正后）：38 项中 35 项原测试名在 oracle 中精确 `(pass)`，3 项为 POSIX 专属测试在 Windows 平台门禁合法 skip（均有实质 Windows 替代覆盖通过），**无任何一项继续失败**。oracle 总数与 skip 守恒经独立复核确认。

- 路径身份类 12 项：**全部修复**（path-identity 模块 + samePathIdentity 判等）
- 终端 ConPTY 5 项：**全部修复**（含 pid 异步绑定致进程树清理失效的严重生产缺陷）
- git status 4 项：**全部修复**
- workspace/PR 集成 15 项：**全部修复**（生产链路并行化优化 + 测试基建 fast-import 革新）
- 断言缺陷 2 项：**修复**（跨平台断言规范化）

### 3.2 修复性质
全部生产代码真实修复或正确性修复；测试修改均为跨平台断言校正或基建保真度提升。独立审计逐项排查：**未发现削弱直接证据**（总数净增、skip 守恒、抽查无硬 skip/断言放宽/超时提高；审计保留：脏工作树非提交序列，无法全量权威 diff——该不确定性如实披露而非掩盖）。

### 3.3 机器因素科学界定
杀软挂钩进程创建致 spawn 成本 105ms（10x Linux）；`--parallel` 18x 运行雪崩（222 fail）vs 2x 运行 1 fail——权威运行与 a11 同参 2x。Linux 同套件 0 fail 反证产品正确性。

### 3.4 时序噪声项的最终处置
background-naming 在 b1 时代 oracle 曾压线超时（5000.57ms）：隔离复跑通过、12s 预算全文件 56/56 通过、独立审计默认预算隔离 4285ms 通过——定性为杀软机器 5s 预算附近的时序噪声。**终源码权威轮（FINAL-ROOT）中该项随套件零失败通过**，闭环。残余诚实声明：该文件在 Windows 5s 默认预算附近运行的结构性 flaky 风险并未从物理上消除（审计 S4），属测试基础设施课题而非产品缺陷。

## 4. Git 安全（详见 yanhuo-git-safety-audit.md）

13 个未授权空 init 提交根因链完全证实（bun 超时杀进程→simple-git 静默空成功→baseDir 回退 cwd 腐蚀真实仓库），四点闭环：`createUserSimpleGit` 拒绝空 baseDir、生产 `readGitToplevel` 空根守卫、GIT_CEILING_DIRECTORIES 双 preload 天花板、GIT_CONFIG 清洗。**本轮全部测试期间（含全量 oracle）仓库 HEAD 始终 9de33c96e，零复发**。

## 5. P1 专项

### 5.1 Bot 审批竞态
- 修复：ACP 适配器审批结果记忆+重复 raise 合并（覆盖竞态消除）、/cancel 回复措辞、假 host 仲裁保真度
- 验证：**100 轮幂等压测 race 检测当次零竞态报告**（独立审计 `-race -v` 复跑 PASS 归档）；chat-runtime 归档终态 574/4skip/1fail（唯一失败为 a8 起记录在案环境时敏项，审计隔离 3/3 通过；Linux 同套件 577/0）；Go 全套通过

### 5.2 CLI 长期驻留
- 修复：awaiting_input 状态 TTL 收割（idleSessionReaper）；dispose 路径 running turn 终结实证
- Linux 审计：历史累积全部源于旧版本，新代行为正确

### 5.3 云端离线后端级拒绝
- 修复：relay-node tRPC 错误整形 SERVICE_UNAVAILABLE、WS 升级前拒绝（close 4410）、帧回显缺陷
- 验证：8 个 tRPC 操作 + presence/WS/whoowns 全部 unreachable（16/16）+ loopback honeypot 零命中（无本地回退）；e2e 级见 §6

### 5.4 冷启动性能（诚实裁决）
- 关键路径重构：probe/inspection/endpoint/bridge+tunnel 全并行、配置写并行、复用路径跳过反向探测、ssh 重连退避 1000/5000→300/1500ms；connector 单元 36/36 验证机制正确性
- **物理地板实测**：单次裸 ssh 穿越 boxd 云网关往返 4.2-4.3s（三连测），这是任何串行往返链路的成本下限——并行化攻击的正是这个结构
- **热切换实测改善**：e2e 文件树渲染同口径对照（b3-final-002）——本地→云 tree p50 **277ms vs 434ms（a11）**、云→本地 **196ms vs 284ms**；actionable p50 1598/1499ms 因本轮 runner 新增 1200ms 拖尾观测窗（trailingWindowMs）与 a11 不同口径，仅作绝对参考不作对比声明
- **冷启动单样本不可判**：e2e 冷启动文件访问 16.9s/17.5s（b3 两样本）vs 13.6s（a11 单样本）、重连含启动 26s vs 30s——单样本 WAN 测量方差（30%+）淹没优化差量，**既不宣称改善也不存在已证回归**；机制层面（串行→并行）数学上必然减少关键路径往返数，但用户可感知收益被网关物理地板封顶
- 结论：架构改进真实且经单元验证；端到端可测收益体现在热切换；冷启动的进一步收益需要平台侧（网关RTT）而非应用侧优化

## 6. 打包版真实端到端验收

**最终验收：`b3-final-002` — overallVerdict=PASS，EXIT=0，14/14 阶段全部 PASS。**

| 阶段 | 结果 | 关键子证据 |
| --- | --- | --- |
| remoteBaseline / packagedAuthenticity | PASS | file:// 打包渲染器+捆绑 controld 哈希校验 |
| remoteLifecycleDeployment | PASS | runtime 哈希与包内一致；升级链证据见 b2 轮 |
| remotePtyDaemonLifecycle | PASS | 0.3.10 current；b2 轮实证 fd-handoff 带活会话平滑升级（`smooth-handoff-or-replacement-with-live-sessions`） |
| localAndCloudWorkspaces / remoteFileEditAndIsolation / remoteGitStatus | PASS | 跨机泄漏为零 |
| independentTerminal / remoteCliIdentity / yanhuoCoderIdentity | PASS | 真实 xterm 交互、CLI 身份链 |
| sameSessionBotAndLongTask | PASS | 审批/幂等去重/取消/重启持久化/续作/越权拒绝全链——**P1-1 端到端实证** |
| packagedRealLinuxPerf | PASS | 热切换 l2c tree p50 277ms/actionable 1598ms，c2l 196/1499ms；跨机泄漏 0 |
| rapidSwitchIsolation | PASS | 快速乱序切换 4 点击 0 泄漏（本轮新增压力场景） |
| offlineNoFallback | PASS | 写拒绝/终端拒绝/无本地泄漏/Bot 明确拒绝/同工作区恢复/host pid 不变——**P1-3 端到端实证** |

证据：`rc-b-final-evidence/b3-final-002/`（report+chain-of-custody+16 截图+mock 请求记录）。

### 6.1 验收过程捕获并已修复的真实问题（验收流程有效性实证）
1. **b1**：pty-daemon 版本纪律断裂（同版本内容漂移致升级链永不生效）→ 0.3.10 版本升级，b2 实证 handoff 路径
2. **b2**：dedup 回复措辞偏离幂等 canonical 词汇 → 措辞修复+测试同步
3. **b3-first**：runner 快速切换场景菜单检测机械竞态（harness 自身缺陷，非产品）→ harness 窗口化重试修复；b3-second 全程无产品修复即通过

## 7. 已知问题与诚实声明

### 7.1 环境性
- 杀软机器时序噪声：压线项个位数概率偶发（§3.4 方法论处置）
- boxd russh 网关吞反向转发（平台级缺陷）——e2e 经 hop-1 直通内网 sshd 架构绕行（已实证）

### 7.2 继承树基线在途状态（非本轮回归，归因确凿）
- 桌面渲染层单测 12 项失败：linkedPresetGating/AgentSignInDialog 等——测试文件为 12-06/12-10 提交态未动，在途实现修改早于本轮范围；涉及上游未完成的 feature 半态
- purge 路径凭据耦合隐患（记录待后续）

### 7.3 未实施项
- git 安全审计 §5 建议项（固件内联断言、pre-commit 守卫、bun 上游报告）

### 7.4 e2e runner harness 已知限制（独立审计 phase-2 发现，不影响本轮结论）
- 阶段 FAIL 时 runner 汇总为 PARTIAL 但进程仍可能 exit 0——自动化门禁消费方须以 JSON `overallVerdict` 字段为准而非退出码；本轮 14/14 全 PASS 无此歧义
- 快速切换场景的菜单检测重试（2500ms 窗口）理论上可能遮蔽"首次点击菜单未打开"的真实 UI 缺陷；本轮实际未触发重试路径以外的异常，建议后续在报告中记录 reclicked 标志
- `postCorrectEmpty` 已记录但未纳入 pass gate；本轮实测全 0，不影响结论
- fd-handoff 升级证据继承自 b2 轮（b3 轮守护已 already-current，属预期行为而非证据缺口）

### 7.5 e2e 验收捕获的真实问题：pty-daemon 版本纪律（已修复）
b1 端到端验收在 remotePtyDaemonLifecycle 门正确拒收：守护迁移按版本字符串键控（生产设计如此），同版本内容漂移导致运行中的旧守护永远收不到本轮修复——真实用户升级链断裂。这正是验收流程存在的意义。修复：按仓库版本纪律升级 0.3.9→0.3.10，b2 端到端将真实考验 adopt→版本漂移检测→fd-handoff 自动更新全链（Linux 集成测试 36/0 已验证 handoff 机制本身）。

## 8. 构建产物与指纹

- 候选目录：`paradev-build/apps/desktop/.cache/yanhuo-electron-rc-b3-20261222/`（b3 为最终候选；b1 因 pty-daemon 版本纪律断裂、b2 因幂等回复措辞契约失配，先后被 e2e 验收正确拒收后修复重建）
- **全量新鲜构建实证**：`controlPlane.reused=false`、`sourceStale=false`、sourceHash==currentSourceHash；无 `--reuse-dist`/`--reuse-control-plane`
- asar 字节级核验：main 91 + preload 2 + renderer 3254 文件
- **SHA256SUMS 6699/6699 全部核验一致**（missing=0 mismatch=0；b3 经独立审计复算再确认 rc=0）
- 安装器：`release/YanhuoRemote-2.0.12-x64.exe`（226,474,432 bytes，sha256 `25bded298f3ed9f3…`）
- **b1→b3 变更唯一性**：pty-daemon 版本 0.3.9→0.3.10（release 纪律修复）+ controld 幂等去重回复措辞归入 canonical 词汇（含对应 Go 测试更新）+ e2e runner harness 两处加固（菜单检测窗口化重试、快速切换场景）——harness 变更经独立审计确认未放松任何断言（归一化 diff 仅 1 hunk/38 行，找不到菜单仍 throw）

## 9. 最终裁决：建议正式安装（逐问回答使命 11 问）

**1. 原有 38 项 Windows 失败分别解决了多少**——全部 38 项无一继续失败：35 项原测试名在终源码权威轮精确通过，3 项 POSIX 专属测试被平台门禁合法 skip（均有非空断言的 Windows 专用替代测试覆盖通过）。终源码权威预言机（包根 `--parallel=2` 全量含 test/integration）：**3229 pass / 0 fail / 3318 tests / EXIT=0**，分析器复核 FIXED=38/STILL=0/NEW=0。

**2. Windows 路径问题是否彻底修复**——是。路径身份规范化模块（`samePathIdentity` 等）落地，project-import 18/18、deleted-project-visibility 29/29、create-local-workspace 修复经回归；junction/symlink/大小写/尾部空白等 Windows 特有病态全部有专测覆盖。相关失败项清零且终源码轮零复发。

**3. Windows 本地终端和工作区是否正常**——是。终端集成测试 Windows 专用链全通过；ConPTY 二进制验收 6/6（含 orphan_alive=false 进程树清理实证）；打包版 e2e independentTerminal 阶段真实 xterm 交互 PASS。

**4. 意外 Git 提交的来源是否查明**——完全查明并四点闭环（详见 git 安全审计报告）：bun 超时强杀 git 子进程→simple-git 解析空输出为静默成功→baseDir 回退 cwd→`--allow-empty -m init` 腐蚀真实仓库。加固后本轮全部重负载测试期间 paradev-build HEAD 始终 9de33c96e 零移动（阴性证据贯穿全程，含终局复核）。

**5. Bot 审批竞态是否修复**——是。适配器覆盖竞态+结果记忆合并修复；100 轮幂等压测 race 检测当次零竞态（独立审计 `-race -v` 复跑归档）；端到端 sameSessionBotAndLongTask 阶段全链 PASS（审批/幂等去重/取消/重启持久化/续作/越权拒绝）。

**6. CLI 长期驻留问题是否处理**——是。awaiting_input 过期收割机制落地（14/14 测试）；dispose 终结路径实证；Linux 残留审计归因确凿（全部源于旧版本缺失修复，新版行为正确）。

**7. 云端冷启动和热切换性能改善情况**——热切换实测改善：文件树渲染 p50 本地→云 **277ms vs a11 434ms**、云→本地 **196ms vs 284ms**（同口径）。冷启动诚实裁决：**不可判**——物理地板实测单次 ssh 穿越 boxd 网关 4.2-4.3s，串行链路并行化重构（connector 36/36 机制验证）数学上必然减少往返，但单样本 WAN 方差淹没差量（16.9/17.5s vs a11 13.6s 在噪声带内）；既不宣称改善也无已证回归。进一步收益须平台侧（网关 RTT）而非应用侧优化。

**8. 最新打包版真实端到端验收结果**——**b3-final-002：overallVerdict=PASS / EXIT=0 / 14/14 阶段全 PASS**。含打包真实性（asar 逐字节+controld 哈希）、远程部署、pty-daemon 0.3.10 生命周期（fd-handoff 升级链经 b2 轮实证）、跨机隔离零泄漏、Bot 全链、性能、快速乱序切换（本轮新增压力场景）、离线无回退（写/终端/Bot 全拒绝+同工作区恢复+host pid 不变）。16 张截图+chain-of-custody+mock 请求记录归档。

**9. 剩余未完成的问题**——见 §7：杀软机器时序噪声结构性残余（测试基础设施课题非产品缺陷）；桌面渲染层 12 项继承树基线在途失败（归因确凿非本轮回归）；purge 凭据耦合隐患（记录在案）；git 审计 §5 建议项（pre-commit 守卫等纵深防御）；真实 IM 与付费模型按使命范围未测（mock 替代）；boxd 网关反向转发平台缺陷（已绕行实证）。

**10. 最新候选安装包位置**——`paradev-build/apps/desktop/.cache/yanhuo-electron-rc-b3-20261222/release/YanhuoRemote-2.0.12-x64.exe`（226,474,432 bytes，sha256 `25bded298f3ed9f3…`，SHA256SUMS 6699/6699 两轮核验满分）。

**11. 是否建议正式安装更新**——**建议安装**。依据：终源码权威预言机零失败、打包版真实端到端 14/14、独立审计两阶段复核通过且发现项全部闭环、源码已按文件级 sha256 清单冻结（paradev-build 19566 + yanhuo-remote-v2 490 + harness 21961 文件）、构建新鲜度与保管链证据完整。安装前请阅读 §7 已知问题——无一阻断但均应知情。按使命边界，本轮不执行安装、不提交 git、不推送远端。

---

*证据根：`docs/rc-b-final-evidence/`；原始日志未删改；chain-of-custody 随 runner 证据归档*

---

## 10. 独立审计与闭环（2026-12-22）

独立审计（`yanhuo-release-b-evidence-reaudit-20261222.md`）逐项复核了回归与构建证据链。其裁定与本报告的对应处理：

| 审计发现 | 处置 |
| --- | --- |
| "FIXED=38" 为过度聚合；精确为 35 pass + 3 POSIX 门禁 skip + 0 still-fail | **采纳**——本报告与兼容性报告已修正为精确口径 |
| chat-runtime 终态 574/4skip/1fail EXIT=1（非 575/0） | **采纳**——已修正为归档原样；失败项审计隔离 3/3 通过，定性维持环境时敏 |
| yanhuo-coder 终态 406/0（非 408） | **部分采纳**——406 归档确为旧轮；但终源码重跑实证 **408/0/EXIT=0**（cli-tui.test.ts 变更新增 2 测试），408 原声明在终源码上成立且已有归档证据 |
| 离线"9 类操作"应为 8 个 tRPC 操作 | **采纳**——已修正 |
| git 安全"空 tree"表述错误（实为 `--allow-empty` 空 diff、全量内容 tree） | **采纳**——git 安全报告已修正 |
| project-import.test.ts:55 revparse 空输出绕过点 | **已修复**——非空断言已加入（修复后 oracle 隔离重跑验证） |
| background-naming 时序噪声定性 | **审计独立补证成立**（单项 4285ms 通过、全文件 12s 预算 56/56 通过） |
| 审批 100 轮 race 压测 | **审计独立重跑补证通过**（33.53s -race PASS） |
| 离线 16/16 + honeypot | **审计独立重跑复核一致** |
| b1 构建完整性 | **审计复核成立**（20/20 抽样哈希匹配；6699/6699 全量） |
| b1 非最终候选（pty-daemon 0.3.9） | **已解决**——b3 为最终候选（0.3.10 + dedup 措辞修复），端到端验收以其为准 |
| 源码输入冻结（不可提交约束下的可复现性） | **已闭环**——三份文件级 SHA256 内容清单冻结（paradev-build 19566 文件/yanhuo-remote-v2 490/harness 21961）+ gitmeta（双仓库 HEAD/porcelain）；控制面 sourceHash 在 BUILD-MANIFEST 内建冻结；使命边界（不提交 git）内最强可复现性证据 |
| win-full 分析生成器重复计数缺陷 | **已修复**——分析器 v2：recap 区测试名去重（重复计数与错误文件归属消除）、skip/pass 唯一计数与物理行分离；b1-2x 复算结论不变且 pass_lines 与汇总交叉一致 |
| 38 项修复证据链需命令+原始输出+exit code 归档 | **采纳**——本报告全部关键声明均指向原始归档日志 |
| （phase-1 整改门）发布门测试终源码重跑归档 | **已闭环**——host-service 终源码权威轮 3229/0/EXIT=0、Go internal 全包 EXIT=0、yanhuo-coder 终源码 408/0/EXIT=0，均含命令行+退出码归档 |
| （phase-2）e2e 证据链伪造/断言放松排查 | **审计认定无伪造无放松**——chain-of-custody 哈希匹配、SHA256 独立复算 6699/6699、截图 16/16 真实、菜单重试 diff 仅 1 hunk/38 行纯机械重试 |
| （phase-2）报告 b1/b2/b3 混用与性能数字混排 | **采纳**——已统一为 b3 口径并逐处标注 run id 与测量口径差异 |
| （phase-2）harness 阶段 FAIL 仍 exit 0 缺陷 | **已修复**——overallVerdict 非 PASS 时进程退出码非零（面向未来运行；本轮结论以 14/14 全 PASS 为准不受影响） |

