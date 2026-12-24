# 远程宿主接入设计（设计稿，未实施）

> 本文是**纯设计文档**：描述未来 Windows/Linux/macOS 宿主机与云端 workspace 如何启动并接入 `yanhuo acp`。当前实现状态：**未实施、未验证**，`paradev-build` 与 `yanhuo-remote-v2` 中没有任何一行代码为此被修改。快照 2026-12-18。

## 1. 目标拓扑

```
[客户端]                [宿主机 host]                    [模型服务]
桌面 IDE / 手机网页  ←→  yanhuo acp (stdio ACP)   ←HTTPS→   OpenAI/Anthropic/兼容网关
                          │
                          ├─ 文件读写：宿主机本地 workspace
                          ├─ 命令执行：宿主机本地 shell
                          └─ 会话持久化：宿主机 ~/.yanhuo-coder/sessions
```

关键的执行位置划分（与旧架构一致）：

- **模型调用**：在宿主机上的 agent 进程内发出。API key 通过环境变量/config 注入宿主，**不经过客户端**。中继（relayd）只转发 ACP 字节流，看不到明文密钥——但宿主进程本身能读到，这是威胁模型的既定边界；
- **文件操作**：全部发生在宿主 workspace（realpath 校验的应用层边界，见 tool-runtime.md）；
- **命令执行**：宿主本地 shell（Windows PowerShell / POSIX sh），进程树杀除由 tools 层负责；
- **客户端**（桌面 IDE 或手机网页）只是 ACP 协议终端：发 prompt、收 session/update、应答审批。

## 2. 启动链路设计

### 2.1 Windows/Linux 桌面宿主（paradev-build 路线）

现状：桌面端通过 `host-service` 的 `acpLaunch.ts` 用 `YANHUO_CODER_ACP_SCRIPT` + Electron 二进制 `ELECTRON_RUN_AS_NODE=1` 启动旧 agent 的打包 mjs。

目标：改为启动独立二进制 `yanhuo acp`（`scripts/build.ts` 产出的单文件可执行），或回退形态 `bun run apps/acp/src/main.ts`（开发期）。启动契约保持不变：

- stdin/stdout = NDJSON JSON-RPC 帧；
- stderr = 日志（宿主可采集转发）；
- 环境变量注入：`YANHUO_MODEL_PROXY_PROVIDERS_PATH`/`YANHUO_MODEL_PROXY_PROVIDERS`（**已兼容**，新 ConfigManager 原生读取，见 provider-design.md 第 1 节）或新的 `YANHUO_CODER_PROVIDERS*`；
- 退出码与 stdio 关闭 = 进程终止信号。

### 2.2 远程中继宿主（yanhuo-remote-v2 路线）

`yanhuo-remote-v2` 的 hostd 在远程机器上启动 harness 并把 stdio 桥进 relay。新 agent 的接入点与旧 harness 相同——ACP stdio 进程。需要的差异适配：

- 会话 id 映射：`host_workspace_runtime.go` 的 `HarnessSessionID` resume 逻辑依赖"重启后用同一 id 恢复会话"，新 agent 的 `session/load`/`session/resume` 已支持（集成测试覆盖重启 resume），id 是 yanhuo-coder 自增格式而非 `yc-` 前缀，hostd 侧只做 opaque 存储即可兼容；
- 审批路由：手机网页的审批 UI 需要处理 `session/request_permission` 反向请求——协议形态与旧 agent 一致（allow_once/reject_once 等），但新实现多了 `allow_always`/`reject_always` 两个选项，UI 需能展示四选项（或至少优雅降级）；
- 断连语义：中继断线时 agent 进程可能仍在跑。daemon 化之前，hostd 重启后靠 `session/list` + `session/resume` 重放恢复视图（事件已在宿主机落盘，不丢）。**进行中 turn 的断点续传需要 daemon**，见 daemon-roadmap.md。

### 2.3 云端 workspace

设计意图与宿主路线相同：容器内启动 `yanhuo acp`，stdio 桥进控制面。云端的额外约束：

- `YANHUO_CODER_HOME` 指到持久卷，否则容器重建丢会话；
- provider 注入走 `YANHUO_CODER_PROVIDERS` 内嵌 JSON（不落盘）而不是文件；
- 无权访问宿主机 `~/.yanhuo` legacy 文件——legacy 导入链自然跳过，行为正确（只读、不报错）。

## 3. 需要修改的旧系统文件清单（设计，未执行）

### paradev-build

| 文件 | 需要的修改 |
|---|---|
| `packages/host-service/src/chat-v3/acpCatalogue.ts`（第 36-43 行） | `yanhuo-coder-acp` 条目的 `binary` 改为 `yanhuo`、增加 `args: ["acp"]`；或新增 `yanhuo-coder-native` harness 条目并保留旧条目用于回滚（**推荐后者**，灰度可控） |
| `packages/host-service/src/chat-v3/acpLaunch.ts` | 去掉 Electron `ELECTRON_RUN_AS_NODE=1` + `YANHUO_CODER_ACP_SCRIPT` 的 script 启动路径，改为直接 spawn 二进制；`identity` 的 `version: "bundled"` 改为读取 `yanhuo --version` |
| `packages/host-service/src/chat-v3/`（preset 映射处） | `yanhuo-coder → yanhuo-coder-acp` 的 preset 映射指向新 harness id |
| `apps/desktop/scripts/build-yanhuo-coder-acp.ts` | 替换为打包新二进制（或桌面端不再 bundled，改为按需下载——需产品决策） |
| host-service 版本兼容 | 按 `packages/host-service/AGENTS.md` 规则：所有 tRPC/协议变更必须 additive，必要时提升 `MIN_HOST_SERVICE_VERSION` 并注明原因 |

### yanhuo-remote-v2

| 文件 | 需要的修改 |
|---|---|
| `internal/control/bot_runtime.go`（第 37 行） | `defaultHostWorkspaceHarness = "yanhuo-coder-acp"` 重新评估：若沿用 harness id 则无需改；若新 harness id 则需迁移逻辑 |
| `hostHarnessPresetID` 映射处 | `yanhuo-coder-acp → yanhuo-coder` 的 preset 映射核对更新 |
| `host_workspace_runtime.go` | `HarnessSessionID` resume 路径用新 agent 验证（协议兼容但需实机回归） |
| 网页审批 UI | 四选项权限展示 + `elicitation/create` 表单支持（目前均未实现） |

### 不需要改的

- relayd 的字节转发层：ACP over stdio 对中继透明；
- 桌面端 chat-v3 的 session/update 渲染主体：`agent_message_chunk`/`tool_call`/`tool_call_update`/`plan`/`usage_update` 形态保持一致。

## 4. 已验证与未验证的边界

| 前提 | 状态 |
|---|---|
| 新 agent 的 ACP 协议形态与旧桌面端期望匹配 | 协议级推断 + 模拟 client 测试，**未实机验证** |
| provider 注入环境变量兼容 | 代码级兼容已确认（ConfigManager 直接读 `YANHUO_MODEL_PROXY_PROVIDERS*`） |
| 重启 resume 工作 | 集成测试通过（同进程 reopen + 跨进程重启两种） |
| 宿主机上真实命令执行/文件编辑 | 工具层测试通过，但未在远程中继链路里端到端验证 |
| 手机网页审批交互 | **完全未验证**，四选项与 elicitation 都是新协议面 |
| 云端容器运行 | **未验证**，`YANHUO_CODER_HOME` 与 env 注入仅为设计 |

## 5. 建议的接入顺序

1. CLI 与构建已于 2026-12-18 落地（`dist/windows-x64/yanhuo.exe` 构建冒烟通过），但先完成 CLI 关键路径的人工验证与真实模型冒烟（acceptance.md 第 5 节）；
2. 在开发机上用真实桌面端手动启动 `yanhuo acp` 做一次冒烟（不走 catalogue，直接配 harness 路径）；
3. 新增 harness 条目灰度，保留旧 agent 回滚路径（见 desktop-migration.md）；
4. 中继宿主实机回归（Windows + Linux 各一）；
5. 云端最后，且依赖 daemon 路线图中的断连续传能力。
