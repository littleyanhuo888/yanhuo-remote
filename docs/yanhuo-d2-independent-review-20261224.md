# Yanhuo Remote D2 独立验收

2026-12-24 北京时间。**有条件通过。可以作为本机 Windows 小范围试用候选，暂不建议面向所有用户发布。** 本次只核验现有候选，未安装、重部署、推送或提交。打包版 UI 行为依据已保存的原始记录、进程证据和现场文件复核，本次未重新驱动 Electron。

## 独立复跑与原始记录

| 检查 | 结果 |
|---|---|
| 上轮 19 项重点失败 | 当前源码按文件重跑，主进程阻塞 4、扩展补丁 56、argv 28、SSH 添加命令 2、登录切换 10、apiBilling 1，合计 101 项通过，无失败。另跑登录对话框 5、打开聊天方式 29 项通过 |
| 桌面全量 | [标准 bun test 原始日志](./rc-d-final-evidence/run-d1-20261223/desktop-full-windows-d1-final.log)为 9,712 通过、8 跳过、0 失败，923 个文件，退出码 0。该轮在 D2 构建前完成，本次只复跑了上面的专项。历史 77 项含 19 项修复、43 项夹具调整、6 项平台分类、9 项等效替代，详见[回归映射](./yanhuo-release-d-desktop-regression.md) |
| Go 与工作区 | Go control 禁用缓存后 155 项通过，含 20 项 Level 5 和审批并发压力测试，另 7 项受环境开关控制跳过，显式排除写入 Linux 的用例。workspace-client 50 项通过 |
| Git 与 Windows 终端 | 配置清理单测 10 项通过。继承当前进程配置时，终端集成 10 项均报 missing config value GIT_CONFIG_VALUE_0，另 3 项平台跳过。仅在独立进程排除空值占位、由预加载逻辑清理缺失项后，10 项通过、3 项跳过。两次均限制 Git 为本地文件协议。直接调用 Git 和应用的只读仓库查询能通过，未定位到丢值的具体进程，不宜推断正式终端不可用 |
| 套件边界 | Windows Host 全量仍有失败，缺少 D2 同口径零失败记录。[agent-setup 分类](./rc-d-final-evidence/run-d1-20261223/shell-wrappers-windows-classification.json)另有 22 通过、11 失败，涉及旧托管命令和 POSIX 测试环境。不能将桌面套件通过表述为整个项目全绿 |

## 三条实测链路

- Windows [独立 CLI](./rc-d-final-evidence/run-d1-20261223/wlu-cli/wlu-report.json) 和 [内建 ACP](./rc-d-final-evidence/run-d1-20261223/wlu-builtin/wlu-report.json) 各 11/11，各有 37 张截图。两轮首次启动和重开共四组 app.asar、controld 哈希与候选一致。两种引擎的进程身份、允许、拒绝、会话持久化和历史可见记录均通过。未覆盖真实浏览器 OAuth、付费推理或外部消息平台。
- [Linux 与 Bot](./rc-d-final-evidence/run-d1-20261223/linux-e2e/rc-final-e2e-report.json) 14/14。Host 2246352、CLI 2251017、工具进程 2251233 分开取证。工作区、聊天、底层会话和审批及执行中的 turnId 对应。重复审批后工具执行数仍为 1。桌面关闭期间计数 40、47、54、60，重开时 83 且 running。取消后冻结在 114。[计数日志](./rc-d-final-evidence/run-d1-20261223/linux-e2e/remote-counter-final.log)逐行核对共 114 条，连续且工具 PID 一致。双方续聊历史均可见。
- SSH 现场核对 Linux 七项运行文件哈希均匹配，编辑和重连写入标记各一处。系统启动时间晚于验收运行，旧 PID 已消失，复查时未看到原 Host 进程。可确认产物仍在，机器重启后的首次连接和任务恢复尚未独立验证。桌面退出后任务继续运行与云机重启后恢复是两个不同场景。

## 性能边界

按原始样本重算，热切换本地到云端文件可操作中位数约 0.68 秒，反向约 0.53 秒，各 10 次。本地到云端最大 3.95 秒。另有 4 次快速交替点击，未记录串机。重启桌面后首次云端文件访问记录 18.11 秒，未达到 5 秒目标。

20 次热切换的 terminalUsableSinceClickMs 全为 null，云端切回本地 10 次的 agentUsableSinceClickMs 也全为 null。探针窗口内未见相应界面。下次应先在两侧各保留一个打开的终端和聊天下的输入框，再验证恢复、实际输入和机器归属。不能将空值判定为恢复成功或功能故障。

## 本机更新条件

- 逐文件比对冻结清单，桌面仓库 16,573/16,573 一致，外层仓库 669/670 一致。唯一变化为冷启动测试脚本 `tools/perf-switch/coldstart-isolated-sshd.mjs`，与[冻结后变更记录](./rc-d-final-evidence/run-d1-20261223/independent-audit/post-final-source-freeze-delta.json)相符，未发现清单覆盖的生产文件变化。
- [D2 候选目录](../paradev-build/apps/desktop/.cache/yanhuo-electron-rc-d2-20261223/) 中 SHA256SUMS 共 6,699 条，独立复算零差异。app.asar 为 148,307,025 字节，未发现 resources/app。安装器 SHA-256 为 `0523b44b7ecbf5bb29d349db1a1a064a2ca501b029aeb7045427bbd4ac351803`。
- 控制端和 CLI 源码指纹匹配，独立 CLI 复用 12 月 19 日构建。云端 runner 三份脚本与归档哈希一致。原版安装脚本使用的 check-remote-host-runtime.ts --release … --repo --linux 检查返回 0。候选 resources 外的 71 个文件与本机相同，另有 debug.log 差异。正式安装 app.asar 仍为旧版。未执行安装与回退演练。
- 本轮新增报告前外层和桌面库 HEAD 分别为 8ddb284 与 9de33c96e，状态条数保持 136 与 551。桌面库处于 detached HEAD。建议先保存可恢复的源码和数据基线，再按仓库规定使用 [原版安装脚本](../yanhuo-remote-v2/scripts/install-original-ui-localmode.ps1) 指定 D2 的 win-unpacked。不要直接运行安装器覆盖当前安装。
