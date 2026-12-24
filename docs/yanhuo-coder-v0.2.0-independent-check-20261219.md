# Yanhuo Coder 0.2.0 独立验收

2026-12-19 14:02（北京时间）｜Windows x64

**结论：本机独立 CLI 可作为可选 Beta 继续试用，保留内置引擎默认值。桌面接管远程 CLI 仍待验收。** 本轮没有连接 Linux、调用付费模型、安装或替换桌面客户端。云端同事正在进行的测试单独计入。

## 本轮独立复跑

| 检查 | 实测结果 |
| --- | --- |
| 版本与构建 | EXE 输出 yanhuo 0.2.0。重算 Windows x64、Linux x64、Linux arm64 三份清单的源码、二进制和 bundle 哈希，全部匹配。源码指纹为 `358012f1a5e4f359916937ee2dac46a565ff1967a88607c03c577fb1651f516a`。只核验了 Linux 文件 |
| CLI 类型与回归 | `bun run typecheck` 通过。设 `YANHUO_REQUIRE_REAL_ACP_CLIENT=1`，分别用 TERM=dumb 与 xterm-256color 执行 `bun test --timeout 30000`，各 405 通过、0 失败、28 文件、3698 次断言。项目报告写 3700，复跑计数相差 2，未发现缺失用例 |
| 上轮三个阻断项 | 回归覆盖 ACP v2 异步终态关联、CLI 与 ACP 的模型和供应商一致性、临时子目录隔离与结果内容校验。包含真实 Paradev AcpAdapter 对开发入口和 EXE 的测试。推理来自模拟服务 |
| Windows 打包版 | 复制 EXE 到独立目录运行 ConPTY，6/6 通过，8.49 秒。中文输入、EOF、多行、审批、流式回复、长命令取消均通过。审批取消无误写，命令取消无残留子进程 |
| 编程与上下文 | 打包版 mock A–G 全部执行通过，38 次工具调用，31 次模拟模型请求，意外文件变更为 0。G 已实际执行。独立运行 context-stress.ts 的 100 轮测试，117 次断言通过。尚未衡量真实模型自主编程能力 |
| 桌面相关 | 设置卡片 5/5。Host 的 yanhuoCoderEngine、acpLaunch、agents 三个测试文件首次沙箱内 101 通过，1 条超时用例清理临时目录报 EBUSY。沙箱外复跑 102/102，通过后未见相关残留进程。未实测打包 Electron 点击链路 |

## 发布前需要处理

1. **云端目标选择。** `AgentDetail.tsx:289` 没给 `YanhuoCoderEngineCard` 指定 Host。卡片取 LocalHostServiceContext，LocalHostServiceProvider.tsx:262 与 host-service-coordinator.ts:614 返回本机服务。当前设置入口可配置本机，尚无证据显示切换工作区后它能管理远端。应让读取、探测、保存和启动指向同一目标机器，展示机器名，远端失联时停止并提示。用两台机器不同路径验证切换前后配置互不覆盖。
2. **旧会话归属。** 用本次 EXE 生成的真实 `yc-…` ID 调用 `resolveYanhuoCoderSessionEngineOwner`，在无映射时，原目录可见返回 cli，换到空目录返回 builtin。见 `packages/host-service/src/chat-v3/yanhuoCoderEngine.ts:1293–1345` 与 `acpLaunch.ts:59–67`。正常有映射或文件时未观察到误判。建议随会话持久化机器和引擎，在证据不足时提示找回原目录，覆盖映射淘汰、迁移、目录不可用。只复现了路由判定，未观察到历史数据损坏。
3. **探测副作用与诊断。** 无供应商时 doctor 通过，ACP initialize 已返回 v2，但 session/new 因缺少 provider 失败。注入一路本机模拟 provider 后探测成功，返回 1 个模型。对隔离目录连续成功探测两次，`yanhuo sessions list --json` 显示 2 条会话。Host 默认用临时目录作为 cwd，影响该目录的历史。建议用不持久化的探测会话，分别展示协议连接、模型配置及建会话结果，增加重复探测后历史数量不变的测试。
4. **Linux 结果判读。** 本次读取的 `yanhuo-coder/scripts/linux-acceptance.sh:144–231` 在没有 Python 时仍可跳过关键步骤并输出 PASS。步骤 7 的说明写了 cancel，实际等待 end_turn 后关闭 stdin，再启动恢复。未发送 session/cancel，也没有验证中途断线、审批确实发生或命令输出中的主机和路径。应逐项标注通过、未测或失败，并补实际取消、子进程退出、重连续聊和远端路径证据。如果同事另跑了专项测试，按其独立记录核验。

## 云端验收所需证据

记录实际架构、二进制 SHA-256、桌面选中的机器、远端进程及工作目录。用桌面发起一次带随机标记的远端写入并在远端独立读回，确认本地同名文件未变。再覆盖审批拒绝、运行中取消、断线恢复与切回本机。若验收范围包含 Bot，另从 Bot 发起并核对相同目标机器。单机 Linux 脚本通过只能证明其实际执行的子项。

验收使用的临时副本已清理。未更改业务代码，未提交或推送。
