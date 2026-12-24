# Yanhuo Remote Release-D：19 项重点失败逐项结案

## 总结论

**19/19 FIXED。** 这些结果均来自最终完整桌面 `bun test`（9712 pass / 8 skip / 0 fail / 0 error），不是只用局部文件测试替代。

| 分组 | 数量 | 最终状态 |
|---|---:|---|
| main_process_blocking_real_concern | 2 | FIXED |
| shell_quoting_crossplatform_risk | 9 | FIXED |
| browser_extension_patch_assertions | 8 | FIXED |

## A. Electron 主进程阻塞（2/2 FIXED）

- `remote-ide-connector.ts` 与 `remote-ide-runtime.ts` 的同步子进程、递归复制/删除、大目录遍历已改为异步子进程、`fs/promises`、有界并发和可取消生命周期。
- 静态 ratchet 没有提高，最终两项 guard 均通过；另以事件循环延迟探针和真实 Linux 连接路径做交叉验证。
  - no new main-process blocking call sites > sync subprocess (execSync/spawnSync/execFileSync) — **FIXED**
  - no new main-process blocking call sites > sync recursive fs (rmSync/cpSync) — **FIXED**

## B. Windows Shell 命令、登录状态与参数传递（9/9 FIXED）

- 本地 Windows argv 与远端 POSIX shell 序列化已分离；能通过 executable+argv+env 执行的路径不再依赖可复制 shell 文本。
- SSH 主机指引、Claude/Codex 登录切换、API billing 配置、中文/空格/引号/反斜杠/空字符串、成功/失败/取消退出码均有真实子进程或真实 ConPTY 对照。
- 测试未修改真实用户登录状态，未污染真实 Git 凭据。
  - parseLaunchCommandString / joinCommandArgsWithEnv > quotes env values that need shell protection — **FIXED**
  - parseLaunchCommandString / joinCommandArgsWithEnv > round-trips representative editable launch commands — **FIXED**
  - buildHostsAddCommand > quotes the target so the shell passes it to ssh as one word — **FIXED**
  - preserves login shell status with isolated module mocks — **FIXED**
  - switchSignInCommand > keeps dirs with spaces pasteable — **FIXED**
  - switchSignInCommand > neutralizes command substitution in the config dir — **FIXED**
  - switchSignInCommand > neutralizes backticks in the config dir — **FIXED**
  - switchSignInCommand > escapes an embedded single quote in the config dir — **FIXED**
  - switchSignInCommand > neutralizes a double quote in the config dir — **FIXED**

## C. 浏览器扩展补丁验证（8/8 FIXED）

- 根因不是补丁缺失：Windows CRLF checkout 使 LF-only 文本断言/bundle 提取失败；补丁字节确实由 Bun 应用。
- 验证已升级为语义/行为检查：sender 扩展身份、activeTab 授权顺序、无窗口时 windows.getCurrent、context menu restore/update、preload storage 隔离及依赖/lock/patch tag 一致性。
- 最终打包 asar 还会由候选包核验脚本比对扩展文件、`.bun-tag` 与关键补丁 marker。
  - cjs bundle > an extension message must come from the extension it names — **FIXED**
  - cjs bundle > activeTab starts only from a click on the extension's button or menu — **FIXED**
  - cjs bundle > with no window open, windows.getCurrent fails as in Chrome instead of answering null — **FIXED**
  - cjs bundle > menu items are announced on each change, update edits one, and restored items come back unannounced — **FIXED**
  - esm bundle > an extension message must come from the extension it names — **FIXED**
  - esm bundle > activeTab starts only from a click on the extension's button or menu — **FIXED**
  - esm bundle > with no window open, windows.getCurrent fails as in Chrome instead of answering null — **FIXED**
  - esm bundle > menu items are announced on each change, update edits one, and restored items come back unannounced — **FIXED**

## 机器可读明细

见 `docs/yanhuo-release-d-19-issues.json` 与 `docs/rc-d-final-evidence/run-d1-20261223/regression-map-priority19-final.json`。
