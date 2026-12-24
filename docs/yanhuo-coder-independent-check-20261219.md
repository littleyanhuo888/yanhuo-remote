# Yanhuo Coder 第二轮独立验收

2026-12-19，Windows x64，Bun 1.4.3。建议继续隔离联调，暂缓发布 0.2.0 和替换桌面默认入口。相对路径均以 yanhuo-coder 为起点。

## 测试范围

复制现有 Windows EXE 到独立目录，文件 SHA-256 为 `8399CCF8F5AF9B1BFBC127A446FADF26AE4AACC142034A2AF78CBE7D7ACDE019`，与 dist/build-manifest.json 一致。源代码指纹为 `7a1feac5fc1866b8b2ecce61f39c164732f0c9c7f37b861f47e0a04e740728a9`。EXE、package.json 和 ACP 入口均仍为 0.1.0。

| 核验 | 结果 |
|---|---|
| bun run typecheck | 两次通过 |
| bun test --timeout 30000 | TERM=dumb 时 318 通过、3 失败。TERM=xterm-256color 时 321 通过、0 失败 |
| tests/unit/render.test.ts | 单独对照两种 TERM，各自开启及关闭 NO_COLOR。dumb 两次均 66/69，xterm-256color 两次均 69/69 |
| 隔离 EXE 与真实桌面 AcpAdapter | 8 项通过、60 条断言。临时副本将 cli.test.ts、acp-real-client.test.ts 的启动命令替换为复制出的 EXE，后者使用 acp 参数。模型使用本地模拟服务。覆盖审批、真实文件写入、按消息分叉和跨进程恢复 |
| Windows 伪终端 | 输入中文半行后 Ctrl+C，终端回到提示符。/status 显示 idle 和 0 条消息。空闲再次 Ctrl+C 直接退出，退出码 0。系统两个 Python 环境均缺 winpty，未跑完六场景脚本 |
| 独立上下文压力测试 | bun test ./tests/stress/context-stress.ts --timeout 60000 通过，100 轮，117 条断言。该文件未按 *.test.ts 命名，需显式运行 |
| EXE 编程基准 | A–F 共 6 项模拟执行通过，29 次工具调用，无非预期文件变更。G 为未实现占位，运行器仍返回成功。不能据此评估模型自主修复能力 |
| 补充中断验证 | 首次 write_file 后阻塞下一次模拟推理，发送 ACP cancel，确认 cancelled。关闭进程，手动修改文件，重启 EXE 并 load 原会话。加载未自动请求模型，继续后 end_turn，人工修改保留。覆盖一次正常取消，未覆盖崩溃、重放、并发和真实任务 G |

不同测试集有重叠，不合计。未使用真实供应商、真实付费推理、正式 Electron UI 或云端 Linux。没有安装或替换客户端。

## P0 先修真实模型验收脚本

1. **ACP v2 完成条件错误。** scripts/real-model-acceptance.ts 第 168–179 行请求协议 2，却检查 prompt.stopReason。apps/acp/src/server.ts 第 517–556 行返回 messageId，完成和错误从事件流送达。脚本会提前判失败并关闭客户端。应等待本次提交对应的终态、校验实际答复，区分超时、取消和错误，防止匹配创建会话时的 idle。
2. **两条入口模型不一致。** 脚本的 CLI 参数包含 --model 和预算，ACP 新建会话未应用相同选择。用纯回环模拟服务配置默认模型 m、指定模型 selected，原脚本在 ACP 检查处失败。仅把临时副本改为等待 v2 完成事件后，报告成功，但服务记录的前四次请求为 selected，最后一次 ACP 请求为 m。应显式指定并核验供应商和模型，统一预算，无法确认时停止。不能只靠新的进程参数，需核对 ACP 会话实际选择。
3. **可能覆盖现有文件并误判成功。** 第 85–100 行直接写入指定 cwd 下的 input.txt，实测预置内容被覆盖。CLI 采用 bypassPermissions，ACP 客户端配置 allow_once。应始终创建独占临时子目录，只允许读写指定测试文件，拒绝其他工具。第 131–155 行只校验非空文件和结束状态。在上面的临时副本中，模型写入无关内容且恢复后也答非所问，报告仍通过。改用随机输入和独立内容校验，并验证恢复后能回答仅上轮提供的信息。

以上缺陷在仅有本机模拟供应商的隔离环境下复现。原始项目脚本未改动。修复后先对两个不同默认值的模拟模型做正反例，再安排真实推理。

## P1 发布前补齐

- tests/unit/render.test.ts 第 363、493、678 行附近的富文本测试应显式设置字符能力，另保留 TERM=dumb 降级断言，不能简单删除条件或强制所有终端输出 Unicode。
- 把 100 轮压力测试、复制后 EXE 接真实 AcpAdapter 的组合和任务 G 纳入正式验收。跳过必测项时不应只显示成功率 100%。
- 统一版本来源，重新生成各平台产物、指纹与验收报告。docs/acceptance.md 仍引用早先 315 项测试及旧指纹。补齐 test:context、test:recovery、test:permissions、test:subagents 或提供等价入口。
- 核对交互功能。/model 当前支持数字和搜索，尚需验收方向键、Esc 和中文输入法。/diff 尚无命令分支。
- 真实模型编程任务、第三方 MCP、Linux 可执行文件、远程 Host 和实际桌面界面单独验收。真实调用前需确认额度和授权。
