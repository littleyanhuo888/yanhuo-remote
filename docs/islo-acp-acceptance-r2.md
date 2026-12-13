# Islo ACP 第二轮独立验收

2026-12-12，Windows x64。**上次列出的 7 项 Islo 问题均通过复验。** 本次范围为 V2 浏览器客户端、主机和本机回环中继。原版桌面 IDE 不属于本次交付，未安装或替换。

## 交付版实测

直接启动仓库 `yanhuo-remote-v2/bin` 下的程序，使用 `web/dist`。测试单独分配回环端口、配对、数据库和配置目录。官方 Islo CLI 0.95.0 安装在 `%LOCALAPPDATA%\Programs\islo\bin`，校验值与第一轮核验的官方程序相同。浏览器测试复用默认配置文件的副本，未写 `cliPath`，即使 CLI 不在当前 PATH 中，主机也能找到它。

| 上次发现 | 本次结果 |
| --- | --- |
| 日常启动文件和配置缺失 | 交付版列出 Islo，浏览器显示 Tier 1 可启动，可创建会话和收到真实回复。默认配置位于 `%USERPROFILE%\.yanhuo-remote\islo\config.json`。 |
| 相对配置目录无法启动 | Web 全程使用相对路径 `--config-dir .\ui-host`，启动和恢复均成功。另用新编译的 hostd 验证不同 cwd 下的相对和绝对路径，两次创建均为 HTTP 200。 |
| 无效 Factory 仍可创建 | 交付版和新编译版均在创建时返回 `islo_factory_denied`，会话列表没有残留。列表仅检查本地安装与配置，访问权限在创建时核验。 |
| 鼠标长按停止失败 | 在真实网页生成长文时，按住红色停止键中心 1.15 秒后释放，未使用 Enter。输入框恢复，Journal 出现一次 `turn_cancelled`，云端回复为 `cancelled` 且状态为 `idle`。 |
| 回复越过下一条用户消息 | 原始 `TestQAReplyStopsAtNextUser` 通过。 |
| 旧空闲快照误判停止成功 | 原始 `TestQACancelStaleIdle` 通过。 |
| 错误中回显合成 Bearer 标记 | 原始 `TestQAErrorRedaction` 通过。 |

## 两段独立云端对话

- **RPC 路径**　run `755cf99e`，ACP 会话 `d2c48e57`。11/11 项通过，用时 46.81 秒。重复提交相同 commandId 后云端只有一条首轮消息。从不同工作目录用相对配置路径重启，恢复后答回 `D7WZRZGU`。取消长文后可继续发送并收到「继续」。
- **浏览器路径**　run `fed83146`，ACP 会话 `578bc270`。首轮收到「收到」，第二轮鼠标长按取消。核实云端停止后重启 hostd，刷新网页，重新打开原会话，历史完整。第三轮未重发代号，准确答回 `R4QNA3PM`。本地 10 条事件顺序及三轮云端终态逐一核对通过。

## V2 全量回归

最终按 Windows 默认临时目录运行 `C:\Go\bin\go.exe test ./... -count=1 -timeout 4m`，退出码 0。13 个有测试的包全部通过，另 4 个包没有测试文件。验收期间通知模块和移动端测试仍在更新，中途的编译和断言失败在最终复跑时均已消失。一次 Windows 临时文件占用导致清理失败，另一次将临时目录放到仓库内时，非仓库目录判断和一个 Windows 命令包装脚本测试失败。上述异常没有在最后使用默认环境的全量测试中复现，未修改业务源码和测试断言。

## 范围和限制

使用 codex 和 openai/gpt-6.2-astra。未覆盖手机真机触控、公网中继、其他模型。回复仍为整轮完成后显示，运行环境为 Islo 远端沙箱。Web 构建通过，JS 和 CSS 与交付目录哈希一致。`npm test` 找到 0 个测试文件，网页结论来自实际浏览器操作。交付的 Go 二进制与当前工作区重建结果哈希不同，已分别验证，验收中未覆盖任何正式文件。

已清除浏览器临时连接并关闭测试进程。两段新建的云端测试对话保留，便于核查。桌面端 `app.asar` 仍为 150,731,233 字节，`controld.exe` 存在，无 `resources/app` 或 `yanhuo-v2-install.json` 残留。

## 本机证据

证据存放在 Git 忽略目录，供当前工作区复查。

- [交付版真实 RPC 报告](../yanhuo-remote-v2/.tmp-test/qa-islo-1212-r2-5f16/islo-e2e-report.md)
- [网页 Journal 与云端对照](../yanhuo-remote-v2/.tmp-test/qa-islo-1212-r2-5f16/ui-check.json)
- [第一轮原始额外测试](../yanhuo-remote-v2/.tmp-test/qa-islo-1212-b3d7/acceptance_test.go) 和 [本次结果](../yanhuo-remote-v2/.tmp-test/qa-islo-1212-r2-5f16/extra-checks.log)
- [最后一次 Go 全量回归](../yanhuo-remote-v2/.tmp-test/qa-islo-1212-r2-5f16/go-default-final.log)
