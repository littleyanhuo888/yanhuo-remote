# Yanhuo Remote v3.0 跨仓库架构完善契约 RFC

状态：Wave 0 合约基线（实现期间若发现事实偏差可修订，但不得降低验收标准）  
日期：2026-12-31  
范围：`yanhuo-coder/`、`yanhuo-remote-v2/`、`yanhuo-desktop/`、根 `tools/`。`paradev-build/` 只读备份，绝不修改。

## 0. 红线与验收不变量

1. 不触碰 `%LOCALAPPDATA%\Programs\YanhuoRemote`；不安装、不覆盖、不“临时验证”生产目录。
2. 不修改 `paradev-build/`；不执行 `git commit`、`git push`、`git reset --hard` 或 git config 修改。
3. 所有模型流量使用本地确定性 Mock SSE/HTTP server；禁止真实付费 LLM API。
4. 桌面/host-service tRPC 仅 additive 扩展；新客户端调用必须能识别旧 host 的 procedure-missing 并降级。
5. 新增用户可见桌面文案必须 Lingui 化并补齐 18 个 locale；渲染层新 localStorage key 必须登记。
6. 测试必须覆盖真实边界：真实 SQLite、真实 socket/named pipe、真实 HTTP/WS、真实编译二进制、`go test -race`。
7. 每个 Wave 完成后独立对抗审查 P0/P1 清零，才进入下一 Wave。

## 1. Wave 0 审计事实摘要

### 1.1 `yanhuo-coder` v0.2.0

- 单 root Bun/TypeScript 项目，无 per-package package.json；包之间用相对路径 import。
- `SessionStore` 已实现事件溯源 journal：`events.jsonl` + archive segments + checksum snapshot；`StoredSessionEvent{seq,id,sessionId,at,kind,data}`；`lastSeq` / `readEventsSince` 已存在。
- writer lock 是 `writer.lock` 原子创建 + pid/token + corrupt grace，不是 OS flock；daemon 必须成为长期唯一 writer 并增强 stale/heartbeat 语义。
- `AgentCore.prompt` 以 `promptChains` 串行化；每个 prompt 新 turn；无 idempotency；cancel 以 session 单 slot AbortController 实现。
- ACP server 支持 v1/v2、排队 prompt、session/fork、MCP stdio + streamable HTTP；`mcpCapabilities.sse=false`、`_meta.steering.supported=false`；resume/load 全量 replay。
- MCP 只有 tools/list/tools/call；无 resources/prompts/legacy SSE transport；HTTP SSE parser 已存在但不是 legacy server-sent-events transport。
- command sandbox 是应用层权限 + Windows `taskkill /T /F` / POSIX process group kill + 可选 parent-death supervisor；无完整资源隔离。
- acceptance 门禁：`typecheck → build → bun test → render TERM=dumb → context stress → mock benchmark → artifact smoke → source drift check`。
- `acceptance.ts` 当前“real ACP client”路径指向备份 `paradev-build`；Wave 1 集成时必须重审并改为 active `yanhuo-desktop` 可用 harness，或明确诚实标记未测，不得静默假绿。

### 1.2 `yanhuo-remote-v2`

- `controld` 是 Go 1.27 module，SQLite 单连接 WAL（`busy_timeout`），RSA JWT，local/cloud 两种 mode。
- `/v2/control` 反向 tunnel：host WebSocket 控制连接 + `/v2/dial` 每流 WebSocket；当前替换 host 时立即 close 旧连接，存在 in-flight stream 瞬断窗口。
- `agent_turns`/`agent_session_events` 已持久化，含 dedupe key；`RecoverBotTurns` 与 host workspace prompt inspection 已有恢复基础，但缺少独立 durable inbox/retry/dead-letter/资源策略层。
- `agent_turns` 尚无 token/cost 用量列；Wave 2 必须增加迁移或明确保持用量字段为空但不得造假。
- tRPC bridge 是 `dispatchTRPC` 大 switch，支持 batch 与 superjson wire；缺口清单当前 199 项。扫描器只识别 `trpc.go` 中 `case "proc"`，因此新增 helper 文件必须由主代理在 switch 注册。
- `yanhuo-desktop/packages/trpc/src/router/` 中存在上游 TypeScript 参考实现，可用于理解 desktop 调用契约；实现仍必须写入 Go `controld`，不能修改 `paradev-build`。
- mobile PWA 已有 cloud transport、WS ticket、chat-v3 projection、基础 git diff；缺少完整 git/files/terminal/offline/attention/queue/subagent UI。

### 1.3 `yanhuo-desktop`

- `yanhuoCoderEngine.ts` 已支持 engine config `{mode:"builtin"|"cli",customCliPath}`、CLI discovery、isolated probe、ACP handshake、providers revision、session ownership journal。
- `yanhuo-coder-acp` harness：protocolVersion 2、forkAtMessage、fullAccessModeId `bypassPermissions`。
- chat-v3 router 已有 queue/steer/checkpoint/subagent procedure 契约；mobile 应对齐这些精确 schema，而非另造协议。
- host tRPC 提供真实 git/filesystem/terminal surface；chat-v3 是 plain JSON，host `/trpc` 是 superjson envelope——这是 transport 最易出错的不对称点。
- 18 locales：`en, ja, zh-CN, fr, ko, zh-TW, es, de, pt-BR, it, ru, tr, pl, nl, id, cs, vi, uk`。

## 2. `yanhuo-coder` v0.3.0 契约

### 2.1 版本与兼容

- 版本号统一升 `0.3.0`：root `package.json`、文档/acceptance 显示；`packages/shared/src/version.ts` 继续从 package.json 读取。
- ACP v1 行为完全保留：v1 `session/prompt` 阻塞返回；v1 load/resume 可全量 replay；未知新参数不破坏旧 client。
- 新能力广告：
  - `mcpCapabilities: { http: true, sse: true }`
  - `_meta.steering: { supported: true, midTurnInjection: true, queuedTurnBoundary: true }`
  - `_meta.yanhuo.incrementalResume: { afterSeq: true, cursor: true }`
  - `_meta.yanhuo.daemon: { available: boolean, version: "0.3.0" }`（仅 daemon 模式或可探测时 truthy）

### 2.2 Journal / seq / idempotency 合约

新增 durable event kinds（forward-compatible，旧 store 可忽略未知 kind 但 v0.3 必须应用）：

- `turn.steered`：`{turnId, text, injectionId, step}`，在 steering 被真正注入上下文之前原子落盘。
- `checkpoint.started` / `checkpoint.completed`：turn 级工作区快照元数据；不存文件正文到 journal。
- `turn.started` 增加可选 `idempotencyKey`。

`SessionStore` 新 API：

```ts
findTurnByIdempotencyKey(sessionId, key): {
  turnId: string;
  startedSeq: number;
  completedSeq?: number;
  status: "running" | "completed" | "cancelled" | "failed" | "interrupted";
} | null
readEventsSince(sessionId, afterSeq): { events, latestSeq, contiguous } // 已存在，保持语义
```

幂等规则：同一 session 相同 key 永远定位同一 turn；并发重复提交由 daemon 的 per-session-per-key inflight map + store 查询两级去重。key 只在 turn.started 落盘后生效；写失败不算接受请求。

### 2.3 Writer lock 强化

- lock JSON 增加 `{token,pid,createdAt,heartbeatAt,instanceId,protocolVersion}`。
- daemon 每 1–2s 更新 heartbeat（原子重写或副作用文件，避免破坏 journal）；stale 判定：pid 死亡，或 heartbeat 超过可配置阈值（默认 15s）且 pid/token 不匹配。
- Windows PID 复用竞态通过 `instanceId` 随机数 + heartbeat + 创建时间联合判断降低；daemon 本身是长期 writer，普通 CLI direct-write 与 daemon attach 不得同时打开同一 session writer lock。
- 不允许 steal 一个 corrupt 且年龄小于 grace 的 lock；解锁只删除 token 匹配的 lock。

### 2.4 Daemon RPC 协议

传输：
- Windows：`\\.\pipe\yanhuo-coder-daemon-<sha256(homeDir)[:16]>`。
- POSIX：`$YANHUO_CODER_HOME/daemon.sock`。
- token：`$YANHUO_CODER_HOME/daemon.token`，创建时 0o600；Windows 至少保证不在共享 world-writable 目录，并在测试中验证非空、长度、constant-time compare。
- 单实例：daemon 启动时创建 `daemon.lock` + bind endpoint；若 endpoint 可连接且 ping 成功则退出码 `2` 并报 `already running`；若 stale socket/pipe 无响应则清理后 bind。并发启动测试必须只有一个 winner。

帧协议（NDJSON over byte stream，UTF-8，单帧默认上限 1 MiB，超出断开）：

```json
{"type":"request","id":"req-1","method":"session/prompt","params":{}}
{"type":"response","id":"req-1","result":{}}
{"type":"response","id":"req-1","error":{"code":"SESSION_NOT_FOUND","message":"..."}}
{"type":"event","subscriptionId":"sub-...","event":{}}
```

认证：连接后第一帧必须是 `daemon/hello` request，参数 `{token, clientName?, protocolVersion:1}`。未认证连接只能调用 hello；错误 token/超时 3s 立即断开。hello 成功返回 `{version, pid, startedAt, protocolVersion, capabilities}`。

方法：
- `daemon/ping` → `{ok:true,version,uptimeMs}`
- `daemon/status` → `{pid,startedAt,draining,sessions,clients,activeTurns}`
- `daemon/shutdown` `{mode:"drain"|"now",timeoutMs?}` → 开始 drain；返回 acceptance，不等全部结束
- `session/list` `{cwd?}`
- `session/create` `{cwd?,title?,mode?,model?,effort?,metadata?}`
- `session/attach` `{sessionId,afterSeq?|cursor?,includeLive?}` → response `{subscriptionId,session,cursor:{journalSeq,streamSeq},replayComplete:true}`；随后收到持久 journal event 与 live transient event
- `session/detach` `{subscriptionId}`
- `session/prompt` `{sessionId,text,idempotencyKey?,clientId?}` → `{turnId,deduplicated,cursor}`
- `session/steer` `{sessionId,text,expectedTurnId?}` → `{queued:true,injectionId}`
- `session/cancel` `{sessionId}`
- `approval/respond` `{requestId,decision:{allowed,scope}}` → `{status:"resolved"|"already_resolved"|"not_found",resolution?}`

事件 envelope：

```json
{
  "sessionId":"...",
  "journalSeq":123,
  "streamSeq":456,
  "kind":"turn.started|message.delta|approval.requested|approval.resolved|...",
  "transient":false,
  "at":"iso",
  "data":{}
}
```

`journalSeq` 仅 durable journal event 使用；transient live event 的 `journalSeq` 为 null。`streamSeq` 是 daemon 存活期间每 session 单调递增的记忆流序号。

attach(afterSeq) 规则：
- number cursor = journal high-water；先回放 `(afterSeq,latest]` durable events；
- object cursor `{journalSeq,streamSeq}` 在 daemon 未重启且 stream buffer 覆盖时同时补齐 live transient 缺口；否则降级 durable replay + 当前状态快照；
- cursor 过期/损坏：`replayComplete:false`、`resyncRequired:true`，发送 session snapshot + latest durable tail，不报错断开。

Approval fanout：
- 每个 pending request 有唯一 `requestId` 与 CAS 状态 `pending→resolved/expired/cancelled`。
- 所有 attach 到同 session 的 authenticated client 都收到 `approval.requested`。
- 第一个合法 respond 原子生效；其余 respond 返回 `already_resolved` 并收到相同 resolution；所有 client 收到 `approval.resolved`。
- 无人 attach 时仍排队等待，timeout（默认 10min，可配 `YANHUO_DAEMON_APPROVAL_TIMEOUT_MS`）后 fail-closed deny。
- client disconnect 不 abort turn；detach 只是停止事件订阅。

Drain：stop accepting new prompt/create；等待 inflight turns 至 timeout；超时 abort 并确保 journal 收尾（cancelled/interrupted）；关闭 listeners/socket 文件/lock；退出码 0。drain 中 ping/status 可用。

### 2.5 Mid-turn steering 合约

- `AgentCore.steer(sessionId,text,{expectedTurnId?})` 将 steering 放入 per-session queue；如果指定 expectedTurnId 且不匹配当前 active turn，返回 `stale_turn`。
- 注入点仅在 step 边界：当前 tool batch 完成后、下一次 model request 构建前；绝不在 tool executor 中途 mutate input。
- 注入时 durable append `turn.steered`，并将 steering 作为 user-role conversation message 加入上下文（metadata `{steering:true,turnId,injectionId}`）；实时事件立即广播。
- 若 turn 已结束仍在队列，steering 不静默丢失：daemon/ACP 可把它转为 queued prompt；core API 返回 `{status:"queued_for_next_turn"}`。
- Steering 与权限等待并发：permission promise 不被 steering 打断；注入发生在 permission resolve 后下一 step。不得死锁：permission timeout/cancel 独立于 steering queue。

### 2.6 ACP v2 增量恢复

- `session/resume` / `session/load` 接受可选 `afterSeq:number` 或 `cursor:{afterSeq?:number,seq?:number}`。
- 合法 cursor 且 store contiguous：只 replay `readEventsSince(sessionId, afterSeq)`；response 增加兼容 meta `_meta.yanhuo.cursor={lastSeq,incremental:true}`。
- cursor 缺失/过期/损坏：全量 replay，meta `incremental:false, fallback:"full_replay"`。
- 必须保持真实 AcpAdapter 依赖的 ordering：replay notifications 在 load/resume response 之前完成（fork 继续 afterSend deferred）。
- stdout 只能写 JSON-RPC frame；日志 stderr。

### 2.7 Turn workspace checkpoint / rewind

存储位置：`$YANHUO_CODER_HOME/checkpoints/<sha256(realpath(cwd))>/<sessionId>/<turnId>/`，绝不写 `.git`、index 或 workspace 元数据。

快照策略（Git 与非 Git 统一）：
- recursive scan workspace，跳过 `.git`、`node_modules`、常见 build output、daemon/checkpoint home 自身、socket/pipe；不跟随 symlink；symlink 记录 target 但不复制 target 内容。
- manifest 记录每文件 `{path,type,size,mtimeMs,sha256,mode?,symlinkTarget?,object?}`；文件正文 content-addressed 存 `objects/sha256/<aa>/<hash>`。
- 默认单文件 cap 8 MiB、总 cap 256 MiB（可配）；超限文件记录 `unrestorable:"too_large"` 并在 rewind 中明确失败列表，不假装可恢复。
- turn 结束 diff manifest：added/modified/deleted/untracked/renamed-best-effort + 摘要。

API：

```ts
listCheckpoints(sessionId): CheckpointSummary[]
diffCheckpoint(sessionId, turnId): TurnDiff
rewindToCheckpoint(sessionId, turnId, {
  dryRun?: boolean;
  restoreFiles?: boolean;
  truncateMessages?: boolean;
  force?: boolean;
}): RewindResult
```

冲突保护：rewind 前重新 hash 受影响文件；若当前内容既不是 turn 后状态也不是用户显式 force 覆盖的状态，则拒绝并返回 `conflicts[]`。symlink escape/path traversal 一律拒绝；Windows 使用 long-path-safe normalization 且不依赖 8.3 名称。

### 2.8 MCP / providers / context / process hardening 合约

- Legacy SSE MCP：`type:"sse"` client 支持 endpoint discovery、POST JSON-RPC、event-stream parse、Last-Event-ID、重连指数退避；半包/EOF 不崩溃。
- MCP resources/prompts client API：`resources/list`,`resources/read`,`prompts/list`,`prompts/get`，并暴露 manager 方法；协议测试必须真实。
- Resilience：每 server circuit breaker `{closed,open,half_open}`，默认 3 次失败 open 15s，half-open 单探针；ping/listTools/callTool timeout；bad server 不阻塞其他 server discovery。
- OpenAI Responses：`prompt_cache_key` = stable hash(sessionId + provider/model + system prompt prefix)，若上游 400 且错误明确表示不支持该参数，自动去掉重试一次并记住降级；usage 透传 cachedReadTokens。OpenAI Chat 也透传 cached tokens。
- Token estimation：分层加权（ASCII code/token dense、CJK、JSON punctuation/string），用基准 corpus 比较旧 estimator，CJK/JSON 误差显著收敛；API 保持 `estimateTokens(input):number`。
- Process hardening：Windows `taskkill /T /F` + process-tree enumeration fallback，可选 parent-death watcher，强杀后验证无直接/孙进程残留；POSIX parent-death supervisor + 可选 rlimit wrapper（fd/mem/cpu）与 env sensitive-key filtering。任何 sandbox failure fail-closed，不静默运行未隔离命令（除非配置明确允许 legacy）。

## 3. `controld` / `hostd guard` v3 合约

### 3.1 Make-before-break tunnel state machine

状态：`connecting → authenticating → ready → active → draining_replaced → closed`。

规则：
1. 新 control WebSocket 鉴权和 accept 完成并确认 ready 后进入 `ready`。
2. active pointer 原子切换到新 host connection；新 stream 一律走新连接。
3. 旧连接不立即 close；标记 `draining_replaced`，停止派生新 stream，等待其 active streams 清零或 drain timeout（默认 30s，可配 `YH_RELAY_REPLACE_DRAIN_MS`）后 close `replaced`。
4. 若旧连接在读循环自然死亡，只清理属于旧连接的 streams；绝不影响新 active。
5. 若旧连接 drain 超时仍有 stream，关闭旧连接并失败其残余 stream；metrics 记录。
6. Host deletion/manual disconnect 不受保护，立即断开并失败 streams。

每 host metrics：`connectionsTotal,replacementsTotal,lastHandshakeStage,lastConnectedAt,lastDisconnectAt,lastDisconnectReason,rttMs,activeStreams,drainingConnections,streamOpenFailures`。

### 3.2 Graceful drain

SIGINT/SIGTERM：
1. `draining=true`；`/healthz` body 含 `{ok:true,draining:true}`。
2. 停止接受新 bot turn/prompt；已连接 host/user realtime 收到 `server_draining` notice。
3. 等待 in-flight short HTTP request、bot turn state persistence、relay stream close，窗口默认 10s（`YH_CONTROLD_DRAIN_TIMEOUT_MS`）。
4. HTTP server Shutdown；后台 janitor/reconciler context cancel；SQLite close。

### 3.3 Diagnostics API

`GET /api/mobile/hosts/{hostId}/diagnostics`：
- hostId 格式 `org:machine`；调用者必须是该 org member 且对该 host 有访问权；跨 tenant 返回 404 防枚举。
- 返回 `{hostId,online,metrics,recentConnections[],activeStreams,guard?}`；不含 token/secret/JWT。

### 3.4 Durable `bot_inbox` 表

```sql
CREATE TABLE IF NOT EXISTS bot_inbox(
  prompt_id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  user_id TEXT,
  channel_id TEXT,
  message_id TEXT,
  text TEXT NOT NULL,
  target_snapshot TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  dead_letter_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX idx_bot_inbox_status_retry ON bot_inbox(status,next_retry_at);
CREATE INDEX idx_bot_inbox_org_agent ON bot_inbox(organization_id,agent_id,created_at);
```

写入顺序：inbox row atomic insert 成功后才允许产生副作用 prompt。重复 prompt_id：返回原 row/turn，不重复执行。retry 指数退避（基础 2s，x2 到 5min + jitter），超过 maxAttempts 进 dead。dead letter 可查询和手动 replay；replay 重置状态但保留审计 attempts/history。

### 3.5 Restart reconcile 决策矩阵

| 远端 host-service 查询结果 | controld 行为 | 副作用保证 |
|---|---|---|
| 远端 turn/prompt completed | 拉取最终 answer/thinking/status，写回 agent_turns + session events，置 completed/failed | 不重发 prompt |
| 远端 turn/prompt running | 重新 attach/consume stream，更新 metadata，镜像直到完成 | 不重发 prompt |
| prompt 已 queued 尚未启动 | 保留远端 queue，attach/discover 等待启动；超时按策略处理 | 不重复 enqueue 同 clientId |
| prompt/turn 远端不存在但 journal 证明从未发出 | 可安全重发同一 clientId/prompt_id | host 侧 clientId 去重 |
| 远端不存在且无法证明未发出 | 标 interrupted，原因 `remote_state_lost` | 宁可中断也不重复副作用 |
| host offline 未超 grace | 保留 running/reconcile pending，后台重试 | 不重发 |
| host offline 超期 | 标 interrupted，原因 `host_offline_timeout` | 不重复 |

### 3.6 资源/审批/用量

- env 配置：`YH_BOT_MAX_CONCURRENT_TURNS_PER_ORG` 默认 8，`YH_BOT_MAX_CONCURRENT_TURNS_PER_MACHINE` 默认 2，`YH_BOT_PROMPT_RATE_PER_MINUTE` 默认 60。
- 超限不丢消息：queued + `next_retry_at`。
- DM/channel approval timeout policy：`reject_and_continue`（默认）或 `cancel_turn`，按 agent/org config。
- 每次 turn 记录 tokens（若 host event 提供）、duration、status、error class；不记录 secret。

## 4. 自托管 tRPC 收窄合约（目标净减少 ≥32）

必须实现并持久化/鉴权的 36 项：

1. `chatHistory.ofWorkspace`
2. `chatHistory.events`
3. `chatHistory.search`
4. `apiKey.create`
5. `apiKey.list`
6. `apiKey.revoke`
7. `host.addMember`
8. `host.removeMember`
9. `host.setMemberRole`
10. `host.setCloudWorkspaceAccess`
11. `automation.create`
12. `automation.get`
13. `automation.list`
14. `automation.update`
15. `automation.archive`
16. `automation.unarchive`
17. `automation.deleteArchived`
18. `automation.setEnabled`
19. `automation.setGroup`
20. `automation.getPrompt`
21. `automation.runNow`
22. `automation.runPayload`
23. `automation.listOrgRuns`
24. `automation.orgRunStats`
25. `automation.rotateWebhookSecret`
26. `automation.versions.list`
27. `automation.versions.getContent`
28. `automation.versions.restore`
29. `agentRoutine.update`
30. `agentRoutine.delete`
31. `agentRoutine.runNow`
32. `organization.create`
33. `organization.update`
34. `organization.listTeams`
35. `organization.updateMemberRole`
36. `organization.removeMember`

共性要求：
- 全部输入/输出 shape 与 desktop 真实调用对齐；可参考 `yanhuo-desktop/packages/trpc/src/router/` 的上游类型，但 Go 实现必须按自托管 SQLite 能力诚实实现。
- 全部 org-scoped；host 相关再校验 host membership/role；tenant negative tests 必须 403/404。
- `apiKey`：明文仅 create 返回一次；DB 只存 SHA-256 hash、prefix、scopes、timestamps；验证 constant-time。
- automation webhook secret rotation：旧 secret 立即失效；HMAC 使用 constant-time compare；payload cap/timestamp window。
- automation/agentRoutine runNow 复用受控 bot 执行链路，不另写绕过审计/资源控制的 executor。
- pure SaaS 项（billing/leaderboard/linear 等）继续 `NOT_IMPLEMENTED`/空降级，不算本次缺口消灭。

## 5. Mobile PWA v3 合约

### 5.1 Transport

- chat-v3：`/hosts/{hostId}/chat-v3/trpc/{procedure}?batch=1`，plain JSON `{ "0": input }`。
- host router：`/hosts/{hostId}/trpc/{procedure}?batch=1`，superjson `{ "0": {json: input} }`。
- WS stream：`/hosts/{hostId}/chat-v3/sessions/{sessionId}/stream?deltas=text,tool_input&nestedSubagents=1&since=epoch:seq&ticket=...`。
- 401：refresh once → still 401 则 clear session + login；403 host deleted/forbidden：清理该 host scoped cache/stream，停止 retry loop。
- procedure missing/404：feature-level fallback，不死循环。

新增 methods 严格对齐 host schemas：chat-v3 queue/steer/subagent/fork/rewind/undo/getTurnChanges；git stage/unstage/discard/commit/push/branches/checkout；filesystem list/read/search；terminal list/create/write/send/snapshot/transcript/kill；diagnostics。

### 5.2 Offline outbox

IndexedDB database per userId（keyed namespace）；records `{outboxId,userId,hostId,sessionId,clientId,commandId,kind,payload,createdAt,state,attempts,lastError}`。发送前先 durable write；网络/流恢复后按 createdAt order replay；服务端 commandId/clientId 幂等。logout/user switch 清空该 user namespace。用户可 retry/cancel；取消在尚未发出前有效。

### 5.3 UI surfaces

- AttentionInboxView：跨 host pending approvals（4 options）、interrupted/error turns、recently completed turns、usage-limit waiting；deep link 兼容。
- CloudChanges：staged/unstaged/untracked 分组、Myers/LCS hunk diff、stage/unstage/discard confirm、commit/commit+push、branch switch、turn checkpoints tab、undo preview/confirm。
- CloudFilesSheet：lazy tree、breadcrumb、line-number viewer、binary/oversize guard、workspace search、insert path reference。
- CloudTerminalSheet：PTY list/create/snapshot/transcript/input/touch key bar；输出轮询/流式刷新必须有 generation token 防串台。
- SubagentInspectorSheet、ElicitationCard、PromptQueueBar、HostDiagnosticsSheet。
- 375px 窄屏、safe-area-inset、dark/light、focus trap、键盘可达。

## 6. Desktop integration 合约

- `YanhuoCoderEngineConfig` additive optional `useDaemon?: boolean`（默认 false），不破坏旧 config。
- CLI launch：useDaemon true 时 `yanhuo acp --daemon`；probe 报告 daemon reachable/mode、steering、incremental resume、SSE MCP。
- chat-runtime 只有 agent 声明 steering 支持时才启用 mid-turn steering，否则保持排队行为。
- UI 显示能力标签和 daemon 开关 + 诊断；所有文案 Lingui 18 locale。
- additive host-service change 必要时 bump `MIN_HOST_SERVICE_VERSION` 并注释原因。

## 7. E2E/fault-injection 合约

`tools/e2e-v3/run-e2e.mjs` 一键运行，全部产物在 temp dirs，随机端口，零生产路径。必须覆盖用户指定的 12 场景；soak 5min 采样 memory/goroutine/handle/error rate。E2E 可设置缩短 ticker 的环境变量，但不得跳过断言。

## 8. Wave/ownership matrix

### Wave 1 (`yanhuo-coder`)

- C1 write-only：`packages/daemon/**`、`packages/sessions/**`、`tests/unit/daemon*.test.ts`、`tests/unit/sessions*.test.ts`、`tests/integration/daemon*.test.ts`。契约依赖：core 后续提供 idempotency/steer hooks；先实现 daemon/session store 与协议，不得写 core。
- C2 write-only：`packages/checkpoints/**`、`packages/core/**`、`apps/acp/**`、`tests/unit/checkpoints*.test.ts`、`tests/unit/core-steering*.test.ts`、`tests/integration/acp-*steering* / acp-*cursor*.test.ts`。
- C3 write-only：`packages/mcp/**`、`packages/providers/**`、`packages/context/**`、`packages/tools/**`、`tests/unit/{mcp*,providers*,context*,tools*}.test.ts`、`tests/integration/{mcp*,prompt-cache*}.test.ts`。
- Lead integration：`packages/shared/src/types.ts`（如需）、`packages/runtime/src/index.ts`、`apps/cli/src/**`、`package.json`、`scripts/acceptance.ts`、docs。

### Wave 2 (`yanhuo-remote-v2`)

- G1：`internal/control/relay.go`、`internal/control/relay_*_test.go`、`internal/control/diagnostics.go`、`cmd/controld/**`、`internal/hostguard/**`。
- G2：`internal/control/bot_inbox.go`、`bot_reconciler.go`、`bot_policy.go`、`bot_*_test.go`、`host_workspace_runtime.go`、`bot_runtime.go`。
- G3：`internal/control/trpc_chat_history.go`、`trpc_api_keys.go`、`trpc_host_sharing.go`、`trpc_automations.go` + matching tests。
- Lead integration：`internal/control/server.go`、`internal/control/trpc.go` cases、SQLite migrations in `auth.go` if shared、root `tools/desktop-trpc-missing.json`。

### Wave 3 (`web`)

- W1：`web/src/lib/transport/{cloud.ts,chatV3.ts,cloudCache.ts,offlineOutbox.ts,types.ts}`、`web/src/views/AttentionInboxView.tsx` + matching tests。
- W2：`web/src/lib/diff.ts`、`web/src/views/CloudChanges.tsx`、`web/src/views/CloudFilesSheet.tsx`、`web/src/components/sheets/TurnCheckpointsSheet.tsx` + tests。
- W3：`web/src/views/CloudTerminalSheet.tsx`、`web/src/components/sheets/SubagentInspectorSheet.tsx`、`HostDiagnosticsSheet.tsx`、`web/src/components/chat/ElicitationCard.tsx`、`web/src/components/composer/PromptQueueBar.tsx` + tests。
- Lead：`CloudApp.tsx` refactor/hooks/navigation/CSS integration。

### Wave 4

- D1：`yanhuo-desktop/**`（仅此 agent 写 desktop）。
- D2：root `tools/e2e-v3/**`。
- Lead：最终报告与跨仓协调。

## 9. 审查门禁定义

- P0：数据丢失/越权/secret 泄露/协议破坏/生产红线/测试造假/进程或 turn 错误重复副作用。
- P1：明确竞态、断连丢失事件、跨租户 risk、Windows path/process cleanup 缺陷、契约漂移、resource leak。
- P2：边缘 UX/性能/可维护性问题。
- Gate 通过条件：P0=0、P1=0；P2 可记录但不阻塞。

## 10. 已知审计异常

- 初版 E3 子代理因工作区挂载视角问题误判 `yanhuo-desktop` 与参考目录不存在；E3b 已纠正 desktop 路径。参考 `成熟案例分析/orca|t3code` 在主代理视角存在完整目录，但子代理视角读取不稳定；本 RFC 不依赖其源码作为硬契约，仅借鉴 Needs You/host-as-single-owner/checkpoint 模式。
- 自托管 tRPC 第一波只承诺 RFC §4 的 36 项；其余 upstream desktop surface 可作为后续扩展，不得为实现凑数而返回造假数据。
