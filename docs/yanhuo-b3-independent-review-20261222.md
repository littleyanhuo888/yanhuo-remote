# Yanhuo Remote B3 独立验收

2026-12-22 13:16，北京时间。**有条件通过。建议隔离试用，暂缓覆盖正式桌面。** 上轮 38 项 Host 失败已有修复或平台替代覆盖。桌面预设启动判断仍有两项行为与开关约定不符，Windows 本地完整界面验收也缺证据。

## 本次独立执行

| 范围 | 复验结果 |
|---|---|
| Go control | 155 项通过，含 20 项 Level 5 和审批幂等并发压力测试。7 项受环境开关控制的测试跳过，额外排除写入远端的真实 Linux 用例。并发压力测试使用模拟 Host |
| Windows Host | 路径身份 10 通过、1 跳过，导入 18 通过，已删除项目 29 通过，会话回收 14 通过。Windows 终端 10 通过、3 项 POSIX 用例跳过 |
| 客户端 | workspace-client 50 通过，含离线拒绝与无本机回退检测。桌面工作区 11 个文件 83 通过。Chat Runtime 恢复 19 通过，原超时用例本次约 2.09 秒 |
| 桌面失败复查 | 原始归档为 1,325 通过、6 失败，报告把失败行和末尾汇总重复统计为 12。四个文件逐个复跑后 38 通过、5 失败。全目录扫描曾在 30 秒超时，单独再跑 1.69 秒通过 |

以上为定向复跑。没有把整包日志算作本人全量复跑。Windows 终端首轮继承当前工具进程的 Git 配置，遇到 missing config value GIT_CONFIG_VALUE_0。仅在独立子进程中限制 Git 为本地文件协议，移除空值占位让 preload 过滤不完整配置后通过，用户 Git 配置未改。当前 preload 对缺失值和空字符串的处理差异仍值得补测。

## 需要收尾的项目

1. **预设启动开关。** [特性开关表](../paradev-build/packages/shared/src/host-agent-presets.ts#L82)仍有 pdev，但本次实测 getPresetById("pdev") 无命令。[runsGatedAgent](../paradev-build/apps/desktop/src/renderer/lib/agent-launch-command.ts#L108)依赖该命令匹配。两项实测中关联尚未加载或已经删除时，存储的 pdev 命令在开关关闭时仍返回可启动。应明确旧预设兼容策略并验证关闭时不启动、打开时正常。未实际执行外部 Agent。
2. **三个测试自身问题。** [原始日志](./rc-b-final-evidence/integration-verify/desktop-workspace-tests-b1.log#L2022)中工具标签检查把路径截成 paradevToolDispla/packages/mcp/src/tools，读取失败。PageWatcherPopover 的 binding() 构造 Claude，两个断言却要求 Codex。产品代码传递 binding.agentId。应修正夹具并增加双 Agent 明确选择用例。当前证据不能推出用户任务被发给错误 Agent。
3. **打包版 Windows 本地场景。** [脚本](./rc-b-final-evidence/b3-final-002/harness-snapshot/rc-packaged-e2e.mjs#L2197)用 Host API 导入和创建本地工作区，真实 UI 测了切换与文件打开。没有找到在同一 B3 打包版中完整跑过本地 UI 导入、编辑保存、Git、终端、Yanhuo CLI 的记录。独立的 Host 与 ConPTY 测试不能替代这组验收。
4. **性能。** 热切换文件树 P50 本地到云端 277 ms、反向 196 ms。可操作 P50 为 1,598 / 1,499 ms，其中包含测试脚本先等待的 1,200 ms 观察期，不能与 a11 直接比较。重启后首次文件访问 17.54 秒，未达到争取 5 秒的目标。单次样本不足以判定回归或把原因归到网关。

## 构建与真实云端

- [原始 Windows 全量记录](./rc-b-final-evidence/host-service-test-win-FINAL-ROOT.log)为 3,229 通过、89 跳过、0 失败。去重比对 a11 的 38 项原始失败，35 项同名通过，3 项 POSIX 用例在 Windows 跳过，另有 3 项 Windows 替代用例通过。[Linux 全量记录](./rc-b-final-evidence/host-service-test-linux-FINAL.log)为 3,301 通过、17 跳过、0 失败。
- B3 文件 SHA-256 清单复算 6,699 项，差异 0。Host runtime 校验通过，未复用 dist 和控制端。控制端和 CLI 源码指纹匹配。按源码、配置及资源扩展名比对冻结清单，paradev-build 15,985 项，yanhuo-remote-v2 276 项，均一致。运行时三份脚本快照与记录匹配。当前 runner 相对快照仅加了非 PASS 返回失败退出码一行。
- [b3-final-002](./rc-b-final-evidence/b3-final-002/rc-final-e2e-report.json)共 14 个阶段通过。核对了 app.asar、controld、Host PID、工作区、chatSessionId、harnessSessionId 及审批和运行中的 turnId。审批重复前后工具执行数均为 1。桌面关闭后计数 40、47、54、61，重开时 82 且 running，取消后停在 112。[计数日志](./rc-b-final-evidence/b3-final-002/remote-counter-final.log)112 条连续且工具 PID 相同，双方均恢复历史。该 PID 属于工具进程，缺少 CLI PID 全程连续性记录。
- SSH 只读实查 Linux 七项运行文件哈希匹配，编辑及恢复标记各出现一次。Host 1702496 仍在，计数器 1719223 已退出。旧 managed-test 下有 14 个 CLI，未清理。离线页面无可见终端，UI 探针未击键。另有独立后端离线拒绝测试通过。
- 本次未重启打包 UI，未安装、部署或提交。端到端行为结论来自原始记录和现场交叉核对，使用模拟模型、真实本地 Go Bot 后端，外部平台与付费模型未测。正式安装 app.asar 指纹与此前相同。新增本报告前，外层和嵌套仓库 HEAD 分别保持 8ddb284 与 9de33c96e，状态条数保持 110 与 464。
