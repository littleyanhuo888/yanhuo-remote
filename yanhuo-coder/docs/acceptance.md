# 验收状态（Yanhuo Coder v0.2.0）

> 完整 0.2.0 发布前验收矩阵与产物哈希请见 `docs/v0.2.0-acceptance.md`。本文件同步更新至 v0.2.0 最新实测基线，清理此前 0.1.0 阶段（315 项测试 / 旧指纹 `583438bc...`）的过时记录。

## 1. 当前最新可复现命令

在 `yanhuo-coder/` 目录下：

```sh
bun run typecheck
bun run test
bun run test:unit
bun run test:integration
bun run test:acp
bun run test:binary
bun run test:context
bun run test:recovery
bun run test:permissions
bun run test:subagents
bun run benchmark
bun run benchmark:performance
bun run build
bun run acceptance
```

## 2. v0.2.0 实测汇总（2026-12-19）

- **版本号**：`0.2.0`（统一来源 `package.json` -> `packages/shared/src/version.ts`）
- **源码指纹**：`358012f1a5e4f359916937ee2dac46a565ff1967a88607c03c577fb1651f516a`
- **自动化全量测试（`TERM=xterm-256color`）**：`PASS` — **405/405 pass, 0 fail, 3,700 assertions (28 files)**
- **自动化全量测试（`TERM=dumb`）**：`PASS` — **405/405 pass, 0 fail, 3,700 assertions (28 files)**
- **100 轮上下文压力测试（`bun run test:context`）**：`PASS` — `context.test.ts` (6 pass) + `context-stress.ts` (1 pass, 117 assertions, 19.16s)
- **模拟编程基准 A–G（`bun run benchmark`）**：`PASS` — **7/7 通过**（含已实现的任务 G，`overallPass=true`，38 次工具调用，31 次 mock 请求，0 非预期改动）
- **性能基准（`bun run benchmark:performance`）**：`PASS` — 详见 `docs/performance-benchmark.md`
- **Windows ConPTY 6 场景（编译版 `yanhuo.exe` v0.2.0）**：`PASS` — **6/6 通过**（`mode=binary`, 7.74s），详见 `docs/terminal-acceptance.md`
- **真实桌面 `AcpAdapter` -> 编译版 `yanhuo.exe` v0.2.0**：`PASS` — 详见 `docs/binary-acp-compatibility.md`
- **桌面双引擎接入（`paradev-build` Host Service + UI + 18 语言 `check:i18n`）**：`PASS` — 详见 `docs/desktop-integration-readiness.md`
- **真实付费模型推理 & 真实自主编程 A–G**：`NOT TESTED`（本轮用户选择暂不授权真实付费模型，详见 `docs/real-model-compatibility.md`）
- **Linux x64 真实运行**：**`PASS`**（Ubuntu 22.04.5 LTS, Kernel 6.8.0-1060-aws x86_64，7/7 `linux-acceptance.sh` 全部通过，详见 `docs/linux-acceptance.md`）；**Linux arm64**：交叉编译 + ELF/SHA-256 `PASS`，真机运行 `NOT TESTED`
- **完整打包桌面 Electron UI / 真实云端 Host**：`NOT TESTED`（严格未改动正式安装目录 `%LOCALAPPDATA%\Programs\YanhuoRemote`）
