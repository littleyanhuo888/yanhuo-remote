# SquillaRemote

手机 → 云端中继 → 电脑:远程驱动电脑上的 OpenSquilla。
架构参照 Paradev 的反向隧道设计(电脑不出站端口、中继转控),实现全部自研、从简。

## 结构

```
packages/protocol   控制通道消息与关闭码(host-agent ↔ relay 共用)
apps/relay         中继:Node + Hono + ws + node:sqlite(部署在 Vultr 东京)
apps/host-agent    电脑端:反向连接中继、心跳、M1 起驱动 OpenSquilla
apps/web           PWA:Vite + React,Paradev ember 深色主题(网页端)
apps/desktop       桌面端:Electron 壳,内嵌 http 服务器托管 web 并反代中继
apps/mobile        手机 App:Capacitor 壳,WebView 加载 https://sq.yanhuo888.top
```

> 桌面端/手机端都只是壳,界面与网页端完全一致;前端更新后无需重新发版。

### 桌面端

```bash
cd apps/desktop && npm install
npm run dev    # 开发运行
npm run dist   # 打包 Windows:release/ 下出 Setup 安装包与 win-unpacked 绿色版
```

### 手机端(Android)

手机浏览器直接下载安装:**https://sq.yanhuo888.top/download/SquillaRemote.apk**

自己构建:

```bash
cd apps/mobile && npm install
npx cap sync android
cd android && ./gradlew assembleDebug
# 产物: android/app/build/outputs/apk/debug/app-debug.apk
```

- Capacitor 7 需要 JDK 21 + Android SDK 35;Windows 下项目路径不能含中文(用 `subst Z: <路径>` 映射纯 ASCII 盘符)。
- App 是 WebView 壳,加载 `https://sq.yanhuo888.top`,前端更新无需重新发版;包名 `top.yanhuo.squillaremote`。

## 登录

- **主登录**:烟火社区 OAuth 2.0(`https://yanhuo888.top`,授权码 + PKCE,机密客户端)。
  配置 `SQ_YH_CLIENT_ID` / `SQ_YH_CLIENT_SECRET` 后生效;未配置时登录页自动隐藏该按钮。
  回调地址必须登记为 `${SQ_PUBLIC_URL}/auth/yanhuo/callback`。
- **备用**:管理员密码(`node cli.js user add <name> <password>`)。
- OAuth 成功后中继签发本地 JWT;用户以 `yh:<sub>` 为稳定 ID 落库,昵称冲突自动加后缀。

## 本地开发

```bash
# relay(默认 127.0.0.1:8787,数据落 ./data)
npm --prefix apps/relay install
npm --prefix apps/relay run dev

# 建用户 / 配对主机(另开一个终端)
cd apps/relay && npx tsx src/cli.ts user add yanhuo <密码>
npx tsx src/cli.ts host pair 华为PC     # 打印 token

# host-agent
npm --prefix apps/host-agent install
npm --prefix apps/host-agent run start -- --relay http://127.0.0.1:8787 --token <token> --name 华为PC --save

# web(http://localhost:5173,代理到本地 relay)
npm --prefix apps/web install
npm --prefix apps/web run dev
```

## 部署(服务器)

relay 构建为单文件 bundle(esbuild),服务器上只需 node:

```bash
npm --prefix apps/relay run build
npm --prefix apps/web run build
# tar 上传 dist → /opt/squilla-remote/{relay,web-dist}
# systemd 单元见 deploy/,nginx 反代 443 → 127.0.0.1:8787
SQ_DATA_DIR=/opt/squilla-remote/data SQ_STATIC_DIR=/opt/squilla-remote/web-dist node dist/index.js
```

- 服务器 node 22 需加 `--experimental-sqlite` 启动参数(node 24 不需要)。
- OAuth 凭据与公网地址放 `/opt/squilla-remote/relay.env`(600),systemd 用 `EnvironmentFile` 加载:
  `SQ_PUBLIC_URL`、`SQ_YH_CLIENT_ID`、`SQ_YH_CLIENT_SECRET`。
- 运维 CLI:`node dist/cli.js user add <name> <password>` / `host pair <name>`。

## 里程碑

- [x] M0 骨架:登录、host 在线注册表、PWA 壳
- [ ] M1 聊天全链路(手机 → relay → host-agent → opensquilla agent/chat)
- [ ] M2 UI 打磨 + 成本面板
- [ ] M3 PTY 交互 + 审批卡片
- [ ] M4 通用隧道(任意本地 HTTP 程序)+ 开机自启
