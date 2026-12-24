# Yanhuo Remote 桌面双工作区与 Level 4 真机验收（子 Agent 3）

- **日期**：2026-12-19 / 2026-12-20（Asia/Shanghai）
- **结论**：**Level 4 PASS（25/25 项，含 4 条说明）**——真实完整 Electron IDE 通过真实 `RemoteIdeConnector` SSH 通道接管真实 Linux 测试机上的 Host Service 与独立 `yanhuo acp` CLI，按 25 项清单完成实机 UI 验收；全部模型调用走本机回环模拟模型（零付费模型）。
- **机器可读结果**：`docs/yanhuo-level4-desktop-real.json`（含每项证据、指标、代码变更与说明）
- **证据目录**：`docs/level4-desktop-evidence/`（88 张窗口截图 + 脱敏日志/原始 JSON）
- **复现工具**：`tools/level4-desktop/`（启动、mock 模型、CDP 自动化、独立远端读回、取证脚本）

---

## 1. 测试环境与链路

| 角色 | 实际值（已脱敏） |
| --- | --- |
| Windows 桌面 | `paradev-build/apps/desktop`（`electron-vite dev` 进行中构建，CDP `127.0.0.1:9229`），隔离 `YANHUO_DESKTOP_HOME=%LOCALAPPDATA%\YanhuoLevel4Test\home`，独立内嵌 `controld` 数据目录，未触碰 `%LOCALAPPDATA%\Programs\YanhuoRemote` 正式客户端 |
| 云端机器 | `yanhuo001.boxd`（Ubuntu 24.04.5 LTS / Linux 6.18.0+ x86_64 / Node v24.22.2），经 boxd 网关 → 内层 OpenSSH sshd :22 的受控 SSH 通道 |
| 回环模拟模型 | `http://127.0.0.1:47891/v1`（OpenAI-compatible SSE；记录每次请求，`ACTION_*` 触发确定性工具调用/慢流） |
| 本地 Project A | `%LOCALAPPDATA%\YanhuoLevel4Test\project-a-src` → 桌面克隆导入 `<HOME>/.paradev/projects/project-a-srcproject-a`；分支 `local-a`；随机标记 `A_e9c169d3341f4a8c`；`a-only.txt` |
| 云端 Project B | `/tmp/yanhuo-level4-desktop/project-b`；分支 `cloud-b`；随机标记 `B_41a6fb3b4ee54487`；`b-only.txt` |
| 同名文件 | `README.md`、`shared.txt`、`src/app.js`、`notes/中文笔记.md`（内容不同、各自随机标记） |
| 桌面部署的远端 Runtime | `~/.yanhuo-ide/releases/5d4397d3…/host-service.js` SHA-256 `24e9a670…`、`host-worker.js` `d22c2bbf…`、`pty-daemon.js` `f4be1725…`（独立读回核对一致）；`machineId=ef99a23beb8f0c656e728a459e1d82bd`；仅监听 `127.0.0.1` |
| 目标机独立 CLI | `/home/boxd/.yanhuo-ide/bin/yanhuo`（由候选 Linux x64 产物上传，SHA-256 `6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961`，`yanhuo 0.2.0`），在桌面 UI 中配置为远端自定义路径 |
| 三个工作区 | 本地 A `d49464cf-…`；云端 B1 `faa4caaa-…`（就地 project-b，cloud-b，CLI `chatSessionId=4b13e7b0-…`/`harnessSessionId=yc-93dd1879832f77ed`）；云端 B2 `0d47a269-…`（worktree 分支 `pineapple-pink-0d47a269`，CLI `chatSessionId=838d4c1b-…`/`harnessSessionId=yc-424451ad4776fd95`） |

完整链路：
`Electron Renderer/UI → 主进程 RemoteIdeConnector（SSH 探针/运行包部署/反向隧道）→ controld(4881) relay → Linux host-service → Chat Runtime/AcpAdapter → /home/boxd/.yanhuo-ide/bin/yanhuo acp；模型请求经桌面反向模型代理回到本机回环 mock`。

## 2. 本轮修复的真实缺陷（Level 4 验收中被我发现并修复）

### 2.1 P0：React Compiler 误编译导致所有 Host 永久“不可达”，无法创建任何工作区

- **文件**：`paradev-build/apps/desktop/src/renderer/hooks/host-service/hostLiveQuery/hostLiveQuery.ts`
- **现象**：新建工作区提交时始终报「请选择项目 / Select a project」；经排查是 `useHostProjects` 返回的每个 Host 的 `reachable` 恒为 `false`（`hostQueryActivatedAt=undefined`），导致 `validLaunchProjectId` 为空。
- **根因**：`useHostQueryActivations` 原用 `useMemo(() => ..., [queryClient, version])`，其中 `version` 只作为手动失效键、未在回调内读取。仓库开启了 React Compiler（`reactCompilerPreset`），编译后按“回调实际读取的依赖”推断，仅检查 `queryClient`，把首次渲染的空 `Map` 永久缓存（可在 Vite 编译输出中直接看到 `if ($[9] !== queryClient)` 而完全没有 `$[9] !== version`）。因此激活登记后快照永远为空，`hostQueryLiveConfirmed` 永远 false。
- **修复**：把快照缓存移到模块态 `hostQueryActivationsSnapshot(queryClient)`，按激活版本号缓存并保证引用稳定；`useHostQueryActivations` 直接把 `useSyncExternalStore(subscribe, getSnapshot)` 的返回值作为快照，不再依赖会被编译器丢弃的手动 `useMemo` 依赖。`hostLiveQuery.test.ts` 增加 2 条回归测试（引用稳定 + 激活后重建）。
- **验证**：`bun test hostLiveQuery*.test.*` **12 pass / 0 fail**；在真实 Electron 窗口中 HMR 后 `submitBlocker` 由「请选择项目」变为 `null`，随后云端工作区 B1、B2 均通过 UI 成功创建。

### 2.2 隔离测试构建不读写正式客户端状态（测试隔离增强）

| 文件 | 修改 | 说明 |
| --- | --- | --- |
| `apps/desktop/src/main/lib/local-control-plane.ts` | `controld` 数据目录优先 `process.env.YANHUO_DESKTOP_HOME`，再退回 `app.getPath("home")` | Windows 上 `app.getPath("home")` 读 Shell 配置而非 `USERPROFILE`，导致仅设 `USERPROFILE/HOME` 的隔离构建仍会写正式用户 `~/.yanhuo/control`（首次测试实测检出）。 |
| `apps/desktop/src/main/lib/remote-ide-connector.ts` | 仅 `remote-ide-connectors.json` 的 home 优先 `YANHUO_DESKTOP_HOME`（2 行） | 隔离构建不读写正式用户连接器凭据/偏好；**未触碰连接逻辑与 `remote-ide-connector.ts` 资源解析部分（归子 Agent 1）**。 |

## 3. 25 项验收逐条结果

| # | 验收项 | 状态 | 实测证据摘要 |
| --- | --- | --- | --- |
| 1 | 本地机器启动 | **PASS** | 隔离 Electron 窗口启动、开发登录；内嵌 controld 与本机 Host Service 启动；通过应用内「从URL克隆（本地路径）」导入 Project A 并以「原始文件夹」就地创建工作区 `d49464cf`，本地回环 mock 流式回复（`15-workspace-a-opened.png`、mock seq=1）。 |
| 2 | 选择云端机器 | **PASS** | 执行环境菜单显示 Linux 云端 `yanhuo001 (Level4)` 在线（`07`、`16`）；选中后底部设备切换为云端（`17`）。首次部署 establish 99.4 s（含远端 npm 安装/启动）。 |
| 3 | 自动加载远端工作区 | **PASS** | UI「打开远程文件夹」选云端设备 + `/tmp/yanhuo-level4-desktop/project-b`，远端 Host 创建 project-b 并打开新建工作区；Ctrl+Enter 创建云端工作区 `faa4caaa`（branch `cloud-b`），桌面自动路由至 `#/workspace/faa4caaa`（`23-25`、`30`）。 |
| 4 | 本地与云端项目列表独立 | **PASS** | 本机侧项目 `project-a-srcproject-a`；云端 Host 侧仅 `project-b`（远端 host.db 独立读回一致）。切换环境后侧边栏只显示目标机器项目。 |
| 5 | 目录树自动更新 | **PASS** | 云端 Files 面板显示 `.git / notes / src / b-only.txt / README.md / shared.txt(M)`，无本地 `a-only.txt`；保存后顶部变更徽标 +1→+2（`30`）。 |
| 6 | 打开、编辑、保存远端文件 | **PASS** | Files 点击 `shared.txt` → CM 编辑器显示 Project B 内容（含 `B_41a6fb3b4ee54487`）；编辑器内追加 `edited via desktop UI L4_DESKTOP_EDIT_a1467368` 并 Ctrl+S（`31-33`）。 |
| 7 | 独立远程读取验证内容 | **PASS** | 经与桌面无关的独立 SSH 通道读回远端 `shared.txt` 含编辑行，SHA-256 `c249482ac33c63f3ee8f78704aacfcdb2de190d84728a681c31c3015ad63b5bf`。 |
| 8 | 本机同名文件保持不变 | **PASS** | 本地 `project-a-src/shared.txt` 仍为 Project A 内容（`A_e9c169d3341f4a8c`），无云端编辑行/标记。 |
| 9 | Git 状态、分支、diff 正确 | **PASS** | 右侧 Changes 显示分支 `cloud-b`、未暂存 1 文件 `shared.txt`、并排 diff（`26`、`27`）；与远端 `git status/branch` 读回一致。 |
| 10 | 独立终端面板执行 pwd/uname/hostname/中文输入 | **PASS** | 云端工作区打开独立 xterm 终端面板（远端 pty-daemon）：`pwd`→`/tmp/yanhuo-level4-desktop/project-b`、`uname -srm`→`Linux 6.18.0+ x86_64`、`hostname`→`yanhuo001`、`echo 中文输入测试_pwd_ok`→`中文输入测试_pwd_ok`（`35`）。非 CLI 工具替代。 |
| 11 | 选择目标机器的独立 CLI | **PASS** | 设置→智能体命令 目标主机为 Linux 云端；引擎卡片选择「独立 CLI」并保存远端路径 `/home/boxd/.yanhuo-ide/bin/yanhuo`；UI 探测：解析=自定义路径、版本 `0.2.0`、Doctor 通过(6 项)、ACP 初始化通过(ACP v2)、模型提供方已配置、模型 1 个可用 `mock-model-v3 (loopback)`、会话创建通过（`43b`）；远端 `yanhuo-coder-engine.json` 独立读回 `mode=cli, customCliPath=…`。 |
| 12 | 选择模型并创建新会话 | **PASS** | 云端新聊天面板模型选择器切换智能体 `Yanhuo Coder` 并选 `mock-model-v3 (loopback) High`；发送 `REMEMBER HIST_acfa3d5ec97540a0 …` 由远端独立 CLI 创建新会话（`chatSessionId=fe57a723-…` → 重启后 `4b13e7b0-…`，`harnessSessionId=yc-93dd1879832f77ed`，归属记录 `engine=cli`；mock seq=2 15:25:24Z model=mock-model-v3 effort=high）。 |
| 13 | 实际流式输出 | **PASS** | 本地 A 与云端 B1（CLI 引擎）均经本机回环 mock SSE 分片流式显示（`15`、`25`、`49`）；60 段慢流 `STREAM_TICK_1..60` 逐段显示。 |
| 14 | 通过桌面发起文件修改 | **PASS** | 云端 CLI 会话发 `ACTION_ALLOW_WRITE L4_ALLOW_0cbf1344ab`，模型经远端 `yanhuo acp` 发起 `write_file`，桌面聊天面板弹出审批卡片（path `/tmp/yanhuo-level4-desktop/project-b/cloud-marker.txt`）（`53`）。 |
| 15 | 审批拒绝后不修改文件 | **PASS** | `ACTION_DENY_WRITE` 审批卡片点 `Deny` → 对话显示 `write_file 失败 / Deny / DENY_CONFIRMED:error: permission denied by the user`；独立远端读取 `denied.txt` 不存在（`51`、`52`）。 |
| 16 | 审批允许后正确修改远端文件 | **PASS** | 点 `Allow once` → 独立远端读回 `cloud-marker.txt` 内容 `L4_ALLOW_0cbf1344ab`（20B）；本机 Project A 无该文件、同名文件不变（`53`、`54`）。 |
| 17 | 长命令取消 | **PASS** | `ACTION_RUN_LONG` 审批 `Allow once` 后远端进程树运行（`yanhuo-cmd-supervisor`/`sh -c 'sleep 420; echo LONG_DONE'`/`sleep 420` PID 1152215）；点击桌面取消按钮后显示「你在 3 分 9 秒后停止了 / run_command 失败」，独立远端 ps 确认进程全部退出（`55-57`）。 |
| 18 | 网络异常断开 | **PASS** | 流式输出期间强制终止桌面 SSH hop-1 隧道进程（PID 32788）；桌面立即显示环境圆点变黄、「暂时无法连接/连接恢复后，我们会立即带你回到工作区/主机已离线/Linux 云端…已断开」，未回退本机（`59`）。 |
| 19 | 重新连接并恢复原会话 | **PASS** | 恢复 hop-1 后 RemoteIdeConnector 自动重连（00:25:25→00:25:53 等实测），自动回到原云端工作区 `faa4caaa`，显示同一 CLI 会话完整历史（归属记录未新增会话、`fe57a723`/`yc-93dd…` 不变、CLI 进程存活）；重连后发 `ACTION_VERIFY_HISTORY` 得到模型侧回复 `HISTORY_VERIFIED:HIST_acfa3d5ec97540a0:TOOLS=6:MODEL=mock-model-v3`，证明恢复的是原会话原历史（`60-62`）。 |
| 20 | 关闭桌面开发版后远端任务继续 | **PASS** | 审批 `Allow once` 后 `sleep 420` 运行（远端 `yanhuo acp` 1159781→后续 1154613、supervisor、sleep PID 1154000/1157559）；23:56:48 关闭全部桌面进程（electron/controld/9229/4881），23:57:04、23:57:19 两次独立远端 ps 显示 host-service、CLI、supervisor、sleep 继续存活；另一轮 00:17:05 关闭后在 00:17:30 仍存活并持续到 120s 工具超时。 |
| 21 | 重新启动桌面后接管任务 | **PASS** | 重启桌面时桌面离线期间的待审批 `run_command` 卡片重新出现在同一会话（`69`）；修正测试启动器保留 connector 偏好后，重启 establish 日志显示 `reusedHostEnv=true, existingHostWaitMs=2023`、无 `remoteHostServiceStartMs`（复用既有远端 Host PID 1154293 未重启），桌面自动回到 `faa4caaa` 与原 CLI 会话（`fe57a723`/`yc-93dd…`），显示该任务结果 `LONG_RESULT:command timed out after 120000ms ...`（`70`、`71`）。 |
| 22 | 切回本机，恢复原本地工作区 | **PASS** | 执行环境切「本机环境」→ 路由到原本地工作区 `d49464cf-266f-417d-a234-fe311a51c971`，恢复原本地会话历史（本机 mock 回复 `请求 #1 … STREAM_END`），侧边栏/底部切回本机（`72`）。实测切换耗时：cloud→local 6.56 s、local→cloud 6.27 s（含菜单展开约 0.35 s）。 |
| 23 | 云端离线禁止回退本机 | **PASS** | 在本地工作区 A 打开状态下终止 hop-1 使云端离线；环境菜单云端机器显示连接诊断；点击离线云端机器后进入云端工作区 `faa4caaa` 并显示「暂时无法连接/…已断开/重试」，未打开本地 Project A 工作区（页面无 `project-a-srcproject-a`、无本地会话），本地回环 mock 请求日志无新增（无本机代执行）（`73`、`74`）。 |
| 24 | 云端 A、云端 B、本地三目标状态隔离 | **PASS** | 本地 A（local-a、`a-only.txt`、本地会话）；云端 B1（cloud-b 就地、`shared.txt` 已改 + `cloud-marker.txt`、Changes +4、会话 `4b13e7b0`/`yc-93dd…`）；云端 B2（worktree 分支 `pineapple-pink-0d47a269`、原始 Project B 文件干净、无 marker/无 a-only、无更改徽标、新会话 `838d4c1b`/`yc-424451ad…`，mock #7 回复）。文件/Git/会话/工作区状态互不串扰（`72`、`76-78`、独立远端读回）。 |
| 25 | 不同工作区恢复旧会话必须正确拒绝 | **PASS（机制说明见下）** | 在真实 Electron 渲染进程内通过桌面自身 `chatTransportFor(hostUrl)`（与 `AcpChatPane.start(harness, resume)` 相同的 `createSession` 调用）在 B2(`0d47a269`) 请求恢复属于 B1(`faa4caaa`) 的旧会话 `yc-93dd1879832f77ed`：Host 明确拒绝——会话 `status=dead`、`harnessSessionId=null`、`lastError="Cannot resume Yanhuo Coder session … because it belongs to workspace faa4caaa-… on host ef99… Return to the original workspace, explicitly migrate the session, or start a new session; no silent replacement session is created."`；归属记录/原工作区不变、无替代 CLI 会话、模型请求数无新增（仍 16 条）。 |

### 关于第 25 项的方式说明（透明披露）

桌面 UI 的聊天历史选择器与运行链接均按 `workspaceId` 作用域过滤（`useChatHistory`、`useConsumeAutomationRunLink` 均校验 `scopeId === workspaceId`），**界面本身不提供跨工作区打开旧会话的入口**；因此该拒绝在真实 Electron 渲染进程内通过桌面自己的 Host 客户端（与 ACP 聊天面板恢复时完全相同的 `createSession` 入参：`workspaceId=B2, harness=yanhuo-coder-acp, resume.harnessSessionId=yc-93dd…`）触发，并核对了远端 Host 的会话状态、归属记录与模型请求计数。该结果证明 Host 侧跨工作区归属保护在桌面真实客户端链路上生效；但严格意义上不是一次鼠标点击操作，特此标注。

## 4. 性能、切换耗时与资源观察

| 指标 | 实测 |
| --- | --- |
| 工作区切换耗时 | cloud→local **6.56 s**；local→cloud **6.27 s**（环境菜单点击→工作区路由就绪，含 ~0.35 s 菜单展开；未出现窗口卡顿/无响应；切换期间旧工作区内容短暂保留后切换，偏慢但可接受） |
| RemoteIdeConnector 建立耗时 | 首次部署 99.4 s（含 runtime 上传/npm install/host 启动）；重启且远端 Host 被替换 51.7 s；**复用既有 Host 时 9.2 s**（connecting 阶段 reusedHostEnv=true, existingHostWaitMs≈2.0 s）；断网恢复后自动重连 32.3 s（取决于退避重试间隔） |
| Windows 桌面端资源（空闲、会话已加载） | Electron 8 进程合计 WorkingSet ≈ **850 MB**（最大渲染进程 562 MB，dev 构建含 Vite HMR/dev server；主进程 + 工具进程其余）；controld 15 MB；累计 CPU 最大渲染进程 ≈ 119 s（多轮长时间流式输出与截图期间） |
| 远端 Host Service（我的桌面部署实例） | RSS **223–274 MB**；心跳事件循环延迟 p50=0 ms、p99≤1 ms、max≤28 ms；uptime 41 min+；`~/.yanhuo-ide` 运行目录 1.1 GB（含 node_modules） |
| 卡顿/异常 | 60 段慢流（每秒 1 段）在桌面端能逐步显示（首段约 2 s 内出现，后续因 React 批处理/滚动，UI 文本成批更新，最长一次看到 41/60 段后随断线暂停，重连后完整 60 段恢复显示）；未观察到崩溃或界面冻结。 |

## 5. 关键问题与踩坑记录（供后续发布/回归参考）

1. **已修复的 P0（见 §2.1）**：`hostLiveQuery.ts` 的 React Compiler 误编译使任何 Host 都判定不可达、无法创建工作区。**建议纳入正式构建回归**（dev/打包构建都启用 React Compiler，修复在源码层，与构建方式无关）。
2. **测试启动器曾每轮重置 connector 凭据**：桌面每次启动都会用 `remote-ide-connectors.json` 中持久化的 `bridgeToken`/`hostServiceSecret` 生成 `host.env` 指纹；若该文件被重置，`host.env` 指纹变化，连接器会替换远端 Host Service（`reusedHostEnv=false`、`remoteHostServiceStartMs>0`），从而杀掉正在运行的 CLI 任务。修正测试启动器保留该文件后，重启桌面改为复用远端 Host（9.2 s）并保留任务（见 #21）。**产品侧提示**：如果用户手动删除/重置连接器凭据，重启桌面将替换远端 Host，属于预期但应在文档中说明对正在运行任务的影响。
3. **boxd 网关不支持 `-R` 反向转发**：网关（russh）接受 `-R` 但不绑定端口；测试环境通过网关 `-L` 到内层 OpenSSH sshd :22 再建立 SSH 会话（内层 sshd 支持 `-R`）。
4. **原生文件选择对话框无法被 CDP/UIAutomation 驱动**：改用应用内「从URL克隆（本地路径）」导入本地 Project A，以及应用内「打开远程文件夹」对话框输入远端路径，均为真实 UI 路径。
5. **共享测试机 CLI 再次缺失**：`/tmp/yanhuo-level3-linux/bin/yanhuo` 在 ~15:00 UTC 被外部删除（非本任务操作；本任务全程未修改/删除共享环境文件、未杀 `yanhuo acp` 进程）。本任务把候选 Linux x64 CLI 上传到自己的桌面运行目录 `~/.yanhuo-ide/bin/yanhuo` 并通过桌面 UI 配置为远端自定义 CLI 完成第 11 项。
6. **工具调用超时**：Host 对 `run_command` 工具默认 120 s 超时（`command timed out after 120000ms`），因此 `sleep 420` 在审批等待 + 运行时会在 120 s 被工具层终止；桌面关闭期间任务仍真正持续运行（见 #20/#21 证据）。

## 6. 质量检查与修改文件清单

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| Desktop typecheck | `bun run --cwd apps/desktop typecheck` | **PASS**（exit 0，0 errors；此前 4 处测试类型错误已不存在） |
| i18n 严格校验 | `bun run check:i18n` | **PASS**（exit 0；557 file builds；本任务未新增界面文案，无需补语言） |
| hostLiveQuery 测试 | `bun test src/renderer/hooks/host-service/hostLiveQuery/hostLiveQuery.test.ts …hook.test.tsx` | **12 pass / 0 fail**（含 2 条新回归测试） |
| 连接/路由单测 | `bun test remote-ide-connector.test.ts useTargetMachine.test.ts environmentSwitch.utils.test.ts` | **44 pass / 0 fail** |

**代码修改（主检出 `paradev-build`，共享 WIP 中仅本任务新增/改动如下）**：
- `apps/desktop/src/renderer/hooks/host-service/hostLiveQuery/hostLiveQuery.ts`（修复 React Compiler 快照失效 + 导出 `hostQueryActivationsSnapshot`）
- `apps/desktop/src/renderer/hooks/host-service/hostLiveQuery/hostLiveQuery.test.ts`（+2 回归测试）
- `apps/desktop/src/main/lib/local-control-plane.ts`（`YANHUO_DESKTOP_HOME` 覆盖 controld 数据目录）
- `apps/desktop/src/main/lib/remote-ide-connector.ts`（仅 `remote-ide-connectors.json` 的 home 覆盖 2 行；未改连接逻辑与资源解析）
- worktree：`tools/level4-desktop/*`、`docs/yanhuo-level4-desktop-real.md`、`docs/yanhuo-level4-desktop-real.json`、`docs/level4-desktop-evidence/**`

未触碰：构建/打包脚本、Go Bot、5 个 TS 测试夹具、`yanhuo-remote-v2`、共享测试机 `/tmp/yanhuo-level3-linux` 的文件与进程；未 `git commit/push/reset`；未调用付费模型。

## 7. 证据清单（`docs/level4-desktop-evidence/`）

- `screenshots/`（88 张，覆盖 25 项关键界面；报告引用的编号：`07` 环境切换器在线、`15` 本地工作区、`25` 云端工作区、`26/27` Git diff、`30` 云端目录树、`33` 云端编辑保存、`35` 独立终端命令输出、`37-43b` 引擎卡片/CLI 探测、`49` 云端 CLI 流式、`51/52` 审批拒绝、`53/54` 审批允许、`55-57` 长命令运行/取消、`59` 网络断开、`60-62` 重连与原会话历史校验、`69-71` 重启接管、`72` 切回本地、`73/74` 云端离线禁回退、`76-78` 云端 B2 隔离）。
- `logs/results.json` — 25 项逐条完整记录（含证据键）。
- `logs/mock-model-requests.jsonl` — 回环模型请求原始记录（seq、时间、model、effort、lastUserText；均非付费模型）。
- `logs/remote-readbacks.jsonl` — 独立远端只读核查原始 JSON（进程/监听/哈希/会话归属/Git/文件/跨工作区拒绝状态；已脱敏 token/凭据）。
- `logs/cross-workspace-resume.json` — 第 25 项请求/拒绝原文与断言。
- `logs/main-process-filtered.log` — 主进程 `remote-ide` 连接/阶段日志（脱敏）。
- `logs/metrics.json` — 切换耗时/建立耗时/资源/卡顿记录。
- `logs/console.jsonl`、`logs/wslog-reload*.json` — 渲染进程控制台与事件总线 WS 握手记录。

## 8. 收尾与遗留

- Windows 侧测试进程（隔离 Electron、hop-1 转发、回环 mock 模型）在验收结束后停止；测试根目录 `%LOCALAPPDATA%\YanhuoLevel4Test` 保留供复核。
- Linux 测试机上由本次桌面连接部署的隔离运行目录 `~/.yanhuo-ide`（含 `releases/5d4397d3…`、host.db/chat.db、`bin/yanhuo`、`home/.paradev/…`）保留运行/文件供主 Agent 复核，**未触碰子 Agent 2 的共享环境 `/tmp/yanhuo-level3-linux`**；如需回收由主 Agent 统一决定。
- 建议：把 `hostLiveQuery` 的 React Compiler 回归纳入常规测试；评估工作区切换 6+ s 的体验优化（可选）；在发布说明中注明重置连接器凭据会在重启时替换远端 Host。
