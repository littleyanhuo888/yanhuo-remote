# Yanhuo Remote C3 独立复验

2026-12-23 12:36，北京时间。**有条件通过。建议保留当前正式版，用隔离候选版试用。** Windows 本地与 Linux 云端主流程均有可信实测证据，但本机当前源码仍复现 19 项重点失败，正式更新前应优先查清。

## 本次独立执行

| 范围 | 结果 |
|---|---|
| B3 遗留桌面用例 | linkedPresetGating 15、PageWatcherPopover 31、paradevToolDisplay 5、fetchPendingCloudLaunch 4，合计 55 项通过。单文件诊断预算 60 秒，扫描套件本次合计 5.71 秒 |
| 切换和离线 | 桌面 11 个文件 91 项、workspace-client 50 项通过 |
| Go 控制端 | 禁用测试缓存，155 项通过，含 Level 5 的 20 项和审批并发测试。另有 7 项跳过，排除会写入 Linux 的用例 |
| 其他专项 | useResolveOpenAsChat 27 项、AgentSignInDialog 5 项通过。自定义 Agent 的部分入口仍可能使用旧预设 ID，见[调用链审计](./yanhuo-release-c-independent-audit.md#L295) |
| Git 空值和终端 | git-config-env 单测 7 项通过。继承当前配置且只允许 Git 本地文件协议时，终端套件 10 项报 missing config value GIT_CONFIG_VALUE_0，3 项 POSIX 跳过。只在子进程排除空值占位，交由 preload 清理后，同套件 10 项通过、3 项跳过。建议补齐 Windows 父进程到 Git 子进程的实际传递测试，区分合法空值与缺失值 |

## 正式更新前仍需解决

[全量日志](./rc-c-final-evidence/regression/desktop-full-windows-c2-final.log)是 **C2** 的 9,593 通过、77 失败、1 error。没有把这组数字当成 C3 全量结果。本次针对[分类清单](./rc-c-final-evidence/regression/desktop-full-windows-c2-final-analysis.md)的三个重点组，逐文件复跑当前源码。以下 19 项均失败。

| 类别 | 复现结果与处置 |
|---|---|
| Windows 命令格式和登录状态 | argv 2、buildHostsAddCommand 1、apiBilling 1、switchSignInCommand 5。apiBilling 按父测试计 1 项，内部 2 项不重复计数。需要分清 POSIX 测试假设和 Windows 真实命令行为，以带空格的路径、参数往返及登录状态做原生回归 |
| Electron 主进程阻塞 | no-main-process-blocking 2 项。检测到同步子进程和递归文件操作，涉及 remote-ide-connector、remote-ide-runtime 等。应移出关键路径，重新测部署/重连期间的界面响应。静态检查揭示风险，尚不能据此认定冷启动慢的根因 |
| 浏览器扩展补丁 | electron-chrome-extensions-patch 47 通过、8 失败。需核查候选包实际依赖与补丁，区分文本匹配失效和行为不符。仅凭断言失败无法判定补丁缺失 |

修复后应针对同一最终候选重新跑全量桌面回归，未归类错误单列。当前结果不支持直接宣告正式发布就绪。

## 打包版与云端证据

本次没有重新驱动 Electron、安装、部署、调用付费模型或向外部平台发信。以下是对已有运行记录的交叉核对和独立 SSH 只读复查。

- [Windows 独立 CLI](./rc-c-final-evidence/windows-local-ui-dev/run-c3-final-cli/wlu-report.json)与[内建 ACP](./rc-c-final-evidence/windows-local-ui-dev/run-c3-final-builtin/wlu-report.json)均为 11/11，分别有 37 张截图。两次启动的 app.asar 和 controld 指纹均匹配 C3。记录含真实导入、文件、Git、终端、审批允许与拒绝、重启恢复。登录凭据写入、引擎设置和测试工作区改名使用接口，未测外部 OAuth。独立 CLI 是 Host 子进程，内建模式不要求独立 CLI PID。
- [Linux 与 Bot](./rc-c-final-evidence/c3-final-r2/rc-final-e2e-report.json)14/14。核对工作区、Host PID 1998812、CLI PID 2003598、计数任务 PID 2003711，桌面和 Bot 的会话、审批及运行 turnId 对应。重复审批后工具只执行一次。关闭桌面后四次采样 36、43、50、58，重开时仍 running 且计数 77，取消后停在 108。[原始计数](./rc-c-final-evidence/c3-final-r2/remote-counter-final.log)连续且同一工具 PID，续聊历史双端可见。此前提前结束审批的原因仍未确定，[取证记录](./rc-c-final-evidence/approval-input-forensics.md)披露重开前输入事件留存有限。
- SSH 复查真实机器七个运行文件哈希匹配 C3 记录。编辑与恢复标记各出现一次。原 Host 存活、计数任务已退出，旧 managed-test 仍有 14 个 CLI。本次未停止任何进程。
- 双向热切换各 10 次，复算本地到云端文件树/可操作 P50 约 430/764 ms，反向 330/640 ms。本地到云端最大 3,496 ms。重启后显式首次文件访问记录上界 18.46 秒，暖连接单次 5.21 秒，均未证明 5 秒目标达成。见[分场景报告](./yanhuo-cloud-cold-start-final.md)。

## 产物和工作区

核对 [C3 目录](../paradev-build/apps/desktop/.cache/yanhuo-electron-rc-c3-20261222/) 的 SHA256SUMS，6,699 项零差异。remote-host --repo 检查通过。控制端和 CLI 当前源码指纹匹配，云端测试三份脚本与归档快照一致。没有 resources/app 覆盖目录。安装器 SHA-256 为 `eb13b3dfbc3436fce6eef58d51b6f7262e4611f3ffbb381a3c8f8802322a10a7`。

正式安装 app.asar 与此前指纹相同。复验前后外层 HEAD 为 8ddb284，桌面仓库为 9de33c96e。新增本文前两仓状态条数仍为 121 与 479。本次未修改业务代码或提交 Git。
