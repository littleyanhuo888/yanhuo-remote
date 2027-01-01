# Yanhuo Remote v3.1

烟火 Remote 的 Go 控制面、看门守护、手机网页版与 Android 壳。

## 当前架构（主线）

- **`controld`**（`cmd/controld`，默认监听 `127.0.0.1:4881`）：主线控制面，支持本机模式与云端多租户模式。负责社区 OAuth 登录、组织/主机权限隔离、一次性 WebSocket 票据（`POST /api/auth/ws-ticket`）、`host-service` 反向隧道路由、通知配置/测试、Bot 调度与 APK 发布元数据。
- **桌面端 `host-service`**（源码在独立仓库 `../yanhuo-desktop/packages/host-service`）：本机唯一会话所有者，负责工作区、终端、文件、Git 与 `chat-v3` 会话流。
- **`hostd guard`**（`cmd/hostd`）：主线本机看门程序，负责计划任务开机自启、托管/健康检查/退避重启 `host-service`、防睡眠与安装/回滚暂停恢复（不再直接持有会话）。
- **`web/`**：React 19 + Vite 手机/浏览器远程 PWA（**不是桌面端**，严禁覆盖 `%LOCALAPPDATA%\Programs\YanhuoRemote`）。
- **`mobile/`**：Capacitor Android 壳，构建脚本为 `scripts/build-mobile-apk.ps1`（`release` 模式必填 `-VersionCode` 和 `-VersionName`，并产出含版本号与 sha256 的 JSON 元数据）。

> **旧版说明**：`cmd/relayd`（独立中继）与 `hostd` 的旧版会话模式（直接持有 `%USERPROFILE%\.yanhuo-remote\state.db`）已标为**旧版**，代码暂留仓库供历史兼容，不再作为主线部署方案。

## 环境与构建

`go.mod` 要求 **Go 1.27.5**。Windows 下 Go 若不在 PATH，使用 `C:\Go\bin\go.exe` 或 `/c/Go/bin/go.exe`；若本机 `GOTOOLCHAIN=local`，请在命令前设置 `GOTOOLCHAIN=go1.27.5` 和 `GOSUMDB=sum.golang.org`：

```bash
export GOTOOLCHAIN=go1.27.5
export GOSUMDB=sum.golang.org
go vet ./...
go test ./...
go build -o bin/controld.exe ./cmd/controld
go build -o bin/hostd.exe ./cmd/hostd
```

Linux 云端交叉编译：

```bash
GOTOOLCHAIN=go1.27.5 GOOS=linux GOARCH=amd64 go build -o controld-linux-amd64 ./cmd/controld
```

手机端构建与测试：

```bash
cd web
npm ci
npm run typecheck
npm test
npm run build
```

## 安装与部署（云端 `controld`）

使用 `deploy/install-cloud-controld.sh`（默认以专用系统用户 `yanhuo-cloud` 运行，保留 `controld.prev` / `web.prev`，兼容由 `root` 升级迁移，`/healthz` 失败自动回滚）：

```bash
sudo bash deploy/install-cloud-controld.sh \
  --domain cloud.example.com \
  --bin ./controld-linux-amd64 \
  --web-dist ./web/dist \
  --apk ./dist/yanhuo-remote-v2-release.apk \
  --apk-meta ./dist/yanhuo-remote-v2-release.json
```

`/etc/yanhuo-cloud.env` 权限为 `0600`，由 systemd 以 root 读取后再降权运行服务，需填写 `YH_OAUTH_ISSUER`、`YH_OAUTH_CLIENT_ID`、`YH_OAUTH_CLIENT_SECRET`、`YH_CONTROLD_TRUSTED_ORIGINS`。

## 手机连接

1. 使用 `deploy/nginx-relay.conf` 或 `deploy/Caddyfile` 中面向 `controld` 的配置，将 HTTPS 与 WebSocket 转发到 `127.0.0.1:4881`。
2. 在 OAuth 后台注册回调 URI：`https://<你的域名>/auth/yanhuo/callback`。
3. 桌面端登录同一账号并开启远程访问（`exposeHostServiceViaRelay`）。
4. 手机打开 `https://<你的域名>` 或安装新版 Android APK 登录。手机每次建立或重连 WebSocket 均先申请 60 秒一次性票据（`POST /api/auth/ws-ticket` -> `?ticket=...`），转发到主机前剥离票据参数；桌面端既有 `?token=` 保持兼容。

## 常见故障

- **401 登录过期**：手机端任何接口返回 401 会自动清除本地会话、回到登录页并提示原因，重新登录后自动恢复到原会话地址。
- **Bot 响应超时 / 审批超时**：
  - `YH_BOT_MODEL_HEADER_TIMEOUT_SECONDS`：模型响应头超时（默认 120 秒）。
  - `YH_BOT_MODEL_IDLE_TIMEOUT_SECONDS`：模型流式空闲超时（默认 120 秒，不限制总时长）。
  - `YH_BOT_APPROVAL_TIMEOUT_SECONDS`：私聊审批超时（默认 1800 秒 / 30 分钟），超时自动取消审批并结束当前回合，排队消息继续执行。
- **Codex ACP 桥接缺失**：执行 `npm i -g @agentclientprotocol/codex-acp`。
- **APK 发布版本不一致**：`install-cloud-controld.sh` 会核对 `--apk-meta` JSON 中的 `versionCode`、`versionName`、`sha256` 与实文件/参数一致；手机端 `mandatory=true` 仅对低于最新 `versionCode` 的安装生效。
- **服务升级失败**：检查 `journalctl -u yanhuo-controld -n 50 --no-pager` 与 `curl -i http://127.0.0.1:4881/healthz`；安装脚本会自动回滚到上一版。

## 旧版参考（`relayd` / 旧 `hostd` 会话模式）

以下仅作历史参考，新环境请勿依赖：

```bash
go build -o bin/relayd.exe ./cmd/relayd
go build -o bin/yhctl.exe ./cmd/yhctl
./bin/relayd.exe --addr 127.0.0.1:4735 --state .tmp-test/relay-state.json
```

## 目录

```text
cmd/controld   主线控制面入口
cmd/hostd      主线 hostd guard 看门守护入口（含旧版会话模式代码）
cmd/relayd     旧版独立中继入口
cmd/yhctl      旧版/调试管理 CLI
internal/      control、hostguard、supervisor、notify 等实现
web/           React 19 + Vite 手机/浏览器 PWA
mobile/        Capacitor Android 工程
deploy/        Linux systemd 部署与反代模板（主线：install-cloud-controld.sh；旧版：install-relay.sh）
scripts/       APK 构建与桌面端安全安装/回滚脚本
```
