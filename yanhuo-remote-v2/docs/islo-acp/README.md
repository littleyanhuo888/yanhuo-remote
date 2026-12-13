# Islo 接入（ACP）

在烟火 Remote V2 里把 Islo 当成一个普通的 Tier‑1 ACP 代理：手机端或浏览器打开「新会话」就能选 **Islo**，发消息、追问、停止回复，重启主机服务后还能接着同一段对话。

Islo 的代码在**远端沙箱**里执行，读写不到本机工作目录；本接入不读、不传任何本机工作区内容。

## 它是怎么工作的

```
Web / 手机 ──relayd──▶ hostd ──ACP(stdio)──▶ hostd islo-acp ──▶ islo api（官方 CLI，用本机登录态）──▶ Islo 控制面
```

- **没有新增二进制。** 桥就是 `hostd islo-acp`，hostd 用自己的绝对路径启动它，所以桥永远跟随 hostd 的构建与安装。
- `agents.list` 报告的 Islo 启动命令，就是 `sessions.spawn` 实际启动的那一条，探测与启动不会指向不同的可执行文件。
- 沿用现有 ACP 驱动、进程监管、SQLite、Journal、commandId 去重与重放；Web 端没有 Islo 专用代码，只有一条选中说明。

### 启动时如何找到各个部分

| 部件 | 查找顺序 |
| --- | --- |
| 桥 | hostd 自身（`os.Executable()`） |
| `islo` CLI | `islo/config.json` 的 `cliPath` → 环境变量 `YANHUO_ISLO_CLI` → `PATH` → `%LOCALAPPDATA%\Programs\islo\bin\islo.exe` |
| factory / harness / model | `<hostd --config-dir>/islo/config.json` |
| 会话 ↔ 远端对话映射 | `<hostd --config-dir>/islo/sessions/<ACP 会话 ID>.json` |

列表扫描只读本地文件、检查可执行文件是否存在，**不会**等待远程请求。

## 配置

首次使用需要两步，都在**运行 hostd 的那台机器**上做：

1. 登录：`islo login`（登录态属于本机用户，接入不读取、不导出令牌）。
2. 新建 `<config-dir>/islo/config.json`：

```json
{
  "factory": "<factory key 或 UUID>",
  "harness": "codex",
  "model": "<模型名>",
  "modelProvider": "islo_inference"
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `factory` | 是 | `islo factory list` 可查看 key。本机实测可用的三个：`yanhuo-org`、`yanhuo`、`yanhuo-remote` |
| `harness` | 否 | `codex`（默认）、`cursor`、`claude`、`opencode`、`grok` |
| `model` | 是 | 本次实测使用 `openai/gpt-6.2-astra` |
| `modelProvider` | 否 | `islo`、`islo_inference`、`subscription`，留空则交给服务端默认 |
| `effort` | 否 | `none`…`max` |
| `cliPath` | 否 | CLI 不在 PATH 和默认位置时，写 `islo.exe` 的绝对路径 |

改这个文件后重启 hostd 生效。没配置、配置有误、CLI 缺失或未登录时，Islo 在「新会话」里显示为不可启动并写明原因，不会留下半截会话。它不会更改你的 Islo 全局默认、订阅或部署。

## 使用

1. 打开 V2 手机端或浏览器，进入已配对的主机。
2. 「新建会话」→ 选 **Islo**（列表里显示 `Tier-1 · 可启动`）→ 创建。
3. 直接发消息。第一条消息发出时才在远端创建对话。
4. 生成中点右下角红色停止键（长按半秒，或聚焦后按 Enter）可停止当前回复，之后可以继续发消息。
5. 重启 hostd 后打开同一会话即可继续；恢复时会先向云端核对原对话，登录过期或网络不通会直接报错，不会偷偷新建。

## 真实冒烟测试

`scripts/islo-e2e.sh` 会：把 hostd / relayd / yhctl 构建到 `.tmp-test/islo-e2e-bin/`（不动仓库的 `bin/`）→ 起一套独立的 relayd + hostd（空闲回环端口、临时配对与配置目录）→ 走 Web 同款的 RPC 链路跑真实对话 → 输出脱敏报告。它只启停自己启动的进程，并会**新建一个真实的 Islo 对话**。

```bash
cd yanhuo-remote-v2
scripts/islo-e2e.sh --cli <islo.exe> --factory yanhuo-org --model openai/gpt-6.2-astra
# CLI 已在默认位置时，--cli 可以直接用 %LOCALAPPDATA%\Programs\islo\bin\islo.exe
# 报告：.tmp-test/islo-e2e-artifacts/<时间戳>/islo-e2e-report.md
```

未登录时脚本会拒绝运行并提示 `islo login`。

## 实测结果（2026‑12‑12，真实 Islo 服务）

环境：官方 Windows x64 CLI 0.95.0（SHA‑256 `ad50b5fb…129`），factory `yanhuo-org`，harness `codex`，model `openai/gpt-6.2-astra`，真实 Web 构建，演示模式关闭。

### 冒烟测试：11 / 11 通过

第二轮修复后的运行（run `4d12bc15`，ACP 会话 `40fe2b3e`，52 秒，完整报告见 [evidence/e2e-report.md](evidence/e2e-report.md)）：

| 轮次 | 发送 | 收到 | 耗时 | Journal |
| --- | --- | --- | --- | --- |
| 1 | 请记住这个字符串：YJ6RDFNG…现在只回复两个字：收到 | `收到` | 15.2 s | `user_prompt → agent_message_chunk → turn_completed` |
| — | 相同 `commandId` 重发第 1 轮 | 返回原 turn，云端仍只有 1 条用户消息 | — | 无新事件 |
| 重启 | 相对 `--config-dir`，从无关目录启动 → `sessions.load` | 同一 ACP 会话、同一 run，`session_resumed` | — | 桥进程随 hostd 退出，无残留 |
| 2 | 刚才让你记住的字符串是什么？ | `YJ6RDFNG`（逐字一致） | 8.5 s | 同上，仍在同一 run |
| 3 | 写一篇不少于 3000 字的长文…（生成中 `turns.cancel`） | 无正文 | — | `user_prompt → turn_cancelled`；云端 `cancelled`、idle |
| 4 | 只回复两个字：继续 | `继续` | 9.1 s | 同上 |
| — | 把配置改成不存在的 factory 后重启 | `sessions.spawn` 被拒绝：`islo_factory_denied`，`sessions.list` 为空 | — | 无残留会话 |

随后在仓库工作区源码上用交付脚本再跑一次：11 / 11 通过（run `c9a70535`，46.5 秒）。

第一轮（修复前）的 10 / 10 运行是 run `3a0cfdff`，随机串 `KED3LJV7` 逐字答回。

### 真实 Web 界面

两段会话，Journal 与云端逐轮一致（第一段见 [evidence/ui-journal-vs-cloud.txt](evidence/ui-journal-vs-cloud.txt)）。截图在 [screenshots/](screenshots/)：

| 截图 | 内容 |
| --- | --- |
| `01-new-session-select-islo.png` | 新会话列表中的 Islo（Tier‑1 · 可启动）及远端执行说明 |
| `02-islo-turn-running.png` | 首轮生成中 |
| `03-islo-first-reply.png` | 首轮回复「收到」 |
| `04-islo-second-turn-recall.png` | 多轮追问，逐字答出 `UIQ7MV2X` |
| `05-session-list-after-hostd-restart.png` | 重启 hostd 后会话仍在列表 |
| `06-islo-long-reply-generating.png` | 长文生成中 |
| `07-islo-after-stop.png` | 停止后回到空闲 |
| `08-islo-continues-after-stop.png` | 停止后继续对话 |

- 第一段（run `9dfa83d3`，会话 `ba22b67f`）：选 Islo、首轮「收到」、追问答出 `UIQ7MV2X`、重启后恢复、Enter 停止、停止后继续。
- 第二段（run `ea2bc943`）：用**相对 `--config-dir`、默认 CLI 路径**启动的测试 hostd 上创建会话；长按停止见下节。

### 逐项状态

| 项 | 状态 |
| --- | --- |
| `agents.list` 发现 Islo（Tier 1、登录提示 `islo login`、缺 CLI / 缺配置可定位） | 实测通过 |
| `sessions.spawn` 启动与探测相同的可执行文件 | 实测通过 |
| 真实聊天（中文）、多轮上下文（随机串逐字回忆） | 实测通过 |
| 会话恢复（重启 hostd → `sessions.load` → 同一远端 run） | 实测通过 |
| 相对 `--config-dir` 且从其他目录启动、恢复 | 实测通过 |
| 取消回复（`turns.cancel`，云端确认 `cancelled`，之后可继续） | 实测通过 |
| 重复 `commandId` 只发一次 | 实测通过 |
| 无效 factory：创建会话时被拒绝、区分未登录与无权限、不留会话 | 实测通过（拒绝）；未登录的区分仅自动化测试 |
| Web 新会话界面选择 Islo 并收发 | 实测通过 |
| 鼠标长按停止 | 事件序列重放通过；**真实的持续按压与真机触控未测**（见下） |
| 鉴权失败时加载不静默新建 | 自动化测试通过（未在真实服务上登出复测） |
| 错误信息不携带凭据、回复不越过下一条用户消息、取消须匹配当前轮 | 自动化测试通过（含验收方的原始测试） |
| 进程不泄漏（hostd 退出后桥随之退出） | 实测通过 |
| 其他 factory / harness / 模型组合 | 未测 |

## 独立验收发现的问题及处理

验收记录：`docs/islo-acp-acceptance.md`。

| # | 验收发现 | 处理 | 验证 |
| --- | --- | --- | --- |
| 1 | 现有 `bin/hostd.exe` 没有 Islo；默认配置缺失；CLI 只在临时目录 | 重建 `yanhuo-remote-v2/bin/` 三个二进制（旧文件备份在 `.tmp-test/bin-backup-20261212/`）；官方 CLI 装到官方默认位置 `%LOCALAPPDATA%\Programs\islo\bin\islo.exe`（SHA‑256 已核对，未改 PATH）；写入 `%USERPROFILE%\.yanhuo-remote\islo\config.json` | 用默认配置目录、从无关目录启动 `bin\hostd.exe`：Islo 可启动，目录与 CLI 均为绝对路径 |
| 2 | 相对 `--config-dir` 启动后 spawn 失败 | hostd 启动时把配置目录解析为绝对路径；列表器传给桥的目录也取绝对路径；配置里的相对 `cliPath` 相对配置文件解析 | 真实冒烟新增「相对路径、不同 cwd 重启后恢复」；界面测试栈也用相对路径启动 |
| 3 | 无效 factory 仍能创建本地会话 | `session/new` 读取账号的 factory 列表并核对：未登录（列表调用本身失败）与「账号看不到该 factory」分开报错；hostd 随即回滚会话 | 真实冒烟新增「未知 factory 被拒绝、无残留」；列表发现只读本地文件，所以仍显示可启动，这是已知取舍 |
| 4 | 鼠标长按停止未通过 | 根因：`onPointerLeave` 会在长按满 500ms、提示细条撑开布局、按钮移出指针下方时取消长按。改为按下即捕获指针、去掉 `pointerleave` 取消，并禁止触控长按弹出系统菜单 | 重放故障事件序列（按下 → 超过 500ms → 移出 → 松开）：Journal `turn_cancelled`，云端 `cancelled` |
| 5 | 回复越过后一条用户消息 | `judge` 在下一条用户消息处截止 | 验收方原始测试通过 |
| 6 | 旧 idle 快照被当作云端确认停止 | 只有「本轮用户消息之后出现已取消的回复」才算确认；否则保留进行中标记；若本轮已自然完成则按完成返回 | 验收方原始测试通过，另加三种情形 |
| 7 | 错误正文可能带出 Bearer 标记 | 错误返回前统一脱敏（Bearer、Authorization、token/secret/password/api key、`yh_*` 令牌、JWT） | 验收方原始测试通过，另加多形态用例 |

验收方的三项离线测试可直接重跑（仓库里不重复放同名副本，以免与 overlay 重复声明；同场景的回归测试以不同名字收在 `internal/islo/*_test.go`）：

```powershell
go test '-overlay=.tmp-test\qa-islo-1212-b3d7\test-overlay.json' ./internal/islo -run '^TestQA' -count=1 -vet=off -v
```

### 长按停止仍待复验

我用的浏览器自动化工具没有「按下并保持」的真实输入，只能重放同一组指针事件，它证明了布局位移不再打断长按，但不是真实按压。请验收方用真实鼠标按住（以及真机触控）复测 `web/src/components/composer/ChatComposer.tsx` 的停止键。

## 在正常环境里使用

1. 用 `yanhuo-remote-v2/bin/` 里的新 `hostd.exe` / `relayd.exe` / `yhctl.exe`（已重建）。桌面 IDE `%LOCALAPPDATA%\Programs\YanhuoRemote` 没有改动，它不包含这次更新。
2. CLI 已在 `%LOCALAPPDATA%\Programs\islo\bin\islo.exe`；换机器时把官方包装到同一位置，或在配置里写 `cliPath`。
3. 配置在 `%USERPROFILE%\.yanhuo-remote\islo\config.json`；用 `--config-dir` 指定其他目录时，配置放在 `<该目录>\islo\config.json`，相对路径也可以。
4. 按平常方式启动 `bin\relayd.exe` 与 `bin\hostd.exe` 即可，网页里「新会话」会出现 Islo。

## 已知限制与实测中发现的 API 行为

- **没有逐字流式输出。** Islo 的对话接口只在整轮结束后给出 `display_text`，所以桥用退避轮询（1 s → 3 s），完成后一次性返回正文，不会把最终文本拆开伪装成流式。
- **首轮消息会同时作为远端对话的标题种子。** 控制面要求创建对话时 `message` 非空（否则 422），但这条消息不会进入对话记录，也不会触发回复，真正的首轮仍走 `/messages`。
- **CLI 0.95.0 的 `islo api` 对不带查询串的路径一律返回 404。** 桥给每个路径追加一个空查询串绕开。
- **对话读取有短暂延迟。** 连续两次读取可能短暂不一致；桥只在「本轮消息之后出现终态回复」时才结束回合，取消只在看到本轮的已取消回复时才确认。
- **factory 访问在创建会话时才校验。** 列表发现不访问网络，所以配置了无权访问的 factory 时 Islo 仍显示可启动，创建会话时才报错。
- **不支持：** 图片等非文本内容、`set_mode` / `set_config_option`、代替用户回答 Islo 的提问。遇到时会明确提示。
- **取消的两种情况会区分：** 云端确认停止则回合正常结束；未确认时本地先结束等待并提示，下一条消息发出前会先与云端核对。
- 被取消的回合在 Web 消息流里只表现为没有回复（现有 Web 对 `turn_cancelled` 的通用表现）。

## 本次在 Islo 账号里新建的测试对话

都在 factory `yanhuo-org`，没有动过任何既有对话。保留供独立复验查看；删除属于不可逆操作，留给账号所有者决定。

| run（短） | 来源 |
| --- | --- |
| `4d12bc15` | 第二轮最终冒烟测试（上表） |
| `ea2bc943` | 第二轮界面会话（相对路径、长按停止重放） |
| `c9a70535` | 第二轮在仓库源码上经交付脚本的最后一次冒烟（11 / 11） |
| `37427f48` | 第二轮首次冒烟（测试脚本算错相对路径，前 5 项通过后中断） |
| `3a0cfdff` | 第一轮最终冒烟测试 |
| `9dfa83d3` | 第一轮界面会话 |
| `3b8a30fd`、`a24f2bf1`、`7f7cb2ab`、`ae66a8c4`、`d6f6d049` | 第一轮开发冒烟脚本的 5 次运行：1 次通过，4 次失败都是测试脚本断言写错 |
| `c2b5cd40`、`0b104b30`、`4385d52e` | 手工探测 API 行为 |
| `4897e6a9` | 探测「非法模型名是否被拒绝」（会被接受，对话无消息） |

## 开发与测试

```bash
cd yanhuo-remote-v2
/c/Go/bin/go.exe test ./internal/islo/ -count=1        # 协议、映射、去重、重启、取消、鉴权失败、发现与配置
/c/Go/bin/go.exe test ./... -count=1                   # 全量
cd web && npm run build
```

`internal/islo` 里的单元测试用一个内存版 Islo 服务，只能证明桥的局部逻辑；真实服务由上面的冒烟脚本覆盖。

## 改动文件

新增：

- `internal/islo/config.go`、`cli.go`、`mapping.go`、`bridge.go` — 桥与配置
- `internal/islo/bridge_test.go`、`cli_test.go`、`fakeserver_test.go` — 单元测试
- `internal/islo/e2e_real_test.go` — 真实冒烟测试（需 `YANHUO_ISLO_E2E=1`）
- `cmd/hostd/islo_acp.go` — `hostd islo-acp` 子命令
- `scripts/islo-e2e.sh` — 冒烟脚本
- `docs/islo-acp/` — 本说明、证据、截图

修改：

- `internal/supervisor/scan.go` — 注册 `islo` 预设与 CLI 查找，`AgentStatus.Note`
- `cmd/hostd/main.go` — 接入 Islo 列表器与 `islo-acp` 子命令；`--config-dir` 解析为绝对路径
- `internal/runtime/service.go` — `agents.list` 使用注入的列表器
- `web/src/lib/types.ts`、`web/src/components/sheets/NewSessionSheet.tsx` — 选中 Islo 时显示说明
- `web/src/components/composer/ChatComposer.tsx`、`web/src/components/composer/composer.css` — 长按停止的指针捕获
- `yanhuo-remote-v2/README.md` — 一行指引
