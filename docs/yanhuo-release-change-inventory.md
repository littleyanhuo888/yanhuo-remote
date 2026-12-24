# Yanhuo Remote 本轮 Git 变更清单

- **日期**：2026-12-21
- **状态**：所有变更均**未提交**（遵守红线：未经授权禁止 git commit/push）。以下为工作区现状盘点。

---

## 1. 仓库拓扑

| 仓库 | 路径 | 本轮角色 |
| --- | --- | --- |
| 根仓库 | `yanhuo remote/` | 测试基础设施、验收证据、Go 中继（yanhuo-remote-v2）、Yanhuo CLI |
| paradev-build（独立 git 仓库） | `yanhuo remote/paradev-build/` | 桌面 IDE + host-service + 全部 TS 包的产品源码 |

---

## 2. paradev-build 变更规模

**总计**：359 个修改文件 + 2 个删除 + 69 个未跟踪新文件；diff 统计 **351 files changed, +17,960 / −3,164**。

按区域分布（修改+新增文件数）：

| 区域 | 文件数 | 主要内容 |
| --- | --- | --- |
| `apps/desktop` | 195 | 桌面 IDE 渲染层：fileDocumentStore 系列修复（renameFilePanePaths/fileAutoSave/useSharedFileDocument）、终端、权限、watcher、环境切换边界、审批 UI |
| `packages/host-service` | 150 | pty-daemon 生命周期（0.3.9）、manifest 竞态修复、DaemonSupervisor 版本 pin/gate/empty-fast-path、repoAt Windows 路径规范化、Node 终端集成测试 oracle 修正 |
| `packages/i18n` | 18 | Lingui 目录同步（新增文案全语言补齐，strict 检查通过） |
| `packages/pty-daemon` | 16 | daemon 0.3.9：版本漂移处理、空会话不常驻 |
| `packages/chat-runtime` | 15 | 审批仲裁、会话重定位、acpAdapter 响应幂等 |
| `packages/workspace-fs` | 11 | watcher 取舍（chokidar 决策）、跨平台确定性 fixture |
| `packages/shared` | 11 | 共享类型与工具 |
| `packages/workspace-client` | 4 | 客户端协议 |
| `packages/agent-setup` | 3 | Agent 安装器 |
| `packages/chat` | 2 | 聊天基础设施 |

**删除**：2 个文件（含 `useHostProjectIds` 等过时抽象）。

---

## 3. 根仓库变更规模

**总计**：35 个修改文件 + 62 个未跟踪新文件；diff 统计 **21 files changed, +4,259 / −393**。

| 区域 | 文件数 | 主要内容 |
| --- | --- | --- |
| `docs/` | 46 | 验收证据与报告（rc-final-evidence 全部轮次、本三份最终文档） |
| `yanhuo-remote-v2/` | 41 | Go controld：Bot 审批仲裁（host_workspace_runtime.go）、幂等去重、会话重定位、bot 入站命令、hostagent client、隧道 watchdog |
| `tools/` | 2 | level4-desktop 验收工具（rc-packaged-e2e.mjs、cdp-client.mjs） |
| `yanhuo-coder/` | 1 | CLI |
| `yanhuo-chat/` | 1 | chat-runtime 宿主 |

---

## 4. 本轮修复主题索引（便于逐主题审查 diff）

1. **pty-daemon 生命周期**（todo #7）：版本不匹配升级保留存活会话、空会话退出、0.3.9 版本对齐 → `packages/pty-daemon/` + `packages/host-service/src/daemon/`
2. **manifest 竞态**（todo #8）：写读竞态修复、缺失自愈 → `packages/host-service/src/daemon/manifest.ts` 等
3. **DaemonSupervisor 测试冲突**（todo #9）：版本 pin/gate/empty-fast-path → `DaemonSupervisor.ts` + 集成测试
4. **Bot 审批链路**（核心）：journal 仲裁、幂等去重、409 冲突、审批取证 → `yanhuo-remote-v2/internal/control/` + `packages/chat-runtime/`
5. **fileDocumentStore 系列**（todo #2）：重命名路径联动、自动保存、共享文档 → `apps/desktop/.../fileDocumentStore/`
6. **终端与 ConPTY**（todo #1/#5）：Windows 终端集成、telemetry oracle、Ctrl+C/EOF/多行/权限提示/流式取消/零孤儿 → `packages/host-service/` + desktop 终端组件
7. **环境切换与自动恢复**（P0-4）：双向切换自动恢复工作区、跨机器泄漏为零 → `apps/desktop` 路由/环境切换
8. **离线保护**（P1-3）：离线 UI、写拒绝、Bot 拒绝、恢复同会话 → desktop + controld + host
9. **Windows 路径规范化**：`repoAt` junction/symlink 根路径 → host-service git 模块
10. **验收工具链**：rc-packaged-e2e.mjs 加固（文件打开重试、审批取证常驻、oracle 修正）→ `tools/level4-desktop/`

---

## 5. 未提交状态的影响

- 由于未提交，**上述 diff 是唯一的变更记录**。如需审计具体代码变更，直接在工作区 `git diff`。
- `.cache/` 构建产物、测试日志、证据文件多为未跟踪文件，不进入 diff 统计但已落盘。
- 若用户授权提交，建议按第 4 节主题分组提交，而非单一巨型 commit。

---

# 附录：release-b 轮变更（2026-12-21/22）

release-b 在 release-a 工作区基础上继续修改，仍未提交。本轮主题：

## A. 生产代码修复（按主题）

1. **38 项 Windows 测试失败修复**（六个并行子代理 + 主集成）：
   - `packages/host-service/src/utils/path-identity.ts`（新）：大小写不敏感/8.3 短名/junction 路径判等
   - `packages/host-service/src/trpc/router/projects`：project-import、删除可见性、worktree 分支列举路径判等接入
   - `packages/host-service/src/terminal`：ConPTY pid 异步绑定竞态修复（进程树清理失效的严重缺陷）、环境变量剥离、集成测试 oracle 修正
   - `packages/host-service/src/trpc/router/git`：git-status Windows 路径规范化
   - `apps/desktop` workspace 集成：PR 检出链路并行化（spawn 成本 105ms 机器上的决定性优化）、fast-import 测试基建
2. **Bot 审批竞态**（`packages/chat-runtime`）：ACP 适配器审批结果记忆+重复 raise 合并（覆盖竞态消除）；`yanhuo-remote-v2/internal/control`：/cancel 回复措辞、假 host 仲裁保真度收紧、100 轮压测基建
3. **CLI 长期驻留**：awaiting_input 状态 TTL 收割（idleSessionReaper）+ dispose 路径验证
4. **云端离线后端级拒绝**（`apps/relay-node`）：tRPC 错误整形 SERVICE_UNAVAILABLE、WS 升级前拒绝（close 4410）、帧回显缺陷修复
5. **冷启动关键路径重构**（`packages/workspace-client` remote-ide-connector）：probe/inspection/endpoint/bridge+tunnel 并行化、复用路径跳过反向探测（省 4.3-9.7s）、ssh 重连退避 1000/5000→300/1500ms
6. **Git 安全四点闭环**：`createUserSimpleGit` 拒绝空 baseDir、`readGitToplevel` 空根守卫、双 preload GIT_CEILING_DIRECTORIES 天花板、GIT_CONFIG 清洗
7. **pty-daemon 0.3.9→0.3.10 版本升级**：e2e 验收暴露同版本内容漂移导致升级链断裂（守护永远收不到本轮修复），按仓库版本纪律升级——验收流程真实捕获问题的实证

## B. 测试基建增强（非削弱）

- runner 拖尾观察窗（oracle 结束后进程泄漏监测盲区消除）+ 快速连续切换乱序压力场景
- 离线拒绝套件（16 项）、云 Bot 离线套件（3 项）、connector 单元套件（36 项）
- host-service 测试 preload 全局 GIT_CEILING 天花板（使任何误落 cwd 的 git 命令响亮失败而非腐蚀真实仓库）

## C. 本轮新增未跟踪关键文件

- `docs/yanhuo-windows-compatibility-final.md/.json`、`yanhuo-git-safety-audit.md`、`yanhuo-release-b-final.md/.json`、`rc-b-final-evidence/**`
- `packages/host-service/src/utils/path-identity.ts` 及测试
- 各主题回归测试文件（审批压测、收割器、离线、connector、快速切换等）

## D. b2/b3 验收迭代期变更（2026-12-22 凌晨，审计闭环驱动）

1. **controld 幂等去重回复措辞归入 canonical 词汇**（`yanhuo-remote-v2/internal/control/bot_inbound_commands.go`+对应 Go 测试）——b2 e2e 验收捕获的 API 契约失配修复
2. **project-import.test.ts 固件最内层空 revparse 断言**（审计 S5 闭环，18/18 复验）
3. **e2e runner harness 三处加固**（`tools/level4-desktop/rc-packaged-e2e.mjs`，非产品代码）：快速切换菜单检测 2500ms 窗口化重试（独立审计确认未放松断言）、阶段 FAIL 时进程退出码非零门禁、`postCorrectEmpty` 记录——harness 与产品仓库物理分离，变更不影响产品源码
4. **分析器 v2 修复**（`tools/extract-bun-failures.py`，审计 S3 闭环）：recap 区测试名去重（消除重复计数+错误文件归属）、skip/pass 唯一计数与物理行分离——b1-2x 复算结论不变（FIXED=38/STILL=0/NEW=1→终源码轮 NEW=0）
5. **源码冻结清单**（审计 S1 闭环）：`rc-b-final-evidence/source-freeze-paradev-build.json`（19566 文件）、`source-freeze-yanhuo-remote-v2.json`（490）、`source-freeze-tools-harness.json`（21961）、`source-freeze-gitmeta.json`（双仓库 HEAD+porcelain 计数）——文件级 sha256 内容清单，使命边界内（不提交 git）的最强可复现性证据
