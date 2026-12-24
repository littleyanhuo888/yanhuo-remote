# Yanhuo Coder v0.2.0 — Level 3 真实 Linux Paradev Host Service 端到端联调验收报告

- **验收日期**：2026-12-19
- **目标能力层级**：**Level 3**（真实 Linux `Paradev Host Service` → `Chat Runtime` → `ACP Adapter` → 独立候选 Linux `yanhuo acp` → Linux 真实工作区文件、终端、Git）
- **总体结论**：**`PASS`（`46/46 PASS`，`0 FAIL`，`0 BLOCKED`，`0 SKIPPED`，`0 NOT TESTED`；非目标诱饵模型请求计数 `0`）**
- **当前真实能力层级认定**：**已真正达到 Level 3（仅限 `linux-x64`；`linux-arm64` 仍为 `NOT TESTED`）**；**Level 4（Windows 桌面 IDE 真实远端接管）与 Level 5（Bot 通过已有远程通道控制同一台 Linux 机器）仍为 `NOT TESTED` / 未验收，不得以本报告声称 Level 4/5 已完成。**
- **原始脱敏机器可读 JSON 报告**：`docs/yanhuo-coder-level3-linux-report-20261219.json`

---

## 0. 组件边界与数据流核对（防混淆声明）

本轮严格区分仓库中 5 个独立组件，未将直接调用 `yanhuo acp`（Level 1/2）重复计入 Level 3，也未混淆 `yanhuo-remote-v2` 与 `Paradev Host Service`：

| 组件 | 源码位置 | 本轮职责与状态 |
| --- | --- | --- |
| **Paradev Host Service** | `paradev-build/packages/host-service` (`src/serve.ts`) | **本轮真实部署并运行在云端 Linux x64 实机上**（`node host-service.js`，v2.0.12）。提供 `/trpc/*`（健康检查、项目/工作区注册、双引擎配置与探活）、`/chat-v3/trpc/*` 与 WebSocket `/chat-v3/sessions/:id/stream` |
| **Chat Runtime + ACP Adapter** | `paradev-build/packages/chat-runtime` | 内嵌于 `host-service.js`；负责 `chat.db` 持久化日志、WebSocket 增量流式推送、审批/取消状态机，以及通过 `AcpAdapter` 管理 `yanhuo acp` 子进程 |
| **独立 `yanhuo` CLI** | `yanhuo-coder/dist-candidate-20261219/linux-x64/yanhuo` | **本轮由真实 Linux Host Service 自动拉起为 `yanhuo acp` 子进程**（v0.2.0 候选产物 `6b6aa917...`），执行模型推理、文件/命令工具、本地会话持久化和 P1-2 父进程退出子进程树清理 |
| **`yanhuo-remote-v2` `hostd` / `relayd` / `controld`** | `yanhuo-remote-v2/` | 远程中继、组织/机器鉴权、远程代理与 Bot 通道控制面；**本轮未部署到测试机，属于 Level 4 / Level 5 范围** |
| **桌面端 IDE (`apps/desktop`)** | `paradev-build/apps/desktop` | Windows 桌面前端与主进程；**本轮未修改，属于 Level 4 范围** |

本轮实测完整链路：

```text
Linux 独立测试客户端 (HTTP tRPC + Real WebSocket /chat-v3/sessions/:id/stream)
    ↓  127.0.0.1:<ephemeral-port> (Bearer 随机 PSK 鉴权)
真实 Linux Paradev Host Service (node host-service.js, v2.0.12)
    ↓  Chat Runtime (better-sqlite3 host.db + chat.db) / AcpAdapter
Linux 候选独立 CLI 子进程 (/tmp/yanhuo-level3-linux/bin/yanhuo acp, v0.2.0)
    ↓  仅指向隔离回环目标 Mock SSE (127.0.0.1:<targetPort>/v1；诱饵 Mock 请求=0)
Linux 真实临时 Git 工作区（文件读/写/改、中文空格路径、/bin/sh 三层进程树、Git）
```

---

## 1. 实际 Linux 测试环境

使用此前已授权的非生产云端 Linux 测试机（`boxd` 托管隔离测试环境；通过受控 `boxd machine cp` / `boxd machine exec` 执行，未改动任何生产服务、未开放任何公网端口）：

| 项目 | 实测值（已脱敏） |
| --- | --- |
| 主机标识 | `<redacted-host>`（运行用户非 root，`uid=1000`） |
| 发行版 | `Ubuntu 24.04.5 LTS`（`VERSION_ID="24.04"`） |
| 内核与架构 | `Linux 6.18.0+ x86_64`（Node `platform=linux`, `arch=x64`） |
| glibc | `ldd (Ubuntu GLIBC 2.39-0ubuntu8.9) 2.39` |
| Node.js | `v24.22.2`（`/usr/local/bin/node`） |
| Python | `Python 3.12.3`（`/usr/bin/python3`，仅用于 preflight 端口分配与外部独立交叉校验） |
| Git | `git version 2.43.0`（`/usr/bin/git`） |
| SQLite | 系统 CLI `3.45.1`（`/usr/bin/sqlite3`）；`better-sqlite3@13.2.0` 内置 SQLite `3.54.1` |
| 隔离临时根目录 | `/tmp/yanhuo-level3-linux`（验收结束后已彻底删除并二次核查零残留） |

---

## 2. Host Service 依赖与最小可执行包构建方式

为避免上传整个 monorepo、桌面 `node_modules`、Git 历史或真实用户配置，新增了 4 个独立于桌面 Agent 共享文件的 Linux Level 3 工具脚本（均未覆盖 `level3-host-worker.ts`、`level3-linux-host-acceptance.mjs`、`packages/host-service/src/*` 或 `packages/host-service/dist/*`）：

- `paradev-build/packages/host-service/scripts/level3-linux-stage.ts` — 独立构建最小 Linux 运行包并严格校验候选 CLI 哈希
- `paradev-build/packages/host-service/scripts/level3-linux-preflight.sh` — Linux 环境预检与可重复 `preflight / start / check / stop / clean` 生命周期脚本
- `paradev-build/packages/host-service/scripts/level3-linux-real-integration.mjs` — 46 项真实 Linux Level 3 端到端验收执行器
- `paradev-build/packages/host-service/scripts/level3-linux-real-integration.sh` — 验收一键入口包装脚本

### 2.1 最小运行包组成与构建产物哈希

通过 `bun run scripts/level3-linux-stage.ts`（`Bun 1.4.3`, `target: "node"`, `format: "esm"`, `linguiMacroPlugin`）将真实生产入口 `src/serve.ts` 与 `src/workers/host-worker.ts` 打包至独立临时目录并压缩为 **1.84 MB**（`1,844,950` 字节）的 `host-runtime.tar.gz`：

| 工件 | 大小 | SHA-256 | 说明 |
| --- | --- | --- | --- |
| `host-runtime/host-service.js` | `7,282,234` B | `24e9a670e3b7b93edd07cd498234408875e5c9695296d5acb65578d8a656f04e` | 真实 `packages/host-service/src/serve.ts` 独立 ESM 产物（v2.0.12，包含桌面 Agent 最新 `strictResume` 与跨工作区归属修复） |
| `host-runtime/host-worker.js` | `751,111` B | `d22c2bbf3039a51d7fe219551bb8f539243dd3b5aa0b334ee25b7f21cebb4196` | 配套 Worker Thread 产物 |
| `host-runtime/drizzle/` | 39 个迁移 + `_journal.json` | — | Host Service SQLite 迁移（`0000`–`0038`） |
| `host-runtime/chat-migrations/` | 6 个迁移 + `_journal.json` | — | Chat Runtime SQLite 迁移（`0000`–`0005`） |
| `host-runtime/package.json` | 最小外部依赖清单 | — | 仅声明 2 个 Linux 运行期外部依赖：`better-sqlite3@13.2.0` + `@xterm/headless@6.1.0-beta.313`（在 Linux 实机通过 `npm install --omit=dev` 耗时 `682ms` 安装完成） |

> 注：经静态扫描与实机启动核实，原生外部模块中 `@parcel/watcher` 为延迟动态导入且有降级回退、`node-pty` / `pty-daemon` 仅用于独立终端 PTY 面板而非 Chat v3 ACP 链路（详见第 14 节说明）。

---

## 3. CLI 二进制及源码哈希（上传前后双校验）

本轮严格使用候选产物 `yanhuo-coder/dist-candidate-20261219/linux-x64/yanhuo`，**禁止并拒绝**旧版默认产物 `yanhuo-coder/dist/linux-x64/yanhuo`（`36a232a6...`）：

| 校验项 | 预期值（`build-manifest.json`） | 上传前本机校验 | 上传后 Linux 实机校验（`ENV-CLI-VERIFY`） | 结果 |
| --- | --- | --- | --- | --- |
| 路径 | `yanhuo-coder/dist-candidate-20261219/linux-x64/yanhuo` | 同左 | `/tmp/yanhuo-level3-linux/bin/yanhuo` | `PASS` |
| 版本 | `0.2.0` | `0.2.0` | `yanhuo 0.2.0` | `PASS` |
| 文件大小 | `91,236,320` B | `91,236,320` B | `91,236,320` B | `PASS` |
| 二进制 SHA-256 | `6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961` | 完全一致 | 完全一致 | `PASS` |
| `sourceHash` | `ac18182f0d8d20a7f0df06ece7c1ad09a8bfad9bce1a1bd62b68c8a89d13990d` | 完全一致 | 完全一致 | `PASS` |
| `bundleHash` | `6396265859430f11f97eda831fccbf84aeafb0f2f9bd1962bcdbbfc1aab4f6c9` | 完全一致 | 一致 | `PASS` |
| ELF 架构 | Linux x86-64 | — | `ELF 64-bit LSB executable, x86-64, dynamically linked, /lib64/ld-linux-x86-64.so.2` | `PASS` |

---

## 4. Host Service 实际进程信息

本次验收共真实拉起并优雅关闭/重启 **6 个独立 Linux `node host-service.js` 进程实例**（全部运行于隔离临时目录 `/tmp/yanhuo-level3-linux/run-*`，仅监听回环地址 `127.0.0.1:<port>`，`ss -ltnp` 校验 `0` 个 `0.0.0.0` / `::` 公网监听）：

| 阶段 | 真实 Linux PID | 回环监听端口 | 命令行 |
| --- | --- | --- | --- |
| 初始启动 (`A1`) | `1126174` | `127.0.0.1:38747` | `/usr/local/bin/node /tmp/yanhuo-level3-linux/host-runtime/host-service.js` |
| `A8` 重启恢复后 | `1126308` | `127.0.0.1:41611` | 同上（拉起真实候选 CLI 子进程 `PID 1126531`: `/tmp/yanhuo-level3-linux/bin/yanhuo acp`） |
| `E-POS` 恢复验证重启后 | `1126600` | `127.0.0.1:34239` | 同上（默认切回 `builtin` 后仍拉起真实 CLI `PID 1126824` 恢复原 CLI 会话） |
| `E-NEG-2` 删目录重启后 | `1126856` | `127.0.0.1:42917` | 同上 |
| `E-NEG-3` 不可用 `YANHUO_CODER_HOME` | `1127070` | `127.0.0.1:43555` | 同上 |
| `E-NEG-3` 恢复与 Section F 生命周期 | `1127300` | `127.0.0.1:38937` | 同上（F1–F8 CLI `PID 1127525`；F 强杀对照 CLI `PID 1127588`） |

---

## 5. 启动、迁移、鉴权与重启恢复结果（Section A：`8/8 PASS`）

| 用例 ID | 验收项 | 状态 | 关键实测证据 |
| --- | --- | --- | --- |
| `A1-HOST-PROCESS-LOOPBACK` | 真实 Linux 进程启动与回环监听 | `PASS` | `PID 1126174`，`ss -ltnp`: `LISTEN 0 511 127.0.0.1:38747 0.0.0.0:*`，无任何非回环监听 |
| `A2-SQLITE-MIGRATIONS` | SQLite 数据库迁移 | `PASS` | `host.db` 应用 `39` 个 Drizzle 迁移（13 张表）；`chat.db` 应用 `6` 个 Drizzle 迁移（`chat_sessions_local`、`chat_journal`、`chat_selections`、`chat_sync_state`、`__drizzle_migrations`） |
| `A3-HEALTH-CHECK` | 健康检查 `/trpc/health.check` | `PASS` | `HTTP 200`，`status: "ok"`，`pid: 1126174`，`version: "2.0.12"` |
| `A4-IDENTITY-WORKSPACE` | 机器身份与工作区注册 | `PASS` | `machineId: "linux-l3-host-b670843d"`；经 `/trpc/project.create` (`importLocal`) + `/trpc/workspaces.create` (`checkout: "local"`) 注册 3 个真实 Linux Git 仓库工作区（`workspaceA`/`B`/`C`） |
| `A5-AUTH-UNAUTH-REJECTED` | 无鉴权访问被拒绝 | `PASS` | `/trpc/agents.yanhuoCoderEngineGet`=`401`、`/trpc/project.list`=`401`、`/chat-v3/trpc/listSessions`=`401`、WS `/chat-v3/sessions/.../stream` 拒绝连接 |
| `A6-AUTH-WRONG-TOKEN-REJECTED` | 错误鉴权访问被拒绝 | `PASS` | 错误随机 Bearer Token 在 `/trpc/*` 与 `/chat-v3/trpc/*` 均返回 `401` |
| `A7-AUTH-VALID-TOKEN-OK` | 正确随机 PSK 鉴权成功 | `PASS` | 正确随机 48 hex PSK 在 Host tRPC、Chat v3 tRPC 与 WebSocket 全部成功（`200`） |
| `A8-HOST-RESTART-RECOVERY` | Host 重启后状态可恢复 | `PASS` | `SIGTERM` 停止 `PID 1126174` 并拉起新进程 `PID 1126308`，`mode: "cli"`、`customCliPath` 与 `3` 个已注册项目/工作区完整保留 |

---

## 6. CLI 探测、双引擎与 ACP/WebSocket 接入结果（Section B：`10/10 PASS`）

| 用例 ID | 验收项 | 状态 | 关键实测证据 |
| --- | --- | --- | --- |
| `B1-CLI-CONFIG-EXPLICIT` | 显式配置候选 CLI | `PASS` | `agents.yanhuoCoderEngineSet({ mode: "cli", customCliPath: "/tmp/yanhuo-level3-linux/bin/yanhuo" })` 成功持久化 |
| `B2-CLI-PATH-VERSION` | 校验执行文件路径与版本 | `PASS` | `resolvedPath="/tmp/yanhuo-level3-linux/bin/yanhuo"`，`version="0.2.0"`，`platform="linux"`，发现 2 个目标 Mock 模型 |
| `B3-PROBE-7-DIAGNOSTICS` | 七项诊断全部通过 | `PASS` | `cliExists=pass`、`version=pass`、`doctor=pass`、`acpInitialize=pass`、`provider=pass`、`models=pass`、`sessionCreate=pass` |
| `B4-PROBE-ZERO-HISTORY` | 连续探测零用户历史副作用 | `PASS` | 连续 2 次 `yanhuoCoderEngineProbe` 后 `$YANHUO_CODER_HOME/sessions/` 增量 `probe1Delta=0`、`probe2Delta=0` |
| `B5-DUAL-ENGINE-TOGGLE` | `builtin` / `cli` 双引擎区分与切换 | `PASS` | 可在 `builtin` (`builtinAvailable: false`) 与 `cli` (`customCliPath`) 间切换并准确回显 |
| `B6-CREATE-CLI-SESSION` | 创建独立 CLI 会话 | `PASS` | `chatSessionId="63285a89-5efb-4e7c-89df-63e105274aed"`、`harnessSessionId="yc-6e263f368b130f79"` |
| `B7-VERIFY-REAL-CLI-SUBPROCESS` | 真实 Linux `yanhuo acp` 子进程核验 | `PASS` | `ps` + `/proc/1126531/exe` 实证 `ppid=1126308`（Host PID），`exe=/tmp/yanhuo-level3-linux/bin/yanhuo`，`cmdline="/tmp/yanhuo-level3-linux/bin/yanhuo acp"` |
| `B8-ACP-INIT-SESSION-NEW` | ACP `initialize` 与 `session/new` 落盘 | `PASS` | `$YANHUO_CODER_HOME/sessions/yc-6e263f368b130f79/meta.json` 存在且 `cwd` 指向 `repo-alpha`；归属表 `yanhuo-coder-session-engines.json` 已记录 |
| `B9-MODEL-PROVIDER-EFFORT-WIRE` | 实际模型/provider/effort 线级核对 | `PASS` | `setConfigOption` 切换 `linux-l3-mock::linux-l3-m2` + `reasoning_effort=high`；目标 Mock 实际收到 `model="linux-l3-m2"`, `reasoning_effort="high"` |
| `B10-REAL-WS-STREAMING` | 真实 WebSocket 流式增量更新 | `PASS` | 订阅 `/chat-v3/sessions/:id/stream?deltas=text,tool_input,terminal,background`，收到 `40` 帧（含 `5` 帧渐进 `delta.type="text"`，时间跨度 `289ms`） |

---

## 7. 文件、终端与 Git 的远端实际证据（Section C：`8/8 PASS`）

全部操作均经由 **真实 Linux Host Service → Chat Runtime → ACP Adapter → `yanhuo acp`** 链路落在 Linux 临时 Git 仓库 `workspaces/repo-alpha` 上，且通过外部独立命令二次交叉核对：

| 用例 ID | 验收项 | 状态 | 实测远端证据 |
| --- | --- | --- | --- |
| `C1-FILE-CREATE` | 创建文件 | `PASS` | `write_file` 创建 `hello-l3.txt`，磁盘实测 `HELLO_L3_4eef037bd5f7b0b8` |
| `C2-FILE-READ` | 读取文件 | `PASS` | `read_file` 读取预置随机密钥文件 `seed-read.txt`，Mock 请求中 `tool` 消息精确收到磁盘内容 |
| `C3-FILE-EDIT` | 修改文件 | `PASS` | `edit_file` 原地改写 `hello-l3.txt` 为 `EDITED_L3_4eef037bd5f7b0b8` |
| `C4-MULTI-FILE-OPS` | 多文件操作 | `PASS` | 单轮依次创建 `multi/a.txt`、`multi/b.txt` 并修改 `multi/a.txt`，磁盘校验 `A_EDITED_b3d06f29cdc2` / `B_INIT_b3d06f29cdc2` |
| `C5-CHINESE-SPACE-PATHS` | 中文目录与空格路径 | `PASS` | 在 `中文 工作区目录/子目录 测试/验收 笔记.txt` 完成写、改、读，磁盘 UTF-8 实测 `已更新中文内容_f982b13d73ad`，无乱码 |
| `C6-LINUX-SHELL-IDENTITY` | `uname -s` / `pwd -P` / `hostname` | `PASS` | 工具输出与目标机真值完全匹配：`UNAME=Linux`、`PWD=realpath(repo-alpha)`、`HOST=<redacted-host>` |
| `C7-GIT-STATUS-REMOTE` | Git 状态查询 | `PASS` | CLI 执行 `git status --short` 返回 8 行变更（含 `hello-l3.txt`、`multi/` 等），与外部 `git status` 一致 |
| `C8-EXTERNAL-CROSS-CHECK` | 外部独立命令交叉校验随机标记文件 | `PASS` | 写入 `external-verify-marker.txt`（53 B），随后经由**独立的第二次 `boxd machine exec` 命令**（Host 已退出后）独立读取并校验 SHA-256 = `6ad3f9603e52a62c4dabab19aff906848bf25b4813d25c7a9134c516e6f836f2` 完全一致 |

---

## 8. 审批、取消与进程树清理结果（Section D：`8/8 PASS`）

| 用例 ID | 验收项 | 状态 | 关键实测证据 |
| --- | --- | --- | --- |
| `D1-APPROVAL-WRITE-ALLOW` | 允许单次写入 | `PASS` | `modeId="default"` 触发 `1` 次真实 `approval_request`；`respondToApproval(accept)` 后 `approved-write.txt` 落盘且内容匹配 |
| `D2-APPROVAL-WRITE-DENY` | 拒绝写入 | `PASS` | 触发 `1` 次真实 `approval_request`；`respondToApproval(decline)` 后 `denied-write.txt` 不存在 |
| `D3-APPROVAL-SAFE-SHELL` | 安全 shell 命令审批 | `PASS` | `run_command` 触发 `1` 次真实审批；允许后执行并写入 `safe-shell-marker.txt` |
| `D4-CANCEL-DURING-APPROVAL` | 等待审批期间取消 | `PASS` | 检测到挂起审批 `approval:call_write_28` 后调用 `cancelTurn`，会话恢复 `idle`，`cancel-during-approval.txt` 未创建 |
| `D5-CANCEL-DURING-MODEL-STREAM` | 模型流式输出期间取消 | `PASS` | 经真实 WS 收到首片 `MID_STREAM_BEGIN` 后调用 `cancelTurn`；会话恢复 `idle`，Mock 侧实测 `streamAbortedAtMock=true` |
| `D6-CANCEL-DURING-LONG-CMD` | 长命令三层进程树取消 | `PASS` | 真实三层树 `SHELL=1126575` → `CHILD=1126577` → `GRANDCHILD=1126578` 持续写 tick；`cancelTurn` 后脚本兜底清理前 `survivorsBeforeHarnessCleanup=[]`，tick 文件永久冻结在 `14 B` |
| `D7-USABLE-AFTER-CANCEL` | 取消后会话继续可用 | `PASS` | 同一会话紧接发起新 prompt，正常返回 `WIRE_ACK:4833cbaee20c` 并回到 `idle` |
| `D8-PROCESS-TREE-CLEANUP` | 子进程树零残留审计 | `PASS` | 已登记 `3` 个工具子/孙 PID 经 `/proc` 审计 `aliveCount=0` |

---

## 9. 会话恢复真实性与 6 项负向测试（Section E：`7/7 PASS`）

### 9.1 正向真实历史恢复（`E-POS-GENUINE-RESUME`）— 禁止仅凭 `RESUMED_OK` 判定

| 校验维度 | 重启前（Host `PID 1126308`） | 重启后（Host `PID 1126600`） | 验证结果 |
| --- | --- | --- | --- |
| 默认引擎设置 | `cli` | **显式切回 `builtin`** | 仍准确拉起候选独立 CLI（`PID 1126824`）而非 `builtin` |
| `harnessSessionId` | `yc-6fed5f1b5e07e94c` | `yc-6fed5f1b5e07e94c` | **完全一致** |
| 不可预测随机历史内容 | 首轮注入 `HIST_NONCE_<16hex>` | 第 2 轮仅发 `OP_RESUME_RECALL_CHECK`（不含 nonce）；**直接核查目标 Mock 收到的历史 `messages[0..-2]` 原始负载** | **`modelReceivedHistoricalNonce: true`**（真实召回历史） |
| `$YANHUO_CODER_HOME/sessions/` 数量 | `2` | `2`（`delta = 0`） | **未意外新建会话** |
| 工作目录 / 模型 / effort | `repo-alpha` / `linux-l3-m2` / `high` | `repo-alpha` / `linux-l3-m2` / `high` | **完全一致** |
| 旧工具防重复执行 | `resume-tool-counter.txt` = `1` | `resume-tool-counter.txt` = `1` | **旧工具未自动重跑** |
| 续聊完成 | `end_turn` | `end_turn` | **正常完成** |

### 9.2 6 项恢复负向测试（全部严格失败关闭、`sessionsDelta === 0`）

| 用例 ID | 负向场景 | 状态 | 实际拦截方式与错误信息摘录 | 磁盘新建会话数 |
| --- | --- | --- | --- | --- |
| `E-NEG-1-CROSS-WORKSPACE` | 同机器更换工作区（`workspaceB` 尝试恢复 `workspaceA` 会话） | `PASS` | `session_dead`：`"Cannot resume Yanhuo Coder session \"yc-6fed5f1b5e07e94c\" in workspace \"ff5351b3-...\" because it belongs to workspace \"26453a20-...\" on host \"linux-l3-host-b670843d\"... no silent replacement session is created."` | `0` |
| `E-NEG-2-MISSING-WORKDIR` | 原工作区目录被删除后请求恢复（`workspaceC`） | `PASS` | `tRPC_error`（`resolveCwd` 拦截）：`"Workspace not found: e268a129-..."` | `0` |
| `E-NEG-3-CLI-HOME-UNAVAILABLE` | `YANHUO_CODER_HOME` 临时不可用 | `PASS` | `session_dead`：`"acp agent exited (code 1) ... EEXIST: file already exists, mkdir '.../broken-coder-home-not-a-dir'"`（无静默回退） | `0` |
| `E-NEG-4-MISSING-SESSION` | 旧会话 `yc-nonexistent-*` 不存在 | `PASS` | `session_dead`：`"Cannot resume Yanhuo Coder session \"yc-nonexistent-...\" ... because its engine ownership is unknown... no silent fallback to the built-in engine is performed."` | `0` |
| `E-NEG-5-OTHER-MACHINE-OWNERSHIP` | 归属记录属于另一台机器（`remote-other-machine-9999`） | `PASS` | `session_dead`：`"Cannot resume Yanhuo Coder session \"yc-foreign-...\" on host \"linux-l3-host-b670843d\" because it belongs to machine \"remote-other-machine-9999\"..."` | `0` |
| `E-NEG-6-PROCESS-OR-NETWORK-ERROR` | 恢复时 CLI 异常退出（exit 42）及恢复后上游模型 HTTP 500 | `PASS` | 坏 CLI 返回 `session_dead`（`acp agent exited (code 42)`，`sessionsDelta=0`）；HTTP 500 清晰上报至会话事件流，无僵尸进程 | `0` |

> **协作进展核验**：此前独立评审指出的 Blocker #1（同机器跨工作区恢复假成功）在桌面 Agent 最新修改的 `acpLaunch.ts` + `yanhuoCoderEngine.ts` + `acpAdapter.ts` (`strictResume`) 中已生效，本次在真实 Linux Host Service 上实测 `E-NEG-1`、`E-NEG-4`、`E-NEG-5` 均已严格阻断且 `sessionsDelta=0`。

---

## 10. 客户端断线后的云端任务生命周期（Section F：`3/3 PASS`）

本轮实测并清晰区分了 **5 种不同事件**在当前真实 Linux Host Service 架构中的语义与实测表现：

| 事件类型 | 是否取消运行中任务 | 实测证据 / 架构行为 |
| --- | --- | --- |
| **1. 用户客户端断开（WS/HTTP 断线）** | **否（任务继续执行！）** | **`F1-F8-CLIENT-DISCONNECT-LIFECYCLE` 实测**：Host (`PID 1127300`) 运行三层持续写 tick 任务，Client 1 在 `ticksAtDisconnect=3` 时强制关闭 WS 断开；在 **0 个客户端连接** 的 2.0s 窗口内，Host/CLI (`PID 1127525`)/三层工具进程全部存活，tick 数增长至 **`ticksAfter2sOffline=16`**（`taskContinuedWhileDisconnected: true`）。随后全新 Client 2 重连成功读取 `status="running"` 与 `24` 条历史/工具事件。<br>**`F-APPROVAL-ACROSS-DISCONNECT` 实测**：审批 `approval:call_write_39` 在 Client 1 断开后保持挂起，Client 2 重连后成功读取并批准，文件落盘。代码根因：`mount.ts:447-450` WS `onClose` 仅执行 `unsubscribe()`，与 `LiveSession` / `yanhuo acp` 生命周期完全解耦 |
| **2. 网络临时中断（客户端侧失联）** | **否（同客户端断线）** | 只要 Linux Host Service 与本地回环/内网 `yanhuo acp` 进程健康，客户端网络抖动仅导致 WS 订阅断开，重连可凭游标 `since` 续传并读取当前状态 |
| **3. 用户主动显式取消 (`cancelTurn`)** | **是（立即终止任务与进程树）** | `F1-F8` 中 Client 2 重连后显式发送 `cancelTurn`：任务立即停止，tick 字节永久冻结在 `119 B`，三层工具进程 `survivorsAfterExplicitCancel=[]`，会话返回 `idle` |
| **4. CLI 进程意外退出 / `SIGKILL` 崩溃** | **是（任务标记失败 + 工具树自清理，Host 存活）** | **`F-CONTRAST-CLI-SIGKILL-VS-DISCONNECT` 实测**：直接向 `yanhuo acp` (`PID 1127588`) 发送 `SIGKILL`；得益于 CLI 的 P1-2 POSIX 父进程退出监督器，`SHELL=1127599` / `CHILD=1127601` / `GRANDCHILD=1127602` 在脚本兜底清理前**立即全部自退出**（`survivorsBeforeHarnessCleanup=[]`，tick 冻结于 `14 B`）；同时 Linux Host Service 本身保持健康（`health.check` 200），将该会话标为 `dead` |
| **5. Host Service 重启 / 停止** | **是（中断当前活跃 turn，重启后可显式恢复会话）** | `SIGTERM` 停止 Host Service 后原 CLI 子进程退出；新 Host 进程启动后保留 `host.db`、`chat.db`、`yanhuo-coder-session-engines.json` 与 `$YANHUO_CODER_HOME/sessions/*`，支持按 `E-POS` 显式恢复历史会话并确保已完成工具不重跑 |

---

## 11. 模拟模型来源与诱饵请求计数（`ISO-ENV-WHITELIST`：`PASS`）

- **测试环境污染注入**：在测试父进程中故意同时注入全部 4 个竞争 provider 环境变量（`YANHUO_CODER_PROVIDERS`、`YANHUO_CODER_PROVIDERS_PATH`、`YANHUO_MODEL_PROXY_PROVIDERS`、`YANHUO_MODEL_PROXY_PROVIDERS_PATH`）及 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`OPENAI_BASE_URL`，全部指向实时监听的 **诱饵 Mock 服务器（`http://127.0.0.1:39601/v1`）**。
- **白名单启动隔离**：`startRealHostService()` 与 `level3-linux-preflight.sh` 均使用最小环境变量白名单启动 Linux Host Service，彻底剥离父进程继承的 provider/API Key 变量，仅注入目标回环配置 `YANHUO_CODER_PROVIDERS_PATH`（指向 `http://127.0.0.1:33679/v1`）。
- **全量实测计数**：
  - **目标回环模拟模型收到请求数**：**`42`**
  - **非目标诱饵模拟模型收到请求数**：**`0`**
  - **真实付费模型请求数**：**`0`**

---

## 12. Level 3 是否真正达到

| 能力层级 | 定义 | 当前状态 | 依据说明 |
| --- | --- | --- | --- |
| **Level 1** | Linux 原生 CLI 可运行 | **`PASS`**（`linux-x64`；`linux-arm64` `NOT TESTED`） | 上轮 41/41 正向 + 12/12 负向实机报告 |
| **Level 2** | Linux 原生 CLI ACP v2 可通信 | **`PASS`**（`linux-x64`） | 上轮真实取消、断线/SIGKILL 恢复、审批实机报告 |
| **Level 3** | **真实 Linux Paradev Host Service 启动候选 CLI 并完成完整 ACP 链路** | **`PASS`（已真正达到，仅限 `linux-x64`）** | **本轮真实 `node host-service.js` v2.0.12 在云端 Ubuntu 24.04.5 x64 实机跑通 `46/46 PASS`，诱饵请求=`0`，外部独立交叉核对通过，6 项负向全部严格拦截，客户端断线任务续跑 + 重连取消闭环实证** |
| **Level 4** | Windows 桌面 IDE 通过真实远程连接控制 Linux CLI | **`NOT TESTED`** | 尚未由桌面端连入远程 Linux Host 完成端到端 UI/路由实测 |
| **Level 5** | Bot 通过已有远程通道控制同一台 Linux 机器 | **`NOT TESTED`** | 尚未接入 `yanhuo-remote-v2` (`hostd`/`relayd`/`controld`) 与 Bot 联调 |

---

## 13. Level 4 与 Level 5 仍缺少的条件

### Level 4（Windows 桌面 IDE 真实远程控制 Linux CLI）缺少条件：
1. **安全远程通道接入**：在桌面侧与 Linux 测试机之间建立受控 SSH 本地端口转发隧道（或经 `relayd`/`controld` 代理）连接 Linux Host Service 回环端口，并完成远程主机注册与多机选择。
2. **桌面前端/主进程远程路由实测**：验证 Windows 桌面 IDE 选中远端 Linux Host 后，工作区列表、引擎设置（`builtin`/`cli` + 7 项探活）、聊天面板流式输出、审批弹窗、取消按钮、断线重连和跨机器会话隔离（防止本地 Windows 与远端 Linux 会话互串）。
3. **可选 PTY 终端联动（如 Level 4 包含桌面内嵌远端终端面板）**：当前最小 Level 3 包未打包 `pty-daemon` 与 `node-pty`（仅 Chat v3 ACP `run_command` 通过 CLI 执行）。若 Level 4 需同时验收桌面端交互式终端面板，需一并打包 `packages/pty-daemon` 并在 Linux 安装 `node-pty`。

### Level 5（Bot 经已有远程通道控制同一台 Linux 机器）缺少条件：
1. 在受控非生产环境中将 `yanhuo-remote-v2` 的 `controld` / `relayd` / `hostd` 与远端 Linux Paradev Host Service 贯通。
2. 验证同一会话在 **桌面 IDE ↔ Bot** 跨端接管时保持 `machineId` / `workspaceId` / `harnessSessionId` 一致、审批同步、以及离线任务状态同步。

---

## 14. 所有失败、未测、阻塞项目（透明披露）

- **本轮 Level 3 `linux-x64` 失败项 (`FAIL`)**：**`0` 项**。
- **本轮 Level 3 `linux-x64` 阻塞项 (`BLOCKED`)**：**`0` 项**。
- **未测项 (`NOT TESTED`)**：
  1. **`linux-arm64` 真实硬件 Level 3**：当前无 `aarch64` Linux 实机；仅完成 `linux-x64` 实机验证。
  2. **真实付费外部模型端到端推理**：按约束严禁调用付费模型，本轮全部使用本地回环 OpenAI 兼容 SSE 模拟服务。
  3. **Host Service `pty-daemon` 独立终端面板**：本轮最小部署包未附带 `pty-daemon/dist/pty-daemon.js` 与 `node-pty`（启动日志可见后台 `port-scan warm-up` 记录 `pty-daemon.js` 未找到，不影响 Chat v3 / ACP / 文件 / Git / CLI `run_command`）。
  4. **Level 4（Windows 桌面 IDE 真实远程接管）与 Level 5（Bot 远程通道控制）**：`NOT TESTED`，待桌面 Agent 接通远端路由后独立验收。
- **环境清理核验**：测试结束后已从云端测试机彻底删除 `/tmp/yanhuo-level3-linux` 并核查 `ps`，确认 **零测试残留文件、零测试残留进程**；`paradev-build/packages/host-service/.level3-linux-stage` 本地临时目录已清理；未改动正式桌面端、未改动生产配置、未执行 `git commit` / `git push` / `git reset`。

---

## 15. 为 Level 4 桌面联调准备的非生产操作手册（桌面 Agent 可直接使用）

> 以下所有命令与脚本均面向**非生产隔离测试环境**；不包含任何真实 Token、SSH 私钥或用户凭据；严禁开放公网端口或修改生产服务配置。

### 15.1 最小依赖列表（目标 Linux x86_64 机器）

- **运行环境**：Ubuntu 22.04+/24.04+（`glibc >= 2.35`，实测 `2.39`）、`Node.js >= 22`（实测 `v24.22.2`）、`git`、`sqlite3`、`curl`、`python3`（仅 preflight 脚本用）。目标机**无需预装 Bun**，也**无需上传 monorepo**。
- **最小 npm 原生/外部依赖**（仅 2 个，位于 `host-runtime/node_modules/`）：
  - `better-sqlite3@13.2.0`
  - `@xterm/headless@6.1.0-beta.313`
- **候选 CLI 二进制**：`yanhuo-coder/dist-candidate-20261219/linux-x64/yanhuo`（`91,236,320 B`，SHA-256 `6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961`，`sourceHash` `ac18182f0d8d20a7f0df06ece7c1ad09a8bfad9bce1a1bd62b68c8a89d13990d`）。

### 15.2 本机打包最小 Linux Host Service 运行包

```bash
cd paradev-build/packages/host-service
bun run scripts/level3-linux-stage.ts --out-dir .level3-linux-stage
tar -czf .level3-linux-stage/host-runtime.tar.gz -C .level3-linux-stage host-runtime
```

### 15.3 Linux 目标机隔离工作目录结构

```text
/tmp/yanhuo-level3-linux/                 # 隔离根目录（仅用于非生产联调）
├── bin/
│   ├── yanhuo                            # 候选 Linux x64 CLI (SHA-256: 6b6aa917...)
│   └── build-manifest.json
├── host-runtime/                         # 解压 host-runtime.tar.gz 后运行 npm install --omit=dev
│   ├── host-service.js
│   ├── host-worker.js
│   ├── drizzle/                          # 39 个 Host SQLite 迁移
│   ├── chat-migrations/                  # 6 个 Chat Runtime SQLite 迁移
│   ├── package.json
│   └── node_modules/                     # better-sqlite3 + @xterm/headless
├── level3-linux-preflight.sh             # preflight / start / check / stop / clean
└── state/                                # 运行时隔离状态（不触碰真实 $HOME）
    ├── home/                             # 隔离 HOME / XDG_*
    ├── superset/                         # SUPERSET_HOME_DIR / PARADEV_HOME_DIR（含引擎配置与归属表）
    ├── coder-home/                       # YANHUO_CODER_HOME（含 CLI 会话目录）
    ├── db/                               # host.db + chat.db
    ├── host.env                          # chmod 600，记录随机 PORT / HOST_SERVICE_SECRET / HOST_CLIENT_ID
    ├── host.pid
    └── host.log
```

### 15.4 目标 Linux 机可重复启动 / 检查 / 停止 / 清理脚本

将 `host-runtime.tar.gz`、候选 `yanhuo`、`build-manifest.json` 与 `level3-linux-preflight.sh` 拷贝至 `/tmp/yanhuo-level3-linux/` 后：

```bash
cd /tmp/yanhuo-level3-linux
tar -xzf host-runtime.tar.gz
(cd host-runtime && npm install --omit=dev --no-audit --no-fund)
chmod +x bin/yanhuo level3-linux-preflight.sh

# 1. 预检（校验 OS/Node/候选 CLI 哈希与版本/better-sqlite3/@xterm/headless）
bash level3-linux-preflight.sh preflight

# 2. 启动隔离 Host Service（可选指定固定本地端口、机器 ID 与测试 provider 文件）
LEVEL3_HOST_PORT=14879 \
LEVEL3_MACHINE_ID="linux-l4-dev-01" \
LEVEL3_PROVIDERS_PATH="/tmp/yanhuo-level3-linux/test-providers.json" \
bash level3-linux-preflight.sh start

# 3. 检查进程、仅回环监听与健康检查
bash level3-linux-preflight.sh check

# 4. 停止并清理全部临时状态
bash level3-linux-preflight.sh stop
bash level3-linux-preflight.sh clean
rm -rf /tmp/yanhuo-level3-linux
```

### 15.5 鉴权、机器身份与 SSH 隧道访问（严禁公网暴露）

- **鉴权方式**：`JwtOrPskHostAuthProvider`（本地/隧道直连使用 `Authorization: Bearer <HOST_SERVICE_SECRET>`；WebSocket 订阅使用 `?token=<HOST_SERVICE_SECRET>`；`host.env` 由 `start` 命令自动生成 48 hex 随机测试密钥，**禁止写入仓库或报告**）。
- **机器身份**：通过环境变量 `HOST_CLIENT_ID` 显式固定（如 `linux-l4-dev-01`），Host Service 通过 `agents.yanhuoCoderEngineGet` 暴露为 `machineId` / `hostId`，并写入会话归属记录防跨机串话。
- **通过已有 SSH 隧道访问**（将远端回环端口映射至 Windows 本地回环，不开放任何公网端口）：
  ```bash
  ssh -N -L 127.0.0.1:14879:127.0.0.1:14879 <user>@<authorized-linux-host>
  ```
  映射完成后，Windows 桌面端连接 `http://127.0.0.1:14879` + 对应随机 PSK 即可直达远端 Linux Host Service。

### 15.6 核心联调 API 清单（供 Level 4 桌面端调用）

> 注：`/trpc/*` 使用 tRPC v11 `superjson`（POST body `{ "json": <input> }`，GET `?input={"json":...}`）；`/chat-v3/trpc/*` 使用纯 JSON（无 `superjson` 包装）。

1. **健康检查**：
   - `GET /trpc/health.check` → `{ status: "ok", pid, version }`
2. **注册本地 Git 工作区**：
   - `POST /trpc/project.create`：`{ "json": { "name": "demo", "mode": { "kind": "importLocal", "repoPath": "/path/to/linux/repo", "initIfNeeded": false, "preserveEmpty": false } } }` → `{ projectId }`
   - `POST /trpc/workspaces.create`：`{ "json": { "projectId": "<projectId>", "checkout": "local", "name": "demo-ws" } }` → `{ workspace: { id: "<workspaceId>", worktreePath } }`
3. **CLI 引擎配置与 7 项探活**：
   - `GET /trpc/agents.yanhuoCoderEngineGet` → `{ mode, customCliPath, machineId, builtinAvailable, cli }`
   - `POST /trpc/agents.yanhuoCoderEngineProbe`：`{ "json": { "cliPath": "/tmp/yanhuo-level3-linux/bin/yanhuo" } }` → `{ ok, resolvedPath, version, models, diagnostics: { cliExists, version, doctor, acpInitialize, provider, models, sessionCreate } }`
   - `POST /trpc/agents.yanhuoCoderEngineSet`：`{ "json": { "mode": "cli", "customCliPath": "/tmp/yanhuo-level3-linux/bin/yanhuo" } }`
4. **会话创建、流式订阅、发消息、审批、取消与显式恢复**：
   - 创建新会话：`POST /chat-v3/trpc/createSession`：`{ "commandId": "<uuid>", "workspaceId": "<workspaceId>", "harness": "yanhuo-coder-acp" }` → `{ sessionId, epoch }`
   - 显式恢复会话：`POST /chat-v3/trpc/createSession`：`{ "commandId": "<uuid>", "workspaceId": "<workspaceId>", "harness": "yanhuo-coder-acp", "resume": { "harnessSessionId": "<yc-...>", "replacesSessionId": "<oldChatSessionId>" } }`
   - 实时流订阅：`WS ws://127.0.0.1:<port>/chat-v3/sessions/<sessionId>/stream?token=<psk>&deltas=text,tool_input,terminal,background`（断线重连可带 `&since=<cursor>`）
   - 发送消息：`POST /chat-v3/trpc/prompt`：`{ "commandId": "<uuid>", "sessionId": "<sessionId>", "clientId": "<clientId>", "content": [{ "type": "text", "text": "..." }] }`
   - 切换模式/模型/思考强度：`POST /chat-v3/trpc/setMode` / `POST /chat-v3/trpc/setConfigOption`（`configId: "model"` 或 `"reasoning_effort"`）
   - 审批响应：`POST /chat-v3/trpc/respondToApproval`：`{ "commandId": "<uuid>", "sessionId": "<sessionId>", "approvalId": "<id>", "decision": { "type": "accept" | "decline" } }`
   - 主动取消：`POST /chat-v3/trpc/cancelTurn`：`{ "commandId": "<uuid>", "sessionId": "<sessionId>", "turnId": "<turnId>" }`
   - 查询会话与历史：`GET /chat-v3/trpc/getSession?input={"sessionId":"..."}`、`GET /chat-v3/trpc/getItems?input={"sessionId":"..."}`

---

## 16. 原始脱敏 JSON 结果摘要

完整 669 行脱敏 JSON 报告见 `docs/yanhuo-coder-level3-linux-report-20261219.json`；核心元数据摘录如下：

```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-12-19T11:17:10.868Z",
  "overallVerdict": "PASS",
  "counts": {
    "PASS": 46,
    "FAIL": 0,
    "BLOCKED": 0,
    "SKIPPED": 0,
    "NOT TESTED": 0
  },
  "environment": {
    "osRelease": [
      "PRETTY_NAME=\"Ubuntu 24.04.5 LTS\"",
      "VERSION_ID=\"24.04\""
    ],
    "kernel": "Linux 6.18.0+ x86_64",
    "glibc": "ldd (Ubuntu GLIBC 2.39-0ubuntu8.9) 2.39",
    "nodeVersion": "v24.22.2",
    "gitVersion": "git version 2.43.0",
    "sqlite3Version": "3.45.1",
    "platform": "linux",
    "arch": "x64",
    "uid": 1000
  },
  "candidateCli": {
    "path": "/tmp/yanhuo-level3-linux/bin/yanhuo",
    "expectedSha256": "6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961",
    "expectedSourceHash": "ac18182f0d8d20a7f0df06ece7c1ad09a8bfad9bce1a1bd62b68c8a89d13990d",
    "expectedSize": 91236320,
    "expectedVersion": "0.2.0"
  },
  "hostService": {
    "bundleSha256": "24e9a670e3b7b93edd07cd498234408875e5c9695296d5acb65578d8a656f04e",
    "workerSha256": "d22c2bbf3039a51d7fe219551bb8f539243dd3b5aa0b334ee25b7f21cebb4196",
    "machineId": "linux-l3-host-b670843d"
  },
  "mockIsolation": {
    "targetMockRequestCount": 42,
    "decoyMockRequestCount": 0
  },
  "externalMarker": {
    "relPath": "external-verify-marker.txt",
    "sha256": "6ad3f9603e52a62c4dabab19aff906848bf25b4813d25c7a9134c516e6f836f2"
  }
}
```
