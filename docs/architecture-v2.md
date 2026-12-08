# 烟火 Remote（YanhuoRemote）架构重构与技术选型工程方案（V2.0 评审改进版）

- **文档编号**：YH-ARCH-REMOTE-V2.0
- **评审基准**：Grok 初步选型建议 + SWE 2.1 初版分析方案 + 本地四套代码实勘（`paradev-build` / `paradev-fork` / `squilla-remote` / `yanhuo-chat`）+ OpenMotion / OpenDesign 源码核查
- **修订日期**：2026-12-07
- **适用范围**：支持多 Coding CLI（Claude Code、Codex、Gemini CLI、OpenCode、Mistral Vibe、ZCode 等）、ACP 优先统一接入、手机远程控制 Windows/桌面端 Agent、安全多 Agent Bot 编排的自托管新架构设计
- **当前状态**：纯架构评审与工程蓝图（未修改任何现有仓库源码）

---

## 目录

- [0. 对 SWE 2.1 方案的逐项审核诊断与 V2.0 修正总览](#0-对-swe-21-方案的逐项审核诊断与-v20-修正总览)
- [1. 现状实勘诊断：为什么不能继续在 Paradev Fork 上魔改](#1-现状实勘诊断为什么不能继续在-paradev-fork-上魔改)
- [2. OpenMotion 与 OpenDesign 深度复盘：真正该抄什么](#2-openmotion-与-opendesign-深度复盘真正该抄什么)
- [3. 技术栈终局选型：收敛复杂度，拒绝“三语言叠床架屋”](#3-技术栈终局选型收敛复杂度拒绝三语言叠床架屋)
- [4. V2.0 目标总体架构设计](#4-v20-目标总体架构设计)
- [5. 核心子系统规格设计](#5-核心子系统规格设计)
  - [5.1 通信与隧道层：基于 Yamux over WSS 的零握手多路复用](#51-通信与隧道层基于-yamux-over-wss-的零握手多路复用)
  - [5.2 多 CLI 统一接入层：三级驱动模型（ACP + Stream/Argv + ConPTY）](#52-多-cli-统一接入层三级驱动模型acp--streamargv--conpty)
  - [5.3 会话真相源、断线追平与弱网写幂等](#53-会话真相源断线追平与弱网写幂等)
  - [5.4 Bot 编排体系重构：从“裸跑 Shell 玩具”升级为“Coding Agent 督导员”](#54-bot-编排体系重构从裸跑-shell-玩具升级为-coding-agent-督导员)
  - [5.5 客户端策略：一套 Web/PWA 内核统合手机与桌面](#55-客户端策略一套-webpwa-内核统合手机与桌面)
- [6. Windows 一等公民专项工程规范（重中之重）](#6-windows-一等公民专项工程规范重中之重)
- [7. 存储模型（SQLite WAL）与新仓库目录结构](#7-存储模型sqlite-wal与新仓库目录结构)
- [8. 存量资产去留裁决清单（保留 / 提炼 / 废弃）](#8-存量资产去留裁决清单保留--提炼--废弃)
- [9. 分阶段迁移路线图与量化验收指标（M0 ~ M4）](#9-分阶段迁移路线图与量化验收指标m0--m4)

---

## 0. 对 SWE 2.1 方案的逐项审核诊断与 V2.0 修正总览

SWE 2.1 的初版方案在大方向上有 4 个判断是对的：① 不应继续在 Paradev 巨型 Fork 上打补丁；② 不应全量用 Laravel Go 或全量用 Rust 重写；③ 反向隧道与 Session Journal/Replay 是核心资产；④ 当前 Bot 直接裸跑 Shell 权限失控。

但在深入核对本地代码（`packages/host-service/src/app.ts`、`acpCatalogue.ts`、`DaemonSupervisor.ts`、`tools/start-backend.ps1`、`squilla-remote`）及外部开源仓库（`nexu-io/openmotion` 与同团队 `nexu-io/open-design`）后，SWE 2.1 方案存在 **9 项关键技术误判、架构冗余与落地断层**。V2.0 逐一修正如下：

| 编号 | 问题定性 | SWE 2.1 原方案写法与工程缺陷 | V2.0 改进方案具体改了什么 | 对应章节 |
|---|---|---|---|---|
| **A01** | **致命过度设计：Go + Rust + TS 三语言同机叠床架屋** | 建议电脑端同时跑 `Go hostd` + `Rust acpd` + `TS legacy chat-runtime` + `TS ACP translators`。单机跨 3 套语言工具链、4 层进程 IPC，个人/小团队维护与排障成本翻倍；且误以为“原生 ACP CLI 需要专门写个 Rust `acpd` 去连”。 | **砍掉独立的 Rust `acpd` 进程，后端统一收敛为纯 Go 双二进制（云端 `relayd` + 本机 `hostd`）**。因为 `gemini --acp`、`opencode acp`、`vibe-acp` 以及官方桥接包 `claude-agent-acp`、`codex-acp` **本身就已经是独立的标准 ACP stdio 子进程**！Go `hostd` 内置一套标准 ACP stdio Client（可基于 `coder/acp-go-sdk` 或精简 JSON-RPC 2.0 客户端）即可直接拉起全部原生与桥接 CLI，无需中间再夹一层 Rust 守护进程。 | 第 3 章、5.2 |
| **A02** | **过渡路线证伪：Phase 2 套壳旧 `host-service` 根本关不掉旧后端** | Phase 2 提议 `relayd → Go hostd → legacy host-service`，声称“这样不用重写就能先关掉 Postgres、Next.js API、Web 服务”。**经查 `packages/host-service/src/app.ts` 证实此路不通**：旧 `host-service` 强耦合 `cloudApiUrl (localhost:3001)`、PostgreSQL (`5433`) 和 Web OAuth 回调 (`localhost:3000/auth/desktop/success`)。直接套壳只会变成 **7 个进程同跑**。 | **废除“包裹旧 `host-service`”的伪过渡路线**。改为参照工作区 `squilla-remote` 的干净做法：**另起独立新仓（Clean-room Repo）**，`M0/M1` 直接用 `Go relayd` + `Go hostd (内嵌 SQLite WAL)` 跑通闭环，**第一天就彻底脱离 Postgres:5433、Next API:3001、Next Web:3000**；旧 Paradev Fork 仅作为只读对照参考与日常备用，两边零运行时耦合。 | 第 4 章、第 9 章 |
| **A03** | **关键调研漏项：只看了 `openmotion` 表层，漏掉 `open-design/apps/daemon` 真金白银** | 只读了 `nexu-io/openmotion` 的 `docs/local-agents.md`，断言“OpenMotion 没有本地会话执行器，只能抄它的静态配置表”。漏掉了该文档第 39 行明确引用的同团队主仓 **`nexu-io/open-design/apps/daemon/src/runtimes/`**——那里恰恰有完整的本地多 CLI 运行时与事故复盘代码。 | 补齐从 `open-design/apps/daemon` 提炼的 **4 项生产级防坑机制**：① 进程身份指纹文件（`pid + spawnedAt + ownerPid + ownerStartedAt`）启动收割孤儿 Agent；② 大 Prompt 原子临时文件落盘防 64KB 管道截断误执行；③ 宿主重启中断（`daemon_restart`）与 Agent 失败的状态及时间戳分离；④ 原生会话恢复时严禁二次注入历史 Transcript。 | 第 2 章、5.2、第 6 章 |
| **A04** | **致命平台陷阱：在 Windows 上把 `hostd` 设为 Windows Service（Session 0 隔离灾难）** | 架构图写 `hostd (Go 单二进制，Windows Service / launchd / systemd)`。在 Windows 上系统服务跑在 **Session 0**，而你的 `.claude`、`.codex`、`.zcode`、Windows 凭据管理器、用户 `PATH`、代理软件以及 OAuth 浏览器登录弹窗全在**交互式桌面会话（Session 1+）**！做成系统服务会导致 CLI 全部未登录、找不到命令且无法弹出授权页。 | **Windows 端明确禁止默认跑 Session 0 系统服务**！改为 **用户态托盘守护进程（User-Session Tray Daemon）**：通过 `HKCU\...\Run` 或 `InteractiveToken` 计划任务随用户登录自启，驻留系统托盘，完整继承用户凭据与环境，并提供“锁屏防休眠（`SetThreadExecutionState`）”开关。Linux 无头服务器才用 `systemd --user` 或常规 `systemd`。 | 第 6 章 |
| **A05** | **Windows 子进程与编码细节缺失** | 本地 Git 历史近一半提交在修 Windows 黑框闪烁、`.cmd` 转义丢斜杠、`wmic` 移除、TUN 代理断连，但 SWE 2.1 对 Windows 进程管理几乎零着墨。 | 制定 **Windows 六条硬规范**：① 强制绑定 **Windows Job Object (`KILL_ON_JOB_CLOSE`)** 杜绝孙进程（LSP/测试/MCP）泄漏锁文件；② npm `.cmd` shim 解析底层 `.js` 用 `node.exe` 直起，绕过 `cmd.exe` 引号注入与弹窗；③ 全链路 `CREATE_NO_WINDOW` + 强制 `PYTHONUTF8=1` / UTF-8 管道；④ 本地 IPC 用带当前用户 SID ACL 的 Named Pipe；⑤ 电源唤醒与网卡切换事件触发 1s 快速重连；⑥ 全路径兼容含中文/空格目录。 | 第 6 章 |
| **A06** | **协议层空泛：未给出 v3 多路复用与流控背压（Backpressure）具体方案** | 仅提了一句“设计 v3 multiplexed stream”，未说明如何解决单连接队头阻塞与手机慢网拖爆中继内存的问题。 | 明确采用 **`hashicorp/yamux` 承载于单条出站 WSS 连接之上**：新开请求流 **0 TLS 握手开销（<1ms）**；自带每流 **256KB 滑动窗口背压控制**，终端狂刷屏时不会卡死心跳或 `cancelTurn` 取消指令；同时保留 HTTP/WS 语义兼容层。 | 5.1 |
| **A07** | **接入面过窄：把非 ACP CLI 一刀切丢进纯 PTY，忽略本机 ZCode / OpenSquilla 资产** | 只分了 ACP 和裸 PTY 两类，未考虑你本机重度配置的 ZCode (`zcode --prompt`)、Hermes (`hermes -z`) 等非 ACP 命令行工具，也未规划 `~/.yanhuo/providers.json` 与 `~/.zcode` 20+ 网关资产的去向。 | 设计 **三级 `AgentDriver` 统一接口**：Tier-1 `AcpDriver`（原生 + 官方桥接 ACP）→ Tier-2 `OneShotStreamDriver`（适配 `zcode`/`hermes`/`aider` 等参数流式 CLI）→ Tier-3 `ConPtyDriver`（任意交互终端兜底）；并将 `yanhuo-store.ts` 的多网关/ZCode 导入能力完整沉淀进 `hostd` 配置中心。 | 5.2、第 8 章 |
| **A08** | **手机端远程闭环残缺：缺弱网写幂等、锁屏审批推送、大负载裁剪** | 只提了读方向 `since=cursor` 重放，漏掉手机电梯弱网重复点击导致的“双发 Prompt”，以及手机锁屏 WebSocket 断开后“Agent 卡在等审批却无人知晓”的核心痛点。 | 补齐移动端三大工程机制：① 所有写操作强制带 `commandId`（`hostd` 落表幂等去重）；② `hostd`/`relayd` 内置 **Webhook/Push 通知器**（支持 Bark / 飞书 / Telegram / 企业微信 / WebPush，当 `approval.requested` 或 `turn.completed/failed` 时秒推手机通知，点开直达会话）；③ 消息大纲（Outline）与大体积 Tool Output / Diff 按需分页拉取分离。 | 5.3、5.5 |
| **A09** | **Laravel Go 评估缺少可操作隔离边界** | 只说“太新不建议放第一版”，如果用户确实想参与 Laravel Go 生态/活动，没有给出安全用法。 | 给出 **双选拍板**：默认推荐 **零框架纯 Go 标准库栈**（最稳最快）；若需参与 Laravel Go 活动，采用 **“控制面门户挂接法”**——仅用 Laravel Go 写云端用户/配对/任务看板 Web 门户，将核心 `yamux` 隧道作为原生 `net/http.Handler` 挂载，而电脑端 `hostd` 保持 100% 纯 Go 零框架依赖。 | 第 3 章 |

---

## 1. 现状实勘诊断：为什么不能继续在 Paradev Fork 上魔改

基于当前工作区的实测数据，继续在 `paradev-build` / `paradev-fork` 上演进已经触及工程临界点：

1. **分叉偏离度失控**：`git diff upstream/main..HEAD` 显示已改动 **1,423 个文件（+47,051 / -168,724 行）**。既无法低成本合并上游修复，又背负着上游为“多租户 SaaS + 云端沙盒舰队 + 桌面重型 IDE”设计的庞大骨架。
2. **本地自托管链路极度脆弱**：如 `paradev-build/AGENTS.md` 第 294-304 行及 `tools/start-backend.ps1` 所示，为了在一台 Windows 电脑上跑起所谓的“本地自托管”，竟然需要先用外部 PowerShell 脚本拉起 **PostgreSQL (`:5433`) + Next.js Cloud API (`:3001`) + Next.js Web (`:3000`) + Node Relay (`:4734`)** 四个后台服务，Electron 桌面端连登录都要绕道 `:3000/auth/desktop/success` 回跳拿令牌。重启电脑忘跑脚本就直接 `ECONNREFUSED`。
3. **代码体积与有效功能严重倒挂**：
   - `apps/api`（约 2.6 万行，38 个依赖，含 Stripe、Upstash、Slack、Linear、Notion、Resend、Sentry 等）；
   - `apps/mobile`（128 个 npm 依赖，大量 iOS 26 / EAS / PostHog / LiveActivity 专属逻辑）；
   - `packages/i18n`（每次改一句英文文案被迫同步编译 18 国语言 `.po` 词库，一旦漏填严格模式直接炸构建，见你最近一次 commit `1736e68d6` 改了 18 个 `.po` 文件共上万行）；
   - `plugins/*`（25+ 个第三方商业 SaaS 插件清单与生成校验链）；
   - `packages/trpc/src/lib/yanhuo-bot/local-realtime-hub.ts`（为了绕开 Cloudflare Worker `apps/realtime`，不得不在 Next.js API 进程里手撸底层 RFC6455 WebSocket 字节帧解析器，并用 `globalThis.__yanhuoRealtimeHub` 维持状态）。
4. **工作区里的另外两个实验仓其实已经指明了正确方向**：
   - `squilla-remote`（单文件 Node Relay + 轻量 Host Agent + 单套 Vite React PWA + Capacitor/Electron 薄壳）证明了**反向隧道 + 单套前端**可以做到极度清爽；
   - `paradev-build/packages/chat-runtime` + `acpCatalogue.ts` 则证明了 **ACP 统一抽象 + 本地 SQLite 事件日志（Journal）+ 游标重放（Replay）** 是驱动多 Coding Agent 最稳的核心模型。

**核心战略拍板**：把 `squilla-remote` 的极简拓扑与 `chat-runtime` 的严谨会话状态机结合起来，用 Go 重塑底座，建立全新的 **YanhuoRemote V2** 独立仓库。

---

## 2. OpenMotion 与 OpenDesign 深度复盘：真正该抄什么

通过对 `nexu-io/openmotion` 与同团队核心仓 `nexu-io/open-design` 的代码级排查，应明确区分“表层业务（视频/设计编辑器，完全不抄）”与“底层本地 Agent 接入工程（重点吸收以下 6 条）”：

### 2.1 从 `openmotion` 吸收的 3 项设计
1. **声明式双层 Agent 注册表（`shared/local-agents.ts`）**：
   - 将 **“Agent CLI 身份（Codex / Claude / Gemini / OpenCode / Vibe / Kimi / Qwen / Devin / Grok 等）”** 与 **“API 模型网关 Provider（OpenAI / Anthropic / 基元 / Ollama）”** 彻底解耦为两张表，绝不混为一谈。
   - 每个 Agent 定义显式声明：`bin`、`binAliases`、`acpBin`（如 `vibe-acp` 独立二进制）、`acpArgs`、`acpFallbacks`（如 Gemini `['--acp']` 失败自动回退 `['--experimental-acp']`）、`discovery` 探测策略、`loginArgs` 与 `modelFlag`。
2. **两阶段无副作用探测（`docs/local-agents.md` + `packages/local-atoms/detect.ts`）**：
   - **列表态（Fast Scan）**：仅扫描 `PATH` 与已知安装目录文件是否存在，耗时 `<50ms`，**绝不拉起所有 CLI 子进程**（否则 20 个 Node/Python CLI 同时冷启动会直接卡爆 Windows CPU 并疯狂弹窗）。
   - **检视态（Bounded Probe）**：仅当用户选中或手动刷新某个 Agent 时，才在独立临时空目录、带严格超时（3~10s）和禁用外部插件/MCP 标记下执行版本、登录态与模型列表探测，结果缓存落盘。
3. **统一宿主原子能力契约（`UniversalHostBridge` / `connect-script`）**：
   - 把本地特权能力收敛为严格 Schema 校验的少量原子接口，同时支持桌面壳 IPC 与浏览器环回口调用，且**绝不拷贝或托管 CLI 自身的 OAuth 隐私凭据文件**（认证权威永远归 CLI 自己）。

### 2.2 从 `open-design/apps/daemon/src/runtimes` 吸收的 3 项硬核防坑机制（SWE 2.1 遗漏项）
4. **孤儿 Agent 进程精准收割（`agent-process.ts`）**：
   - 痛点：远程控制的 Coding Agent 常开着自动改文件权限（如 `bypassPermissions` / `agent-full-access`）。若 `hostd` 崩溃重启，脱离管控的子进程会在后台继续盲目改代码。
   - 方案：每次 spawn Agent 前，在 `runs/<sessionId>/process-<pid>.json` 写入 `{ pid, processCreateTime, ownerPid, ownerStartTime, cwd, harness }`。Windows/Linux 的 PID 会被操作系统快速复用，必须同时比对 **进程创建时间戳（误差窗 2s）** 确认就是当年那个孤儿进程后，在 `hostd` 启动自检时安全清理或重新接管。
5. **防 64KB 管道截断原子输入（`openCompletePromptAsStdin`）**：
   - 痛点：对通过 stdin 接收长上下文的 CLI，OS 管道缓冲仅 64KB；若写入中途宿主异常断开，CLI 读到半截文本 + EOF 会当成完整指令直接执行造成破坏。
   - 方案：对非 ACP 流式/单轮 CLI，长输入一律先原子写入 `0600` 临时文件再将只读文件句柄作为子进程 `stdin`（或通过 CLI 专用 `--prompt-file` 传入）。
6. **防历史重复注入与重启时间失真（`types.ts` + `run-restart-recovery.ts`）**：
   - 对支持原生会话恢复（ACP `session/load` 或 CLI `--resume`）的驱动，只发送本轮增量消息，严禁再次拼接历史对话文本；
   - `hostd` 重启恢复未完结 Turn 时，将其状态置为 `interrupted_by_restart`（区别于模型报错 `failed`），且结束时间戳取 SQLite Journal 最后一条事件的真实时间，不在 UI 上制造虚假的超长耗时。

---

## 3. 技术栈终局选型：收敛复杂度，拒绝“三语言叠床架屋”

### 3.1 各层级技术选型拍板表

| 架构层级 | SWE 2.1 建议 | **V2.0 最终拍板** | 核心工程理由 |
|---|---|---|---|
| **云端中继服务 (`relayd`)** | Go | **Go 1.24+（单静态二进制）** | 公网 VPS（如 1C1G 东京节点）内存占用 `<25MB`，单进程轻松承载数千并发长连接与 `yamux` 流转发，`scp` 一个文件 + `systemd` 10 秒部署完毕。 |
| **电脑端守护核心 (`hostd`)** | Go | **Go 1.24+（单可执行程序，含系统托盘）** | 原生调用 Windows Win32 API（Job Object、Named Pipe ACL、系统托盘、电源事件），内置 `modernc.org/sqlite`（纯 Go 无 CGO SQLite WAL），彻底消灭本机安装 Postgres / Redis / 多套 Node 服务的噩梦。 |
| **ACP 接入与会话运行时** | Rust `acpd` + TS `chat-runtime` 双轨 | **直接内聚进 Go `hostd`（`internal/acp`）** | **最关键减法**！不管是原生 ACP CLI（`gemini`、`opencode`、`vibe-acp`）还是官方桥接器（`claude-agent-acp`、`codex-acp`），在进程边界上全都是 **stdio JSON-RPC 2.0 子进程**。Go 直接用 goroutine 读写 `stdin/stdout` 管道 + `coder/acp-go-sdk`（或自研 800 行精简宽松 Schema 编解码器）即可统一驱动全部 CLI，延迟 `<0.1ms`，省掉整个 Rust 子工程和跨进程二次转发！ |
| **Claude / Codex 协议翻译器** | 短期保留 TS 包 | **按外部插件二进制/脚本调用官方 npm 包** | `@agentclientprotocol/claude-agent-acp` 与 `@agentclientprotocol/codex-acp` 视同用户电脑上安装的普通外部工具（与 `claude`、`codex` 本体一样由 npm 管理），`hostd` 只管按标准 ACP 协议拉起它们，不把 Node 运行时耦合进 `hostd` 源码仓。 |
| **Bot 编排与多网关调用** | Go（或实验 Laravel Go） | **Go（内聚于 `hostd/internal/bot`）** | Bot 需要直接调度本机 `AgentSessionManager` 并读取本地 `~/.yanhuo` / `~/.zcode` 网关配置，放在 `hostd` 进程内是内存级函数调用，最稳、最快、离线也能跑定时任务。 |
| **手机端与 Web 端** | TS + React + PWA + Capacitor | **TS + React 19 + Vite PWA（可选 Capacitor 壳）** | 延续 `squilla-remote` 已验证路线：一套响应式移动端优先 Web 代码，由 `relayd` 直接静态托管；手机浏览器即开即用，需原生推送/桌面图标时套一层极薄 Capacitor 壳，彻底抛弃 128 个依赖的 Expo 重型工程。 |
| **Windows 桌面端 UI** | 短期旧 Electron，长期评估 Tauri | **阶段一：`hostd` 托盘 + 浏览器打开本地 Web UI；阶段二：Tauri v2 薄壳（可选）** | `hostd` 本身就在 `127.0.0.1` 提供与远程完全一致的 Web 工作台页面，点托盘图标直接用系统浏览器/Edge App 模式打开，**0MB 额外安装包体积**；后期真需要独立窗口快捷键再加 Tauri v2 薄壳。 |

### 3.2 关于“Laravel Go”的客观裁决与参赛预案

- **客观事实**：Laravel 官方确实于 2026-12-02 发布了 `laravel/go` 首个 0.x Beta（要求 Go 1.27+，基于标准库 `net/http` 提供路由、ORM、队列、Workflow 与 Inertia）。
- **工程适用性**：
  1. **常规生产路线（推荐）**：**不用 Laravel Go**。你的系统核心是二进制流隧道、子进程管控、JSON-RPC 流式状态机与本地 SQLite 事件溯源，纯 Go 标准库 + 4 个成熟基础库（`coder/websocket`、`hashicorp/yamux`、`modernc.org/sqlite`、`golang.org/x/sys`）代码更少、零 Beta 破坏性更新风险。
  2. **若你明确要参加 Laravel 活动（安全挂接方案）**：
     - 电脑端 `hostd` **严禁**引入 Laravel Go；
     - 云端拆出一个 `cloud-portal`（用 Laravel Go 编写用户登录、烟火社区 OAuth 对接、主机配对码生成、任务审计后台页面）；
     - 利用 Laravel Go 兼容原生 `net/http.Handler` 的特性，将纯 Go 编写的 `relaycore.Handler` 直接挂载在 `/tunnel/*` 路由下。这样既能完整展示 Laravel Go 的 Auth / Models / Workflows / Inertia 特性拿满活动分，又保证核心隧道代码随时可剥离独立运行。

---

## 4. V2.0 目标总体架构设计

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                     客户端层（同一套 React + TS 代码库）                    │
│  [手机浏览器 PWA / Capacitor App]      [PC 浏览器本地直连 / Tauri 薄壳]     │
└──────────────────┬──────────────────────────────────────┬───────────────┘
                   │ 公网 HTTPS / WSS                     │ 本地回环 HTTP/WS
                   │ (离线/外出远程控制)                    │ (127.0.0.1:4880 零延迟)
                   ▼                                      │
┌──────────────────────────────────────────┐              │
│   relayd（公网云服务器 · Go 单二进制 <20MB） │              │
│  - 烟火 OAuth / 配对令牌签发与设备鉴权       │              │
│  - 在线状态表 (Presence) & 离线推送网关      │              │
│  - Yamux Stream Router（零聊天正文落盘）    │              │
└──────────────────┬───────────────────────┘              │
                   │ 单条出站长连接 WSS + Yamux 多路复用      │
                   │ (电脑无需公网 IP、无需开放任何入站端口)    │
                   ▼                                      ▼
┌─────────────────────────────────────────────────────────────────────────┐
│             hostd（Windows 用户态托盘守护进程 · Go 单二进制）               │
│                                                                         │
│  ┌────────────────────┐  ┌────────────────────┐  ┌───────────────────┐  │
│  │  Control & Auth    │  │  Session Runtime   │  │  Bot Orchestrator │  │
│  │ - 本地/远程统一 API  │  │ - 单调 seq 事件总线 │  │ - 任务拆解与队列   │  │
│  │ - commandId 幂等锁  │  │ - 33ms Delta 合并  │  │ - 调度 Coding CLI │  │
│  │ - 审批门禁 & 通知触发│  │ - 游标断线重放      │  │ - 异常升级人工审批 │  │
│  └─────────┬──────────┘  └─────────┬──────────┘  └─────────┬─────────┘  │
│            └───────────────────────┼───────────────────────┘            │
│                                    ▼                                    │
│  ┌───────────────────────────────────────────────────────────────────┐  │
│  │         SQLite WAL 本地真相库 (~/.yanhuo-remote/state.db)          │  │
│  │  projects | workspaces | sessions | turns | journal_events | bots │  │
│  └─────────────────────────────────┬─────────────────────────────────┘  │
│                                    ▼                                    │
│  ┌───────────────────────────────────────────────────────────────────┐  │
│  │     Process Supervisor (Windows Job Object + 孤儿进程指纹收割)      │  │
│  └──────────┬──────────────────────┬───────────────────────┬─────────┘  │
└─────────────┼──────────────────────┼───────────────────────┼────────────┘
              │ Tier-1: ACP stdio    │ Tier-2: Argv/JSONL    │ Tier-3: ConPTY
              ▼                      ▼                       ▼
   ┌────────────────────┐  ┌────────────────────┐  ┌────────────────────┐
   │ 原生/官方桥接 ACP    │  │ 单轮/流式 CLI 适配  │  │ 交互式终端兜底      │
   │ - gemini --acp     │  │ - zcode --prompt   │  │ - PowerShell / Git │
   │ - opencode acp     │  │ - opensquilla -m   │  │ - CLI 首次交互登录  │
   │ - vibe-acp         │  │ - hermes -z        │  │ - 任意未知新 CLI    │
   │ - claude-agent-acp │  │ - aider            │  │                    │
   │ - codex-acp        │  │                    │  │                    │
   └────────────────────┘  └────────────────────┘  └────────────────────┘
```

### 架构四大铁律
1. **电脑端 `hostd` 是唯一业务状态真相源**：无论是手机走公网 `relayd` 连进来，还是你在电脑前打开本地页面，调的都是同一个 `hostd` 实例、看的是同一份实时会话流，手机发一半的话电脑上无缝接着看。
2. **云端 `relayd` 严禁存代码与对话正文**：`relayd` 只存极小量的用户账号、已配对主机公钥/令牌哈希和在线心跳状态；所有代码、Prompt、Diff、API Key 永远留在你自己的电脑上。
3. **零外部重依赖启动**：Windows 电脑只需双击/开机自启一个 `yanhuo-hostd.exe`，内嵌 SQLite 与静态前端资源，**不再需要本地跑 PostgreSQL、Next.js API、Next.js Web**。
4. **认证权与执行权归位**：各 Coding CLI 使用其原生账号体系（你在终端登过一次 Claude/Codex/Gemini/ZCode，`hostd` 直接继承）；Bot 使用 `providers.json` 多网关模型做大脑，通过受控接口指挥 Coding CLI 干活。

---

## 5. 核心子系统规格设计

### 5.1 通信与隧道层：基于 Yamux over WSS 的零握手多路复用

替代旧版“每个 HTTP/WS 请求发 ticket 再让 host 新建一条 TLS WebSocket 回拨”的高延迟模式：

1. **建链握手**：
   - `hostd` 启动后向 `wss://<relay-domain>/v3/tunnel` 发起单条出站 TLS WebSocket 连接，Header 携带 `Authorization: Bearer <host_device_token>`（支持 Ed25519 设备密钥签名或高熵配对 Token）。
   - 握手校验通过后，双方将该 WebSocket 底层字节流直接交给 **`hashicorp/yamux`** 会话管理（`hostd` 作为 `yamux.Server` 接受流，`relayd` 作为 `yamux.Client` 按需 `OpenStream`）。
2. **流头部路由协议（轻量 1 行 JSON Header）**：
   - 当手机请求 `relayd` 的 `/api/hosts/{hostId}/rpc` 或订阅 `/api/hosts/{hostId}/events` 时，`relayd` 在既有 `yamux` 会话上 `OpenStream()`（耗时 `<0.5ms`，无额外网络连接开销）；
   - 流首行写入路由元信息：`{"kind":"rpc|stream|pty","userId":"u_1","path":"/v1/sessions/subscribe"}\n`，随后双向零拷贝 `io.Copy` 透传字节流。
3. **流控、心跳与优雅顶替**：
   - **独立流背压**：每个 `yamux` Stream 独立 256KB 接收窗口。手机切弱网导致某条终端输出流阻塞时，其他控制流（如点击“紧急停止 `cancelTurn`”）依然毫秒级畅通。
   - **保活参数**：沿用经实践验证的参数——每 `25s` 应用层 Ping，`60s` 无入站流量判定半开死链立即断线重拨（指数退避 `500ms -> 1s -> 2s -> 5s` 封顶，带 20% 随机抖动）。
   - **连接顶替码**：保留 `4409 Replaced` 语义——同一 `hostId` 新连接注册时踢掉僵尸旧连接，旧连接收到 `4409` 立即退出重试循环，防止两台误配同 ID 的机器互相无限顶号。

### 5.2 多 CLI 统一接入层：三级驱动模型（ACP + Stream/Argv + ConPTY）

在 `hostd` 内部定义统一的 Go 接口 `AgentDriver`，屏蔽不同 CLI 的协议差异：

```go
type AgentDriver interface {
    Probe(ctx context.Context) (AgentStatus, error) // 版本、登录态、可用模型与推理档位
    StartSession(ctx context.Context, opts SessionStartOpts) (LiveHandle, error)
    DiscoverNativeSessions(ctx context.Context, cwd string) ([]NativeSessionMeta, error)
}

type LiveHandle interface {
    Prompt(ctx context.Context, turnID string, parts []ContentPart) error
    Steer(ctx context.Context, parts []ContentPart) (accepted bool, err error)
    CancelTurn(ctx context.Context) error
    RespondApproval(ctx context.Context, approvalID string, decision ApprovalDecision) error
    SetOption(ctx context.Context, key, val string) error // 动态切 model / mode / effort
    Events() <-chan NormalizedEvent
    Close() error
}
```

#### 三级驱动分工：
- **Tier-1：`AcpStdioDriver`（主力一等公民，覆盖 80% 核心 Coding Agent）**
  - **适用对象**：
    - 原生支持 ACP 的 CLI：`gemini --acp`、`opencode acp`、`vibe-acp`、`kimi acp`、`qwen --acp`、`devin acp`；
    - 通过官方轻量转换包接入的 CLI：`claude`（经 `@agentclientprotocol/claude-agent-acp`）、`codex`（经 `@agentclientprotocol/codex-acp`）、`pi`（经 `pi-acp`）。
  - **关键实现约束**（吸收自 `paradev-build` 近期真实 Bug 修复）：
    - **配置请求串行锁**：吸收 commit `dead20acf` 教训（并发发 `setMode` 与 `setConfigOption` 会导致部分 ACP Server 如 `vibe-acp` 死锁超时 30s），同一会话的所有控制面 RPC 必须经单协程队列串行下发；
    - **宽松 JSON 解析（Loose Schema）**：吸收 `chat-runtime/src/harness/acp/wire.ts` 经验，同时兼容 ACP v1 与 v2 字段差异（如 `agentCapabilities` vs `capabilities`，工具字段三态 `null`），忽略未知扩展字段不报错；
    - **空闲进程回收策略**：会话超过 `30 分钟` 无活动且无运行中 Turn 时，自动优雅关闭闲置 CLI 子进程释放内存；用户再次发消息时利用持久化的 `nativeSessionId` 透明静默拉起恢复（`session/load`）。
- **Tier-2：`OneShotStreamDriver`（兼容无 ACP 的实用 CLI）**
  - **适用对象**：你本机在用的 **ZCode (`zcode --prompt`)**、**OpenSquilla (`opensquilla agent -m`)**、**Hermes (`hermes -z`)**、**Aider** 等。
  - **工作机制**：每次 Turn 采用 `open-design` 的原子临时文件/参数安全传入机制拉起进程，实时读取 stdout/JSONL 转换为统一的 `NormalizedEvent`（`turn.started` -> `delta.text` -> `turn.completed`），让手机端用完全同一套聊天界面无缝使用这些工具。
- **Tier-3：`ConPtyDriver`（交互式终端万金油兜底）**
  - **适用对象**：首次扫码/OAuth 登录 CLI（如 `claude auth login`、`codex login`）、手动跑 `git` / 测试命令、或刚发布尚未适配的新 CLI。
  - **工作机制**：维护环形字节缓冲（512KB Replay Buffer），支持手机端随时打开迷你终端面板查看并输入确认键。

### 5.3 会话真相源、断线追平与弱网写幂等

手机远程控制的核心体验不取决于顺风局，而取决于**切后台、进电梯、Wi-Fi 切 5G 时的零丢包与零重发**：

1. **双通道分离（持久化大事记 + 瞬态流式增量）**：
   - **持久化事件（Durable Journal）**：每条用户消息、助手完整消息段、工具调用开始/状态变更/结果、权限审批请求/决议、Turn 结束与 Token 用量，全部在单事务内分配会话内严格递增整数 **`seq`** 并写入 SQLite `journal_events` 表。
   - **瞬态增量（Coalesced Deltas）**：打字机流式文本/思考过程在内存中按 **`33ms` 窗口合并（Coalesce）** 后推送给在线订阅端，既保证丝滑观感，又避免每个 Token 刷一次磁盘写放大。一旦消息块完结，合并为单条持久化记录落盘。
2. **断线毫秒级追平协议**：
   - 客户端本地记住当前会话最后收到的 `lastSeq`。
   - 网络重连后发送 `{"op":"subscribe","sessionId":"s_1","sinceSeq":128}`：
     - `hostd` 先 flush 内存中尚未发出的合并块；
     - 从 SQLite 顺序查出 `seq > 128` 的全部事件补发；
     - 若某个正在生成的消息处于半截流式态，附带一条 `liveSnapshot` 补齐当前已生成前缀，随后无缝切入实时流。
3. **写操作强制幂等（`commandId`）**：
   - 手机发起 `createSession`、`sendPrompt`、`respondApproval`、`cancelTurn` 时必须附带客户端生成的 UUID `commandId`；
   - `hostd` 在 SQLite `command_dedupe` 表记录最近 1,000 条已接收 `commandId` 及其返回结果。弱网超时自动重试命中同 `commandId` 时直接返回原结果，**彻底杜绝同一条指令执行两遍**。
4. **移动端大负载懒加载裁剪**：
   - 工具调用若产生 `>4KB` 的标准输出或大文件 Diff，Journal 主事件只推 `summary + preview(前 30 行) + byteSize + blobId`；只有你在手机上点开折叠块时，才按 `blobId` 分页拉取全文，防止手机端流量暴涨与列表掉帧。

### 5.4 Bot 编排体系重构：从“裸跑 Shell 玩具”升级为“Coding Agent 督导员”

彻底废除旧版 `local-bot-runtime.ts` 在 Web API 里直接调 PowerShell/bash 和 `write_file` 的高危做法，将 Bot 重构为 **`hostd` 内置的编排智能体（Supervisor Bot）**：

1. **清晰的职责分层**：
   - **Bot 大脑（Brain）**：复用你在 `~/.yanhuo/providers.json`（及自动导入的 `~/.zcode` 网关）里配置的任意高性价比/高智商大模型（支持思维链预算展示）。
   - **Bot 手脚（Controlled Tools）**：Bot 默认**没有任意全盘 Shell 权限**，它拥有的是调用本地 `Session Runtime` 的结构化编排工具集：
     - `workspace.list` / `workspace.create_worktree`：查看项目或在独立 Git Worktree 开新隔离分支（防止多个任务互踩工作区文件）；
     - `agent.start_task`：选择合适的本地 CLI（例如：前端任务派给 Claude Code，复杂重构派给 Codex，长文档检索派给 Gemini CLI）下发任务书；
     - `agent.inspect_session`：读取子会话结构化进度、测试结果与变更文件摘要；
     - `agent.send_steer` / `agent.cancel`：对跑偏或死循环的子 Agent 发送纠偏指令或中止；
     - `human.request_decision`：遇到需求歧义、测试连续失败或危险操作时，挂起任务并向你的手机发送审批卡片。
2. **安全门禁与策略分级（Policy Gate）**：
   - 每个项目/Bot 可独立配置三档权限策略：
     - `ReadOnly`（只读分析/代码审查）；
     - `WorkspaceAuto`（允许在隔离 Git Worktree 内自由改代码跑测试，但 `git push`、删除分支、访问工作区外路径、修改系统配置必须弹手机审批）；
     - `FullTrust`（仅在你显式开启倒计时窗口如“未来 2 小时全权托管”时生效，全程记录不可篡改审计日志）。
3. **远端云主机协同（升级版 Cloud Node）**：
   - 如果你仍有 Linux 云服务器执行需求（对应原 `deploy/bot-cloud`），无需再用易出错的 SSH 拼接 `base64` 脚本：直接在 Linux 云机上跑同一个 `yanhuo-hostd --headless` 连入你的 `relayd`！手机和本地 Bot 就能用完全相同的协议跨机器调度“家里 Windows 主机”和“云端 Linux 主机”。

### 5.5 客户端策略：一套 Web/PWA 内核统合手机与桌面

放弃同时维护庞大的 Electron 路由树（540+ 文件）和 Expo React Native 路由树（128 个依赖）：

1. **响应式双布局单代码库（`apps/web`）**：
   - **窄屏手机视图（Mobile Layout）**：底部单手操作栏，聚焦四大高频动作——① 看在线主机与运行中 Agent 状态灯、② 审批卡片一键允许/拒绝（带 Diff 高亮预览）、③ 发语音/文字指令与切换模型/推理档位、④ 查看变更摘要与测试输出。
   - **宽屏桌面视图（Desktop Layout）**：左栏主机/项目/会话树 + 中栏对话流 + 右栏可折叠 Diff / 文件浏览 / 交互终端面板。
2. **离线通知必达闭环（Notifier）**：
   - 在 `hostd` 内置轻量 Webhook 推送模块（配置 1 个 URL 即可接入 **Bark (iOS 极推)**、**飞书/钉钉群机器人**、**Telegram Bot**、**企业微信** 或标准 **Web Push**）。
   - 触发时机：Agent 等待人工审批（`requires_action`）、长耗时任务完成（`>60s` 的 Turn 结束）、任务异常中断、宿主断网恢复。通知内附带深链，点开手机直接定位到对应会话审批按钮。

---

## 6. Windows 一等公民专项工程规范（重中之重）

针对你的主力环境是 Windows，新架构在编码第一天就必须固化以下 6 条底层规范：

1. **运行态模型：User-Session Tray Daemon（严禁默认用 Session 0 Windows Service）**
   - 编译时附带 `-ldflags="-H=windowsgui"` 消除黑框，常驻右下角系统托盘（显示当前连接状态：绿灯已连中继 / 黄灯重连中 / 蓝灯有 Agent 正在运行）。
   - 自启方式：通过当前用户注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 或用户登录触发的计划任务启动，**100% 继承当前用户的 `%USERPROFILE%`、`.claude`、`.codex`、`.zcode`、SSH Key、Git 凭据和系统代理**。
   - 托盘菜单内置实用开关：**「远程值守模式（阻止系统休眠，允许息屏）」**——调用 Win32 `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)`，彻底解决出门在外手机连回家里电脑却发现电脑自动睡眠失联的痛点！
2. **进程树强管控：Windows Job Object 防泄漏**
   - 每一个由 `hostd` 启动的 CLI 子进程，在 `CreateProcess` 挂起或启动瞬间立即 `AssignProcessToJobObject`，并设置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`。
   - 当你在手机上点击“取消/关闭会话”或重启 `hostd` 时，关闭 Job Handle 即可由 Windows 内核原子清理该 CLI 派生出的所有孙进程（Node worker、Python 工具、LSP、测试进程），彻底终结 Windows 上文件被僵尸进程锁死无法 `git checkout` 的顽疾。
3. **Windows `.cmd` / `.bat` Shim 零 Shell 化启动**
   - Windows 上通过 `npm i -g` 安装的 `claude.cmd`、`codex.cmd`、`opencode.cmd`、`gemini.cmd` 若经 `cmd.exe /c` 启动，遇到包含引号、换行、`&`、`%` 或中文空格路径极易转义损坏或注入。
   - `hostd` 启动器按优先级解析：① 同目录原生 `.exe` 优先；② 若命中 npm 生成的标准 `.cmd` 包装脚本，正则提取其指向的 `node_modules/.../cli.js` 真实入口，直接用解析到的 `node.exe` 无 Shell `CreateProcess` 启动（`CREATE_NO_WINDOW`），既安全又快。
4. **全链路 UTF-8 与路径规范化**
   - 子进程环境变量默认注入 `PYTHONUTF8=1`、`PYTHONIOENCODING=utf-8`、`LANG=C.UTF-8`、`NO_COLOR=1`（非 PTY 模式下），防止 PowerShell / Python 工具输出 GBK 字节流弄崩 JSON-RPC 解析器。
   - 所有工作区路径内部统一经 `filepath.Clean` + `filepath.EvalSymlinks` 归一化，完整测试中文路径（如 `D:\我下载的\vibe coding\...`）与盘符大小写（`d:\` vs `D:\`，曾导致旧版会话匹配失效）。
5. **TUN / 代理模式切换与睡眠唤醒自愈**
   - 监听 Windows `WM_POWERBROADCAST`（`PBT_APMRESUMEAUTOMATIC` 睡眠唤醒）及网络地址变更通知；一旦触发，不等 60s 超时，立即重置退避计时器并在 `500ms` 内重拨 `relayd`。
   - 为本地回环通信显式绕过代理（`NO_PROXY=127.0.0.1,localhost`），同时允许为各个 Agent 单独配置代理环境变量（兼容 Clash/Mihomo TUN 或 HTTP 代理）。
6. **本地特权保护**
   - 本地回环 HTTP/WS (`127.0.0.1:4880`) 强制校验 `Origin` 白名单与随机生成的本地 `Bearer` 令牌（存于 `%USERPROFILE%\.yanhuo-remote\local.token`，仅当前用户 ACL 可读），防止浏览器打开恶意网页时通过 CSRF/DNS Rebinding 偷调本机 Agent 执行命令。

---

## 7. 存储模型（SQLite WAL）与新仓库目录结构

### 7.1 `hostd` 本地 SQLite 核心表（仅 8 张表，替代原 Postgres 40+ 张表）

开启 `PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;`：

1. `projects`：`id, name, root_path, default_branch, created_at`（本地注册的代码仓库）
2. `workspaces`：`id, project_id, name, cwd_path, git_branch, is_worktree, policy_mode, archived_at`（工作目录或隔离 Git Worktree）
3. `agent_profiles`：`id, preset_id, label, binary_path, driver_tier, default_model, default_effort, extra_env_json, enabled`（本机 CLI 配置与缓存探测结果）
4. `sessions`：`id, workspace_id, profile_id, native_session_id, title, status, active_model, active_mode, active_effort, last_seq, created_at, updated_at, closed_at`
5. `turns`：`id, session_id, user_prompt_summary, status, stop_reason, input_tokens, output_tokens, cost_usd, started_at, ended_at`
6. `journal_events`：`session_id, seq, turn_id, event_type, payload_json, large_blob_path, created_at`（联合主键 `(session_id, seq)`，支撑极速游标重放）
7. `command_dedupe`：`command_id PRIMARY KEY, session_id, response_json, created_at`（手机弱网写请求幂等表，定期清理 24h 前记录）
8. `bot_tasks`：`id, bot_id, workspace_id, goal_text, status, child_session_ids_json, pending_approval_id, created_at, updated_at`

### 7.2 推荐新仓库目录结构（`yanhuo-remote-v2/`）

```text
yanhuo-remote-v2/
├── cmd/
│   ├── relayd/                 # 云端中继入口 (编译产物: yanhuo-relayd)
│   ├── hostd/                  # 电脑守护入口 (编译产物: yanhuo-hostd.exe / yanhuo-hostd)
│   └── yhctl/                  # 轻量命令行工具 (配对、诊断、本地脚本触发任务)
├── internal/
│   ├── protocol/               # 共享类型：Yamux 流头、RPC 契约、NormalizedEvent、错误码
│   ├── relay/                  # 中继核心：设备认证、在线表、Yamux 路由、OAuth/配对码
│   ├── tunnel/                 # Host 侧自动重连客户端、电源/网络监听重拨
│   ├── store/                  # 纯 Go SQLite WAL 封装与自动迁移
│   ├── supervisor/             # 进程管理：Windows Job Object、.cmd 解析、孤儿进程指纹收割
│   ├── drivers/
│   │   ├── acp/                # Tier-1 标准 ACP stdio 客户端 (支持串行配置锁与 v1/v2 兼容)
│   │   ├── oneshot/            # Tier-2 ZCode / OpenSquilla / Hermes / Aider 适配器
│   │   └── pty/                # Tier-3 Windows ConPTY / Unix PTY 交互终端与环形缓冲
│   ├── runtime/                # Session 状态机、33ms Delta 合并器、游标重放、审批门禁
│   ├── providers/              # 迁移自 yanhuo-store：多模型网关管理与 ~/.zcode 自动导入
│   ├── bot/                    # 督导型 Bot 编排引擎与定时调度器
│   ├── notify/                 # Bark / 飞书 / Telegram / 企业微信 / WebPush 通知推送
│   └── tray/                   # Windows 系统托盘与防休眠控制 (构建标签隔离跨平台)
├── web/                        # 单套响应式前端 (React 19 + TypeScript + Vite + Tailwind)
│   ├── src/
│   │   ├── mobile/             # 手机单手控制视图、审批卡片、快捷模型切换
│   │   ├── desktop/            # 宽屏多栏工作台、Diff 查看器、终端面板
│   │   └── shared/             # WebSocket 游标同步客户端、离线命令队列、状态存储
│   └── capacitor/              # 可选：薄壳打包 Android APK / iOS App
├── deploy/
│   ├── relay.service           # 云端 systemd 一键配置
│   └── install-relay.sh        # 30 秒公网中继部署脚本
└── go.mod
```

---

## 8. 存量资产去留裁决清单（保留 / 提炼 / 废弃）

| 原模块 / 文件路径 | 裁决动作 | 具体处置方式 |
|---|---|---|
| `packages/shared/src/tunnel-protocol.ts` + `apps/relay-node` | **升级提炼** | 保留关闭码（`4400~4410`）与心跳状态机思想，底层升级为 Go + `yamux` 单连接多路复用。 |
| `packages/host-service/src/chat-v3/acpCatalogue.ts` + `openmotion/shared/local-agents.ts` | **合并提炼** | 合并两者的 CLI 元数据（启动参数、最低版本门限、升级命令、登录方式、ACP fallback），固化为 `internal/drivers/registry.go` + 用户可扩展 JSON。 |
| `packages/host-service/src/chat-v3/agentCli.ts` | **逻辑移植** | 将 Windows `PATHEXT` 优先级、`.cmd` 识别与版本探测缓存移植到 Go `supervisor`，并升级为直接提取 `.cmd` 内 JS 入口免 `cmd.exe` 启动。 |
| `packages/chat-runtime`（Journal / Coalescer / Replay / Wire 宽松解析 / Dedupe） | **核心思想移植** | 这是旧仓含金量最高的设计。将其状态机、33ms 合并器、`sinceSeq` 重放与 `commandId` 去重用 Go 重写（约 1,500~2,000 行干净代码即可完整复现）。 |
| `packages/shared/src/yanhuo-store.ts` | **完整保留移植** | 你打磨好的 `~/.yanhuo/providers.json` 多协议网关（OpenAI / Anthropic / Responses / Ollama）及 `~/.zcode` 自动导入逻辑非常实用，直接移植进 `internal/providers`。 |
| `squilla-remote`（烟火社区 OAuth PKCE + 配对 CLI + 单套 PWA 思路） | **直接吸收** | 复用 `squilla-remote/apps/relay/src/oauth.ts` 已验证通过的 `yanhuo888.top` OAuth 登录流程与 `yh:<sub>` 用户映射模型。 |
| `apps/marketing`、`apps/docs`、`apps/review-host`、`apps/usercontent`、`apps/gate` | **彻底废弃** | 上游 SaaS 运营设施，新仓 0 行保留。 |
| `apps/api` (Next.js) + `packages/db` (Postgres 40+ 表) + `apps/web` (登录中转站) | **彻底废弃** | 本地运行不再需要 Postgres 与两个 Next.js 服务。 |
| `packages/sandbox`、Cloud Workspaces、Autumn/Stripe Billing、Leaderboard | **彻底废弃** | 与“自托管、去会员、控制自有电脑/主机”定位完全相悖。 |
| `plugins/*`（25+ SaaS 插件及生成清单） | **彻底废弃** | 各 Coding CLI 本身已支持标准 MCP 配置，无需宿主再包一层私有云端插件代理。 |
| `packages/i18n`（18 国语言强制编译校验链） | **大幅精简** | 新前端仅保留轻量 `zh-CN`（默认）与 `en` 双语简单字典，彻底告别改一句话重编 18 个 `.po` 文件的负担。 |
| `packages/trpc/src/lib/yanhuo-bot/local-realtime-hub.ts` & `local-bot-runtime.ts` | **推倒重做** | 废弃手搓 WS 帧与裸跑 Shell 逻辑，由 `hostd` 标准事件流与受控督导型 Bot 替代。 |

---

## 9. 分阶段迁移路线图与量化验收指标（M0 ~ M4）

**总体执行准则**：**新老隔离、并行验证、逐块切换**。在 M2 验收通过前，现有 `paradev-build` 保持原样不动作为日常保底工具；所有新开发均在全新的 `yanhuo-remote-v2` 目录中进行。

### M0：地基与零配置远程连通（目标：先把“4 个后台服务”砍成“1 个单文件”）
- **范围**：
  - 初始化 `yanhuo-remote-v2` Go + Vite 工程；
  - 实现 `relayd`（烟火 OAuth + 配对码认证 + Presence 在线表 + `yamux` 流路由 + 静态托管前端）；
  - 实现 `hostd` 最小骨架（SQLite WAL 初始化、Windows 托盘图标、防休眠开关、连入 `relayd`、健康检查与本机 CLI 快速扫描展示）。
- **验收硬指标**：
  - 新机器无需装 Postgres/Bun，双击 `yanhuo-hostd.exe` 输入配对码，`3 秒`内手机网页端看到主机绿灯在线及本机已安装的 Claude/Codex/Gemini/OpenCode/ZCode 列表；
  - 电脑合盖息屏（开启值守防休眠）或断开重插网线，恢复网络后 `5 秒`内自动重连恢复在线。

### M1：ACP 核心会话闭环与手机丝滑流式控制（MVP 可日常替代点）
- **范围**：
  - 实现 Go `AcpStdioDriver` + Windows Job Object 进程树监管 + `.cmd` 免 Shell 解析 + 孤儿进程启动收割；
  - 跑通 Claude Code（`claude-agent-acp`）、Codex（`codex-acp`）、Gemini CLI（`--acp`）、OpenCode（`acp`）、Mistral Vibe（`vibe-acp`）五大主力 Agent；
  - 实现 SQLite `journal_events`、33ms 流式合并、`sinceSeq` 断线追平、`commandId` 写幂等；
  - 完成手机端核心会话页（新建会话、选项目/Worktree、选模型与推理强度、流式思考与工具卡片、一键批准/拒绝权限、随时取消当前回合）。
- **验收硬指标**：
  - 手机跨公网发起操作响应延迟（不含模型推理）：新建/切换会话 `<150ms`，点击取消 Turn 到子进程树完全终止 `<500ms`；
  - 模拟手机在 Agent 疯狂输出中途飞行模式 15 秒再恢复：**0 丢字、0 乱序、0 重复发送**；
  - 杀掉 `hostd` 进程并重启：孤儿进程被干净清理，未完结会话准确标记为 `interrupted_by_restart` 并可一键 `Resume` 继续对话。

### M2：非 ACP 驱动兜底、交互终端与离线通知闭环
- **范围**：
  - 实现 Tier-2 `OneShotStreamDriver`（接入本机 ZCode、OpenSquilla 等）与 Tier-3 `ConPtyDriver`（手机端远程交互终端，支持远程完成 CLI 登录验证）；
  - 补齐手机端按需查看 Git Diff 与变更文件列表；
  - 接入 Webhook 主动推送（Bark / 飞书 / Telegram），实现“Agent 卡审批 -> 手机锁屏收通知 -> 点开一键放行”完整闭环；
  - 打包 Capacitor Android APK（延续 `squilla-remote` 轻量壳模式）。
- **验收硬指标**：
  - 手机息屏后台状态下，电脑端 Agent 触发权限询问后 `3 秒`内手机收到系统通知；
  - 空闲资源占用：`hostd` 无活跃会话时内存 `<40MB`、CPU `0%`；`relayd` 内存 `<30MB`。

### M3：迁移多模型网关与新版安全督导 Bot 体系
- **范围**：
  - 移植 `~/.yanhuo/providers.json` 与 `~/.zcode` 网关导入管理界面；
  - 实现新版 `Bot Orchestrator`：支持创建常驻/定时值班 Bot，在隔离 Git Worktree 中自主派单给 Claude Code / Codex 执行、检查测试结果、失败自动追问纠偏、完成后汇总报告推送到手机；
  - 支持多主机接入（如同时挂接家里 Windows 台式机 + 云端 Linux 编译机，在手机顶栏一键切换或让 Bot 跨机派单）。
- **验收硬指标**：
  - Bot 全程通过受控 `Session Runtime` 调度子 Agent，审计日志 100% 可回溯每次工具调用与文件改动，越界操作 100% 触发人工审批拦截。

### M4：旧 Paradev Fork 归档退役与桌面体验收尾
- **范围**：
  - 确认日常工作流已全部迁入 V2 后，归档冻结 `paradev-build` / `paradev-fork` 及外部 Postgres/Next.js 启动脚本；
  - 按实际体感决定是否需要为 PC 本地浏览器工作台加一层 Tauri v2 独立窗口薄壳（含全局呼出快捷键）。

---

## 一句话总结拍板

> **砍掉 SWE 2.1 方案里多余的“独立 Rust `acpd` 层”与“包裹旧 `host-service` 的伪过渡层”；采用 `Go (relayd + Windows 托盘 hostd + 内置 ACP/SQLite/Yamux/JobObject)` + `TypeScript/React (单套响应式 PWA + 薄壳)` 的双栈极简架构，在全新独立仓库中用 M0~M2 三个紧凑里程碑直接替代臃肿的 Paradev 魔改版。**
