# Yanhuo Remote（烟火 Remote）

以 Go 为主体的多端同步远程 Coding Agent 平台：手机 / 浏览器 → 云端中继 → 家里电脑，远程驱动本机的 Claude Code、Codex、Gemini、OpenCode、Vibe、ZCode 等 Coding CLI。

## 总体架构

```
手机 PWA / 浏览器 ──HTTPS/WSS──▶ 云端中继 relayd（Go 单二进制，VPS）
                                    ▲
                                    │ 反向隧道：单条出站 WSS + Yamux 多路复用
                                    │（电脑不开入站端口，支持弱网背压）
                                    ▼
                              本机 hostd（Go 用户态守护 + 系统托盘）
                                    │ 三级驱动：ACP stdio → 参数流式 CLI → ConPTY
                                    ▼
                          Claude Code / Codex / Gemini / ZCode / Aider ...
```

核心思路：用两个 Go 二进制（云端 `relayd` + 本机 `hostd`）和一套 React PWA，替代旧 Paradev Fork 本地运行时所需的 Postgres、Next.js API、Next.js Web、Node Relay 四个服务。完整设计评审见 [docs/architecture-v2.md](docs/architecture-v2.md)。

## 仓库结构

| 目录 | 说明 |
|---|---|
| `yanhuo-remote-v2/` | **V2 主线（Go 1.24+）**：`relayd` 云端中继、`hostd` 本机守护（内嵌 SQLite WAL，无 CGO）、`controld` 控制面（默认 `127.0.0.1:4881`）、`yhctl` 管理 CLI；`web/` 为 React 19 + Vite PWA；`deploy/` 含 systemd 单元 |
| `squilla-remote/` | Node 全栈平行实现（远程驱动 OpenSquilla）：`apps/relay`（Hono + ws + node:sqlite）、`apps/host-agent`、`apps/web` PWA、Electron / Capacitor 薄壳，`packages/protocol` 共用协议 |
| `yanhuo-chat/` | 单进程对话端：`server.mjs` SSE 流式对话（node:sqlite，默认 `127.0.0.1:3101`）+ `host.mjs` 反向隧道客户端 |
| `docs/` | 架构方案 V2.0（评审改进版，含 A01~A09 技术裁决） |
| `tools/` | 本地运维脚本：`start-backend.ps1` 拉起旧 Paradev Fork 自托管链路（依赖未入库的本地 `paradev-fork` 副本）；`yuan-login.mjs` 基元 OAuth 领取托管模型 key 的验证脚本 |

## 快速开始

### yanhuo-remote-v2（V2 主线）

```bash
cd yanhuo-remote-v2
go test ./...
go build -o bin/relayd.exe ./cmd/relayd
go build -o bin/hostd.exe  ./cmd/hostd
go build -o bin/yhctl.exe  ./cmd/yhctl
```

Windows 上 Go 不在 PATH 时：`export PATH='/c/Go/bin':$PATH`。Linux 云端交叉编译：

```bash
GOOS=linux GOARCH=amd64 go build -o relayd-linux-amd64 ./cmd/relayd
```

本地闭环验证（首次启动 `relayd` 会打印一次性 bootstrap owner token）：

```bash
./bin/relayd.exe --addr 127.0.0.1:4735 --state .tmp-test/relay-state.json
./bin/yhctl.exe pair-code --relay http://127.0.0.1:4735 --token OWNER_TOKEN
./bin/hostd.exe  --config-dir .tmp-test/hostcfg --relay http://127.0.0.1:4735 --pair PAIR_CODE --name My-PC
./bin/yhctl.exe  hosts --relay http://127.0.0.1:4735 --token OWNER_TOKEN
./bin/yhctl.exe  rpc    --relay http://127.0.0.1:4735 --token OWNER_TOKEN --host HOST_ID --method agents.list
```

Web 控制台前端：

```bash
cd yanhuo-remote-v2/web && npm install && npm run build   # 或 npm run dev
```

### yanhuo-chat

```bash
cd yanhuo-chat
npm install
npm run build
npm start        # 对话后端 + 静态托管，http://127.0.0.1:3101
npm run host     # 反向隧道客户端：把本机 3101 经 relay 暴露给手机
```

`host.mjs` 的配置在 `~/.yanhuo/remote.json`（`relayUrl` / `hostId` / `secret` / `localPort`）。
连接 `controld` 时，在控制面进程中设置 `YH_CHAT_RELAY_HOST_ID` 和 `YH_CHAT_RELAY_SECRET`，分别与该文件的 `hostId`、`secret` 一致。独立对话主机使用 `local:<主机名>`，密钥至少 32 字节。未配置时，`controld` 只接受正式桌面设备的凭据。

### squilla-remote

```bash
cd squilla-remote
npm --prefix apps/relay install
npm --prefix apps/relay run dev            # 127.0.0.1:8787
cd apps/relay
npx tsx src/cli.ts user add <name> <密码>   # 建用户
npx tsx src/cli.ts host pair <主机名>       # 生成主机 token
```

桌面端（Electron 壳）与手机端（Capacitor 壳）、服务器部署见 [squilla-remote/README.md](squilla-remote/README.md)。

## 设计要点（V2）

- **反向隧道 + Yamux 多路复用**：电脑只需一条出站 WSS，新开 RPC 流零握手；每流滑动窗口背压，手机弱网不拖垮心跳与取消指令。
- **三级 AgentDriver**：ACP stdio（原生/官方桥接）优先 → 参数流式 CLI（zcode / hermes / aider 等）→ ConPTY 兜底，统一接入任意 Coding CLI。
- **数据边界**：`relayd` 不保存代码、Prompt、Diff 或聊天正文；`hostd` 的 SQLite WAL（`%USERPROFILE%\.yanhuo-remote\state.db`）是本机业务状态唯一真相源。
- **写幂等与断线追平**：写操作携带 `commandId` 落表去重；Journal/Replay 游标重放，弱网重复点击不会双发 Prompt。
- **Windows 一等公民**：用户态托盘守护（禁止 Session 0 系统服务）、Job Object 收割孙进程、`.cmd` npm shim 直起 node、全路径兼容中文与空格。

## 当前状态

- `yanhuo-remote-v2`：M0 基座可用（中继、守护、配对、隧道、CLI 快扫、yhctl），M1 起接入 ACP 驱动、进程树管控、Journal 幂等。
- `squilla-remote`：M0 完成（登录、主机在线注册、PWA），里程碑见其 README。
- `yanhuo-chat`：可用（SSE 对话 + 反向隧道）。

`.env`、数据库、日志、构建产物、`node_modules` 均不入库（见 `.gitignore`），换机器部署时需手动复制环境配置。

## License

MIT
