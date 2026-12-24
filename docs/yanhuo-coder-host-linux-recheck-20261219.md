# Yanhuo Coder 0.2.0 桌面与 Linux 复验

2026-12-19 17:21 北京时间，当前工作区。**部分通过，桌面接管暂不放行。**

## 四项交付

| 原问题 | 结论 | 本轮证据 |
| --- | --- | --- |
| 引擎设置跟随目标机器 | 未通过 | AgentDetail.tsx:289 未传入目标 Host。YanhuoCoderEngineCard.tsx:76–82 仍默认取 LocalHostServiceContext。LocalHostServiceProvider.tsx:262 指向本机协调器的端口。没有验证到该入口对远端机器读写配置 |
| 旧会话引擎归属 | 未通过 | 用打包版生成的同一 yc- 会话，在无映射时指向原目录返回 cli，改指空目录返回 builtin。yanhuoCoderEngine.ts:1316 按前缀推断，acpLaunch.ts:65 在未知时仍选 builtin。本次验证路由选择，未观察到数据损坏 |
| 无副作用探测及诊断 | 未通过 | 独立临时 HOME 和 cwd，调用 Host 的 probeYanhuoCoderCli，模拟 provider 下 20 次探测全部成功。EXE 的 sessions list --json 计数依次为 0、1、20。yanhuoCoderEngine.ts:1088 仍发 session/new。空配置下 doctor 成功但新建会话缺少 provider，整体 handshakeOk 为 false |
| Linux 脚本漏测 | 原漏测已有覆盖，验收仍有条件 | Bash 语法与内嵌 Python 编译通过，脚本 32 个不同的用例 ID 均在实测报告中。已有缺 Python/清单阻断、真实取消、审批、异常断开、命令与路径校验。强杀后的进程存活、模拟服务隔离及断言优化仍需处理 |

当前桌面关键文件的修改时间早于上一轮验收，未见约定的 `docs/yanhuo-coder-desktop-host-fixes-20261219.md`。本记录只评价当前可见代码，不推断其他会话是否已停止。

## 证据范围

- 本机复跑桌面设置卡片 5/5。Host 三个相关文件在沙箱内 101/102，超时测试清理临时目录报 EBUSY。常规环境复跑 102/102，该超时用例另跑 5/5。现有绿色用例没有覆盖上表三个实际失败场景。
- Windows x64 与 Linux x64、arm64 的二进制和 bundle 与各自清单匹配。按仓库指纹脚本重算源码为 `358012f1a5e4f359916937ee2dac46a565ff1967a88607c03c577fb1651f516a`。该指纹只涵盖脚本列出的文件，不覆盖 Linux 验收 shell 脚本和桌面代码。
- [Linux Agent 的实测记录](./yanhuo-coder-linux-real-acceptance-20261219.md) 记载 Ubuntu 24.04.5 x86_64 上 32 项通过，使用回环模拟模型。与此前 Ubuntu 22.04.5 七步记录分开看。本次只复核了脚本、报告与本地构建，未登录远端重跑，也未见本轮完整原始 report.json。Linux arm64 真机、真实模型推理、打包桌面及云端端到端均未独立验证。
- Level 1–2 有 Linux x64 运行证据。Level 3–5 未验收。Bot 的 bot_runtime.go:37 默认指定 yanhuo-coder-acp，单凭该名称无法确认实际机器和最终引擎。

## Linux 后续必补

1. **隔离模型来源。** scripts/linux-acceptance.sh:1115–1119 复制父环境，仅指定代理配置路径。用两份不同的假模型配置在本地运行 models --json，干净环境看到 linux-mock::m，分别注入 YANHUO_CODER_PROVIDERS、YANHUO_MODEL_PROXY_PROVIDERS 后都变为 inherited::m。CLI-04 失败后 run_case 仍继续执行 CLI-05 的 run。测试前清除两组 inline/path 变量，只注入回环配置，并在实际模型来源不符时阻断推理。本轮未发现真实计费证据。
2. **进程回收。** REC-D2 报告记录 CLI 收到 SIGKILL 后工具仍存活。脚本第 2227–2230 行主动清理后才恢复会话。当前通过证明中断标记与恢复，不证明 CLI 崩溃后命令自动停止。云端 Host 应独立监管任务进程树，补测强杀后无持续写入且无须验收脚本代为回收。
3. **防止断言被跳过。** 内嵌 Python 有 203 条 assert。本机离线编译正常模式产生 203 个断言检查，优化模式为 0。第 2600 行未禁用继承的 PYTHONOPTIMIZE。启动时若 __debug__ 为假应直接阻断，并加负向测试。

下一次验收先验证两台 Host 配置和会话隔离，再用桌面、Bot 分别从目标机发起随机标记写入，独立读回并确认本机同名文件未变。补远端离线拒绝回退、取消与恢复。保留脱敏原始报告。

本次仅新增验收文档，已清理独立探测临时目录。未修改业务代码、安装客户端、提交或推送。
