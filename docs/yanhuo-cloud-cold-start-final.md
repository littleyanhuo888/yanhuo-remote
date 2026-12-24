# Yanhuo Remote Release-C 云端冷启动与切换性能最终报告

日期：2026-12-23（UTC；本地时间 2026-12-23 凌晨）  
最终候选包：`paradev-build/apps/desktop/.cache/yanhuo-electron-rc-c3-20261222/`  
权威端到端运行：`docs/rc-c-final-evidence/c3-final-r2/`  
结构化数据：`docs/yanhuo-cloud-cold-start-final.json`

## 1. 结论

- **热切换 P50 目标达成**：双向各 10 次；本地→云端文件树 P50 **430ms**、首次可交互 P50 **764ms**；云端→本地文件树 P50 **330ms**、首次可交互 P50 **640ms**；跨机器数据泄漏 **0**。目标分别为 ≤1000ms / ≤2000ms。
- **快速连切通过**：本地→云端→本地→云端快速点击，`routeLeaks=0`、收敛阶段 `transientLeakCount=0`、最终正确状态稳定；最终文件树收敛 634.2ms。
- **尾延迟如实披露**：本地→云端 actionable P95 为 **2299ms**，首轮样本 **3496ms**；该样本没有被删除。P50 达标不代表所有切换都在 2 秒内。
- **暖重连/冷启动 ≤5 秒目标未达成，不能虚报**：C3 场景 A connector 两次 connected 分别为 **8188ms / 5213ms**；第二次接近目标但仍超过 5 秒。Electron 重启后显式首次文件访问上界 **18463ms**。
- **D/E 样本已补齐到 n=5**：D 首次部署 total P50 **40.54s**；E 升级部署 total P50 **29.81s**。正式 `/home/boxd/.yanhuo-ide` 快照前后一致，`formalUnchanged=true`。
- **1200ms 泄漏观察窗口没有计入交互延迟**：交互测量与泄漏观察并行；也没有从结果中人为减去固定等待。

## 2. 测量口径修正

旧口径把固定 1200ms 泄漏观察窗口串行计入 actionable，系统性高估用户延迟。本轮最终口径：

1. 菜单点击时刻作为唯一起点。
2. route、文件树、内容可见、编辑器可交互分别独立计时。
3. 泄漏观察与交互测量并行，不再占用用户延迟。
4. 终端/Agent 可用性单独计时；不存在时记录 `null` 和原因，不当作 0ms。
5. 原始样本全部保留；热切换/网络基线分位数使用 type-7 线性插值。D/E n=5 隔离部署样本的实现使用 nearest-rank ceiling，因此 n=5 时 P95 等于 max；该方向偏保守，不粉饰尾部。
6. 不从结果中减去 1200ms，不放宽泄漏断言。

## 3. C3 热切换最终结果

| 方向 | 样本 | fileTree P50 | fileTree P95 | actionable P50 | actionable P95 | actionable max | 泄漏 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 本地 → 云端 | 10 | **430ms** | 500ms | **764ms** | 2299ms | 3496ms | 0 |
| 云端 → 本地 | 10 | **330ms** | 390ms | **640ms** | 753ms | 785ms | 0 |

原始 actionable 样本：

- 本地→云端：3496, 809, 714, 836, 764, 724, 811, 709, 763, 725 ms
- 云端→本地：785, 714, 680, 668, 672, 595, 551, 579, 569, 612 ms

快速交替切换：4 次环境点击，`routeLeaks=0`、`convergenceLeaks=0`、`postCorrectWrong=0`、`postCorrectEmpty=0`、`correctFinalStable=true`。

## 4. 优化前后数据如何解读

| 口径 | 本地→云端 tree/actionable P50 | 云端→本地 tree/actionable P50 | 说明 |
| --- | ---: | ---: | --- |
| B3 final-002 | 277ms / 1598ms | 196ms / 1499ms | actionable 仍受串行 1200ms 观察窗污染，不能直接与修正口径比较 |
| C2 final-inputguard-r2 | 989ms / 1716ms | 898ms / 1685ms | 修正口径后首次完整 C2 数据 |
| **C3 final-r2（权威）** | **430ms / 764ms** | **330ms / 640ms** | 同一修正口径；候选包实测 |

诚实解释：C2→C3 的唯一产品 delta 是 builtin ACP 中文修复，不是性能优化。因此 C3 相对 C2 的改善主要反映网络/机器状态与同等测量条件下的波动，不能全部归功为产品优化。能确定的是：测量污染已经消除，C3 当前真实 P50 达标，且 20 个热切换样本无跨机泄漏。

## 5. 网络与 SSH 地板

对 `yanhuo001.boxd` 的只读基线：

| 指标 | 实测 |
| --- | ---: |
| 有效端到端 RTT | ≈340ms（二次归因；来自 `ssh -v` 逐跳时间戳分析，非本次 n=8 基线的直接 RTT 样本） |
| 全新 `ssh true` 成本 P50 | ≈4343ms |
| `ssh echo hello` roundtrip P50 | ≈4388ms |
| 生产 probe 形状 P50 | ≈4471ms |
| 生产 inspection 形状 P50 | ≈4294ms |
| probe+inspection 并行墙钟 P50 | 4208ms |
| probe→inspection 串行对照 P50 | 8218.5ms |

测量窗口说明：前五个 SSH 单连接指标来自 `docs/rc-c-final-evidence/coldstart-isolated/network-baseline.json`（2026-12-22T05:55Z，n=8 或 n=5）。并行/串行对照来自 `tools/perf-switch/warm-path-live.json`（2026-12-22T06:23Z，parallel n=8、serial n=4，runtimeAlreadyVerified 的暖缓存形状），不是 C3 最终 n=5 部署样本本身。

结论：并行化已接近该测量窗口下单条全新 SSH 连接的地板；继续优化的关键是减少必须串行等待的 SSH 会话或改变通道形态。Windows 上 ControlMaster 在实测的 MSYS2 与 Win32 OpenSSH 环境不可用，因此不能依赖 SSH mux。

## 6. 已实施优化与效果

| 优化 | 改前 | 改后 | 安全边界 |
| --- | --- | --- | --- |
| 配置文件 stdin 单会话安装 | SCP 上传 SSH + 安装 SSH，约 8.6s/文件 | 单 SSH stdin 写入 + 字节数校验 + chmod 600 + 原子 mv，约 4.3s/文件 | 原子替换、权限、失败语义保留 |
| host.env 提升 + host-service 启动合并 | 两个串行 SSH，约 8.6s | 同一 SSH `&&` 链，marker 区分提升/启动失败，约 4.3-4.6s | 提升失败不启动，两阶段 commit 保留 |
| probe/inspection 并行 | 串行约 8.2s | 并行约 4.2s | 探测仍隔离，不跳过版本/权限校验 |
| bridge/tunnel/endpoint 前置并行 | tunnel 在 probe 后串行启动 | tunnel handshake 与 probe 窗口重叠 | 失败仍放弃旧 tunnel，不抢先切换 |

这些优化改善了 connector 结构与热路径；但它们没有把冷启动总耗时降到 5 秒以下，原因见下节。

## 7. C3 真实 connector 瀑布

C3 候选包包含生产 `RemoteConnectTracer`。权威端到端运行捕获两条场景 A trace（Electron 启动/重启，远端 Host 已运行）：

| trace | outcome | total | SSH sessions | 关键阶段 |
| --- | --- | ---: | ---: | --- |
| 2026-12-22T16:03:55.868Z | connected | **8188ms** | 3 | bootstrapProbeSsh 4837ms，runtimeInspectionSsh 4847ms，tunnelSpawnSshHandshake 1525ms，hostRegistrationCloud 3321ms，existingHostPresenceWait 8ms |
| 2026-12-22T16:09:17.227Z | connected | **5213ms** | 3 | bootstrapProbeSsh 4749ms，runtimeInspectionSsh 4523ms，tunnelSpawnSshHandshake 1530ms，hostRegistrationCloud 19ms，existingHostPresenceWait 420ms |

解释注意：

- 这些阶段大量并行，不能把 duration 简单相加。
- `runtimePackagePrepare` 的 tracer end 位于 probe 之后的 reconcile 点，因此它的时长会跟随 probe 窗口；不能把它误读为本地 tar 打包真的花费 4.8s。
- 真正稳定的地板是单个全新 SSH probe 约 4.3-4.8s。第二次 trace 的 `hostRegistrationCloud` 已降到 18.9ms，但总时长仍为 5213ms，差 213ms 未达到 5s 目标。

## 8. 场景 B/C/F 覆盖

- **A（Electron 重启，远端 Host 已运行）**：有 C3 生产 trace，n=2。
- **B（离线后的 backoff 重连）**：功能验收已通过——离线严格拒绝、无本地回退、恢复后原会话/Host PID/Bot 绑定保持；但本轮没有捕获完整独立 backoff 重连 waterfall，因此**不声称 B 性能达标**。
- **C（SSH 连接不存在但 Runtime 已部署）**：本轮 A 已覆盖 runtime-present + tunnel/SSH 建立的主要路径；未单独制造额外 C 样本，不夸大覆盖。
- **F（双向均已连接的热切换）**：10+10 与快速连切均实测通过。

## 9. D/E 隔离部署 C3 最终采样（n=5）

隔离环境：`/home/boxd/.yanhuo-rc-coldstart/home`（嵌套用户态 sshd）。  
正式环境 `/home/boxd/.yanhuo-ide` 只读快照前后一致：`formalUnchanged=true`。  
runtime tar：C3 hash `a38b60bf9534…`，8,072,704 bytes，证据副本已归档。

测量边界：D/E 只测量 production-shaped SSH probe/inspection、SCP runtime upload、远端 install/host-service start；不包含完整 Electron renderer、controld relay registration、反向 tunnel、项目/工作区创建或首次文件打开。因此它们是 runtime 部署成本，不是完整用户冷启动总时长。E 的“升级”使用带 whitespace sentinel 的 synthetic payload 触发重装路径（`syntheticUpgradePayload=true`），不是一次真实版本号升级。

### D：首次部署 Runtime

D/E 摘要分位数为 nearest-rank ceiling；n=5 时 P95=max，属保守口径。

| 阶段 | n | P50 | P95 | max |
| --- | ---: | ---: | ---: | ---: |
| total | 5 | **40.54s** | 46.83s | 46.83s |
| probe/inspection 并行 | 5 | 4.83s | 5.09s | 5.09s |
| runtime 上传 | 5 | 11.30s | 12.40s | 12.40s |
| runtime install | 5 | 13.97s | 19.13s | 19.13s |
| host.env 写入 | 5 | 4.48s | 5.13s | 5.13s |
| host-service 启动 | 5 | 5.65s | 5.96s | 5.96s |

D 原始 total：46.83, 39.96, 40.54, 40.75, 38.31 s

### E：Runtime 升级部署

| 阶段 | n | P50 | P95 | max |
| --- | ---: | ---: | ---: | ---: |
| total | 5 | **29.81s** | 31.46s | 31.46s |
| probe/inspection 并行 | 5 | 4.89s | 5.66s | 5.66s |
| runtime 上传 | 5 | 10.64s | 11.16s | 11.16s |
| runtime install | 5 | 4.30s | 4.41s | 4.41s |
| host.env 写入 | 5 | 4.28s | 4.81s | 4.81s |
| host-service 启动 | 5 | 5.25s | 5.94s | 5.94s |

E 原始 total：28.95, 28.33, 29.81, 30.08, 31.46 s

D 比 E 慢的主要原因是首次 `npm install --omit=dev`；E 复用 node_modules，install P50 从 **13.97s** 降到 **4.30s**。C2 参考轮 D/E P50 为 53.12s/40.00s（n=3），本轮 C3 为 40.54s/29.81s（n=5）；由于 C2→C3 没有性能产品 delta，这一差异应解释为测量窗口/网络条件变化与当前真实成本，而不是宣称发布了新的部署提速。

## 10. 首次文件树 hydration 的剩余问题

C3 最终端到端中，Electron 重启后进入云端 workspace 并显式打开文件视图/文件树正确的 harness 上界为 **18.46s**。这不是单纯 connector 建连时间；connector 第二次 connected 为 5.21s。主要剩余在 renderer/workspace-client 首次 workspace hydrate、pane restore、文件树订阅/加载链。

本轮没有粉饰该数字，也没有把它算作 5 秒目标达成。当前生产插桩覆盖 connector，但尚未覆盖 renderer/workspace-client 内部；因此只能定位到“connector 之后的首次文件树 hydration”，不能诚实拆成更细的因果链。这是后续性能迭代的首要缺口。

## 11. 后续优化优先级

1. 给 renderer/workspace-client 首次文件树 hydration 增加生产分阶段 trace，定位 18.46s 上界中的真实串行链。
2. 在正确性不变前提下预取/并行化 workspace 文件树、Git 状态和编辑器恢复；禁止用陈旧文件制造“秒开”假象。
3. 减少仍串行等待的 SSH 会话，或研究可控长连接通道；必须先证明安全语义不退化。
4. runtime 上传考虑增量包/内容去重；D/E 每次约 10-12s 上传仍是固定成本。
5. 补齐场景 B/C 的独立性能 waterfall；本轮只声称功能恢复，不声称性能达标。

## 12. 原始证据

- 最终端到端报告：`docs/rc-c-final-evidence/c3-final-r2/rc-final-e2e-report.json`
- C3 D/E 原始样本：`docs/rc-c-final-evidence/coldstart-isolated/coldstart-c3-n5-final.json`
- C3 D/E 执行日志：`docs/rc-c-final-evidence/coldstart-isolated/coldstart-c3-n5-runner.log`
- C3 runtime tar 证据副本：`docs/rc-c-final-evidence/coldstart-isolated/yanhuo-remote-host-a38b60bf9534990a04de36a493bb88090445f4b0aee966fe56ba358909fa3161.tgz`
- connect trace：嵌入 `rc-final-e2e-report.json` 的 `steps.packagedRealLinuxPerf.connectTraces`
- 子任务完整技术报告：`tools/perf-switch/COLDSTART-REPORT.md`
- 结构化最终数据：`docs/yanhuo-cloud-cold-start-final.json`
