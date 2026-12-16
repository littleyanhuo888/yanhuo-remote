# Islo 云端开发与用量验收

2026-12-15，Windows 安装版 YanhuoRemote，app.asar 写入时间 06:05:11，147379217 字节。结论为部分通过。未重新安装，未修改业务代码。

## 真实调用与目录隔离

在安装版云端开发页看到 Islo 开发机 Connected，Codex 12 个模型，Claude Code 27 个模型。通过桌面本地控制服务的远程 chat-v3 接口分别新建会话并发送一轮，WebSocket 订阅文本增量。题目只指定读取当前目录 input.txt，创建并运行 Python 哈希脚本，未提供答案。两个会话最终均为 idle。

| 项目 | 指定模型和实际适配器 | 会话 ID | 订阅开始至首个 delta | delta 数 |
|---|---|---|---|---|
| A | openai/gpt-6.2-astra，codex-acp | 228c2af0-fd02-45b0-a63a-92b384402f38 | 6.20 秒 | 9 |
| B | anthropic/claude-opus-5.5，claude-acp | 8968a0d2-c3b7-4a1b-8122-dcce1140e87a | 17.68 秒 | 1 |

计时起点在发送之前，包含约 1.2 秒等候。Claude 的短回复只收到一个增量，不能证明长回答能分段显示。两轮均由接口发起，未验证从启动按钮到逐字渲染的全过程。通过安装版云工作区的聊天历史打开 B，确认正文、Opus 5.5、文件与智能体的 Islo 开发机标识和 Islo 推理账单标签，能展开模型菜单。未切换模型再发送。

SSH 对照前后目录、git status 和 sha256sum，A 仅新增 /home/islo/yanhuo-acceptance-a/qa1215-codex.py，B 仅新增 /home/islo/yanhuo-acceptance-b/qa1215-claude.py。两个文件保留供复核。两条回复与独立结果完全一致。默认批量 getItems 读取曾返回 HTTP 200 空响应，改用单次读取、identity 编码和 limit=4 取得结果，未确定具体触发条件。

- A 为 e23d291c3431a7a55ed8448ffeb730d337034671454da02dacc00822b1401583
- B 为 0acc6a51f23c2a5920f6bca531594bc117f9602a8dbd9ac85476b78c7cb7985c

## 额度与统计

独立 SSH 查询 Islo GET /tenants/subscription/usage。测试前周剩余 57.0167%，月剩余 88.5378%，与左栏的 57% 和 88.5% 一致。测试后分别为 56.7583% 和 88.4689%。后续桌面工作区用量页显示 56.7% 和 88.5%。重置时间为北京时间 12 月 18 日和 25 日 19:34。期间可能有其他调用，不能将差值全部归给验收。浏览器连接失败，未取得逐笔 Paid by Plan 凭证。网站账单独立登录未验。

远端 usage.internalHistory 首次 7 天查询在 read-internal-usage 阶段 25000ms 超时，复测 7 天和 30 天均返回。两种范围内 A 共 2 次调用、2 会话、26069 Token，B 共 3 次调用、2 会话、89300 Token，包含历史测试。桌面 30 天汇总与接口一致。

## 修复与复测

1. 高优先级。云端开发 → 云工作区 → B 旁的用量 → 工作区分布 → B。汇总有 3 次调用，点入后标题为工作区 UUID，显示所选范围内没有此工作区的用量记录。paradev-build/apps/desktop/src/renderer/routes/_authenticated/settings/usage/page.tsx 使用 workspaceId 找远端，workspace/$workspaceName/page.tsx、workspaces/page.tsx 和 model/$modelKey/page.tsx 均使用 activeHostUrl。需在详情、全部列表、模型及返回链接保留远程主机和时间范围。复测 A、B 数据隔离和本机回归。
2. 从左栏 Codex 圆环进入用量只带账号和智能体，显示主机尚未报告 Islo 状态。应提供明确的远端用量入口和主机名称。云工作区的用量按钮可读远端汇总，但不会仅筛选当前项目。
3. 左栏机器已返回有效套餐额度时，网站账单仍突出显示登录提示。建议优先显示机器数据，网站登录作为可选补充，区分预付余额、套餐百分比和重置令牌。
4. 复查首次历史查询超时及大响应读取。追加安装版按钮启动、长回复增量、切模型发送、取消、重连、跨账号隔离和逐笔账单核对后再验收。
