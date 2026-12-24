# Yanhuo Coder 0.1.0 独立验收

2026-12-18，Windows x64，Bun 1.4.3。结论为部分通过。可进入桌面端可选接入测试，暂缓替换默认入口。

## 测试对象

- 项目为 `yanhuo-coder/`。Windows 文件为 `dist/windows-x64/yanhuo.exe`，SHA-256 为 `C278CA06C2F4D2E16D271EC66E1014B2C9702159D6B0ACFA9948744BB57EB790`。
- CLI、ACP 和 SDK 均使用 `packages/runtime/src/index.ts` 构建的 AgentCore。桌面端当前的 `acpLaunch.ts` 仍按 YANHUO_CODER_ACP_SCRIPT 启动原脚本。
- 本次复制了现有 EXE，未覆盖构建产物。模型端使用本机模拟服务。未访问真实模型、未替换安装版、未部署云端。

## 复跑结果

| 项目 | 结果 | 说明 |
|---|---|---|
| bun run typecheck | 通过 | 退出码 0 |
| bun test | 78/82 | 沙箱内首次运行，4 项失败 |
| bun test --timeout 30000 | 81/82 | 普通 Windows 环境复跑，唯一剩余失败是 ConsolePrompter 的 SIGINT 用例 |
| 复制出的 EXE | 3/3 通过，41 条断言 | 另跑两条 CLI 集成用例及一条现有桌面 ACP 客户端用例，覆盖模拟推理写入、上下文恢复、审批、分叉和恢复。与原套件有重叠 |
| 终端 | 部分通过 | 正常 Windows 终端可启动、执行 /status。输入中文后 Ctrl+C 不能独立退出 |

EXE 复核方法为复制 `tests/integration/cli.test.ts` 和 `tests/integration/acp-real-client.test.ts` 到临时目录，将模拟服务导入指向原测试辅助文件。CLI 子进程使用临时目录的 EXE 和原 CLI 参数，ACP 子进程使用同一 EXE 和单独参数 `acp`。保留现有桌面 AcpAdapter、原断言和临时配置。仓库原始客户端用例直接启动 `apps/acp/src/main.ts`，建议将 EXE 路径也纳入正式回归。

## 已复现的问题

在 `yanhuo-coder/` 下执行

```powershell
bun test tests/unit/cli.test.ts -t "runs SIGINT handlers" --timeout 3000
```

独立用例 3 秒超时，全套中放宽至 30 秒仍超时。交互模式下先用 /status 确认空闲，再输入一段中文，不提交，按 Ctrl+C。程序打印退出提示，超过 5 秒仍未退出，补按 Enter 后以 0 退出。

重点检查 `apps/cli/src/io.ts` 的 handleSigint 和 questionNow。回调已收到 SIGINT，但通过 readline.write 模拟清行和换行未可靠结束当前问题。单独把换行换为 return 键时，模拟输入仍可能返回未提交的正文。

建议显式结束待处理的提问，确保只结算一次，清理 readline 监听和残留输入。回归覆盖空输入、中文半行、等待审批、运行中取消和取消后再提问。不得将未提交的输入当成确认或新任务。

## 替换默认入口前

1. 修复交互取消，重跑源码和新 EXE 两组测试。
2. 在隔离桌面配置中通过真实启动器和 UI 验证模型选择、审批、取消、恢复及旧配置读取。
3. 获得授权后用真实模型验证工具调用和用量，再在目标 Linux Host 验证二进制、工作目录及断线恢复。现有 Linux 文件不能证明运行成功。
