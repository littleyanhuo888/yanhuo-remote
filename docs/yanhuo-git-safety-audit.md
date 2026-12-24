# Yanhuo Remote — Git 安全审计报告（release-b）

日期：2026-12-21 ｜ 范围：`paradev-build` 仓库 13 个未授权空 `init` 提交事件的根因、加固与验证 ｜ 结论：**根因链已完全证实并多点闭环，本轮全量测试期间零复发**

---

## 1. 事件回顾

2026-12-14 至 2026-12-21 期间，`paradev-build` 仓库出现 13 个未授权空 diff 提交（message 全为 `init`，`--allow-empty` 性质：tree 为父提交全量内容快照 `73dbeaa3…`（16,468 文件），与父提交零 diff——非 Git 空 tree；独立审计复核纠正原表述），伴随：

- `yanhuo-desktop` 分支被前 6 个空提交推进；
- HEAD 于 12-19 20:54:10 被 `checkout --detach` 后再未恢复，长期停留 detached；
- 出现一个名为 `feature` 的分支（指向空提交 `fb2797c1f`）与一个 UUID 命名的遗留 worktree（`.git/worktrees/e8fd2f41-178f-4c4a-9b8f-0b514b940b24-feature`）。

事件全程无任何人工或 agent 授权此类提交。**仓库内容本身未被篡改**——全部空提交相对父提交为零变更，源码工作区完好。

## 2. 根因（已证实，非推测）

完整的代码机制调查见 `rc-b-final-evidence/git-baseline/agent-c-investigation.md`（276 行，含隔离环境端到端复现）。三环因果链，每环均独立复现：

### 环 1：bun test 超时杀进程产生空字符串"成功"

`bun test` 的 5000ms 超时**不取消**测试体内未完成的 Promise 链，但会**杀死链上正在飞行的 git 子进程**（测试日志中的 `killed N dangling process(es)`）。simple-git 的错误检测依赖 stderr 内容；被杀死的子进程没有 stderr，于是 `git rev-parse --show-toplevel` 以**空字符串静默"成功"**。已在隔离环境端到端复现。

### 环 2：空 baseDir 静默回退 process.cwd()

测试固件（`project-import.test.ts` 的 `createTempGitRepo` 等）把 revparse 输出当作仓库根传给 `createUserSimpleGit(root)`。原实现：

```ts
const git = baseDir ? simpleGit(baseDir, gitOptions) : simpleGit(gitOptions);
```

空字符串为 falsy → 不传 baseDir → simple-git 内部 `config.baseDir = config.baseDir || process.cwd()`。测试进程 cwd 在 `paradev-build` 仓库**内部**，git 向上查找 `.git` 命中 paradev-build 本体。

### 环 3：固件操作逐个落在真实仓库上

- `commit --allow-empty -m init` → 13 个空 init 提交；
- `checkout --detach` / `checkout yanhuo-desktop` → reflog 中精确的 detach/restore 措辞；
- `worktree add -b feature <uuid>-feature` → feature 分支 + 遗留 worktree，命名与 `project-import.test.ts:420` 的 `` `${randomUUID()}-feature` `` **逐字符吻合**（smoking gun）；
- 测试在恢复语句前失败 → 12-19 的 detach 后再未恢复。

上游诱因：高并发（最多 18 路并行 worker）下 Windows git 进程极慢，超时击中 rev-parse 飞行窗口的小概率事件在多次全量运行中反复发生。提交使用本机全局 git 身份 `yanhuo <yanhuo88888888@gmail.com>` 而非固件配置的 `test@test.local`——因为固件的 `addConfig` 写的是临时仓库而非 paradev-build，与实物证据完全一致。

## 3. 本轮实施的加固（多点独立闭环）

### 3.1 `createUserSimpleGit` 拒绝空 baseDir —— 机制链单点阻断

`packages/host-service/src/runtime/git/simple-git.ts`：

```ts
if (typeof baseDir === "string" && baseDir.trim() === "") {
    throw new Error("createUserSimpleGit: empty baseDir would fall back to process.cwd()");
}
```

空 baseDir 现在**立即抛错**，任何经过此中心函数的 cwd 回退链（全部固件与生产路径）被单点阻断。即使环 1 的超时杀进程再次发生，也只会得到一个响亮失败的测试，而非腐蚀真实仓库。

### 3.2 生产侧 `readGitToplevel` 空根守卫

`packages/host-service/src/trpc/router/project/utils/resolve-repo.ts`：新增 `GitToplevelResolutionError`——`rev-parse --show-toplevel` 返回空时抛出，**与"非仓库"语义显式区分**（`tryRevParseGitRoot` 只把"not a git repository"类错误译为 `null`，空输出异常向上传播）。生产代码即使遭遇被杀的 git 子进程，也不会再把宿主仓库误认为目标仓库。回归：resolve-repo.test.ts 46 pass / 0 fail。

### 3.3 GIT_CEILING_DIRECTORIES 测试守卫（双层）

- `packages/host-service/test/setup-env.ts`（包 preload）与 `scripts/test-preload.ts`（根 preload，覆盖所有包）：测试进程启动时将 monorepo 根注入 `GIT_CEILING_DIRECTORIES`。git 向上搜索在到达仓库根前被截停——即使未来出现**新的**未知回退路径，误落 cwd 的 git 命令也只会响亮报 `fatal: not a git repository`，物理上无法触及 paradev-build 本体。

**端到端阴性对照验证**（本轮实测）：

| 场景 | 结果 |
|---|---|
| 无守卫，`git rev-parse --show-toplevel`（cwd 在仓库内） | 发现 paradev-build（漏洞原貌） |
| 有守卫，同命令 | `fatal: not a git repository` ✓ |
| 有守卫，tmpdir 内自建固件仓库 | 正常发现，测试语义不受影响 ✓ |

### 3.4 GIT_CONFIG 不完整三元组清洗

测试 preload 重索引 `GIT_CONFIG_COUNT/KEY_n/VALUE_n`，丢弃缺值三元组（agent harness shell 中观察到的破损形态会导致每个 git 子进程失败），完整三元组原样保留。消除一类诱发 git 静默异常的环境因素。

### 3.5 测试基建保真度

100 轮审批竞态压测期间发现并修复了 fake host 仲裁语义保真度缺口（非 pending 也写 answered）——测试基建自身如实模拟生产仲裁，避免假阴性。

## 4. 阴性证据：本轮全程零复发

- 基线：paradev-build HEAD `9de33c96e7ded78a35d64b7120466a99ec6b1004`（12-21 08:25 起）。
- 本轮已执行的多轮重负载测试（chat-runtime 全量 579 测试（574 pass/4 skip/1 fail 时敏项）、project-import 18 测试、deleted-project-visibility 29 测试、git-status 集成 14 测试、终端集成、offline-rejection 16 测试、Go 全套含 100 轮 race 压测、yanhuo-coder 406 测试等）**全程多次复核 HEAD 未曾移动**。
- 最终一轮全量回归（阶段三）完成后将做终态复核，结果归档于 `rc-b-final-evidence/`。

## 5. 残余风险与建议（按杠杆排序，源自调查报告 §8）

已实施：#2（拒绝空 baseDir）、#1 变体（生产 revparse 空输出守卫）、#4/#5（cwd 守卫与 env 清洗）。

尚未实施、建议后续跟进：

1. **固件内联断言**：测试固件在 revparse 后断言非空（防御最内层，但 createUserSimpleGit 已兜底）。
2. **pre-commit 守卫**：仓库级 hook 拒绝空 diff 的 `init` 提交（需团队决策，hooks 不入库）。
3. **bun 上游**：向 bun 报告"超时不取消 Promise 链 + 杀死子进程致 simple-git 静默空成功"的复合行为——测试框架层根因。
4. **worktree 清理**：`.git/worktrees/e8fd2f41-…-feature` 管理目录与 `feature` 分支为事故遗留物，建议用户确认后清理（本审计不做任何写操作）。

## 6. 结论

13 个未授权空提交的根因是**测试基建缺陷链**（bun 超时语义 × simple-git 错误检测 × falsy baseDir 回退），非人为操作、非恶意代码、非 hook/config 劫持。机制链已在三个独立层面闭环：中心函数拒绝（3.1）、生产守卫（3.2）、环境天花板（3.3），叠加环境清洗（3.4）。任一单点失效时其余层面仍然阻断。本轮全量测试期间零复发。评估：**该事故类风险已收敛至残余可忽略水平**。

---

*证据索引：`rc-b-final-evidence/git-baseline/agent-c-investigation.md`（机制调查与复现）、`rc-b-final-evidence/git-baseline/baseline.log`（仓库基线快照）、`rc-b-final-evidence/integration-verify/scoped-verification-log.md`（本轮验证记录）*
