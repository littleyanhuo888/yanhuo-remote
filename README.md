# Yanhuo Remote v3.1（烟火 Remote）

v3.1 远程 Coding Agent 平台。手机、浏览器通过云端控制面 `controld` 连到家里电脑上的 `host-service`，远程驱动本机的 Yanhuo Coder、Claude Code、Codex、Gemini、OpenCode、Vibe 等 Agent。

## 架构

```text
手机 PWA / Android App / 浏览器
        │  HTTPS + 一次性票据 WSS (?ticket=...)
        ▼
云端控制面 controld（Go 1.27.5，监听 127.0.0.1:4881）
  • 社区 OAuth 登录、组织/主机权限隔离、实时事件、通知配置、APK 发布
        ▲
        │ 出站 WSS 反向隧道（/v2/control + /v2/dial）
        ▼
本机 host-service（唯一会话所有者：chat-v3 / 终端 / 文件 / Git）
  ▲
  │
本机 hostd guard（开机自启、健康检查与重启、防睡眠、安装暂停恢复）
```

桌面端 `host-service` 的源码在独立仓库 `yanhuo-desktop`，不在本仓库内。本仓库提供控制面、看门守护、手机端和 Yanhuo Coder。

运行时边界见 [docs/unified-agent-runtime.md](docs/unified-agent-runtime.md)。

## 仓库结构

| 目录 | 说明 |
|---|---|
| `yanhuo-remote-v2/` | v3.1 主体。`cmd/controld` 控制面，`cmd/hostd` 看门守护，`web/` 手机/浏览器 PWA，`mobile/` Android 壳，`deploy/` 云端安装与反代模板 |
| `yanhuo-coder/` | Yanhuo Remote 使用的 Coding Agent CLI 与原生 ACP 引擎 |
| `docs/` | 运行时与架构文档 |
| `tools/` | `tools/check-desktop-trpc.mjs` 与 `tools/e2e-v3/` 端到端回归 |

`yanhuo-remote-v2` 里仍保留旧版 `relayd` 与旧版 `hostd` 会话代码，供历史兼容。新部署使用 `controld`、桌面端 `host-service` 和 `hostd guard`。

## 本地开发

需要 Go 1.27.5、Node.js 22+，以及 Bun 1.4.3（仅 `yanhuo-coder`）。Windows 下若 Go 不在 PATH，使用 `C:\Go\bin\go.exe`。若本机 `GOTOOLCHAIN=local`，命令前加上 `GOTOOLCHAIN=go1.27.5` 和 `GOSUMDB=sum.golang.org`。

```bash
# 控制面
cd yanhuo-remote-v2
go vet ./...
go test ./...
go run ./cmd/controld --addr 127.0.0.1:4881

# 手机网页版
cd yanhuo-remote-v2/web
npm ci
npm run typecheck
npm test
npm run build

# Yanhuo Coder
cd yanhuo-coder
bun install
bun run typecheck
bun test
```

云端模式由 `controld` 托管已构建的 PWA：

```bash
cd yanhuo-remote-v2
go run ./cmd/controld --addr 127.0.0.1:4881 --mode cloud --web ./web/dist
```

健康检查：`curl -i http://127.0.0.1:4881/healthz`。

## 云端部署

```bash
cd yanhuo-remote-v2
GOTOOLCHAIN=go1.27.5 GOOS=linux GOARCH=amd64 go build -o controld-linux-amd64 ./cmd/controld

cd web && npm ci && npm run build && cd ..

sudo bash deploy/install-cloud-controld.sh \
  --domain cloud.example.com \
  --bin ./controld-linux-amd64 \
  --web-dist ./web/dist
```

安装脚本以系统用户 `yanhuo-cloud` 运行服务，健康检查失败时回滚到 `controld.prev` / `web.prev`。

发布 APK 时，先执行：

```powershell
yanhuo-remote-v2/scripts/build-mobile-apk.ps1 -Mode release -VersionCode <正整数> -VersionName <版本名> -ServerUrl https://cloud.example.com
```

再把生成的 APK 和 JSON 元数据传给安装脚本：`--apk <apk路径> --apk-meta <json路径>`。版本号或 sha256 不一致时脚本会立即退出。

## 手机连接

1. 编辑服务器 `/etc/yanhuo-cloud.env`（权限 `0600`），填写 `YH_OAUTH_ISSUER`、`YH_OAUTH_CLIENT_ID`、`YH_OAUTH_CLIENT_SECRET`、`YH_CONTROLD_TRUSTED_ORIGINS`，然后执行 `sudo systemctl restart yanhuo-controld`。
2. 在 OAuth 后台注册回调 `https://<你的域名>/auth/yanhuo/callback`。
3. 用 `yanhuo-remote-v2/deploy/nginx-relay.conf` 或 `deploy/Caddyfile` 里面向 `controld` 的配置，把 HTTPS 和 WebSocket 转到 `127.0.0.1:4881`。
4. 在桌面端登录同一社区账号，配置云端地址，并开启「通过中继暴露 Host Service」（`exposeHostServiceViaRelay`）。关闭桌面窗口后，`hostd guard` 会继续守护 `host-service`。
5. 手机打开 `https://<你的域名>` 或安装 APK 登录。每次建立或重连 WebSocket 前，客户端向 `POST /api/auth/ws-ticket` 申请 60 秒一次性票据（`?ticket=...`）。登录过期（HTTP 401）会回到登录页，重新登录后回到原会话。

## 桌面端

正式桌面端安装目录是 `%LOCALAPPDATA%\Programs\YanhuoRemote`。安装和更新使用 `yanhuo-remote-v2/scripts/install-original-ui-localmode.ps1`。该脚本校验 `app.asar > 50MB`，并核对 `controld.exe` / `hostd.exe` 的 SHA-256。

`yanhuo-remote-v2/web` 是手机和浏览器远程页面。不要把它复制进桌面端安装目录。

## 常见故障

- **桌面端打开后变成手机网页**：检查 `%LOCALAPPDATA%\Programs\YanhuoRemote\resources\` 是否出现了 `app\` 或 `yanhuo-v2-install.json`。用 `install-original-ui-localmode.ps1` 重新安装。
- **Codex 提示缺少 ACP 桥接器**：安装官方包 `npm i -g @agentclientprotocol/codex-acp`。
- **SSH 部署云端 Bot 提示 Node 版本过低**：远程环境需要 Node.js 22+。
- **Bot 长时间停在“运行中”**：模型响应头超时和流式空闲超时默认各 120 秒，可用 `YH_BOT_MODEL_HEADER_TIMEOUT_SECONDS` / `YH_BOT_MODEL_IDLE_TIMEOUT_SECONDS` 调整。私聊审批默认 30 分钟，可用 `YH_BOT_APPROVAL_TIMEOUT_SECONDS` 调整。
- **云端升级后健康检查失败**：查看 `journalctl -u yanhuo-controld -n 50 --no-pager` 和 `curl -i http://127.0.0.1:4881/healthz`。安装脚本会回滚到上一版。
- **Windows 下 `go` 报版本或校验库错误**：设置 `GOTOOLCHAIN=go1.27.5` 与 `GOSUMDB=sum.golang.org`。

## License

MIT
