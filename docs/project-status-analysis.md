# 烟火 Remote（Yanhuo Remote）当前程序现状全面分析报告

- **调研日期**：2026-12-09
- **目标分支**：`main`（`692a4d3`）
- **调研范围**：全仓库只读静态审查 + 实测构建/类型检查/无缓存单测/本机运行态体检（涵盖 `yanhuo-remote-v2/`、`yanhuo-chat/`、`squilla-remote/`、`docs/`、`tools/`、`paradev-fork/`、`paradev-build/`、`research/`）

---

## 一、总体结论与全局格局

当前仓库处于**向 `yanhuo-remote-v2` 主线收敛的过渡期**，工作区内实际并存 **4 套演进阶段与定位各异的实现**：

| 子项目 / 目录 | 定位与技术栈 | 当前成熟度 | Git 跟踪状态 |
|---|---|---|---|
| **`yanhuo-remote-v2/`（V2 主线）** | Go 1.24+（`relayd` / `hostd` / `yhctl` / `controld`）+ React 19 Vite PWA + Electron 寄生壳 | **两头强、中间断**：底层积木（SQLite WAL、Job Object、`.cmd` 解析、ACP 客户端）与前端 UI 已较完整，但 `hostd` 尚未把 ACP 驱动串联进 RPC 主链路；同时额外衍生出约 5,000+ 行旧 Paradev 兼容控制面 `controld` | 受主库跟踪；`web/` 下当前有 **25 个已修改文件 + 5 个新增图标未提交** |
| **`yanhuo-chat/`（独立对话端）** | 零第三方依赖 Node 原生 HTTP + `node:sqlite` + React 19 PWA + `host.mjs` 反向隧道 | **唯一端到端真实跑通对话、会话持久化与 token 用量统计的实现**；直接调用远程 OpenAI 兼容 API（不驱动本地 Coding CLI），隧道对接 V2 `controld` 的 `/v2/control` + `/v2/dial` | 受主库跟踪（`data/chat.db` 与日志被 `.gitignore` 忽略） |
| **`squilla-remote/`（Node 平行线）** | Node 22 + Hono + `ws` + `node:sqlite` + React 19 + Electron 桌面壳 + Capacitor Android 壳 | **仅完成 M0 骨架**（烟火社区 OAuth 2.0、主机在线注册、桌面/APK 壳可打包）；M1~M4（OpenSquilla 接入、聊天、成本、PTY）全为占位或假数据 | 受主库跟踪（构建产物忽略） |
| **`paradev-fork/`、`paradev-build/`、`research/Paradev/` + `tools/`** | 旧 Paradev Windows 自托管魔改副本（同一 Git 仓库的两个 worktree）+ 上游调研克隆 + 本地 PostgreSQL（约 1.25 GB） | 历史参考/打包工作树；`paradev-fork`（偏 Mobile/配对）与 `paradev-build`（偏 Desktop/打包）各自保留大量未提交改动 | 三个大目录被 `.gitignore` 忽略；仅 `tools/` 下 3 个脚本入库 |

---

## 二、主线 `yanhuo-remote-v2` 现状拆解

### 2.1 对照架构蓝图（`docs/architecture-v2.md`）

| 里程碑 | 蓝图设计目标 | 当前落地进度 | 主要缺口 |
|---|---|---|---|
| **M0：地基与远程连通** | `relayd`（烟火 OAuth + 配对码 + Presence + Yamux + 静态托管）+ `hostd`（SQLite WAL + Windows 托盘 + 防休眠 + CLI 快扫） | **约 75%** | 缺烟火 OAuth、Windows 系统托盘（`internal/tray/` 不存在）、锁屏防休眠（`SetThreadExecutionState`）、休眠/切网 500ms 快速重拨 |
| **M1：ACP 核心会话闭环** | `AcpStdioDriver` + Job Object + `.cmd` 解析 + 孤儿指纹收割 + Journal / 33ms 合并 / `sinceSeq` / `commandId` 幂等 | **底层 60% / 业务串联 0%** | `internal/drivers/acp`、`internal/supervisor`、`internal/store` 均已高质量落地，但未接入 `internal/runtime/service.go`；无会话执行器、无 33ms Delta 合并器、无审批流、无孤儿收割、无 Yamux 事件推送流 |
| **M2：非 ACP 驱动与通知** | Tier-2 `OneShotStreamDriver`、Tier-3 `ConPtyDriver`、Git Diff、Webhook 推送、Capacitor APK | **0%（未开始）** | `internal/drivers/oneshot/`、`internal/drivers/pty/`、`internal/notify/` 均不存在 |
| **M3：网关与安全督导 Bot** | `internal/providers/` + 经受控 Session Runtime 派单的安全督导 Bot | **方向偏离** | 未在 `hostd` 实现；反而在 `internal/control/` 中复刻了直接调用 LLM + 裸跑本地/SSH Shell 的旧风格 Bot |
| **M4：退役与桌面壳** | 旧 Paradev 退役、可选 Tauri v2 薄壳 | **临时寄生形态** | `desktop/main.js` 通过替换旧版 `YanhuoRemote.exe` 的 `app.asar` 借壳运行，硬编码仅连本机 `127.0.0.1:4735`，关窗即停服 |

### 2.2 关键技术裁决（A01~A09）核查摘要

- **已符合**：A06（`hashicorp/yamux` over WS/WSS 已落地，但目前仅实现 `StreamKindRPC`，`StreamKindEvents`/`StreamKindPTY` 仅定义常量）、A09（纯 Go 标准库 `net/http`，无 Web 框架）。
- **部分落地**：
  - A01/A02（纯 Go 双二进制、脱离旧 Paradev）：`relayd` 与 `hostd` 干净独立，但额外引入了第三个大二进制 `cmd/controld`（5,000+ 行），重新耦合旧 Paradev 的 Better-Auth + tRPC + v2 Relay 协议。
  - A03（`open-design` 四项防坑）：仅落地 `MarkInterruptedTurns`（`yanhuo-remote-v2/internal/store/turn.go:157-170`），且 `hostd` 启动时未调用；孤儿指纹收割、大 Prompt 落盘、恢复防重复注入均未落地。
  - A05（Windows 六条硬规范）：Job Object（`internal/supervisor/launch_windows.go:57-210`）、`.cmd` npm shim 解析（`internal/supervisor/shim.go:34-473`）、`CREATE_NO_WINDOW` + UTF-8 环境（`internal/supervisor/launch.go:158-163`）已扎实落地；Named Pipe、电源/网卡切换重连、路径 `EvalSymlinks` 归一化缺失。
  - A08（`commandId` 写幂等 + 锁屏推送 + 大负载裁剪）：`store.go` 已建 `command_dedupe` 表与方法，`journal.go:15` 有 `InlinePayloadLimit = 4096`，但 `runtime/service.go` 均未调用。
- **未落地**：A04（用户态托盘 + 防休眠）、A07 的 Tier-2/Tier-3 驱动与 `hostd` 侧 `providers.json` 迁移。

### 2.3 Go 后端模块现状

1. **`relayd`**（`yanhuo-remote-v2/cmd/relayd/main.go`、`internal/relay/server.go`）
   - 默认监听 `:4735`，JSON 持久化状态（`data/relay-state.json`），支持 `POST /api/pairing-codes`（8 位码，10 分钟有效）、`POST /api/pair`、`GET /v3/tunnel`（Yamux over WS，新连 `4409` 顶替旧连）、`GET /api/hosts`、`POST /api/hosts/{id}/rpc`（30s 超时）、静态托管 `web/dist`。
   - 缺失：WS/SSE 事件推送端点、烟火 OAuth、内置 TLS、主机删除/重命名接口。
2. **`hostd`**（`yanhuo-remote-v2/cmd/hostd/main.go`、`internal/runtime/service.go`、`internal/store/`、`internal/supervisor/`、`internal/drivers/acp/`）
   - 默认数据目录 `~/.yanhuo-remote`，本地 HTTP 监听 `127.0.0.1:4880`，指数退避（500ms~5s）出站连接 `relayd`。
   - SQLite WAL 已建全 8 张表，但仅实现 `sessions`、`turns`、`journal_events`、`command_dedupe` 的 CRUD；`projects`、`workspaces`、`agent_profiles`、`bot_tasks` 无读写方法。
   - `runtime/service.go` 仅暴露 9 个 M0 基础 RPC，未接入 `acp.Client`。
3. **`controld`**（`yanhuo-remote-v2/cmd/controld/main.go`、`internal/control/`）
   - 监听 `127.0.0.1:4881`，状态存 `~/.yanhuo/control/control.db`。完整实现了旧 Paradev 的 Better-Auth + RS256 JWT、tRPC + SuperJSON（含批处理与 JSONL 流）、v2 Relay（`/v2/control` + `/v2/dial`）、Realtime Hub、GitHub 集成与带 8 步工具循环的 Bot 运行时。
4. **`yhctl`**（`yanhuo-remote-v2/cmd/yhctl/main.go`）
   - 仅支持 4 个基础命令：`pair-code`、`hosts`、`rpc`、`local`（仅 GET）。
5. **部署与脚本**（`yanhuo-remote-v2/deploy/`、`scripts/`）
   - `deploy/install-relay.sh` + `relay.service` 基本可用（但缺 HTTPS/反代配置，明文暴露 `:4735`）。
   - `scripts/build-desktop-package.sh` 未编译 `controld`；`scripts/install-original-ui-localmode.ps1:2-3` 硬编码了作者本机个人绝对路径；`scripts/verify-trpc-client.cjs` 强依赖外部 `paradev-build/apps/desktop` 的 `node_modules`。

### 2.4 V2 Web PWA（`yanhuo-remote-v2/web/`）与工作区未提交改动

- **架构特点**：零第三方 UI/状态库（React 19 + TypeScript 5.8 + Vite 7 + 原生 CSS 变量令牌），完整三层视图（`HostsView` / `SessionsView` / `ChatView`）、全套卡片组件（`MessageBubble` / `ToolCard` / `ThoughtCard` / `PlanCard` / `NoticeCard` / `UnknownCard` / `ApprovalCard` / `TurnStatusBar`）及四类底部 Sheet。
- **前后端真实对接度（前端超前于后端）**：
  - 已实现 Demo / Real 双轨，Real 模式直连 `relayd` HTTP 接口，使用 `JournalPoller` 轮询 `journal.since`（纯 HTTP 轮询，无 WS/SSE）。
  - **协议断层**：前端在 `yanhuo-remote-v2/web/src/App.tsx:436-532` 已发出 `sessions.prompt`、`turns.cancel`、`approvals.respond`、`sessions.mode`、`sessions.config` 共 5 个真实 RPC，但 Go 后端 `internal/runtime/service.go` 均未实现；且 `App.tsx:598-602` 创建会话仍调用 M0 `sessions.create` 并硬编码 `workspaceId: 'default'`，丢弃了用户填写的 `cwd`。
- **当前 25 个未提交修改文件（`+2287 / -227`）+ 5 张新增 PNG 图标评估**：
  - 属于**完整的 M1-b 体验打磨、流式性能优化与 PWA 生产化批次**，而非半成品，`npx tsc --noEmit` 零报错，无调试残余。
  - 核心变更包括：`ChatAggregator` 增量聚合（`src/lib/viewModels.ts`）、聊天流 `React.memo` + rAF 节流粘底滚动、`History API` 导航栈兼容 Android 返回键、会话列表长按 500ms 菜单（置顶/重命名/列表层隐藏，存 `localStorage`）、Sheet 焦点还原与 Tab 圈禁、补齐 maskable/iOS 图标与 `sw.js` 版本清理及底部更新提示条。
  - 存在少量历史死代码：`src/components/` 根目录下仍残留未引用的 M0 旧组件（`HostsPanel.tsx`、`PairingPanel.tsx`、`HostCard.tsx`、`ErrorBox.tsx`、`ConnectionPanel.tsx`、`src/styles.css`）。

---

## 三、平行子项目现状：`squilla-remote` 与 `yanhuo-chat`

### 3.1 `squilla-remote/`（Node 全栈平行线）
- **已完成（M0）**：烟火社区 OAuth 2.0 + PKCE（兼容 Web 与桌面 loopback）、管理员 scrypt 登录 + 12h HS256 JWT、`/ws/host` 反向 WS 注册与心跳（30s ping / 90s stale / `4409` 顶替）、Electron 44 桌面壳与 Capacitor 7 Android 薄壳（均已具备本地构建产物）。
- **未完成（M1~M4）**：`sessions` / `messages` / `cost_snapshots` 仅建表无读写；`host-agent` 仅上报空 `agents: []`，完全未接入 OpenSquilla；前端聊天输入禁用、成本页为硬编码假图表。
- **核心定位冲突**：其设计打算将聊天正文保存在**云端 relay 的 SQLite**，与 V2 主线「relay 零正文、hostd SQLite 为唯一真相源」的原则相反；但其 **烟火社区 OAuth 2.0 接入**与**独立 Electron/Capacitor 壳**是 V2 目前缺失的可复用资产。

### 3.2 `yanhuo-chat/`（单进程对话端 + 反向隧道）
- **已完成（核心链路可用）**：多 Provider OpenAI 兼容模型接入（默认指向基元 `https://tokenrhythm.studio/v1`）、SSE 流式对话与 `reasoning_content` 思考折叠、`data/chat.db`（`sessions`/`messages`/`usage`）持久化、近 14 天按模型聚合统计、以及 `host.mjs` 对接 V2 `controld`（`/v2/control` + `/v2/dial`）自动拉起并穿透本机 `127.0.0.1:3101`。
- **边界说明**：不驱动任何本地 Coding CLI（仅调远程 LLM API）；`package.json` 写 `0.1.0` 而代码内写死 `0.2.0`。

---

## 四、历史遗留与辅助目录现状

- **根 `.gitignore` 边界**：`paradev-fork/`、`paradev-build/`、`research/`、`tools/pgsql/`、`tools/pgdata/`、`tools/pgsql.zip`、`*.log`、`*.db*`、`.env*` 均未入主仓库 Git。
- **`tools/` 目录**：
  - `start-backend.ps1` / `start-backend.cmd`：一键拉起旧 Paradev 本地四件套（Postgres `:5433`、API `:3001`、Web `:3000`、Relay `:4734`），但强依赖未入库的 `paradev-fork/` 与 `tools/pgsql/`，新克隆仓库无法开箱即用。
  - `yuan-login.mjs`：轻量的独立基元 OAuth2 PKCE 验证脚本（仅依赖 Node 内置模块，无硬编码凭据）。
  - **本地大文件**：`tools/pgsql/`（848.2 MB）+ `tools/pgsql.zip`（314.6 MB，解压后已完全冗余）+ `tools/pgdata/`（90.3 MB），合计约 **1.25 GB**。
- **`paradev-fork/` 与 `paradev-build/`**：两者为同一个 Paradev Git 仓库的两个 worktree（均指向本地提交 `1736e68d6`），且各自压着大量方向不同的**未提交改动**（前者偏 Mobile/配对/Android Windows 构建补丁，后者偏 Desktop 打包/本地控制面），既占数 GB 磁盘，也存在误改与改动丢失风险；`research/Paradev/` 为完整的上游调研克隆副本。

---

## 五、实测构建、测试与本机运行态体检

### 5.1 工具链与静态/单测实测

| 检查项 | 命令 / 目标 | 退出码 | 实测结果 |
|---|---|---|---|
| 工具链 | `C:\Go\bin\go.exe` / `node` / `npm` / `bun` | `0` | Go `1.27.1`（不在默认 `PATH`）、Node `v24.15.0`、npm `11.12.1`、Bun `1.4.3` |
| V2 Go 单测 | `yanhuo-remote-v2`: `go test -count=1 ./...` | `0` | **4/4 有测包全部 PASS**（`internal/control`、`internal/drivers/acp`、`internal/store`、`internal/supervisor`）；**8 个包无测试文件**（`cmd/*`、`internal/protocol`、`internal/relay`、`internal/runtime`、`internal/tunnel`） |
| V2 Go 静态检查 | `yanhuo-remote-v2`: `go vet ./...` | `0` | 0 告警 / 0 错误 |
| V2 Web 类型检查 | `yanhuo-remote-v2/web`: `npx tsc --noEmit` | `0` | 通过（无 lint/test 脚本） |
| `yanhuo-chat` 类型检查 | `yanhuo-chat`: `npx tsc --noEmit` | `0` | 通过（无 lint/test 脚本） |
| `squilla-remote` 类型检查 | `apps/{relay,host-agent,web}`: `npm run typecheck` | `0` | 全部通过（无 test 脚本；`desktop`/`mobile` 未定义 typecheck） |

### 5.2 本机运行态与产物快照

- **端口监听状态**：`3000, 3001, 3101, 4734, 4735, 4881, 5433, 8787` 共 8 个常用端口当前**全部无进程监听**。
- **现有二进制产物**：
  - `yanhuo-remote-v2/bin/{relayd,hostd,yhctl}.exe` 与 `dist/yanhuo-remote-v2-desktop-package.zip`（时间戳 `2026-12-07 22:26–22:27`）
  - `yanhuo-remote-v2/build/controld.exe`（时间戳 `2026-12-08 19:29`）
- **日志异常线索**：
  - `yanhuo-chat/host.log` 曾出现 `4408 No keepalive from host` 断连重连后重复拉起 `server.mjs` 触发 `EADDRINUSE 127.0.0.1:3101`。
  - `tools/pgsql-server.log` 已于 `2026-12-08 01:20` 正常关闭；历史日志中曾出现 `mock-org-id` UUID 解析错误与缺表错误（属旧 Paradev 联调残留）。

---

## 六、风险与缺陷清单（按严重程度分级）

### 6.1 高危安全隐患

1. **`controld` 无鉴权管理员登录 + 任意协议开放重定向 + 反射 CORS**
   - 位置：`yanhuo-remote-v2/internal/control/server.go:90-112, 449-468`
   - 现象：`GET /api/auth/desktop/connect` 不验证身份即签发 30 天管理员会话并重定向到用户可控 `protocol://auth/callback?token=...`；CORS 无条件反射任意 `Origin` 且开启 `Allow-Credentials: true`。
2. **`controld` Bot 无审批裸跑 Shell + 任意路径读写**
   - 位置：`yanhuo-remote-v2/internal/control/bot_runtime.go:229, 262-403`、`agents.go:986-1007`
   - 现象：`run_command` 直接 `cmd.exe /c` 执行 LLM 指令；文件读写工具未做 `Workdir` 沙箱校验；SSH 硬编码 `StrictHostKeyChecking=accept-new`。
3. **凭据与隔离薄弱**
   - `controld` 硬编码默认账号 `admin@local.test` / `supersetdev` 且使用无盐单轮 SHA-256（`yanhuo-remote-v2/internal/control/auth.go:26-29, 266-269`）。
   - `hostd` 本地 API 缺 `Origin` 白名单；`relayd`/`hostd` Token 比对未使用 `subtle.ConstantTimeCompare`；`/api/pair` 无速率限制；V2 Web 将 `ownerToken` 明文常驻 `localStorage` 且未对非本地 `http://` 发出警告。
   - `squilla-remote/apps/relay/src/api.ts:40-56` 的 `/api/hosts` 无 `user_id` 租户隔离。
   - `yanhuo-chat/server.mjs:481-488` 写入 `yh_token` Cookie 但全站 `/api/*` 零鉴权；`yanhuo-chat/host.mjs:67-73, 309` 签发永不过期的 `clientToken` 并明文打印进日志。

### 6.2 关键功能与稳定性缺陷

1. **V2 Web 退出或刷新后历史聊天记录变空**
   - 位置：`yanhuo-remote-v2/web/src/App.tsx:353`、`yanhuo-remote-v2/web/src/lib/engine.ts:60, 113`
   - 现象：进入 `ChatView` 时重置内存 `ChatAggregator`，但 `JournalPoller` 沿用 `localStorage` 中缓存的 `sinceSeq` 仅拉增量，且未本地持久化历史事件；同时旧 `poll` 无 `AbortController` 取消机制，切会话可能写脏游标。
2. **V2 Web 其他体验与状态缺口**
   - `App.tsx:117-124` 的 `?view=sessions` shortcut 在真实模式下因挂载时 `hosts` 尚未加载完，恒回落到 `hosts` 视图。
   - `JournalPoller` 未监听 `visibilitychange` / `online` 事件，切回前台或断网恢复时最多干等 10s~30s。
   - `ChatView.tsx:71` 硬编码 `hasEarlier={false}`，无历史分页加载；`handleSetMode`/`handleSetConfig` 未独立控制 loading 态。
3. **V2 Go 后端并发与内存风险**
   - `yanhuo-remote-v2/internal/drivers/acp/client.go:390-437`：`eventQueue` 为无界切片，长输出易引发 OOM。
   - `yanhuo-remote-v2/internal/relay/server.go:132-134, 282-288`：过期 `pairingCodes` 从不清理；持有全局锁 `s.mu` 期间执行 `old.ws.Close()` 网络 I/O。
   - `yanhuo-remote-v2/internal/runtime/service.go:29-35, 62-64`：`Service.credentials` 无锁读写存在数据竞争。
   - `yanhuo-remote-v2/internal/control/relay.go:483-510`：`StartRelayJanitor` goroutine 无退出信号。
   - `yanhuo-remote-v2/go.mod:5-18`：所有直接依赖被错误标记为 `// indirect`（需 `go mod tidy`）。
4. **`squilla-remote` 严重缺陷**
   - `apps/desktop/electron/server.js:40-49, 79-87`：WS 反代过滤掉了 `connection`/`upgrade` 头导致升级失败。
   - `apps/host-agent/src/index.ts:103-134`：收到 `4409 replaced` 未停止重连，双开实例会死循环互踢。
   - `apps/web/public/sw.js:10-27`：Cache-First 策略会锁死旧版 `index.html` 并拦截 OAuth 路径。
5. **`yanhuo-chat` 缺陷**
   - `server.mjs:373-377`：未传 `stream_options: { include_usage: true }`，标准 OpenAI 兼容接口用量统计恒为 0。
   - `server.mjs:363-439`：未监听客户端断连取消上游请求；`src/views/ChatView.tsx:108-158` 新建会话存在 `useEffect` 竞态覆盖首轮流式消息；`server.mjs:172-184` 与 `host.mjs:205-212` 请求体缓存无大小上限。

---

## 七、后续推进路线图建议

### P0（立即收口：清障与止血）
1. **收尾并提交 `yanhuo-remote-v2/web/` 的 25 个未提交文件**：
   - 修复「重入聊天页/刷新因 `sinceSeq` 游标导致历史消息变空」的问题（例如按会话初始从 `0` 回放或本地缓存历史事件），顺带修复 `?view=sessions` 异步回落与清理未引用的 M0 旧组件。
2. **明确 `controld` 生命周期并封堵高危安全洞**：
   - 决定 `controld` 是“退役倒计时”还是“继续保留”；若仍需本机运行，第一时间修复 `/api/auth/desktop/connect` 无鉴权重定向、收紧 CORS 白名单、禁止 Bot 裸跑无审批 Shell。

### P1（核心里程碑：打通 V2 真正的 M1 闭环）
1. **在 `yanhuo-remote-v2/internal/runtime/` 串联已有积木**：
   - 将 `internal/drivers/acp`、`internal/supervisor`、`internal/store`（含 `command_dedupe` 与启动期 `MarkInterruptedTurns`）接入 `hostd`。
   - 实现前端已在调用的 5 个真实 RPC：`sessions.prompt`、`turns.cancel`、`approvals.respond`、`sessions.mode`、`sessions.config`，并让 `sessions.create`/`spawn` 真正接收并持久化 `cwd`。
2. **加固后端并发与补齐测试**：
   - 为 `acp.Client` 的 `eventQueue` 增加有界背压；修复 `relayd` 锁外关连接与过期配对码清理；修复 `Service.credentials` 数据竞争；运行 `go mod tidy`。
   - 为 `internal/relay`、`internal/runtime`、`internal/tunnel` 补充端到端集成测试，覆盖「配对 → 建会话 → 发 Prompt → 流式输出 → 审批/取消 → 断线追平」。

### P2（资产复用与仓库减负）
1. **复用高价值资产到 V2**：将 `squilla-remote` 已跑通的**烟火社区 OAuth 2.0** 与**独立 Electron / Capacitor 壳**迁移整合到 `yanhuo-remote-v2`，结束多条平行线分散维护。
2. **归档并清理历史重资产**：将 `paradev-fork/` 与 `paradev-build/` 中有价值的未提交改动提交到分支或导出 patch 后，清理冗余的 `tools/pgsql.zip`（314.6 MB）、`research/Paradev/` 与闲置 worktree，并消除脚本中的个人绝对路径硬编码。
