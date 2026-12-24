# Yanhuo Remote 2.0.12 候选版独立复验

2026-12-20 23:42（北京时间）｜**暂缓更新正式桌面。** 当前能确认打包版可打开云端工作区并真实写入 Linux。最新一轮打包版测试于 15:59:26 在独立终端步骤报错退出，桌面和 Bot 接管同一条运行中任务仍缺打包版证据。

## 从哪里继续

查看[本轮运行记录](./rc-phase4-evidence/rc-phase4-e2e-report.json)和[失败截图 07](./rc-phase4-evidence/screenshots/07-cloud-independent-terminal.png)。运行编号为 `66525529`。截图 01–06 和记录支持打包版启动、打开本机与云端工作区、远端编辑及 Git 状态。第 07 张截图中“终端”标签未选中，前台是旧聊天的 Claude 登录提示。测试未取得 Linux 命令回执，最终状态为 FAIL。本轮没有重新启动 Electron 或改动远端现场。

| 事项 | 复验结果与边界 |
|---|---|
| 主目录 Bot 接管 | 已合入主工作区文件。控制端本地测试 152 项通过，含 18 项 Level 5，覆盖会话 ID 变更、拒绝歧义和串工作区、频道及私信、重启恢复、审批去重。7 项受环境开关控制的用例跳过，另显式排除真实 Linux 写入用例。未提交 |
| Host、ACP、桌面 | 6 个 Host 测试文件 121 项、ACP 224 项、9 个桌面测试文件 79 项、切换及文件树 4 项、workspace-client 11 项通过。加控制端共 591 项通过。workspace-client、host-service、chat-runtime、desktop 四个 typecheck 通过 |
| CLI 0.2.0 | Windows x64、Linux x64、Linux arm64 候选清单的源码指纹、可执行文件和 bundle 哈希均匹配。本轮未重跑 CLI 全套，见[中午复验](./yanhuo-remote-independent-acceptance-20261220.md)。arm64 缺真机结果 |
| 打包 | 14:37 生成独立测试版，目录为 `paradev-build/apps/desktop/.cache/yanhuo-electron-rc-20261220`。SHA256SUMS.txt 共 6,699 条，逐文件复算 0 差异。解包版 app.asar 148,220,000 字节，配套 controld.exe，两者哈希与运行记录一致，无 resources/app。remote-host 通过 --repo 校验。安装器 SHA-256 为 `57acc171a9906babbc5f1d205e989f13287d53695557b268e36f1c6ebb74fca4`，未安装实测 |
| 在用桌面 | 正式安装目录 app.asar、controld.exe、Host 哈希都与候选版不同，旧 Host 缺 runtime-manifest.json。保留原安装 |
| 云端实物 | 只读 SSH 复核两套 Linux x64 目录的 CLI 均为 6b6aa917…，Host 均为 24e9a670…。打包版连接的 Host PID 1253123 仍在。rc-cloud-ws-b/shared.txt 含本轮唯一标记，SHA-256 为 `4853a6dd14d88a1e6534b5e43e5f8e2cb7e139be1fc89e49e3c5adab06103089`，与记录完全相同，Git 显示工作区已修改 |
| 同机不同实例 | [Bot 的 A–F 六场景](./yanhuo-level5-main-managed-linux-evidence.json)在 managed-test 实例通过，桌面侧由协议客户端模拟。打包版使用 .yanhuo-ide，machineId 与 workspaceId 均不同。两个报告无法证明两端共同操作同一轮任务。managed-test 的 Host PID 1233968 下有 14 个存活超过 8 小时的 yanhuo 进程，其中 11 个在 Level 5 测试目录。是否应释放需比对会话生命周期，本轮未终止任何进程 |
| 性能与稳定性 | [性能记录](./yanhuo-workspace-performance.md)中 150 ms 模拟延迟的双 Host 交互中位数约 369 / 358 ms。[Linux 稳定性记录](./yanhuo-linux-runtime-stability.md)含 PTY 8 项通过。真实 Linux 打包版双向各 10 次切换、断线拒绝回退均未跑到。外部消息平台和付费模型未测 |

## 可交给下一位 agent 的任务

从主工作区继续，先保留当前失败记录，后续按 runId 分目录保存证据。遵守仓库 AGENTS.md。使用隔离配置和打包版 win-unpacked，保留用户安装与其他人进程。不要提交、推送或把手机网页版装进桌面。用 mock 模型，不向真实平台发消息。

1. 先修复 [rc-packaged-e2e.mjs](../tools/level4-desktop/rc-packaged-e2e.mjs) 第 939–1009 行附近的定位与诊断。主动选中云端工作区的终端标签，只在可见活动面板中选择 xterm，确认焦点和 PTY ready 后再输入。当前脚本全局查询第一个 xterm，轮询时吞掉 SSH 异常。分别记录焦点、终端回显、SSH 读取退出码和脱敏错误。核实 Linux、工作目录、中文和本轮标记。若焦点正确仍失败，再追 Host 和 PTY。旧聊天的登录提示不足以判定认证是根因。
2. 从干净聊天明确选中 Yanhuo Coder，确认 yanhuo-coder-acp 与候选 CLI，记录具体 Host、工作区、chatSessionId、harnessSessionId、turnId。跑通桌面发起、Bot 审批、桌面完全退出后远端计数增长、重开时仍在运行、Bot 取消后停止、续聊历史双端可见。将第 1430–1466 行的 UI 历史、错误机器拒绝等字段改为强制断言，补错误工作区拒绝。不得用协议客户端代替打包版窗口。
3. 第 831 行会额外打开目标工作区，辅助函数还可强制写路由。另测仅靠环境菜单自动回到目标机器上次工作区。双向各 10 次，记录从目标菜单点击到可操作的原始值、P50、P95。第 1484–1505 行先等错误标记消失再计泄漏，当前计数会漏掉瞬态串数据。改为对切换过程连续观测并关联当前目标。离线测试要确认目标确实切换、出现明确离线态且操作被拒绝。
4. 比对 managed-test 长驻进程和有效会话，只处理可证明属于本次测试且已经结束的资源。若改了产品代码，重打包并重新绑定哈希和验收记录。按通过、失败、未测分别交付结果。

复验起点为外层 HEAD `8ddb284`、桌面仓库 HEAD `45352c09e`。新增本文前 git status --short 各有 87、300 条，含未跟踪目录和既有工作，不代表本轮文件数。没有执行提交、推送、安装或部署。
