# Yanhuo Linux 真机实测报告（子 Agent 2：远程基础设施与联调环境）

- **日期**：2026-12-19
- **测试对象**：候选 Linux x64 CLI（`yanhuo-coder/dist-candidate-20261219/linux-x64/yanhuo`）+ 子 Agent 1 最新构建的完整 Linux Host Service 运行包（`host-service.js`、`host-worker.js`、`pty-daemon.js`、迁移、`agent-templates`、8 个 Linux 运行期依赖）
- **测试机**：已授权的非生产云端 Linux 测试机（SSH 别名 `yanhuo001.boxd`，脱敏主机名 `<redacted-host>`），非 root 用户 `uid=1000`，Ubuntu 24.04.5 LTS / `Linux 6.18.0+ x86_64` / glibc 2.39 / Node `v24.22.2` / Git 2.43.0 / SQLite 3.45.1 / Python 3.12.3
- **部署隔离根目录**：`/tmp/yanhuo-level3-linux`（带归属标识 `.yanhuo-test-root.json`，`chmod 700`）
- **总体结论**：
  - **真实 Linux Level 3 回归：`PASS`（46/46，FAIL=0，BLOCKED=0，SKIPPED=0，NOT TESTED=0）**
  - **真实远程交互终端 PTY：`PASS`（8/8，FAIL=0，泄漏归属进程=0）**
  - **P1-2 清理/停止安全负向自测：`PASS`（8/8）**
  - **鉴权/端口绑定/SSH 隧道：`PASS`**
  - **联调环境状态：READY 并持续运行**（供子 Agent 3 / 4 复用；未经主 Agent 通知不清理）
- **原始脱敏 JSON**：
  - `docs/yanhuo-linux-level3-report-20261219.json`
  - `docs/yanhuo-linux-pty-report-20261219.json`
  - `docs/yanhuo-linux-preflight-selftest-20261219.json`
- **共享环境连接方式**：见 `docs/yanhuo-linux-host-integration.md`（含脱敏连接方式、PSK 获取方法、启停/检查/清理命令与复用注意事项）

---

## 1. 部署流程与运行中哈希核对

### 1.1 完整运行包构建（子 Agent 1 新构建链）

在 Windows 侧执行 `bun run scripts/level3-linux-stage.ts --out-dir <worktree>/.level3-linux-stage-20261219`：
- `level3-linux-stage.ts` 先通过 `packages/host-service/dist/build-manifest.json` 与 `packages/pty-daemon/dist/build-manifest.json` 校验产物哈希、源码摘要与必需标记（`yanhuoCoderEngineProbe`、`yanhuoCoderEngineSet`、`strictResume`），再复制 `pty-daemon.js`、`agent-templates/`，并按 `REMOTE_RUNTIME_DEPENDENCIES` 生成 Linux 运行期 `package.json`。
- 子 Agent 2 为此脚本增加了 P1-2 `--out-dir` 防护：只允许 `.level3-linux-stage*` / `yanhuo-linux-stage-*` 目录名；拒绝 `/`、仓库目录、家目录、符号链接；非空且缺少 `.yanhuo-stage-root.json` 标识的目录拒绝递归删除。

### 1.2 上传与部署（`level3-linux-deploy.ps1`）

- 测试机上**没有 `gzip`**（`/bin/sh: gzip: command not found`），因此部署包使用未压缩 `host-runtime.tar`（`9,871,360` B），远端 `tar -xf` 解包。
- Windows 侧 `scp` 首次上传 91 MB CLI 时出现一次瞬时 `Broken pipe`（OpenSSH scp 断流）；已在部署脚本中加入 3 次重试后稳定完成。
- 上传的脚本在 Windows 工作区为 CRLF，部署脚本在远端统一 `sed -i 's/\r$//'` 归一化为 LF（**不对 91 MB 二进制做 sed**）。
- 远端 `npm install --omit=dev --no-audit --no-fund` 安装 8 个运行期依赖（`added 3 packages` 后含传递依赖），`@lydell/node-pty-linux-x64` 预编译二进制可正常加载。
- 修复首版部署中缺失 `agent-templates/` 导致 Host 启动日志报 `templates/notify-hook.template.sh ENOENT` 的问题：新运行包在 `host-runtime/agent-templates/` 提供模板并由 preflight 注入 `SUPERSET_AGENT_TEMPLATES_DIR`。

### 1.3 运行中二进制/Worker/迁移/模板哈希核对（`preflight` + `check` 实测一致）

| 工件 | 大小 | SHA-256 | 校验方式 |
| --- | --- | --- | --- |
| `bin/yanhuo`（v0.2.0，linux-x64） | `91,236,320` B | `6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961` | preflight 校验文件哈希/大小/版本 + `build-manifest.json` 的 `artifactHash`、`artifactSize`、`sourceHash`（`ac18182f...`） |
| `host-runtime/host-service.js`（v2.0.12） | `7,282,234` B | `24e9a670e3b7b93edd07cd498234408875e5c9695296d5acb65578d8a656f04e` | `dist/build-manifest.json`（`outputs.host-service.js`）+ `stage-manifest.json`（`hostBundle`）双重校验；标记 `yanhuoCoderEngineProbe/Set`、`strictResume` 均为 `true` |
| `host-runtime/host-worker.js` | `751,111` B | `d22c2bbf3039a51d7fe219551bb8f539243dd3b5aa0b334ee25b7f21cebb4196` | `dist/build-manifest.json` + `stage-manifest.json` |
| `host-runtime/pty-daemon.js`（v0.3.8） | `235,341` B | `f4be1725ea3dcb31f4e0f671d7a70dad88a58a2e16b4f0ce147b92875505b199` | `pty-daemon/dist/build-manifest.json` + `stage-manifest.json` |
| Host 迁移 `drizzle/` | 39 个迁移 + `_journal.json` | 目录摘要与 `stage-manifest.json` 一致 | preflight `hostDrizzleSha256` 校验 |
| Chat 迁移 `chat-migrations/` | 6 个迁移 + `_journal.json` | 目录摘要与 `build-manifest.json`/`stage-manifest.json` 一致 | preflight + 实机 `host.db` 应用 39 个迁移、`chat.db` 应用 6 个迁移 |
| `agent-templates/` | 49 个文件 | `d715a768093470c44591d794e7358452d9b8a26c01b85ef8e8e160fa698a6fb6` | preflight `agentTemplates.sha256` 校验 |
| `host-runtime/package.json` | 472 B | `1f15339950fc5f41d105129419bb69fd012422cb1831c3deb4435105911d513a` | preflight `runtimePackageJsonSha256` 校验 |

> 说明：`preflight` 在子 Agent 1 于 21:07 重新构建 `dist` 后再次核对，host/worker/pty-daemon/CLI 四个哈希与 21:00 首次构建完全一致（仅 `build-manifest.json` 的 `sourceHash` 随源码清单变化）。

### 1.4 独立 CLI 启动与 ACP 就绪核对

- 独立启动：`bin/yanhuo --version` → `yanhuo 0.2.0`（`rc=0`）。
- 独立 `doctor --json`（隔离 `HOME`/`YANHUO_CODER_HOME`，使用共享环境的回环模拟 provider 配置 `state/mock-providers.json`）：`ok=true`，6 项检查（`cwd`、`config-directories`、`config-file`、`providers`、`session-store`、`local-provider-discovery`）全部 `ok`，生效 provider 为 `yanhuo-linux-mock::linux-mock-m1`。未提供 provider 配置时 `local-provider-discovery` 失败属预期（无外网/无真实凭据）。
- ACP 启动与通信：由 Level 3 套件 `B6-CREATE-CLI-SESSION` / `B7-VERIFY-REAL-CLI-SUBPROCESS` / `B8-ACP-INIT-SESSION-NEW` 经真实 Host Service 拉起 `bin/yanhuo acp` 并核对 `/proc/<pid>/exe`、cmdline、`session/new` 落盘与 `session/resume` 恢复（`E-POS`、`E-NEG-*`）全部通过，见第 2 节。

---

## 2. 真实 Linux Level 3 回归（46/46 PASS）

- 运行入口：`LEVEL3_REPORT_PATH=.../level3-linux-report-final.json bash level3-linux-real-integration.sh`
- 结果：`OVERALL VERDICT: PASS`，`{"PASS":46,"FAIL":0,"BLOCKED":0,"SKIPPED":0,"NOT TESTED":0}`，目标回环 mock 收到 `42` 次请求，诱饵 mock `0` 次请求。
- 本轮在同一套 **加固后** 脚本上重新完整执行（含原有全部 46 条断言，未放宽任何断言），并验证：
  - 根目录归属标识校验生效（运行器会拒绝无标识根目录，本轮在带 `.yanhuo-test-root.json` 的根目录通过）；
  - 每个 `run-*` 生成 `.yanhuo-test-run.json`，随后 `clean` 能证明归属并回收；
  - 每轮使用随机 `ORGANIZATION_ID`，不会复用共享联调环境的 `pty-daemon`；
  - 结束清理按 `YANHUO_TEST_ENV_ID` 精确回收本轮 `pty-daemon`：`ptyDaemonCleanup.stoppedPids=[1136073]`，无残留。

### 2.1 五类场景关键实测证据（摘自最终脱敏 JSON）

| 场景 | 用例 | 结果 | 关键证据 |
| --- | --- | --- | --- |
| 启动/迁移/鉴权/重启 | `ENV-CLI-VERIFY` / `A1`–`A8` | 8/8 PASS | 真实 `node host-service.js` 仅监听 `127.0.0.1:<ephemeral>`；`host.db` 39 迁移、`chat.db` 6 迁移；未授权/错误 token 均 `401`、正确 PSK `200`；`SIGTERM` 重启后项目/工作区/引擎配置保留 |
| 独立 CLI 与 ACP | `B1`–`B10` | 10/10 PASS | `yanhuoCoderEngineSet({mode:"cli", customCliPath:"/tmp/yanhuo-level3-linux/bin/yanhuo"})`；7 项探活全部 `pass`；连续探活零历史副作用；真实 `yanhuo acp` 子进程（`/proc/<pid>/exe` 与 cmdline 校验）；`session/new` 落盘；`model/provider/reasoning_effort=high` 线级核对；真实 WS 增量流（40 帧、5 帧 text delta） |
| 文件/Git/Shell（远端真实落盘） | `C1`–`C8` | 8/8 PASS | `write_file`/`read_file`/`edit_file`/多文件；中文与空格路径 `中文 工作区目录/子目录 测试/验收 笔记.txt` UTF-8 无乱码；`uname -s=Linux`、`pwd -P`、`hostname` 与真值一致；CLI `git status --short` 8 行；外部独立读取随机标记文件 SHA-256 `a92b5cd6e379f442ceae8b189ee8570f03f229219428d2aad7bbd346975ee9ca` 一致 |
| 审批/取消/进程树 | `D1`–`D8` | 8/8 PASS | 允许/拒绝写入与安全 shell 审批各触发真实 `approval_request` 一次；等待审批期间取消、模型流式期间取消（mock 侧确认 abort）；长命令三层进程树取消后 `survivorsBeforeHarnessCleanup=[]`、tick 冻结 `14 B`；已登记 3 个工具 PID 审计 `aliveCount=0` |
| 会话恢复与断线生命周期 | `E-POS`、`E-NEG-1..6`、`F1-F8`、`F-APPROVAL`、`F-CONTRAST` | 20/20 PASS | 同工作区恢复 `harnessSessionId` 一致且 mock 直接观察到历史 nonce（非固定标记）；切回 `builtin` 仍拉起真实 CLI 恢复原会话、不新建会话、旧工具不重跑；6 项负向（跨工作区、缺工作目录、Coder home 不可用、会话不存在、跨机归属、进程/网络错误）全部严格失败关闭且 `sessionsDelta=0`；客户端断开后任务续跑（0 客户端 2s 内 tick `3→16`），重连后读取 `running` 与 24 条事件并可显式取消；断开期间挂起审批重连后可批准；`SIGKILL` CLI 对照实验三层工具树自清理、Host 仍健康；`ISO-ENV-WHITELIST` 诱饵请求 `0` |

> 完整 46 项逐条明细与原始耗时/证据见 `docs/yanhuo-linux-level3-report-20261219.json`（`cases[]`）。

---

## 3. 真实远程交互终端（PTY）验收（8/8 PASS）

此前最小 Level 3 包缺少 `pty-daemon.js`、`node-pty` 与 `agent-templates`（P1-1/终端不可用）。本轮部署的完整运行包已补齐：`pty-daemon.js` 与 Host 同目录、Linux `@lydell/node-pty@1.2.0-beta.18` 预编译 `node-pty-linux-x64`、`SUPERSET_AGENT_TEMPLATES_DIR=host-runtime/agent-templates`。Host 启动后成功拉起 `node host-runtime/pty-daemon.js --socket=/tmp/superset-ptyd-<hash>.sock --buffer-bytes=524288`。

新增 `level3-linux-pty-terminal.mjs` 使用与桌面渲染器一致的 `seq=new` WebSocket 协议 + 真实工作区，实测结果：

| 用例 | 验收内容 | 结果 | 关键证据 |
| --- | --- | --- | --- |
| `PTY-01-HOST-DAEMON-LOOPBACK` | Host 启动 pty-daemon、仅回环监听 | PASS | daemon 为 Host 子进程；Host 监听行仅含 `127.0.0.1:<port>`；运行期 `package.json` 含 `@lydell/node-pty` |
| `PTY-02-INTERACTIVE-SHELL-IDENTITY` | 认证 WS 创建真实 PTY 并执行命令 | PASS | 收到 `attached`、`synced(mode=tail)` 与 773 字节二进制输出；`/bin/bash` 输出 `UNAME=Linux`、`HOST=<redacted-host>`、`PWD=<真实工作区 realpath>` 全匹配 |
| `PTY-03-UTF8-CHINESE-IO` | 中文输入与文件 UTF-8 往返 | PASS | 终端输出回显 `中文终端_<nonce>`，独立读盘 `pty-zh.txt` 内容完全一致 |
| `PTY-04-SNAPSHOT-TRANSCRIPT` | 终端快照/转录/列表 API | PASS | `terminal.snapshot` 返回 `text/cols/rows`（759 字符）；`terminal.transcript` `source=stream`（632 字符）；`terminal.list` 含活跃会话 |
| `PTY-05-CTRL-C-FOREGROUND-TREE` | 前台 `sh -c 'sleep N'` 的 Ctrl+C | PASS | 运行中 `sleep` 确为 pty-daemon 后代；Ctrl+C 后 `survivorsAfterCtrlC=[]`，未输出被禁止的后续标记，提示符可继续输入 |
| `PTY-06-DISCONNECT-RECONNECT` | WS 断开重连保留同一 shell | PASS | 重连 `seq=new` 收到 ring 回放（含先前中文与取消标记），同一 `terminalId` 继续输入正常 |
| `PTY-07-UNAUTH-REJECTED` | 终端 REST/WS 未授权/错 token 拒绝 | PASS | `GET /terminal/sessions` 未授权 `401`、错误 token `401`；未带 token 的 WS 未 open 即被拒绝 |
| `PTY-08-KILL-SESSION-NO-ORPHAN` | `terminal.killSession` 回收进程 | PASS | 终止后 pty-daemon 子进程数 `1→0`，daemon 存活，无活跃终端记录；测试结束 `leakedOwnedProcesses=[]` |

> 隔离细节：PTY 套件每轮使用随机 `ORGANIZATION_ID`（避免与共享环境 `pty-daemon` 的 socket 冲突）并在结束按 `YANHUO_TEST_ENV_ID` 仅回收自己拉起的 daemon；不会影响共享联调环境。

---

## 4. P1-2 清理/停止安全加固与负向验证

### 4.1 修复内容

- **`level3-linux-preflight.sh`**：
  - 根目录规范化与白名单校验（必须在 `/tmp` 下且名为 `yanhuo-*`、不允许 `.`/`..`、不允许符号链接、必须带 `.yanhuo-test-root.json` 且 `rootDir` 一致）；非空无归属目录一律拒绝。
  - `clean` 仅清理带归属标识的 `state/` 与 `run-*`：先整体校验（符号链接、逃逸根目录、非空无归属）后执行；任一异常即整体拒绝且不删除任何内容；删除前二次校验；删除使用 `rm -rf --one-file-system`；空无归属目录仅 `rmdir`。
  - `stop` 校验 `/proc/<pid>/stat` 第 22 列 `startTime`、`/proc/<pid>/cmdline`（必须为 `node <ROOT>/host-runtime/host-service.js`）、`/proc/<pid>/environ` 中的随机 `YANHUO_TEST_ENV_ID` 与 uid；不一致则拒绝发送信号并保留 PID 文件。`pty-daemon` 与 mock 通过 env token + cmdline 精确回收，并清理对应 `--socket`。
  - `stop/clean` 不会删除根目录、`bin/`、`host-runtime/` 与根标识。
  - 新增 `selftest` 命令及 JSON 报告。
- **`level3-linux-stage.ts`**：`--out-dir` 递归删除防护（命名白名单 + 禁止根/仓库/家目录 + 禁止符号链接 + 非空必须有 `.yanhuo-stage-root.json` 且 `rootDir` 一致）；新建目录写入标识。
- **`level3-linux-real-integration.mjs`**：启动校验根归属标识；每个 `run-*` 写入 `.yanhuo-test-run.json`；`clean` 可证明归属。
- **`level3-linux-deploy.ps1`**：远端部署前校验根归属标识，拒绝非空无归属目录；替换运行目录前强制调用 `stop`（身份校验失败即中止部署）。

### 4.2 负向与正向实测

- `LEVEL3_SELFTEST_REPORT=.../preflight-selftest-report.json bash level3-linux-preflight.sh selftest` → **8/8 PASS**（T1–T8 见 `docs/yanhuo-linux-host-integration.md` 第 3.2 节与原始 JSON）。
- 真实根目录负向：
  - 创建无标识目录 `/tmp/yanhuo-level3-linux/run-sentinel-negative/keep.txt`（内容 `KEEP_ME_SENTINEL`）→ `clean` 返回 `rc=1`，日志：`REFUSED: non-empty unowned run dir (missing/invalid .yanhuo-test-run.json)`，哨兵保留且已归属的 `state/` 未被删除。
  - 移除哨兵目录后执行 `clean` → `rc=0`，删除 8 个已归属目录（1 个 `state` + 7 个 `run-*`），根标识 `.yanhuo-test-root.json` 保留，随后成功重新启动共享环境。
- 真实运行进程回收：`stop` 依次身份校验后停止 Host（`PID 1134984`）、mock（`PID 1135074`）和 1 个已归属 `pty-daemon`；重启后 `check` 返回 `PASS`。

---

## 5. 鉴权、端口绑定与远程连接验证

- **绑定**：`ss -ltnp` 实测 Host 仅 `LISTEN 127.0.0.1:14879`；mock 仅 `127.0.0.1:33679`；pty-daemon 仅 Unix domain socket（`/tmp/superset-ptyd-<hash>.sock`，`srw-------`）。`check` 对 Host/IP 的监听行强制要求 `127.0.0.1:<port>`，否则失败。
- **鉴权**：共享环境实测 `/trpc/project.list`、`/chat-v3/trpc/listSessions` 未授权与错误 Bearer 均 `401`；正确 PSK 的 `health.check`、`agents.yanhuoCoderEngineGet` 均 `200`。Level 3 套件 A5/A6/A7 同时覆盖 WS 订阅拒绝与正确 token 成功。
- **SSH 隧道实测（Windows 本机→测试机）**：`ssh -N -L 127.0.0.1:14979:127.0.0.1:14879 yanhuo001.boxd` 建立后，本机经隧道访问：未授权 `/trpc/project.list`=`401`、未授权 `/chat-v3/trpc/listSessions`=`401`、错误 token=`401`、正确 PSK `health.check`=`200`、`agents.yanhuoCoderEngineGet`=`200`。
- **未开放公网端口**：未调用 `boxd machine proxy`/`domain`，未修改测试机防火墙/nginx/生产服务配置。
- **公开端点说明**：`/trpc/health.check` 为公开健康检查（返回 `status/pid/version`，无凭据/敏感数据）；其余接口全部要求鉴权。

---

## 6. 共享联调环境当前状态

- 运行命令：`LEVEL3_HOST_PORT=14879 LEVEL3_MACHINE_ID=linux-l4-dev-01 LEVEL3_MOCK_PORT=33679 bash level3-linux-preflight.sh start`
- `check` 结果：`PASS`（根标识、PID 身份、仅回环监听、401/200 鉴权、pty-daemon、mock、运行包哈希全部通过）。
- 当前进程：Host `pid=1137897`（`127.0.0.1:14879`，`machineId=linux-l4-dev-01`）；pty-daemon `pid=1137934`；mock-provider `pid=1137987`（`127.0.0.1:33679`）。**进程号可能随重启变化，连接前请以 `level3-linux-preflight.sh check` 为准。**
- 模拟模型实测：`POST http://127.0.0.1:33679/v1/chat/completions` 返回 SSE 增量 `MOCK_REPLY:...`（未调用任何外部模型）。
- 联调环境**保持运行**，未经主 Agent 通知不执行 `stop`/`clean`。

---

## 7. 未验证项与边界（透明披露）

1. **`linux-arm64`**：无 `aarch64` 实机，`NOT TESTED`；本轮仅 `linux-x64`。
2. **真实付费模型**：按红线未调用；全部使用回环模拟模型（目标/诱饵双 mock 隔离，诱饵请求 `0`）。
3. **真实 Bot 远程通道（Level 5）**：测试机未部署 `yanhuo-remote-v2` 的 `hostd/relayd/controld` 与真实消息平台；本环境只提供可被其接入的 Host Service（回环 + SSH 隧道 + 鉴权）。若子 Agent 4 需要真实通道，需由主 Agent 统一安排，不能用本报告声称 Level 5 已通过。
4. **桌面 Electron Level 4 实机 UI**：由子 Agent 3 使用本共享环境继续验收；本报告不代替桌面 UI 验收结论。
5. **测试机非独占**：`/tmp/yanhuo-level4-desktop/project-b` 为其他子 Agent 创建的目录，本环境未触碰；共享环境与独立测试实例通过随机 `ORGANIZATION_ID`/独立端口/独立 env token 隔离。
6. **已知构建/部署细节**：测试机无 `gzip`；Windows `scp` 上传大文件偶发断流需重试；`@agentclientprotocol/claude-agent-acp` 为无 main 的 bin-only 包，preflight 依赖检查对其按 package 目录 + `bin` 校验。
