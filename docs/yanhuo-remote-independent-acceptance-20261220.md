# Yanhuo Remote 全项独立复验

2026-12-20 12:25（北京时间）。**可以继续开发版试用，不建议直接更新正式桌面。** 主工作区、独立工作树、Electron 开发版、解包测试版和正式安装版的交付状态不同。

## 本轮结论

| 范围 | 判定 | 实际证据 |
| --- | --- | --- |
| Level 1–2 Linux x64 CLI 和 ACP | 通过 | 三个平台候选文件与源码、二进制及 bundle 清单相符。通过 SSH 核对到桌面专用 CLI 哈希为 6b6aa917…，两个实际进程分别在项目目录和其独立 worktree 中运行。arm64 只做了文件校验 |
| Level 3 Linux Host、Git、文件、命令和独立终端 | 通过，有环境缺口 | 核对 [46 项 Host 报告](./yanhuo-linux-level3-report-20261219.json)、[8 项 PTY](./yanhuo-linux-pty-report-20261219.json)、[8 项清理安全自测](./yanhuo-linux-preflight-selftest-20261219.json)，均无失败。远端两套 Host 的哈希均为 24e9a670…。共享测试目录缺 CLI，见下文 |
| Level 4 Electron 开发版跨机 | 核心链路通过，完整接管仍需补测 | [25 项记录](./yanhuo-level4-desktop-real.json) 全标 PASS，附 88 张截图、53 条远端读回记录。已核对实际进程、文件和重连记录。第 25 项走真实渲染器传输 API。两个云端工作区在同一台 Linux 上，未证明两台独立云机。未复跑本轮全套 UI |
| Level 5 Bot | 部分通过，主目录未集成 | [六个场景](./yanhuo-level5-bot-takeover-evidence-20261219.json) 记录 A–F 通过，使用真实 Go 控制后端、测试转发桥和 Linux Host，桌面由第二个协议客户端代替。真实消息平台和真实 Electron 互相接管同一会话尚未验证 |
| 正式更新 | 暂缓 | 当前正式安装与 release/latest 仍为旧版。新解包测试版构建早于关键桌面修复，未验证最终发布候选 |

## 本轮独立执行

- Windows CLI 全量 406/406，候选 EXE ConPTY 6/6，Host 121/121，ACP Adapter 224/224，桌面 8 个套件 74/74，另跑资源复制与相关夹具 5 个文件 18/18。存在交叉覆盖，不合计。
- Host Service、Chat Runtime、Desktop、CLI 四个 typecheck 均返回 0。原来 5 个夹具类型错误未再出现。国际化在临时副本提取、品牌处理、严格编译，18 种语言各 8290 条，0 缺失，提取结果与现有 PO 一致，编译 ID 校验通过 557 次文件构建。
- 两份 Go internal/control 测试均通过，未运行可选真实 SSH 用例。主目录筛选 TestLevel5 返回退出码 0 和 **no tests to run**。子工作树非真实通道的 Level 5 测试通过。没有向外部消息平台发送消息。
- Linux 运行包压缩文件、SHA256SUMS 及所列 149 个文件逐项匹配。解包版 EXE 和 app.asar 与报告匹配。桌面 dist 和隔离版 remote-host 通过 --repo 对照。Linux 独立包使用自己的 stage-manifest 和 SHA256SUMS，没有桌面专用 runtime-manifest，按其自身格式验收。
- 只读 SSH 核对两个测试 Host 和两个桌面 CLI。未重启、清理或改写远端。当前未使用真实供应商推理。

## 发布前阻断项

1. **先整合代码。** Bot 的 6 个修改文件及 4 个新增文件仍在 `.worktrees/t-ab7166d4/yanhuo-remote-v2/internal/control`。对已跟踪修改只做 git apply --check，agents.go、host_workspace_runtime.go、hostagent_client.go 三处不能直接应用。应逐项合并并保留主目录中已有修改，不能整目录覆盖。Level 4 自动化工具也只在 `.worktrees/t-e8eb8439/tools/level4-desktop`，归档前先移除机器专属配置与凭据。
2. **重建最终候选。** 旧正式安装与 release/latest 的 Host 均为 1f667f6f…，缺运行时清单。新测试版 Host 为 24e9a670…，但 app.asar 创建于 12 月 19 日 21:37:59，hostLiveQuery.ts 可达性修复于 22:45:30。需在最终 win-unpacked 中验证新建工作区和跨机操作，同时核验实际搭载的 controld 来自合入后的 Go 源码。
3. **核实运行中接管。** 远端日志显示关闭桌面前后 15:56:40、15:57:04、15:57:19 UTC 仍有同一 sleep PID 1154000，证明断开后继续。第一次重启时测试启动器重置凭据导致 Host 被替换。保留凭据后复用 Host、恢复审批及历史，但 [截图 71](./level4-desktop-evidence/screenshots/71-relaunch-takeover-running.png) 显示 120 秒超时结果，不能证明重启后正在执行的原命令仍可控制。chat-db-rows 还显示同一 CLI ID yc-93dd1879832f77ed 先后关联两个桌面 chat ID，旧行已关闭，应验证 Bot 对旧绑定的重新定位。没有证据表明 CLI 历史丢失。
4. **修复共享测试环境。** 只读确认共享路径 /tmp/yanhuo-level3-linux/bin/yanhuo 缺失，共享 Host 仍在。桌面专用 ~/.yanhuo-ide/bin/yanhuo 正常。两者不可混为同一环境。删除原因尚未确认。正式复测应选定一个稳定受管的测试部署，明确 Host、工作区、CLI 实际路径，避免不同测试共享清理范围。
5. **补最后一段实测。** 选定同一个 Linux Host，使用最终打包 IDE 和隔离 Bot 验证双向接管。让任务在明确超时内持续写入计数。关闭再重开桌面后确认仍在运行、能取消，核验进程、历史随机值和待审批一致。再做两台独立 Linux 机器的隔离与离线不回退。真实消息平台仅在有授权测试通道时验证。

## 其他记录

工作区切换原始指标为云端到本地 6556 ms、本地到云端 6268 ms，首次部署 99386 ms。建议保留这些基线。交付中的非零读回包括两次预期文件不存在及一次进程查询管道错误，本次用直接 SSH 进程检查补充核对。

本轮没有合并工作树、修改业务逻辑、替换客户端或提交 Git。类型检查执行了项目自带的生成步骤，临时翻译目录已清理。当前复验结论以源码、实际产物、测试结果和现存日志各自的覆盖范围为准。
