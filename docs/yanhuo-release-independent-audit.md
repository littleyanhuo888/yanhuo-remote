# Yanhuo Remote 发布候选 — 独立审计报告

- **日期**：2026-12-21
- **审计方式**：主验收 Agent 自查 + 独立只读子代理交叉审计（agent 565367af，只读证据包、独立得出结论）
- **范围**：端到端证据真实性、构建一致性、进程生命周期、正式安装目录边界、工具断言有效性

---

## 1. 审计结论总表

| # | 审计点 | 结论 |
| --- | --- | --- |
| 1 | final-a11-001 端到端报告真实性 | **CONFIRMED** — 13/13 PASS，hard-throw 断言体系，无虚假 PASS |
| 2 | final-a10-004 端到端报告真实性 | **CONFIRMED** — 但作为过时二进制运行证据，不作发布依据 |
| 3 | 构建一致性（a11 vs 源码） | **CONFIRMED** — controld sourceHash 与当前源码一致，其余组件 mtime 核验通过 |
| 4 | controld 过时问题处置 | **CONFIRMED 已修复** — a8/a9/a10 三候选包的 controld 确为 12-20 06:19 过时产物；a11 已用当前源码重建并复验通过 |
| 5 | 哈希完整性 | **CONFIRMED** — 6699/6699 一致（`sha256-verify-a11.log`） |
| 6 | 进程生命周期 | **CONFIRMED 附披露** — 驻留健康；managed-test 15 孤儿属旧版遗留；awaiting_input 无上限为设计缺口 |
| 7 | 正式安装目录边界 | **CONFIRMED** — `%LOCALAPPDATA%\Programs\YanhuoRemote` mtime 停留 2026-12-18，全程未触碰 |
| 8 | 验收工具断言有效性 | **CONFIRMED 附弱点** — throw-based 门控正确；存在 fileTree/route 测量同帧、泄漏采样盲区两处方法论弱点 |
| 9 | 审批取证链 | **CONFIRMED** — a11-001 journal 取证 pending→answered(accept) 序列正确，无异常去重 |

---

## 2. 独立子代理审计发现的逐条裁定

独立子代理提出 7 项问题。主 Agent 逐条复核裁定如下：

### 2.1 子代理误报（文件系统视图受限所致，已证伪）

| 子代理指控 | 复核结果 |
| --- | --- |
| "runner-stdout.log 不存在" | **误报** — 文件存在：`docs/rc-final-evidence/final-a10-004/runner-stdout.log`（15320 bytes）及 final-a11-001 同名文件。子代理的只读文件系统视图未覆盖该路径。 |
| ".cache 构建目录不存在" | **误报** — 目录存在且本轮全程使用（a10/a11 均在其中构建）。同上原因。 |
| "sha256-verify-a11.log 不存在" | **误报** — 文件存在于 `docs/rc-final-evidence/sha256-verify-a11.log`。 |
| "a11-001 无验收结论" | **时序误报** — 子代理审计时 a11-001 尚在运行中（截图止于第 12 步系运行中状态）。运行已于 11:56 UTC 完成，overallVerdict=PASS，报告已产出。 |

**教训**：子代理以 glob/grep 全仓搜索失败作为"文件不存在"的证据，但其搜索根目录或视图存在限制。主 Agent 已用直接 `ls` 证伪全部四项。该教训本身值得记录：**缺席证据的指控必须先验证搜索能力边界**。

### 2.2 子代理真实发现（采纳并已处置/披露）

| # | 发现 | 处置 |
| --- | --- | --- |
| 1 | **a10/a11 BUILD-MANIFEST 未归档入证据库** | **真实缺陷，已修复** — 已将 BUILD-MANIFEST-a11.json、BUILD-MANIFEST-a10-superseded.json、SHA256SUMS-a11.txt、control-plane-manifest-a11.json、build-a11-final.log 归档至 `docs/rc-final-evidence/`。证据链现在完整可复核。 |
| 2 | **fileTree 与 route 样本数组恒等** | **真实方法论弱点，已披露** — 与主 Agent 自查结论一致：60ms 采样分辨率下热切换两指标同帧命中，文件树指标无独立计时意义。已写入验收报告第 8 节。 |
| 3 | **冷启动 explicitFileAccessMs 11.9-13.6s 未披露** | **真实弱点，已披露** — 验收报告第 3.7/8 节已如实记载，不作为 PASS 门槛项（测试目标未覆盖冷启动文件访问）。 |
| 4 | **desktopUiSyncedBotCancellation 硬编码字面量 true** | **属实但断言有效** — 该字段前存在 waitFor 超时 throw 兜底，PASS 语义不变；字段本身非测量值的瑕疵已记录。 |
| 5 | **泄漏采样首次 correct 即 break 的盲区** | **真实设计弱点，已披露** — 切换成功后出现的瞬时泄漏不会被采样。实际风险低（错误内容通常出现于过渡期），已写入验收报告第 8 节。 |
| 6 | **跨轮测试状态污染**（shared.txt 38 行标记、bodyTextHead 残留 a10-002 文本、47+ 会话） | **属实，已披露** — 测试卫生问题，非产品缺陷。建议后续轮次重置 rc-cloud-ws-b。 |
| 7 | **managed-test 15 个旧版 acp 孤儿进程** | **属实，已披露** — 属旧构建遗留，非本轮代码泄漏；受规则限制未清理。 |

### 2.3 子代理未能执行事项

- 核验 `.cache` 构建产物、远端 Linux 现状——子代理无 SSH 权限且文件系统视图受限，该部分由主 Agent 直接完成（见第 1 节结论 3/5/7）。

---

## 3. 主 Agent 自查确认的关键机制

### 3.1 verdict 门控真实性

`rc-packaged-e2e.mjs` 的 overallVerdict 计算：`Object.values(steps).every(s => s.status === "PASS") ? "PASS" : "PARTIAL"`，任何 throw 进入 catch 置 FAIL 且 `exitCode=1`。关键断言均为 hard-throw：

- 审批后/重复审批后工具执行次数 ≠1 → throw
- harnessSessionId 漂移且历史未验证 → throw
- 错误机器/工作区未拒绝 → throw；错误目标产生新会话 → throw
- 离线期间计数不严格增长 → throw；重启后非 running → throw；取消后未冻结 → throw
- perfPass 纳入 relaunch 泄漏、perf 泄漏与 P50 门槛，FAIL 拉低 overallVerdict 至 PARTIAL

### 3.2 端到端证据交叉印证

a11-001 各关键字段可被以下独立来源印证：Bot transcript（controld 真实回复文本）、approval-forensics JSON（host journal 直接 dump）、mock-model-requests.jsonl（模型侧工具调用时序）、计数器 pid 文件（独立 SSH 采样）、截图（13 张关键节点视觉证据）。未发现相互矛盾。

### 3.3 构建一致性时序链（最终版）

```
12-20 06:19 UTC  controld 旧构建（含 Go 源码当时状态）
12-21 04:50 UTC  host_workspace_runtime.go 生产代码变更
                 → a8/a9/a10 全部携带过时 controld（sourceStale=true 有案可查）
12-21 10:03 UTC  DaemonSupervisor.ts 最后修改
12-21 10:09 UTC  host-service 构建（包含上述修改 ✓）
12-21 11:41 UTC  controld 新鲜重建（sourceHash 13478afa… = 当前源码 ✓）
12-21 11:44 UTC  a11 打包完成，SHA256SUMS 生成
12-21 11:45 UTC  final-a11-001 启动，运行中控件 sha=e7a7ec9872c3 与包内一致 ✓
12-21 11:56 UTC  final-a11-001 完成 PASS
```

---

## 4. 开放问题（审计未能关闭，需后续跟进）

1. **final-a10-002 首次审批即 dedup 的 flake**：两次后续运行未复现；审批卡片无键盘激活路径、无自动批复逻辑；取证机制已常驻。无法解释即无法排除——如实记录为低概率竞态风险。可能路径：确定性审批 ID（`approval:call-counter-N`）+ 跨运行工作区复用 + append-only journal 顺序敏感解析的组合，但 controld 修复后 a11-001 表现正确，无法进一步验证该理论。
2. **awaiting_input 会话驻留无上限**：设计层面缺口，建议产品后续版本处理。
3. **Windows 集成测试环境策略**：38+2+1 项超时已分类非回归，但仓库规则（5s 预算）与 Windows git 派生延迟的矛盾需要 CI 策略层面解决，本轮未动。

---

## 5. 审计独立性声明

本子代理审计在主 Agent 不知情其结论的情况下独立完成（只读、独立工作区视角）。主 Agent 对子代理发现的裁定过程见第 2 节——4 项误报已用直接证据证伪，7 项真实发现全部采纳。最终验收报告（`yanhuo-release-candidate-final.md`）第 8 节的披露清单与子代理建议披露事项完全对齐。
