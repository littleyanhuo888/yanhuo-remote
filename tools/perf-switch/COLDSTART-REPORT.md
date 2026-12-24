# Remote Release-C 子任务报告：测量校准 + 冷启动分阶段追踪与优化

日期：2026-12-22。执行范围：远程 IDE connector 冷启动链路审计、热切换测量口径校准、生产 instrumentation、安全优化实施与验证。

---

## 1. 测量校准设计（rc-packaged-e2e.mjs）

### 问题
原 `observeEnvironmentSwitch` 把固定的 1200ms 泄漏观察窗口**串行**在可交互测量路径上，且文件打开测量在泄漏观察完成之后才开始计时，导致 "actionable" 延迟被系统性高估 ≥1200ms。审计要求不允许简单减去 1200ms（窗口位置不固定、交互实际发生时间未知），必须重采样。

### 校准后设计
- **泄漏观察与交互测量并行**：泄漏观察作为一个独立的并行尾部窗口运行（trailing parallel window），与文件打开交互测量同时推进，不再序列化进用户延迟。泄漏断言本身（crossMachineLeaks=0）完全保留、强度不变。
- **每个里程碑独立计时**：`menuSelect / routeNavStart / routeCommit / workspaceRowReady / fileTree / fileOpen / actionable` 各自从点击时刻（`clickPageTs`，渲染进程性能时间轴）独立起算，互不嵌套。统计方法为 type-7 quantile，原始样本全部保留在报告中。
- **门限不变**：tree p50 ≤1000ms、actionable p50 ≤2000ms、leaks=0，未削弱任何 gate；Bot/终端/离线断言未触碰。
- **新增 connectTraces 段落（additive，纯观察）**：harness 在报告生成时读取打包应用 userData 下 `remote-connect-traces/*.jsonl`（生产 tracer 输出），附场景分类与完整 stage 瀑布进报告。对不含插桩的旧构建降级为说明性标记，不影响 harness 通过性。

---

## 2. 冷启动 instrumentation（生产代码，非测试桩）

`RemoteConnectTracer`（remote-connection-state.ts）：单调时钟 + 墙钟 + 进程 uptime 三视角记录每次 connect attempt 的分阶段瀑布。stage 覆盖：

```
runtimePackagePrepare, bootstrapProbeSsh, relayEndpointResolve, bridgeStart,
tunnelSpawnSshHandshake, runtimeInspectionSsh, hostRegistrationCloud,
runtimeUploadScp, runtimeInstallSsh, configWrites, tunnelChainWait,
reverseTunnelVerifySsh, hostEnvPromotionSsh, existingHostPresenceWait,
remoteHostServiceStartSsh, relayPresenceWait,
remoteHostServiceStageAfterTimeoutSsh, remoteHostServiceCommitSsh
```

- 每次 attempt 落盘为 JSONL（append-only，256KB 按大小轮转）到 `<userData>/remote-connect-traces/<machineId>.jsonl`；写盘失败静默（tracing 永远不能破坏连接）。
- scenario 输入一并记录：trigger、tunnelEpoch、releasePresent、reusedHostEnv、hostServicePidAliveAtInspection、hostServiceAction、presencePolls 等 —— 支持离线场景分类（A-F）。
- 通过 additive optional 字段 `connectTrace` 暴露在 connector status（tRPC 兼容：仅新增可选字段，已读 trpc-compat skill 与 host-service AGENTS.md）。
- 分析工具 `tools/perf-switch/analyze-connect-traces.mjs`：解析 JSONL、场景分类、per-scenario n/p50/p95/max、ASCII 瀑布渲染。

## 3. 网络基线归因（只读测量，关键证据）

测量对象 yanhuo001.boxd（SSH alias → yanhuo001.boxd.sh:19978，boxd russh_0.64.1 网关）：

| 指标 | 数值 | 样本 |
|---|---|---|
| TCP connect 到 SSH 端口 | p50 ≈ 2ms | n=8（代理端点近本地，不代表端到端） |
| **有效端到端 RTT** | **≈ 340ms** | ssh -v 时间戳逐跳分析（每个 roundtrip 341-356ms） |
| `ssh true` 全连接成本 | p50 ≈ 4343ms | n=8 |
| 生产 bootstrap probe 形状 | p50 ≈ 4471ms | n=5 |
| 生产 runtime inspection 形状 | p50 ≈ 4294ms | n=5 |

**归因**：每次全新 SSH 连接需 8-9 个串行 roundtrip（KEXINIT 256ms → ECDH reply 353ms → EXT_INFO 341ms → SERVICE_ACCEPT 256ms → auth 341+356ms → channel open ~350ms → exit-status ~616ms），340ms RTT 下每连接固定成本 ~4.3s。**ControlMaster 在 Windows 上不可用**（MSYS2 mux `read from master failed`；Win32 OpenSSH 9.5p2 `getsockname failed: Not a socket`）—— 证实代码中既有注释，连接复用只能来自"每个会话做更多事"，不能来自多路复用。

**并行无竞争证据**：3 个并行 SSH 连接墙钟 4043ms vs 单连接 4039ms（效率 1.00 = 完美重叠）；暖路径 probe+inspection 并行对墙钟 p50=4208ms（n=8）vs 串行 p50=8218.5ms（n=4），**并行设计每次连接省 ~4010ms，已达理论地板**。结论：优化方向是消除串行链环节，不是合并已并行的探针。

## 4. 已实施优化（含安全论证）

### 优化 1：writeRemoteFile 单 SSH 会话化
**改前**：每个配置文件写入 = 2 个串行 SSH 连接（SCP 上传 + SSH 原子安装），~8.6s/文件。
**改后**：单个 SSH 会话内 stdin 流式写入 → `wc -c` 字节数校验 → chmod 600 → `mv -f` 原子替换。原子性/权限语义与改前完全一致（mv 原子替换不变，字节数校验前置不变，600 权限不变）。
**真机验证**（verify-stdin-install.mjs）：4513ms 端到端、内容往返一致、mode 600 正确、清理完成。**每次写文件省 ~4.3s**；配置写入阶段（catalog/host.env/islo 三文件并行）墙钟从 ~8.6s 降到 ~4.3s。
大文件 runtime 上传仍走 SCP（`uploadFileOverScp`），未动。

### 优化 2：host.env 提升合并进 host-service 启动（rotation 链）
**改前**：rotation 路径 `hostEnvPromotionSsh`（4.3s）与 `remoteHostServiceStartSsh`（4.3s）串行。
**改后**：`buildRemoteHostEnvPromotionCommand` 与 run-host.sh 调用合并进**同一 SSH 会话**，`&&` 链保序，中间插 `__YANHUO_HOSTENV_PROMOTED__` marker echo。

**安全论证**：
- 排序语义不变：run-host.sh 必须 source 提升后的 host.env，`&&` 链保证提升先于启动 —— 与原有两个串行命令的相对顺序完全相同。
- 失败语义不变：提升失败 → 链中止 → run-host.sh 不执行（与原"提升失败抛错、启动不执行"一致）；提升成功启动失败 → host.env 保持已提升状态（与原"提升已提交、启动失败"一致）。rollback 路径（从 backup 恢复）行为不变，因为 `promotedHostEnv` 簿记严格由 marker 存在性驱动，而 marker 只在提升链全部成功后才可能出现在 stdout。
- 归因增强而非减弱：marker 缺失 = 提升失败（报"could not activate verified host configuration"）；marker 存在但命令失败 = 启动失败。stdout 截断不影响判定（marker 在输出最前端，256KB 截断在末尾）。
- 数学事实：rotation（!reusedHostEnv）时 `canUseCurrentHostService` 恒为 false（其条件要求 reuse=true），故**提升存在 ⇒ 启动必然执行**，合并不存在"提升了但没启动"的遗漏路径。
- 回滚一致性：被 superseded/tunnel 死亡打断时，改前 host.env 可能已提升然后 rollback 恢复；改后提升尚未发生、无需 rollback —— 终态相同（host.env 未变），且中间态更干净。

**真机验证**（verify-promotion-merge.mjs，一次性沙箱目录 ~/.tmp-merge-verify，全部清理）：**11/11 检查通过** —— 成功路径 marker 在 run-host 输出之前、run-host 看到新内容看不到旧 secret、备份保留旧内容、chmod 600 生效；失败路径（制造 mv 失败）marker 不出现、run-host 不执行、exit≠0。单会话 4265ms vs 串行两会话 ~8.6s，**rotation 每次再省 ~4.3s**。

### 优化效果汇总（rotation 链，理论-实测结合）
改前串行链 ≈ probe(4.3) + configWrites(8.6) + verify(4.3) + promotion(4.3) + start(4.6) + commit(4.3) ≈ **30.4s**
改后 ≈ probe(4.3) + configWrites(4.3) + verify(4.3) + mergedPromoteStart(4.6) + commit(4.3) ≈ **21.8s**
**rotation 每次省 ~8.6s（~28%）**；暖路径（场景 A/B 无 rotation）config/promotion 全跳过，已处于 ~4.3s 握手地板 + presence 检测。

### 明确拒绝的优化（附理由）
- **合并已并行的 probe+inspection**：并行完美重叠（证据上），合并不省时间反而失去错误隔离。
- **commit 与 start 合并**：commit 是两阶段提交语义（先验证 control/presence 再激活），合并破坏正确性。
- **ControlMaster**：Windows 上实测不可用（两种 ssh 发行版均失败）。
- **收编孤儿 tunnel 进程**（跨 Electron 重启复用）：反向转发绑定旧进程的随机 bridge 端口，重启后端口失效；改为稳定端口有安全面变化。超出"安全优化"范围，仅记录为未来方向。

## 5. 原始测量数据

| 数据集 | n | p50 | p95 | max | 备注 |
|---|---|---|---|---|---|
| 并行 probe+inspection 墙钟 | 8 | 4208ms | 4400.5ms | 4425ms | 生产命令形状，只读，真机 |
| 串行 probe→inspection 总时长 | 4 | 8218.5ms | 8638.7ms | 8699ms | 对照组 |
| ssh true 全连接 | 8 | ~4343ms | — | — | network-baseline.json |
| 生产 probe 形状 | 5 | ~4471ms | — | — | 同上 |
| 生产 inspection 形状 | 5 | ~4294ms | — | — | 同上 |
| 3 并行 SSH 墙钟 | 3 | — | — | 4043ms | 单连接对照 4039ms，完美重叠 |
| stdin 安装单会话验证 | 1 | 4513ms | — | — | 验证性测量，非统计样本 |
| 合并提升+启动验证 | 1 | 4265ms | — | — | 同上 |

**样本量不足声明**：stdin 安装与合并提升的"验证测量" n=1（目的是正确性验证而非统计分布）；串行对照 n=4 受时间预算限制（每样本 ~8.5s）。热切换 baseline-rtt*/optimized-rtt* JSON（12-20 留存）n=3-5 且**早于本次口径校准**，仅供趋势参考，权威数据须待主 agent 调度的新版 harness 全量运行。场景 A-F 的真实 trace 样本（n per scenario）当前为 0 —— 需要重打包（见下）+ 真实运行产生。

## 6. 测试命令与结果

```
cd paradev-build/apps/desktop
bun test src/main/lib/remote-ide-connector.test.ts src/main/lib/remote-connection-state.test.ts src/main/lib/remote-ide-runtime.test.ts
  → 71 pass / 0 fail / 321 expect() calls [2.17s]
bun test src/renderer/lib/workspace-switch-perf/workspaceSwitchPerf.test.ts
  → 2 pass / 0 fail / 13 expect() calls [905ms]
bun run typecheck → exit 0（tsc --noEmit 干净，biome 修复后复验）
bunx @biomejs/biome@2.4.2 check 上述 4 个生产/测试文件 → 无错误无警告
node --check tools/level4-desktop/rc-packaged-e2e.mjs → SYNTAX OK
node tools/perf-switch/verify-promotion-merge.mjs → 11/11 checks passed
node tools/perf-switch/verify-stdin-install.mjs → PASS（内容/mode/清理）
node tools/perf-switch/warm-path-live.mjs → 数据落盘 warm-path-live.json
node tools/perf-switch/analyze-connect-traces.mjs --dir … → 分类/聚合/瀑布渲染正确（含合并形态）
```

## 7. 修改/新建文件

**生产代码**：
- `paradev-build/apps/desktop/src/main/lib/remote-ide-connector.ts` — tracer 接线、stdin 单会话安装、提升合并、JSONL 持久化
- `paradev-build/apps/desktop/src/main/lib/remote-connection-state.ts` — RemoteConnectTracer 类
- 对应两个 .test.ts — 新增 tracer/stdin-install/promotion-merge 测试（合计 71 通过）
- 附带清理：移除只写不读的私有死状态 isloConfigCleared（行为中立），biome check 4 文件全干净

**测量/工具**：
- `tools/level4-desktop/rc-packaged-e2e.mjs` — 仅 perf 采样段：口径重写 + collectConnectTraces（additive）
- `tools/perf-switch/`：`network-baseline.mjs/.json`、`verify-stdin-install.mjs`、`warm-path-live.mjs/.json`、`verify-promotion-merge.mjs`、`analyze-connect-traces.mjs`

## 8. 未执行场景 + 原因

1. **全量 rc-packaged-e2e 端到端运行** —— 按任务分工由主 agent 调度；且**当前 rc 打包构建（2026-12-20T06:37Z）不含本次插桩**（已用 asar 内容扫描证实 `remote-connect-traces`/`bootstrapProbeSsh` 字样 absent），必须先重打包再运行才能产出 connectTraces 数据。harness 对旧构建兼容（标记 absent，不失败）。
2. **场景 A-F 真实 trace 采样** —— 框架/分类器/瀑布工具就绪并用合成 trace 验证，但真实样本需要上条的重打包运行。Scenario D/E/F（首装/升级/host 重建）涉及远程生产环境变更，明确要求保留给主 agent。
3. **17.5s 冷启动全链归因的完整闭环** —— connector 段地板已量化（暖 ~4.3s+presence），剩余 ~10s+ 在 Electron 启动/controld/auth 恢复/renderer 初始化/cloud API/workspace 恢复链；插桩（processUptimeMsAtStart + 各 stage + harness 外部里程碑）已就位，数据待新版 e2e 运行产出。
4. **直连对照基线** —— 该主机只能经 boxd russh 网关到达，不存在直连路径，无法测量；已用逐跳时间戳分析替代归因（RTT 340ms 全部消耗在网关后端链路）。
