# Yanhuo Coder 独立复验 · 2026-12-19

**Level 3 通过，限 Linux x64 候选版与本地回环模拟模型。Level 4 通过本机双 Host 集成测试，实际桌面跨机未验收。Level 5 尚无真实 Bot 接管证据。** 本轮做了 Windows 复测、独立构建与 Linux 原始记录核对，未重新登录远端。

## 上次三个问题

| 问题 | 复测 |
| --- | --- |
| 跨工作区恢复产生替代会话 | 原工作区重启保留 harnessSessionId、历史和工具记录。换工作区后明确拒绝，同工作区及跨工作区两组会话数增量均为 0 |
| 测试模型污染 | 两次直接执行联调脚本，各有 7 次目标请求、0 次诱饵请求。Linux 原始记录为目标 42 次、诱饵 0 次 |
| CLI 产物选错 | 指定不存在的 EXE 返回 1，不回退。候选 Windows x64、Linux x64 和 arm64 的源码指纹、二进制哈希及 bundle 哈希均与清单匹配。本结论限候选目录和新联调入口 |

首轮 PowerShell 管道看到成功报告但 LASTEXITCODE 为 1。随后直接用 Bun.spawn 捕获两轮进程结果，均为 13 项通过、退出码 0、stderr 为空。未能复现首次异常，未认定根因。

## 复测与证据

- Windows Host 121/121，桌面 74/74，Go 的 TestHostWorkspace、TestResolveBotEnvironment、TestRelayChatV3 专项通过。ACP 初跑缺外部 sleep，223/224。仅为测试进程增加 Git 的 usr/bin 后 224/224。
- Host 类型检查通过。Chat Runtime 的 commandsRecovery.test.ts:504 仍有 1 处错误。Desktop 的 hostLiveQuery.hook.test.tsx:77、useDiffStats.test.tsx:103、useGitStatus.test.tsx:92、StoredChatTranscript.test.tsx:111 仍有 4 处错误。
- [Linux 原始报告](./yanhuo-coder-level3-linux-report-20261219.json) 中 46 个唯一用例均为 PASS。E-POS 前后均为 yc-6fed5f1b5e07e94c，收到历史随机值，磁盘会话总数保持 2。F1-F8 记录断连两秒内计数从 3 到 16，重连时仍在运行，主动取消后无存活子进程。待审批请求也能重连后处理。
- Linux 最小包验证了工具命令，未包含独立终端需要的 pty-daemon 和 node-pty。测试环境已清理。双 Host 的 WebSocket 客户端、Go 专项和模拟 Bot clientId 不能替代 Electron 实际界面及真实 Bot 通道。

## 影响下一轮联调的构建差异

通过 level3-linux-stage.ts 在新建临时目录重建，以下 SHA-256 与 Linux 实测记录逐项一致。

| 文件 | SHA-256 |
| --- | --- |
| host-service.js | 24e9a670e3b7b93edd07cd498234408875e5c9695296d5acb65578d8a656f04e |
| host-worker.js | d22c2bbf3039a51d7fe219551bb8f539243dd3b5aa0b334ee25b7f21cebb4196 |
| Linux x64 yanhuo | 6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961 |

但以下三个现有文件均为 **1f667f6f8d34dbaccf6629419f8188f131e478f070ff80336d9760c8a35ca4ab**，缺少新版中的 yanhuoCoderEngineProbe、yanhuoCoderEngineSet 和 strictResume 等标识。

- paradev-build/packages/host-service/dist/host-service.js
- paradev-build/apps/desktop/dist/resources/remote-host/host-service.js
- %LOCALAPPDATA%/Programs/YanhuoRemote/resources/resources/remote-host/host-service.js

remote-ide-connector.ts:210–254 优先取桌面资源，再读包目录。当前安装版携带的文件不能代表已验收的 Host。未对在线远程进程版本作推断。

另见 level3-linux-stage.ts:83、156 和 level3-linux-preflight.sh:207–209，清理逻辑会递归删除可配置目录，缺少目录归属检查。复验使用全新临时输出路径，未用已有目录做删除测试。建议联调前加入专用目录和归属检查，避免误删。

仅新增验收文档与后续提示词，已清理本轮临时构建。未更新正式安装、提交或推送。
