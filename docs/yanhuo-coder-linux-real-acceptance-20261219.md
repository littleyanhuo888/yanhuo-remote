# Yanhuo Coder v0.2.0 云端 Linux 实机验收报告（2026-12-19）

**验收日期**：2026-12-19  
**验收对象**：`yanhuo-coder` v0.2.0 独立二进制（`dist/linux-x64/yanhuo`）及加固后的 `yanhuo-coder/scripts/linux-acceptance.sh`  
**实际达到的远程接管等级**：**Level 2（仅限 `linux-x64` 单机原生 CLI 与原生 ACP v2 服务实机通过）**  
**明确声明**：本轮通过 **Level 1 与 Level 2**，**不代表**云端完整接管已完成。**Level 3（远程 Host Service）、Level 4（Windows 桌面 IDE 远程控制）、Level 5（Bot 同机远程控制）均为 `BLOCKED` / `NOT TESTED`**，严禁将本报告解读为整个云端远程接管已验收通过。

---

## 一、实机架构、环境与产物校验（已脱敏）

| 检查项 | 实测结果 | 状态 |
| --- | --- | --- |
| 目标实机标识（脱敏） | `<redacted-host>`（已授权云端 Linux 测试机，非 root 用户 `uid=1000`） | `PASS` |
| 操作系统与发行版 | `Ubuntu 24.04.5 LTS` | `PASS` |
| Linux 内核与架构 | `Linux 6.18.0+ x86_64 GNU/Linux` | `PASS` |
| glibc 版本 | `ldd (Ubuntu GLIBC 2.39-0ubuntu8.9) 2.39` | `PASS` |
| 动态链接依赖（`ldd`） | 仅依赖标准 glibc：`linux-vdso.so.1`、`libc.so.6`、`/lib64/ld-linux-x86-64.so.2`、`libpthread.so.0`、`libdl.so.2`、`libm.so.6`（缺失库 `0`） | `PASS` |
| 测试依赖 | `python3 3.12.3`、`sha256sum`、`mktemp`、`ps`、`chmod` | `PASS` |
| `linux-x64` 二进制版本 | `yanhuo 0.2.0`（`--version` 实测匹配） | `PASS` |
| `linux-x64` 文件大小与 ELF | `91,232,224` 字节；`ELF 64-bit LSB executable, x86-64, version 1 (SYSV), dynamically linked, interpreter /lib64/ld-linux-x86-64.so.2, for GNU/Linux 3.2.0` | `PASS` |
| `linux-x64` SHA-256 与 manifest | `36a232a6ca1b78bd6c1837c79c9dc91a25391d49bff7a60cff1cec2f7a900788`（与 `dist/linux-x64/build-manifest.json` 的 `artifactHash`/`artifactSize`/`version`/`target` 全部一致；`sourceHash=358012f1a5e4f359916937ee2dac46a565ff1967a88607c03c577fb1651f516a`；`gitDirty=true`） | `PASS`（注明 `gitDirty=true`） |
| `linux-arm64` 二进制 | `90,753,832` 字节；SHA-256 `f2b9466c33cf23247b07505004fbdd40f4e3c48102b744a6e687c6413dd55fc1`（本轮无 `aarch64` 实机，仅交叉编译与哈希核对） | 交叉编译 `PASS` / 实机运行 `NOT TESTED` |
| 隔离与清理 | 独立 `/tmp` 临时工作区与临时 `YANHUO_CODER_HOME`，仅使用本地 `127.0.0.1` 回环模拟模型服务；未触碰生产用户配置、未调用付费模型、未开放公网端口；结束后 `46/46` 个受控测试进程全部退出并删除全部 `/tmp` 临时目录 | `PASS` |

---

## 二、验收脚本假阳性修复与负向验证

针对独立验收（`docs/yanhuo-coder-v0.2.0-independent-check-20261219.md`）发现的 5 项漏测，已重写 `yanhuo-coder/scripts/linux-acceptance.sh` 并在云端 Linux 实机上同时执行正向与负向验证：

| 原假阳性缺陷 | 修复措施 | 云端 Linux 实机验证结果 | 状态 |
| --- | --- | --- | --- |
| 1. 缺少 Python 仍跳过关键测试并输出 `PASS` | 强制检测 `python3 >= 3.8`；缺失时将 `ENV-02`、`DEP-01` 及全部 26 项 Python 驱动必测用例显式标记为 `BLOCKED`，返回退出码 `3` 且输出 `OVERALL VERDICT: BLOCKED` | 实测 `--python /nonexistent/python3` 返回 `NOPY_EXIT=3`、`OVERALL VERDICT: BLOCKED`（0 误报 PASS） | `PASS` |
| 1b. 缺少 `build-manifest.json` 静默跳过校验 | `ENV-02` 设为必测项；未找到 manifest 时标记 `BLOCKED` 并使整体结论为 `BLOCKED`（退出码 `3`） | 实测单二进制无 manifest 运行返回 `PASS=31 BLOCKED=1`、`OVERALL VERDICT: BLOCKED` | `PASS` |
| 2. 步骤 7 宣称测 cancel 实际未发 `session/cancel` | 实现 4 项真实 ACP v2 `session/cancel` 用例（流式生成、工具执行、等待审批、长命令进程树），按 `messageId` 精确关联 `state_update(running)` 与 `stopReason="cancelled"` 并续发新任务验证 | `ACP-CANCEL-01`~`04` 全部实测通过 | `PASS` |
| 3. 断线恢复仅在正常完成后关闭 stdin | 新增执行中异常断开客户端（流式生成中 / 工具执行中）及 `SIGKILL` 强杀 CLI（第 2 轮推理期间 + 工具执行期间）并独立进程 `session/resume` 验证 | `REC-A`、`REC-B`、`REC-C`、`REC-D1`、`REC-D2` 全部实测通过 | `PASS` |
| 4. 未严格验证审批事件真实发生 | 禁止自动放行；逐项计数并校验 `session/request_permission` 真实事件帧、`allow_once`/`reject_once`/`allow_always`/取消/越界/重启重置，不使用 `bypassPermissions` 替代审批链路 | `PERM-01`~`06` 全部实测通过 | `PASS` |
| 5. 未严格验证 `run_command` 实际输出、工作目录与机器 | 校验 `run_command` 返回的 `uname -s`、`uname -m`、`hostname`、`pwd -P` 与宿主机真值及规范化工作目录严格相等，同时校验磁盘副作用 | `CLI-08`、`CLI-09` 实测精确匹配 | `PASS` |

---

## 三、逐项实机验收表（32 / 32 必测项）

执行命令（云端 Linux 实机，脱敏输出）：
```sh
bash /tmp/<stage>/linux-acceptance.sh \
  --manifest /tmp/<stage>/build-manifest.json \
  --report-json /tmp/<stage>/report.json \
  --redact \
  /tmp/<stage>/yanhuo
```
实测总览：**`PASS=32` / `FAIL=0` / `SKIPPED=0` / `BLOCKED=0` / `NOT TESTED=0`**（`SUITE_EXIT=0`）。

### 3.1 环境、依赖与二进制一致性

| 用例 ID | 验收项 | 必测 | 结果 | 耗时 | 实测证据（已脱敏） |
| --- | --- | --- | --- | --- | --- |
| `ENV-01` | 系统架构、发行版、glibc 与 `ldd` 动态链接依赖 | 是 | `PASS` | 0ms | `Ubuntu 24.04.5 LTS`; `Linux 6.18.0+`; `x86_64`; `glibc 2.39`; `ldd` 缺失库 `0` |
| `ENV-02` | 二进制 SHA-256、文件大小、版本与 `build-manifest.json` 一致性 | 是 | `PASS` | 0ms | `version=0.2.0`; `target=linux-x64`; `sha256=36a232a6...a900788`; `size=91232224`; `sourceHash=358012f1...651f516a`; `gitDirty=True` |
| `DEP-01` | 验收脚本必需依赖检查（`python3 >= 3.8`） | 是 | `PASS` | 0ms | `python3=3.12.3`; `uid=1000`（非 root，POSIX 权限测试有效） |

### 3.2 Linux 原生 CLI 实机验证（Level 1）

| 用例 ID | 验收项 | 必测 | 结果 | 耗时 | 实测证据（已脱敏） |
| --- | --- | --- | --- | --- | --- |
| `CLI-01` | `--version` | 是 | `PASS` | 0ms | `rc=0`; `yanhuo 0.2.0` |
| `CLI-02` | `--help` | 是 | `PASS` | 0ms | `rc=0`; 包含 `run`/`acp`/`doctor`/`models`/`sessions` |
| `CLI-03` | `doctor --json`（隔离 `YANHUO_CODER_HOME` 与工作区） | 是 | `PASS` | 63ms | `ok=true`; `checks=6`; `fails=0` |
| `CLI-04` | `models --json`（通过 `YANHUO_MODEL_PROXY_PROVIDERS_PATH`） | 是 | `PASS` | 28ms | 成功加载 `linux-mock::linux-m1` 与 `linux-mock::linux-m2` |
| `CLI-05` | 普通 CLI 单轮执行（`run --json`） | 是 | `PASS` | 42ms | `rc=0`; `stopReason=end_turn`; 随机 token `74509e649df9` 精确返回 |
| `CLI-06` | 真实流式输出（JSON 事件流 + 人类模式 stdout） | 是 | `PASS` | 1049ms | 模拟服务分片延迟下 `json_deltas=4` 历时 `361ms` 渐进到达；人类模式 `human_reads=6` 历时 `482ms` 渐进输出 |
| `CLI-07` | 真实文件读取、创建、编辑（`acceptEdits`） | 是 | `PASS` | 60ms | 顺序执行 `read_file` -> `write_file` -> `edit_file`，磁盘文件与读回内容精确匹配随机 token `a2f55c5f6db0` |
| `CLI-08` | 真实 Linux shell 命令执行（`run_command`） | 是 | `PASS` | 61ms | `/bin/sh` 实机执行并验证 stdout 与 `cmd_side_effect.txt` 写入（token `72a89a99477f`） |
| `CLI-09` | `uname`/`hostname`/`pwd` 与目标机器及工作目录真值校验 | 是 | `PASS` | 0ms | `uname_s=Linux`; `uname_m=x86_64`; `hostname_exact_match=true (<redacted-host>)`; `pwd_exact_match=true (/tmp/yanhuo-linux-acceptance.OR2TJy/case_cli08_09/workspace)` |
| `CLI-10` | 中文输入、中文文件名与含空格工作区/路径 | 是 | `PASS` | 138ms | 在 `工作区 空格测试/中文 测试目录/验收 笔记.txt` 完成写入、编辑、读取与 `run_command` `cat` 读回，UTF-8 无乱码（token `94dfaa02`） |
| `CLI-11` | 退出码、错误处理与进程释放 | 是 | `PASS` | 117ms | 未知参数=`2`；未知子命令=`2`；不存在 cwd=`2`；上游 HTTP 500=`1`（`stopReason=error`）；无残留进程 |
| `CLI-12` | Linux 文件权限与不可写目录错误 | 是 | `PASS` | 84ms | 非 root (`uid=1000`) 下 `chmod 0555` 目录写入返回 `EACCES` 且未创建文件；`chmod 0000` 文件读取返回 `EACCES` 无内容泄露；不可写 `--home` 下 `doctor --json` 明确失败 |
| `CLI-13` | CLI 会话持久化与跨进程恢复 | 是 | `PASS` | 144ms | 会话 `yc-d2c89eb774ee3e0f` 写入 `sessions list --json`；新进程 `--session` 恢复并召回首轮 token `68e436296642`，模型 `linux-m2` 与 `reasoning_effort=high` 均保持一致 |

### 3.3 ACP v2 真正的取消测试（Level 2）

| 用例 ID | 验收项 | 必测 | 结果 | 耗时 | 实测证据（已脱敏） |
| --- | --- | --- | --- | --- | --- |
| `ACP-CANCEL-01` | 模型流式生成期间发送 `session/cancel` | 是 | `PASS` | 568ms | 收到 `state_update(running)` 与首个 `agent_message_chunk` 后发 `session/cancel`，收到同 `messageId`（`user-dd59949287b5`）的 `stopReason=cancelled`，未触发后续模型请求；同会话新任务 `tok=7c737dce` `end_turn` |
| `ACP-CANCEL-02` | 工具执行期间发送 `session/cancel`（禁止后续写文件） | 是 | `PASS` | 1096ms | 双工具轮次中工具 1（`run_command` PID `1110990`）运行后发送 `session/cancel` -> `stopReason=cancelled`，工具 1 进程退出；工具 2（`write_file`）未发起审批且目标文件不存在；同会话新任务 `tok=003b7a1e` `end_turn` |
| `ACP-CANCEL-03` | 等待审批期间发送 `session/cancel` | 是 | `PASS` | 700ms | 收到真实 `session/request_permission`（`perm-1`）后不批准而发 `session/cancel` -> `stopReason=cancelled`，目标文件未创建；同会话新任务 `tok=c456af4f` `end_turn` |
| `ACP-CANCEL-04` | 长时间运行 shell 命令期间取消及子/孙进程树清理 | 是 | `PASS` | 1296ms | 取消前确认 `SHELL=1111018`、`CHILD=1111019`、`GRANDCHILD=1111021` 全部存活且已写 tick；发 `session/cancel` 后三层 PID 全部退出，tick 文件冻结在 `5B` 不再增长；同会话新任务 `tok=12f23411` `end_turn` |

### 3.4 断线、崩溃及恢复（Level 2）

| 用例 ID | 验收项 | 必测 | 结果 | 耗时 | 实测证据（已脱敏） |
| --- | --- | --- | --- | --- | --- |
| `REC-A` | A：正常完成后关闭 stdin 退出并跨进程 `session/resume` | 是 | `PASS` | 136ms | 退出码 `0`、`writer.lock` 自动清除；重放保留 2 条 `completed` 工具记录；已完成命令计数保持 `1`（未重复执行）；`linux-mock::linux-m2` + `high` 保持一致；续聊成功 |
| `REC-B` | B：模型流式生成中途异常断开客户端并恢复 | 是 | `PASS` | 94ms | 收到流式分片后强行关闭 stdin/stdout，进程 1 正常退出无残留；独立进程 2 `session/resume` 无锁卡死，首轮历史与 `linux-m2`/`high` 完整保留，续聊成功 |
| `REC-C` | C：工具执行中途异常断开客户端 -> 进程树清理与恢复 | 是 | `PASS` | 110ms | 断开前 `SHELL=1111081`、`CHILD=1111082`、`GRANDCHILD=1111084` 存活；断开后全部退出（0 孤儿）；恢复重放明确标记该工具 `status=failed`，命令执行计数保持 `1`（未自动重跑），续聊成功 |
| `REC-D1` | D1+E：首轮写文件+命令完成后，第 2 轮推理期间 `SIGKILL` + 断线期人工改文件 + 独立进程恢复 | 是 | `PASS` | 105ms | `SIGKILL` 后确认遗留 `writer.lock`；人工追加修改 `crash_target.txt`；独立进程 2 `session/resume` 自动回收过期锁，未自动重跑命令（`cmd_count=1`）、未重复写文件且未覆盖人工修改；后续 `read_file` 读回人工修改内容；`linux-m2`/`high` 保持一致 |
| `REC-D2` | D2+E：工具执行期间 `SIGKILL` 强杀 CLI + 独立进程恢复 | 是 | `PASS` | 176ms | 恢复重放将未落盘结果的挂起工具明确标记为 `status=failed`（含 `interrupted` 说明），命令计数保持 `1` 未自动重试，新模型轮次可看到中断记录并续聊成功。（注：POSIX 不可捕获 `SIGKILL` 下 detached 子进程存活行为见第五节说明，测试框架已清理该测试子进程） |

### 3.5 真实 ACP 审批与权限验证（Level 2，未使用 `bypassPermissions`）

| 用例 ID | 验收项 | 必测 | 结果 | 耗时 | 实测证据（已脱敏） |
| --- | --- | --- | --- | --- | --- |
| `PERM-01` | 真实 `session/request_permission`：`allow_once` 成功且不永久生效 | 是 | `PASS` | 62ms | 第 1 轮 `write_file` + `run_command` 真实触发 2 次审批事件，批准后写入与命令均成功；第 2 轮重复操作再次触发 2 次审批（累计 4 次） |
| `PERM-02` | 真实 `session/request_permission`：`reject_once` 拒绝后零副作用 | 是 | `PASS` | 50ms | 2 次拒绝后 2 个工具均返回 `status=failed`，目标文件 SHA-256 零变化，被拒命令标记文件不存在 |
| `PERM-03` | 等待审批期间 `session/cancel` 不会被误批准（含迟到响应防护） | 是 | `PASS` | 558ms | 取消待审批请求 `perm-1` 后返回 `cancelled` 且文件未创建；随后模拟发送迟到 `allow_once` 响应仍被忽略，文件保持不存在；同会话新任务 `tok=4aa57af1` 正常完成 |
| `PERM-04` | `allow_always` 会话级授权范围遵循既有权限设计 | 是 | `PASS` | 115ms | 同一文件重复写入与完全相同命令重复执行均 0 次额外弹窗；不同文件写入与不同命令仍各自触发真实 `session/request_permission` |
| `PERM-05` | 超出工作区范围的操作按权限策略与硬边界处理 | 是 | `PASS` | 54ms | 切换至 `acceptEdits` 模式后写入 `../outside_dir/escape.txt` 仍强制触发 `session/request_permission`；`reject_once` 拦截成功；即便选择 `allow_once` 仍被工作区 realpath 硬边界拒绝（`escapes workspace`），工作区外文件未创建 |
| `PERM-06` | 重启后的授权状态符合预期（会话授权不跨重启持久化） | 是 | `PASS` | 58ms | 关闭 `PERM-04` 进程后独立进程 `session/resume`，此前授予 `allow_always` 的同一文件与同一命令均再次触发真实 `session/request_permission` |

### 3.6 进程释放总校验

| 用例 ID | 验收项 | 必测 | 结果 | 耗时 | 实测证据（已脱敏） |
| --- | --- | --- | --- | --- | --- |
| `PROC-CLEANUP` | 验收结束时零残留子进程/孤儿进程 | 是 | `PASS` | 0ms | 全部 `46` 个受控派生 PID 均已退出；远端 `ps` 二次核查无残留测试进程 |

---

## 四、后续桌面远程接管证据分级评估（Level 1 – Level 5）

本轮严格遵守工程边界，**未修改** `paradev-build` 桌面端及 Host Service 代码（另一个 Agent 正在处理远程 Host 路由与双引擎集成），亦未修改生产桌面安装目录 `%LOCALAPPDATA%\Programs\YanhuoRemote`。

| Level | 定义 | 本轮实测状态 | 证据 / 缺失环节与所需接口 |
| --- | --- | --- | --- |
| **Level 1** | Linux 原生 CLI 可运行 | **`PASS`**（仅 `linux-x64`） | 上表 `ENV-01`~`ENV-02`、`CLI-01`~`CLI-13` 全部在云端 Ubuntu 24.04.5 x86_64 实机通过；`linux-arm64` 因缺机为 `NOT TESTED` |
| **Level 2** | Linux 原生 CLI 的 ACP 服务可正常通信 | **`PASS`**（仅 `linux-x64`） | 上表 `ACP-CANCEL-01`~`04`、`REC-A`~`D2`、`PERM-01`~`06`、`PROC-CLEANUP` 全部实机通过，证明 `yanhuo acp` 协议面、取消、崩溃恢复与审批链路在 Linux 上可独立成立 |
| **Level 3** | 远程 Host Service 可启动 Linux CLI 并完成 ACP 通信 | **`BLOCKED` / `NOT TESTED`** | **缺失环节**：1）当前云端 Linux 测试机 `<redacted-host>` 上经只读核查未安装 Paradev Host Service（`/usr/local/bin/hostd`、`relayd`、`controld`、`yanhuo`、`~/.superset`、`~/.paradev`、`~/.yanhuo` 均不存在）；2）另一个 Agent 正在改造 `paradev-build/packages/host-service`。**CLI 侧已就绪接口**：启动命令 `yanhuo acp --home <YANHUO_CODER_HOME> --cwd <workspace>`，支持 `YANHUO_MODEL_PROXY_PROVIDERS_PATH` / `YANHUO_MODEL_PROXY_PROVIDERS` 注入，stdin/stdout NDJSON ACP v2 |
| **Level 4** | Windows 桌面 IDE 通过真实远程连接控制 Linux CLI | **`BLOCKED` / `NOT TESTED`** | **缺失环节**：依赖 Level 3 就绪，以及桌面 Agent 完成目标 Host 路由（修复 `AgentDetail.tsx` 当前绑定 `LocalHostServiceContext` 的限制）与旧会话机器/引擎归属持久化；且本机 `controld`（`127.0.0.1:4881`）未运行。**后续实测必含证据**：选中远端机器名、桌面发起随机 token 远端写入 + 远端独立读回 + 本机同名文件未变、远端拒绝/运行中取消/断线恢复/切回本机 |
| **Level 5** | Bot 通过已有远程通道控制同一台 Linux 机器 | **`BLOCKED` / `NOT TESTED`** | **缺失环节**：当前 `<redacted-host>` 未接入 `yanhuo-remote-v2` 的 `hostd`/`relayd`/Bot 通道；且 `yanhuo-remote-v2` 中 `internal/control/bot_runtime.go`、`host_workspace_runtime.go` 及四选项审批 UI 尚未针对原生 `yanhuo acp` 完成联调验收。早期在其他主机上的旧 harness 实验记录不计入本轮 `yanhuo-coder v0.2.0` 结论 |

---

## 五、未解决问题、复现方式与最小修复建议

（本轮未改动 CLI 业务代码、未覆盖原始构建产物，以下问题如实记录供后续迭代与桌面联调处理。）

### 1. Linux 下 `yanhuo` 进程遭遇 `SIGKILL`（`kill -9`）时，`run_command` 派生出的 detached 子进程不会随内核自动退出
- **现象**：在 `ACP-CANCEL-04`（`session/cancel`）与 `REC-C`（客户端异常断开 stdin）下，`yanhuo` 主动调用 `stopProcessTree` 杀除 `-pid` 进程组，三层子进程（`SHELL`/`CHILD`/`GRANDCHILD`）全部干净退出（0 孤儿）。但在 `REC-D2` 中直接向 `yanhuo` 发送不可捕获的 `SIGKILL` 时，由于 `yanhuo-coder/packages/tools/src/command.ts` 以 `detached: true` 启动 `/bin/sh`，Linux 内核不会自动终止已脱离进程组的子进程（实测 `posix_sigkill_detached_child_survived=True`，本次测试由脚本按登记 PID 清理，未留孤儿）。会话恢复仍能准确将该工具标记为 `failed`（`interrupted`）且不自动重跑。
- **复现方式**：在 Linux 主机执行 `bash yanhuo-coder/scripts/linux-acceptance.sh --manifest dist/linux-x64/build-manifest.json dist/linux-x64/yanhuo`，查看 `REC-D2` 详情字段 `posix_sigkill_detached_child_survived=True`。
- **最小修复建议**：1）在远程 Host Service 启动 `yanhuo acp` 时放入独立 Linux cgroup / `systemd-run --scope`，宿主机异常中止时可原子回收整棵子进程树；2）或在 CLI Linux `command.ts` 中通过极简 `PR_SET_PDEATHSIG(SIGKILL)` 包装器确保父进程异常暴毙时内核向子进程发信号。

### 2. v0.2.0 构建产物 `build-manifest.json` 标记 `gitDirty: true`
- **现象**：`dist/linux-x64/build-manifest.json` 与 `dist/linux-arm64/build-manifest.json` 均记录 `"gitDirty": true`（基于 `8ddb28491bfa`）。
- **复现方式**：读取 `yanhuo-coder/dist/linux-x64/build-manifest.json`。
- **最小修复建议**：正式发布前在干净 git 工作树中重新构建并签发最终 SHA-256 清单（`gitDirty: false`）。

### 3. Host Service 探测副作用（遗留自独立验收第 3 项，供 Level 3/4 对齐）
- **现象**：桌面/Host 的 `probeYanhuoCoderCli` 通过 `session/new` 探测模型与建会话能力时，会在目标 `YANHUO_CODER_HOME/sessions/` 留下空会话记录。
- **复现方式**：对同一 `YANHUO_CODER_HOME` 连续两次调用 ACP `session/new` 探测后运行 `yanhuo sessions list --json`。
- **最小修复建议**：在 CLI 侧提供无持久化探测选项（或在 `initialize` / 轻量 `probe --json` 返回模型与能力），或由 Host Service 探测时使用独立临时 `--home`。

### 4. `linux-arm64` 实机运行未覆盖（`NOT TESTED`）
- **现象**：当前仅有 x86_64 云端 Linux 测试机，`dist/linux-arm64/yanhuo` 未进行真实内核运行验收。
- **复现方式**：在 `aarch64` Linux 机器运行：
  `bash yanhuo-coder/scripts/linux-acceptance.sh --manifest dist/linux-arm64/build-manifest.json --redact dist/linux-arm64/yanhuo`。

### 5. Level 3 / Level 4 / Level 5 云端联调基础设施未接通（`BLOCKED`）
- **现象**：云端测试机未部署 Host Service / `hostd` / `relayd` / Bot 通道，且桌面端远端 Host 路由与双引擎会话归属正在由另一个 Agent 改造中。
- **复现方式**：在云端测试机检查 `/usr/local/bin/{hostd,relayd,controld,yanhuo}` 与 `~/.superset` / `~/.paradev` 均不存在。
- **最小推进路径**：待桌面 Agent 完成远程 Host 路由改造后，在已授权云端 Linux 主机部署 Host Service 与 `yanhuo` 二进制，按 Level 3 -> Level 4 -> Level 5 顺序独立补跑端到端验收。

---

## 六、本轮交付物清单

- 已更新：`yanhuo-coder/scripts/linux-acceptance.sh`（严格分级状态、防假阳性阻断、32 项实机自动化验证、进程追踪清理与 JSON 报告输出）
- 已更新：`yanhuo-coder/docs/linux-acceptance.md`（同步最新 Ubuntu 24.04.5 x86_64 实机证据、负向阻断验证与 Level 1–5 边界）
- 已新建：`docs/yanhuo-coder-linux-real-acceptance-20261219.md`（本报告）
- 未改动：`paradev-build/`、`yanhuo-remote-v2/`、原始构建产物 `yanhuo-coder/dist/**`、`%LOCALAPPDATA%\Programs\YanhuoRemote`；未执行 `git commit` / `git push`。
