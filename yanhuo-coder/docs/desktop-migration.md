# 桌面端迁移方案（设计稿，未实施）

> 本文是**纯设计文档**：描述未来把 YanhuoRemote 桌面端的内置 coding agent 从旧 `yanhuo-coder-acp` 切换到本仓库新实现（`yanhuo acp`）的步骤、兼容点与回滚预案。当前实现状态：**未实施**——`paradev-build` 中没有任何一行代码被修改，迁移前必须完成 acceptance.md 中的真实桌面端验收项。快照 2026-12-18。

## 1. 现状锚点（paradev-build 真实代码）

- **harness 目录**：`packages/host-service/src/chat-v3/acpCatalogue.ts` 第 36-43 行，`yanhuo-coder-acp` 条目：`binary: "yanhuo-coder-acp"`、`protocolVersion: 2`、`forkAtMessage: true`、`fullAccessModeId: "bypassPermissions"`；第 138 行 preset 映射 `"yanhuo-coder": "yanhuo-coder-acp"`（用户在 UI 选 preset `yanhuo-coder`，实际启动 harness `yanhuo-coder-acp`）；
- **启动**：`acpLaunch.ts` 第 51-89 行——`YANHUO_CODER_ACP_SCRIPT` 指向打包后的 mjs，用 Electron 二进制 + `ELECTRON_RUN_AS_NODE=1` 当 Node 跑（`desktopNodeRuntimeCommand()`，回退 `%LOCALAPPDATA%\Programs\YanhuoRemote\YanhuoRemote.exe`）；env 注入 `YANHUO_MODEL_PROXY_PROVIDERS_PATH`/`YANHUO_MODEL_PROXY_PROVIDERS`、`YANHUO_PROVIDERS_REVISION`（providers 文件 mtime）；`identity: {command: "yanhuo-coder-acp", version: "bundled"}`；
- **打包**：`apps/desktop/scripts/build-yanhuo-coder-acp.ts` 把 `apps/yanhuo-coder-acp/src/index.ts` bundle 成 `dist/resources/bin/yanhuo-coder-acp.mjs` 随桌面端分发。

## 2. 兼容资产（新实现已具备，无需迁移期改造）

1. **provider 注入**：新 ConfigManager 原生读取 `YANHUO_MODEL_PROXY_PROVIDERS`/`_PATH`（优先级第 2 位，见 provider-design.md）——桌面端现有注入机制可以原样复用；
2. **协议 v2 + 双形态 initialize**：`agentInfo/info`、`capabilities/agentCapabilities` 双发，兼容 client 的两种读取方式；
3. **configOptions 类别**：`model`/`thought_level`/`mode` 与旧 UI 绑定一致，mode id 四值含 `bypassPermissions`；
4. **fork**：`forkAtMessage` 依赖的 `session/fork` 已实现且有测试；
5. **审批反向请求**：`session/request_permission` 四选项超集于旧的两选项；
6. **stdout 纯净**：测试强约束；
7. **session 持久化在 agent 侧**：桌面端重启或重开会话走 `session/load` replay，与旧行为一致。

## 3. 已知不兼容点（迁移前必须逐项决策）

| 差距 | 影响 | 处置选项 |
|---|---|---|
| binary 名/启动方式不同（`yanhuo acp` vs script+Electron） | `acpLaunch.ts` 必须改 | 新增 harness 条目而非修改旧条目（保回滚） |
| ~~`YANHUO_PROVIDERS_REVISION` 热重载未实现~~ | 已实现为 providers 文件 mtime+size 轮询重载并有集成测试；原子替换中间文件消失时保留最后成功目录 | 仍需真实桌面端冒烟确认注入路径与更新时序 |
| v2 非阻塞 prompt 未实现（总是阻塞） | client 若以 v2 非阻塞方式驱动会有体感差异 | 已用真实 `AcpAdapter` 驱动通过端到端测试；旧 agent 同为阻塞，预期兼容 |
| steering 不支持（`_meta` 已显式声明） | 桌面端若暴露主会话 steering UI 需隐藏 | 客户端按 `_meta.steering.supported` 降级；子代理会话单独声明 prompt/background 能力 |
| ~~`reject_always` 无会话级记忆~~ | 已修复：session-scope deny grant 会记住同一文件/命令前缀的拒绝 | 有单元测试；真实 UI 四选项展示仍待冒烟 |
| `elicitation/create`（ask_user） | 桌面端是否有表单 UI 未验证 | 冒烟测试决定；无 UI 则禁用 ask_user |
| 旧会话 `yc-*` 不在新列表 | 用户历史会话"消失" | legacy import（已实现，只读）+ UI 触发迁移入口 |
| AIR async tasks | audit 标注 client 支持、旧 agent 未实现 | 维持不实现，非回归 |

## 4. 迁移步骤（建议顺序）

**前置**：acceptance.md 的"真实桌面端"验收项全部完成。当前进度：真实 `AcpAdapter` client harness 已端到端驱动新 `yanhuo acp` 通过（权限、工具、AIR message-point fork、resume、MCP 注入），但这**不是**桌面 UI 集成；真实模型验证、真实桌面 UI 冒烟与 CLI 交互人工验证仍是前置缺口。桌面端按仓库 AGENTS.md 红线走 `paradev-build/apps/desktop` 唯一代码源。

1. **新增 harness 条目**：`acpCatalogue.ts` 增加 `yanhuo-coder-native`（binary `yanhuo`，args `["acp"]`，protocolVersion 2，forkAtMessage true，fullAccessModeId `bypassPermissions`），**不动**旧 `yanhuo-coder-acp` 条目；
2. **启动路径**：`acpLaunch.ts` 对新 harness 走直接 spawn 二进制分支；保留 Electron script 分支给旧 harness。注意 host-service 规则：变更必须 additive，老版本 client 调新 host 不能炸；
3. **preset 切换**：新增 preset 映射（如 `yanhuo-coder-native` preset 或 feature flag 控制 `yanhuo-coder` 指向），灰度发布；
4. **分发**：决定 bundled（随桌面端打包二进制，注意 Windows/Linux/macOS 三平台 artifact）还是按需下载；更新 `build-yanhuo-coder-acp.ts` 或新增构建脚本；
5. **会话迁移**：首次启动时检测 `~/.yanhuo/coder-sessions` 存在且用户确认后执行 legacy import；UI 标注"历史会话为只读导入副本"；
6. **冒烟清单**：新建会话 → 流式回复 → 文件编辑 diff 渲染 → 审批四选项 → fork → 重启 resume → 模式切换 → 模型切换。

## 5. 回滚预案

- **即时回滚**：preset 映射改回 `yanhuo-coder-acp`（一行配置/flag），旧 harness 条目与打包产物始终保留至新实现稳定至少一个版本周期；
- **数据安全**：新会话写在 `~/.yanhuo-coder/sessions`，旧 agent 读写 `~/.yanhuo/coder-sessions`，**互不污染**；legacy import 是只读复制，源文件不动——回滚后旧会话原样可用，迁移期产生的新会话在旧 agent 下不可见（可接受的单向性，需告知用户）；
- **provider 配置**：注入机制不变，回滚无配置残留问题；`config.json` 是新 agent 私有目录文件，旧 agent 不读；
- **桌面端本体**：迁移不涉及桌面 IDE 安装形态，遵守仓库红线——不得用 `yanhuo-remote-v2/web` 产物触碰 `%LOCALAPPDATA%\Programs\YanhuoRemote`，桌面端更新只能走 `install-original-ui-localmode.ps1` 认可的 `app.asar` 路径。

## 6. 风险与未决问题

- 桌面端真实 `AcpAdapter` 的协议驱动方式已经通过测试核实；但真实 Electron UI 的渲染、交互、审批按钮、会话列表与AIR入口仍未冒烟；
- 三平台二进制分发体积与签名（Windows SmartScreen、macOS notarization）未评估；
- `config_option_update` 推送频率高于旧 agent（模式/模型/effort 变更都推），旧 UI 是否防抖未知；
- 手机网页（yanhuo-remote-v2）迁移独立评估，不随桌面端默认绑定。
