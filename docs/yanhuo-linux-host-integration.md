# Yanhuo Linux 真机联调环境与远程基础设施（子 Agent 2）

- **状态**：**READY（共享联调环境已启动并保持运行）**
- **最近更新**：2026-12-19 21:26（Asia/Shanghai）
- **适用范围**：仅限已授权的非生产 Linux 测试机；**未改动**任何生产服务配置，**未开放**任何公网端口，**未调用**真实付费模型。
- **原始实测证据**：
  - Level 3 全量 46 项脱敏 JSON：`docs/yanhuo-linux-level3-report-20261219.json`（`46/46 PASS`）
  - 真实交互终端 PTY 8 项脱敏 JSON：`docs/yanhuo-linux-pty-report-20261219.json`（`8/8 PASS`）
  - P1-2 清理/停止负向自测 JSON：`docs/yanhuo-linux-preflight-selftest-20261219.json`（`8/8 PASS`）
  - 详细报告：`docs/yanhuo-linux-real-test-report-20261219.md`

> 本文件不包含任何真实密钥、私钥、公网 IP 或完整主机名。连接所需的随机 PSK 只在测试机本地 `/tmp/yanhuo-level3-linux/state/host.env`（`chmod 600`）中，**禁止复制进仓库/报告/聊天**。

---

## 1. 共享联调环境连接方式（供子 Agent 3 / 子 Agent 4 直接复用）

### 1.1 当前运行实例（只读状态）

| 项目 | 值（已脱敏） |
| --- | --- |
| 已授权测试机 | SSH 配置别名 `yanhuo001.boxd`（`boxd machine exec yanhuo001` 亦可），非 root 用户 `boxd`（`uid=1000`） |
| 系统 | Ubuntu 24.04.5 LTS，`Linux 6.18.0+ x86_64`，Node `v24.22.2`，Git 2.43.0，SQLite 3.45.1 |
| 隔离测试根目录 | `/tmp/yanhuo-level3-linux`（仅属主可读写；带 `.yanhuo-test-root.json` 归属标识） |
| Host Service 监听 | **仅回环** `127.0.0.1:14879`（`SSH 隧道`访问，公网不可达） |
| 机器身份 `machineId` | `linux-l4-dev-01`（`HOST_CLIENT_ID`，供桌面端多机选择/权限隔离使用） |
| 认证 | `Authorization: Bearer <HOST_SERVICE_SECRET>`（WS 用 `?token=<secret>`）；随机 48 hex PSK 在测试机 `state/host.env` |
| 回环模拟模型 | `http://127.0.0.1:33679/v1`（仅监听回环，OpenAI-compatible，流式 SSE） |
| 模型 Provider 配置 | `/tmp/yanhuo-level3-linux/state/mock-providers.json`（由 Host 以 `YANHUO_CODER_PROVIDERS_PATH` 注入） |
| 进程（会随重启变化，用 `check` 查看） | host-service pid `1137897`；pty-daemon pid `1137934`；mock-provider pid `1137987` |

**获取当前 PSK（在 Windows 本机执行，不要把输出写入共享文档）**：

```powershell
ssh yanhuo001.boxd "grep '^HOST_SERVICE_SECRET=' /tmp/yanhuo-level3-linux/state/host.env | cut -d= -f2"
```

**建立 SSH 本地端口转发（把远端回环 14879 映射到本机回环，不开放任何公网端口）**：

```powershell
ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -L 127.0.0.1:14879:127.0.0.1:14879 yanhuo001.boxd
```

保持该命令运行后，Windows 本机（桌面端 / Bot / curl）即可访问 `http://127.0.0.1:14879`：
- `GET /trpc/health.check` 需 Bearer（不带/带错 token 访问受保护接口返回 `401`；已实测隧道内 `project.list`、`chat-v3/trpc/listSessions` 未授权 `401`、错误 token `401`、正确 token `200`）。
- WebSocket：`ws://127.0.0.1:14879/chat-v3/sessions/<sessionId>/stream?token=<PSK>&deltas=text,tool_input,terminal,background`；终端：`ws://127.0.0.1:14879/terminal/<terminalId>?workspaceId=<wsId>&token=<PSK>&seq=new`。
- 若桌面端使用其自带的 SSH 远程通道配置（`remote-ssh-relay-bridge` 等），使用同一 SSH 别名 `yanhuo001.boxd` 即可；**不要**使用生产主机别名（如 `fra`）。

**状态检查 / 启停（在测试机上执行；仅由子 Agent 2 或主 Agent 授权后执行 stop/clean）**：

```bash
ssh yanhuo001.boxd
cd /tmp/yanhuo-level3-linux
bash level3-linux-preflight.sh check     # 校验归属/进程身份/仅回环监听/鉴权/pty-daemon/mock/哈希
# 重启（保持同一端口/机器 ID/模拟模型端口）：
bash level3-linux-preflight.sh stop
LEVEL3_HOST_PORT=14879 LEVEL3_MACHINE_ID=linux-l4-dev-01 LEVEL3_MOCK_PORT=33679 bash level3-linux-preflight.sh start
```

### 1.2 给子 Agent 3（桌面 Level 4）的提示

- 环境已就绪：可用 `127.0.0.1:14879` + 隧道 + PSK 直连；`machineId=linux-l4-dev-01`。
- 共享 Host 的初始数据库为空（`state/db/host.db`）；桌面端可自行通过 `project.create`（`mode.kind="importLocal"`）+ `workspaces.create`（`checkout="local"`）注册 Linux 工作区。测试机 `/tmp/yanhuo-level4-desktop/project-b` 已存在（其他 Agent 创建），**共享 Host 未触碰它**；请使用你自己的 Project B 目录，避免与共享状态互相影响。
- 真实交互终端已可用（`pty-daemon.js` + Linux `@lydell/node-pty` 预编译二进制已部署验证）；终端 API 见 `level3-linux-pty-terminal.mjs`。
- **不要**在同一台测试机上以相同 `ORGANIZATION_ID` 再启动第二个 Host（`pty-daemon` socket 路径按 org 计算，会复用/干扰共享 daemon）。如需自行起隔离 Host 做对照测试，请设置唯一 `LEVEL3_ORGANIZATION_ID`。
- **禁止清理/重启共享环境**，直到主 Agent 明确通知结束联调。

### 1.3 给子 Agent 4（Bot Level 5）的提示

- 共享 Host 的完整 HTTP/WS 接口面已就绪：`/trpc/*`（superjson）、`/chat-v3/trpc/*`（纯 JSON）、`/chat-v3/sessions/:id/stream`（WS）、`/terminal/*`（REST + WS）、`/events`。
- 关键调用（详见 `docs/yanhuo-coder-level3-linux-real-20261219.md` 第 15.6 节）：
  - 会话：`createSession`、`prompt`、`setMode`、`setConfigOption`、`respondToApproval`、`cancelTurn`、`getSession`、`getItems`
  - 引擎：`agents.yanhuoCoderEngineGet` / `Probe` / `Set`（共享 Host 默认 `builtin`；需要 CLI 时调用 `yanhuoCoderEngineSet({mode:"cli", customCliPath:"/tmp/yanhuo-level3-linux/bin/yanhuo"})` 或走 `yanhuoCoderEngineProbe`）
- 模拟模型支持确定性工具触发，便于审批/取消联调（只在本回环 mock 生效）：
  - 消息包含 `MOCK_CMD:<shell command>` → 模型发起 `run_command` 工具调用；
  - 消息包含 `MOCK_WRITE:<path>|<text>` → 模型发起 `write_file` 工具调用；
  - 其余文本 → 流式回显 `MOCK_REPLY:<你的消息>`。
- 共享 Host 使用独立随机 PSK；Bot 侧如果经 `controld`/`relayd` 接入，请把目标 Host 指向上面的 SSH 隧道入口或由主 Agent 统一分配，不要改动生产 relay 配置。
- 当前测试机上**未部署** `yanhuo-remote-v2` 的 `hostd/relayd/controld` 真实远程通道；若 Level 5 需要真实消息平台通道，属于未验证项，请按任务 brief 用隔离测试入口验证后端调用链并明确标注。

---

## 2. 已部署产物与哈希（运行中二进制核对一致）

| 工件 | 远端路径 | 大小 | SHA-256 |
| --- | --- | --- | --- |
| 独立 CLI（候选 `dist-candidate-20261219/linux-x64`） | `/tmp/yanhuo-level3-linux/bin/yanhuo` | `91,236,320` B | `6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961` |
| Host Service bundle（v2.0.12） | `host-runtime/host-service.js` | `7,282,234` B | `24e9a670e3b7b93edd07cd498234408875e5c9695296d5acb65578d8a656f04e` |
| Host Worker | `host-runtime/host-worker.js` | `751,111` B | `d22c2bbf3039a51d7fe219551bb8f539243dd3b5aa0b334ee25b7f21cebb4196` |
| pty-daemon（v0.3.8） | `host-runtime/pty-daemon.js` | `235,341` B | `f4be1725ea3dcb31f4e0f671d7a70dad88a58a2e16b4f0ce147b92875505b199` |
| 运行时依赖 | `host-runtime/node_modules/` | — | 8 个外部包：`better-sqlite3@13.2.0`（SQLite 3.54.1）、`@xterm/headless@6.1.0-beta.313`、`@lydell/node-pty@1.2.0-beta.18`（含 `node-pty-linux-x64` 预编译）、`@parcel/watcher@2.5.6`、`@agentclientprotocol/claude-agent-acp@0.107.0`、`@agentclientprotocol/codex-acp@2.13.0`、`pi-acp@0.0.34`、`node-pty`（alias） |
| 迁移 | `host-runtime/drizzle/`（39 个迁移 + `_journal.json`）、`host-runtime/chat-migrations/`（6 个迁移 + `_journal.json`） | — | 已由 `build-manifest.json` / `stage-manifest.json` 摘要校验 |
| Agent 模板 | `host-runtime/agent-templates/` | — | 目录摘要 `d715a768093470c44591d794e7358452d9b8a26c01b85ef8e8e160fa698a6fb6` |

- 上述 Host/Worker/pty-daemon 产物来自子 Agent 1 更新后的 `paradev-build/packages/host-service/scripts/level3-linux-stage.ts`（基于 `packages/host-service/dist` 与 `packages/pty-daemon/dist` 的 `build-manifest.json` 校验后打包，含 `agent-templates/` 与 `runtime-dependencies`）。
- `preflight` 与 `check` 每次都会重新计算并比对 `host-runtime/build-manifest.json`（标记 `yanhuoCoderEngineProbe`、`yanhuoCoderEngineSet`、`strictResume` 必须为 `true`）以及根目录 `stage-manifest.json` 中的 host/worker/pty-daemon/迁移/agent-templates/package.json 摘要，任一不一致即失败。
- 后续若子 Agent 1 更新产物：在 Windows 侧重新 `bun run scripts/level3-linux-stage.ts --out-dir .level3-linux-stage-<tag>`，再执行 `level3-linux-deploy.ps1 -StageDir <该目录>` 即可热替换（脚本会先校验归属并停止旧的已归属实例）。

---

## 3. 部署 / 启停 / 检查 / 清理脚本

全部位于 `paradev-build/packages/host-service/scripts/`（本次新增/修改的文件均属子 Agent 2 负责范围）：

| 脚本 | 运行位置 | 作用 |
| --- | --- | --- |
| `level3-linux-stage.ts` | Windows（`bun run`） | 构建/校验 Linux 运行包（子 Agent 1 已接入 `runtime-build-manifest.ts`；子 Agent 2 补充了 **P1-2 `--out-dir` 删除防护**：仅允许 `.level3-linux-stage*` / `yanhuo-linux-stage-*` 命名，拒绝根目录/仓库/家目录/符号链接，非空无 `.yanhuo-stage-root.json` 标识的目录拒绝递归删除） |
| `level3-linux-deploy.ps1`（新增） | Windows（PowerShell 5.1+） | 本地哈希校验 → 打包 `host-runtime.tar`（测试机无 `gzip`，故用未压缩 tar）→ `scp`（自带重试）→ SSH 执行守卫式部署脚本：拒绝非空无归属根目录、LF 归一化、替换 `host-runtime`、`npm install --omit=dev`、运行 `preflight` |
| `level3-linux-preflight.sh` | Linux 测试机 | `preflight / start / check / stop / clean / selftest` 全生命周期管理（本次按 P1-2 全面加固） |
| `level3-linux-real-integration.mjs` + `level3-linux-real-integration.sh` | Linux 测试机 | 原 46 项 Level 3 回归（保留全部断言）；新增：启动时校验根目录归属标识、在每个 `run-*` 写入 `.yanhuo-test-run.json`、每轮随机 `ORGANIZATION_ID` 避免复用共享 daemon、结束时按 `YANHUO_TEST_ENV_ID` 精确清理本轮的 `pty-daemon` |
| `level3-linux-pty-terminal.mjs`（新增） | Linux 测试机 | 真实远程交互终端 8 项验收（见第 5 节） |
| `level3-linux-mock-provider.mjs`（新增） | Linux 测试机 | 回环 OpenAI-compatible 模拟模型服务（供共享联调环境使用；支持 `MOCK_CMD` / `MOCK_WRITE` 工具调用触发） |

### 3.1 生命周期命令（测试机）

```bash
cd /tmp/yanhuo-level3-linux
bash level3-linux-preflight.sh preflight   # 环境/CLI/运行包哈希/依赖预检
LEVEL3_HOST_PORT=14879 LEVEL3_MACHINE_ID=linux-l4-dev-01 LEVEL3_MOCK_PORT=33679 \
  bash level3-linux-preflight.sh start     # 启动 Host + pty-daemon + 模拟模型（仅回环）
bash level3-linux-preflight.sh check       # 归属/身份/回环绑定/鉴权/daemon/mock/哈希
bash level3-linux-preflight.sh stop        # 仅停止身份校验通过的已归属进程
bash level3-linux-preflight.sh clean       # 仅删除带归属标识的 state/ 与 run-*/；拒绝任何无归属非空目录
LEVEL3_SELFTEST_REPORT=preflight-selftest-report.json bash level3-linux-preflight.sh selftest
```

### 3.2 P1-2 加固要点（部署与清理安全）

1. **根目录约束**：`LEVEL3_ROOT_DIR` 必须是绝对规范化路径、直接位于 `/tmp` 下、目录名匹配 `^yanhuo-[a-z0-9][a-z0-9._-]*$`、禁止 `.`/`..` 片段与符号链接；根目录必须带 `.yanhuo-test-root.json`（`magic=yanhuo-linux-test-root`、`schemaVersion=1`、`rootDir` 必须与规范化路径一致）。**非空且无标识的目录一律拒绝操作**（`preflight/start/check/stop/clean` 全部拒绝）。
2. **清理仅限可证明归属的目录**：`clean` 只会处理 `state/` 与 `run-*`，且必须带各自的归属标识（`state/.yanhuo-test-owned.json` 或 `run-*/.yanhuo-test-run.json`，含匹配的 `magic` 与 `rootDir`）。任何候选目录若为符号链接、规范化后逃逸根目录、或为**非空无归属目录**，`clean` 先整体校验后直接拒绝并**不删除任何内容**（保留哨兵文件）。空的无归属 `state/`/`run-*` 仅用 `rmdir` 删除空目录。所有删除均在删除前二次校验规范化路径包含关系与标识文件，并使用 `rm -rf --one-file-system`。
3. **停止进程前核实身份**：`start` 时记录 `host.pid.meta.json`（`pid`、`/proc/<pid>/stat` 第 22 列 `startTime`、`envId`、`script`、`uid`）并向 Host/pty-daemon/mock 注入每实例随机 `YANHUO_TEST_ENV_ID`。`stop` 只有在 `startTime` 与记录一致、cmdline 指向本根目录的 `host-service.js`/`pty-daemon.js`/`level3-linux-mock-provider.mjs`、`/proc/<pid>/environ` 含匹配的 `YANHUO_TEST_ENV_ID` 且 uid 一致时才发送信号；任一不匹配即**拒绝并保留 PID 文件**，避免 PID 复用或误杀无关进程。`pty-daemon` 按 env token + cmdline 精确回收，并清理其 `--socket=/tmp/superset-ptyd-*.sock`。
4. **根目录保留**：`clean` 不会删除根目录本身、`bin/`、`host-runtime/` 与根标识文件；如需彻底移除测试根目录，须由人工/主 Agent 明确授权后单独处理。
5. **负向自测（`selftest`，8/8 PASS）**：
   - `T1` 非空无归属根目录被拒绝，哨兵 `sentinel.txt` 保留；
   - `T2` 非空无归属 `run-*` 被拒绝，哨兵与已归属 `state/` 均未删除；
   - `T3` `state` 为指向外部目录的符号链接时被拒绝，外部目标哨兵保留；
   - `T4` 仅删除带标识的 `state/` 与 `run-*/`、空的无归属 `run-*/`，保留根标识与未托管文件；
   - `T5` PID 指向无关进程（cmdline/env 不匹配）时 `stop` 拒绝且不发送信号，进程仍存活、PID 文件保留；
   - `T6` PID 复用（`startTime` 不匹配）时 `stop` 拒绝且不发送信号；
   - `T7` `/`、含 `..` 路径、非 `yanhuo-*` 名称、嵌套目录、符号链接根目录全部被拒绝；
   - `T8` 根标识 `rootDir` 不匹配时被拒绝。
   - 真实根目录复测：手工创建 `run-sentinel-negative/keep.txt`（无标识）后执行 `clean` 返回 `rc=1` 且哨兵保留、`state/` 未删除；移除哨兵后 `clean` 仅删除 8 个已归属目录（1 个 `state` + 7 个 `run-*`），根标识保留。

---

## 4. 运行环境隔离与安全约束

- **环境白名单**：Host 以 `env -i` 启动，仅保留 `PATH/LANG/LC_ALL/NODE_ENV/HOME/XDG_*/SUPERSET_HOME_DIR/PARADEV_HOME_DIR/YANHUO_CODER_HOME/HOST_DB_PATH/HOST_MIGRATIONS_FOLDER/SUPERSET_CHAT_V3_MIGRATIONS/HOST_SERVICE_SECRET/ORGANIZATION_ID/HOST_CLIENT_ID/AUTH_TOKEN/SUPERSET_API_URL/PORT/SUPERSET_HOST_AUTO_UPDATE/SUPERSET_AGENT_TEMPLATES_DIR/YANHUO_CODER_PROVIDERS_PATH/YANHUO_TEST_ENV_ID`；父进程中的 `YANHUO_CODER_PROVIDERS`、`YANHUO_CODER_PROVIDERS_PATH`、`YANHUO_MODEL_PROXY_PROVIDERS*`、`OPENAI_API_KEY` 等全部剥离（Level 3 用例 `ISO-ENV-WHITELIST` 实测诱饵请求数 `0`）。
- **独立状态**：`HOME=$ROOT/state/home`、`SUPERSET_HOME_DIR/PARADEV_HOME_DIR=$ROOT/state/superset`、`YANHUO_CODER_HOME=$ROOT/state/coder-home`、`HOST_DB_PATH=$ROOT/state/db/host.db`；不读写测试机真实 `$HOME`。
- **仅回环绑定**：Host 监听 `127.0.0.1:14879`，pty-daemon 与 mock-provider 均只监听回环；`check` 用 `ss -ltnp` 校验无 `0.0.0.0`/`::` 监听；未使用 boxd `proxy`/`domain` 发布任何公网端口。
- **鉴权**：所有 `/trpc/*`、`/chat-v3/*`、`/terminal/*`、`/events` 等受保护路由要求 Bearer/WS token；`health.check` 为公开健康端点（仅返回状态/PID/版本，不带敏感信息）。未授权与错误 token 均为 `401`（实测 Level 3 的 A5/A6/A7 与隧道路径）。
- **不触碰生产**：仅操作测试机 `/tmp/yanhuo-level3-linux` 下的隔离目录；未修改生产服务器、未改动正式桌面安装目录、未执行 `git commit/push/reset`。

---

## 5. 实测结果摘要

| 套件 | 结果 | 证据 |
| --- | --- | --- |
| 真实 Linux Level 3（Host Service + Chat Runtime + ACP + 候选 CLI） | **46/46 PASS**，`FAIL=0`，诱饵 mock 请求 `0`，目标 mock 请求 `42` | `docs/yanhuo-linux-level3-report-20261219.json` |
| 真实 Linux 交互终端 PTY（`pty-daemon` + `@lydell/node-pty`） | **8/8 PASS**，零残留归属进程 | `docs/yanhuo-linux-pty-report-20261219.json` |
| P1-2 清理/停止负向自测 | **8/8 PASS** | `docs/yanhuo-linux-preflight-selftest-20261219.json` |
| 真实根目录哨兵负向 & 归属清理 | **PASS**（`clean` 拒绝无归属目录并保留哨兵；归属目录清理后零残留） | 本文件第 3.2 节 |
| 隧道鉴权实测（Windows→SSH 隧道→Linux Host） | 未授权 `401`、错误 token `401`、正确 PSK `200` | 本文件第 1.1 节 |

**明确未覆盖/限制**：`linux-arm64` 无实机（`NOT TESTED`）；真实付费模型未调用（按约束使用回环模拟）；测试机未部署 `yanhuo-remote-v2` 真实 Bot 远程通道（Level 5 真实消息平台未验证）；桌面 Electron Level 4 真实 UI 联调由子 Agent 3 使用本环境继续完成。

---

## 6. 目录与交付件清单

```text
/tmp/yanhuo-level3-linux/                     # 测试机隔离根（属主 boxd，700）
├── .yanhuo-test-root.json                    # 根归属标识（600）
├── bin/yanhuo + bin/build-manifest.json      # 候选 CLI 与 manifest
├── host-runtime/                             # host-service.js / host-worker.js / pty-daemon.js
│   ├── build-manifest.json                   #   agent-templates/ drizzle/ chat-migrations/ package.json
│   └── node_modules/                         #   npm install --omit=dev 结果
├── level3-linux-preflight.sh                 # 生命周期 + 负向自测
├── level3-linux-real-integration.{mjs,sh}    # 46 项 Level 3 回归
├── level3-linux-pty-terminal.mjs             # 8 项 PTY 终端验收
├── level3-linux-mock-provider.mjs            # 回环模拟模型
├── stage-manifest.json                       # 构建清单与摘要
├── state/                                    # 运行时状态（host.env 含 PSK，600；不进入报告）
└── run-*/                                    # 仅由测试脚本创建（带 .yanhuo-test-run.json），clean 可回收
```

新增/修改交付文件（主工作区 `docs/` 与 `paradev-build/packages/host-service/scripts/`）：
- `docs/yanhuo-linux-host-integration.md`（本文件）
- `docs/yanhuo-linux-real-test-report-20261219.md`
- `docs/yanhuo-linux-level3-report-20261219.json`
- `docs/yanhuo-linux-pty-report-20261219.json`
- `docs/yanhuo-linux-preflight-selftest-20261219.json`
- `paradev-build/packages/host-service/scripts/level3-linux-stage.ts`（P1-2 出目录防护）
- `paradev-build/packages/host-service/scripts/level3-linux-preflight.sh`（P1-2 生命周期加固 + 归属/身份/mock 支持 + selftest）
- `paradev-build/packages/host-service/scripts/level3-linux-real-integration.mjs`（根归属校验 + run 标识 + 随机 ORG + 清理本轮 daemon）
- `paradev-build/packages/host-service/scripts/level3-linux-deploy.ps1`（新增部署脚本）
- `paradev-build/packages/host-service/scripts/level3-linux-pty-terminal.mjs`（新增真实终端验收）
- `paradev-build/packages/host-service/scripts/level3-linux-mock-provider.mjs`（新增回环模拟模型）

---

## 7. 2026-12-19 22:00 环境异常与恢复记录（只报告事实）

### 7.1 异常现象（已核实）

- 测试机时间 **14:00:03 UTC（Asia/Shanghai 22:00:03）**：`/tmp/yanhuo-level3-linux/bin` 目录 mtime 变为 `14:00:03.888Z`，其中 **`bin/yanhuo` 被删除**（仅剩 `bin/build-manifest.json`）；根目录/`host-runtime/`/`state/`/脚本/归属标识均未被删除，Host 进程本身未被停止或重启。
- Host 日志 `14:00:03.857Z` 与 `14:00:03.966Z` 各出现一次 `[acp] acp agent exited (code null)`（对应两个 `yanhuo acp` 子进程被终止）。
- 之后 Host 无法启动新 CLI 会话，返回 `Standalone Yanhuo Coder CLI engine is selected but unavailable (Yanhuo CLI executable was not found at "/tmp/yanhuo-level3-linux/bin/yanhuo"...)`（未静默回退 builtin）。

### 7.2 恢复操作（2026-12-19 22:24–22:25 Asia/Shanghai）

- 来源：`paradev-build/.yanhuo-build/yanhuo-linux-stage-20261219/bin/yanhuo`（tarball `yanhuo-linux-stage-20261219.tgz` SHA-256 `63df780c47981f896d2f8ceaae9c78b5d509c0db65748c4f640b200037d56276`，与主 Agent 指定一致）。
- 上传至测试机临时文件校验后原子替换（`install -m 700` + `mv -f`），临时文件已删除：
  - 恢复路径：`/tmp/yanhuo-level3-linux/bin/yanhuo`
  - 大小：`91,236,320` B
  - SHA-256：`6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961`（与期望一致）
  - `bin/yanhuo --version` → `yanhuo 0.2.0`
- 未重启/未清理共享环境任何进程或测试数据（Host、pty-daemon、mock 均保持原 PID 连续运行）。
- 只读校验：`preflight` **PASS**（运行包哈希/依赖/CLI 哈希全部通过）；`check` **PASS**（根归属标识、PID 身份、仅回环监听 `127.0.0.1:14879`、未授权 `401`、pty-daemon、mock、哈希均通过）。
- 运行中哈希未变：`host-service.js` `24e9a670…`、`host-worker.js` `d22c2bbf…`、`pty-daemon.js` `f4be1725…`。
- 进程状态：host-service PID `1137897`（`127.0.0.1:14879`，`machineId=linux-l4-dev-01`，自 13:24:44 UTC 起连续运行）；pty-daemon PID `1137934`（父进程为 Host）；mock-provider PID `1137987`（`127.0.0.1:33679`）；新探测会话的 `yanhuo acp` 子进程 PID `1142463`（父进程 Host）。
- 真实新会话/ACP 探测（详见 `docs/yanhuo-linux-restore-probe-20261219.json`）：
  - `agents.yanhuoCoderEngineGet`：`mode=cli`、`customCliPath=/tmp/yanhuo-level3-linux/bin/yanhuo`、`machineId=linux-l4-dev-01`；
  - `agents.yanhuoCoderEngineProbe`：`ok=true`，`resolvedPath` 正确、`version=0.2.0`、`platform=linux`、发现 2 个 mock 模型，7 项诊断（`cliExists/version/doctor/acpInitialize/provider/models/sessionCreate`）全部 `pass`；
  - 新建真实工作区/CLI 会话 `chatSessionId=3a00ae75-10eb-4213-aaef-cd4385e36126`、`harnessSessionId=yc-01187c8430ff0441`，状态 `idle`；Host 下真实子进程 `1142463`，`/proc/1142463/exe=/tmp/yanhuo-level3-linux/bin/yanhuo`，cmdline `/tmp/yanhuo-level3-linux/bin/yanhuo acp`；
  - 发送 prompt `RESTORE_PROBE_7edee3da hello-cli-restored`：经历 `running` 后回到 `idle`，收到回环 mock 回复 `MOCK_REPLY:RESTORE_PROBE_7edee3da hello-cli-restored`（事件数 19）。
  - 探测新增的隔离项目/工作区位于 `/tmp/yanhuo-level3-linux/state/probe-restore-7edee3da/repo`（仅新增，不影响既有工作区/会话数据）。

### 7.3 22:00 改动来源的可见证据（仅报告、不追责）

- **时间线高度相关**：UTC `13:59:50.704` 写入 `/tmp/yanhuo-level5-bot/project-b/level5-marker-85012.txt`（该目录为 Level 5 Bot 场景创建，git 初始提交作者 `level5 <level5@local>`，13:37:07 UTC）；`13:59:50.709` mock.log 记录第 5 次 chat 请求；随后 `14:00:03.857/.966` 两个 `yanhuo acp` 进程退出、`14:00:03.888` `bin/yanhuo` 被删除。即删除发生在 Level 5 场景写入标记文件后约 13 秒。
- **行为特征**：只删除了 `bin/yanhuo` 并终止了 `yanhuo acp` 进程，未删除测试根目录、Host、pty-daemon、mock 或数据库；与“某测试收尾/清理逻辑按 CLI 路径或进程名清理 `yanhuo acp` 与临时 CLI 二进制”一致，而非运维清理整个 `/tmp/yanhuo-level3-linux`。
- **无法进一步定位的责任主体**：`/home/boxd/.bash_history` 最后修改时间为 2026-12-04（非交互式 SSH 命令不写入 history，无 22:00 记录）；`/var/log/auth.log` 对当前用户不可读（无输出）；`/tmp` 与 `/home/boxd` 下在 13:59–14:01 UTC 未留下含删除命令的脚本；Host 日志无对外操作者标识。可确认不是共享 Host/pty-daemon/mock 自身行为（三者 PID/启动时间未变、日志无重启），也不是 `/home/boxd/.yanhuo-ide` 下另一独立 Host（PID `1139828`，13:48:42 UTC 启动，未被停止）的进程退出所致；结合时间线，**最可能是其他 Agent 的 Level 5 测试收尾/清理脚本（或其执行的 SSH/boxd 命令）在清理时误删了共享环境的 `bin/yanhuo` 并终止了 `yanhuo acp`**。建议其他 Agent 的清理逻辑只回收自己创建的目录/进程，不要按通用名称 `yanhuo acp` 或共享路径清理。
