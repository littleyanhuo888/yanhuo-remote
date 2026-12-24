# Yanhuo Remote Release-D 独立审计报告

生成时间：2026-12-24（本地）  
第一轮审计原始报告：`docs/rc-d-final-evidence/run-d1-20261223/independent-audit/independent-audit-report.json`  
第一轮证据索引：`docs/rc-d-final-evidence/run-d1-20261223/independent-audit/audit-evidence-index.json`  
第二轮深审结构化记录：`docs/rc-d-final-evidence/run-d1-20261223/independent-audit/deep-independent-audit-report.json`  
两轮审计 verdict：**CONCERNS / conditional-go**  
发布阻断项：**0**

> 两轮审计子代理均未参与生产代码修改；全程只读，未执行 git 操作、未安装/停止进程、未删除文件。本文档汇总其最终报告；文末“主代理审计后处理”与审计结论明确分离。

---

## 1. 审计总论

独立审计结论：未发现制造 PASS、隐藏失败或版本不一致的证据；Release-D 的核心发布声明均被独立复核或 corroborate。仍存在 10 项非阻断关切，其中 NBC-1 与 NBC-10 为中等级别。按本次 scoped release（Windows desktop packaged candidate + Linux remote host + Bot takeover）没有应阻断发布的发现。

审计方法包括：

- 独立重算 SHA256SUMS 6699 项；
- 自写最小 asar parser 抽查扩展补丁与 integrity hash；
- 独立重算 Go control-plane 102 文件 source fingerprint；
- 对照 pre-edit backups 检查断言削弱/ratchet 操作；
- 程序化交叉核对 19 项重点失败与 C2 77 项映射；
- 检查 harness chain-of-custody、构建时间线、性能原始样本与 pass 计数；
- 对 host-service Windows 红灯进行隔离实验定性。

审计自身限制：未独立重连 Linux host 重跑 e2e；对 Linux 证据做的是内部一致性、harness 完整性和 chain-of-custody 审计。packages 外全套件未全部重跑。

## 2. 关键复核结果

### 2.1 桌面回归计数无水分

- 最终 raw log 中 `(pass)` 行精确计数为 **9712**，与汇总一致；
- 9712 + 8 skip = 9720，与总测试数一致；
- 表面重复行已查明：skip 行在文件段和末尾汇总重复展示；`resolveLinkClick` 是多行对象参数化名；`%s` 是 test.each 对 null/undefined 两个不同输入的格式化产物；
- 未确认重复计数或隐藏 fail。

### 2.2 静态门槛与断言未被放松

- main-process blocking ratchet 未提高；`terminal-host/client.ts:2` 反而收紧到 zero-tolerance；
- shell 组行为测试与编辑前备份逐字节一致；
- 扩展补丁测试从 1116 行增加到 1387 行，为纯加法/语义强化；
- 未发现通过删除断言、提高阈值、宽泛 skip 制造 PASS。

### 2.3 候选包哈希链成立

- SHA256SUMS：**6699/6699 MATCH**，0 mismatch，0 missing；
- Go control-plane 102 个源文件 fingerprint 独立重算一致；
- asar 9/9 integrity hash 交叉通过；
- `electron-chrome-extensions@4.10.0` CJS/ESM/preload 与工作区 patched install 字节一致；
- source-freeze 独立复核：paradev-build **16573/16573 unchanged**。

措辞修正：验证中的 “embedded manifest” 实际是 packaged manifest 文件校验，不是二进制内嵌值；这是术语夸大，不是校验造假。

### 2.4 19 项与 77 项映射可信

- 19 个重点测试均在最终 raw log 中以完整名称核验为 pass；
- 77 项映射程序化 cross-check：62 个 claimed-pass 核验存在、6 个 claimed-skip 核验为 skip、9 个 not-observed 正确缺失、0 mismatch；
- `REPLACED-WITH-EQUIVALENT-COVERAGE` 抽查均对应真实产品契约变化并有等价或更强覆盖。

### 2.5 Windows/Linux 真实验收链成立

- WLU cli/builtin 都指向同一 rc-d2 candidate；asar/controld hash 独立重算一致；
- cli 模式确为 isolated installed `yanhuo.exe acp` 由 host-service 托管；builtin 模式确为 packaged `yanhuo-coder-acp.mjs` 由 packaged Electron 托管；
- harness chain-of-custody 文件 hash 与工作区一致；
- Linux 14/14 步骤无空证据；审批/取消/继续、离线拒绝、重连恢复、快速切换隔离均有具体 ID、PID、计数和错误文本。

### 2.6 性能数据一致但披露缺口需要保留

- 热切换 P50、冷启动 18114.7ms、connect trace、warm-path 数据跨文档一致；
- 未删除不利样本（3949ms、654ms、13026ms）；
- 但 terminal restoration probe 在 20/20 hot-switch cycles 全为 null，acceptance-summary 原本未携带该缺口；主代理已在性能与最终报告中补充披露。

## 3. 非阻断关切

| ID | 严重度 | 关切 | 审计定性 |
|---|---|---|---|
| NBC-1 | medium | `packages/agent-setup` shell-wrappers 当前 22 pass/11 fail | fork 既有债；desktop suite 范围外；原主验收文档未披露 |
| NBC-2 | low | macOS crash-port 防护确实缺失 | `@lydell/node-pty` slim prebuilt 无旧 patch 树；Windows/Linux 不受影响 |
| NBC-3 | low | WLU 未走生产 browser-OAuth 点击流程 | 使用 controld password sign-in + persistToken；真实外部账号被红线禁止 |
| NBC-4 | low | cli 模式使用 2026-12-19 构建的 `yanhuo.exe` | 独立 CLI 未作为本轮 artifact 重建/回归 |
| NBC-5 | low | 17:20–17:30 test-to-build 10 分钟窗口无密码学密封 | timeline 无篡改证据，post-freeze 完整；残余信任窗口小 |
| NBC-6 | low | RendererRouter 最重拆分测试约 4.2s/5s | 慢机器 flake headroom 较低 |
| NBC-7 | cosmetic | regression markdown `expect calls undefined` | 报告外观 bug；审计后已由主代理修正为 74790 |
| NBC-8 | low | main 仍有小型 preference JSON 同步 IO | 非秒级阻塞，ratchet 范围外 |
| NBC-9 | low | terminal restoration 未测量；probe null 未进 summary | 不是伪造通过，但需要显式披露 |
| NBC-10 | medium | host-service full unit suite 在 Windows 红灯 | 既有平台/fork 债，不是 Release-D 回归；Windows 侧回归检测能力受限 |

## 4. NBC-10 专项说明

审计对 host-service Windows 红灯做了额外隔离实验：

- full-suite probe 在 560s 被 timeout kill，捕获约 1/3，看到 27 个 inline fail；
- `packages/host-service/.turbo/turbo-test.log`（2026-12-15，早于 Release-D） already shows **535 fail / 163 errors / 2597 pass**，证明不是本轮引入；
- `background-naming.integration.test.ts` 单独运行为 **53 pass / 3 fail**，无 path-traversal 错误；full suite 中 22 个 session failure 是 bun 单进程套件内跨文件 `SUPERSET_HOME_DIR` 污染；
- 剩余 3 个 worktree failure 均死在约 5000ms 默认 timeout（慢机器 git 操作）；
- direct path-guard probe 用机器真实值通过。

结论：生产逻辑在无污染环境下未见该批失败；Windows host-service 单测套件本身需要平台/隔离治理。Release-D 未宣称 host-service full suite 绿色，而是用 WLU 与 Linux packaged e2e 验证实际生产路径。

## 5. 第二轮深度独立审计（外部佐证）

结构化记录：`docs/rc-d-final-evidence/run-d1-20261223/independent-audit/deep-independent-audit-report.json`。该深审同样未参与生产代码修改，结论同为 **CONCERNS / conditional-go**，并补强了第一轮审计的两个边界：

1. **Linux 证据获得外部佐证**：审计者只读 SSH 到 `yanhuo001.boxd`，独立核验远端 `releases/5b2264fc…/host-service.js` hash、CLI hash、仍存活的 release-D host-service PID 2246352，以及远端 `shared.txt` 的 c2/c3/d2 编辑标记链。Linux e2e 不再只是报告内部自洽。
2. **attempt1 harness 修改经逐行 diff 证实为正当修正**：旧断言要求 P1-1 前的 `agentConfigId === null`；新断言要求该 id 指向 seeded `yanhuo-coder` / `yanhuo-coder-acp` 配置行。生产代码确实刻意携带 config id，因此这是加强身份校验，不是放宽。
3. **遥测断言减少被定性为正当替换**：`isTelemetryEnabled()` 在源码层硬编码 false，动态 opt-out/过滤 machinery 已死亡；新断言直接锁定“self-hosted build 即使配置 DSN 也保持关闭”的隐私不变式。

### 5.1 深审新增/细化关切

| ID | 严重度 | 关切 |
|---|---|---|
| M-3 | medium | 生产 browser OAuth 点击流未 CDP 端到端验收（与 NBC-3 一致，深审升为 medium） |
| L-1 | low | 云工作区冷启动约 18.1s，用户可感的长链路仍存在 |
| L-2 | low | terminal restoration 未测量；summary 原未携带 probe null |
| L-3 | low | remote connector 凭据 JSON 无 restrictive 文件权限 |
| L-4 | low | standalone CLI 为 2026-12-19 dirty-tree 构建 |
| L-5 | low | workspace-client stale-time/batching 行为变化缺端到端陈旧窗口证据 |
| L-6 | low | test-to-build 10 分钟窗口无密码学密封 |
| L-7 | low | macOS crash-port protection 缺失 |
| L-8 | low | 有界 transitive main-process blocking 盲区仍存在 |
| L-9 | low | host-service 测试在仓库树留下 undefined/worktrees 残渣，且审计期间机器并非完全静默 |
| L-10 | low | yanhuoCoderEngine 文件锁最坏约 1s 同步自旋 |
| L-11 | low | UNC/MSYS、shell CDP、SSH/scp hard abort、PowerShell cmdlet 语义等继承披露 |
| L-12 | low | RendererRouter 最重测试占 5s 预算 84% |
| L-13 | low | relay-node 新增 superjson 2.2.6，pty-daemon 0.3.8→0.3.10 |
| L-14 | low | main 小型 preference JSON 同步 IO |

这些发现不改变“无发布阻断项”的审计结论，但进一步支持主代理将最终发布判断定为 **CONDITIONAL** 而非 RELEASE READY。

## 6. 主代理审计后处理（不属于审计子代理原始结论）

1. **NBC-7 已修正**：`docs/yanhuo-release-d-desktop-regression.md/.json` 现在记录 `expect() calls = 74790`。
2. **NBC-1 已披露**：desktop regression report 增加“覆盖边界与套外测试披露”，并新增 `shell-wrappers-windows-classification.json` 逐项分类。
3. **NBC-9 已披露**：performance/final report 明确 terminal 20/20 null 与 agent probe null，不把 editor actionable 误写成全部面板恢复。
4. **NBC-10 已披露**：final report 明确 host-service Windows full-suite 红灯为既有测试债，不作 full-suite green 宣称。
5. **深审新增项已披露**：remote connector 凭据文件权限、workspace-client stale-window 证据缺口、transitive sync/blocking 盲区、host-service 测试残渣、yanhuoCoderEngine 文件锁、自 Dec-19 dirty-tree CLI 与 supply-chain 备注均已并入 final report 风险清单。

其余关切保留为 Release-D 条件项/后续版本工作。

## 7. 审计结论对发布判断的影响

独立审计没有发现应按 scoped release 阻断的事项；因此主代理最终判断为 **CONDITIONAL**，而不是 NOT READY。不能判 RELEASE READY 的原因主要是性能、平台覆盖、独立 CLI 版本、测试债和 Git 基线未入库等条件，而不是审计发现验收造假。
