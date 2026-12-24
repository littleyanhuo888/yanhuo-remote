# Yanhuo Remote a11 独立验收

2026-12-21，北京时间。**云端核心场景通过，Windows 正式更新暂缓。** 可以用隔离候选版试用。交付报告把 38 项 Windows Host 失败全部归为 Git 超时，原始日志和独立复跑不支持这一结论。

## 核验方法

本次复跑主工作区测试、复算产物哈希、核对原始记录并通过 SSH 只读复查测试机。未重新驱动打包版 UI，未安装、部署、提交或清理远端。打包版行为来自 [final-a11-001 原始记录](./rc-final-evidence/final-a11-001/rc-final-e2e-report.json)、[运行日志](./rc-final-evidence/final-a11-001/runner-stdout.log)和相关证据。使用模拟模型和本地 controld 的 channelMessage.send。外部消息平台、付费模型、正式升级未测。

## 能够确认的结果

- [候选包](../paradev-build/apps/desktop/.cache/yanhuo-electron-rc-final-20261221-a11/) 的 SHA256SUMS 逐项复算 6,699/6,699，清单及构建 manifest 与归档一致。app.asar 和 controld.exe 与运行记录一致，无 resources/app。安装器 SHA-256 为 `6e625886e6ffcfe6aa10070f9b107c6055447f79f542a344061f3ceb90a79c14`。正式安装版 app.asar 哈希与上次相同。
- 当前 Go 控制端与 CLI 源码指纹匹配。三份测试脚本的当前文件、归档快照与记录哈希匹配。remote-host 通过 --repo 校验。a11 的 reusedDist 为 true，本次未从零构建渲染器，文件完整性不能单独证明每份源码已编入。
- SSH 复查 Linux x64 的 Host、worker、PTY、两份适配脚本、islo-acp、Yanhuo CLI 共七项哈希匹配。原 Host PID 1612861 仍在。测试文件的编辑、重连写入标记各出现一次。只读去除后加的恢复标记和末尾换行后，复算哈希与最初编辑记录相同，未改远端文件。
- 端到端 13 个步骤均记录 PASS。终端有中文、多行、Ctrl+C、关闭重开及远端目录证据。双向环境菜单各 10 次，打开目标文件中位数本机到云端 692 ms、云端到本机 489 ms，P95 分别为 1,783 和 540 ms。重启后首次访问远端文件为 13.58 秒。泄漏监控在首次看到正确文件树后结束，不能排除随后到达的旧数据。
- 桌面与 Bot 的 chatSessionId、harnessSessionId、工作区、Host PID 和运行中 turnId 交叉匹配。审批及重复审批后工具调用均为 1 次。关闭桌面前计数 32，离线四次实测为 **51、57、64、71**，重开时 98 且 running。取消后停在 124，复查时对应计数进程已退出。[计数日志](./rc-final-evidence/final-a11-001/remote-counter-final.log)有 124 行。[模拟模型记录](./rc-final-evidence/final-a11-001/mock-model-requests.jsonl)有记忆、计数、核对历史共三次请求。可确认同一任务延续。计数器 PID 与 CLI PID 含义不同，未独立证明全程同一个 CLI 子进程。
- 本轮定向回归通过 593 项，Go 控制端 154（含 Level 5 的 20 项）、Host 121、ACP 224、workspace-client 11、桌面 83。Go 另有 7 项跳过，排除了会写远端的真实 Linux 用例。下面的失败复跑单列。

## 正式更新前需要解决

1. **Windows 项目导入和查找。** [原始日志](./rc-final-evidence/host-service-test-win-full-a11-era.log#L544)中 38 项失败，去除结尾重复汇总后，只有 11 项明确出现 5 秒测试超时标记。将单项诊断预算调至 30 秒后，独立复跑 [project-import.test.ts](../paradev-build/packages/host-service/src/trpc/router/project/project-import.test.ts#L104) 得 8 通过、8 失败，[deleted-project-visibility.test.ts](../paradev-build/packages/host-service/src/projects/deleted-project-visibility.test.ts#L193) 得 25 通过、4 失败。空仓库单独复跑约 1.42 秒即报 CONFLICT。findByPath 对已有本地记录期望 1 项却返回 0，删除项目相关查找期望 ID 却得到 undefined。
2. **区分路径格式断言与业务故障。** [Git 根目录读取](../paradev-build/packages/host-service/src/trpc/router/project/utils/resolve-repo.ts#L324)用 resolvePath 生成 Windows 路径，部分测试和旧记录使用 Git 的正斜杠路径。[项目查找](../paradev-build/packages/host-service/src/projects/local-project-store.ts#L55)按字符串精确匹配，[创建本地工作区](../paradev-build/packages/host-service/src/trpc/router/project/utils/create-local-workspace.ts#L137)也直接比较路径。新增旧记录兼容、正反斜杠混用、真实目录已移动三种回归，确认同仓库能正确识别且异仓库仍拒绝。部分测试直接传入原始 Git 路径，正式 UI 影响范围需另测，不能把 12 项全部当作独立产品缺陷。
3. **Windows 终端与工作树集成。** [原日志](./rc-final-evidence/host-service-test-win-full-a11-era.log#L7653)有期望 fish 或 /bin/sh 而得到 cmd.exe、PTY socket EACCES 等失败。按平台区分测试假设与实际故障，保留 Windows 原生终端行为覆盖。本次另外三份工作树集成测试复跑受到 Git 子进程配置异常干扰，抽查创建用例报 missing config value GIT_CONFIG_VALUE_0，未将该组计入产品失败数。应在干净 Windows 测试进程内重跑全套。
4. **离线与审批边界。** 离线页面、Bot 拒绝和重连写入有证据。离线终端探针 visibleXterms=0、inputSent=false，写入控件也缺席。补发真实受控请求并核对后端明确拒绝、无本机副作用。a10 曾有首次审批即去重且未执行的情况，a11 该路径成功一次，建议补重复验证。旧 managed-test 现场本次看见 14 个同父进程的 CLI，不能仅依据存活时间判为孤儿。

## Git 与交付

外层 HEAD 仍为 8ddb284。桌面仓库处于 detached HEAD，从上次 45352c09e 到 9de33c96e 增加 4 个名为 init 的空提交，五个提交的 Git tree 完全相同。无法仅凭日志归因。建议查明生成来源，避免测试误写仓库。新增本文前外层和桌面 git status --short 分别为 98、430 条，包含既有变更及未跟踪目录。

下一步优先修复路径问题、核清 Windows 原始失败并复跑。若生产代码有改动，重建受影响组件并在新候选包上复跑打包版链路。正式更新继续遵守根目录 AGENTS.md 指定的原版桌面安装流程。
