# 工具运行时（真实实现）

> 本文描述 `packages/tools/src/`（registry、schema、workspace、workspaceTools、patch、command、git、text、walk）。对应测试：`tests/unit/tools.test.ts`（6 个用例通过）+ core 集成路径。快照 2026-12-18。

## 1. 工具注册表与输入校验

`registry.ts`：工具名必须匹配 `^[A-Za-z][A-Za-z0-9_-]{0,127}$`；支持 aliases；重名或 alias 冲突直接抛错（装配期失败，不是运行期）。执行入口 `registry.execute(name, input, context)` 的顺序：

1. 查不到工具 → 返回 `isError` 结果，`errorType: "unknown_tool"`（不抛异常，错误对模型可见）；
2. `schema.ts` 的手写 JSON Schema 校验器验证输入：type/enum/minimum/maximum/pattern/items/required/additionalProperties；失败 → `errorType: "invalid_input"`，错误文本指明字段路径；
3. handler 抛异常 → 捕获为 `errorType: "tool_execution"` 的 `isError` 结果。

这三类错误都**不会使 turn 失败**，而是以 tool 消息反馈给模型。额外防线：模型输出的 `arguments` 本身不是合法 JSON 时，core 在 `parseToolInput` 里就放入 `__parse_error`，执行前即报错（`packages/core/src/index.ts` 第 699 行）。

## 2. 内建工具清单（12 个 workspace 工具 + 3 个 runtime 工具）

`workspaceToolDefinitions()`（`workspaceTools.ts` 第 498-640 行）：`read_file`、`write_file`、`edit_file`、`apply_patch`、`list_directory`（alias `list_dir`）、`glob`（alias `glob_files`）、`grep`（alias `grep_files`）、`run_command`、`todo`（alias `todo_write`）、`ask_user`、`git_inspect`。runtime 层追加 `load_skill`、`delegate_subagent`、`read_subagent`（`packages/runtime/src/index.ts`）。

能力标记驱动两处行为：`readOnly`/`write`/`command`/`destructive` 决定 core 的只读并行资格（见 agent-loop.md），也参与权限分类（`packages/permissions/src/classify.ts`）。

## 3. Workspace 边界（workspace.ts）

路径安全的全部逻辑：

- `cwd` 必须真实存在且是目录，**不存在时直接报错，绝不回退到 home 目录**（audit 文档的硬性要求，已落地）；
- 路径解析用"最近存在祖先的 realpath"：目标文件可能不存在（write_file 新文件），所以先向上找存在的祖先做 `fs.realpath`，再把剩余段拼回去——Windows 的 8.3 短名、junction、大小写差异都被归一；
- `pathWithin` 前缀比较判定边界；越界路径（含 `..` 逃逸、绝对路径、符号链接逃逸）一律拒绝；
- 路径含 null byte 拒绝； dangling symlink（指向不存在目标的链接）拒绝；
- glob/grep/list 的目录遍历（`walk.ts`）**不跟随符号链接**，并内建跳过目录：`.git/node_modules/.turbo/.next/dist/release`。

注意边界性质：这是**应用层**的路径校验，不是 OS sandbox。能读写文件的前提是宿主进程本身有权限；见 permissions.md 第 6 节的诚实声明。

## 4. 文件编辑可靠性

这是 coding agent 最容易出质量事故的部分，当前实现的处理：

**read_file**：UTF-8 解码 + BOM 处理；二进制文件用 `isProbablyBinary`（内容 NUL/控制字符比例）拒绝；输出带 1-based 行号；单行超 500 字符截断；`max_bytes` 默认 8MB、绝对上限 32MB；`limit` 最大 2000 行。

**write_file**：原子写入（`packages/shared/src/utils.ts` 的 write-temp-then-rename）+ 自动创建父目录；返回值带与旧内容的 unified diff（新文件则是全量 add diff）。

**edit_file**：
- 精确字符串替换，匹配前做**换行归一化**——模型不需要猜文件是 CRLF 还是 LF；
- 写回时保留原文件的 BOM 与**主导行尾风格**（统计 CRLF/LF 出现次数取多数）；
- 多处匹配且未设 `replace_all` → 报错（防止模型误改多处）；
- 可选乐观锁：`expected_mtime_ms`/`expected_hash`（sha256）不匹配则拒绝写入并报冲突——测试 `detects expected hash conflicts` 覆盖；
- 二进制文件拒绝编辑（`rejects binary files for text editing`）；
- 中文路径与 CRLF 保留有专门测试（`writes, reads, and locally edits Chinese paths while preserving CRLF`、`preserves dominant CRLF through edit_file`）。

**apply_patch**：真正的**多文件 unified diff**（不是 Codex 的 patch 格式）。`patch.ts` 的行为：支持 add/update/delete；**拒绝** rename、binary patch、绝对路径、workspace 外路径；所有文件的 patch 先完整解析+校验+规划，**任何写盘之前**全部验证完毕；`commitPlannedPatch` 在部分写入失败时**回滚已触碰的文件**到原始内容。这让多文件重构要么整体成功要么整体不动。

**diff 生成**：`text.ts` 的 `createUnifiedDiff` 是 LCS 算法，有 400 万 cell 的内存防爆上限，超限时退化为"整文件 delete+insert"的粗 diff——diff 变丑但功能正确。

## 5. 命令执行（command.ts）

- shell 选择：`auto` = Windows 用 `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command`（自动加 UTF-8 输出编码前缀，中文输出不乱码），POSIX 用 `/bin/sh -c`；`cmd` 仅 Windows 可选；
- **进程树杀除**：超时/取消时 Windows 用 `taskkill /pid <pid> /T /F`，POSIX 用 `detached` 进程组 + `kill(-pid)`——避免 `npm run` 之类的命令留下孤儿子进程；
- 输出捕获：stdout/stderr 分别流式收集，默认各 cap 64k 字符（`max_output_chars` 最大 512k），截断时**保留尾部**并标注省略字符数——编译错误的尾部通常比头部有用；
- 超时：默认 120 秒，`timeout_ms` 上限 600 秒；
- 退出码、信号、duration 都进 metadata。

## 6. 输出截断与遍历上限汇总

| 位置 | 上限 |
|---|---|
| read_file | 8MB 默认 / 32MB 绝对 / 2000 行 / 单行 500 字符 |
| run_command 输出 | 64k 默认 / 512k 上限（每路） |
| glob | 5000 结果 |
| list_directory | 5000 条目 |
| grep | 500 匹配 / context_lines ≤ 20 / 大文件跳过 |
| git_inspect log | 200 条 |
| MCP 工具结果归一化 | 64k 字符默认（`result.ts`，已接线 runtime 且有 fixture 测试） |

这些上限的存在比具体数值重要：模型上下文是稀缺资源，任何"把整个文件读进来"的行为都被结构性阻止。

## 7. git_inspect（git.ts）

只读 git：`status`/`diff`（含 `--stat`）/`log`/`show`/`blame`。全部子进程带 `GIT_OPTIONAL_LOCKS=0` 环境变量（不拿 optional lock，绝不阻塞用户自己的 git 操作）；revision 参数用正则白名单校验防注入；**没有任何写操作**（commit/checkout/clean 都不存在）。仓库变更走 `run_command`，也就是说写 git 操作必经权限管线的 command 审批——这是刻意的。

## 8. 验证状态

文件编辑/patch/命令执行有单元测试与 fixture（`packages/tools/.tmp-test/` 留存中文文件名、CRLF、symlink 逃逸测试遗迹），自动化测试通过。真实模型下的编辑可靠性（模型生成 patch 的格式合规率）**未验证**——这是工具设计中"模型能否正确使用"维度，只能靠真实模型回归回答。
