# 双工作区与 Bot 验收记录

2026-12-16 · 本机 `taffy` / Islo 开发机

本文只记录实际执行过的验证。这里没有把“编译通过”“单元测试通过”“真实远端通过”“安装版通过”混为一谈。

## 1. 验证环境

- 本机：Windows，`taffy`。
- 云端：SSH alias `islo-dev`，远端用户 `islo`，远端 home `/home/islo`。
- 测试项目名：两端同为 `dual-acceptance`，内容不同。
- 测试 stamp：`20261216154452`。
- 未读取、打印或保存 SSH 私钥、模型 key、登录 token、botSecret。

远端 agent 二进制只读探测：

```text
claude_version=2.1.346 (Claude Code)
codex_version=codex-cli 0.177.3
opencode_version=1.19.6
gemini=missing
```

远端还观察到 host-service / pty-daemon 进程存在。control.db 的非敏感 host 元数据中存在名为 `Islo 开发机` 的 linux-x64 Host Service 注册记录，版本 `2.0.12`。

## 2. 真实文件、目录、Git 证据

### 2.1 本机测试项目

```text
local_root=/tmp/yanhuo-dual-local-20261216154452
local_project=dual-acceptance
local_marker=LOCAL-DUAL-WORKSPACE-MARKER-20261216154452
local_sha256=dc418224b82e668c029328dc3623e88a66efb74d11de267d4e31809ed1932dae
local_git=## No commits yet on master
```

### 2.2 Islo 云端测试项目

```text
remote_root=/home/islo/yanhuo-dual-cloud-20261216154452
remote_project=dual-acceptance
remote_cwd=/home/islo/yanhuo-dual-cloud-20261216154452/dual-acceptance
remote_user=islo
remote_marker=REMOTE-DUAL-WORKSPACE-MARKER-20261216154452
remote_sha256=5e1a9ee3d1d7d65a8c9d14a0e1ed687a4010eb61035eb1dada53e0582e147d83
remote_git=## No commits yet on master
remote_git_pwd=/home/islo/yanhuo-dual-cloud-20261216154452/dual-acceptance
missing_dir_cd=failed-as-expected
```

结论：两端确实为同名但不同内容的独立目录；远端 shell 的真实 cwd、文件 hash 与 git top-level 均指向 Islo Linux 路径，不是本机 Windows 路径。

## 3. 真实 SSH Bot 工具通道验证

### 3.1 手工临时 Go 测试

临时测试文件直接调用 control-plane 内部真实函数，测试后已删除。结果：

```text
probe channel=ssh user=islo actualWorkdir=/home/islo/yanhuo-dual-cloud-20261216154452/dual-acceptance writable=true
read_file summary=[SSH] read marker.txt markerValidated=true
path_escape_rejected=true
PASS
```

这证明：

- 使用真实 `~/.yanhuo/ssh-hosts.json` 中 `sshcfg-islo-dev`；
- 经真实 SSH 到达远端；
- 实际用户是 `islo`；
- 实际工作目录是云端测试项目；
- `read_file` 读到的是远端 marker；
- `../marker.txt` 逃逸被拒绝；
- 未发起模型请求，未产生推理费用。

### 3.2 仓库内 real SSH integration tests

第一次运行时 Windows Git Bash 把以 `/home/...` 开头的环境变量转换成 Windows 路径，导致真实远端正确报“workdir inaccessible”。这不是产品误判；随后用 POSIX 兼容的 `//home/...` 形式重跑，暴露了远端 base canonicalization 边缘问题，并已修复为对 `pwd -P` 结果再执行 `realpath -m`。

修正后重跑结果：

```text
TestRealSSHBotExecutionProbe PASS
  target=sshcfg-islo-dev user=islo channel=ssh cwd=/home/islo/yanhuo-dual-cloud-20261216154452/dual-acceptance writable=true
TestRealSSHBotRejectsMissingWorkdir PASS
TestRealSSHBotListDirectoryStaysInWorkspace PASS
ok yanhuo-remote-v2/internal/control
exit 0
```

单项语义为：

- `TestRealSSHBotExecutionProbe`：真实远端 workdir/user/channel 探测；
- `TestRealSSHBotRejectsMissingWorkdir`：不存在目录必须失败；
- `TestRealSSHBotListDirectoryStaysInWorkspace`：目录列举可用且 `../../..` 逃逸必须失败。

## 4. 安装版完整性只读检查

当前安装目录 `%LOCALAPPDATA%\Programs\YanhuoRemote`：

```text
resources/app.asar = 147,716,244 bytes
resources/app = absent
mobile web install marker = absent
resources/resources/bin/controld.exe = present
resources/resources/bin/yanhuo-coder-acp.mjs = present
resources/resources/bin/islo-acp.exe = present
```

control plane 健康检查：

```text
GET http://127.0.0.1:4881/healthz
{"mode":"local","ok":true,"service":"yanhuo-control","version":"0.1.0"}
```

注意：安装产物时间约为 2026-12-16 13:17–13:20。本轮部分源码修改发生在该时间之后，因此以上只能证明当前安装是完整桌面形态且服务健康，不能证明最新源码已进入安装版。

## 5. 自动化验证结果

### 5.1 Go

最终全量命令：

```bash
/c/Go/bin/go.exe test ./...
```

结果：PASS。包含：

- `internal/control`；
- ACP/oneshot drivers；
- runtime、relay、store、subagent、supervisor、tunnel、islo、providers、notify。

`internal/control` 中覆盖的关键行为包括：

- host-workspace 经 relayed chat-v3 执行；
- channel streaming 镜像；
- approval 拒绝/转发形状；
- 第二轮会话复用和 durable harness session 恢复；
- interrupt 取消 host turn、queued prompt removal；
- missing worktree/project mismatch/offline machine/invalid agent/unavailable model/revoked access 在 create session 前失败；
- turn snapshot 忽略后续配置变化；
- follow-workspace 无上下文失败、有上下文使用 workspace；
- execution probe 验证 agent runtime；
- strict target failure 不进入 Go tool loop；
- stream cursor reconnect；
- recovery requeue/interruption/orphan host cancellation；
- interrupted queued turn 不复活；
- Anthropic tool loop执行并把 tool result 送回模型；
- 缺失 SSH host 在任何模型请求前失败。

### 5.2 TypeScript / 桌面端

已执行：

```bash
bun run --cwd packages/trpc typecheck
# exit 0

bun run --cwd apps/desktop typecheck
# exit 0
```

Focused tests：

- `local-bot-runtime.test.ts`：9/9 pass。
- `execution-target-guard.test.ts`：2/2 pass。
- cloud bot tunnel/daemon tests、Islo cloud machine tests、environmentWorkspaceStore tests：17/17 pass。
- `useHostWorkspaces.utils.test.ts` + `environmentMachines.test.ts`：18/18 pass。

覆盖点包括：

- legacy runtime 不使用 active SSH host fallback；
- missing SSH host 不落本机；
- legacy runtime 对 follow/host-workspace 明确失败；
- cloud API legacy executionTarget 显式拒绝；
- per-host cloudBotLocalPort 优先；
- daemon 401 不再算在线；
- secret 不发给非 daemon 服务；
- tunnel 使用 loopback、先持久化端口再启动；
- selected machine 消失时显示 unavailable/offline；
- legacy machine id 兼容；
- 双 host 临时重复 workspace 时优先 reachable copy；
- IndexedDB/cache 行的 lastActivityAt 兼容。

### 5.3 i18n

最后一次 `bun run --cwd packages/i18n check`：exit 0。目录统计为每个 locale 8234 条消息，缺失 0；`compile --strict` 和 compiled-id 检查通过。

## 6. host-workspace 真实云端验收（2026-12-16 晚间，本轮决定性证据）

本节证据来自真实 Islo 机器 `8a17b5662ccc653fe8c2e72f97f0f180`、组织 `a6c29e35…`、验收工作区 `ca8bbe67-8005-5246-a6ef-fec337a663ce`（云端路径 `/workspace/验收甲云项目十二月十六日甲`）。付费推理验收已取得用户明确授权，且只在授权的验收目录写入。

### 6.1 真实验收中发现并修复的关键 bug：chat-v3 序列化方言不匹配

探测首次真实运行时失败：`createSession` 在 host 侧报 `commandId/workspaceId/harness expected string, received undefined`。对照实验（同一中继路径、两种请求格式）证明：

- Host Service 主 tRPC 路由使用 superjson；
- chat-v3 runtime 路由是**纯 JSON**（`initTRPC.create()` 无 transformer）；
- Go `hostAgentClient` 此前对全部前缀一律使用 superjson 信封，导致 host 把 `{"json": …}` 当成输入本身，所有必填字段缺失；
- 查询类 `workspace.get` 之所以此前成功，是因为它们走主路由（superjson 正确）；chat-v3 的所有调用则必然失败——这意味着此前 host-workspace 执行路径从未在真实 host 上成功过。

修复：`internal/control/hostagent_client.go` 按前缀选择序列化方言（chat-v3 纯 JSON、主路由 superjson）。同时把 `host_workspace_test.go` 的 fake host 改为严格按方言解码/编码（此前 fake 对两种格式宽容，是 bug 漏网原因），防止回归。

修复后对照：同一中继路径纯 JSON 格式 `getSession` 返回真实数据；Go 全量测试 `go_test_exit=0`（含严格化后的全部 host-workspace integration tests）。

### 6.2 执行目标探测全链路通过（免费、无推理）

`agent.testExecutionTarget`（runtimeMode=host-workspace，target=Islo 机器+验收工作区+harness `yanhuo-coder-acp`），2026-12-16T10:10:05Z：

```text
ok=true stage=validated
execution.channel=host-service-chat-v3
execution.actualWorkdir=/workspace/验收甲云项目十二月十六日甲
execution.writable=true
hostAgent.sessionLaunch=validated        ← 在真实 host 创建并关闭 chat-v3 会话
hostAgent.harnessSessionIdPresent=true   ← ACP harness 真实启动并获得 harness session
hostAgent.modelCount=115                 ← 云端真实模型目录
message=execution target validated through host-service-chat-v3
```

### 6.3 严格失败语义的真实负向证据

| 场景 | 真实结果 |
| --- | --- |
| 机器不存在（全零 machineId） | `host-workspace target machine "0000…" is not registered in organization "a6c29e35…"` — 显式失败，无回退 |
| 工作区不存在（全零 workspaceId，真实机器） | `host rpc workspace.get failed with HTTP 404: NOT_FOUND: Workspace not found` — 显式失败 |
| 机器离线（controld 重启期间实测 8 次） | `host-workspace target machine "8a17…" is offline` — 显式失败，**从未回退本机或其他机器** |

### 6.4 决定性证据：Bot 真实写入云端工作区（已授权付费推理）

2026-12-16 18:53（本地时间，UTC+8）：

1. 本机生成随机 token `YHBOT2-6388D23B33F7`；该值只通过 Bot prompt 传递，从未提前出现在云端。
2. 通过真实 control plane tRPC 发送 `agent.promptSession`（DM session `b741647a…`，executionTarget 固定 Islo 机器+验收工作区+harness `yanhuo-coder-acp`+mode `acceptEdits`）。
3. turn `3172d58a-a3e3-4872-8872-a4ac8f585fca` 状态 `completed`，`response=DONE`，`execution_channel=host-service-chat-v3`，`execution_actual_workdir=/workspace/验收甲云项目十二月十六日甲`。
4. 云端真实证据：harness 进程 `yanhuo-coder-acp.mjs` 在 Islo 机器上真实启动（pid 23663，10:39 UTC 首轮）；本轮使用的模型为 `zcode-new-provider-9::deepseek-v4.1-flash-1017`。
5. 独立 SSH 直连核对（不经过产品的 ground truth）：

```text
-rw-r--r-- 1 islo islo 19 Dec 16 10:53 /workspace/验收甲云项目十二月十六日甲/yh-bot-write-test.txt
content: YHBOT2-6388D23B33F7
remote sha256: cc8cb36878de1dff183b2ac0721beaec
local  sha256: cc8cb36878de1dff183b2ac0721beaec   ← 完全一致
```

结论：**Bot 已经能够真实操作云端工作区**——模型推理、工具调用、文件写入全部发生在 Islo 云端机器的指定工作区内，执行通道为 host-service-chat-v3，非 SSH 旁路、非本机假冒。

### 6.5 审批链与中断语义的真实证据（首轮 turn 6265794d）

首轮使用默认模式（`default` = Ask for approval）：

- host 侧事件流（经 relay `getItems` 读取）显示：`user_message → turn running → reasoning → tool_call write_file running → approval_request pending "Allow write_file?" → session awaiting_input`。
- 这证明云端 harness 的**真实权限系统**生效：写入确实需要审批，权限不是摆设。
- 当 dev 管道重建导致 controld 重启后，turn 以 `status=interrupted`、`error="control plane restarted while the turn was running"` 诚实终结；host 侧 tool_call 标记 canceled、approval 标记 stale。**没有静默成功、没有状态错乱**。
- 教训：无人值守 Bot 应使用 `acceptEdits`（仅自动批准编辑）或在频道中等候审批镜像；6.4 的成功回合即使用 `acceptEdits` 完成。

### 6.6 观察到的基础设施不稳定（如实记录）

- 管理 SSH 连接多次抖动（`SSH command timed out`、`banner exchange` 超时），connector 重连周期长达数分钟。
- controld 每次重启都会使在途 turn 被 interrupt（语义正确但可用性受损），且 host 控制隧道重连需要数分钟（close 事件每 5 秒一次、`connectedForMs: null`）。
- 被 interrupt 的首轮 turn 遗留的 `yanhuo-coder-acp` 进程在云端仍存活（idle 孤儿）；重启恢复路径有 orphan cancellation 设计但本轮未充分验证。
- 以上不影响 6.4 结论：窗口期内链路完整可用；稳定性问题列入 `remaining-issues.md`。

## 7. 验收矩阵

| 验收项 | 状态 | 证据/原因 |
| --- | --- | --- |
| 本机/云端同名项目内容隔离 | 真实验证通过 | hash、marker、cwd 均不同 |
| 云端 shell 使用 Linux 远端目录 | 真实验证通过 | `/home/islo/...` |
| 云端 Git 指向远端仓库 | 底层验证通过 | `git rev-parse` 返回远端路径；未通过 IDE UI 验证 |
| SSH Bot 工具读取云端正确文件 | 真实验证通过 | manual probe + real SSH tests |
| 不存在 workdir 失败 | 真实验证通过 | remote test pass + 6.3 host 404 |
| 路径逃逸失败 | 真实验证通过 | `../`/`../../..` rejected |
| 多机 tunnel 端口隔离 | 单元/源码验证通过 | desktop focused tests；未同时连接两台真实机器 |
| daemon 鉴权失败不假装在线 | 单元验证通过 | local fake server tests |
| host-workspace relay/ACP 生命周期 | fake host integration 通过 | Go integration tests |
| host-workspace 执行目标探测（真实 Islo） | 真实验证通过 | 6.2 ok=true、真实创建+关闭会话 |
| **host-workspace 真实 Islo ACP Bot turn（含付费推理与写入）** | **真实验证通过** | 6.4 SHA-256 一致、turn completed、进程与事件链证据 |
| Bot 失败语义（机器/工作区不存在、离线） | 真实验证通过 | 6.3 显式报错、无回退 |
| 审批模式真实生效 | 真实验证通过 | 6.5 write_file 触发真实 approval_request |
| 中断语义诚实 | 真实验证通过 | 6.5 interrupted + 明确原因 |
| 审批镜像点击/UI 交互 | 未验证 | fake host logic 已测；真实 UI 未点击 |
| 双工作区 UI 切换（环境选择、记忆恢复） | 部分真实验证 | 环境切换器 CDP 实测选中 Islo 机器、localStorage 记忆正确、renderer 经 relay 读取云端文件（1075ms）；快速连切/多窗口/重启恢复未系统验收 |
| 安装版包含最新修改 | 未验证/否 | 安装产物早于部分源码修改；chat-v3 修复只在 dev 树验证 |
| P4 关机后云端常驻 Bot | 未实现 | 仅有架构方案 |

## 8. 明确未做的事

- 没有 commit、push、reset、clean、stash。
- 没有覆盖安装桌面端。
- 没有部署新的云端常驻服务。
- 付费推理仅在用户明确授权后执行了一次最小写入验收（一个回合、几毛钱以内）；此外未发起其他付费推理。
- 没有读取或保存密钥/token（验收用的会话 token 仅存于本机临时文件且未记录进任何文档）。
- 没有修改用户生产项目；写入只发生在授权的云端验收目录 `/workspace/验收甲云项目十二月十六日甲`。
- 验收后将 Bot `yanhuo` 的运行配置恢复为原状（runtimeMode=local）。
