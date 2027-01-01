# Wave 3 集成与验收报告 — Mobile PWA v3(web/)

日期:2026-12-31。范围:RFC §5 移动/浏览器工作台全部合同面。

## 1. 实施结构

三路并行实现代理 + 主代理集成:

| Agent | 范围 | 交付 |
|---|---|---|
| W1 | transport/cloud/chatV3/cloudCache/offlineOutbox + AttentionInboxView | durable outbox、流恢复、inbox 聚合(+75 测试) |
| W2 | diff.ts + CloudChanges + CloudFilesSheet + TurnCheckpointsSheet | git 工作台、文件浏览器、checkpoints |
| W3 | CloudTerminalSheet + SubagentInspectorSheet + HostDiagnosticsSheet + ElicitationCard + PromptQueueBar | 终端、检查器、诊断、elicitation、队列 |
| Lead | CloudApp.tsx 集成重构 | outbox 生命周期、inbox 导航、全部 sheet 接线 |

主代理集成的关键缝合:
- outbox durable-first 发送链(enqueue→flush→echo 清除乐观行,RFC §5.2)
- 失败道派生(permanent 停靠/瞬时重放)、auth/forbidden 穿透链
- attention inbox strip 入口 + deep link(`?inbox=1`)导航契约
- elicitation form 决策(`{type:'form',values}` 对齐 host schema)+ PromptQueueBar 编辑/更新/取消
- 全部 sheet 入口(终端/文件/changes/checkpoints/inspector/diagnostics)+ 文件引用插入 composer
- prune-user-data 用户切换清理接线

## 2. R3 对抗审查(两路并行)

**初审**:P0=0;6 个独特 P1(其中 📎 伪行为双路共同根因)。

### P1 修复(全部经审查者复验)

1. **queuedPrompts.text 契约违规(📎伪行根因)**:投影改为纯 text parts 拼接,附件保留结构化 content;编辑草稿不再把展示伪行写回 host。回归测试钉死契约。
2. **insertion 未同步 textRef**:插入引用在未再敲键盘时被静默丢弃——textRef 与 setText 同步写。
3. **send 无超时 + cancel 竞态**:30s 超时防护(超时按瞬时失败重放,commandId 幂等吸收迟到副作用);cancel 采用同步取消段设计,put(inflight) 复活僵尸记录的再删除防护;三时序交错推演全部收敛。
4. **update 拒绝静默剥附件**:改为用户知情(条内错误 + 草稿保留),不再降级 text-only 写入。
5. **insertion 跨会话泄漏**:转义事故 regex 修正 + 消费确认闭环(state 即清,remount 不重放)。

### P2 修复批次

- auth 过期回退 attempts(不再误烧投递预算)
- visibilitychange 恢复可见独立触发 flush(后台节流场景 replay 不拖延)
- retry timer unmount 清理
- inbox 扫描覆盖边界 UI 如实披露(每台主机仅扫最近 N 会话)
- 终端 Escape 分层:输出区 Esc 发 \x1b 到 PTY(vim/fzf 可用),其余区域关 sheet;capture 陷阱不再抢跑
- 子代理停止能力闭环:核实 host stopBackgroundTask 语义覆盖 subagent taskId(acpAdapter 内 session/cancel),UI 以 canStop 门控,三态诚实降级
- 两个 sheet 补 safe-area-inset-bottom

### 裁决归档(不可行/不成立)

- discard rename oldPath:host schema 不接受 oldPath,属 host 合同缺口(现状诚实报错非静默损坏)——Wave 4 desktop 侧 follow-up
- getItemBodies N+1 指控不成立(已是批量单调用),审查者核实后撤回

## 3. 复验结果

- **R3a**:9/9 ALL-VERIFIED-CORRECT(含时序推演与回归面核查)
- **R3b**:验证轮揭发一个真实回归——composer insertion nonce 在消费后重置回 1,同实例后续插入被静默丢弃。**已修复**(单调递增 ref 独立于 state 生命周期)并补回归测试;其余全部 VERIFIED-CORRECT / ADJUDICATION-ACCEPTED。

## 4. RFC §5 合同核验

| 条款 | 状态 |
|---|---|
| §5.1 transport(batch/superjson/WS stream/401 refresh/403 清理/procedure-missing 降级) | ✅ R3 审查通过 |
| §5.2 offline outbox(per-user IndexedDB、durable write、按 createdAt replay、幂等、logout 清空、retry/cancel) | ✅ 含 RFC 合规修正(瞬时失败留队列重放,maxAttempts 不再死代码) |
| §5.3 AttentionInboxView(4 options、interrupted/error、completed、usage-limit、deep link) | ✅ |
| §5.3 CloudChanges(分组/diff/stage/discard confirm/commit+push/branch/checkpoints/undo) | ✅ |
| §5.3 CloudFilesSheet(lazy tree/breadcrumb/行号/binary guard/search/insert reference) | ✅ 插入链路集成+回归测试 |
| §5.3 CloudTerminalSheet(PTY 全操作/generation token 防串台) | ✅ +Escape 分层 |
| §5.3 SubagentInspectorSheet / ElicitationCard / PromptQueueBar / HostDiagnosticsSheet | ✅ 全部接线 |
| 375px/safe-area/dark-light/focus trap/键盘可达 | ✅ 审查核查+safe-area 补齐 |

## 5. 门禁证据(最终静树采集)

- `npx vitest run`:**41 文件 / 537 测试全绿**(含 R3 全部回归用例)
- `npx tsc --noEmit`:0 错误
- `npx vite build`:PASS(sw hash=eac3c9ce8c6460cf)
- 审查门禁:P0=0、P1=0(RFC §9 通过条件满足)

## 6. 验收结论

**Wave 3 验收通过。** P2 残余均已记录归档,不阻塞 Wave 4。

已知遗留(全部诚实归档):
- host 侧合同缺口 follow-up:git.discardChanges 不接受 oldPath(rename discard 路径)
- Escape 分层在 input 聚焦时关闭 sheet(与既有行为一致,未劣化)
- 桌面端集成/i18n/全栈 E2E/故障注入/压测属 Wave 4 范围
