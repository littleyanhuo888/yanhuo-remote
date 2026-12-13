# 烟火 Remote 桌面版的 Islo

## 选择模型

在本机工作区打开新聊天，选择 Islo，在第一条消息发出前选择模型。列表中同时显示运行环境和模型名。例如，`Codex · openai/gpt-6.2-astra` 和 `Claude Code · anthropic/claude-opus-5.5` 使用不同的云端运行环境。模型列表来自 Islo 账号的推理目录，显示已启用且支持相应接口的 GPT 和 Claude 模型。能否实际运行还取决于当前 Factory 和账号权限。

首次发消息时 Islo 创建远端对话并绑定运行环境和模型。换模型请新建聊天。恢复旧对话会读取原来的绑定。选择只影响本次聊天，默认设置仍取自用户目录下的 `.yanhuo-remote/islo/config.json`。网络无法获取目录时只显示配置中的默认模型。

## 查看用量

进入「设置 → 智能体命令 → Islo」，点刷新可重新查询。

- 剩余金额来自 Islo 的预付余额接口。即使余额为零，账号也可能有其他可用权益。
- 本设备统计取自当前 Factory 在本机留下的会话映射，包含共用该目录的 V2 会话。会话数只包含已创建远程对话的记录。消息数按本机发送轮次统计，不含助手回复。这些计数不能用来核对账单。
- 只有全部计入的会话都有完整的输入和输出 Token 数，才显示合计。旧会话缺少数据，或服务端返回空值时，界面显示尚未报告。

## 文件边界

桌面版将文本发送到 Islo 的云端环境。它不会自动同步当前目录，不能直接读写 Windows 工作区。需要本地编辑时，可使用具有本地文件权限的其他智能体，或在本地审阅并应用云端生成的补丁。

## 验证

从 `paradev-build/packages/host-service` 运行 `bun scripts/smoke-islo-desktop.ts <适配器绝对路径> --live <模型编号>`。模型编号例如 `claude:anthropic/claude-opus-5.5`。这会用已登录账号发送两条短消息，产生真实的云端用量。测试会检查模型选择、第一轮回复、重启后恢复会话及第二轮上下文。适配器位于已安装桌面端的 `resources/resources/bin/islo-acp.exe`。

官方接口见 [推理模型目录](https://docs.islo.dev/api-reference/inference/list-inference-models)、[创建云端会话](https://docs.islo.dev/api-reference/agents/start-tenant-agent-conversation) 和 [预付余额](https://docs.islo.dev/api-reference/credits/get-credit-balance)。
