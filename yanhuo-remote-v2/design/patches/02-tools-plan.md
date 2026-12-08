# 补丁 02 · 工具行 / 计划卡 深度打磨

- **目标文件**:`design/mobile-h5-demo.html`(基线 2460 行,**LF 行尾**,UTF-8)
- **辖区**:JS 第 10 节 tool/plan/system 条目工厂(约 1550-1650、1775 行)+ 第 11 节 `tool_call` / `tool_call_update` / `tool_call_content_chunk` / `plan` / `plan_update` / `notice` 分支(约 1893-1948 行)+ CSS 聊天流「工具行 / 计划卡」部分(约 121-148 行)
- **铁律遵守**:JS 第 1-6 节(487-1177 行)与第 7 节图标表**零字节改动**;所有新代码仅位于第 10/11 节与工具行/计划卡 CSS;新视觉全部复用既有令牌(唯一新增字面色 `#7ab8ff` 为任务清单第 2 点明确指定);动效均为 150-200ms ease-out 微动效,被文件末尾既有的全局 `prefers-reduced-motion` 开关统一覆盖。
- **应用方式**:每个编辑小节为一次**整块替换**——`old_string` 在文件中出现**恰好 1 次**,用其整体替换为 `new_string`。所有编辑互不重叠、顺序无关。

## 优化点清单(与编辑的对应关系)

| # | 优化点 | 实现方式 | 涉及编辑 |
|---|--------|----------|----------|
| 1 | 工具行展开动画 | `.tool-body` 改 `grid-template-rows: 0fr→1fr` 过渡(160ms ease-out);chevron 改旋转 90°;展开瞬间整行背景短暂 `#1a1a1a`(JS 650ms 后摘除,160ms 淡出) | 编辑 1、3 |
| 2 | diff / 终端着色 | 工具卡输出按行首特征着色:`+`→绿 `#22c55e`(var(--idle))、`-`→红 `#ef4444`(var(--destructive))、`@@`→蓝 `#7ab8ff`、行号前缀(`12:`/`7|`/`N\t`)灰 var(--faint)、`$ `命令行加粗前景色(其余保持 muted) | 编辑 1、5 |
| 3 | 40 行截断改交互式 | 不再硬截断:预览 40 行后追加可点行「+N 行已折叠 · 点击展开全部」(mono 12 amber),点击渲染全部且**不再折叠回去**(`item.expandAll` 单向状态) | 编辑 1、3、5 |
| 4 | 状态徽章体系 | 运行中盲文 spinner / ERROR 红 / REJECTED muted(既有,保留);**INTERRUPTED 改 amber**(此前与 REJECTED 同为 muted);完成态默认无徽章,行 hover 显示 muted「✓」(`.done` + `.t-ok`)。turn 终态联动沿用既有链路:`finalizeTurn → updateTurnChip(第 12 节)→ sweepSession`,把该 turn 下仍 pending/in_progress 的工具卡置为 INTERRUPTED | 编辑 1、3、4、7 |
| 5 | 工具行分组计数 | 同一 turn 内连续 3+ 个工具条目:在首个工具行上方插入 `tool-group` 分组线「N 个工具调用 + 收起/展开」,整组 200ms 淡入淡出后 display 切换;组后续增条目自动并入并更新计数;分组行随 `state.msgs` 持久化,`rebuildStream` 原生支持 | 编辑 1、5、8、9、10 |
| 6 | 计划卡交互 | 步骤状态变化时 `p-mark` 150ms scale 1→1.2→1 弹动;完成项删除线改伪元素 `width 0→100%` 160ms 过渡;标题行「Plan」右侧新增完成计数「2/5」(mono 12 muted)并随 plan_update 刷新;整卡可折叠(标题行点击,steps 包一层 `plan-steps-wrap` 走 0fr→1fr,chevron 随动) | 编辑 2、6、11 |
| 7 | plan_update 增量 | **确认现有实现已是补丁合并**:按 `planId` 定位计划卡、按 `stepId` 更新单行(`row.className` + `setPlanStepMark`),无整卡重绘,无需改动;仅在既有单行更新上叠加弹动与计数刷新 | 编辑 11 |
| 8 | content_chunk 流式 | **确认现有实现已满足**:分支把增量文本累进 `item.live` 后 `buildToolDetail` 重渲染,`item.pre.scrollTop = scrollHeight` 保持贴底;未展开时 header 盲文 spinner 由既有状态机维持。重写后的 `buildToolDetail` 完整保留该行为 | 编辑 5(行为保留) |

---

## 编辑 1 — CSS 工具行:展开动画 / chevron 90° / 行着色 / t-more / 徽章 / 分组线

参考行号:130-136(`grep -cF '.tool-body { display: none; margin: 2px 0 4px 8px; padding-left: 12px; border-left: 2px solid rgba(255, 255, 255, 0.12); }'` → **1**)

**old_string**

```text
.t-chev { color: var(--faint); transition: transform 150ms ease; }
.tool-row.has-detail .t-chev { display: block; }
.tool-row:not(.has-detail) .t-chev { display: none; }
.tool-row.open .t-chev { transform: rotate(180deg); }
.tool-body { display: none; margin: 2px 0 4px 8px; padding-left: 12px; border-left: 2px solid rgba(255, 255, 255, 0.12); }
.tool-row.open .tool-body { display: block; }
.t-io { margin: 0; font-family: var(--mono); font-size: 12px; color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 420px; overflow-y: auto; user-select: text; }
```

**new_string**

```text
.t-chev { color: var(--faint); transition: transform 160ms ease-out; }
.tool-row.has-detail .t-chev { display: block; }
.tool-row:not(.has-detail) .t-chev { display: none; }
.tool-row.open .t-chev { transform: rotate(90deg); }
/* 展开/收起:grid-template-rows 0fr→1fr(160ms ease-out);展开瞬间整行背景短暂 #1a1a1a */
.tool-body { display: grid; grid-template-rows: 0fr; margin: 0 0 0 8px; transition: grid-template-rows 160ms ease-out; }
.tool-body-clip { overflow: hidden; min-height: 0; }
.tool-body-pad { margin: 2px 0 4px; padding-left: 12px; border-left: 2px solid rgba(255, 255, 255, 0.12); }
.tool-row.open .tool-body { grid-template-rows: 1fr; }
.tool-row { transition: opacity 200ms ease-out, background 160ms ease-out; }
.tool-row.flash { background: #1a1a1a; }
.t-io { margin: 0; font-family: var(--mono); font-size: 12px; color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 420px; overflow-y: auto; user-select: text; }
/* 工具卡输出按行首着色:diff 的 +/-/@@、行号前缀灰、终端 "$ " 命令行加粗前景色 */
.t-io .ln-add { color: var(--idle); }
.t-io .ln-del { color: var(--destructive); }
.t-io .ln-hunk { color: #7ab8ff; }
.t-io .lnum { color: var(--faint); }
.t-io .ln-cmd { color: var(--fg); font-weight: 600; }
/* 超 40 行的「+N 行已折叠 · 点击展开全部」交互行(mono 12 amber) */
.t-more { display: block; margin: 6px 0 2px; padding: 2px 0; font-family: var(--mono); font-size: 12px; color: var(--amber); text-align: left; }
.t-more:active { opacity: 0.6; }
/* 状态徽章:INTERRUPTED amber(REJECTED 仍是默认 muted);完成态悬停显示 muted ✓ */
.t-note.interrupted { color: var(--amber); }
.t-ok { display: none; font-family: var(--mono); font-size: 11px; color: var(--muted); }
.tool-row.done:hover .t-ok { display: inline; }
/* 工具分组线:同 turn 连续 3+ 个工具调用时的「N 个工具调用」行 */
.tool-group { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 28px; padding: 0 4px; font-family: var(--mono); font-size: 12px; color: var(--muted); text-align: left; }
.tool-group:active { opacity: 0.7; }
.tool-group .tg-count { flex: 1 1 auto; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tool-group .tg-toggle { flex: 0 0 auto; color: var(--faint); }
.tool-row.grp-fade { opacity: 0; }
.tool-row.grp-hidden { display: none; }
```

---

## 编辑 2 — CSS 计划卡:可折叠 / 完成计数 / 弹动 / 删除线过渡

参考行号:138-148(`grep -cF '.plan-step.completed .p-text { color: var(--muted); text-decoration: line-through; }'` → **1**)

**old_string**

```text
/* 计划卡 */
.plan-card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 12px; }
.plan-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 8px; }
.plan-label { font-size: 13px; font-weight: 600; }
.plan-title { font-size: 13px; color: var(--muted); min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.plan-steps { display: flex; flex-direction: column; gap: 7px; }
.plan-step { display: flex; gap: 9px; align-items: flex-start; font-size: 13px; line-height: 1.4; }
.p-mark { flex: 0 0 auto; width: 16px; height: 16px; display: flex; align-items: center; justify-content: center; font-size: 13px; color: var(--muted); line-height: 1; }
.plan-step.completed .p-mark { color: var(--idle); }
.plan-step.completed .p-text { color: var(--muted); text-decoration: line-through; }
.plan-step.in_progress .p-mark { color: var(--working); }
```

**new_string**

```text
/* 计划卡(标题行点击整卡折叠;完成计数;步骤状态弹动;删除线 width 过渡) */
.plan-card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 12px; }
.plan-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 8px; cursor: pointer; }
.plan-label { font-size: 13px; font-weight: 600; }
.plan-count { font-family: var(--mono); font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
.plan-title { font-size: 13px; color: var(--muted); min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.plan-head .p-chev { flex: 0 0 auto; margin-left: auto; color: var(--faint); transition: transform 160ms ease-out; }
.plan-card.collapsed .p-chev { transform: rotate(-90deg); }
.plan-steps-wrap { display: grid; grid-template-rows: 1fr; transition: grid-template-rows 160ms ease-out; }
.plan-card.collapsed .plan-steps-wrap { grid-template-rows: 0fr; }
.plan-steps { display: flex; flex-direction: column; gap: 7px; overflow: hidden; min-height: 0; }
.plan-step { display: flex; gap: 9px; align-items: flex-start; font-size: 13px; line-height: 1.4; }
.p-mark { flex: 0 0 auto; width: 16px; height: 16px; display: flex; align-items: center; justify-content: center; font-size: 13px; color: var(--muted); line-height: 1; }
.plan-step.mark-pop .p-mark { animation: pmark-pop 150ms ease-out; }
@keyframes pmark-pop { 0% { transform: scale(1); } 50% { transform: scale(1.2); } 100% { transform: scale(1); } }
.plan-step .p-text { position: relative; }
.plan-step .p-text::after { content: ""; position: absolute; left: 0; top: 52%; height: 1px; width: 0; background: var(--muted); transition: width 160ms ease-out; }
.plan-step.completed .p-mark { color: var(--idle); }
.plan-step.completed .p-text { color: var(--muted); }
.plan-step.completed .p-text::after { width: 100%; }
.plan-step.in_progress .p-mark { color: var(--working); }
```

---

## 编辑 3 — JS `makeToolItem`:0fr 动画结构(clip/pad)+ t-ok 徽章位 + 展开闪烁

参考行号:1550-1578(`grep -cF "'<span class=\"t-note\"></span>' + svg('chevD', 14, 'ic t-chev');"` → **1**)

**old_string**

```text
/* 工具行:单行 header 28px + 可展开详情(左 border 2px,mono 12) */
function makeToolItem(sessionId, tc) {
  const el = document.createElement('div');
  el.className = 'tool-row';
  const head = document.createElement('button');
  head.className = 'tool-head';
  head.innerHTML = '<span class="t-ico"></span><span class="t-title"></span>' +
    '<span class="t-spin"></span>' +
    '<span class="t-err">' + svg('circleX', 12) + '<span class="t-err-txt">ERROR</span></span>' +
    '<span class="t-note"></span>' + svg('chevD', 14, 'ic t-chev');
  const body = document.createElement('div');
  body.className = 'tool-body';
  const pre = document.createElement('pre');
  pre.className = 't-io';
  body.appendChild(pre);
  el.appendChild(head); el.appendChild(body);
  const item = { id: uid('item'), type: 'tool', el: el, pre: pre,
    title: '', name: '', status: '', rawInput: undefined, rawOutput: undefined, live: '',
    hasDetail: false, expanded: false, brailleTimer: null,
    ico: $('.t-ico', el), tTitle: $('.t-title', el), tSpin: $('.t-spin', el),
    tErr: $('.t-err', el), tNote: $('.t-note', el) };
  head.addEventListener('click', () => {
    if (!item.hasDetail) return;
    item.expanded = !item.expanded;
    el.classList.toggle('open', item.expanded);
  });
  patchToolItem(item, tc);
  return item;
}
```

**new_string**

```text
/* 工具行:单行 header 28px + 可展开详情(左 border 2px,mono 12;展开 0fr→1fr 动画 + 行背景闪烁) */
function makeToolItem(sessionId, tc) {
  const el = document.createElement('div');
  el.className = 'tool-row';
  const head = document.createElement('button');
  head.className = 'tool-head';
  head.innerHTML = '<span class="t-ico"></span><span class="t-title"></span>' +
    '<span class="t-spin"></span>' +
    '<span class="t-err">' + svg('circleX', 12) + '<span class="t-err-txt">ERROR</span></span>' +
    '<span class="t-note"></span><span class="t-ok">✓</span>' + svg('chevD', 14, 'ic t-chev');
  const body = document.createElement('div');
  body.className = 'tool-body';
  const clip = document.createElement('div');
  clip.className = 'tool-body-clip';
  const pad = document.createElement('div');
  pad.className = 'tool-body-pad';
  const pre = document.createElement('pre');
  pre.className = 't-io';
  pad.appendChild(pre);
  clip.appendChild(pad);
  body.appendChild(clip);
  el.appendChild(head); el.appendChild(body);
  const item = { id: uid('item'), type: 'tool', el: el, pre: pre,
    title: '', name: '', status: '', rawInput: undefined, rawOutput: undefined, live: '',
    hasDetail: false, expanded: false, expandAll: false, brailleTimer: null, flashTimer: null, moreEl: null,
    ico: $('.t-ico', el), tTitle: $('.t-title', el), tSpin: $('.t-spin', el),
    tErr: $('.t-err', el), tNote: $('.t-note', el) };
  head.addEventListener('click', () => {
    if (!item.hasDetail) return;
    item.expanded = !item.expanded;
    el.classList.toggle('open', item.expanded);
    if (item.expanded) flashToolOpen(item);
  });
  patchToolItem(item, tc);
  return item;
}
/* 展开瞬间整行背景短暂 #1a1a1a(650ms 后经 160ms 过渡淡出) */
function flashToolOpen(item) {
  item.el.classList.add('flash');
  clearTimeout(item.flashTimer);
  item.flashTimer = setTimeout(() => item.el.classList.remove('flash'), 650);
}
```

---

## 编辑 4 — JS `patchToolItem`:`done` 徽章态 + `t-note` 类名复位

参考行号:1588-1602(实测锚点起止;`grep -cF 'if (tc.status !== undefined && tc.status) {'` → **1**)

**old_string**

```text
  if (tc.status !== undefined && tc.status) {
    item.status = tc.status;
    stopTimer(item.brailleTimer); item.brailleTimer = null;
    if (tc.status === 'in_progress' || tc.status === 'pending') {
      item.tSpin.style.display = '';
      item.brailleTimer = startBrailleEl(item.tSpin);
      item.tErr.style.display = 'none'; item.tNote.style.display = 'none'; item.tNote.textContent = '';
    } else {
      item.tSpin.style.display = 'none';
      if (tc.status === 'failed') { item.tErr.style.display = ''; item.tNote.style.display = 'none'; }
      else if (tc.status === 'rejected') { item.tErr.style.display = 'none'; item.tNote.textContent = 'REJECTED'; item.tNote.style.display = ''; }
      else if (tc.status === 'completed') { item.tErr.style.display = 'none'; item.tNote.style.display = 'none'; }
    }
  }
  buildToolDetail(item);
```

**new_string**

```text
  if (tc.status !== undefined && tc.status) {
    item.status = tc.status;
    item.el.classList.toggle('done', tc.status === 'completed');
    stopTimer(item.brailleTimer); item.brailleTimer = null;
    if (tc.status === 'in_progress' || tc.status === 'pending') {
      item.tSpin.style.display = '';
      item.brailleTimer = startBrailleEl(item.tSpin);
      item.tNote.className = 't-note';
      item.tErr.style.display = 'none'; item.tNote.style.display = 'none'; item.tNote.textContent = '';
    } else {
      item.tSpin.style.display = 'none';
      if (tc.status === 'failed') { item.tErr.style.display = ''; item.tNote.style.display = 'none'; }
      else if (tc.status === 'rejected') { item.tErr.style.display = 'none'; item.tNote.className = 't-note'; item.tNote.textContent = 'REJECTED'; item.tNote.style.display = ''; }
      else if (tc.status === 'completed') { item.tErr.style.display = 'none'; item.tNote.style.display = 'none'; }
    }
  }
  buildToolDetail(item);
```

---

## 编辑 5 — JS `buildToolDetail` 重写:行着色 + 交互式 40 行截断 + 新增工具分组函数

参考行号:1604-1627(`grep -cF "lines.push('…(已截断 ' + over + ' 行');"` → **1**)

**old_string**

```text
/* 详情:input / 流式 output / 整块 output,预览截断 40 行 */
function buildToolDetail(item) {
  const parts = [];
  if (item.rawInput !== undefined && item.rawInput !== null) parts.push('input\n' + pretty(item.rawInput));
  if (item.live) parts.push('output(stream)\n' + item.live.replace(/\n+$/, ''));
  if (item.rawOutput !== undefined && item.rawOutput !== null) parts.push('output\n' + pretty(item.rawOutput));
  const has = parts.length > 0;
  if (has !== item.hasDetail) {
    item.hasDetail = has;
    item.el.classList.toggle('has-detail', has);
    if (!has) { item.expanded = false; item.el.classList.remove('open'); }
  }
  if (!has) { item.pre.textContent = ''; return; }
  let text = parts.join('\n\n');
  const lines = text.split('\n');
  if (lines.length > 40) {
    const over = lines.length - 40;
    lines.length = 40;
    lines.push('…(已截断 ' + over + ' 行)');
    text = lines.join('\n');
  }
  item.pre.textContent = text;
  item.pre.scrollTop = item.pre.scrollHeight;
}
```

**new_string**

```text
/* 行首特征 → 着色行:diff 的 "+"绿 / "-"红 / "@@"蓝,行号前缀灰,终端 "$ " 命令行加粗前景色 */
function toolLineSpan(line) {
  const span = document.createElement('span');
  if (/^\$/.test(line)) { span.className = 'ln-cmd'; span.textContent = line; return span; }
  const num = line.match(/^(\s*\d+[:|\t])([\s\S]*)$/);
  if (num) {
    const nEl = document.createElement('span');
    nEl.className = 'lnum';
    nEl.textContent = num[1];
    span.appendChild(nEl);
    span.appendChild(document.createTextNode(num[2]));
    return span;
  }
  if (/^@@/.test(line)) span.className = 'ln-hunk';
  else if (/^\+/.test(line)) span.className = 'ln-add';
  else if (/^-/.test(line)) span.className = 'ln-del';
  span.textContent = line;
  return span;
}
/* 详情:input / 流式 output / 整块 output;预览 40 行,超出给「+N 行已折叠 · 点击展开全部」交互行(展开后不再折叠) */
function buildToolDetail(item) {
  const parts = [];
  if (item.rawInput !== undefined && item.rawInput !== null) parts.push('input\n' + pretty(item.rawInput));
  if (item.live) parts.push('output(stream)\n' + item.live.replace(/\n+$/, ''));
  if (item.rawOutput !== undefined && item.rawOutput !== null) parts.push('output\n' + pretty(item.rawOutput));
  const has = parts.length > 0;
  if (has !== item.hasDetail) {
    item.hasDetail = has;
    item.el.classList.toggle('has-detail', has);
    if (!has) { item.expanded = false; item.el.classList.remove('open'); }
  }
  if (!has) {
    item.pre.textContent = '';
    if (item.moreEl) { item.moreEl.remove(); item.moreEl = null; }
    return;
  }
  const lines = parts.join('\n\n').split('\n');
  const PREVIEW_LINES = 40;
  const over = lines.length - PREVIEW_LINES;
  const shown = over > 0 && !item.expandAll ? lines.slice(0, PREVIEW_LINES) : lines;
  item.pre.textContent = '';
  const frag = document.createDocumentFragment();
  for (let i = 0; i < shown.length; i++) {
    if (i) frag.appendChild(document.createTextNode('\n'));
    frag.appendChild(toolLineSpan(shown[i]));
  }
  item.pre.appendChild(frag);
  if (over > 0 && !item.expandAll) {
    if (!item.moreEl) {
      const more = document.createElement('button');
      more.className = 't-more';
      more.type = 'button';
      more.addEventListener('click', () => { item.expandAll = true; buildToolDetail(item); });
      item.moreEl = more;
      item.pre.parentNode.appendChild(more);
    }
    item.moreEl.textContent = '+' + over + ' 行已折叠 · 点击展开全部';
  } else if (item.moreEl) {
    item.moreEl.remove();
    item.moreEl = null;
  }
  item.pre.scrollTop = item.pre.scrollHeight;
}
/* 工具分组:同一 turn 内连续 3+ 个工具调用,在首个工具行上方插分组线(整组可收起/展开,200ms) */
function groupToolsIfNeeded(sessionId) {
  const arr = state.msgs[sessionId];
  if (!arr) return;
  let start = arr.length;
  while (start > 0 && arr[start - 1].type === 'tool') start--;
  const run = arr.length - start;
  if (run < 3) return;
  const prev = start > 0 ? arr[start - 1] : null;
  if (prev && prev.type === 'toolgroup') {
    prev.tools = arr.slice(start);
    refreshToolGroup(prev);
    return;
  }
  const gEl = document.createElement('button');
  gEl.type = 'button';
  gEl.className = 'tool-group';
  const g = { id: uid('item'), type: 'toolgroup', el: gEl, tools: arr.slice(start), collapsed: false,
    countEl: document.createElement('span'), togEl: document.createElement('span') };
  g.countEl.className = 'tg-count';
  g.togEl.className = 'tg-toggle';
  gEl.appendChild(g.countEl);
  gEl.appendChild(g.togEl);
  gEl.addEventListener('click', () => setToolGroupCollapsed(g, !g.collapsed));
  arr.splice(start, 0, g);
  const root = chatRoot(sessionId);
  if (root && g.tools[0] && g.tools[0].el.parentNode === root) root.insertBefore(gEl, g.tools[0].el);
  refreshToolGroup(g);
}
/* 分组行文案:计数 + 收起/展开;折叠态下补藏新加入的条目 */
function refreshToolGroup(g) {
  g.countEl.textContent = g.tools.length + ' 个工具调用';
  g.togEl.textContent = g.collapsed ? '展开' : '收起';
  if (g.collapsed) for (const t of g.tools) t.el.classList.add('grp-hidden');
}
/* 整组收起/展开:先 200ms 淡出再 display 切换;展开时下一帧淡入 */
function setToolGroupCollapsed(g, collapsed) {
  g.collapsed = collapsed;
  g.togEl.textContent = collapsed ? '展开' : '收起';
  if (collapsed) {
    for (const t of g.tools) t.el.classList.add('grp-fade');
    setTimeout(() => {
      if (!g.collapsed) return;
      for (const t of g.tools) { t.el.classList.remove('grp-fade'); t.el.classList.add('grp-hidden'); }
    }, 200);
  } else {
    for (const t of g.tools) { t.el.classList.remove('grp-hidden'); t.el.classList.add('grp-fade'); }
    requestAnimationFrame(() => { for (const t of g.tools) t.el.classList.remove('grp-fade'); });
  }
}
```

---

## 编辑 6 — JS `makePlanItem` / `setPlanStepMark`:计数 + 折叠 + 弹动

参考行号:1628-1649(实测锚点起止;`grep -cF "return { id: uid('item'), type: 'plan', el: el, planId: plan.planId, steps: stepEls };"` → **1**)

**old_string**

```text
/* 计划卡:Plan 标题 + ○/◐/✓ 清单,完成项删除线 */
function makePlanItem(sessionId, plan) {
  const el = document.createElement('div');
  el.className = 'plan-card';
  el.innerHTML = '<div class="plan-head"><span class="plan-label">Plan</span><span class="plan-title"></span></div><div class="plan-steps"></div>';
  $('.plan-title', el).textContent = plan.title || '';
  const stepsWrap = $('.plan-steps', el);
  const stepEls = {};
  for (const s of (plan.steps || [])) {
    const row = document.createElement('div');
    row.className = 'plan-step ' + (s.status || 'pending');
    row.innerHTML = '<span class="p-mark"></span><span class="p-text"></span>';
    $('.p-text', row).textContent = s.text;
    setPlanStepMark(row, s.status || 'pending');
    stepsWrap.appendChild(row);
    stepEls[s.id] = row;
  }
  return { id: uid('item'), type: 'plan', el: el, planId: plan.planId, steps: stepEls };
}
function setPlanStepMark(row, status) {
  $('.p-mark', row).textContent = status === 'completed' ? '✓' : status === 'in_progress' ? '◐' : '○';
}
```

**new_string**

```text
/* 计划卡:Plan 标题 + 完成计数 + ○/◐/✓ 清单;标题行点击整卡折叠;步骤状态变化弹动 */
function makePlanItem(sessionId, plan) {
  const el = document.createElement('div');
  el.className = 'plan-card';
  el.innerHTML = '<div class="plan-head"><span class="plan-label">Plan</span><span class="plan-count"></span><span class="plan-title"></span>' + svg('chevD', 12, 'ic p-chev') + '</div><div class="plan-steps-wrap"><div class="plan-steps"></div></div>';
  $('.plan-title', el).textContent = plan.title || '';
  const stepsWrap = $('.plan-steps', el);
  const stepEls = {};
  for (const s of (plan.steps || [])) {
    const row = document.createElement('div');
    row.className = 'plan-step ' + (s.status || 'pending');
    row.innerHTML = '<span class="p-mark"></span><span class="p-text"></span>';
    $('.p-text', row).textContent = s.text;
    setPlanStepMark(row, s.status || 'pending');
    stepsWrap.appendChild(row);
    stepEls[s.id] = row;
  }
  const item = { id: uid('item'), type: 'plan', el: el, planId: plan.planId, steps: stepEls,
    countEl: $('.plan-count', el), collapsed: false };
  $('.plan-head', el).addEventListener('click', () => {
    item.collapsed = !item.collapsed;
    el.classList.toggle('collapsed', item.collapsed);
  });
  updatePlanCount(item);
  return item;
}
/* 完成计数 "2/5"(mono 12 muted),plan_update 后同步刷新 */
function updatePlanCount(item) {
  if (!item.countEl) return;
  const rows = Object.keys(item.steps).map(k => item.steps[k]);
  const done = rows.filter(r => r.classList.contains('completed')).length;
  item.countEl.textContent = done + '/' + rows.length;
}
/* 步骤标记;pop=true 时图标 150ms 缩放弹一下(1→1.2→1) */
function setPlanStepMark(row, status, pop) {
  $('.p-mark', row).textContent = status === 'completed' ? '✓' : status === 'in_progress' ? '◐' : '○';
  if (pop) {
    row.classList.remove('mark-pop');
    void row.offsetWidth;
    row.classList.add('mark-pop');
  }
}
```

---

## 编辑 7 — JS `sweepSession`:INTERRUPTED 徽章转 amber

参考行号:1781-1787(实测锚点起止;`grep -cF "item.tNote.textContent = 'INTERRUPTED';"` → **1**)

**old_string**

```text
    if (item.status === 'in_progress' || item.status === 'pending') {
      item.status = 'interrupted';
      item.tSpin.style.display = 'none';
      item.tErr.style.display = 'none';
      item.tNote.textContent = 'INTERRUPTED';
      item.tNote.style.display = '';
    }
```

**new_string**

```text
    if (item.status === 'in_progress' || item.status === 'pending') {
      item.status = 'interrupted';
      item.tSpin.style.display = 'none';
      item.tErr.style.display = 'none';
      item.tNote.textContent = 'INTERRUPTED';
      item.tNote.className = 't-note interrupted';
      item.tNote.style.display = '';
    }
```

---

## 编辑 8 — JS 第 11 节 `tool_call` 分支:新建条目后挂分组检测

参考行号:1893-1902(实测锚点起止;`grep -cF "case 'tool_call': {"` → **1**)

**old_string**

```text
    case 'tool_call': {
      const tc = ev.toolCall;
      let item = tools[tc.toolCallId];
      if (!item) {
        item = makeToolItem(ev.sessionId, tc);
        tools[tc.toolCallId] = appendItem(ev.sessionId, item);
      } else { patchToolItem(item, tc); }
      scrollNeeded = true;
      break;
    }
```

**new_string**

```text
    case 'tool_call': {
      const tc = ev.toolCall;
      let item = tools[tc.toolCallId];
      if (!item) {
        item = makeToolItem(ev.sessionId, tc);
        tools[tc.toolCallId] = appendItem(ev.sessionId, item);
        groupToolsIfNeeded(ev.sessionId);
      } else { patchToolItem(item, tc); }
      scrollNeeded = true;
      break;
    }
```

---

## 编辑 9 — JS 第 11 节 `tool_call_update` 分支:补建条目后挂分组检测

参考行号:1903-1910(实测锚点起止;`grep -cF "if (!item) { item = makeToolItem(ev.sessionId, tc); tools[tc.toolCallId] = appendItem(ev.sessionId, item); }"` → **1**)

**old_string**

```text
    case 'tool_call_update': {
      const tc = ev.toolCall;
      let item = tools[tc.toolCallId];
      if (!item) { item = makeToolItem(ev.sessionId, tc); tools[tc.toolCallId] = appendItem(ev.sessionId, item); }
      else { patchToolItem(item, tc); }
      scrollNeeded = true;
      break;
    }
```

**new_string**

```text
    case 'tool_call_update': {
      const tc = ev.toolCall;
      let item = tools[tc.toolCallId];
      if (!item) { item = makeToolItem(ev.sessionId, tc); tools[tc.toolCallId] = appendItem(ev.sessionId, item); groupToolsIfNeeded(ev.sessionId); }
      else { patchToolItem(item, tc); }
      scrollNeeded = true;
      break;
    }
```

---

## 编辑 10 — JS 第 11 节 `tool_call_content_chunk` 分支:补建条目后挂分组检测

参考行号:1914-1917(实测锚点起止;`grep -cF "name: 'Stream', title: '实时输出', status: 'in_progress' }"` → **1**)

**old_string**

```text
      if (!item) {
        item = makeToolItem(ev.sessionId, { toolCallId: tc.toolCallId, name: 'Stream', title: '实时输出', status: 'in_progress' });
        tools[tc.toolCallId] = appendItem(ev.sessionId, item);
      }
```

**new_string**

```text
      if (!item) {
        item = makeToolItem(ev.sessionId, { toolCallId: tc.toolCallId, name: 'Stream', title: '实时输出', status: 'in_progress' });
        tools[tc.toolCallId] = appendItem(ev.sessionId, item);
        groupToolsIfNeeded(ev.sessionId);
      }
```

---

## 编辑 11 — JS 第 11 节 `plan_update` 分支:单行更新上叠加弹动 + 计数刷新

参考行号:1939-1945(实测锚点起止;`grep -cF "row.className = 'plan-step ' + status;"` → **1**)

**old_string**

```text
      } else {
        const row = item.steps[stepId];
        if (row) {
          row.className = 'plan-step ' + status;
          setPlanStepMark(row, status);
        }
      }
```

**new_string**

```text
      } else {
        const row = item.steps[stepId];
        if (row) {
          row.className = 'plan-step ' + status;
          setPlanStepMark(row, status, true);
        }
        updatePlanCount(item);
      }
```

---

## 自查记录

- 基线状态:`wc -l` = 2460 行;`file` 报告 UTF-8;`od -c` 确认 **LF 行尾**(所有 old_string 按当前文件逐字节核对,无 CRLF)。
- 11 个 `old_string` 全文唯一性:用 node 脚本对 `design/mobile-h5-demo.html` 做 `split(old).length - 1` 精确计数,全部 = **1**(见下);11 个 `new_string` 在当前文件中出现次数全部 = **0**(不会误配)。
- `grep -cF` 锚点片段计数(命令均在 `design/` 下对 `mobile-h5-demo.html` 执行):

| 编辑 | grep -cF 验证片段 | 计数 |
|------|-------------------|------|
| 1 | `.tool-body { display: none; margin: 2px 0 4px 8px; padding-left: 12px; border-left: 2px solid rgba(255, 255, 255, 0.12); }` | 1 |
| 2 | `.plan-step.completed .p-text { color: var(--muted); text-decoration: line-through; }` | 1 |
| 3 | `'<span class="t-note"></span>' + svg('chevD', 14, 'ic t-chev');` | 1 |
| 4 | `if (tc.status !== undefined && tc.status) {` | 1 |
| 5 | `lines.push('…(已截断 ' + over + ' 行)');` | 1 |
| 6 | `return { id: uid('item'), type: 'plan', el: el, planId: plan.planId, steps: stepEls };` | 1 |
| 7 | `item.tNote.textContent = 'INTERRUPTED';` | 1 |
| 8 | `case 'tool_call': {` | 1 |
| 9 | `if (!item) { item = makeToolItem(ev.sessionId, tc); tools[tc.toolCallId] = appendItem(ev.sessionId, item); }` | 1 |
| 10 | `name: 'Stream', title: '实时输出', status: 'in_progress' }` | 1 |
| 11 | `row.className = 'plan-step ' + status;` | 1 |

- 精确全文唯一性(逐字节,含换行)由 node 脚本对基线文件做 `split(old).length - 1` 精确计数,11/11 通过:
  `old#1..#11 出现次数 = 1×11;new#1..#11 出现次数 = 0×11(不会误配)`
- 顺序模拟应用:11 个编辑按序替换全部命中且仅命中 1 次;应用后每个 `new_string` 恰好出现 1 次;应用后总行数 2624(基线 2460,+164 行)。
- 锚点实测起止行(基线):#1 130-136 / #2 138-148 / #3 1550-1578 / #4 1588-1602 / #5 1604-1627 / #6 1628-1649 / #7 1781-1787 / #8 1893-1902 / #9 1903-1910 / #10 1914-1917 / #11 1939-1945 —— 全部位于 CSS 聊天流工具行/计划卡块与 JS 第 10/11 节,**与保护区 487-1177 无交集**。
- 保护区逐字节校验:应用补丁后的文件中,基线第 1-6 节(487-1177 行)与第 7 节图标表(1178-1250 行)原文**均完整 contiguous 出现,零字节改动**。
- 语法检查:应用后抽取 `<script>` 全文过 `node --check` 通过;无重复函数定义名。
- 行为冒烟测试(node + DOM 桩,针对补丁新增的 `toolLineSpan` / `buildToolDetail`):
  - 行首着色分类 7/7(`$ `→cmd、`+`→add、`-`→del、`@@`→hunk、`42:`→行号灰、JSON/中文行→默认 muted);
  - 40 行交互截断:56 行内容 → 预览渲染恰 40 行(40 span + 39 分隔 = 79 节点),交互行文案「+16 行已折叠 · 点击展开全部」(56−40=16 ✓,amber mono 12);
  - 点击交互行 → `expandAll` 单向置位,重复渲染不复活折叠,`more` 移除;全量渲染 56 行(111 节点 = 56+55 ✓);
  - 详情消失(rawInput/live/rawOutput 全空)→ `moreEl` 清空、`has-detail` 摘除、`expanded` 复位。
- 新标识符(`t-ok`/`plan-count`/`plan-steps-wrap`/`tool-body-clip`/`tool-body-pad`/`grp-fade`/`grp-hidden`/`mark-pop`/`pmark-pop`/`ln-add`/`ln-del`/`ln-hunk`/`lnum`/`ln-cmd`/`t-more`/`tg-count`/`tg-toggle`/`tool-group`/`toolgroup`/`expandAll`/`moreEl`/`flashTimer` 等)在基线文件中出现次数均为 0,无命名冲突。
- 行为兼容性核对:`state.msgs` 数组被 `rebuildStream`/`clearWorkingRow`/`ensureAgentActions` 等直接遍历,新增 `toolgroup` 条目含 `el` 字段,重进会话由既有 `rebuildStream` 原样重建;演示抽屉 `plan_update` 按钮依赖 `item.steps[k].classList.contains('in_progress')`,本补丁保留 `plan-step <status>` 类名约定;`sweepSession` 与 `updateTurnChip`(第 12 节)的调用契约未变;`grid-template-rows` 仅 4 条规则新增(另 1 处为注释文本)。

## 跨区依赖请求

1. **致第 12 节(状态条)负责人**:第 12 节 `updateTurnChip` 中的 `if (!turn) sweepSession(sess.id);`(约 2044 行)是 INTERRUPTED 徽章的唯一联动入口(turn 终态 → 运行中工具卡置为 INTERRUPTED,见本补丁编辑 7)。请在你的区域优化中**保留该调用及其语义**(位置/时机可调整,但需保证 turn 移除后仍会被触发一次)。本补丁未对该行做任何修改。
2. **致第 14 节(演示抽屉)负责人(可选,非阻塞)**:演示抽屉「工具调用」组当前一次 `tool_call` 只造 1 个工具条目,分组线需连续 3+ 个工具条目才出现;若想让演示抽屉一键展示分组效果,可考虑加一个「连发 3 个 tool_call」的演示按钮(全部走既有 `emitUpdate(sid, { sessionUpdate: 'tool_call', … })` 契约,无需本区域配合)。本补丁未对第 14 节做任何修改。
3. 无其他跨区请求;本补丁不修改任何他人辖区代码。
