# 工作区规则（仓库级防呆）

## 桌面端唯一合法形态（最高优先级红线）

- **`%LOCALAPPDATA%\Programs\YanhuoRemote` 桌面端的唯一客户端代码源是 `yanhuo-desktop/apps/desktop` 构建出的完整桌面 IDE**（`resources\app.asar` + `controld.exe` + `hostd.exe`）。`paradev-build/` 仅作历史备份，不再修改。
- **严禁**将 `yanhuo-remote-v2/web`（极简手机网页版）或其任何衍生打包产物覆盖、复制、安装进 `%LOCALAPPDATA%\Programs\YanhuoRemote`。Electron 在 `resources\app` 目录存在时会无视 `resources\app.asar`，这是此前桌面端被降级成网页版的事故根因。
- `yanhuo-remote-v2/scripts/install-desktop-package.ps1` 已被硬性封死（目标匹配 `Programs\YanhuoRemote` 立即 throw），任何 AI 或人工操作都不得绕过该防呆。
- 安装/更新原版桌面端只能使用 `yanhuo-remote-v2/scripts/install-original-ui-localmode.ps1`，该脚本会校验 `app.asar > 50MB`、校对 `controld.exe` / `hostd.exe` 的 SHA-256，并强制清理目标 `resources\app` 与 `yanhuo-v2-install.json` 残留。

## 当前架构与目录边界

- 当前主线架构：**`controld`（控制面，Go） + 桌面端 `host-service`（本机唯一会话所有者，Node/tRPC） + `hostd guard`（本机看门守护，Go）**。
- `relayd` 与旧版 `hostd` 会话模式（`state.db`）已标为**旧版**，仅保留用于历史兼容，不再作为新功能主线。
- `yanhuo-desktop/`（独立 Git 仓库）：**桌面端唯一代码源**（Electron IDE、`apps/yanhuo-coder-acp`、`packages/host-service` 等）。
- `paradev-build/`：**仅作备份，不改**。
- `yanhuo-remote-v2/`：v3.1 主体。控制面 `controld`、看门守护 `hostd guard`（及旧版 `relayd` / `hostd` 会话代码）、手机网页版 `web/` 与 Android 壳 `mobile/`。手机网页版仅供移动/浏览器远程访问，**不是桌面端**。
- `yanhuo-coder/`：Yanhuo Remote 使用的 Coding Agent CLI 与原生 ACP 引擎。
- 本仓库不包含 `yanhuo-chat/`、`squilla-remote/` 或其他平行远程实现。
- 禁止 `git commit` / `git push`，除非用户明确授权。

## 工具链

- Windows 下 Go 命令使用 `/c/Go/bin/go.exe`；`yanhuo-remote-v2/go.mod` 要求 **Go 1.27.5**（本机若 `GOTOOLCHAIN=local`，需显式设置 `GOTOOLCHAIN=go1.27.5` 与 `GOSUMDB=sum.golang.org`）。
- `yanhuo-desktop` 使用 bun + turbo monorepo；前端 i18n 用 Lingui 严格模式，新增文案必须补齐全部 18 种 `SUPPORTED_LOCALES` 翻译并运行 `bun run check:i18n`。
