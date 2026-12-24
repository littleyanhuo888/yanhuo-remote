# Yanhuo Remote Release-D 性能报告

生成时间：2026-12-24（本地）  
结构化数据：`docs/yanhuo-release-d-performance.json`  
权威 Linux 运行：`docs/rc-d-final-evidence/run-d1-20261223/linux-e2e/rc-final-e2e-report.json`（runId `d2-final-linux-r2`）

---

## 1. 总结

- **热切换达标**：本地↔云端双向各 10 次真实 packaged Electron 切换；fileTree P50 与 actionable P50 均满足目标，跨机器泄漏 0。
- **冷启动未达 5 秒优化目标**：Electron 重启后显式首次云端文件访问 **18114.7ms**。这不是网络 single number 能解释的；renderer hydration 中 `workspaceRowToHostTarget` 单独占 **11287.3ms**。
- **首次部署/升级仍较慢**：Release-D 隔离首次 runtime 部署 P50 **41.55s**，升级部署 P50 **31.58s**。该指标不包含完整 Electron renderer/project restore/file open，因此不是完整用户冷启动，但解释了首次使用云端机器的主要成本。
- **主进程阻塞修复有实测收益**：代表性 runtime packaging workload 的 event-loop max delay 中位数从 **2745.172ms** 降到 **31.277ms**；该测量是 plain Node 工作负载对照，不是 packaged Electron main IPC 测量。

## 2. 热切换（n=10/方向，type-7 分位数）

| 方向 | fileTree P50 | actionable P50 | actionable P95 | actionable max | 泄漏 |
|---|---:|---:|---:|---:|---:|
| 本地 → 云端 | **372ms** | **681ms** | 2509ms | 3949ms | 0 |
| 云端 → 本地 | **270ms** | **530ms** | 620ms | 654ms | 0 |

目标：fileTree P50 ≤1000ms、actionable P50 ≤2000ms、泄漏 0。**全部达成。**

重要披露：

1. 本地→云端首轮 actionable max 为 **3949ms**，没有被删除或平均掉；P50 达标不代表每次都在 2 秒内。
2. actionable 实证的是**编辑器可交互**。terminal 探针在全部 20 个热切换循环中均为 null（探针窗口内无 terminal surface restored）；agent 探针在 C→L 全部 10 个循环中也为 null。缺失值没有被当作 0ms，因此本报告不能宣称“全部面板恢复达标”。
3. 1200ms 泄漏观察窗与交互测量并行，不再计入用户交互延迟。

## 3. Electron 重启后的云端冷启动

权威值：**explicitFileAccessMs = 18114.7ms**，最终 file tree 正确、跨机器泄漏 0。

renderer hydration trace：

| 阶段 | 距点击时间 |
|---|---:|
| workspaceRowReady | 14.5ms |
| hostTargetReady | 11301.8ms |
| liveHostConfirmed | 13207.0ms |
| hostServiceQueryReady | 15743.3ms |
| chatReady | 15900.5ms |
| gitReady | 17335.3ms |
| fileTreeReady | 17931.4ms |

阶段差分：

| 阶段 | 耗时 |
|---|---:|
| workspaceRow → hostTarget | **11287.3ms** |
| hostTarget → liveHostConfirmed | 1905.2ms |
| liveHost → hostServiceQuery | 2536.3ms |
| hostServiceQuery → fileTree | 2188.1ms |
| fileTree → gitReady | **-596.1ms** |

解释：

- 最大瓶颈是 renderer/host target 建立前的 **11.29s** 等待，而不是 file-tree 本身的最后 2.19s。
- `fileTreeToGitReady=-596.1ms` 是顺序异常：gitReady 时间戳早于 fileTreeReady。报告保留负值，说明二者不是严格串行阶段；不得把各阶段误读为简单 waterfall。
- 该测量包含真实 SSH/control-plane/remote host 状态，不是实验室 localhost。

## 4. 生产 connector trace（scenario A，热路径/复用 runtime）

两次真实 packaged Electron production `RemoteConnectTracer`：

| attempt | total | runtimePackagePrepare | bootstrapProbeSsh | tunnel handshake | hostRegistrationCloud | runtimeInspectionSsh |
|---|---:|---:|---:|---:|---:|---:|
| 1 | 11004.63ms | 6105.78ms | 6068.31ms | 1918.54ms | 4911.55ms | 4873.62ms |
| 2 | 8813.68ms | 5823.81ms | 5820.60ms | 1532.25ms | 2971.00ms | 5899.26ms |

`runtimePackagePrepare`、probe、relay endpoint resolve 大部分并行；串行相加不能解释总耗时。runtime release present、host service reuse candidate、reused host env 均为 true。

## 5. 网络/SSH 地板测量

`tools/perf-switch/warm-path-live.json` 对 `yanhuo001.boxd` 复制生产 probe+inspection 命令形状（read-only，runtime hash 先远端读取）：

| 口径 | P50 | P95 | max |
|---|---:|---:|---:|
| parallel wall | **4285.5ms** | 4376.7ms | 4383ms |
| parallel probe | 4234.5ms | 4359.75ms | 4365ms |
| parallel inspection | 4194ms | 4340.9ms | 4357ms |
| serial probe+inspection total | **8405ms** | 15904.5ms | 17175ms |

并行节省约 **4119.5ms**。一次 serial inspection 出现 **13026ms** 长尾。结论：probe/inspection 已接近当前网络窗口下“全新 SSH 连接”的地板；这不是跨网络环境的普遍理论地板，也不包含 tunnel handshake、relay/presence 或 renderer hydration。

## 6. 首次部署与升级部署（Release-D runtime，n=5）

证据：`docs/rc-d-final-evidence/run-d1-20261223/coldstart-isolated-d-final.json` / `.console.log`。  
runtime：`5b2264fc699253559d4c2c3f48247d37ae04081dd151720680b31e3115780724`，8,073,082 bytes。  
隔离保障：nested sshd/HOME，`formalUnchanged=true`，errors=[]，infrastructureEvents=[]。

### D：首次 runtime 部署

| 指标 | P50 | P95/max |
|---|---:|---:|
| total | **41546.6ms** | 46691.8ms |
| parallel probe+inspection | 6076.0ms | 6799.8ms |
| upload | 11473.7ms | 12149.4ms |
| install | 13771.5ms | 18452.0ms |
| host env write | 4287.3ms | 4546.0ms |
| host start | 5578.2ms | 5710.8ms |

### E：升级 runtime 部署

| 指标 | P50 | P95/max |
|---|---:|---:|
| total | **31578.4ms** | 31935.0ms |
| parallel probe+inspection | 6055.3ms | 6224.9ms |
| upload | 11283.0ms | 11334.8ms |
| install | 4504.3ms | 4816.9ms |
| host env write | 4222.3ms | 4315.6ms |
| host start | 5424.4ms | 5618.7ms |

限制：D/E 只覆盖 production-shaped SSH probe/inspection、SCP 上传、`install-host.sh`、host.env 写入与 host start；**不包含**完整 Electron renderer、controld relay registration、reverse SSH tunnel、项目/workspace 恢复或首次文件打开。E 使用带 whitespace-only sentinel 的 synthetic payload 来强制新 hash。

补充：首次真实 Release-D 部署/升级 yanhuo001 的 production trace（e2e attempt 1）总耗时 **37767.83ms**，其中 upload 11469.5ms、install 4024.39ms、host start 6172.79ms、commit 5277.89ms。这是单样本生产事实，不是 n=5 基准。

## 7. 主进程阻塞修复收益

代表性 runtime packaging workload（plain Node 对照）：

| 实现 | event-loop max delay 中位数 | 范围 | timer-lateness max 中位数 |
|---|---:|---:|---:|
| legacy sync implementation | **2745.172ms** | 2510.291–3286.237ms | 2743.269ms |
| converted async implementation | **31.277ms** | 29.000–39.453ms | 30.259ms |

reverse-order control 仍为 legacy **2533.360ms** vs converted **42.500ms**；两种实现产出的 runtime hash 完全相同：`afb278067f64b0ea9e67289e6f784127c364608af7b8d8f7812a61177acd2db3`。

限制：这不是 packaged Electron main 的 IPC/Chromium 负载测量，不能用来宣称所有 Electron UI 卡顿消失；它证明的是本轮改造的 runtime packaging 工作负载不再制造秒级 JS/libuv event-loop 阻塞。

## 8. 结论与剩余瓶颈

1. 热切换目标已达成，泄漏为 0。
2. 冷启动 5 秒目标未达成；首要剩余瓶颈是 renderer/host target 建立链的 11.29s，其次才是 probe/inspection/SSH 地板。
3. 首次部署/升级仍以上传、安装、host start 为主；当前并行化已带来实质节省，但不能把 30–40 秒部署成本宣传成 5 秒级体验。
4. terminal/agent 面板恢复探针为 null 的事实必须在发布材料中保留；editor actionable 达标不等于所有面板都在同一窗口内恢复。
