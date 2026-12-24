# Yanhuo Coder 0.2.0 候选版与桌面接管复验

2026-12-19 18:37 北京时间。建议保留内置引擎默认值，候选 CLI 继续本机 Beta。Linux x64 的独立 CLI 和 ACP 有实机证据。桌面与 Bot 的云端接管尚未通过验收。

## 本轮独立验证

| 项目 | 实测 |
| --- | --- |
| 候选构建 | dist-candidate-20261219 三平台源码指纹、二进制及 bundle SHA-256 匹配。源码指纹 ac18182f0d8d20a7f0df06ece7c1ad09a8bfad9bce1a1bd62b68c8a89d13990d |
| CLI | typecheck 通过。TERM=dumb 且强制使用真实 AcpAdapter，406/406 通过，3707 个断言。Windows 候选 EXE 的 ConPTY 场景 6/6 |
| 桌面与 Host | Host 5 文件 115/115，含两个独立 Windows Host 进程、真实 EXE、审批允许和拒绝、命令、取消和重启。桌面目标机器、设置与连接器 51/51。Go 的 TestHostWorkspace、TestResolveBotEnvironment、TestRelayChatV3 筛选测试通过 |
| 探测 | 在独立 HOME 下成功探测 20 次、取消 10 次，历史始终为 0。无 provider 时 ACP 初始化成功，provider、模型、建会话分别显示失败 |
| 归属 | 原 yc- 前缀误判已修复。无记录且无文件返回 ownership_unknown，切到另一机器返回 machine_mismatch。下述同机跨工作区例外仍需修复 |
| Linux | 核对了 [正向 JSON](./yanhuo-coder-linux-reliability-report-20261219.json) 的 41 个唯一用例和 [负向 JSON](./yanhuo-coder-linux-reliability-negatives-20261219.json) 的 12 个预期结果，全部符合记录。实测文件 SHA-256 与本地候选 Linux x64 一致。SIGKILL 后三层进程在脚本清理前已退出，诱饵请求为 0，Python 优化模式被阻断。以上为另一会话的实机证据，本次未登录 Linux |

## 阻断项

### 1. 同机换工作区时，恢复失败后会新建会话，联调仍报成功

在隔离的 Windows Host 启动 Level 3 脚本。原 Linux 命令在 Windows PowerShell 下等待超时，后续仅在内存副本中改为平台适配的 echo，并补充 ID、目录和模型收到的历史记录观测。使用本地回环模型与真实候选 EXE。

- 对照组在原工作区重启 Host，默认引擎切回 builtin。恢复前后均为 yc-22a718fd5ce47975，模型能看到重启前四条测试提示。
- 实验组保持机器和 CLI HOME 不变，重启时更换项目、workspaceId 和目录。请求恢复 yc-d33397e0533be3d6，实际得到 yc-c51bf3453b43fabf。模型只收到新提示和系统上下文，磁盘保留两条记录。脚本仍返回成功。未发现跨目录读取旧历史或删除原记录。
- Host 的 yanhuoCoderEngine.ts:2342–2354 未命中工作区后继续按单个 ID 查找。acpLaunch.ts:141 在实际恢复前写归属。CLI 的 server.ts:469–470 找不到当前目录对应会话时返回 session not found。acpAdapter.ts:1322–1336 对此错误改走 session/new，并发提示。联调脚本在 level3-linux-host-acceptance.mjs:156、570 用模拟服务直接生成的标记判断恢复，测试 yanhuoTwoHostBoundary.test.ts:140、809 也存在相同盲点。
- 应对明确冲突的工作区拒绝自动恢复，已存在历史的显式恢复失败时要求用户选择找回或新开。完成握手后再更新归属。验收同时断言原 harnessSessionId、重启前历史中的随机内容、目录和会话数。保留合法迁移、分叉的显式流程。

### 2. 新 Host 联调脚本可误用继承的模型配置

原 Linux 独立脚本已修复。新增的 level3-linux-host-acceptance.mjs:224–234 仍复制父环境并只指定代理文件。向隔离环境注入 YANHUO_CODER_PROVIDERS 指向另一个仅返回 400 的本机模拟服务。该服务收到 **2 次请求**，联调在审批前超时。未使用真实凭据。yanhuoTwoHostBoundary.test.ts:196–216 同样保留了这类变量。

应为两个入口都隔离 HOME 和供应商变量，验证生效模型及回环地址后才能开始推理。增加诱饵请求为零的回归。

### 3. 默认路径可能测到旧 Linux 程序

候选目录完整。默认 dist/windows-x64 已与候选版一致，dist/linux-x64 和 dist/linux-arm64 仍为旧版，共享 bundle 已变更，旧清单对应不上。Level 3 脚本第 51–64 行默认搜索 dist，在显式路径不存在时还会尝试其他程序。建议强制指定候选文件并校验哈希，路径无效立即停止。目标 Linux x64 SHA-256 为 6b6aa917a6ac079547acbaa5947f158f634153236fe5fc3a29c534fc85d0f961。

## 验收范围

Level 3 已有 Windows 本地多进程证据，仍需 Linux Host 真机联调。Level 4 桌面跨机和 Level 5 Bot 同机续聊均待实测。客户端 ID 模拟不能证明真实 Bot 接管。arm64 真机、真实付费推理均未测。桌面 Agent 报告另列更大范围回归 5 个失败、桌面类型检查 4 个错误，本轮未重跑这两组，不能将专项通过外推至全仓。

本轮只新增本报告。临时测试目录已清理，未安装客户端、修改业务源码、提交或推送。
