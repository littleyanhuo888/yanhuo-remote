# 工作区规则（仓库级防呆）

## 桌面端唯一合法形态（最高优先级红线）

- **`%LOCALAPPDATA%\Programs\YanhuoRemote` 桌面端的唯一客户端代码源是 `paradev-build/apps/desktop` 构建出的完整桌面 IDE**（`resources\app.asar` + `controld.exe`）。
- **严禁**将 `yanhuo-remote-v2/web`（极简手机网页版）或其任何衍生打包产物覆盖、复制、安装进 `%LOCALAPPDATA%\Programs\YanhuoRemote`。Electron 在 `resources\app` 目录存在时会无视 `resources\app.asar`，这是此前桌面端被降级成网页版的事故根因。
- `yanhuo-remote-v2/scripts/install-desktop-package.ps1` 已被硬性封死（目标匹配 `Programs\YanhuoRemote` 立即 throw），任何 AI 或人工操作都不得绕过该防呆。
- 安装/更新原版桌面端只能使用 `yanhuo-remote-v2/scripts/install-original-ui-localmode.ps1`，该脚本会校验 `app.asar > 50MB` 并强制清理目标 `resources\app` 与 `yanhuo-v2-install.json` 残留。

## 目录边界

- `paradev-build/`：原版完整桌面端（Electron IDE）源码，桌面端唯一代码源。
- `yanhuo-remote-v2/`：远程访问中继（relayd/hostd）与极简手机网页版，仅供移动/浏览器远程访问，**不是桌面端**。
- 禁止 `git commit` / `git push`，除非用户明确授权。

## 工具链

- Windows 下 Go 命令使用 `/c/Go/bin/go.exe`。
- `paradev-build` 使用 bun + turbo monorepo；前端 i18n 用 Lingui 严格模式，新增文案必须补齐全部 `SUPPORTED_LOCALES` 翻译并运行 `bun run check:i18n`。
