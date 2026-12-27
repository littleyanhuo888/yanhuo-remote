# Yanhuo Remote（烟火 Remote）

以 `controld` 控制面 + 桌面端 `host-service` + `hostd guard` 为核心的多端同步远程 Coding Agent 平台：手机 / 浏览器 → 云端控制面 `controld` → 家里电脑 `host-service`，远程驱动本机的 Yanhuo Coder、Claude Code、Codex、Gemini、OpenCode、Vibe 等 Agent。

## 总体架构（当前主线）

```text
手机 PWA / Android App / 浏览器
        │  HTTPS + 一次性票据 WSS (?ticket=...)
        ▼
云端控制面 controld（Go 1.27.5 单二进制，独立系统用户 yanhuo-cloud）
  • 社区 OAuth 登录、组织/主机权限隔离、实时事件、通知配置、APK 发布
        ▲
        │ 出站 WSS 反向隧道（/v2/control + /v2/dial）
        ▼
本机桌面端 host-service（唯一会话所有者，chat-v3 / 终端 / 文件 / Git）
  ▲ 受守护进程管理
  │
本机 hostd guard（Go 看门守护：开机自启计划任务、健康检查/重启、防睡眠、安装暂停恢复）
```

> **旧版说明**：`relayd` 与旧版 `hostd` 会话模式（直接持有 `state.db`）已标为**旧版**，代码暂留仓库以备历史兼容，不再承载新功能；新部署请统一使用 `controld` + 桌面端 `host-service` + `hostd guard`。

更细的运行时与守护边界见 [docs/unified-agent-runtime.md](docs/unified-agent-runtime.md)。

## 仓库结构

| 目录 | 说明 |
|---|---|
| `yanhuo-desktop/`（独立 Git 仓库） | **桌面端唯一代码源**：完整 Electron IDE、`apps/yanhuo-coder-acp`、`packages/host-service`、`packages/shared`（注意在 Windows 下设置 `git config core.longpaths true`） |
| `paradev-build/` | **仅作历史备份，不修改** |
| `yanhuo-remote-v2/` | **Go 1.27.5 后端与移动端**：`controld`（主线控制面，默认 `127.0.0.1:4881`）、`hostd`（主线 `hostd guard` 看门守护；旧版会话代码保留）、`relayd`（旧版中继）、`yhctl`（旧版/调试 CLI）；`web/` React 19 + Vite PWA；`mobile/` Capacitor Android 壳；`deploy/` systemd 部署脚本 |
| `yanhuo-coder/` | 独立 Coding Agent CLI 与原生 ACP 引擎（含 `packages/sessions` 事件溯源持久化与 Anthropic 提示缓存） |
| `docs/` | 运行时与架构文档 |
| `tools/` | tRPC 覆盖检查（`tools/check-desktop-trpc.mjs`）与端到端回归脚本 |

## 安装

### 1. 桌面端（Windows）

桌面端源码位于独立仓库 `yanhuo-desktop/`，正式安装包安装目录为 `%LOCALAPPDATA%\Programs\YanhuoRemote`：

```powershell
# 1. 构建控制面二进制与桌面隔离/正式包（需 Go 1.27.5，构建脚本自动解析 go.mod）
cd yanhuo-desktop
git config core.longpaths true
bun install
bun run build:isolated

# 2. 通过唯一合法安装脚本安装（严禁将 yanhuo-remote-v2/web 复制到 Electron 安装目录）
..\yanhuo-remote-v2\scripts\install-original-ui-localmode.ps1 -BuiltDir .\apps\desktop\.cache\yanhuo-electron-test-<时间>\release\win-unpacked
```

### 2. 云端控制面（Linux / systemd）

```bash
# 交叉编译 controld（Go 1.27.5）
cd yanhuo-remote-v2
GOTOOLCHAIN=go1.27.5 GOOS=linux GOARCH=amd64 go build -o controld-linux-amd64 ./cmd/controld

# 构建手机网页版
cd web && npm ci && npm run build && cd ..

# 使用专用非 root 系统用户（yanhuo-cloud）安装，带健康检查与失败自动回滚
sudo bash deploy/install-cloud-controld.sh \
  --domain cloud.example.com \
  --bin ./controld-linux-amd64 \
  --web-dist ./web/dist
```

如需同时发布 APK，先使用 `yanhuo-remote-v2/scripts/build-mobile-apk.ps1 -Mode release -VersionCode <正整数> -VersionName <版本名> -ServerUrl https://cloud.example.com` 构建并生成配套 JSON 元数据，再通过 `--apk <apk路径> --apk-meta <json路径>` 传入安装脚本（版本号或 sha256 不一致会立即报错）。

### 3. 本地开发测试

- **Go（需 Go 1.27.5）**：Windows 下若 Go 不在 PATH 使用 `C:\Go\bin\go.exe` 或 `/c/Go/bin/go.exe`；若本机 `GOTOOLCHAIN=local`，需附加 `GOTOOLCHAIN=go1.27.5` 与 `GOSUMDB=sum.golang.org`。
  ```bash
  cd yanhuo-remote-v2
  go vet ./...
  go test ./...
  ```
- **手机端**：`cd yanhuo-remote-v2/web && npm run typecheck && npm test && npm run build`
- **yanhuo-coder**：`cd yanhuo-coder && bun run build:windows && bun run typecheck && bun test`
- **桌面端**：`cd yanhuo-desktop && bun run check:i18n && bun run typecheck && bun run test`（隔离测试请设置临时 `HOME` / `USERPROFILE` / `YANHUO_DESKTOP_HOME` 和 `YANHUO_ISOLATED_TEST_MODE=1`）

## 手机连接

1. **云端部署并填好 OAuth 配置**：编辑服务器 `/etc/yanhuo-cloud.env`（`mode 0600`），填写 `YH_OAUTH_ISSUER`、`YH_OAUTH_CLIENT_ID`、`YH_OAUTH_CLIENT_SECRET`、`YH_CONTROLD_TRUSTED_ORIGINS`，执行 `sudo systemctl restart yanhuo-controld`，并在 OAuth 后台注册 `https://<你的域名>/auth/yanhuo/callback`。
2. **反向代理**：使用 `yanhuo-remote-v2/deploy/nginx-relay.conf` 或 `deploy/Caddyfile` 将 HTTPS 与 WebSocket 转发到 `127.0.0.1:4881`。
3. **桌面端登录并开启远程访问**：在桌面端登录同一社区账号，配置云端地址并开启「通过中继暴露 Host Service」（`exposeHostServiceViaRelay`）。`hostd guard` 会守护 `host-service` 并在关闭桌面窗口后继续保持连接。
4. **手机打开 PWA 或 Android App**：访问 `https://<你的域名>`（或安装新版 APK）完成社区账号登录。手机建立 WebSocket 连接和每次重连时都会向 `POST /api/auth/ws-ticket` 申请 60 秒一次性票据（`?ticket=...`），不会把 JWT 暴露在网址或代理日志中；登录过期（HTTP 401）会自动回到登录页并保留原会话地址，重新登录后回到原会话。

## 常见故障

- **桌面端误变成极简网页版**：检查 `%LOCALAPPDATA%\Programs\YanhuoRemote\resources\` 下是否混入了 `app\` 目录或 `yanhuo-v2-install.json`。运行 `yanhuo-remote-v2/scripts/install-original-ui-localmode.ps1` 重新安装，它会校验 `app.asar > 50MB` 并清理残留。
- **Codex 提示缺少 ACP 桥接器**：官方桥接包为 `@agentclientprotocol/codex-acp`，请执行 `npm i -g @agentclientprotocol/codex-acp`（不要安装同名第三方 `codex-acp` 包）。
- **SSH 部署云端 Bot 提示 Node 版本过低**：远程 IDE 要求 **Node.js 22+**；旧版主机若已装 Node 20 及以下，请先升级至 Node 22 LTS。
- **Bot 长期卡在“运行中”**：`controld` 已为模型请求加上响应头超时与流式空闲超时（默认各 120 秒，可通过 `YH_BOT_MODEL_HEADER_TIMEOUT_SECONDS` / `YH_BOT_MODEL_IDLE_TIMEOUT_SECONDS` 调整，不限制总时长），并为私聊审批加上 30 分钟超时（可通过 `YH_BOT_APPROVAL_TIMEOUT_SECONDS` 调整）。超时后会自动给出原因并放行后续排队消息。
- **桌面端某功能提示“自托管版暂不支持”**：后端返回 `NOT_IMPLEMENTED` 的接口属于上游 SaaS 专属能力，客户端会统一提示并自动停止该查询的轮询与窗口聚焦重试。
- **云端 `controld` 升级后健康检查失败**：`install-cloud-controld.sh` 会自动回滚至 `controld.prev` / `web.prev`，排查日志请执行 `journalctl -u yanhuo-controld -n 50 --no-pager` 与 `curl -i http://127.0.0.1:4881/healthz`。
- **Windows 下 Git 报 `Filename too long`（`yanhuo-desktop`）**：在 `yanhuo-desktop` 仓库执行 `git config core.longpaths true`。
- **Windows 下 `go` 报 `go.mod requires go >= 1.27.5` 或 `checksum database disabled`**：设置 `GOTOOLCHAIN=go1.27.5` 与 `GOSUMDB=sum.golang.org`（不要直接改动 `C:\Go`）。

## License

MIT
