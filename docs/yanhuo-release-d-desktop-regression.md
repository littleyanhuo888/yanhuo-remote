# Yanhuo Remote Release-D 桌面全量回归报告

## 最终结论

**PASS：9720 个测试、923 个文件，9712 pass / 8 skip / 0 fail / 0 error，exit=0。**

| 项目 | 值 |
|---|---|
| 工作目录 | `/d/我下载的/vibe coding/远程访问Windows临时魔改版/yanhuo remote/paradev-build/apps/desktop` |
| 原始命令 | `bun test` |
| 开始 UTC | 2026-12-23T17:16:43Z |
| 结束 UTC | 2026-12-23T17:20:07Z |
| 执行耗时 | 204s |
| 原始日志 | `/d/我下载的/vibe coding/远程访问Windows临时魔改版/yanhuo remote/docs/rc-d-final-evidence/run-d1-20261223/desktop-full-windows-d1-final.log` |
| exit code | 0 |
| expect calls | 74790 |
| Git HEAD | `9de33c96e7ded78a35d64b7120466a99ec6b1004`（branch: HEAD） |


## 覆盖边界与套外测试披露

本节 `bun test` 数字仅覆盖 `paradev-build/apps/desktop` 工作区自身的 923 个测试文件；它**不**表示 `paradev-build/packages/*` 下每一个包级测试文件都在 Windows 上全绿。

独立复跑 `packages/agent-setup/src/shell-wrappers.test.ts` 的当前结果为 **22 pass / 11 fail / 33 total，exit=1**。逐项分类见 `docs/rc-d-final-evidence/run-d1-20261223/shell-wrappers-windows-classification.json`：

- 6 项直接依赖已被移除的 managed-binary 配置；当前 fork `AGENT_SETUP_TARGETS=[]`，生产代码正确不生成 claude/codex shim，属于过期夹具；
- 3 项 bash 环境恢复集成测试依赖 Windows 测试进程 PATH 中不存在的 `bash`，属于 POSIX 平台覆盖边界；
- 1 项 special-character bash 测试在行为断言前因 fixture 未创建父目录而失败，且同样依赖过期 managed-binary/bash 前提；
- 1 项 fish Windows 路径断言与本套件自己的 fish escaping 测试矛盾，属于过期/错误夹具；
- zsh 集成测试在 zsh 不存在时会早退并通过，不能视为 Windows 上真实 zsh 行为覆盖。

这些失败**不是 Release-D 引入的桌面回归**，不影响 Windows cmd/PowerShell/ConPTY 证据，也不包含在上方 9712/8/0/0 的 desktop suite 计数中；但它们是跨平台包级测试债，后续应适配空 managed-binary 配置并在 Linux/macOS 上补跑 POSIX shell 覆盖。

## 迭代透明记录

| 轮次 | 结果 | 说明 |
|---|---|---|
| 1 | 9703 pass / 8 skip / 1 fail / 1 error; RendererRouter fault-injection child timeout | iteration summary preserved in desktop-full-windows-d1-attempt1-summary.md |
| 2 | 9708 pass / 8 skip / 1 fail / 1 error; renderer architecture scan timeout | `docs/rc-d-final-evidence/run-d1-20261223/desktop-full-windows-d1-attempt2.log` |
| 3 | 9709 pass / 8 skip / 0 fail / 1 error; obsolete node-pty source patch guard ENOENT | `docs/rc-d-final-evidence/run-d1-20261223/desktop-full-windows-d1-attempt3.log` |
| 4 | 9712 pass / 8 skip / 0 fail / 0 error; exit=0 | `docs/rc-d-final-evidence/run-d1-20261223/desktop-full-windows-d1-final.log` |

## 19 项重点失败最终状态

**19/19 FIXED。** 状态统计：`{"FIXED":19}`。

| 测试 | 最终状态 | 观测 |
|---|---|---|
| no new main-process blocking call sites > sync subprocess (execSync/spawnSync/execFileSync) | FIXED | pass |
| no new main-process blocking call sites > sync recursive fs (rmSync/cpSync) | FIXED | pass |
| parseLaunchCommandString / joinCommandArgsWithEnv > quotes env values that need shell protection | FIXED | pass |
| parseLaunchCommandString / joinCommandArgsWithEnv > round-trips representative editable launch commands | FIXED | pass |
| buildHostsAddCommand > quotes the target so the shell passes it to ssh as one word | FIXED | pass |
| preserves login shell status with isolated module mocks | FIXED | pass |
| switchSignInCommand > keeps dirs with spaces pasteable | FIXED | pass |
| switchSignInCommand > neutralizes command substitution in the config dir | FIXED | pass |
| switchSignInCommand > neutralizes backticks in the config dir | FIXED | pass |
| switchSignInCommand > escapes an embedded single quote in the config dir | FIXED | pass |
| switchSignInCommand > neutralizes a double quote in the config dir | FIXED | pass |
| cjs bundle > an extension message must come from the extension it names | FIXED | pass |
| cjs bundle > activeTab starts only from a click on the extension's button or menu | FIXED | pass |
| cjs bundle > with no window open, windows.getCurrent fails as in Chrome instead of answering null | FIXED | pass |
| cjs bundle > menu items are announced on each change, update edits one, and restored items come back unannounced | FIXED | pass |
| esm bundle > an extension message must come from the extension it names | FIXED | pass |
| esm bundle > activeTab starts only from a click on the extension's button or menu | FIXED | pass |
| esm bundle > with no window open, windows.getCurrent fails as in Chrome instead of answering null | FIXED | pass |
| esm bundle > menu items are announced on each change, update edits one, and restored items come back unannounced | FIXED | pass |

## C2 77 项历史失败逐项映射

统计：**19 FIXED / 43 TEST-FIXTURE-FIXED / 6 PLATFORM-SPECIFIC / 9 REPLACED-WITH-EQUIVALENT-COVERAGE / 0 STILL-FAILING / 0 NOT-RUN**。

| C2 分组 | 测试 | Release-D 状态 | 最终观测 |
|---|---|---|---|
| fixed_outdated_open_as_chat | opensInChat > yanhuo-coder stays in the terminal and never reads the setting | REPLACED-WITH-EQUIVALENT-COVERAGE | not-observed |
| fixed_outdated_open_as_chat | opensInChat > islo stays in the terminal and never reads the setting | REPLACED-WITH-EQUIVALENT-COVERAGE | not-observed |
| fixed_outdated_open_as_chat | opensInChat > gemini stays in the terminal and never reads the setting | REPLACED-WITH-EQUIVALENT-COVERAGE | not-observed |
| fixed_outdated_open_as_chat | opensInChat > vibe stays in the terminal and never reads the setting | REPLACED-WITH-EQUIVALENT-COVERAGE | not-observed |
| fixed_outdated_open_as_chat | opensInChat > every chat preset is a built-in agent | REPLACED-WITH-EQUIVALENT-COVERAGE | not-observed |
| main_process_blocking_real_concern | no new main-process blocking call sites > sync subprocess (execSync/spawnSync/execFileSync) | FIXED | pass |
| main_process_blocking_real_concern | no new main-process blocking call sites > sync recursive fs (rmSync/cpSync) | FIXED | pass |
| posix_build_packaging_tests | build-bundled-pdev > extracts the pdev folder from a release tarball | PLATFORM-SPECIFIC | skip |
| posix_build_packaging_tests | build-bundled-pdev > downloads the release archive and checks its SHA-256 | PLATFORM-SPECIFIC | skip |
| posix_build_packaging_tests | build-bundled-pdev > downloads again when a cached bundle was not verified with the pinned SHA-256 | PLATFORM-SPECIFIC | skip |
| posix_build_packaging_tests | patch-dev-protocol workspace resolution > derives the worktree path without the apps/desktop suffix | TEST-FIXTURE-FIXED | pass |
| posix_build_packaging_tests | patch-dev-protocol workspace resolution > prefers the prod DB display name and sanitizes it for the bundle name | TEST-FIXTURE-FIXED | pass |
| posix_build_packaging_tests | bundled CLI > installs an executable managed shim into the terminal bin directory | TEST-FIXTURE-FIXED | pass |
| posix_build_packaging_tests | bundled pdev > installs a managed pdev shim next to the superset shim | TEST-FIXTURE-FIXED | pass |
| windows_fs_hostdb | getWorkspaceNameFromHostDbs > returns the renamed title for the worktree path from any org DB | TEST-FIXTURE-FIXED | pass |
| windows_fs_hostdb | getWorkspaceNameFromHostDbs > resolves a saved path alias and reads later workspace renames | TEST-FIXTURE-FIXED | pass |
| windows_fs_hostdb | getWorkspaceNameFromHostDbs > skips unreadable DBs, stray files, and blank names | TEST-FIXTURE-FIXED | pass |
| shell_quoting_crossplatform_risk | parseLaunchCommandString / joinCommandArgsWithEnv > quotes env values that need shell protection | FIXED | pass |
| shell_quoting_crossplatform_risk | parseLaunchCommandString / joinCommandArgsWithEnv > round-trips representative editable launch commands | FIXED | pass |
| shell_quoting_crossplatform_risk | buildHostsAddCommand > quotes the target so the shell passes it to ssh as one word | FIXED | pass |
| shell_quoting_crossplatform_risk | preserves login shell status with isolated module mocks | FIXED | pass |
| shell_quoting_crossplatform_risk | switchSignInCommand > keeps dirs with spaces pasteable | FIXED | pass |
| shell_quoting_crossplatform_risk | switchSignInCommand > neutralizes command substitution in the config dir | FIXED | pass |
| shell_quoting_crossplatform_risk | switchSignInCommand > neutralizes backticks in the config dir | FIXED | pass |
| shell_quoting_crossplatform_risk | switchSignInCommand > escapes an embedded single quote in the config dir | FIXED | pass |
| shell_quoting_crossplatform_risk | switchSignInCommand > neutralizes a double quote in the config dir | FIXED | pass |
| renderer_architecture_portability_timeouts | production renderer roots cannot bypass RendererRouter | TEST-FIXTURE-FIXED | pass |
| renderer_architecture_portability_timeouts | every production failure boundary is included in the renderer audit | TEST-FIXTURE-FIXED | pass |
| renderer_architecture_portability_timeouts | root failures retain real translation context and report the original error | REPLACED-WITH-EQUIVALENT-COVERAGE | not-observed |
| renderer_architecture_portability_timeouts | per-window organization > no unallowlisted reader of the session's active organization | TEST-FIXTURE-FIXED | pass |
| posix_path_expectations | resolvePath > home directory expansion > expands ~ to home directory | TEST-FIXTURE-FIXED | pass |
| posix_path_expectations | resolvePath > relative paths > resolves relative path against cwd | TEST-FIXTURE-FIXED | pass |
| posix_path_expectations | resolvePath > relative paths > resolves ./prefixed path against cwd | TEST-FIXTURE-FIXED | pass |
| posix_path_expectations | resolvePath > relative paths > resolves ../prefixed path against cwd | TEST-FIXTURE-FIXED | pass |
| posix_path_expectations | resolvePath > combined expansion > expands ~ then resolves (already absolute after expansion) | TEST-FIXTURE-FIXED | pass |
| posix_path_expectations | resolvePath > wrapper character stripping > handles wrappers combined with ~ expansion | TEST-FIXTURE-FIXED | pass |
| posix_path_expectations | resolvePath > wrapper character stripping > handles wrappers combined with relative paths | TEST-FIXTURE-FIXED | pass |
| posix_path_expectations | resolvePath guards against process.cwd() fallback > a relative path with a cwd resolves correctly | TEST-FIXTURE-FIXED | pass |
| posix_path_expectations | pathIsMissing > a stat failure that is not absence does not count as missing | TEST-FIXTURE-FIXED | pass |
| macos_or_unix_socket_specific | findTranscriberBinary > uses the packaged copy in a release build | TEST-FIXTURE-FIXED | pass |
| macos_or_unix_socket_specific | preserves existing short socket paths | PLATFORM-SPECIFIC | skip |
| macos_or_unix_socket_specific | long worktree homes get isolated sockets within Darwin's limit | PLATFORM-SPECIFIC | skip |
| macos_or_unix_socket_specific | detectGit on macOS > reports git from the Command Line Tools | TEST-FIXTURE-FIXED | pass |
| macos_or_unix_socket_specific | detectGit on macOS > passes on the reason when the tools exist but git refuses to run | TEST-FIXTURE-FIXED | pass |
| macos_or_unix_socket_specific | macOS looks in Chrome's and Chromium's folders, system-level first | TEST-FIXTURE-FIXED | pass |
| symlink_or_chmod_windows_environment | rejects a preexisting symlink or shared socket directory | PLATFORM-SPECIFIC | skip |
| symlink_or_chmod_windows_environment | writeAttachmentsIntoWorktree > reports which source is missing, a folder or unreadable, before writing anything | TEST-FIXTURE-FIXED | pass |
| symlink_or_chmod_windows_environment | pathIsMissing > a symlink to a deleted target is missing | TEST-FIXTURE-FIXED | pass |
| symlink_or_chmod_windows_environment | removing a turned-off extension fails when its files cannot be deleted | TEST-FIXTURE-FIXED | pass |
| symlink_or_chmod_windows_environment | state that cannot be read is left as is, and no onInstalled fires on a guess | TEST-FIXTURE-FIXED | pass |
| symlink_or_chmod_windows_environment | a changed, added, missing or symlinked file turns a signed extension off | TEST-FIXTURE-FIXED | pass |
| symlink_or_chmod_windows_environment | an install with no record turns off when it holds a symlink | TEST-FIXTURE-FIXED | pass |
| symlink_or_chmod_windows_environment | a version folder that is a symlink is never loaded | TEST-FIXTURE-FIXED | pass |
| symlink_or_chmod_windows_environment | installedExtensionIds > is empty when the install folder does not exist, and throws when it cannot be read | TEST-FIXTURE-FIXED | pass |
| symlink_or_chmod_windows_environment | auth token storage > atomically stores credentials only in the test Paradev home | TEST-FIXTURE-FIXED | pass |
| symlink_or_chmod_windows_environment | auth token storage > quarantines a symlink without modifying its target | TEST-FIXTURE-FIXED | pass |
| symlink_or_chmod_windows_environment | auth token storage > does not report sign-out when the credential cannot be cleared | TEST-FIXTURE-FIXED | pass |
| browser_extension_patch_assertions | cjs bundle > an extension message must come from the extension it names | FIXED | pass |
| browser_extension_patch_assertions | cjs bundle > activeTab starts only from a click on the extension's button or menu | FIXED | pass |
| browser_extension_patch_assertions | cjs bundle > with no window open, windows.getCurrent fails as in Chrome instead of answering null | FIXED | pass |
| browser_extension_patch_assertions | cjs bundle > menu items are announced on each change, update edits one, and restored items come back unannounced | FIXED | pass |
| browser_extension_patch_assertions | esm bundle > an extension message must come from the extension it names | FIXED | pass |
| browser_extension_patch_assertions | esm bundle > activeTab starts only from a click on the extension's button or menu | FIXED | pass |
| browser_extension_patch_assertions | esm bundle > with no window open, windows.getCurrent fails as in Chrome instead of answering null | FIXED | pass |
| browser_extension_patch_assertions | esm bundle > menu items are announced on each change, update edits one, and restored items come back unannounced | FIXED | pass |
| native_messaging_posix_fake_host | a host is found only for an extension its manifest allows | TEST-FIXTURE-FIXED | pass |
| native_messaging_posix_fake_host | a host starts with the extension's origin in its own folder and echoes queued messages | TEST-FIXTURE-FIXED | pass |
| native_messaging_posix_fake_host | unloading the extension stops its hosts without touching another context's | TEST-FIXTURE-FIXED | pass |
| native_messaging_posix_fake_host | a host that stops reading is stopped instead of buffering without limit | TEST-FIXTURE-FIXED | pass |
| native_messaging_posix_fake_host | a host that closes its input ends the port and is stopped | TEST-FIXTURE-FIXED | pass |
| native_messaging_posix_fake_host | a host that cannot start says why | TEST-FIXTURE-FIXED | pass |
| stale_or_fixture_tests | resolvePresetIconKey > infers the icon from command paths for unlinked presets | TEST-FIXTURE-FIXED | pass |
| stale_or_fixture_tests | resolveScreenshotsDir > a machine with no screenshots folder gets the Paradev one | REPLACED-WITH-EQUIVALENT-COVERAGE | not-observed |
| stale_or_fixture_tests | parseAuthDeepLink > redeems a community ticket only with the originating desktop proof | TEST-FIXTURE-FIXED | pass |
| stale_or_fixture_tests | names an existing session by the title its host reports | TEST-FIXTURE-FIXED | pass |
| misc_platform_or_environment | telemetryGatedTransport > reads the setting for every envelope, so sessions stop once it is off | REPLACED-WITH-EQUIVALENT-COVERAGE | not-observed |
| misc_platform_or_environment | isValidWindowState > valid window states > should accept MAX_SAFE_INTEGER dimensions | REPLACED-WITH-EQUIVALENT-COVERAGE | not-observed |

## 8 个 skip 的范围说明

- build-bundled-pdev > extracts the pdev folder from a release tarball
- build-bundled-pdev > downloads the release archive and checks its SHA-256
- build-bundled-pdev > downloads again when a cached bundle was not verified with the pinned SHA-256
- preserves existing short socket paths
- long worktree homes get isolated sockets within Darwin's limit
- bounds socket paths even when TMPDIR is too long
- rejects a preexisting symlink or shared socket directory
- pathIsMissing > a stat failure from an overlong path does not count as missing

这些均为 POSIX/macOS 权限、socket 路径或发行包 tar/exec-bit 专项用例。Windows 可执行的哈希完整性、本地目录复制、junction/ACL 权限拒绝、named-pipe 和清理路径已在同一最终套件内通过；没有为了提高通过率新增宽泛 skip。

## 原 1 个执行级 error 的处理

当前产品使用 @lydell/node-pty 精简预编译分发，不包含旧补丁源码树；darwin 预编译 helper 二进制也未携带 task_set_exception_ports。旧 guard 在当前依赖架构下不可能通过，且以模块加载错误而非普通断言呈现。

处理证据：`docs/rc-d-final-evidence/run-d1-20261223/pty-crash-port-distribution-analysis.md`。macOS crash-port 限制作为残余平台风险披露，不计入 Windows Release-D 已修复项。

## 防制造 PASS 交叉检查

- 静态主进程阻塞 ratchet 未提高；两项守护测试在最终套件通过。
- RendererRouter fault-injection 未删除真实 Lingui 编译宏，拆分为六个独立行为后全部通过。
- renderer-safety 的路径/扫描优化做了阳性对照：注入 RouterProvider 违规文件后审计精确报警，清除后复绿（`renderer-safety-positive-control.log`）。
- Bun 末尾失败汇总重复计数由 `map-release-d-regression.mjs` 按首次详细执行段处理；最终 authoritativeFailureCount=0。
