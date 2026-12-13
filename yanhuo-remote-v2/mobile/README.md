# 烟火远程 V2 Android 薄壳（Capacitor 7）

`mobile/` 是 V2 Web 的 Android Capacitor 极薄壳。它只负责承载 Web 内容、深色系统栏、启动图标和硬件返回键桥接；业务 UI、路由和远端连接逻辑仍全部属于 `../web`。

## 两种运行模式

### 1. 离线壳模式（默认）

未设置服务器 URL 时，`capacitor.config.ts` 使用 `webDir: '../web/dist'`，把已构建的 V2 Web 静态资产打进 APK。

先构建 Web：

```powershell
cd ..\web
npm run build
```

再构建 APK（在 `mobile/` 目录中）：

```powershell
..\scripts\build-mobile-apk.ps1 -Mode debug
```

如果在 `yanhuo-remote-v2/` 根目录执行，则命令为 `scripts\build-mobile-apk.ps1 -Mode debug`。

脚本不会删除或重建 `web/dist`；如果缺少 `web/dist/index.html` 会直接失败，避免把过期/空壳误打包。

### 2. 远程 URL 模式

传入 `-ServerUrl` 后，APK 启动时直接加载远端 V2 Web：

```powershell
..\scripts\build-mobile-apk.ps1 -Mode debug -ServerUrl "https://remote.example.com"
```

也可以用环境变量代替参数：

```powershell
$env:YH_MOBILE_SERVER_URL = "https://remote.example.com"
..\scripts\build-mobile-apk.ps1 -Mode debug
```

规则：

- 生产只允许 `https://`。
- `http://` 仅允许 `localhost`、`127.0.0.1`、`[::1]` 开发例外。
- URL 禁止携带用户名/密码、query 或 hash，避免把 token 写进客户端配置。
- 显式传 `-ServerUrl ''` 可忽略当前环境变量并强制离线模式。

## 一键构建脚本

推荐使用仓库级脚本：

```powershell
..\scripts\build-mobile-apk.ps1 [-Mode debug|release] [-ServerUrl <url>] [-SkipNpmInstall]
```

脚本行为：

1. 校验 `mobile/package-lock.json`、Node.js 20+、`npm.cmd`、JDK 21、Android SDK。
2. Android SDK 至少需要 `platforms;android-35` 和 `build-tools;35.x`；可用 `ANDROID_HOME`/`ANDROID_SDK_ROOT` 指定。
3. 当仓库路径含中文或空格时，自动创建临时 `subst` 纯 ASCII 盘符映射，并在 `finally` 中清理。
4. 执行 `npm ci --no-audit --no-fund`（除非指定 `-SkipNpmInstall`）。
5. 执行 `npx cap sync android` 等价流程。
6. 执行 `assembleDebug` 或 `assembleRelease`。
7. 把非空 APK 复制到 `../dist/`，文件名形如：
   `yanhuo-remote-v2-debug-20261213-023000.apk`。

首次成功执行过 `npm ci` 后，可用 `-SkipNpmInstall` 加速重复构建：

```powershell
..\scripts\build-mobile-apk.ps1 -Mode debug -SkipNpmInstall
```

## Release 签名

Release 签名只允许从进程环境读取，脚本和 Gradle 文件都不保存密码：

```powershell
$env:YH_RELEASE_STORE_FILE = "C:\path\to\release.keystore"
$env:YH_RELEASE_STORE_PASSWORD = "<store-password>"
$env:YH_RELEASE_KEY_ALIAS = "<key-alias>"
$env:YH_RELEASE_KEY_PASSWORD = "<key-password>"
..\scripts\build-mobile-apk.ps1 -Mode release
```

四项必须同时存在；keystore 相对路径按 `mobile/android/app` 解析。缺少任一项时构建会在 Gradle 前失败。即使绕过脚本直接运行 `assembleRelease`，`app/build.gradle` 也会再次拦截未签名 release，避免误把 `app-release-unsigned.apk` 当发布产物。

## 壳内行为

- `applicationId` / `namespace`：`top.yanhuo.remote.v2`。
- 应用名：`烟火远程`。
- 深色背景/系统栏：`#171717`。
- 使用 `WindowCompat.setDecorFitsSystemWindows(window, false)` 进入 edge-to-edge，并通过 Capacitor `adjustMarginsForEdgeToEdge: 'force'` 在原生侧避让系统栏；Android WebView 的 `env(safe-area-inset-*)` 不可靠覆盖系统栏。
- 只引入 `@capacitor/app` 插件，不引入 `@capacitor/status-bar`；系统栏颜色在原生 `MainActivity` 中设置。
- `MainActivity` 在页面加载完成后幂等注入 Capacitor 标准 `backButton` 监听：
  - V2 Web 根历史条目（`history.state.root === true`）或尚无应用历史条目时吞掉事件，避免根页面退出到空白/无效状态；
  - 其余情况只调用 `window.history.back()`，让 V2 Web 的 History API 状态机统一回放视图；
  - 不用 `WebView.canGoBack` 做判断：它不可靠反映同文档 `history.pushState` 条目，模拟器实测在深层 SPA 页面仍可能返回 false。

## 图标

Launcher 图标来源于 `../web/public/icons/icon-512.png`，生成结果已提交在 `android/app/src/main/res/mipmap-*`。只有上游图标变化时才需要在 `mobile/` 目录中重新生成：

```powershell
py -3 scripts\generate-icons.py
```

依赖 Python 3 和 Pillow。

## 手工命令（调试用）

正常构建请优先使用仓库级脚本。若环境变量已经正确配置，也可以在 `mobile/` 中执行：

```powershell
npm ci
npx cap sync android
cd android
.\gradlew.bat assembleDebug
```

不要把 `android/local.properties`、keystore、密码或构建产物提交进仓库；`mobile/.gitignore` 已覆盖这些路径。
