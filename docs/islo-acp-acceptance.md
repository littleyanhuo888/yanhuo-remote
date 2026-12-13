# Islo ACP 独立验收记录

2026-12-12，Windows x64。**核心对话链路通过，整体验收暂缓。** 本机已有的 V2 启动文件还不提供 Islo，当前源码也有可重复的启动故障。本次只验收，未替换用户程序或改动业务源码。

## 真实结果

从本次工作区源码构建 `hostd`、`relayd`、`yhctl` 和 Web。使用官方 Islo CLI 0.95.0 的已校验临时副本、本机已有的登录态、独立回环端口和配置目录。使用先前实施时验证过的 codex / openai/gpt-6.2-astra 组合。以下两段对话均由复验新建，未复用实施方的运行结果。

| 验收项 | 证据 |
| --- | --- |
| 构建与回归 | Go 全量 `test ./... -count=1` 中有测试的 11 个包通过，另 3 个包没有测试。Web 的 TypeScript 检查与 Vite 构建成功。`npm test` 找到 0 个测试文件，配置允许空集通过。 |
| 真实 RPC | run `6639b80e`，ACP 会话 `defa9803`。真实端到端用例 10/10 通过，耗时 43.05 秒。相同 commandId 重发只产生一条云端用户消息。重启 hostd、加载原会话后逐字答回 `7VAXD3FX`。取消时云端显示 cancelled、idle，下一轮回复「继续」。 |
| 真实 Web | run `c869e9fa`，ACP 会话 `728170a7`。在浏览器关闭演示模式，选择 Tier 1 的 Islo，发送首轮。重启测试 hostd，刷新网页，原会话及历史可见。第二轮没有重发代号，准确答回 `WGSH4Y36`。两次用 Enter 激活停止按钮，云端均为 cancelled，第一次取消后收到「继续成功」。五轮本地 Journal 与云端状态一致。 |
| 桌面端与清理 | 原有 app.asar 为 150,731,233 字节，controld.exe 存在，未发现 resources/app 或 yanhuo-v2-install.json 残留。验收服务、桥进程和测试 CLI 已退出。两段新建的云端验收对话保留供追溯。 |

仅覆盖上述模型、Windows 和回环中继上的浏览器，未用真机触控或公网环境复测，也未调用其他计费 Agent 逐一聊天。回复为完成后整体显示，执行环境是 Islo 远端沙箱。

## 本机实测发现

1. **现有启动文件未接入。** 在独立配置中运行已有的 `yanhuo-remote-v2/bin/hostd.exe`，即使给它同一份有效的绝对路径配置，`agents.list` 也没有 Islo。新编译的版本可以列出。默认 `%USERPROFILE%\.yanhuo-remote\islo\config.json` 缺失，CLI 不在 PATH、官方默认安装路径或 `YANHUO_ISLO_CLI`。交付时须说明如何使用新构建的 V2 hostd 和稳定 CLI 路径，验证常用启动入口。不要替换桌面 IDE。
2. **相对配置路径启动失败。** 按 V2 README 的相对 `--config-dir` 用法，从与会话 cwd 不同的目录启动新 hostd。有效配置下列表显示 `launchable=true`，`sessions.spawn` 返回 HTTP 500、`spawn_failed`、`islo_not_configured`，失败后列表无残留。改为绝对配置路径返回 HTTP 200。见 [config.go](../yanhuo-remote-v2/internal/islo/config.go#L128) 和 [runtime_impl.go](../yanhuo-remote-v2/internal/runtime/runtime_impl.go#L237)。应在主机侧将配置目录解析为绝对路径，再交给使用会话 cwd 的子进程，补不同 cwd 的启动和恢复测试。
3. **无效 factory 仍能创建本地会话。** 使用随机不存在的 factory，列表仍显示可启动，spawn 返回 200，并留下 1 个本地会话。未给该会话发送云端消息。[bridge.go](../yanhuo-remote-v2/internal/islo/bridge.go#L407) 获取工厂列表后没有核对选中的 factory。列表发现本身也只检查配置与文件，不能保证登录有效。应在创建会话时检查当前账号对目标 factory 的访问，区分未登录、无权限和配置错误。
4. **鼠标长按停止未通过。** 内嵌浏览器中按住红色按钮中心约 1.15 秒和 2.7 秒，仍出现「长按发送键半秒后松开即可停止」，会话继续处理。按 Enter 能停止并得到云端确认。建议检查 [ChatComposer.tsx](../yanhuo-remote-v2/web/src/components/composer/ChatComposer.tsx#L292) 的 pointerleave 取消逻辑和长按提示出现后的布局位移，补测鼠标和真机触控。具体根因待确认。

## 额外离线测试

以下三项用 Go overlay 注入测试，均未通过。这里的输入为人工构造，线上两段对话中没有观察到串话、误报或真实凭据泄漏。

| 输入 | 观察结果 | 复验要求 |
| --- | --- | --- |
| 一次拉取含 U1、A1、U2、A2，判断 U1 | [judge](../yanhuo-remote-v2/internal/islo/bridge.go#L122) 返回 A1 和 A2 的拼接 | 只返回当前消息的回答，不能越过下一条用户消息 |
| 停止请求成功后，回读得到不含当前轮的旧 idle 快照 | [cancelledResult](../yanhuo-remote-v2/internal/islo/bridge.go#L838) 报告云端确认并清空进行中标记 | 匹配当前轮的取消终态。证据不足时保留未确认状态，避免把自然完成误判为已取消 |
| CLI 错误正文包含合成的 Bearer 标记 | [classifyFailure](../yanhuo-remote-v2/internal/islo/cli.go#L188) 的用户可见错误仍含该标记 | 在返回错误、写 Journal 和日志之前消除认证信息，保留可操作的错误原因 |

## 本机复验证据

下列文件在同一工作区的 Git 忽略目录内，不随仓库同步。

- [真实端到端报告](../yanhuo-remote-v2/.tmp-test/qa-islo-1212-b3d7/islo-e2e-report.md)
- [网页五轮对话与云端对照](../yanhuo-remote-v2/.tmp-test/qa-islo-1212-b3d7/ui-check.json)
- [额外测试源码](../yanhuo-remote-v2/.tmp-test/qa-islo-1212-b3d7/acceptance_test.go) 和 [失败输出](../yanhuo-remote-v2/.tmp-test/qa-islo-1212-b3d7/extra-checks.log)

在本机的 `yanhuo-remote-v2` 下可重跑额外离线测试，无需登录或发消息。

```powershell
& 'C:\Go\bin\go.exe' test '-overlay=.tmp-test\qa-islo-1212-b3d7\test-overlay.json' ./internal/islo -run '^TestQA' -count=1 -vet=off -v
```
