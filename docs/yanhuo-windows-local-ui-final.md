# Yanhuo Remote Release-C Windows 本地完整 UI 最终验收

日期：2026-12-22  
最终候选包：`paradev-build/apps/desktop/.cache/yanhuo-electron-rc-c3-20261222/`  
结论：**PASS**（standalone CLI 模式 11/11 PASS；内建 builtin ACP 模式 11/11 PASS）

## 1. 权威运行

| 运行 | 引擎 | 结果 | 报告 |
| --- | --- | --- | --- |
| `run-c3-final-cli` | standalone `yanhuo.exe acp` | **11/11 PASS，overall=PASS** | `docs/rc-c-final-evidence/windows-local-ui-dev/run-c3-final-cli/wlu-report.json` |
| `run-c3-final-builtin` | packaged logical resource `resources/bin/yanhuo-coder-acp.mjs`（Windows win-unpacked 物理路径为 `resources/resources/bin/yanhuo-coder-acp.mjs`） | **11/11 PASS，overall=PASS** | `docs/rc-c-final-evidence/windows-local-ui-dev/run-c3-final-builtin/wlu-report.json` |

两轮均使用隔离 HOME、真实 packaged `YanhuoRemote.exe`、真实 Electron UI、Windows 原生文件夹选择框和 loopback mock model。未调用付费模型，未接触真实外部消息平台。

## 2. 真实性边界

通过项不是 Host API 冒充：

- 项目导入均通过 UI 点击“打开项目”，并由 UIAutomation 驱动 Windows 原生 common-item-dialog 选择目录。
- 覆盖普通 Git 仓库、中文路径、带空格路径、空 Git 仓库、两个同名文件项目和重复导入。
- renderer 验证为 `file://...app.asar...`。
- 每轮 launch/relaunch 的 packaged `controld.exe` SHA256 均为 `ac5ef2b604afa119e54fdc4c5bbeddd9056c6377dae1e26af1867a1247177a1f`。
- Host API 除三项明确披露的边界外只用于独立核验最终状态。

明确披露的三项非纯 UI/ fixture 操作：

1. 登录 token 通过 controld 密码登录 + app 自己的 `electronTRPC auth.persistToken` 写入；原因是离线验收环境无法完成外部浏览器 OAuth。后续 shell、恢复、导航均为真实 UI。
2. Yanhuo Coder engine 选择通过 Host 配置 API 设置；该设置不是本阶段 UI 自动化目标。真实进程树另作严格验证。
3. 导入后 harness 通过 `workspace.update` POST 将自动命名的 workspace 改成短唯一名（`wlu-*`），仅用于 sidebar fixture disambiguation；这不是项目导入，也不是被验收的用户交互。`workspace.update` 失败时 harness 只降级为按位置点击，不会把该 API 结果当作 PASS 证据。

## 3. standalone CLI 模式身份

`run-c3-final-cli`：

- engine before：`builtin`；engine after：`cli`。
- resolved CLI：`C:\Users\华为\AppData\Local\YanhuoRcCWindowsUI-C3\home\.yanhuo-coder\bin\yanhuo.exe`。
- probe：ok=true，version=`0.2.0`，sessionCreatable=true。
- chatSessionId：`79deccc2-b211-4ba9-9bc7-32cec946de00`。
- harnessSessionId：`yc-dcde9a75b92016e8`。
- live CLI PID：`9788`，命令行为 `yanhuo.exe acp`。
- 该 PID 是 packaged host-service 的直接子进程；未出现 builtin ACP 子进程。

## 4. builtin 模式身份

`run-c3-final-builtin`：

- engine before/after：`builtin`。
- 没有外部 `yanhuo.exe` 进程。
- builtin agent PID：`27184`。
- 该进程 executable 是 packaged `YanhuoRemote.exe`，命令行精确指向：
  `release/win-unpacked/resources/resources/bin/yanhuo-coder-acp.mjs`。
- chatSessionId：`35b697c7-fb6f-45a1-801d-eecbd03441bd`。
- harnessSessionId：`yc-cacb06a2ec23a88b`。

这证明 builtin 验证不是 standalone CLI 冒充。

## 5. 功能覆盖

两轮均通过：

- 真实 UI 项目导入与工作区创建。
- 文件树、打开、编辑、Ctrl+S 保存。
- 中文文件 `文档/设计.md`。
- 前导空格文件名。
- 多编辑器标签。
- 工作区切换后的恢复。
- UI 右键菜单新建文件、重命名。
- 源仓库不被 worktree 编辑污染。
- Git 状态、diff、分支、worktree 归属。
- Windows 真实终端：输入/输出、中文、多行命令、Ctrl+C、关闭重开、多终端。
- Yanhuo Coder 选择、loopback 模型、流式回复、二轮记忆。
- `write_file` Allow once / Deny。
- `run_command` 审批、cwd probe、中文 probe。
- 流式任务取消。
- 关闭 packaged Electron 后重开，登录、项目、工作区和 chat transcript 恢复。

## 6. 中文乱码修复结论（关键）

C2 审计发现的 builtin `run_command` 中文 transcript 乱码已在 C3 修复并完成 packaged 验证：

| 模式 | exit | cwd probe | CJK probe | transcriptChineseMangled |
| --- | --- | --- | --- | --- |
| standalone CLI | PASS | 精确匹配 worktree | `中文输出测试_WLU` | **false** |
| builtin ACP | PASS | 精确匹配 worktree | `中文输出测试_WLU` | **false** |

builtin transcript 摘录包含：

```text
CMD_RESULT:exit 0 WLU_SYSINFO_START computer=TAFFY ... 中文输出测试_WLU WLU_SYSINFO_END
```

对应源码级回归：`apps/yanhuo-coder-acp` **21 pass / 0 fail / 77 expect calls**，日志 `docs/rc-c-final-evidence/rc-c3-build/yanhuo-coder-acp-tests.log`。

## 7. 轻微观察项（不影响本验收 PASS）

- Windows 文件树右键菜单仍显示“在Finder中显示”，属于上游 macOS 命名残留/本地化 polish 问题；不影响文件操作正确性，但应进入后续 Windows UX 清理。
- 登录与引擎设置的非 UI 边界已在上文明确披露；不把它们冒充为完整用户 OAuth/设置界面验收。

## 8. 证据索引

- CLI 运行日志：`docs/rc-c-final-evidence/windows-local-ui-dev/run-c3-final-cli/wlu-run.log`
- CLI harness jsonl：`docs/rc-c-final-evidence/windows-local-ui-dev/run-c3-final-cli/harness-log.jsonl`
- CLI 截图：`docs/rc-c-final-evidence/windows-local-ui-dev/run-c3-final-cli/screenshots/`
- builtin 运行日志：`docs/rc-c-final-evidence/windows-local-ui-dev/run-c3-final-builtin/wlu-run.log`
- builtin harness jsonl：`docs/rc-c-final-evidence/windows-local-ui-dev/run-c3-final-builtin/harness-log.jsonl`
- builtin 截图：`docs/rc-c-final-evidence/windows-local-ui-dev/run-c3-final-builtin/screenshots/`
- mock model 请求：两轮各自 `mock-model-requests.jsonl`
