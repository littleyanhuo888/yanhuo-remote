# 可直接交给能操作 Windows 桌面和 Linux 测试机的 Agent

请在 Yanhuo Remote 项目完成 Level 4 真机联调。你负责让同一轮测试中的 Windows 完整 Electron IDE、测试 controld、远程 Linux Host 和独立 CLI 实际连通。直接修复并实测，保留可复核的脱敏证据。

先读 AGENTS.md、docs/yanhuo-coder-level4-independent-review-20261219.md、docs/yanhuo-coder-level3-linux-real-20261219.md 第 15 节、docs/yanhuo-coder-level4-desktop-acceptance-20261219.md。上轮 Linux x64 Level 3 已通过 46 项。原测试机临时服务已清理，先核实当前授权的测试机、可用连接和测试依赖。

## 1. 先解决桌面实际携带的远程运行包过旧

- 对照 apps/desktop/src/main/lib/remote-ide-connector.ts 的 resolveRuntimeLocations、apps/desktop/scripts/copy-remote-host-service.ts 和 packages/host-service/scripts/level3-linux-stage.ts。现有 Desktop 的 dist/resources/remote-host 和已安装 IDE 的 host-service.js 都是旧哈希 1f667f6f…，缺少双引擎接口。
- 从 paradev-build 构建完整开发版 IDE 和独立测试运行包。按实际依赖构建 Host、Worker、迁移、模板、pty-daemon、Linux 兼容 node-pty 等资源。使用 yanhuo-coder/dist-candidate-20261219/linux-x64/yanhuo 与对应 manifest。支持自动发现或在目标机器显式配置独立 CLI，确认真正启动的是 yanhuo acp。
- 核验构建输出、Electron 选中的资源、远端最终文件与实际运行路径及 SHA-256。对照独立复验报告的新哈希。若源码有变化，解释差异并对新产物重跑相应用例。显式路径错误或远端缓存旧版必须报错或正确更新，不得回退旧包。增加防止打包带入过期 Host 的回归测试。
- 联调脚本只用全新隔离目录。修复 stage 的 --out-dir 和 preflight 的 LEVEL3_STATE_DIR 可递归删除任意已有目录的问题。只允许清理由本次任务创建、有归属标识、规范化后位于指定测试根目录内且非链接的目录。验证非空无标识目录会被拒绝，哨兵文件保留。停止进程前核对 PID 和启动身份。

## 2. 让真实桌面通过现有通道连接真实 Linux

- 用独立用户数据、状态、数据库和端口启动开发版完整 Electron IDE 与测试 controld。复用现有 SSH、RemoteIdeConnector、鉴权与中继。不要用直接调用 Host 的脚本代替桌面操作。远端只监听回环，使用已有授权的连接。只用回环模拟模型，隔离父环境和凭据。
- 本地项目 A、云端项目 B 使用同名文件和不同随机内容。通过真实桌面选择机器。验证自动切换目录树、编辑保存、Git 状态、分支与 diff、独立终端面板、引擎路径、模型和聊天历史。终端面板必须实际交互执行 pwd、uname 和中文输入，单独记录 CLI 工具执行结果。
- 在桌面触发远端写入，先拒绝再允许。远端独立读回随机标记，确认本机同名文件未变。检查流式消息与工具结果来自目标机器。
- 模拟网络断开、关闭并重开开发版 IDE。分别验证运行中任务继续、待审批保留、重连恢复同一会话、主动取消后进程树退出。核对 machineId、workspaceId、harnessSessionId、历史随机值与会话总数。跨工作区、远端离线必须明确拒绝。确认本机没有替代进程、会话或写入。最后切回本地恢复 A。
- 开展真实 UI 操作前记录构建版本、测试窗口和目标机器，留存关键界面的脱敏截图、远端独立结果与时间线。如果受限于远端授权、登录或连接，明确记录具体阻断点，继续能独立完成的准备和验证。

## 3. 收尾与交付

- 复查独立报告列出的 5 处测试类型错误，按当前接口修复测试夹具，避免通过跳过、放宽断言或关闭类型检查解决。不要覆盖其他 Agent 的改动。跑 Host、Chat Runtime、Desktop 类型检查及相关测试。Windows 运行 ACP 测试时给测试进程临时加入 Git 的 usr/bin 以提供 sleep。新增文案补全全部语言并运行 bun run check:i18n。
- 保留 builtin 默认值。禁止安装或覆盖正式桌面端、使用手机 Web 产物替代 IDE、修改生产环境、调用付费模型、上传密钥或无关数据、git commit/push/reset。结束后只清理自己的临时资源。
- 交付 docs/yanhuo-coder-level4-real-acceptance.md 和脱敏 JSON，逐项标记 PASS、FAIL、BLOCKED、NOT TESTED，附实际哈希与证据。分别报告独立终端、工具命令、Electron 跨机和 Bot 状态。若具备已授权的隔离 Bot 测试通道，可追加验证同一会话接管。未经授权不向真实联系人发送消息，不以 clientId 模拟代替真实 Bot。
