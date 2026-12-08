# SquillaRemote 桌面端(Electron 壳)

复用 `apps/web` 前端的精简 Windows 桌面应用。形态参考 Paradev 桌面端(同为 Electron),
但只保留壳:主进程 + 内嵌静态/反代服务器 + 设置窗口,无其他依赖(主进程仅用 Node 内置模块)。

## 目录结构

```
apps/desktop/
├── electron/
│   ├── main.js       主进程:窗口、菜单、IPC、配置、冒烟自检
│   ├── preload.js    设置窗口的 contextBridge(仅暴露 4 个 IPC 方法)
│   └── server.js     内嵌 HTTP 服务器:静态托管 web/dist + /api、/ws 反代到中继
├── renderer/
│   └── settings.html 设置窗口页面(零依赖,深色主题与 web 一致)
├── scripts/
│   └── make-ico.mjs  生成 Windows 图标(须在 electron 下运行,见下)
├── build/            构建资源(icon.png / icon.ico,npm run icon 生成)
└── package.json      含 electron-builder 打包配置("build" 字段)
```

## 工作原理(为什么不用 file://)

`apps/web` 的 `src/api.ts` 用 `import.meta.env.BASE_URL`(默认 `/`)拼出 `/api/...`
相对路径发起 fetch,vite 构建出的 `index.html` 也引用绝对路径 `/assets/...`。
在 Electron 的 `file://` 协议下两者都会指向 `file:///api/...` 而失败。

因此桌面壳在 `127.0.0.1` 随机端口起一个内嵌 HTTP 服务器(`electron/server.js`):

1. 静态托管 `apps/web/dist`(SPA 兜底到 index.html,仅绑定本机回环);
2. 把 `/api/*` 与 `/ws/*`(含 WebSocket 升级)反向代理到配置的中继地址
   (默认 `http://45.32.49.78`),页面与代理同源,无跨域问题。

窗口加载 `http://127.0.0.1:<port>`,与直接访问中继的 Web 版行为完全一致。

## 启动

前置条件:

- Node.js ≥ 18(npm 自带);
- `apps/web/dist` 已构建(仓库里已构建好;若改动过 web 源码,先
  `npm --prefix ../web run build`)。

```bash
cd apps/desktop
npm install        # Electron 二进制下载慢见下方「镜像」
npm run dev        # 即 electron .
```

`npm run dev` 的加载策略(按顺序):

| 条件 | 加载 |
|---|---|
| 环境变量 `SQ_DEV_SERVER_URL` 已设置 | 该 URL(跳过探测与内嵌服务器) |
| 未打包 && 探测到 vite dev server(`http://localhost:5173`,700ms 超时) | 直连 vite(此时 `/api` 走 vite 自身代理 → `127.0.0.1:8787` 本地中继) |
| 其余(默认/打包后) | 内嵌服务器 + `../web/dist`,反代到配置的中继 |

即:想纯前端联调时,先在 `apps/web` 起 `npm run dev`,再在桌面端 `npm run dev`;
桌面端单独跑(连远端中继)时直接 `npm run dev` 即可,不要求 vite 在跑。

其他命令:

```bash
npm run smoke      # 冒烟自检:启动 → 静态页/代理检查 → 打日志 → 自动退出(退出码 0)
npm run icon       # 重新生成 build/icon.ico + build/icon.png
npm start          # 同 npm run dev
```

### Electron 下载慢/失败(镜像)

`npm install` 时 Electron 二进制默认从 GitHub Releases 下载,国内网络常超时。任选其一:

```bash
# 临时环境变量(推荐)
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm install
# npm config 形式
npm_config_electron_mirror=https://npmmirror.com/mirrors/electron/ npm install
```

或取消 `.npmrc` 里 `electron_mirror=...` 一行的注释长期生效。

安装后自检:`npx electron -v` 应输出 `v44.10.0`。

## 中继地址配置

- 默认 `http://45.32.49.78`;
- 优先级:`SQ_RELAY_URL` 环境变量 > `userData/config.json` > 默认值;
- 首次启动自动弹出设置窗口;之后随时通过菜单(`Alt` 呼出,或 `Ctrl+,`)→
  「设置…」修改;
- 修改保存到 `%APPDATA%\SquillaRemote\config.json`,**重启应用后生效**
  (设置窗口里有「立即重启」按钮);
- 日志:`%APPDATA%\SquillaRemote\desktop.log`(超过 1MB 自动清空重写)。

## 打包 Windows exe(electron-builder)

配置在 `package.json` 的 `"build"` 字段(electron-builder 26),要点:

- `appId: top.yanhuo.squilla`,`productName: SquillaRemote`;
- `files`: `electron/`、`renderer/`、`build/icon.png` 打进 asar;
- `extraResources`: `../web/dist` → `resources/web-dist`(主进程打包态从这里读前端);
- `win`: NSIS x64 安装包,图标 `build/icon.ico`(单张 256x256 PNG 条目,由
  `npm run icon` 从 `apps/web/public/icons/icon-512.png` 生成——脚本用 Electron
  的 `nativeImage` 缩放,不能在纯 node 下运行);
- 输出目录 `release/`。

```bash
npm --prefix ../web run build   # 确保 web/dist 最新(打包会整体复制进去)
npm run pack                    # 免安装目录版:release/win-unpacked/SquillaRemote.exe
npm run dist                    # NSIS 安装包:release/SquillaRemote Setup 0.1.0.exe
```

说明:打包需要 `../web/dist` 存在(extraResources 直接复制该目录);
`npm run pack` 产物可直接双击运行验证,无需真正发布。
