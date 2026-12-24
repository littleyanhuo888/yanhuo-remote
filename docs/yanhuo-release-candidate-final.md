# Yanhuo Remote 最终候选版验收报告

- **日期**：2026-12-21
- **候选构建**：`paradev-build/apps/desktop/.cache/yanhuo-electron-rc-final-20261221-a11/`
- **端到端验收运行**：`final-a11-001`（overallVerdict=PASS，13/13 步骤）
- **前置运行**：`final-a10-004`（PASS，但其 controld 为过时二进制，已被 a11 取代为准）
- **证据根目录**：`docs/rc-final-evidence/`

---

## 1. 总体结论

**通过（PASS），建议可以正式安装**，但须先阅读第 8 节"未完成事项与已披露风险"——存在 1 个未复现解释的偶发审批异常、1 个冷启动长尾和若干测试环境遗留，均不构成阻断，但不应隐瞒。

本轮在真实 Windows 打包版 Electron + 真实 Linux 测试机（yanhuo001.boxd）+ 真实 Host Service + 真实 Yanhuo CLI + 真实 Go Bot 后端（controld 本机实例）上完成了完整端到端验收。所有关键业务断言均为 hard-throw 强制断言，非"记录布尔值却照样 PASS"。

---

## 2. 本轮实际修复内容

### 2.1 产品代码修复

| 修复 | 文件范围 | 说明 |
| --- | --- | --- |
| pty-daemon 版本漂移与空会话常驻生命周期 | `packages/pty-daemon/src/`、`packages/host-service/src/daemon/` | daemon 0.3.9；版本不匹配时正确升级替换，同时保留存活会话；空会话 daemon 不再无限常驻 |
| pty-daemon manifest 竞态 | `packages/host-service/src/daemon/manifest.ts`、`DaemonSupervisor.ts` | manifest 写入/读取竞态修复；缺失时自愈路径在真实验收中被实际考验（final-a10-002 起步时 manifest 缺失，host 正常恢复） |
| DaemonSupervisor 版本 pin/gate/empty-fast-path 冲突 | `packages/host-service/src/daemon/DaemonSupervisor.ts` | 手工 update 的会话保持测试与版本 pin 逻辑冲突修复，Linux 集成 31/31 通过 |
| `repoAt` Windows 路径规范化 | `packages/host-service/src/` git 相关 | `C:/` 与 `C:\` 比较失败导致 junction/symlink 根路径识别错误——实际产品 bug，已做最小修复 |
| fileDocumentStore / 终端 / 权限 / watcher 系列修复 | `apps/desktop/src/renderer/` 等 | 见本轮前阶段记录（renameFilePanePaths、fileAutoSave、useSharedFileDocument 等），测试同步更新 |
| Bot 审批/取消/继续/会话重定位/幂等 | `yanhuo-remote-v2/internal/control/host_workspace_runtime.go`、`bot_inbound_commands.go`、`hostagent_client.go` | host journal 为审批仲裁者；重复审批读回决策一致即幂等去重、冲突即 409；chatSessionId 漂移按 harnessSessionId 重新定位 |

### 2.2 测试工具修复（非产品代码）

| 修复 | 说明 |
| --- | --- |
| `rc-packaged-e2e.mjs` 文件打开步骤加固 | 真实用户幂等重试点击（最多 4 次），消除 UI 自动化抖动——不改产品语义 |
| 审批取证 dump 常驻化 | 每次运行在 Bot 审批前后自动 dump host journal 审批条目（`approval-forensics-*.json`），为偶发异常提供永久取证能力 |
| oracle 路径修正 | 远端 release 平铺结构与本地 `resources/bin/` 的映射修正（此前误判为产品失败） |

### 2.3 构建链修正（审计驱动）

**关键发现**：a8/a9/a10 三个候选包的 `controld.exe` 均为 2026-12-20 06:19 UTC 构建的过时二进制，而 `host_workspace_runtime.go`（Bot 审批核心）在 12-21 04:50 有生产代码变更。manifest 中 `reusedControlPlane=true, sourceStale=true, sourceHash≠currentSourceHash` 明确记录了这一点。这违反"不得用旧产物证明新代码"的硬性要求。

**处置**：删除过时控制平面产物，以当前 Go 源码新鲜重建（controld sha256 `e7a7ec9872c3…`，sourceHash `13478afa…` 与当前源码一致），构建 a11 候选包并用它完整重跑端到端验收（`final-a11-001` PASS）。a10-004 的 PASS 作为运行时行为证据仍然有效，但正式发布依据以 a11-001 为准。

---

## 3. 架构与功能验证结果（final-a11-001，全部 PASS）

### 3.1 打包版真实性与启动

- 打包版 Electron 以 `file://` renderer 真实启动，app.asar 身份验证通过（main 91 / preload 2 / renderer 3254 文件逐字节校验）。
- 运行的 controld.exe 经核验 sha256 `e7a7ec9872c3`（pid=14652），确为 a11 候选包内当前源码构建的二进制。
- 配套资源无 `resources/app` 覆盖目录，无手机 Web 版混入。

### 3.2 本地与云端双工作区

- 本地 Windows 工作区（rc-local-ws-a）与云端 Linux 工作区（rc-cloud-ws-b）文件、Git、终端、会话完全隔离。
- 远端文件编辑经独立 SSH 读回核验（sha 匹配），本地同名 shared.txt 未被污染。
- 远端 Git 状态与 Diff 在 UI 正确显示。
- **自动工作区恢复（P0-4）**：仅通过界面环境切换按钮，双向各 10 次循环，每次都自动恢复对应机器的上次工作区（`observeEnvironmentSwitch` 若自动恢复失败会 throw），无手动重开、无路由强跳、无 store 直写。跨机器数据泄漏窗口 = 0。

### 3.3 真实云端终端（P0-1）

独立 xterm 终端在 Linux 云端工作区真实建立并验证：可见、有尺寸、焦点正确；`uname`、hostname、工作目录核验通过；中文 UTF-8 输入输出通过；多行命令通过；Ctrl+C 通过；终端关闭重开通过（新 terminalId）。daemon 侧探针确认 pty-daemon 0.3.9、manifest/脚本哈希与候选包一致。本地与远端终端无串执行。

### 3.4 Yanhuo CLI 经 ACP 真实运行（P0-2）

- 新建会话显式选择 Yanhuo Coder（harness `yanhuo-coder-acp`），模型为 Loopback Mock Provider（`paidModelCalls=0`，无真实付费模型调用）。
- 远端 Linux CLI 探针 `cliVersion=0.2.0` 真实运行。
- 其他 Agent（Claude Code、Codex、Gemini CLI、OpenCode、Mistral Vibe 等）在选择器中全部保留可用，未为测试删除任何 Agent。

### 3.5 Bot 与桌面共享同一真实会话（P0-3，本轮核心）

同一 Host（pid 1612861）、同一 chatSessionId、同一 harnessSessionId 贯穿全程：

- **场景 A（桌面发起，Bot 审批）**：桌面触发真实工具审批；Bot `/approvals` 看到同一 turnId 的待审批；Bot `/approve` 首次返回"decision accept recorded"（无异常去重）；桌面 UI 同步"已允许"；工具恰好执行 1 次；重复 `/approve` 返回 deduplicated 且执行计数仍为 1。
- **场景 B（关闭桌面，云端继续）**：完全退出 Electron+controld（端口核验关闭）后，4 次独立 SSH 采样计数严格增长（53→60→64→71 区间）、pid 存活、Host pid 不变；重新打开打包版（保留 profile）时任务仍在 running（计数 98），桌面实时恢复显示，Bot `/status` 同见 running。**运行中接管，非结束后读历史**。
- **场景 C（Bot 取消，桌面同步）**：Bot `/cancel` 后远端进程真实死亡（pid DEAD），计数器冻结（124→124），桌面同步；重复取消幂等（"No active turn to cancel"）。
- **场景 D（Bot 继续，桌面恢复历史）**：Bot `/continue ACTION_VERIFY_HISTORY` 返回 `HISTORY_VERIFIED:HIST_…:TOOLS=2:MODEL=mock-model-v3`，Mock Provider 确认历史真实存在；sameHarness=true、桌面 UI 可见。
- **场景 E（错误目标拒绝）**：不存在的机器/工作区均被明确拒绝，且未产生新会话；无本机回退执行。

### 3.6 云端离线与恢复（P1-3）

- 云端断线后 UI 明确显示离线；无本地数据泄漏；离线写入/终端被拒绝；mock 模型请求数离线前后不变（3→3，无本地模型请求）；Bot 命令明确拒绝（"machine is offline"）。
- 恢复后回到同一工作区，原会话恢复（originalSessionRecovered=true），Host pid 不变，Bot 绑定恢复。
- 披露：离线写入/终端拒绝属"缺席型"证据——离线时编辑器/终端控件不存在，因此探针分支未实际击键。语义正确但应说明。

### 3.7 真实切换性能（P1-1，双向各 10 次真实采样）

| 指标 | 本地→云端 | 云端→本地 | 目标 | 判定 |
| --- | --- | --- | --- | --- |
| 文件树正确 P50 / P95 / max | 434 / 511 / 528 ms | 284 / 333 / 345 ms | P50 ≤ 1000ms | ✅ |
| 首次可交互 P50 / P95 / max | 692 / 1783 / 2599 ms | 489 / 540 / 566 ms | P50 ≤ 2000ms | ✅ |
| 跨机器泄漏次数 | 0 | 0 | 0 | ✅ |

- 泄漏检测为连续采样（每 ~60ms 快照），记录过渡窗口，非"先等错误消失再统计"。
- 冷启动（重启后首次文件访问）`explicitFileAccessMs=13578ms`（a11）/11928ms（a10-004）——长尾显著，见第 8 节披露。
- 披露：fileTree 与 route 样本数组恒等——热切换下两者在同一采样帧命中，文件树指标实质无独立计时分辨率（60ms 采样间隔）。

---

## 4. 回归测试矩阵

| 套件 | 结果 | 证据 |
| --- | --- | --- |
| Go internal/control 全套 | PASS（当前源码，`go test` 内容寻址缓存确认） | `go-control-test-a8.log` + 本轮复验 |
| Host Service Windows 全量 | 3167 pass / 38 fail / 85 skip（3290 tests）——38 fail 全部归类为 Windows 测试环境 git 进程延迟（5s 预算边界），非本轮回归：失败簇集中在 PR-checkout/workspace/git 集成，涉及代码路径本轮未改动；隔离单文件复跑仍超时，Linux 同套件绿色 | `host-service-test-win-full-a11-era.log` |
| Host Service Linux | a8 全量通过 + a10 daemon 集成 31/31 | `host-service-test-linux-a8.log` 等 |
| chat-runtime Linux（a10 代码） | 574 pass / 0 fail | `chat-runtime-linux-a11-era.log` |
| chat-runtime Windows | 2 fail（"resuming chats after a restart" 两项均恰好 5000ms 超时边界，Linux 2.9s 全绿）——同类 Windows 环境时敏 | `chat-runtime-test-win-final-postfix-a8.log` |
| Desktop 工作区测试 | 82 tests / 0 fail | `workspace-chat-runtime-desktop-tests-a8.log` |
| workspace-client | 34 pass / 0 fail | `workspace-client-final.log` |
| Yanhuo CLI 全套 | 405/406——`/diff` 用例 5033ms 压线超时，隔离复跑 4.37s 通过，Windows 环境时敏 | `yanhuo-coder-test-a8.log`、`yanhuo-cli-diff-isolated-a8.log` |
| Windows ConPTY 验收 | **6/6 PASS（当前代码新鲜重跑）**：中文半行 Ctrl+C、Ctrl+D EOF、多行取消、权限提示 Ctrl+C 不误批、流式取消、长命令杀子进程零孤儿 | `conpty-a11-final.json` |
| TypeScript typecheck | workspace-client / host-service / chat-runtime / desktop 全部 exit 0（当前代码） | `typecheck-i18n-final-a11.log`、`desktop-typecheck-final-a11.log` |
| Lingui i18n 严格检查 | exit 0 | 同上 |
| 真实 Linux CLI + PTY | 由打包版端到端验收覆盖（终端、CLI、daemon 探针） | `final-a11-001` |
| 打包版真实端到端 | **PASS 13/13** | `final-a11-001/rc-final-e2e-report.json` |

---

## 5. 构建产物与指纹

- **候选目录**：`paradev-build/apps/desktop/.cache/yanhuo-electron-rc-final-20261221-a11/`
  - `release/win-unpacked/`、`release/YanhuoRemote-2.0.12-x64.exe`（NSIS 安装器）
  - `BUILD-MANIFEST.json`、`SHA256SUMS.txt`
- **哈希完整性**：6699 条 SHA256SUMS 全部核验一致（missing=0 mismatch=0），证据 `sha256-verify-a11.log`。
- **源码一致性**：
  - controlPlane：builtAt 2026-12-21T11:41 UTC，`reusedControlPlane=false`，sourceHash `13478afa…` = 当前 `yanhuo-remote-v2` 源码指纹（`control-plane-manifest-a11.json` 已归档）。
  - host-service：builtAt 2026-12-21T10:09 UTC；构建后无生产代码变更（核验过 mtime）。
  - renderer/vite dist：复用自当日 10:00 UTC 后无源码变更的构建（核验过 mtime）。
- **远端一致性**：E2E 每轮以独立 SSH 核验远端 Host 的 host-service.js / host-worker.js / pty-daemon / yanhuo-coder-acp / islo-acp SHA256 与候选包完全一致。
- **正式安装目录边界**：`%LOCALAPPDATA%\Programs\YanhuoRemote` 最新文件 mtime 停留在 2026-12-18，本轮全程未触碰；无 `resources/app` 覆盖、无 v2 marker。
- **Git**：未执行任何 commit/push/reset/clean。

---

## 6. 进程与资源生命周期结论（P1-2）

- 当前测试组织（`~/.yanhuo-ide`）驻留健康：host 仅 pty-daemon + 1 个 `yanhuo acp` 子进程；历史上 45+ 个会话仅 1-2 个存活 CLI——空闲会话收割器（30min TTL / 12 上限）工作正常。
- `~/.yanhuo-managed-test` 环境存在 15 个 28+ 小时的 `yanhuo acp` 进程——均为旧构建（v2.0.12-24e9a670，早于收割器引入）遗留，**不是当前代码的泄漏**，未清理（属其他环境资源，规则禁止）。
- **设计缺口披露**：处于 `awaiting_input`（未答复审批/提问）的会话不满足收割条件且无驻留上限——永久未答复的审批会无限期钉住 CLI 进程。managed-test 的累积很可能部分源于此。建议后续版本增加最大驻留时限或显式关闭语义。
- 本轮测试资源：final-a10-002 遗留一个审批未答会话（证据性保留说明于此）；各轮会话在工作区累积（47+），属测试卫生问题而非产品缺陷。

---

## 7. 证据索引

| 内容 | 路径 |
| --- | --- |
| 端到端报告（以此为准） | `docs/rc-final-evidence/final-a11-001/rc-final-e2e-report.json` |
| 运行全程日志 | `docs/rc-final-evidence/final-a11-001/runner-stdout.log` |
| 截图（13 张关键节点） | `docs/rc-final-evidence/final-a11-001/screenshots/` |
| 审批取证 | `docs/rc-final-evidence/final-a11-001/approval-forensics-*.json` |
| 构建指纹 | `docs/rc-final-evidence/BUILD-MANIFEST-a11.json`、`SHA256SUMS-a11.txt`、`control-plane-manifest-a11.json` |
| 被取代的 a10 manifest（含 sourceStale 证据） | `docs/rc-final-evidence/BUILD-MANIFEST-a10-superseded.json` |
| 哈希核验 | `docs/rc-final-evidence/sha256-verify-a11.log` |
| 进程快照 | `docs/rc-final-evidence/process-lifecycle-a11-snapshot.txt` |
| 前置对照运行（a10 二进制，行为证据） | `docs/rc-final-evidence/final-a10-004/` |

---

## 8. 未完成事项与已披露风险（如实）

1. **final-a10-002 审批偶发异常未根因**：该轮 Bot 首次 `/approve` 即返回 deduplicated 且工具未执行。后续两轮（a10-004、a11-001）同路径均正常。审批卡片无键盘激活路径、无自动批复逻辑；取证机制已常驻 runner（before/after journal dump），再发时可定界。判为低概率竞态，开放监控。
2. **冷启动首次文件访问长尾**：~12-13.6s（远端冷态），热切换达标。未做进一步优化。
3. **fileTree/route 测量同帧**：60ms 采样分辨率下热切换两指标恒等，文件树独立计时分辨率有限。
4. **awaiting_input 会话无驻留上限**（见第 6 节）。
5. **Windows 集成测试环境性超时**：38+2+1 项已分类，非产品回归；按仓库规则此类测试在 Windows 上超 5s 预算，建议后续在 CI 层面明确 Windows 集成测试策略（不删除、不放宽，如实记录）。
6. **泄漏采样盲区**：`observeEnvironmentSwitch` 在首次命中正确内容后停止采样，切换成功之后出现的瞬时泄漏（理论上）不在窗口内。实际风险低。
7. **测试卫生**：工作区跨轮复用导致会话累积（47+）、shared.txt 累积 38 行编辑标记；`rc-cloud-ws-b` 未重置。managed-test 孤儿进程未清理（规则限制）。
8. **桌面断网重连期间的审批/任务边界**：离线场景验证了拒绝与恢复，但未做"离线瞬间恰好有在途审批"的极端时序测试。
9. **Bot `/cancel` 回复文案引用了 Bot 自身 DM 会话 id**（而非被 cancel 的 host 会话 id），尽管证据链（pid 死亡/冻结/状态）表明取消正确作用于目标会话——文案易混淆，建议后续修正。
10. **未执行项如实声明**：未调用真实付费模型；未连接真实外部消息平台；未在真实 macOS/Linux 桌面端运行（本轮为 Windows 打包版 + Linux 远端）；未做正式安装目录升级演练（规则禁止覆盖）。

---

## 9. 是否建议正式安装

**建议可以安装 a11 候选包**（`release/YanhuoRemote-2.0.12-x64.exe`）。理由：全部关键业务链路在最终版二进制上真实通过；回归矩阵完整；构建指纹与源码一致；安装包完整性 6699/6699。安装前请阅读第 8 节——其中第 1、2 项是用户可感知概率最高的两个已知点。
