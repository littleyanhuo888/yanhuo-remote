# 给实施 Agent 的任务：在烟火 Remote V2 里接入 Islo 聊天

请在当前仓库直接完成开发、构建、真实联调和交付。目标是让我打开 `yanhuo-remote-v2` 手机端或浏览器，像使用 Codex、Claude 一样，在「新会话」选 Islo，发中文消息、收到真实回答、接着追问、停止当前回复，重启本机服务后还能继续同一段 Islo 对话。对应的产品入口是 [Islo Agent](https://app.islo.dev/factories/agent)。禁止用网页套壳、模拟回复、本机其他模型或随便启动一个工作流来代替。

## 工作范围

- 先读根目录 `AGENTS.md`，记录 `git status --short`。当前已有大量未提交改动和未跟踪文件，在现有代码上增量开发，保留他人改动。不要 commit、push、清理工作区或重置文件。
- 业务代码、测试和使用说明放在 `yanhuo-remote-v2/`。本任务不安装或替换桌面 IDE，不改 `paradev-build`，不写入 `%LOCALAPPDATA%\Programs\YanhuoRemote`，不运行桌面打包安装脚本。测试用隔离端口和临时配置目录，不动用户正在用的服务、配对和数据库。
- Windows 下使用 `/c/Go/bin/go.exe`，PowerShell 对应 `& 'C:\Go\bin\go.exe'`。先核对当前代码和基线，文档里的旧进度可能落后。

## 已核对的 Islo 入口

Windows x64 官方 CLI 0.95.0 的命令帮助已实测。`islo acp`、`islo --acp`、`islo chat`、`islo agent chat` 均不识别。`islo api` 能使用 CLI 登录态调用控制面。先检查实际版本、`islo api --help`、`islo schema api`、`islo status` 和 `islo factory list -o json`。如需人工 OAuth，请明确提醒我在本机完成 `islo login`，不要索取或导出令牌，继续完成其余可做的开发和测试。

同一工作区可复用根目录下 `.tmp-test\islo-probe-41c055e5\islo.exe`。它是临时测试副本，未安装，未改 PATH。运行前可核对 exe 的 SHA-256 为 `AD50B5FB86B0DD2A4B6A3B4D686C6ABD8C8C88C02AA168410478E63EA2B22129`。若不存在，使用 [官方 Windows x64 包](https://releases.islo.dev/v0.95.0/islo-0.95.0-x86_64-pc-windows-msvc.zip) 并核对 [官方校验值](https://releases.islo.dev/v0.95.0/islo-0.95.0-x86_64-pc-windows-msvc.zip.sha256)。不要把临时路径写入产品。支持 Windows 官方默认路径 `%LOCALAPPDATA%\Programs\islo\bin\islo.exe`、PATH 和显式配置。

以 [当前公开 OpenAPI](https://api.islo.dev/openapi.json)、`islo api /openapi.json` 和账号实测为准。按以下顺序验证 [新建对话](https://docs.islo.dev/api-reference/agents/start-tenant-agent-conversation) 与 [读取对话](https://docs.islo.dev/api-reference/factories/get-scoped-factory-line-run-conversation)。已核对公开规范，尚未用真实账号发消息。

| 操作 | 控制面路径 | 需要验证的行为 |
| --- | --- | --- |
| 首轮 | `POST /factories/{factory}/agent-chats` | 用实际可用的 `harness`、`model` 和首条 `message` 创建，保存返回的 `line_run_id`。创建用 UUID 格式的 `idempotency_key`。 |
| 回读 | `GET /factories/{factory_id}/line-runs/{run_id}/conversation` | 按本轮消息边界追踪新增的 `items`，检查 `manager_message` 的 `status`、`display_text`、`user_error` 以及 `composer.state`、`manager_running`。不能把首个旧回答或用户回显当成本轮输出。 |
| 追问 | `POST /factories/{factory_id}/line-runs/{run_id}/messages` | 保持同一个 run，正文用 `text`，为每条逻辑消息分配稳定的 `idempotency_key`。收到 202 仅表示受理，继续回读到本轮真实结束。 |
| 停止 | `POST /factories/{factory_id}/line-runs/{run_id}/manager-turn/stop` | 只停止当前回复，回读确认，再验证能继续追问。普通 `line-run stop` 会停放整条工作流，语义不同。 |

旧资料里的 `/agents/{name}/chats` 未出现在本次查询的控制面规范中。不要假定网址末尾的 `agent` 是 factory ID。确定实际租户可用的 factory、harness 和 model，提供持久、可修改的选择或配置以及简明说明。不要擅自更改全局默认、订阅或部署工作流。明确 Islo 的代码执行环境是远端，不能暗示它天然能读写本机 cwd。

## 接入现有 ACP

1. 从 `internal/supervisor/scan.go` 的预设和查找逻辑入手，注册 `id=islo`、`label=Islo`、Tier 1，使用 `islo login` 作为登录提示。确保 `agents.list` 的实际探测和 `sessions.spawn` 启动的是同一套可执行文件。缺 CLI、缺桥、缺配置、未登录的情况要能定位，列表扫描不要阻塞在远程请求上。检查 `web/src/components/sheets/NewSessionSheet.tsx` 真实用例，沿用动态列表和现有聊天组件。
2. 当前版本优先用 Go 写一个薄的 ACP stdio 桥。可参考 `cmd/hostd/main.go` 现有子命令模式做成 `hostd islo-acp`，使用实际 hostd 绝对路径，或交付能跟随构建和安装的独立 `islo-acp.exe`。桥作为 ACP 服务端调用官方 `islo api`。遵循 `internal/drivers/acp/{wire,client,events,rpc,command}.go`，沿用 `internal/runtime/{runtime_impl,service,session_ops}.go` 和现有进程监管、SQLite、Journal、幂等及重放。禁止绕过 ACP 在 Web 直连 Islo 或接入通用模型 Provider 冒充 Islo。
3. 实现 `initialize`、`session/new`、`session/prompt`、`session/update`、`session/cancel`、`session/load`。stdout 仅输出逐行 JSON-RPC，stderr 脱敏。让取消通知能在等待回复时及时处理。通过独立参数和 `--input -` 传入 JSON，禁止拼 shell 命令。不要将本地 MCP 凭据、环境变量、仓库文件或本机路径随请求透传。只发送本次聊天所需数据。
4. 若首轮发送才创建远端对话，先返回稳定 ACP session ID，再在 hostd 的隔离配置或存储内持久化其与 factory、run 的对应关系。重启加载要验证原对话，鉴权或网络故障不得静默新建。不支持的能力明确提示。防止重复提交、重复回放、跨会话串话和进程泄漏。
5. 有真实增量就按增量发 `agent_message_chunk`。只有完整回复时允许退避轮询后一次返回正文，如实注明。禁止把最终文本拆字模拟流式。处理超时、限流、错误、等待用户输入和空回复。每轮正文先于唯一终态入 Journal。取消要区分本地停止等待与云端确认停止。

## 必须实测和交付

- 补自动化测试，覆盖发现与缺失、协议、会话映射、重复请求、重启、取消和鉴权失败。运行 V2 的 `go test ./...`，构建需要的 Go 二进制，在 `web/` 执行 `npm run build`。记录基线已有失败和本次新增失败。模拟测试只能证明局部逻辑。
- 启动本次编译的 `relayd`、`hostd` 和真实 Web，使用独立回环端口、临时配对与独立 `--config-dir`，关闭演示模式。通过 Web 实际选择 Islo、创建会话并收发。用 `yhctl rpc` 或等价的真实 RPC 辅助核查 `agents.list → sessions.spawn → sessions.prompt → journal.since`。只跑独立 CLI、只跑桥或只看到会话 ID 都不通过。
- 用无敏感信息的随机串做上下文挑战。首轮让它记住随机串并仅答「收到」。等首轮结束，用相同配置重启测试 hostd，再通过 `sessions.load` 恢复，第二轮只问「刚才让你记住的字符串是什么？」。验证回答与原串完全一致，同一远端 run、无重复消息。重复提交相同 `commandId`，确认只发一次。再实测 `turns.cancel` 停止一个仍在生成的回复并继续发送，确认云端状态。只操作本次新建的测试对话。
- 交付可重复执行的真实冒烟测试或脚本、使用步骤、改动文件清单、实际命令及结果、脱敏的 UI 截图与关键 Journal/云端对照（会话和 run ID 用一致的短标识）。说明 CLI 和桥如何在正常启动环境中被找到。不得包含 token、配对码或用户私有内容。清理本次启动的测试进程。
- 最终逐项标注「实测通过 / 失败 / 阻塞 / 未测」。如登录、权限、额度或其他问题阻止云端验证，附脱敏错误和准确复测步骤，不得宣称已跑通。完成后交回原 Agent 独立复验。
