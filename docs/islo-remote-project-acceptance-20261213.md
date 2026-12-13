# Islo 远程项目验收 · 2026-12-13

**结论为退回修改。** Windows 安装版可连接 Islo 主机、选择目录和创建工作区。项目启动页和工作区的 Islo 页签均不可用，未达到在该项目内选择 Islo 的 Codex 或 Claude Code 进行开发的目标。

## 复现与验收结果

1. 在安装版侧栏点「项目」旁的加号，鼠标选择「打开远程文件夹」。本机连续四次弹窗出现后关闭。改用菜单内 Home、↓、Enter 两次均能继续操作。建议检查菜单关闭、焦点恢复和弹窗打开顺序，并加安装版鼠标交互测试。尚未定位导致关闭的具体事件。
2. 弹窗列出两条「Islo 开发机」。实际主机列表中，新版连接器的 8a17b56… 在线，旧连接器的 92c6ac8… 离线，均为 2.0.12。旧脚本按 Islo 主机名生成 ID，新版按 SSH 配置 ID 生成。保留旧数据，明确迁移映射并对已验证关联的条目去重。不要按显示名合并。
3. 通过在线设备的目录树浏览到 /workspace/yh-qa-a-8c529，就地打开。重新进入后最近目录能回填 A。手动输入 /workspace/yh-qa-b-8c529，项目切换到 B，设备仍为 Islo。两个目录分别用公开示例的本地 Git 历史创建，只放 README 和不同的随机测试文件。未提交或推送。
4. 「打开文件夹」先进入新建工作区页。A 仅注册为项目，工作区数量为 0。B 输入框留空点箭头，进入名为 local 的工作区。远端接口确认 B 只有一个工作区，实际路径为 /workspace/yh-qa-b-8c529，目录存在。应增加清晰的「仅打开文件夹」动作，并明确「本地」指所选设备上的原目录。
5. A 项目启动页中选择 Islo，等待加载结束。B 工作区打开聊天后重复操作。两处均只剩禁用的默认项，报错 `Bundled Islo ACP bridge is unavailable`。没有可选的 Islo Codex 或 Claude Code 具体型号。独立 Claude Code 页签能列出型号，不能作为 Islo 可用证据。
6. A 项目启动页 Yanhuo Coder 只列出「默认」。B 项目聊天中 Yanhuo Coder 显示 glm-5.3-flash，菜单共列 7 个模型，文件和智能体均标注 Islo 开发机。供应商显示内部 ID。请在同一项目统一启动页和聊天的模型发现逻辑、显示名称和选择记忆。
7. 同一用量查询在本机返回数据，在 Islo 主机返回 null。设置页使用本机服务查询，不能据此认定远端会话用量已经接入。

## 修复优先级

- **P0** 查 `paradev-build/packages/host-service/src/chat-v3/isloDesktop.ts` 的 `isloLaunch`。它要求本机可执行文件和配置。对照 `paradev-build/apps/desktop/src/main/lib/remote-ide-runtime.ts` 与 `remote-ide-connector.ts`，远端包和启动环境提供 Yanhuo Coder 等适配器，未提供等价 Islo 桥。远端安装目录检查也未找到 islo-acp。仅复制 Windows exe 或登录资料不能解决 Linux 运行与工作区绑定。
- **P0** 先证明 Islo 对话与所选沙箱、目录能绑定。现有 `yanhuo-remote-v2/cmd/hostd/islo_acp.go` 忽略 ACP cwd。若官方对话只能在另一台沙箱运行，应明确标为「独立沙箱」，另提供能操作所选目录的模型路径。禁止把独立 Claude Code、Yanhuo Coder 的结果算作 Islo 内置模型通过。
- **P1** 修复加号弹窗、历史主机去重、目录就地打开和选择器一致性。入口见 DashboardSidebarWorkspacesHeader、AddProjectMenuItems、OpenRemoteFolderDialog、NewWorkspaceScreen 和 useLaunchModels。

## 测试证据和未覆盖项

- 安装位置为 Windows Programs 下的 YanhuoRemote。app.asar 为 151180423 字节，存在 controld.exe 与 Windows islo-acp.exe，未发现 resources/app 覆盖目录。
- 桌面端连接、运行包、转发、最近目录、模型代理与在线状态测试共 26 项通过。主机模型目录、ACP 与隧道测试共 48 项通过。合计 74 项通过。bun run check:i18n 通过。
- 独立 SSH 只读核对历史测试文件。后缀 16aac113 的 A、B 两个目录首轮及追问输出均匹配各自的随机串。后缀 4176293f 的 A、B 未得到匹配结果。历史测试脚本 tmp-test-remote-model-proof-e2e.ts 指定 yanhuo-coder-acp，直接走聊天接口。历史文件不能证明当前安装版从界面发起模型调用成功。
- 本轮未发送可能消耗模型额度的请求。未验证真实首轮、追问、模型写入、执行以及断线重连和桌面重启。复验应使用独立 SSH 生成的新随机串，不在提示词里提供答案，核对所选目录、另外一个目录及 Windows 本地没有误写。验收目录保留供复测。
