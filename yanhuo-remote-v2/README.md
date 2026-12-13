# YanhuoRemote V2

按《烟火 Remote 架构重构与技术选型工程方案 V2.0》重新实现的独立仓库。目标是用两个 Go 二进制（云端 `relayd` + 本机 `hostd`）和一套 React PWA，替代旧 Paradev Fork 本地运行时所需的 Postgres、Next.js API、Next.js Web 和 Node Relay 四服务组合。

## 当前已实现（M0 基座）

- `relayd`：单二进制中继，持久化 owner token hash、配对码、设备注册、在线状态。
- `hostd`：单二进制本机守护进程，内嵌 SQLite WAL（`modernc.org/sqlite`，无 CGO）。
- WSS/WS + Yamux v3 隧道：一条出站 WebSocket 多路复用 RPC 流。
- 配对流程：relay 生成一次性 8 位配对码，hostd 使用配对码换取设备令牌。
- 本地 Loopback API：`127.0.0.1:4880`，随机本地 Bearer token。
- 本机 CLI 快速扫描：Claude / Codex / Gemini / OpenCode / Vibe / ZCode / OpenSquilla / Hermes / Aider / PowerShell。
- Islo：通过 `hostd islo-acp` 以 ACP 接入官方 Islo CLI（远端执行），配置与真实冒烟测试见 [docs/islo-acp/README.md](docs/islo-acp/README.md)。
- `yhctl`：配对码、主机列表、远程 RPC、本地 API 调试命令。

## 构建

Windows 本机如果 Go 不在 PATH：

```bash
export PATH='/c/Go/bin':$PATH
go test ./...
go build -o bin/relayd.exe ./cmd/relayd
go build -o bin/hostd.exe ./cmd/hostd
go build -o bin/yhctl.exe ./cmd/yhctl
```

Linux 云端交叉编译：

```bash
GOOS=linux GOARCH=amd64 go build -o relayd-linux-amd64 ./cmd/relayd
```

## 本地闭环快速验证

```bash
./bin/relayd.exe --addr 127.0.0.1:4735 --state .tmp-test/relay-state.json
```

首次启动日志会打印一次 bootstrap owner token。然后：

```bash
./bin/yhctl.exe pair-code --relay http://127.0.0.1:4735 --token OWNER_TOKEN
./bin/hostd.exe --config-dir .tmp-test/hostcfg --relay http://127.0.0.1:4735 --pair PAIR_CODE --name My-PC
./bin/yhctl.exe hosts --relay http://127.0.0.1:4735 --token OWNER_TOKEN
./bin/yhctl.exe rpc --relay http://127.0.0.1:4735 --token OWNER_TOKEN --host HOST_ID --method agents.list
```

## 设计约束

- `relayd` 不保存代码、Prompt、Diff 或聊天正文。
- `hostd` 是本机业务状态唯一真相源，SQLite WAL 位于 `%USERPROFILE%\.yanhuo-remote\state.db`。
- 子代理/CLI 扫描采用无副作用 Fast Scan，M0 不批量拉起所有 CLI 探测版本。
- Windows 目标路径必须兼容中文、空格和 `.cmd` npm shim。
- 后续 M1 将接入 ACP stdio 驱动、Job Object 进程树管控、Journal/Replay/commandId 幂等。

## 目录

```text
cmd/relayd     云端中继入口
cmd/hostd      本机守护入口
cmd/yhctl      调试/管理 CLI
internal/      协议、隧道、存储、进程监管、ACP/PTY/OneShot 驱动
web/           React + Vite PWA
deploy/        Linux relayd systemd 部署文件
```
