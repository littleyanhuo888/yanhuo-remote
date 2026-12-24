# Yanhuo Remote Release-D 安装准备报告（仅计划与核验，未执行安装）

生成时间：2026-12-24（本地）  
候选：`rc-d2-20261223`  
**本轮没有执行正式安装，没有覆盖 `%LOCALAPPDATA%\Programs\YanhuoRemote`，没有停止或修改现有正式安装。**

---

## 1. 候选包身份

| 项目 | 值 |
|---|---|
| 候选根目录 | `paradev-build/apps/desktop/.cache/yanhuo-electron-rc-d2-20261223/` |
| win-unpacked | `paradev-build/apps/desktop/.cache/yanhuo-electron-rc-d2-20261223/release/win-unpacked/`（约 755 MiB） |
| Windows 安装器 | `paradev-build/apps/desktop/.cache/yanhuo-electron-rc-d2-20261223/release/YanhuoRemote-2.0.12-x64.exe`（约 217 MiB） |
| 安装器大小 | 226,492,631 bytes |
| 安装器 SHA256 | `0523b44b7ecbf5bb29d349db1a1a064a2ca501b029aeb7045427bbd4ac351803` |
| win-unpacked `YanhuoRemote.exe` SHA256 | `b03997d0e3e6e53af7f6dddbc4c524f483d30d759a5ce5e9389435728100392f` |
| `resources/app.asar` SHA256 | `1a44cf98eff5fc875b7993150501945c820b0e3c5f40adfb120b0c5d973d51c6` |
| `resources/resources/bin/controld.exe` SHA256 | `ac5ef2b604afa119e54fdc4c5bbeddd9056c6377dae1e26af1867a1247177a1f` |
| 版本 | YanhuoRemote / `2.0.12` |

候选包核验：**58/58 PASS，6699 个 SHA256SUMS 文件全部一致**。证据：`docs/rc-d-final-evidence/run-d1-20261223/build/release-d2-candidate-verification.json`。

关键真实性检查均已通过：

- `app.asar` 为 **148,307,025 bytes**，大于 50MB；
- `resources/app` 目录不存在， Electron 不会被降级到目录型 payload；
- `yanhuo-v2-install.json` 不存在，未混入手机网页版安装标记；
- asar 内含真实 renderer entry `dist/renderer/index.html`；
- remote-host runtime、host-service、pty-daemon、builtin ACP、controld、islo-acp 与 BUILD-MANIFEST 哈希一致；
- 最终 asar 内 `electron-chrome-extensions@4.10.0` 的 CJS/ESM/preload 字节与工作区 patched install 完全一致。

## 2. 当前正式安装目录的只读盘点

目标目录：`C:\Users\华为\AppData\Local\Programs\YanhuoRemote`

只读核验结果：

| 项目 | 当前状态 |
|---|---|
| 目录是否存在 | 是 |
| `YanhuoRemote.exe` | 存在，246,024,192 bytes，SHA256 `b03997d0e3e6e53af7f6dddbc4c524f483d30d759a5ce5e9389435728100392f` |
| `resources/app.asar` | 存在，147,922,681 bytes，SHA256 `aa67e2d2d41d6459ea7c7c02c963c804b6b4e53e77b82e59b91d6105dcfed6af` |
| `resources/app` | **不存在** |
| `resources/yanhuo-v2-install.json` | **不存在** |
| `resources/resources/bin/controld.exe` | 存在，SHA256 `dcde414c33230283cbd81f857746a725981d53b345a21eb61195463683e183c3` |

解释：

1. 当前正式安装仍是完整桌面 IDE 形态，不是手机网页版降级形态。
2. 当前安装的 `YanhuoRemote.exe` 与 rc-d2 候选的主 executable 字节相同；这通常表示 Electron 外壳版本一致。
3. 当前安装的 `app.asar` 与 `controld.exe` 和 rc-d2 不同，因此它不是本次验收的 Release-D 版本。
4. 目录中已有大量历史 `resources.original-backup-*` 与 `desktop-update-*` 备份/暂存目录。安装前应评估磁盘空间；这些历史目录归属明确前本轮不擅自删除。

## 3. 安装脚本适配性

合法脚本：`yanhuo-remote-v2/scripts/install-original-ui-localmode.ps1`。  
被硬封死的危险脚本：`yanhuo-remote-v2/scripts/install-desktop-package.ps1`。

### 3.1 已确认的保护

`install-original-ui-localmode.ps1` 具备以下保护：

- 只允许来源位于 `paradev-build/apps/desktop/release` 或 `apps/desktop/.cache/*/release/win-unpacked`；
- 明确拒绝 legacy `release\latest` 路径；
- 要求 `app.asar > 50MB`；
- 要求 `YanhuoRemote.exe`、controld、control-plane manifest、remote-host runtime 等关键文件存在；
- 拒绝 `resources/app` 与 `yanhuo-v2-install.json`；
- 若本机有 bun 与检查脚本，会执行 `check-remote-host-runtime.ts --release ... --repo --linux`；
- 使用 `.desktop-install.lock`、独立 staging 目录、robocopy、hash 复核、备份与失败回滚；
- 替换前仅停止路径精确匹配当前安装目录的 `YanhuoRemote` / `controld` 进程。

`install-desktop-package.ps1` 已在目标为 `%LOCALAPPDATA%\Programs\YanhuoRemote` 时立即 throw；不得绕过。

### 3.2 适配性限制（必须知情）

该脚本只替换：

- `resources/` 目录；
- 顶层 `YanhuoRemote.exe`。

它不完整替换 Electron 运行时 DLL、`Uninstall YanhuoRemote.exe`、locales、snapshot 等顶层文件。对 rc-d2 而言，当前正式安装的 `YanhuoRemote.exe` 与候选字节一致，因此该限制在本机当前升级路径中可接受；但如果未来候选更新 Electron runtime 或顶层二进制，必须使用完整 NSIS 安装器或扩展脚本做全文件同步，不能继续只复制 resources/exe。

## 4. 推荐安装前检查清单

在获得用户明确授权并决定安装前，建议按顺序执行：

1. **再次核验候选哈希**：安装器、win-unpacked `YanhuoRemote.exe`、`resources/app.asar`、controld 必须与第 1 节一致。
2. **确认候选未被重建/覆盖**：rc-d2 目录的 BUILD-MANIFEST `builtAt` 应为 `2026-12-23T17:40:51.036Z`。
3. **关闭 YanhuoRemote**：允许脚本停止路径精确匹配的安装目录进程；不要手工结束归属不明进程。
4. **备份当前版本**：至少完整复制当前 `resources/` 与 `YanhuoRemote.exe` 到安装目录外；更稳妥是备份整个 `Programs\YanhuoRemote` 目录。不要只依赖脚本在原地创建的 backup。
5. **检查磁盘空间**：候选 win-unpacked 约 755 MiB、安装器约 217 MiB；现有目录还含大量历史 backup，建议至少预留 3-5 GB 并用资源管理器或 `du` 实测。
6. **确认无手机网页版残留**：目标 `resources/app` 与 `resources/yanhuo-v2-install.json` 必须不存在；若存在，先停止并按备份流程人工处理，不要用 V2 脚本继续覆盖。
7. **记录当前 hash**：安装前把当前 `app.asar`、controld、`YanhuoRemote.exe` hash 写入安装记录，便于回滚核验。
8. **准备回退包/备份路径**：明确如果启动失败应恢复哪一个 `resources.original-backup-*` 或外部备份；不要临场猜测。

## 5. 建议安装命令（仅供未来授权后执行）

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass `
  -File "D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\yanhuo-remote-v2\scripts\install-original-ui-localmode.ps1" `
  -BuiltDir "D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\paradev-build\apps\desktop\.cache\yanhuo-electron-rc-d2-20261223\release\win-unpacked"
```

注意：本报告**没有执行**该命令。若使用 NSIS 安装器，也必须先确认安装器 hash 与第 1 节一致，并理解它会执行自己的安装/替换语义；项目红线指定的受控路径仍是上述 PowerShell 脚本。

## 6. 安装后验证步骤

安装完成后建议立即进行以下只读/低风险验证：

1. 文件形态：
   - `resources/app.asar` 存在且 SHA256 为 `1a44cf98…51c6`；
   - `resources/app` 不存在；
   - `resources/yanhuo-v2-install.json` 不存在；
   - controld SHA256 为完整值 `ac5ef2b604afa119e54fdc4c5bbeddd9056c6377dae1e26af1867a1247177a1f`。
2. 启动真实桌面，确认 renderer 来自 `file:///.../resources/app.asar/dist/renderer/index.html`，不是远程 web URL 或 `resources/app`。
3. 用 `--remote-debugging-port` 或 CDP 仅读检查版本、agent engine、host-service/controld 进程路径。
4. 本地冒烟：打开一个测试项目、编辑保存文件、查看 Git diff、打开终端执行 `echo`。
5. Yanhuo Coder 冒烟：分别确认 standalone CLI 与 builtin ACP 配置入口指向预期 binary/bundle，不混用身份。
6. 云端冒烟：连接已有隔离 Linux host，确认 remote runtime hash 与候选 `5b2264fc699253559d4c2c3f48247d37ae04081dd151720680b31e3115780724` 匹配，文件树和终端来自远端。
7. Bot 冒烟：只读 `/status` 查看同一会话；不要未经确认触发真实外部消息或付费模型。

## 7. 回退建议

若安装后无法启动、出现白屏、controld 不启动或远程连接不可恢复：

1. 立即停止再次安装/覆盖；
2. 保留失败状态下的日志与 `resources` 哈希，不要先删除证据；
3. 关闭 YanhuoRemote；
4. 将安装前外部备份的 `resources/` 与 `YanhuoRemote.exe` 复制回安装目录；若使用脚本内 backup，必须确认 backup hash 是安装前记录的版本；
5. 再次确认 `resources/app` 不存在、`app.asar` 为旧版预期 hash；
6. 启动验证本地 IDE 可用后，再分析 rc-d2 失败原因。

如果回退也失败，优先使用原始 NSIS 安装器或完整安装目录备份恢复，不要尝试把 `yanhuo-remote-v2/web` 手机网页版放入桌面目录作为临时替代——这会触犯最高优先级红线并造成 Electron 忽略 `app.asar`。

## 8. 安装建议结论


### 8.1 独立深审后的补充条件

第二轮独立深审没有推翻“可以准备受控安装”的结论，但增加以下知情条件：

1. remote connector 凭据 JSON 当前未设置 restrictive 文件权限；Windows 用户 profile ACL 有缓解，但这不是理想最终态。若本机共享账号/高威胁模型适用，应先接受该残余风险或等待后续补丁版本。
2. standalone CLI 验收使用的是 2026-12-19 构建（manifest 记录 dirty tree）。如果安装目的包括验证“本轮新 CLI artifact”，则当前 rc-d2 桌面包不包含该证明。
3. 冷启动云端首次文件访问约 18.1s，terminal/agent 面板恢复未完整测量；这些不是安装阻断项，但应在灰度记录中继续观察。
4. 审计期间发现 host-service 测试可能在本仓库留下 `packages/host-service/undefined/worktrees` 残渣；这与正式安装目录无关，但说明发布机并非完全静默。

在仅考虑本机 Windows 正式安装路径、并接受 Release-D 最终报告列出的性能与平台残余限制时：**可以准备安装 rc-d2**。

但建议把它定义为“受控正式安装”而不是无回退的大规模推送：

- 先外部备份；
- 使用上面的受控脚本；
- 安装后完成第 6 节验证；
- 保留 rc-d2 构建目录与证据至少到确认稳定；
- 在 Git 提交整理完成前，不要把源码基线当作已入库的不可变 release tag。

