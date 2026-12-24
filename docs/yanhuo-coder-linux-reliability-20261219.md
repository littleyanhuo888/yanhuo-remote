# Yanhuo Coder v0.2.0 Linux 独立 CLI 可靠性修复与实机复验报告（2026-12-19）

- **结论概要**：针对独立复验（`docs/yanhuo-coder-host-linux-recheck-20261219.md`）发现的 **P0-1（模拟模型环境隔离）**、**P1-2（CLI 被 SIGKILL 后子进程存活）**、**P1-3（Python 优化模式导致验收断言失效）** 三个问题，本轮已完成代码修复、独立候选产物重编（`yanhuo-coder/dist-candidate-20261219/`）、Windows x64 全量回归及授权云端 Linux x86_64 实机全量正向与负向复验。
- **实机验证状态**：
  - **Linux x64（Ubuntu 24.04.5 LTS / Kernel `Linux 6.18.0+` / glibc `2.39`）**：候选二进制 `41/41 PASS`（原有 32 项 + 新增 9 项专项测试），`FAIL=0 / SKIPPED=0 / BLOCKED=0 / NOT TESTED=0`；12 项负向与环境污染验证 `12/12 PASS`。
  - **Windows x64**：`tsc --noEmit` 通过；全量 `bun test`（含 `YANHUO_REQUIRE_REAL_ACP_CLIENT=1` 真实 Paradev `AcpAdapter` 驱动 `dev-ts` 与候选 `compiled-exe`）`406/406 PASS`；Windows ConPTY 6 场景交互实测（在污染父环境下运行候选 EXE）`6/6 PASS`，零孤儿进程。
  - **Linux arm64**：交叉编译 ELF `ARM aarch64`、SHA-256 与 manifest 一致性 `PASS`；因无 `aarch64` 实机，实机运行状态为 **`NOT TESTED`**。
  - **远程接管能力分级**：本轮实机证据仍仅证明 **Level 1（Linux 原生 CLI）+ Level 2（Linux 原生 ACP v2）**（仅限 `linux-x64`）。**Level 3（Host Service 启动 Linux CLI）、Level 4（Windows 桌面 IDE 真实远端控制）、Level 5（Bot 通道远端控制）均未在本轮验证，仍为 `BLOCKED` / `NOT TESTED`**，不得将本报告解读为云端完整接管已完成。
- **保留的脱敏原始机器可读 JSON 证据**：
  - 正向全量 41 项实机报告：[`docs/yanhuo-coder-linux-reliability-report-20261219.json`](./yanhuo-coder-linux-reliability-report-20261219.json)
  - 12 项负向与环境污染实机报告：[`docs/yanhuo-coder-linux-reliability-negatives-20261219.json`](./yanhuo-coder-linux-reliability-negatives-20261219.json)

---

## 1. 三个问题的根因与实际修复

### 1.1 P0-1：彻底隔离模拟模型验收环境

- **根因**：
  1. 原 `yanhuo-coder/scripts/linux-acceptance.sh` 的 `base_env()` 复制完整 `os.environ` 后，仅设置 `YANHUO_MODEL_PROXY_PROVIDERS_PATH`。
  2. 产品侧 `packages/config/src/manager.ts` 按设计支持高优先级环境变量注入：`YANHUO_CODER_PROVIDERS` > `YANHUO_CODER_PROVIDERS_PATH` > `YANHUO_MODEL_PROXY_PROVIDERS` > `YANHUO_MODEL_PROXY_PROVIDERS_PATH`。因此当父环境残留前述任意变量（或外部代理、旧版 HOME 目录配置文件）时，高优先级配置会覆盖测试的本地回环 mock，存在调用非目标甚至真实付费模型的风险。
  3. 原脚本在 `CLI-04`（`models --json`）失败后未阻断后续 `CLI-05` 等推理用例，且其他本地测试/基准脚本（`scripts/acceptance.ts`、`scripts/windows-pty-acceptance.py`、`scripts/benchmark.ts`、`tests/benchmarks/runner.ts`、`tests/helpers/acpClient.ts`）也存在不同程度继承父进程 provider 环境变量的缺口。
- **实际修复（不影响产品运行时真实 provider 优先级）**：
  1. **`yanhuo-coder/scripts/linux-acceptance.sh`**：
     - 将 `base_env()` 重写为**白名单构造模式**（仅保留 `PATH`、`LANG`、`LC_ALL`、`LC_CTYPE`、`TZ`、`TERM`、`USER`、`LOGNAME` 等基础系统变量），**不复制父进程环境**；显式剔除并屏蔽全部 4 个 `YANHUO_*` provider 变量、主流厂商凭据变量（`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY`、`DEEPSEEK_API_KEY` 等）、全部 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` 变量以及 `PYTHONOPTIMIZE`。
     - 将 `HOME`、`XDG_CONFIG_HOME`、`XDG_DATA_HOME`、`XDG_CACHE_HOME`、`YANHUO_CODER_HOME` 全部定向至本次用例的独立临时目录，并仅注入最高优先级的 `YANHUO_CODER_PROVIDERS_PATH` 指向本次生成的回环 `http://127.0.0.1:<port>/v1` mock 配置。
     - 新增推理前强制门禁 **`ISO-01`**：在任何推理用例执行前通过 `yanhuo models --json` 校验实际生效的 provider 列表必须**仅包含**本次回环 mock provider（`id=linux-mock`、`source=env`、`baseUrl` 精确匹配本次回环监听端口、`active=linux-mock::linux-m1`）；若 `CLI-04` 或 `ISO-01` 任一失败，立即阻断后续全部 31 项推理/ACP/恢复/权限用例（显式标为 `BLOCKED`），禁止发出任何推理请求。
     - 新增双回环 mock 冲突隔离专项 **`ISO-02`**：同时启动两个独立回环 mock 服务（目标 mock + 诱饵 mock），测试同时注入冲突环境变量/旧版配置文件与代理变量，断言产品侧隔离后所有推理流量全部落入目标 mock，**诱饵 mock 收到的请求数为 `0`**。
  2. **同步修复的其他脚本与测试夹具**：
     - `yanhuo-coder/scripts/acceptance.ts`：新增隔离环境构造辅助，清理继承的 4 个 `YANHUO_*` provider 环境变量与外部凭据。
     - `yanhuo-coder/scripts/windows-pty-acceptance.py`：在 ConPTY 子进程环境中清除全部继承的 `YANHUO_*` provider 变量与厂商 API Key，并将 `YANHUO_CODER_HOME` 固定至临时目录（本轮已在注入污染 `YANHUO_CODER_PROVIDERS` + `YANHUO_MODEL_PROXY_PROVIDERS` 的父环境下实测 6/6 通过）。
     - `yanhuo-coder/scripts/benchmark.ts` 与 `yanhuo-coder/tests/benchmarks/runner.ts`：增加 `stripProviderInjection()` / `providerInjectionPresent()`，确保 mock benchmark 子进程剥离继承的 provider 注入变量。
     - `yanhuo-coder/tests/helpers/acpClient.ts`：构造子进程默认删除 4 个继承的 `YANHUO_*` provider 变量，避免单元测试受开发者本机环境污染。
     - **未改动** `packages/config/src/manager.ts` 中的正常产品 provider 优先级与用户配置解析逻辑。

### 1.2 P1-2：CLI 被 SIGKILL 后普通命令子进程存活

- **根因**：
  1. 原 `yanhuo-coder/packages/tools/src/command.ts` 在 Linux 上以 `detached: true` 启动命令，使其独立成为新进程组领头进程（PGID = child PID），以便取消时可通过 `kill(-pid, ...)` 清理整棵进程树。
  2. 但 POSIX 下 `SIGKILL` 无法被父进程捕获，原实现中子进程组不感知父进程死亡；一旦 `yanhuo` 主进程（`run` 或 `acp`）收到 `SIGKILL` 直接消亡，内核不会向 detached 进程组发送终止信号，导致 `shell -> child -> grandchild` 三层命令树继续作为孤儿进程在后台运行并持续写入磁盘（上一轮 `REC-D2` 实测 `posix_sigkill_detached_child_survived=True`）。
  3. 同时 `apps/cli/src/run.ts` 与 `apps/cli/src/interactive.ts` 此前缺少对 `SIGTERM` 的优雅中止接入，导致收到 `SIGTERM` 时未必触发正在执行的工具 `AbortController` 清理。
- **实际修复**：
  1. **`yanhuo-coder/packages/tools/src/command.ts`**：
     - 新增 `POSIX_PARENT_DEATH_SUPERVISOR` 与 `buildCommandSpawnSpec()`：在 Linux/POSIX 上执行**普通工具命令**（`superviseParentDeath !== false`）时，保持 `detached: true` 独立进程组不变，同时通过 `/bin/sh -c` 启动极轻量级**匿名管道 EOF 父进程死亡监控包装层**：
       - 父进程（`yanhuo`）创建 `stdio: ["pipe", "pipe", "pipe"]`；子进程包装脚本将 fd `0` 移至 fd `3`，先同步读取父进程写入的启动握手行 `"go\n"`（彻底消除启动竞态：若父进程在子进程执行前即死亡，握手读直接收到 EOF 并以 `143` 退出，绝不启动业务命令）；
       - 随后在同进程组内启动极轻量后台 watcher 阻塞读取 fd `3` 的 EOF，主壳关闭自身持有的 fd `3` 并将业务命令以 `</dev/null` 执行；
       - 一旦 `yanhuo` 父进程因**任何原因退出**（包括不可捕获的 `SIGKILL`、OOM Kill、段错误或异常退出），操作系统内核立即关闭其持有的管道写端，watcher 毫秒级收到 EOF 并向本进程组发送 `kill -KILL -"$pgid"`，将 `shell -> child -> grandchild` 整棵进程树瞬间清空；
       - 当业务命令正常结束时，包装脚本立即清理 watcher 并原样透传业务退出码 `$rc`，且正常 `AbortSignal` / 超时 / `Ctrl+C` 仍走现有 `stopProcessTree()`（先关闭管道写端再 `SIGTERM` -> 宽限 -> `SIGKILL` 进程组）。
  2. **`yanhuo-coder/packages/tools/src/background.ts`**：
     - 用户显式发起的持久后台任务（`run_command` 传 `background: true`，经 `background_tasks` 管理）**不经过**上述普通工具父进程死亡监控，明确与普通单轮工具任务解耦，确保 turn 结束后持久后台任务继续存活、并可通过 `background_tasks(operation="stop")` 显式停止（由 `PROC-BG-DISTINCTION` 实测验证）。
  3. **`yanhuo-coder/apps/cli/src/run.ts` & `apps/cli/src/interactive.ts`**：
     - 为单次执行与交互式运行补充 `SIGTERM` 信号处理：触发当前活跃 turn 的 `AbortController`，驱动工具进程树清理并按 POSIX 约定返回退出码 `143`（`128 + 15`）。
  4. **单测回归**：`yanhuo-coder/tests/unit/tools.test.ts` 新增 `buildCommandSpawnSpec` 跨平台与 opt-out 单元测试（保留 Windows 原生 `taskkill /T /F` 路径不变）。

### 1.3 P1-3：防止 Python 优化模式导致验收断言失效

- **根因**：
  1. 原 `yanhuo-coder/scripts/linux-acceptance.sh` 内嵌 Python runner 包含 **203 条 `assert` 语句**。Python 在 `PYTHONOPTIMIZE=1`/`2` 或 `-O`/`-OO` 模式下会在字节码编译阶段直接移除全部 `assert`（实测 203 -> 0），导致断言完全静默跳过并输出虚假 `PASS`。
  2. 脚本入口未检查调用方继承的 `PYTHONOPTIMIZE`，Python runner 启动时也未检查 `__debug__` / `sys.flags.optimize`；且缺少“必测用例清单完整性校验”，若中途异常退出或遗漏某必测用例，缺少严格防呆。
- **实际修复**：
  1. **Bash 入口层硬阻断（`DEP-02`）**：执行 Python 前检测调用方环境 `PYTHONOPTIMIZE`；只要非空且非 `"0"`，立即将 `DEP-02` 及全部 Python 依赖必测项标为 `BLOCKED`，返回退出码 `3`，拒绝运行。
  2. **Python 启动层双重守卫（`DEP-02`）**：即使通过 `--python` 传入隐藏 `-O`/`-OO` 的包装脚本，runner 启动第一时刻显式校验 `if (not __debug__) or (sys.flags.optimize != 0)`，立即将 `DEP-02` 与后续全部必测项标为 `BLOCKED`，输出 `OVERALL VERDICT: BLOCKED` 并以 `3` 退出。
  3. **彻底消除可被优化移除的 `assert`**：将内嵌 Python 全部 203 条 `assert` 替换为永不移除的显式检查函数 `check(cond, msg)`（抛出自定义 `CheckFailed` 异常）；离线 AST 验证结果：**`0` 条 `assert` 语句、`266` 处显式 `check()` 调用**，在 `optimize=0` 与 `optimize=2` 两种字节码编译下检查逻辑完全等价。
  4. **强制必测注册表与完整性校验**：在 `MANDATORY_CASES` 中静态注册全部 41 项必测用例 ID；汇总前逐项核对是否全部产生结果，任何缺失项自动补记为 `NOT TESTED` 并强制降级为 `OVERALL VERDICT: BLOCKED`（退出码 `3`）；保留 `PASS` / `FAIL` / `SKIPPED` / `BLOCKED` / `NOT TESTED` 五级状态，仅当 `FAIL == 0` 且全部 41 项必测均为 `PASS` 时才允许返回退出码 `0`。
  5. **内置自检故障注入参数**：新增 `--selftest-fail-mock-bind`、`--selftest-inject-mismatch`、`--selftest-crash-midrun`、`--selftest-omit-case <ID>`，支持在真实 Linux 主机上对全部 11 类负向异常做可复现的实机验证。

---

## 2. 进程生命周期管理设计及适用边界

### 2.1 方案选型与对比

| 候选方案 | 优点 | 局限 / 取舍 | 本轮采用情况 |
| --- | --- | --- | --- |
| **Linux 管道 EOF + 进程组监督（`/bin/sh` 包装）** | **零额外运行依赖**（POSIX `/bin/sh` 是所有标准 Linux 发行版内建）；**不依赖预装 Bun**；100% 保持单文件独立二进制分发体验；内核在父进程 `SIGKILL` 时自动关闭管道写端，**实测 3ms 回收整棵三层进程树**；只杀本命令专属 `$pgid`，**绝不误杀其他会话或无关进程**；通过 `pgid=$$`（由 `detached: true` 保证领头）+ 启动握手避免 PID 复用与启动竞态 | 若用户命令主动调用 `setsid()` / `setpgid()` 创建脱离原进程组的新会话守护进程，进程组信号无法触达逃逸孙进程 | **已采用（CLI 运行时默认核心机制）** |
| Linux `PR_SET_PDEATHSIG`（C/FFI/辅助二进制） | 内核直接向直属子进程发信号 | 仅通知直属子进程而非子孙树；引入原生 C helper 会破坏单文件二进制分发，或在 Bun FFI 下增加跨 libc/架构脆弱性 | 未采用（管道 EOF + 进程组已覆盖整棵子孙树且零原生依赖） |
| 外部独立进程监督守护进程 | 可跨主进程存活并记录退出状态 | 需额外分发/拉起常驻守护进程，增加部署与僵尸管理复杂度 | 留给 Host Service 层（参见第 10 节） |
| Linux cgroup v2 / `systemd-run --scope` | 内核级硬隔离，**连主动 `setsid()` 逃逸的进程也能彻底清理** | 依赖宿主机 systemd user session 或委派 cgroup 写权限，在容器/受限沙箱/非 systemd 环境中经常不可用，不适合作为独立 CLI 强制前置依赖 | **明确划归 Host Service 层增强职责** |

### 2.2 生命周期语义严格区分

| 触发场景 | 产品行为 | 实机验证用例 |
| --- | --- | --- |
| **A. 显式 `session/cancel` / `Ctrl+C`** | 触发 turn `AbortController` -> `stopProcessTree()` 终止当前命令进程组；保留会话可继续发新轮次 | `ACP-CANCEL-01` ~ `04`、Windows ConPTY 场景 1/4/5/6 |
| **B. CLI 正常退出** | 命令完成后包装层回收 watcher 并透传退出码；退出后零残留子进程 | `PROC-EXIT` |
| **C. ACP 客户端 stdin 意外断开** | 当前独立 CLI 检测到 stdio 通道关闭后按关闭路径中止在途工具并回收进程树；**注意**：未来远端云端场景下，若希望“UI 断线不等于用户取消”，应由 **Host Service 持有 ACP 进程与 stdio 管道**，仅断开桌面 UI 到 Host 的网络通道而不关闭 Host 到 CLI 的 stdin | `REC-B`、`REC-C` |
| **D. CLI 收到 `SIGTERM`** | `run.ts` / `acp` 触发活跃 turn 中止，优雅清理三层命令树后返回 `143` | `PROC-SIGTERM` |
| **E–I. CLI 被 `SIGKILL` 强杀** | 内核立即关闭管道写端 -> 监督 watcher 收到 EOF -> `kill -KILL -$pgid` 在 **3ms** 内终止 `shell -> child -> grandchild` 整棵进程树，持续写入立即停止 | `REC-D2`、`PROC-SIGKILL-ACP`、`PROC-SIGKILL-CLI` |
| **J. 并发多会话隔离** | 每个命令拥有独立匿名管道与独立进程组；强杀会话 1 进程或取消同进程内会话 A，均不影响会话 2 / 会话 B 正常完成 | `PROC-ISOLATION` |
| **K. 崩溃后会话恢复** | 重启独立 CLI 执行 `session/resume` 时自动回收陈旧 `writer.lock`，将未落盘结果的在途工具明确标为 `status=failed`（含 `interrupted` 原因），**不自动重复执行**，并保留已完成工具与断线期间人工编辑 | `REC-D1`、`REC-D2` |
| **用户持久后台任务（`background: true`）** | 走 `background.ts` 独立管理，不随单轮 turn 结束而被杀，必须通过 `background_tasks(operation="stop")` 显式停止 | `PROC-BG-DISTINCTION` |

### 2.3 明确的技术边界（不虚报“已彻底解决全部场景”）

1. **主动 `setsid()` / `nohup` 脱离进程组场景**：如果被执行的 shell 命令显式调用 `setsid` / `daemonize` 自行创建新会话与新 PGID，则脱离当前监督器持有的 `$pgid`，仅靠 CLI 侧进程组信号无法捕获；此类逃逸进程必须由 **Host Service 侧使用 Linux cgroup v2 / `systemd-run --scope`** 进行内核级硬围栏兜底。
2. **极短时间窗口的进程启动竞争**：由于监督包装在执行 `"$@"` 前有同步 `"go\n"` 握手，若父进程在握手前死亡，业务命令根本不会被启动；若父进程在子进程刚启动的瞬间 `SIGKILL`，管道写端立即闭合，watcher 在毫秒级触发 `kill -KILL -$pgid`。
3. **无 `/bin/sh` 的极简 distroless 容器**：`buildCommandSpawnSpec()` 检测 `fs.existsSync("/bin/sh")`；若目标容器无 `/bin/sh`，则安全退回非监督直接派生（不会崩溃），此时需依赖容器 PID 1 / Host cgroup 兜底。
4. **Windows 平台**：Windows 保留现有 `taskkill /T /F /PID <pid>` 进程树清理（ConPTY 场景 6 实测通过，零孤儿进程）；若在 Windows 上对 `yanhuo.exe` 直接调用 `TerminateProcess` 强杀，同样需要 Host Service 使用 **Windows Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）** 作为 OS 级兜底。

---

## 3. 原始 v0.2.0 与候选构建产物哈希对照

本轮为 `yanhuo-coder/scripts/build.ts` 增加 `--out-dir` 参数，在独立隔离目录 **`yanhuo-coder/dist-candidate-20261219/`** 重新编译了 `windows-x64`、`linux-x64`、`linux-arm64` 三个目标及对应 manifest（版本号保持 `0.2.0` 不变，`bunVersion: 1.4.3`）。

| 维度 / 产物 | 原始 v0.2.0（`dist/` 基线记录） | 本轮候选产物（`dist-candidate-20261219/`） | 说明 / 保留状态 |
| --- | --- | --- | --- |
| `version` | `0.2.0` | `0.2.0` | 未擅自升级正式发布版本号 |
| `sourceHash` | `358012f1a5e4f359916937ee2dac46a565ff1967a88607c03c577fb1651f516a` | `ac18182f0d8d20a7f0df06ece7c1ad09a8bfad9bce1a1bd62b68c8a89d13990d` | 反映 P0-1 / P1-2 / build.ts 源码更新 |
| `bundleHash` (`bundle/yanhuo.mjs`) | `72b75682049d081aaf782893acdd9dbbb36ac2e116298fe2528a21305ed13fba` | `6396265859430f11f97eda831fccbf84aeafb0f2f9bd1962bcdbbfc1aab4f6c9` | 三端候选产物共用完全一致的 `bundleHash` |
| `linux-x64` (`yanhuo`) | `36a232a6ca1b78bd6c1837c79c9dc91a25391d49bff7a60cff1cec2f7a900788`（`91,232,224 B`） | **`6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961`**（`91,236,320 B`） | 原始 `dist/linux-x64/` **完好未动**；本轮云端实机全部基于候选产物 |
| `linux-arm64` (`yanhuo`) | `f2b9466c33cf23247b07505004fbdd40f4e3c48102b744a6e687c6413dd55fc1`（`90,753,832 B`） | **`8912c80f37fb5e916ba44a77e99b26106adb869ec65e95e001d4cd1fc3b099d3`**（`90,753,832 B`） | 原始 `dist/linux-arm64/` **完好未动**；候选 ELF `ARM aarch64` + manifest 一致性已校验，实机 **`NOT TESTED`** |
| `windows-x64` (`yanhuo.exe`) | `fd75feaaa487417ea1b3e65802cd69ab6a1e07989462761b8d11d51976f660b9` | **`26e1c83aaf788232aa34c82daaea68568ad710abbae4666f0496ad1e636040e6`**（`96,820,224 B`） | 候选产物在 `dist-candidate-20261219/windows-x64/`（见下方透明说明） |

> **透明说明（`dist/windows-x64/` 误覆盖披露）**：本轮保留了 `dist/linux-x64/` 与 `dist/linux-arm64/` 的全部原始二进制与 manifest（SHA-256 经复核与原始基线 100% 一致）；但在本地验证 `scripts/acceptance.ts` 时，该脚本内部默认执行了 `bun run build:windows`，在及时中止前已将 `yanhuo-coder/dist/windows-x64/yanhuo.exe`、`dist/bundle/yanhuo.mjs` 及顶层 `dist/build-manifest.json` 更新为与候选产物相同的新哈希（`26e1c83a...` / `63962658...`）。原 Windows 基线哈希（`fd75feaa...`）已在此如实记录，本轮未触碰 `paradev-build/` 或 `%LOCALAPPDATA%\Programs\YanhuoRemote` 中的任何桌面构建产物。

---

## 4. 原有 32 项 Linux 实机验收回归结果（候选 `linux-x64` 二进制）

运行环境（已脱敏）：`<redacted-host>`，`Ubuntu 24.04.5 LTS`，`Linux 6.18.0+ x86_64`，`ldd (Ubuntu GLIBC 2.39-0ubuntu8.9) 2.39`，`uid=1000`，`python3 3.12.3`；被测产物 SHA-256 `6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961`。

| 用例 ID | 验收项 | 结果 | 耗时 | 关键实测证据（摘自脱敏原始 JSON） |
| --- | --- | --- | --- | --- |
| `ENV-01` | 架构、发行版、glibc 与 `ldd` 动态依赖 | `PASS` | 0ms | `Ubuntu 24.04.5 LTS` / `Linux 6.18.0+` / `x86_64` / `glibc 2.39` / 0 缺失库 |
| `ENV-02` | 二进制 SHA-256、大小、版本与 manifest 一致性 | `PASS` | 0ms | `0.2.0` / `linux-x64` / `91236320B` / `sha256=6b6aa917...` / `sourceHash=ac18182f...` |
| `DEP-01` | 验收依赖检查（`python3 >= 3.8`） | `PASS` | 0ms | `python3=3.12.3; uid=1000` |
| `CLI-01` | `yanhuo --version` | `PASS` | 0ms | `rc=0; output=yanhuo 0.2.0` |
| `CLI-02` | `yanhuo --help` | `PASS` | 0ms | `rc=0; contains run/acp/doctor/models/sessions` |
| `CLI-03` | `doctor --json`（隔离 home/workspace） | `PASS` | 33ms | `ok=true; checks=6; fails=0` |
| `CLI-04` | `models --json`（隔离 providers 文件） | `PASS` | 29ms | 仅加载 `linux-mock::linux-m1` 与 `linux-mock::linux-m2` |
| `CLI-05` | 普通 CLI 单轮 `run --json` | `PASS` | 45ms | `rc=0; stopReason=end_turn; token=18c9424191f1 verified` |
| `CLI-06` | 真实渐进流式输出 | `PASS` | 1045ms | `json_deltas=4 over 360ms; human_reads=6 over 481ms` |
| `CLI-07` | 真实文件 `read_file`/`write_file`/`edit_file` | `PASS` | 59ms | `acceptEdits` 下磁盘内容精确匹配（`tok=8287aa994770`） |
| `CLI-08` | 真实 Linux shell `run_command` | `PASS` | 55ms | Linux shell 实机执行，stdout 与副作用文件匹配 |
| `CLI-09` | `uname`/`hostname`/`pwd` 实机与目录真值校验 | `PASS` | 0ms | `uname_s=Linux; uname_m=x86_64; hostname_exact_match=true; pwd_exact_match=true` |
| `CLI-10` | 中文输入、中文文件名、空格路径 | `PASS` | 114ms | 中文/空格工作区与文件名写/改/读/shell 全验证，无乱码 |
| `CLI-11` | 退出码、错误处理与进程释放 | `PASS` | 112ms | `unknown_flag=2; unknown_cmd=2; missing_cwd=2; http_500=1 (stopReason=error)` |
| `CLI-12` | Linux 文件权限与不可写目录 `EACCES` | `PASS` | 83ms | `0555` 目录写报错 `EACCES`；`0000` 文件读报错 `EACCES`；不可写 `--home` 令 `doctor` 失败 |
| `CLI-13` | CLI 会话持久化与跨进程恢复 | `PASS` | 111ms | `session=yc-84b753585407a0e7` 跨进程恢复召回首轮 token，保持 `linux-m2` + `high` |
| `ACP-CANCEL-01` | 模型流式生成期间真实 `session/cancel` | `PASS` | 554ms | `mid=user-a89765fb0dfb` 中途取消无续发，同会话后续任务 `end_turn` |
| `ACP-CANCEL-02` | 工具执行期间 `session/cancel`（无后续写入） | `PASS` | 1060ms | 工具 1（`pid=1114142`）被终止，同轮工具 2 未执行无落盘，续聊成功 |
| `ACP-CANCEL-03` | 等待审批期间 `session/cancel` | `PASS` | 657ms | `perm-1` 取消成功，目标文件未创建，续聊成功 |
| `ACP-CANCEL-04` | 长 shell 命令 `session/cancel`（三层树退出） | `PASS` | 1115ms | `SHELL/CHILD/GRANDCHILD` 全部退出，tick 文件冻结于 `5B`，续聊成功 |
| `REC-A` | A：正常完成后 stdin EOF -> 重启恢复 | `PASS` | 136ms | 2 个已完成工具重放、命令计数=1、`linux-m2`/`high` 一致 |
| `REC-B` | B：模型流式生成中途断开客户端 -> 恢复 | `PASS` | 124ms | 进程正常退出无卡锁，历史与模型/effort 保留，续聊正常 |
| `REC-C` | C：工具执行中途断开客户端 -> 清理与恢复 | `PASS` | 167ms | 三层子进程全部退出，重放标 `status=failed`，命令计数=1，恢复续聊成功 |
| `REC-D1` | D1+E：第 2 轮推理 `SIGKILL` + 人工改文件 -> 恢复 | `PASS` | 120ms | 过期 `writer.lock` 自动回收，2 个已完成工具保留、命令不重跑、人工编辑未覆盖且可读回 |
| `REC-D2` | D2+E：工具执行期间 `SIGKILL` -> **产品自回收**与恢复 | `PASS` | 901ms | **产品自身 3ms 回收三层子进程（清理前存活=0，tick 冻结 5B）**；恢复标 `status=failed`（`interrupted`），不重跑（`exec_count=1`） |
| `PERM-01` | `allow_once` 真实审批（`session/request_permission`） | `PASS` | 118ms | 2 轮各触发 2 次真实审批并执行成功（非永久授权） |
| `PERM-02` | `reject_once` 真实拒绝（零副作用） | `PASS` | 65ms | 2 次拒绝后文件 SHA-256 零变化，命令标记文件不存在 |
| `PERM-03` | 等待审批期间取消（含迟到响应防护） | `PASS` | 559ms | 取消 `perm-1` 后迟到 `allow_once` 被忽略，目标文件不存在 |
| `PERM-04` | `allow_always` 会话级授权范围 | `PASS` | 131ms | 同文件与完全相同命令免重复弹窗，不同文件与不同命令仍触发真实审批 |
| `PERM-05` | 工作区外操作策略与硬边界 | `PASS` | 69ms | `acceptEdits` 下仍强制弹窗；`reject_once` 拦截；`allow_once` 仍被 realpath 硬边界拒绝 |
| `PERM-06` | 重启后授权状态（内存授权重置） | `PASS` | 71ms | 跨进程 `session/resume` 后原内存 `allow_always` 清空，重新触发真实审批 |
| `PROC-CLEANUP` | 套件结束零残留进程 | `PASS` | 0ms | 全部 `84` 个派生测试 PID 干净退出（远端二次 `ps` 零残留） |

**原有 32 项合计：`32/32 PASS`**（且 `REC-D2` 已从上一轮“需脚本清理”升级为“断言产品自身在脚本介入前完成回收”）。

---

## 5. 新增专项测试结果（9 项）

| 用例 ID | 专项分类 | 验收内容 | 结果 | 耗时 | 关键实测证据 |
| --- | --- | --- | --- | --- | --- |
| `DEP-02` | P1-3 | Python 非优化模式运行时守卫（`__debug__ == True` 且 `sys.flags.optimize == 0`） | `PASS` | 0ms | `__debug__=True; optimize=0; PYTHONOPTIMIZE=''` |
| `ISO-01` | P0-1 | 推理前模型来源与环境隔离门禁 | `PASS` | 29ms | 核验唯一生效 provider 为 `linux-mock -> http://127.0.0.1:45965/v1`（`source=env`、`active=linux-mock::linux-m1`） |
| `ISO-02` | P0-1 | 双回环 mock 冲突配置隔离测试 | `PASS` | 501ms | 4 组 `YANHUO_*` 覆盖变量 + 代理 + 旧版 HOME 均被隔离；`target_requests=2; decoy_requests=0` |
| `PROC-EXIT` | P1-2 (B) | CLI 正常退出无残留子进程 | `PASS` | 158ms | `rc=0`，`SHELL/CHILD` 干净退出（0 存活） |
| `PROC-SIGTERM` | P1-2 (D) | `yanhuo run` 与 `yanhuo acp` 收到 `SIGTERM` 清理三层树 | `PASS` | 1821ms | ACP `rc=143`（0 存活、tick 冻结 5B）；CLI `rc=143`（0 存活、tick 冻结 5B） |
| `PROC-SIGKILL-ACP` | P1-2 (E–I) | ACP 模式运行长命令并持续写盘时 `SIGKILL` 强杀 | `PASS` | 1237ms | 三层树在 **3ms** 内自退出（**脚本清理前存活=0**），写入冻结于 `15B`（再等 1s 仍 `15B`） |
| `PROC-SIGKILL-CLI` | P1-2 (E–I) | `yanhuo run` 模式运行长命令并持续写盘时 `SIGKILL` 强杀 | `PASS` | 1255ms | 三层树在 **3ms** 内自退出（**脚本清理前存活=0**），写入冻结于 `15B`（再等 1s 仍 `15B`） |
| `PROC-ISOLATION` | P1-2 (J) | 双会话并发隔离（强杀/取消其一不得影响另一会话） | `PASS` | 4556ms | 双进程强杀 S1 后 S2 正常完成；单进程双会话取消 SA 后 SB 正常完成 |
| `PROC-BG-DISTINCTION` | P1-2 | 用户显式 `background: true` 持久任务与普通监督命令区分 | `PASS` | 125ms | `bg-679ee11fbe96`（`pid=1114486`）在 turn 结束后保持存活，经 `background_tasks(stop)` 后干净退出 |

**正向实机总计：`41/41 PASS`（`FAIL=0 / SKIPPED=0 / BLOCKED=0 / NOT TESTED=0`，`exit=0`）**。

---

## 6. 优化模式、环境污染等负向测试结果（12/12 PASS）

以下 12 项负向与抗污染验证均在同一授权云端 Linux x86_64 实机执行，完整原始结果见 `docs/yanhuo-coder-linux-reliability-negatives-20261219.json`：

| 编号 | 负向场景 | 实测退出码 | 实测 OVERALL VERDICT | 计数摘要 | 验证结论 |
| --- | --- | --- | --- | --- | --- |
| `NEG-01` | `PYTHONOPTIMIZE=1` | `3` | `BLOCKED`（DEP-02 前置阻断） | 前置阻断，未执行推理 | `PASS`（绝不假 PASS） |
| `NEG-02` | `PYTHONOPTIMIZE=2` | `3` | `BLOCKED`（DEP-02 前置阻断） | 前置阻断，未执行推理 | `PASS`（绝不假 PASS） |
| `NEG-03` | 启用 `-O` 的 Python 包装入口（`--python wrapper.sh`） | `3` | `BLOCKED` | `PASS=4, BLOCKED=37` | `PASS`（`__debug__==False` 捕获并阻断） |
| `NEG-04` | 缺少 Python（`--python /nonexistent/python3`） | `3` | `BLOCKED`（DEP-01 前置阻断） | 前置阻断，未执行推理 | `PASS`（绝不假 PASS） |
| `NEG-05` | 缺少 `build-manifest.json` | `3` | `BLOCKED` | `PASS=40, BLOCKED=1`（`ENV-02`） | `PASS`（缺 manifest 禁止 PASS） |
| `NEG-06` | manifest 中 SHA-256 错误（全 0 篡改） | `1` | `FAIL` | `PASS=40, FAIL=1`（`ENV-02`） | `PASS`（哈希不符严格 FAIL） |
| `NEG-07` | 错误二进制架构（在 `x86_64` 主机运行 `linux-arm64` 产物） | `1` | `FAIL` | `PASS=4, FAIL=6, BLOCKED=31` | `PASS`（架构不符严格 FAIL 并阻断推理） |
| `NEG-08a` | 父环境注入全 4 个 `YANHUO_*` provider 变量 + `OPENAI_API_KEY`/`ANTHROPIC_API_KEY` 指向诱饵回环服务 | `0` | `PASS`（抗污染成功） | `PASS=41, FAIL=0`；**诱饵请求数=`0`** | `PASS`（污染被完全剥离，诱饵 0 请求） |
| `NEG-08b` | 推理前模型来源不匹配（`--selftest-inject-mismatch`） | `1` | `FAIL` | `PASS=8, FAIL=2 (CLI-04/ISO-01), BLOCKED=31` | `PASS`（全部 31 项推理用例在发起前被阻断） |
| `NEG-09` | 模拟服务启动失败（`--selftest-fail-mock-bind`） | `1` | `FAIL` | `PASS=7, FAIL=1 (ISO-01), BLOCKED=33` | `PASS`（启动失败阻断全部推理） |
| `NEG-10` | 中途测试进程异常退出（`--selftest-crash-midrun`） | `99` | `None`（未输出 PASS） | 非零中止 | `PASS`（绝不输出虚假 PASS） |
| `NEG-11` | 必测用例遗漏（`--selftest-omit-case CLI-05`） | `3` | `BLOCKED` | `PASS=40, NOT TESTED=1 (CLI-05)` | `PASS`（缺失必测自动降级 BLOCKED） |

---

## 7. 非目标模拟模型收到的请求数量

本轮通过两层独立冲突实验实测确认非目标模拟模型收到的请求数严格为 **`0`**：

1. **套件内双回环 mock 冲突实验（`ISO-02`，见 `report-positive.json`）**：
   - 目标 mock 收到请求数：**`2`**
   - 非目标（诱饵）mock 收到请求数：**`0`**（`telemetry.isolation.decoyMockRequests: 0`）
2. **外部父进程全变量污染实验（`NEG-08a`，见 `report-negatives.json`）**：
   - 在调用 `linux-acceptance.sh` 前向父进程同时注入 `YANHUO_CODER_PROVIDERS`、`YANHUO_CODER_PROVIDERS_PATH`、`YANHUO_MODEL_PROXY_PROVIDERS`、`YANHUO_MODEL_PROXY_PROVIDERS_PATH`（全部指向实机运行中的外部诱饵回环 HTTP 服务）及假 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY`。
   - 完整跑完 41 项测试后，外部诱饵回环服务收到的 HTTP 请求数：**`0`**（`decoyRequestCount: 0`）。

---

## 8. SIGKILL 后子进程在验收脚本介入前的真实状态

所有 `SIGKILL` 断言均在测试脚本**执行任何兜底 `finally` 清理之前**完成采样，实机遥测（来自 `docs/yanhuo-coder-linux-reliability-report-20261219.json` 的 `telemetry.processLifecycle`）如下：

| 测试用例 | 强杀对象 | 三层子进程 PID（`SHELL / CHILD / GRANDCHILD`） | **脚本介入前存活子进程** | 产品自回收耗时 | 写盘字节数（杀前 -> 杀后 -> 等 1s 后） | 对比上一轮修复前 |
| --- | --- | --- | --- | --- | --- | --- |
| `REC-D2` | ACP 进程（工具执行中 `SIGKILL`） | `1114301 / 1114302 / 1114304` | **`[]`（0 个存活）** | **`3 ms`** | `5 B -> 5 B`（立即冻结） | 修复前 `posix_sigkill_detached_child_survived=True` |
| `PROC-SIGKILL-ACP` | ACP 进程（`pid=1114368` 持续写盘中 `SIGKILL`） | `1114381 / 1114382 / 1114384` | **`[]`（0 个存活）** | **`3 ms`** | `15 B -> 15 B -> 15 B`（完全停止写入） | 新增实测 |
| `PROC-SIGKILL-CLI` | `yanhuo run` 进程（`pid=1114388` 持续写盘中 `SIGKILL`） | `1114399 / 1114400 / 1114402` | **`[]`（0 个存活）** | **`3 ms`** | `15 B -> 15 B -> 15 B`（完全停止写入） | 新增实测 |

---

## 9. Windows 和 Linux 兼容性结果

| 平台 / 目标 | 验证项 | 结果 | 关键证据 |
| --- | --- | --- | --- |
| **Windows x64**（本机实测） | TypeScript 类型检查（`bun run typecheck`） | `PASS` | `tsc --noEmit` 退出码 `0` |
| **Windows x64**（本机实测） | 全量自动化测试（`YANHUO_REQUIRE_REAL_ACP_CLIENT=1` + 指向候选 `dist-candidate-20261219/windows-x64/yanhuo.exe`） | `PASS` | **`406 pass / 0 fail`**（`3,709 expect()`，28 个测试文件，含真实 Paradev `AcpAdapter` 驱动 `dev-ts` 与候选 `compiled-exe`、`acp-binary.test.ts` 8/8、P1-2 `buildCommandSpawnSpec` 单测） |
| **Windows x64**（本机实测） | Windows ConPTY 六场景交互回归（候选 EXE + 污染父进程 `YANHUO_CODER_PROVIDERS` / `YANHUO_MODEL_PROXY_PROVIDERS`） | `PASS` | **`6/6 PASS`**（`10.67s`；中文半行 Ctrl+C + `/model`、Ctrl+D EOF、多行 Ctrl+C、审批期 Ctrl+C 无误批、流式 Ctrl+C、长命令 Ctrl+C 清理 `child_pid=33464` 且 `orphan_alive=false`） |
| **Linux x64**（云端实机） | 原有 32 项 + 新增 9 项专项 + 12 项负向（候选二进制 `6b6aa917...`） | `PASS` | **`41/41 PASS` + `12/12 负向 PASS`**；动态链接仅依赖标准 glibc 2.39（0 缺失库）；零残留进程，`/tmp` 已全清理 |
| **Linux arm64**（交叉编译校验） | 候选二进制编译、ELF 头（`ARM aarch64`）、SHA-256 与 manifest 一致性 | 交叉编译 `PASS` / 实机 **`NOT TESTED`** | `8912c80f...`（`90,753,832 B`），无 `aarch64` 实机，严禁声明已通过真机验证 |

---

## 10. 仍需要 Host Service 配合完成的事项与能力边界

本轮工作严格限于 `yanhuo-coder/` 独立 CLI 及验收脚本，**未触碰**其他 Agent 正在处理的 `paradev-build/` 桌面端与 Host Service 及 `yanhuo-remote-v2/` 代码。

### 10.1 当前能力层级（严禁夸大）

| Level | 定义 | 当前状态 |
| --- | --- | --- |
| Level 1 | Linux 原生 CLI 可独立运行 | **`PASS`**（`linux-x64` 候选产物实机；`linux-arm64` `NOT TESTED`） |
| Level 2 | Linux 原生 CLI ACP v2 通信、取消、崩溃恢复、审批、进程树监管 | **`PASS`**（`linux-x64` 候选产物实机 41/41 + 12/12 负向） |
| Level 3 | 远程 Host Service 启动 Linux CLI 并完成 ACP 通信 | **`BLOCKED` / `NOT TESTED`** |
| Level 4 | Windows 桌面 IDE 通过真实远程连接控制 Linux CLI | **`BLOCKED` / `NOT TESTED`** |
| Level 5 | Bot 通过已有远程通道控制同一台 Linux 机器 | **`BLOCKED` / `NOT TESTED`** |

### 10.2 必须由 Host Service 承担的职责与接口要求

1. **内核级进程围栏兜底（cgroup v2 / `systemd-run --scope` / Windows Job Object）**：
   - CLI 侧管道 EOF + 进程组监督已覆盖 99% 普通工具 `SIGKILL` 场景（含三层子孙树，3ms 自回收），但对于显式调用 `setsid()` / `daemonize` 脱离进程组的逃逸子进程、以及用户创建的 `background: true` 持久后台任务，需要 Host Service 在启动每个受管 CLI 或任务作用域时使用 Linux cgroup v2 / `systemd-run --user --scope`（Windows 使用 Job Object）建立内核级硬回收边界。
2. **UI 断线与 CLI 生命周期解耦（保持云端长任务存活）**：
   - 普通桌面客户端与远端 Host 之间网络闪断不等于用户取消。Host Service 必须由自己持久持有 `yanhuo acp` 子进程及其 `stdin/stdout` 管道与会话态，仅在用户显式点击取消时发送 `session/cancel`，在用户显式关闭会话/宿主停机时才关闭 `stdin` 或发送 `SIGTERM`；从而允许桌面端或 Bot 重连后继续观测/接管进行中的云端任务。
3. **无副作用健康探活与多机隔离**：
   - 承接 `docs/yanhuo-coder-host-linux-recheck-20261219.md` 第 3 项发现：Host Service 探活不得在持久 `YANHUO_CODER_HOME` 中反复调用 `session/new` 留下空会话；应改为使用 `yanhuo doctor --json` / `initialize` 或为探活分配一次性临时 `--home` 目录。
4. **桌面远端 Host 路由、会话归属持久化与 Level 3–5 独立端到端验收**：
   - 待桌面/Host Agent 修复引擎设置随目标 Host 切换及旧会话归属推断，并在云端 Linux 测试机完成 Host Service / `hostd` / `relayd` 部署后，再按“两台 Host 配置与会话隔离 -> 桌面与 Bot 分别触发远端随机标记写入并独立读回校验本机同名文件不变 -> 远端离线拒绝回退、取消与恢复”流程开展独立 Level 3 -> 4 -> 5 实机验收。
