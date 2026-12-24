# Yanhuo Remote 构建、桌面发行包与资源一致性审计（子 Agent 1）

- **状态**：**DONE（构建链路已修复，Electron 完整测试版与 Linux Remote Host 运行包已产出并校验）**
- **日期**：2026-12-19（Asia/Shanghai）
- **范围**：`paradev-build` 构建链路、Host Service / Host Worker / PTY Daemon 构建、桌面资源复制与打包、Linux Remote Host 运行包、CLI 候选产物验证、构建一致性自动化测试。
- **红线遵守**：未覆盖 `%LOCALAPPDATA%\Programs\YanhuoRemote`；未创建 `resources/app`；未改动 renderer 界面逻辑；未改动 `yanhuo-remote-v2` Go 代码；未改动 5 个 TS 测试夹具；未调用真实付费模型；未 git commit / push / reset。

## 0. 结论摘要

| 项目 | 结果 |
| --- | --- |
| P0-1「桌面携带的 Host Runtime 过旧」 | **已定位并修复**。根因是 `packages/host-service/dist` 自 2026-12-18 23:31 起从未重建，而 `copy-remote-host-service.ts` 直接复制现有 dist、无任何新鲜度/哈希门禁；桌面主进程与 Linux stage 均无版本校验。 |
| 修复后的 Host Service | `host-service.js` SHA-256 **`24e9a670e3b7b93edd07cd498234408875e5c9695296d5acb65578d8a656f04e`**（7,282,234 B），已含 `yanhuoCoderEngineProbe` / `yanhuoCoderEngineSet` / `strictResume`，与上一轮 Linux 真机通过版本**逐字节一致**。 |
| 修复后的 Host Worker | `host-worker.js` SHA-256 **`d22c2bbf3039a51d7fe219551bb8f539243dd3b5aa0b334ee25b7f21cebb4196`**（751,111 B），哈希**未变**。 |
| 修复后的 PTY Daemon | `pty-daemon.js` SHA-256 **`f4be1725ea3dcb31f4e0f671d7a70dad88a58a2e16b4f0ce147b92875505b199`**（235,341 B），哈希未变（首次纳入 Linux 运行包）。 |
| CLI 候选产物 | 未重建，`sourceHash=ac18182f…` 经重新计算仍匹配；三目标 artifact/bundle 哈希与 manifest 全部匹配；Linux x64 仍为 **`6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961`**。 |
| 完整 Electron 测试版 | `paradev-build\apps\desktop\.cache\yanhuo-electron-test-20261219\release\win-unpacked\YanhuoRemote.exe`（win32-x64，v2.0.12，752.3 MB；`app.asar` 148,203,799 B）。已用隔离 profile 启动冒烟通过（窗口标题「烟火Remote」）。 |
| Linux Remote Host 运行包 | 目录 `paradev-build\.yanhuo-build\yanhuo-linux-stage-20261219\`；压缩包 `paradev-build\.yanhuo-build\yanhuo-linux-stage-20261219.tgz`（SHA-256 `63df780c47981f896d2f8ceaae9c78b5d509c0db65748c4f640b200037d56276`，44,144,865 B，含 `bin/yanhuo` + `host-runtime/` + `SHA256SUMS.txt`）。 |
| 子 Agent 2 测试机是否需要重跑 stage / 热替换 | **不需要**（Host/Worker/PTY/CLI 四个运行中哈希与子 Agent 2 已部署并跑通 Level 3 46/46、PTY 8/8 的哈希逐字节一致）。仅 `host-runtime/package.json` 的依赖声明改为完整 8 项（见 §6）；若测试机已跑通 PTY 8/8 则已具备等价依赖，无需重部署。 |

## 1. P0-1 根因分析

1. **源码更新后未重建 dist**：`yanhuoCoderEngineProbe` / `yanhuoCoderEngineSet` / `strictResume` 等新能力于 2026-12-19 18:48–18:50 写入 `packages/host-service/src`，但 `packages/host-service/dist/host-service.js` 时间戳为 **2026-12-18 23:31:05**，大小 7,198,405 B，SHA-256 为旧值 `1f667f6f8d34dbaccf6629419f8188f131e478f070ff80336d9760c8a35ca4ab`；`apps/desktop/dist/resources/remote-host/host-service.js` 与正式安装版同为该旧哈希；旧包中三个标识均不存在。
2. **复制脚本没有门禁**：旧 `apps/desktop/scripts/copy-remote-host-service.ts` 只做 `existsSync` + `rmSync` + `cpSync`，不校验 dist 是否与当前源码一致，也不校验 bundle 是否包含必需能力。只要 dist 陈旧，就会原样复制进桌面资源。
3. **构建脚本不产出可验证信息**：`packages/host-service/build.ts`、`packages/pty-daemon/build.ts` 只写 JS 文件，不记录输入源码指纹与输出哈希；`compile:app` 之后也没有针对 `dist/resources/remote-host` 的校验步骤。
4. **主进程与 stage 直接信任磁盘**：`remote-ide-connector.ts` 的 `resolveRuntimeLocations` 只要看到 `remote-host/host-service.js` 存在就上传；`level3-linux-stage.ts` 自行用 Bun 重新构建并只校验 CLI，Host 产物与桌面基线的同源关系没有任何约束。
5. **并发构建污染**：本轮首次尝试 `bun run build`（写 `apps/desktop/dist`）时，另一个 Agent 正在 `apps/desktop` 运行 `electron-vite dev`，共享 `dist/main` 被并发重写，electron-builder 读文件时出现 `ENOENT .../chunks/app-environment-CuHZ8HO_.js`。这证实「共享 dist 同时被 dev 与 build 写入」也会造成混入旧/不完整产物，必须使用隔离构建目录。

## 2. 修复内容

### 2.1 构建清单与防陈旧门禁（新增/修改）

| 文件 | 作用 |
| --- | --- |
| `packages/host-service/scripts/runtime-build-manifest.ts`（新增） | 共享清单模块：Bun `onLoad` 记录器（不改输出字节）采集全部打包输入；`computeSourceHash` 计算源码指纹；`verifyBuildManifest` 校验输出哈希/大小、迁移目录摘要、必需标识、以及**当前源码指纹是否仍等于构建时指纹**（STALE dist 直接报错）；`REMOTE_RUNTIME_DEPENDENCIES` 统一桌面与 Linux 的远程依赖清单；`findForbiddenLinuxArtifacts` 检查 `node_modules` / `.node` / `.dll` / `.exe` / `.pdb` 等。 |
| `packages/host-service/build.ts` | 构建 `host-service.js`、`host-worker.js` 并写出 `dist/build-manifest.json`（format 1：kind/version/builtAt/bunVersion/sourceHash/sources/outputs/directories/nativeExternals/markers）。 |
| `packages/pty-daemon/build.ts` | 写出 `dist/build-manifest.json`（kind=`pty-daemon`），记录输入、输出与外部原生依赖。 |
| `apps/desktop/scripts/copy-remote-host-service.ts` | 复制前先 `verifyBuildManifest`（host + pty，带 `sourceRoot` 与必需标识）；任一不满足即抛错拒绝复制。复制后逐文件复核哈希、迁移目录摘要与 `chat-migrations` 摘要，写出确定性的 `dist/resources/remote-host/runtime-manifest.json`（无时间戳字段，重复复制字节一致）。 |
| `apps/desktop/scripts/check-remote-host-runtime.ts`（新增） | 独立校验命令；被 `compile:app` / `prepackage` 以 `--repo --linux` 调用，也支持 `--dir <packaged remote-host>`。 |
| `apps/desktop/src/main/lib/remote-host-runtime-manifest.ts`（新增） | 主进程完整性校验：打包态校验 `resources/resources/remote-host` 的 `runtime-manifest.json`；开发态校验 `packages/*/dist` 的 build-manifest。 |
| `apps/desktop/src/main/lib/remote-ide-connector.ts`（仅资源解析部分） | `resolveRuntimeLocations` 在返回路径前调用上述校验；运行时若发现被替换/缺失/旧标识，**直接报错拒绝上传**，不再静默使用旧包。 |
| `apps/desktop/package.json` | `compile:app` 与 `prepackage` 在 `bundle:remote-host-service` 之后加入 `check:remote-host-runtime`；新增 `check:remote-host-runtime` 脚本。 |
| `packages/host-service/scripts/level3-linux-stage.ts` | 不再自行 Bun.build；改为消费经 `verifyBuildManifest(sourceRoot)` 校验的 `packages/*/dist`，把 `pty-daemon.js`、`agent-templates/`、`build-manifest.json` 一并纳入 `host-runtime/`；`stage-manifest.json` 记录 `hostBuild`（builtAt/sourceHash/markers）、`ptyDaemon`、`runtimePackageJsonSha256`、迁移与模板摘要、`forbiddenLinuxArtifacts`。保留子 Agent 2 添加的 `--out-dir` 归属校验。 |
| `packages/host-service/scripts/yanhuo-linux-runtime-pack.ts`（新增） | 把 stage 目录与候选 CLI（`bin/yanhuo` + `bin/build-manifest.json`）打成 `.tgz`，生成 `SHA256SUMS.txt`，并校验 CLI 哈希与 stage 记录一致。 |
| `apps/desktop/scripts/build-isolated-test-edition.ts`（新增） | 隔离构建/打包完整 Electron 测试版：生成临时 electron-vite 配置把 main/preload/renderer 输出到 `<out>/dist`（不触碰 `apps/desktop/dist/main|preload|renderer`），复制/构建 resources，执行 `copyRemoteHostRuntime` + `verifyRemoteHostRuntime` + `check-pty-daemon-bundle` + `check-runtime-dependencies` + `copy-native-modules` + `validate-native-runtime`，用隔离 electron-builder 配置打包，并在**打包后**校验 `app.asar` 内关键文件与隔离编译逐字节一致、`resources/resources/remote-host` 通过校验、不存在 `resources/app`，最后写出 `BUILD-MANIFEST.json` 与 `SHA256SUMS.txt`。 |
| `apps/desktop/scripts/check-runtime-dependencies.ts`、`apps/desktop/scripts/validate-native-runtime.ts` | 支持 `SUPERSET_DESKTOP_DIST_DIR` 环境变量读取隔离 dist；未设置时行为与原来完全一致。 |
| `apps/desktop/scripts/copy-remote-host-service.test.ts`（新增） | 构建一致性自动化测试 10 项（见 §7）。 |

### 2.2 关键流程（修复后）

```
源码 packages/host-service/src, packages/pty-daemon/src ...
   └─ bun run build:host / build:daemon
        ├─ dist/host-service.js + host-worker.js + chat-migrations + build-manifest.json
        └─ dist/pty-daemon.js + build-manifest.json
             │  verifyBuildManifest(sourceRoot) —— 输出哈希 + 源码指纹 + 必需标识
             ├─ copy-remote-host-service.ts ──► apps/desktop/dist/resources/remote-host (+ runtime-manifest.json)
             │      └─ check-remote-host-runtime.ts（compile:app / prepackage 门禁）
             │      └─ electron-builder extraResources ──► win-unpacked/resources/resources/remote-host
             │      └─ 运行时 resolveRuntimeLocations 再次校验
             └─ level3-linux-stage.ts ──► .yanhuo-build/yanhuo-linux-stage-20261219/host-runtime
                    └─ yanhuo-linux-runtime-pack.ts ──► .yanhuo-build/yanhuo-linux-stage-20261219.tgz
```

## 3. 构建命令

所有命令在 `D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\paradev-build` 或其子目录执行（Bun 1.4.3，Node v24.15.0，Go 用 `C:\Go\bin\go.exe`）。

```powershell
# 1) Host Service / Worker / pty-daemon（写出 dist/build-manifest.json）
cd packages\host-service
bun run build.ts
cd ..\pty-daemon
bun run build.ts

# 2) 复制并校验桌面远程运行时（旧 dist 会被拒绝）
cd ..\..\apps\desktop
bun run scripts\copy-remote-host-service.ts
bun run scripts\check-remote-host-runtime.ts --repo --linux

# 3) 构建一致性自动化测试
bun test scripts\copy-remote-host-service.test.ts

# 4) 隔离构建并打包完整 Electron 测试版（不写 apps/desktop/dist/main|preload|renderer）
bun run scripts\build-isolated-test-edition.ts --out ..\desktop\.cache\yanhuo-electron-test-20261219 --skip-bundles

# 5) 生成 Linux Remote Host 运行包
cd ..\..\packages\host-service
bun run scripts\level3-linux-stage.ts --out-dir <paradev-build>\.yanhuo-build\yanhuo-linux-stage-20261219
bun run scripts\yanhuo-linux-runtime-pack.ts --stage-dir <paradev-build>\.yanhuo-build\yanhuo-linux-stage-20261219
```

说明：
- 步骤 2 的 `bundle:remote-host-service` 等价命令为 `bun run bundle:remote-host-service`（会依次执行 `--filter=@superset/host-service build:host`、`--filter=@superset/pty-daemon build:daemon`、`copy-remote-host-service.ts`）。
- 步骤 4 的 `--skip-bundles` 复用共享 `dist/resources/bin` 中本次会话重新构建的 `superset.exe`、`controld.exe`、`islo-acp*`、`yanhuo-coder-acp.mjs`、`yanhuo-subagent-mcp.mjs`；不带该参数时会先执行 `bundle:cli` / `bundle:yanhuo-subagent-mcp` / `bundle:yanhuo-coder-acp`。`--reuse-dist` 可复用已编译隔离 `dist`；`--skip-package` 仅重写校验与清单。
- 隔离输出目录位于 `apps\desktop\.cache\`（已被 `paradev-build/.gitignore` 的 `.cache` 规则忽略），打包产物含非哈希路径清单 `SHA256SUMS.txt`（6,693 行）。
- **不要**在 `electron-vite dev` 运行期间执行普通 `bun run build` / `compile:app`（会并发写共享 `apps/desktop/dist`）；请使用步骤 4 的隔离构建。

## 4. 构建产物路径与 SHA-256

### 4.1 CLI 候选产物（`yanhuo-coder\dist-candidate-20261219`，验证通过，未重建）

| 产物 | 大小 | SHA-256 | manifest 校验 |
| --- | --- | --- | --- |
| `linux-x64\yanhuo` | 91,236,320 | `6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961` | artifactHash/size 匹配；ELF64 x64 |
| `windows-x64\yanhuo.exe` | 96,820,224 | `26e1c83aaf788232aa34c82daaea68568ad710abbae4666f0496ad1e636040e6` | 匹配；`--version` 输出 `yanhuo 0.2.0` |
| `linux-arm64\yanhuo` | 90,753,832 | `8912c80f37fb5e916ba44a77e99b26106adb869ec65e95e001d4cd1fc3b099d3` | 匹配 |
| `bundle\yanhuo.mjs` | 787,984 | `6396265859430f11f97eda831fccbf84aeafb0f2f9bd1962bcdbbfc1aab4f6c9` | 与三目标 manifest bundleHash 一致 |
| 源码指纹 `sourceHash` | — | `ac18182f0d8d20a7f0df06ece7c1ad09a8bfad9bce1a1bd62b68c8a89d13990d` | 重新计算 `computeSourceFingerprint` 完全匹配 |

### 4.2 Host Runtime 构建目录（`paradev-build` 下）

| 文件 | 大小 | SHA-256 |
| --- | --- | --- |
| `packages\host-service\dist\host-service.js` | 7,282,234 | `24e9a670e3b7b93edd07cd498234408875e5c9695296d5acb65578d8a656f04e` |
| `packages\host-service\dist\host-worker.js` | 751,111 | `d22c2bbf3039a51d7fe219551bb8f539243dd3b5aa0b334ee25b7f21cebb4196` |
| `packages\host-service\dist\build-manifest.json` | 193,862 | `512893351cf62e94bb3711a99cf779e2153ead8c6253b578b0f0592739412619` |
| `packages\pty-daemon\dist\pty-daemon.js` | 235,341 | `f4be1725ea3dcb31f4e0f671d7a70dad88a58a2e16b4f0ce147b92875505b199` |
| `packages\pty-daemon\dist\build-manifest.json` | 8,661 | `f450ece1f57ec32b67b7049e211f68c268dd9e3e74e1bbb8bb51e7f2a74be607` |
| `apps\desktop\dist\resources\remote-host\host-service.js` | 7,282,234 | `24e9a670e3b7b93edd07cd498234408875e5c9695296d5acb65578d8a656f04e` |
| `apps\desktop\dist\resources\remote-host\host-worker.js` | 751,111 | `d22c2bbf3039a51d7fe219551bb8f539243dd3b5aa0b334ee25b7f21cebb4196` |
| `apps\desktop\dist\resources\remote-host\pty-daemon.js` | 235,341 | `f4be1725ea3dcb31f4e0f671d7a70dad88a58a2e16b4f0ce147b92875505b199` |
| `apps\desktop\dist\resources\remote-host\runtime-manifest.json` | 29,524 | `96f774ccf4226002081afa8a4331cc623d9ef9ba45565ef57ebcefc9b353db23` |

- host-service 构建：`builtAt=2026-12-19T13:07:47.692Z`，`sourceHash=fde41831754869ce8228662a54ef065a750f6c92a1effa8dedb938c711512b78`（2,031 个输入含 `build.ts` 与清单模块）；`markers: {yanhuoCoderEngineProbe:true, yanhuoCoderEngineSet:true, strictResume:true}`；`nativeExternals: [@parcel/watcher, better-sqlite3]`。
- pty-daemon 构建：`sourceHash=9f0cc4c62505efd92e210b4666477402853b585b7fa7221b1ed321ac3d2f57ba`；`nativeExternals: [@lydell/node-pty]`。
- 正式安装版（`%LOCALAPPDATA%\Programs\YanhuoRemote\resources\resources\remote-host\host-service.js`）仍为旧哈希 `1f667f6f…`：**按红线未覆盖**，正式发布需另行走 `install-original-ui-localmode.ps1` 流程。

### 4.3 完整 Electron 测试版（隔离输出）

- 根目录：`paradev-build\apps\desktop\.cache\yanhuo-electron-test-20261219\`
- 可启动程序：`paradev-build\apps\desktop\.cache\yanhuo-electron-test-20261219\release\win-unpacked\YanhuoRemote.exe`
- 清单：`...\BUILD-MANIFEST.json`（SHA-256 `ac376b20b033bcc90050aa468bd9572c8752cb8ce5aa8b6b1693f4d75dec3772`）；`...\SHA256SUMS.txt`（`c15382691883e1ce3747d1940abbe14cf01f34a87a8b72333736d02bc693a09c`，6,693 个文件）；`...\package.json`（`{ "type": "commonjs" }`，仅用于隔离目录下 Node 模块解析，不进入打包产物）。
- 隔离编译：`...\dist\main\index.js` `5ecd092d4a68eea9ec7909b8c89e7746c25d36e04a503eab5fe290e9df9edf0b`；`...\dist\main\host-service.js`（桌面内嵌版）`a9cfaf7db44a0d718c73a42f2e7b5a323073978a1f352acf0e9f02604833d90a`；`...\dist\main\pty-daemon.js` `da2dc10cd48ed00dad0da376a86f0a8e9401b5548836ca34680edb212db2acae`；`...\dist\main\terminal-host.js` `23ae25ad973185d1979b99c3e34a37561ca7592d5c3d3e4500621b28ca67f659`。

打包产物关键哈希：

| 打包内路径（`release\win-unpacked\` 下） | SHA-256 |
| --- | --- |
| `YanhuoRemote.exe` | `b03997d0e3e6e53af7f6dddbc4c524f483d30d759a5ce5e9389435728100392f` |
| `resources\app.asar` | `6a9aeb7498c17ed0da4ee26c154d2c7bdf026f8f1f99bd2d5d9587b66299c400` |
| `resources\resources\remote-host\host-service.js` | `24e9a670e3b7b93edd07cd498234408875e5c9695296d5acb65578d8a656f04e` |
| `resources\resources\remote-host\host-worker.js` | `d22c2bbf3039a51d7fe219551bb8f539243dd3b5aa0b334ee25b7f21cebb4196` |
| `resources\resources\remote-host\pty-daemon.js` | `f4be1725ea3dcb31f4e0f671d7a70dad88a58a2e16b4f0ce147b92875505b199` |
| `resources\resources\remote-host\runtime-manifest.json` | `96f774ccf4226002081afa8a4331cc623d9ef9ba45565ef57ebcefc9b353db23` |

- `resources\resources\bin\`：`superset.exe` `25b7e7bb…`、`controld.exe` `d37c0503…`、`islo-acp.exe` `ce972780…`、`islo-acp-linux-amd64` `bd359a64…`、`islo-acp-linux-arm64` `91c929fe…`、`yanhuo-coder-acp.mjs` `5780cc73…`、`yanhuo-subagent-mcp.mjs` `3ba3a784…`（完整值见 `BUILD-MANIFEST.json`）。
- `app.asar` 内 `dist\main\index.js`、`host-service.js`、`pty-daemon.js`、`terminal-host.js` 与隔离编译逐字节一致（由脚本用 `@electron/asar` 抽取比对）；`app.asar` 版本 `2.0.12`；**不存在 `resources\app`**；`app.asar.unpacked\node_modules` 仅含 win32-x64 原生依赖：`better-sqlite3\prebuilds\win32-x64.node`、`@lydell\node-pty-win32-x64`、`@parcel\watcher-win32-x64`、`native-keymap` 等。
- **启动冒烟**：在隔离 profile（`%TEMP%\yanhuo-packaged-smoke-20261219\home`，`APPDATA` 指向该隔离 home）下启动 `YanhuoRemote.exe`，进程存活，主窗口标题「烟火Remote」（UIA 读到最小化/最大化/关闭按钮），隔离 home 生成 `.paradev\local.db` 等文件，`taskkill /T /F` 后无残留进程；真实 `%APPDATA%\YanhuoRemote` 未被修改。启动前需确保子进程环境**不继承**当前测试壳的 `ELECTRON_RUN_AS_NODE=1`（否则 Electron 以 Node 模式运行）。
- 未生成 NSIS 安装包（本次只做 `--dir` 解包测试版；正式安装包需在无 dev 并发时另行 `electron-builder`，且不得自动安装）。

### 4.4 Linux Remote Host 运行包

目录：`paradev-build\.yanhuo-build\yanhuo-linux-stage-20261219\`；压缩包：`paradev-build\.yanhuo-build\yanhuo-linux-stage-20261219.tgz`。

| 文件 | 大小 | SHA-256 |
| --- | --- | --- |
| `.yanhuo-build\yanhuo-linux-stage-20261219.tgz` | 44,144,865 | `63df780c47981f896d2f8ceaae9c78b5d509c0db65748c4f640b200037d56276` |
| `host-runtime\host-service.js` | 7,282,234 | `24e9a670e3b7b93edd07cd498234408875e5c9695296d5acb65578d8a656f04e` |
| `host-runtime\host-worker.js` | 751,111 | `d22c2bbf3039a51d7fe219551bb8f539243dd3b5aa0b334ee25b7f21cebb4196` |
| `host-runtime\pty-daemon.js` | 235,341 | `f4be1725ea3dcb31f4e0f671d7a70dad88a58a2e16b4f0ce147b92875505b199` |
| `host-runtime\package.json` | 472 | `1f15339950fc5f41d105129419bb69fd012422cb1831c3deb4435105911d513a` |
| `host-runtime\build-manifest.json` | 193,862 | `512893351cf62e94bb3711a99cf779e2153ead8c6253b578b0f0592739412619` |
| `bin\yanhuo` | 91,236,320 | `6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961` |
| `stage-manifest.json` | 8,078 | `2685ea35da7b…`（完整值见文件） |
| `SHA256SUMS.txt` | 17,599 | `38c86a664781…`（149 项） |

包内结构（tar 196 项）：`./.yanhuo-stage-root.json`（归属标识）、`./bin/yanhuo`、`./bin/build-manifest.json`、`./host-runtime/{host-service.js,host-worker.js,pty-daemon.js,package.json,build-manifest.json,drizzle/,chat-migrations/,agent-templates/}`、`./stage-manifest.json`、`./SHA256SUMS.txt`。**不含** `node_modules`、`.node`、`.dll`、`.exe`、`.pdb`（`forbiddenLinuxArtifacts: []`）。

`stage-manifest.json` 关键字段：`hostBuild.sourceHash=fde41831754869ce8228662a54ef065a750f6c92a1effa8dedb938c711512b78`（= host build-manifest）、`hostBuild.builtAt=2026-12-19T13:07:47.692Z`、`ptyDaemon.sourceHash=9f0cc4c62505efd92e210b4666477402853b585b7fa7221b1ed321ac3d2f57ba`、`agentTemplates.files=49`、`candidateCli.sha256=6b6aa917…`、`candidateCli.sourceHash=ac18182f…`。

## 5. 一致性验证矩阵

| 环节 | 验证方式 | 结果 |
| --- | --- | --- |
| 源码 → `packages/host-service/dist` | `verifyBuildManifest(sourceRoot=paradev-build, requiredMarkers)` | PASS（sourceHash `fde41831…`；3 标识为 true） |
| 源码 → `packages/pty-daemon/dist` | `verifyBuildManifest(sourceRoot)` | PASS（sourceHash `9f0cc4c6…`） |
| dist → 桌面资源 `dist/resources/remote-host` | `copy-remote-host-service.ts` 复制前/后校验 + `check-remote-host-runtime.ts --repo --linux` | PASS（`OK ... matches its runtime manifest and the current build directory; no Windows native artifacts`） |
| 桌面资源 → 隔离编译 dist | `BUILD-MANIFEST.json`（`--reuse-dist` 时由脚本复制/校验并写入） | PASS（两侧 `runtime-manifest.json` 均为 `96f774cc…`） |
| 隔离 dist → `app.asar`（main 关键文件） | `@electron/asar` 抽取并逐字节哈希比对 | PASS（4 个 main 产物一致） |
| dist → 打包 extraResources `resources/resources/remote-host` | `verifyRemoteHostRuntime({dir: packaged, repoRoot, linux:true})` | PASS（`[]`） |
| 源码 → Linux stage `host-runtime` | `verifyBuildManifest(sourceRoot)` + `stage-manifest` 记录与 dist 比对 | PASS（host/pty sourceHash、builtAt、bundle 哈希全部一致） |
| stage → tarball | `tar -tzf` 列表 + `SHA256SUMS.txt` + 解包前后哈希 | PASS（196 项；无禁用原生产物） |
| 三处 `runtime-manifest.json`（共享 dist / 隔离 dist / 打包） | 哈希比较 | 全部 `96f774ccf4226002081afa8a4331cc623d9ef9ba45565ef57ebcefc9b353db23` |

## 6. Linux PTY 与原生依赖 / ABI 兼容

- **Host/Worker 捆绑外部依赖**：`@parcel/watcher`、`better-sqlite3`（扫描 bundle 得到；`node-pty` 不在 host-service bundle 中）。
- **PTY Daemon 捆绑外部依赖**：`@lydell/node-pty`（`node-pty` 是 `npm:@lydell/node-pty@1.2.0-beta.18` 别名）。
- **Linux 运行包依赖声明**（`host-runtime/package.json`，与桌面 `runtimePackageJson()` 的 `REMOTE_RUNTIME_DEPENDENCIES` 完全一致，由自动化测试断言）：
  `@agentclientprotocol/claude-agent-acp@0.107.0`、`@agentclientprotocol/codex-acp@2.13.0`、`@lydell/node-pty@1.2.0-beta.18`、`@parcel/watcher@2.5.6`、`@xterm/headless@6.1.0-beta.313`、`better-sqlite3@13.2.0`、`node-pty@npm:@lydell/node-pty@1.2.0-beta.18`、`pi-acp@0.0.34`。
  目标机（Ubuntu 24.04 x64，glibc 2.39，Node v24）执行 `npm install --omit=dev` 时由 npm 拉取 **Linux x64 预构建**（`better-sqlite3` prebuild、`@lydell/node-pty-linux-x64`、`@parcel/watcher-linux-x64-glibc`），因此**不会误用 Windows 原生依赖**。
- **防误用门禁**：`findForbiddenLinuxArtifacts` 对 stage 目录与 tarball 检查 `node_modules/` 与 `.node/.dll/.exe/.pdb/.dylib/.so`，本次结果为空；`verifyRemoteHostRuntime({linux:true})` 对桌面资源同样检查（PASS）。
- **Windows 桌面包**：`app.asar.unpacked` 仅包含 win32-x64 原生包（`better-sqlite3/prebuilds/win32-x64.node`、`@lydell/node-pty-win32-x64`、`@parcel/watcher-win32-x64`、`native-keymap` 等），Electron 44.10.0（ABI 由 `better-sqlite3` N-API 预构建与 `@lydell/node-pty` 平台包匹配；`npmRebuild` 在 win32 跳过）。
- **子 Agent 2 真机验证**：已用更新后的 `level3-linux-stage.ts` 部署完整运行包（含 `pty-daemon.js` + `node-pty`），Level 3 46/46、PTY 8/8 通过，运行中哈希为 CLI `6b6aa917…`、host-service `24e9a670…`、host-worker `d22c2bbf…`、pty-daemon `f4be1725…` —— 与本次构建产物逐字节一致。

## 7. 自动化测试与类型检查

| 命令 | 结果 |
| --- | --- |
| `cd apps\desktop && bun test scripts\copy-remote-host-service.test.ts` | **10 pass / 0 fail**（16 expect）：验证通过的运行时完整复制并逐文件登记；拒绝缺少 build-manifest 的 dist；拒绝构建后被替换的 bundle；拒绝源码已变更的 STALE dist；拒绝缺少 `yanhuoCoderEngineProbe` 等标识的旧 host bundle；发现打包运行时被篡改/缺文件/多文件；拒绝 Linux 包内 `node_modules`/`.node`（`--linux`）；`--repo` 发现桌面副本与当前构建目录不一致；远程依赖清单与 `runtimePackageJson()` 完全一致；无 `runtime-manifest.json` 的目录被拒绝。 |
| `cd apps\desktop && bun test src\main\lib\remote-ide-connector.test.ts src\main\lib\remote-ide-runtime.test.ts` | **50 pass / 0 fail**（195 expect） |
| 针对改动构建脚本的 `tsc --noEmit`（含 `runtime-build-manifest.ts`、`build.ts`、`level3-linux-stage.ts`、`copy-remote-host-service.ts`、`check-remote-host-runtime.ts`、测试、`remote-host-runtime-manifest.ts`、`build-isolated-test-edition.ts`） | 0 error |
| `bun run scripts\check-pty-daemon-bundle.ts`（隔离 dist） | OK：5 项 handoff 标记齐全 |
| `bun run scripts\check-runtime-dependencies.ts`（隔离 dist） | OK：13 个运行期包均在 dependencies；host-service 可在无 Electron 的普通 Node 下完成引导 |
| `bun run scripts\validate-native-runtime.ts`（隔离 dist） | All checks passed（6 项） |
| `check-remote-host-runtime.ts --repo --linux` | OK |

## 8. 旧产物防混入门禁（覆盖的失败场景）

1. dist 目录没有 `build-manifest.json` → 拒绝复制到桌面资源。
2. `host-service.js`/`host-worker.js`/`pty-daemon.js` 在构建后被替换或手工修改 → 输出哈希不匹配，拒绝复制。
3. 源码在构建后被修改（dist 陈旧）→ 源码指纹不匹配，报 `STALE dist` 拒绝复制。
4. bundle 缺少 `yanhuoCoderEngineProbe` / `yanhuoCoderEngineSet` / `strictResume` → 拒绝复制（即本次 1f667f… 旧包会被拦下）。
5. 桌面资源在发布前被替换/删除/新增文件 → `check-remote-host-runtime.ts` 失败，`compile:app` / `prepackage` 中断。
6. 主进程运行时读取到与 `runtime-manifest.json` 不一致的 `remote-host`（打包态）或与 build-manifest 不一致的 `packages/*/dist`（开发态）→ `resolveRuntimeLocations` 抛错，**不静默回退旧包、不上传**。
7. Linux 运行包中出现 `node_modules` 或 `.node/.dll/.exe` 等 Windows/原生产物 → stage 拒绝并报 `forbiddenLinuxArtifacts`。
8. 打包后 `app.asar` 内 main 文件与隔离编译不一致、`resources/app` 存在、`app.asar` 过小、打包 `remote-host` 校验失败 → 隔离构建脚本直接失败。
9. `level3-linux-stage.ts` 在 dist 与当前源码不一致时拒绝 stage（不会再用旧 dist 生成运行包）。

## 9. 与其他子 Agent 的接口说明

- **子 Agent 2（Linux 部署）**：
  - 运行中四个哈希（CLI `6b6aa917…`、host-service `24e9a670…`、host-worker `d22c2bbf…`、pty-daemon `f4be1725…`）**未变化**，无需重跑 stage 或 `level3-linux-deploy.ps1` 热替换。
  - 新压缩包路径：`paradev-build\.yanhuo-build\yanhuo-linux-stage-20261219.tgz`，SHA-256 `63df780c47981f896d2f8ceaae9c78b5d509c0db65748c4f640b200037d56276`。与之前 stage 的差别：`host-runtime/package.json` 现为完整 8 项依赖（含 `node-pty`、`@lydell/node-pty`、`@parcel/watcher`、`@xterm/headless` 与 ACP 适配器）、新增 `host-runtime/pty-daemon.js`、`host-runtime/agent-templates/`、`host-runtime/build-manifest.json`、`bin/build-manifest.json` 与 `SHA256SUMS.txt`。如果测试机当前 `host-runtime/package.json` 仍是旧的最小两项且已运行 PTY 8/8，说明 `node-pty` 已另行安装，无需重启 Host；如清理环境后重新部署，请直接使用新 tarball。
- **子 Agent 3（Electron 实机验收）**：
  - 完整 Electron 测试版：`paradev-build\apps\desktop\.cache\yanhuo-electron-test-20261219\release\win-unpacked\YanhuoRemote.exe`。
  - 启动时须隔离 profile：将 `APPDATA`、`LOCALAPPDATA`、`USERPROFILE`、`HOME`、`YANHUO_DESKTOP_HOME` 指向隔离目录（`%APPDATA%\..\Roaming` 等目录需存在），并**移除 `ELECTRON_RUN_AS_NODE`**（本测试壳环境默认有 `ELECTRON_RUN_AS_NODE=1`，会导致 Electron 以 Node 模式运行并报 `bad option`）。
  - 打包版连接远端时将使用 `resources\resources\remote-host\`（已校验）；可用 CDP 端口由你方启动参数指定。若需改造/重打包，修改源代码后请重新执行 §3 步骤 1～4（不要直接改 `apps\desktop\dist` 下的资源）。
  - 版本校验：若界面提示 `remote host runtime failed its integrity check`，说明运行时被替换，请重新执行步骤 2。
- **子 Agent 4（Bot）**：无需改动构建链路；远端 Host 使用 `paradev-build\.yanhuo-build\yanhuo-linux-stage-20261219.tgz` 或子 Agent 2 已部署实例。
- **子 Agent 5（独立验收）**：
  - 复跑：`cd paradev-build\apps\desktop && bun test scripts\copy-remote-host-service.test.ts`（10/10）、`bun run scripts\check-remote-host-runtime.ts --repo --linux`；对打包目录执行 `bun run scripts\check-remote-host-runtime.ts --dir <win-unpacked>\resources\resources\remote-host`。
  - 已有 5 处 TS 测试夹具类型错误未触碰（归子 Agent 5）。

## 10. 未解决问题与限制

1. **正式安装目录仍为旧 Host**（`%LOCALAPPDATA%\Programs\YanhuoRemote\...\host-service.js` = `1f667f6f…`）。按红线未覆盖；正式发布/升级时必须重新打包安装包并通过 `yanhuo-remote-v2/scripts/install-original-ui-localmode.ps1` 安装（该脚本会校验 `app.asar > 50MB` 并清理 `resources\app`）。**当前正式客户端尚不具备本轮的双引擎接口，不能直接用于正式交付。**
2. Electron 测试版为解包目录（`--dir win-unpacked`），未生成 NSIS 安装包/自动更新清单；未执行正式安装。
3. 未生成本轮完整 `bun run typecheck` 全量结果（仅对改动构建脚本做了针对性 `tsc`；全量回归归子 Agent 5）。未触碰 5 个已知 TS 测试夹具错误。
4. `host-service`/`pty-daemon` 的 sourceHash 覆盖 Bun 打包时实际读取的源码（含 `node_modules/.bun` 中被打包的第三方源码，host-service 约 2,031 个文件）。`bun install` 改变依赖解析后需要重新执行 `build:host`/`build:daemon`，否则会被门禁判为 STALE。
5. 共享 `apps/desktop/dist` 与 `electron-vite dev` 并发写入的问题已在流程上通过 `build-isolated-test-edition.ts` 规避；普通 `bun run build` 仍会写共享 `dist`，在 dev 运行期间不要执行。本轮首次尝试中共享 `dist/main` 曾被短暂覆盖，随后由重新启动的 dev 进程重建（21:23:38），未影响最终隔离测试版（其编译与打包均基于隔离输出）。
6. 打包隔离脚本当前复用共享 `dist/resources/bin` 中本次会话重新构建的二进制（`--skip-bundles`）；若源码更新后需完整重跑，请不带 `--skip-bundles`。
7. 未在真实 Linux 上重新拆包执行本 tarball（子 Agent 2 已用同一构建脚本产出并验证等价运行包）；本机仅做了 tar 列表/哈希/禁用产物静态校验。

## 11. 变更文件清单

修改（`paradev-build` 独立仓库内，未 commit）：
- `packages/host-service/build.ts`
- `packages/pty-daemon/build.ts`
- `packages/host-service/scripts/level3-linux-stage.ts`（此前为未跟踪文件）
- `apps/desktop/scripts/copy-remote-host-service.ts`
- `apps/desktop/scripts/check-runtime-dependencies.ts`
- `apps/desktop/scripts/validate-native-runtime.ts`
- `apps/desktop/src/main/lib/remote-ide-connector.ts`（仅 import 与 `resolveRuntimeLocations`）
- `apps/desktop/package.json`（scripts）

新增：
- `packages/host-service/scripts/runtime-build-manifest.ts`
- `packages/host-service/scripts/yanhuo-linux-runtime-pack.ts`
- `apps/desktop/scripts/check-remote-host-runtime.ts`
- `apps/desktop/scripts/copy-remote-host-service.test.ts`
- `apps/desktop/scripts/build-isolated-test-edition.ts`
- `apps/desktop/src/main/lib/remote-host-runtime-manifest.ts`
- `docs/yanhuo-build-runtime-audit.md`（本文件；在任务 worktree 与共享工作区 `docs/` 各一份）

构建输出（未纳入版本控制）：
- `paradev-build/packages/host-service/dist/{host-service.js,host-worker.js,build-manifest.json,chat-migrations/}`
- `paradev-build/packages/pty-daemon/dist/{pty-daemon.js,build-manifest.json}`
- `paradev-build/apps/desktop/dist/resources/remote-host/`
- `paradev-build/.yanhuo-build/yanhuo-linux-stage-20261219/` 与 `.tgz`、构建日志
- `paradev-build/apps/desktop/.cache/yanhuo-electron-test-20261219/`（`dist/`、`release/win-unpacked/`、`BUILD-MANIFEST.json`、`SHA256SUMS.txt`）
