# 补丁 04 — 审批卡与注意力系统深度打磨

- 目标文件:`design/mobile-h5-demo.html`(LF 换行,已核实 `grep -c $'\r'` = 0;应用时 old/new 均为 LF)
- 辖区:JS 第 10 节审批条目工厂、第 11 节 permission_request / server_request_cancelled / 已决(permission_resolved 视觉)分支、顶栏与 quick-row 注意力点渲染(第 8 节 `attentionHtml`/`updateHeaderDot` 区)、CSS 审批卡 + 注意力点部分
- 铁律遵守:第 1-6 节(mock 引擎/事件总线/线格式)与第 7 节(图标表)零改动;第 6 节 `respondPermission` 对 `collapseApprovalItem(pend.item)` 的既有调用契约保持兼容(新实现签名 `(item, suffix)` 兼容旧调用 `(item)`)
- 声明的相邻插入点:编辑 5 在 `</header>`(顶栏下缘)插入 `#hdr-approval-bar`——该元素是"顶栏注意力渲染"优化点(等待审批横幅)的载体,属本辖区注意力系统,非其他代理辖区代码

## 设计语言遵循

- 全部动效为 transform/opacity 的短促微动(120-400ms ease-out),无新色彩、无渐变、无阴影堆砌;amber 光晕为规格指定的单层 box-shadow
- 全部中文文案;盾牌图标复用第 7 节既有 `shield`;无 emoji、零外部依赖
- `prefers-reduced-motion` 由文件既有的全局 kill 开关(约 296 行)覆盖:入场/收拢/溶解退化为瞬时切换,banner 退化为静态暗轨道

---

## 编辑 1 — CSS:ping 动画统一为呼吸点 + 微光晕(优化点 4)

参考行号:44-53。旧版为雷达扩散 ping(scale 2.6 + 淡出),按规格改为 scale 1→1.6 呼吸(1.5s infinite)+ `box-shadow 0 0 0 4px rgba(234,179,8,.15)` 微光晕;failed 用红晕。`.ping` 的所有使用方(顶栏/composer 位/会话列表行/中断 banner)自动获得统一样式。

**old_string**
```css
/* 注意力点:working=盲文 spinner,permission=amber ping,failed=红 ping,idle=绿实心 */
.att { flex: 0 0 auto; width: 32px; display: flex; align-items: center; justify-content: center; }
.att.hidden, .hidden { display: none !important; }
.att-braille { font-family: var(--mono); font-size: 16px; line-height: 1; color: var(--working); }
.ping { position: relative; width: 7px; height: 7px; flex: 0 0 auto; }
.ping::before { content: ""; position: absolute; inset: 0; border-radius: 999px; background: currentColor; animation: ping 1.5s cubic-bezier(0, 0, 0.2, 1) infinite; }
.ping::after { content: ""; position: absolute; inset: 0; border-radius: 999px; background: currentColor; }
.ping.permission { color: var(--amber); }
.ping.failed { color: var(--failed); }
@keyframes ping { 0% { transform: scale(1); opacity: 0.75; } 75%, 100% { transform: scale(2.6); opacity: 0; } }
```

**new_string**
```css
/* 注意力点:working=盲文 spinner,permission=amber ping,failed=红 ping,idle=绿实心 */
.att { flex: 0 0 auto; width: 32px; display: flex; align-items: center; justify-content: center; }
.att.hidden, .hidden { display: none !important; }
.att-braille { font-family: var(--mono); font-size: 16px; line-height: 1; color: var(--working); }
/* ping 统一为呼吸点:scale 1→1.6,1.5s infinite,附微光晕(amber 15%,failed 用红晕) */
.ping { position: relative; width: 7px; height: 7px; flex: 0 0 auto; }
.ping::before { content: ""; position: absolute; inset: 0; border-radius: 999px; background: currentColor; box-shadow: 0 0 0 4px rgba(234, 179, 8, 0.15); animation: ping 1.5s ease-in-out infinite; }
.ping.permission { color: var(--amber); }
.ping.failed { color: var(--failed); }
.ping.failed::before { box-shadow: 0 0 0 4px rgba(240, 69, 69, 0.12); }
@keyframes ping { 0%, 100% { transform: scale(1); } 50% { transform: scale(1.6); } }
```

## 编辑 2 — CSS:审批卡入场 / 左边框 amber 强调 / 已决收拢过渡 / 结果 chip(优化点 1、2)

参考行号:150-152。`.ap-card` 增加 `position: relative`(左边框强调条的定位上下文)与 opacity 微过渡;新增 `ap-enter` 入场关键帧、`::before` amber 强调条(fresh 时可见,1.2s 后由 JS 摘除 fresh 淡出)、`collapsing` 高度过渡态、`ap-verdict` 结果 chip(绿=已允许 / 红=已拒绝 / muted=已处理)。

**old_string**
```css
/* 审批卡(聊天流内嵌,paradev ApprovalCard) */
.ap-card { width: 100%; display: flex; flex-direction: column; gap: 12px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 12px; }
.ap-card.sending { opacity: 0.5; pointer-events: none; }
```

**new_string**
```css
/* 审批卡(聊天流内嵌,paradev ApprovalCard) */
.ap-card { position: relative; width: 100%; display: flex; flex-direction: column; gap: 12px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 12px; transition: opacity 180ms ease-out; }
.ap-card.sending { opacity: 0.5; pointer-events: none; }
/* 入场:translateY(8px)+opacity 0→1(180ms);左边框 2px amber 强调,1.2s 后淡出为常规卡 */
.ap-card.enter { animation: ap-enter 180ms ease-out; }
@keyframes ap-enter { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
.ap-card::before { content: ""; position: absolute; left: -1px; top: 8px; bottom: 8px; width: 2px; border-radius: 0 2px 2px 0; background: var(--amber); opacity: 0; transition: opacity 400ms ease-out; pointer-events: none; }
.ap-card.fresh::before { opacity: 1; }
/* 已决收拢:160ms 高度过渡 → 单行(盾牌 + 标题 + 结果 chip) */
.ap-card.collapsing { overflow: hidden; transition: height 160ms ease-out, opacity 180ms ease-out; }
.ap-verdict { flex: 0 0 auto; font-size: 11px; font-weight: 500; color: var(--muted); }
.ap-verdict.allow { color: var(--idle); }
.ap-verdict.deny { color: var(--failed); }
```

## 编辑 3 — CSS:审批按钮 pressed 态(优化点 2)

参考行号:161-162。点击后立即 scale(.97),配合既有 `:active{opacity:.7}`。

**old_string**
```css
.ap-btn { border-radius: 6px; padding: 6px 12px; font-size: 13px; font-weight: 500; }
.ap-btn:active { opacity: 0.7; }
```

**new_string**
```css
.ap-btn { border-radius: 6px; padding: 6px 12px; font-size: 13px; font-weight: 500; transition: transform 120ms ease-out; }
.ap-btn:active { opacity: 0.7; }
.ap-btn.pressed { transform: scale(0.97); }
```

## 编辑 4 — CSS:多审批栈 / 自动撤回溶解 / 深链闪烁 / 等待审批横幅(优化点 3、5、6、7)

参考行号:166。在 `.ap-done-title` 之后追加审批系统全部新样式:`stacked` +4px 空隙、`ap-count` 徽章(mono 11px muted)、`dissolving/gone/ap-wline` 撤回溶解态(终态视觉等同一行 11px muted 系统行,左右内缩与 `.sys-line` 的 32px 对齐)、`ap-flash` 深链边框闪烁、`#hdr-approval-bar` 顶栏下缘 2px amber 不定进度条(300ms 循环)。

**old_string**
```css
.ap-done-title { flex: 1 1 auto; min-width: 0; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
```

**new_string**
```css
.ap-done-title { flex: 1 1 auto; min-width: 0; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* 多审批栈:前一张已决单行与紧随的待决卡之间 +4px 空隙;顶部待决卡显示「还有 N 个待决」徽章 */
.ap-card.stacked { margin-top: 4px; }
.ap-count { flex: 0 0 auto; font-family: var(--mono); font-size: 11px; color: var(--muted); white-space: nowrap; }
/* 自动撤回:200ms 高度收起 + 残影淡出,原地留一行 11px muted 系统行 */
.ap-card.dissolving { overflow: hidden; background: transparent; border-color: transparent; padding-top: 0; padding-bottom: 0; transition: height 200ms ease-out, padding 200ms ease-out, border-color 200ms ease-out, background-color 200ms ease-out; }
.ap-card.gone { background: transparent; border-color: transparent; padding-top: 0; padding-bottom: 0; }
.ap-wline { display: block; text-align: center; font-size: 11px; font-weight: 500; color: rgba(163, 163, 163, 0.8); padding: 0 20px; }
.ap-card.dissolving .ap-wline { opacity: 0; transition: opacity 160ms ease-out 80ms; }
.ap-card.gone .ap-wline { opacity: 1; }
/* 锁屏深链定位:滚动到位 300ms 后边框闪一下 */
@keyframes ap-flash { 0% { border-color: var(--border); } 40% { border-color: var(--amber); } 100% { border-color: var(--border); } }
.ap-card.flash { animation: ap-flash 600ms ease-out; }
/* 等待审批横幅:顶栏下缘 2px amber 不定进度条(300ms 循环),已决即隐 */
#hdr-approval-bar { flex: 0 0 auto; height: 2px; background: rgba(234, 179, 8, 0.16); overflow: hidden; }
#hdr-approval-bar::before { content: ""; display: block; height: 100%; width: 34%; background: var(--amber); animation: ap-indet 300ms ease-in-out infinite; }
@keyframes ap-indet { from { transform: translateX(-110%); } to { transform: translateX(300%); } }
```

## 编辑 5 — HTML:顶栏下缘插入等待审批横幅挂载点(优化点 5)

参考行号:314(`</header>` 在全文唯一)。插入 `#hdr-approval-bar`,默认 `hidden`;`injectIcons()` 的 innerHTML 替换不触及该节点(无 IC_ 占位符)。

**old_string**
```html
  </header>
```

**new_string**
```html
  </header>
  <!-- 等待审批横幅:当前会话有挂起审批时,顶栏下缘 2px amber 不定进度条 -->
  <div id="hdr-approval-bar" class="hidden" aria-hidden="true"></div>
```

## 编辑 6 — JS 第 8 节:renderAttention 统一注意力入口 + 顶栏/composer 位走统一实现 + 命名空间导出(优化点 4、5)

参考行号:1269-1296。新增 `renderAttention(kind) → { mode: 'dot'|'spinner'|'none', html }`;`attentionHtml` 降级为兼容别名(第 9 节列表行零改动即吃到统一实现);`paintAttention(el, kind)` 渲染进容器并返回需托管的盲文 interval;`updateHeaderDot` 改用统一入口,并在末尾无条件刷新等待审批横幅(挂靠在既有的 updateTurnChip→updateHeaderDot 调用链上,审批的发起/已决/撤回全路径都会触达)。导出 `window.__attention = { render, paint, kindFor, deeplink }` 供第 9 节列表行与第 14 节 debug 调用(见跨区请求)。

**old_string**
```js
function attentionHtml(kind) {
  if (kind === 'working') return '<span class="att-braille"></span>';
  if (kind === 'permission') return '<span class="ping permission"></span>';
  if (kind === 'failed') return '<span class="ping failed"></span>';
  if (kind === 'idle') return '<span class="soldot"></span>';
  return '';
}
/* 顶栏状态区 + composer 会话注意力点(替代旧全屏审批遮罩) */
function updateHeaderDot() {
  stopTimer(state.hdrBrailleTimer); state.hdrBrailleTimer = null;
  stopTimer(state.qattBrailleTimer); state.qattBrailleTimer = null;
  const el = $('#hdr-att');
  const q = $('#q-attention');
  el.classList.add('hidden');
  if (q) q.classList.add('hidden');
  let kind = null;
  if (state.view === 'chat') kind = sessionAttention(sessionById(state.sessionId));
  else if (state.view === 'sessions') { const h = hostById(state.hostId); kind = h && h.online ? 'idle' : null; }
  else kind = state.db.hosts.some(h => h.online) ? 'idle' : null;
  if (!kind) return;
  el.innerHTML = attentionHtml(kind);
  el.classList.remove('hidden');
  if (kind === 'working') state.hdrBrailleTimer = startBrailleEl(el.firstChild);
  if (state.view === 'chat' && q) {
    q.innerHTML = attentionHtml(kind);
    q.classList.remove('hidden');
    if (kind === 'working') state.qattBrailleTimer = startBrailleEl(q.firstChild);
  }
}
```

**new_string**
```js
/* renderAttention — 三处注意力指示(顶栏状态区 / composer 会话位 / 会话列表行)统一入口。
 * kind: 'working' | 'permission' | 'failed' | 'idle' | null
 * 返回 { mode: 'dot' | 'spinner' | 'none', html } — html 可直接注入容器。 */
function renderAttention(kind) {
  if (kind === 'working') return { mode: 'spinner', html: '<span class="att-braille"></span>' };
  if (kind === 'permission') return { mode: 'dot', html: '<span class="ping permission"></span>' };
  if (kind === 'failed') return { mode: 'dot', html: '<span class="ping failed"></span>' };
  if (kind === 'idle') return { mode: 'dot', html: '<span class="soldot"></span>' };
  return { mode: 'none', html: '' };
}
/* 兼容入口:第 9 节列表行继续调用,内部委托统一实现 */
function attentionHtml(kind) { return renderAttention(kind).html; }
/* 渲染进容器并返回需托管的盲文 interval(非 spinner 返回 null) */
function paintAttention(el, kind) {
  el.innerHTML = renderAttention(kind).html;
  return renderAttention(kind).mode === 'spinner' ? startBrailleEl(el.firstChild) : null;
}
/* 顶栏状态区 + composer 会话注意力点(替代旧全屏审批遮罩)+ 等待审批横幅 */
function updateHeaderDot() {
  stopTimer(state.hdrBrailleTimer); state.hdrBrailleTimer = null;
  stopTimer(state.qattBrailleTimer); state.qattBrailleTimer = null;
  const el = $('#hdr-att');
  const q = $('#q-attention');
  el.classList.add('hidden');
  if (q) q.classList.add('hidden');
  let kind = null;
  if (state.view === 'chat') kind = sessionAttention(sessionById(state.sessionId));
  else if (state.view === 'sessions') { const h = hostById(state.hostId); kind = h && h.online ? 'idle' : null; }
  else kind = state.db.hosts.some(h => h.online) ? 'idle' : null;
  if (kind) {
    state.hdrBrailleTimer = paintAttention(el, kind);
    el.classList.remove('hidden');
    if (state.view === 'chat' && q) {
      state.qattBrailleTimer = paintAttention(q, kind);
      q.classList.remove('hidden');
    }
  }
  updateApprovalBanner();
}
/* 统一注意力命名空间:第 9 节列表行 / 第 14 节 debug 等外部代码请走这里 */
window.__attention = {
  render: renderAttention,             // (kind) → { mode: 'dot'|'spinner'|'none', html }
  paint: paintAttention,              // (el, kind) → 盲文 interval | null
  kindFor: sessionAttention,           // (sess) → kind
  deeplink: simulateApprovalDeeplink,  // (sessionId) → 锁屏审批深链模拟
};
```

## 编辑 7 — JS 第 10 节:审批卡工厂 —— 入场类、缺省选项名、pressed 反馈、结果记录(优化点 1、2)

参考行号:1695-1746。改动点:标题行尾部挂 `ap-count` 徽章槽;按钮文案走 `approvalOptionName`(选项 name 缺省时按 kind 给中文 允许一次 / 本会话总是允许 / 拒绝,顺带修掉 `textContent=undefined` 渲染成 "undefined" 的旧问题);点击后按钮立即 pressed、整卡 `.sending`(opacity .5,既有),记录 `item.outcome`,再调 `respondPermission`(第 6 节内部会同步回调 `collapseApprovalItem` 完成排队),随后兜底式再调一次 `collapseApprovalItem`(未注册 pending 的演示路径也能收拢,已排队则幂等跳过)——旧的 220ms 重复收拢 setTimeout 与冗余的「已批准/已拒绝」系统行(结果已由已决单行 chip 承载)一并移除;创建即挂 `enter`(入场动画)+`fresh`(amber 左边框强调)并按 1.2s 淡出;item 增记 `sessionId` / `outcome` / `countEl`。

**old_string**
```js
function makeApprovalItem(sessionId, p) {
  const el = document.createElement('div');
  el.className = 'ap-card';
  const top = document.createElement('div');
  top.className = 'ap-top';
  top.innerHTML = svg('shield', 16) + '<span class="ap-title"></span>';
  $('.ap-title', top).textContent = p.title || '审批请求';
  el.appendChild(top);
  const detail = document.createElement('div');
  detail.className = 'ap-detail';
  const pre = document.createElement('pre');
  pre.className = 'ap-pre';
  const detailText = approvalDetail(p);
  const long = detailText.length > AP_DETAIL_CHARS;
  pre.textContent = long ? detailText.slice(0, AP_DETAIL_CHARS) + '…' : detailText;
  if (long) pre.classList.add('clamp');
  detail.appendChild(pre);
  if (long) {
    const more = document.createElement('button');
    more.className = 'ap-more';
    more.textContent = 'Show more';
    let open = false;
    more.addEventListener('click', () => {
      open = !open;
      pre.textContent = open ? detailText : detailText.slice(0, AP_DETAIL_CHARS) + '…';
      pre.classList.toggle('clamp', !open);
      more.textContent = open ? 'Show less' : 'Show more';
    });
    detail.appendChild(more);
  }
  el.appendChild(detail);
  const actions = document.createElement('div');
  actions.className = 'ap-actions';
  const opts = (p.options || []).slice().sort((a, b) => Number(isRejectOpt(b)) - Number(isRejectOpt(a)));
  for (const o of opts) {
    const b = document.createElement('button');
    b.className = 'ap-btn ' + (isRejectOpt(o) ? 'deny' : 'allow');
    b.textContent = o.name;
    b.addEventListener('click', () => {
      if (item.decided || el.classList.contains('sending')) return;
      el.classList.add('sending');
      item.decided = true;
      appendItem(sessionId, makeSysLine(isRejectOpt(o) ? '已拒绝审批' : '已批准:' + o.name));
      respondPermission(sessionId, { outcome: 'selected', optionId: o.optionId });
      setTimeout(() => collapseApprovalItem(item), 220 / state.speed);
    });
    actions.appendChild(b);
  }
  el.appendChild(actions);
  const item = { id: uid('item'), type: 'approval', el: el, title: p.title || '审批请求', requestId: p.requestId, decided: false };
  return item;
}
```

**new_string**
```js
function makeApprovalItem(sessionId, p) {
  const el = document.createElement('div');
  el.className = 'ap-card';
  const top = document.createElement('div');
  top.className = 'ap-top';
  top.innerHTML = svg('shield', 16) + '<span class="ap-title"></span><span class="ap-count hidden"></span>';
  $('.ap-title', top).textContent = p.title || '审批请求';
  el.appendChild(top);
  const detail = document.createElement('div');
  detail.className = 'ap-detail';
  const pre = document.createElement('pre');
  pre.className = 'ap-pre';
  const detailText = approvalDetail(p);
  const long = detailText.length > AP_DETAIL_CHARS;
  pre.textContent = long ? detailText.slice(0, AP_DETAIL_CHARS) + '…' : detailText;
  if (long) pre.classList.add('clamp');
  detail.appendChild(pre);
  if (long) {
    const more = document.createElement('button');
    more.className = 'ap-more';
    more.textContent = 'Show more';
    let open = false;
    more.addEventListener('click', () => {
      open = !open;
      pre.textContent = open ? detailText : detailText.slice(0, AP_DETAIL_CHARS) + '…';
      pre.classList.toggle('clamp', !open);
      more.textContent = open ? 'Show less' : 'Show more';
    });
    detail.appendChild(more);
  }
  el.appendChild(detail);
  const actions = document.createElement('div');
  actions.className = 'ap-actions';
  const opts = (p.options || []).slice().sort((a, b) => Number(isRejectOpt(b)) - Number(isRejectOpt(a)));
  for (const o of opts) {
    const b = document.createElement('button');
    b.className = 'ap-btn ' + (isRejectOpt(o) ? 'deny' : 'allow');
    b.textContent = approvalOptionName(o);
    b.addEventListener('click', () => {
      if (item.decided || el.classList.contains('sending')) return;
      b.classList.add('pressed');
      el.classList.add('sending');
      item.decided = true;
      item.outcome = isRejectOpt(o) ? 'deny' : 'allow';
      respondPermission(sessionId, { outcome: 'selected', optionId: o.optionId });
      collapseApprovalItem(item); // 兜底:未注册 pending 的演示路径也能收拢(已排队则幂等)
      syncApprovalStack(sessionId);
    });
    actions.appendChild(b);
  }
  el.appendChild(actions);
  const item = { id: uid('item'), type: 'approval', el: el, sessionId: sessionId, title: p.title || '审批请求', requestId: p.requestId, decided: false, outcome: null, countEl: $('.ap-count', el) };
  /* 入场动画:translateY(8px)+opacity 0→1(180ms);左边框 2px amber 强调 1.2s 后淡出 */
  el.classList.add('enter', 'fresh');
  setTimeout(() => el.classList.remove('enter'), 220 / state.speed);
  setTimeout(() => el.classList.remove('fresh'), 1200 / state.speed);
  return item;
}
```

## 编辑 8 — JS 第 10 节:已决收拢 + 自动撤回溶解 + 多审批栈/横幅/深链全套新函数(优化点 2、3、5、6、7)

参考行号:1747-1757(原 `collapseApprovalItem` 整体替换并扩展)。`collapseApprovalItem` 兼容第 6 节既有调用:点击路径(检测到 `.sending`)保持半透明 200ms 后收拢;深链等非点击路径立即收拢;内部 `settleApprovalRow` 以 160ms 高度过渡收成单行(盾牌 + 标题 + 结果 chip:已允许=绿 / 已拒绝=红 / 已处理=muted)。`withdrawApprovalItem` 实现 $/cancel_request 的 200ms 高度收起 + 残影淡出,卡片外观溶解后原地留一行「代理已撤回该请求」(11px muted,左右内缩与 sys-line 对齐;终态高度用隐藏探针按 `.gone` 形态预量,收拢零跳变)。其余:`approvalOptionName` 缺省名、`pendingApprovalItems`/`syncApprovalStack`(徽章「还有 N 个待决」,按流内 item 现算,resetDemo 后自然清零)、`approvalStackGap`(前一张已决单行与待决卡间 +4px,跳过中间系统行)、`updateApprovalBanner`(当前会话挂起审批 ⇄ 顶栏横幅)、`simulateApprovalDeeplink`(切会话 + 平滑滚动上下各留 64px + 300ms 后边框闪一下)。

**old_string**
```js
/* 已决审批收成一行:shield 12 + 标题单行截断 muted */
function collapseApprovalItem(item, suffix) {
  const row = document.createElement('div');
  row.className = 'ap-done';
  row.innerHTML = svg('shield', 12) + '<span class="ap-done-title"></span>';
  $('.ap-done-title', row).textContent = item.title + (suffix ? ' ' + suffix : '');
  item.el.innerHTML = '';
  item.el.appendChild(row);
  item.el.classList.remove('sending');
  item.decided = true;
}
```

**new_string**
```js
/* 已决审批收拢:点击路径先保持 .sending 半透明 200ms,再以 160ms 高度过渡收成单行
 * (盾牌 + 标题 + 结果 chip:已允许=绿 / 已拒绝=红 / 已处理=muted)。
 * 第 6 节 respondPermission 会同步调用本函数,覆盖通知深链等非点击响应路径(立即收拢)。 */
function collapseApprovalItem(item, suffix) {
  if (!item || item.settled || item.withdrawn) return;
  item.settled = true;
  const delay = item.el.classList.contains('sending') ? 200 / state.speed : 0;
  setTimeout(() => settleApprovalRow(item, suffix), delay);
}
function settleApprovalRow(item, suffix) {
  if (!item || item.rowDone) return;
  item.rowDone = true;
  const el = item.el;
  const verdict = item.outcome === 'deny' ? 'deny' : (item.outcome === 'allow' ? 'allow' : 'other');
  const verdictTxt = suffix ? suffix : (verdict === 'allow' ? '已允许' : (verdict === 'deny' ? '已拒绝' : '已处理'));
  const row = document.createElement('div');
  row.className = 'ap-done';
  row.innerHTML = svg('shield', 12) + '<span class="ap-done-title"></span><span class="ap-verdict ' + verdict + '"></span>';
  $('.ap-done-title', row).textContent = item.title;
  $('.ap-verdict', row).textContent = verdictTxt;
  el.classList.remove('fresh', 'enter');
  const h0 = el.offsetHeight;
  el.innerHTML = '';
  el.appendChild(row);
  el.classList.remove('sending');
  if (h0 > 0) {
    el.style.height = h0 + 'px';
    el.classList.add('collapsing');
    el.style.height = 'auto';
    const h1 = el.offsetHeight;
    el.style.height = h0 + 'px';
    requestAnimationFrame(() => { el.style.height = h1 + 'px'; });
    setTimeout(() => { el.style.height = ''; el.classList.remove('collapsing'); }, 200 / state.speed);
  }
  item.decided = true;
  if (item.countEl) item.countEl.classList.add('hidden');
  syncApprovalStack(item.sessionId);
}
/* 自动撤回($/cancel_request):卡片 200ms 内高度收起 + 残影淡出,
 * 原地留一行系统行「代理已撤回该请求」(11px muted) */
function withdrawApprovalItem(item, note) {
  if (!item || item.settled) return;
  item.settled = true;
  item.decided = true;
  item.withdrawn = true;
  const el = item.el;
  const text = note || '代理已撤回该请求';
  el.classList.remove('fresh', 'enter');
  const h0 = el.offsetHeight;
  el.classList.add('dissolving');
  el.innerHTML = '';
  const line = document.createElement('span');
  line.className = 'ap-wline';
  line.textContent = text;
  el.appendChild(line);
  if (item.countEl) item.countEl.classList.add('hidden');
  if (h0 > 0) {
    /* 终态高度用隐藏探针按 .gone 形态预量,保证收起后无跳变 */
    const probe = document.createElement('div');
    probe.className = 'ap-card gone';
    probe.style.cssText = 'position:fixed;left:-9999px;top:0;width:' + el.offsetWidth + 'px;visibility:hidden;pointer-events:none';
    const pl = document.createElement('span');
    pl.className = 'ap-wline';
    pl.textContent = text;
    probe.appendChild(pl);
    document.body.appendChild(probe);
    const h1 = probe.offsetHeight;
    probe.remove();
    el.style.height = h0 + 'px';
    requestAnimationFrame(() => { el.classList.add('gone'); el.style.height = h1 + 'px'; });
    setTimeout(() => { el.style.height = ''; }, 240 / state.speed);
  } else {
    el.classList.add('gone');
  }
  syncApprovalStack(item.sessionId);
}
/* 审批选项缺省名:kind → 中文(允许一次 / 本会话总是允许 / 拒绝) */
function approvalOptionName(o) {
  if (o && o.name) return o.name;
  const k = String((o && o.kind) || '');
  if (k.indexOf('reject') >= 0) return '拒绝';
  if (k.indexOf('always') >= 0) return '本会话总是允许';
  return '允许一次';
}
/* 待决审批条目:按流内 item 状态现算(不另存注册表,resetDemo 后自然清零) */
function pendingApprovalItems(sessionId) {
  return (state.msgs[sessionId] || []).filter(it => it && it.type === 'approval' && !it.decided);
}
/* 多审批栈:待决 ≥2 张时,顶部(最新)待决卡显示「还有 N 个待决」 */
function syncApprovalStack(sessionId) {
  const pend = pendingApprovalItems(sessionId);
  const n = pend.length - 1;
  pend.forEach((it, i) => {
    if (!it.countEl) return;
    it.countEl.textContent = '还有 ' + n + ' 个待决';
    it.countEl.classList.toggle('hidden', !(n >= 1 && i === pend.length - 1));
  });
}
/* 前一张已决审批单行与本次待决卡之间插入 4px 空隙(跳过中间的系统行) */
function approvalStackGap(sessionId) {
  const arr = state.msgs[sessionId] || [];
  for (let i = arr.length - 2; i >= 0; i--) {
    const it = arr[i];
    if (it.type === 'note' || it.type === 'sysline') continue;
    return it.type === 'approval' && !!it.decided;
  }
  return false;
}
/* 等待审批横幅:当前会话有挂起审批时,顶栏下缘 2px amber 不定进度条,已决即隐 */
function updateApprovalBanner() {
  const bar = $('#hdr-approval-bar');
  if (!bar) return;
  bar.classList.toggle('hidden', !(state.view === 'chat' && !!state.approvals[state.sessionId]));
}
/* 锁屏通知深链模拟:切到该会话 → 平滑滚动到待决审批卡(上下各留 64px)→ 300ms 后边框闪一下 */
function simulateApprovalDeeplink(sessionId) {
  const sess = sessionById(sessionId);
  if (!sess) { toast('深链目标会话不存在'); return false; }
  const pend = state.approvals[sessionId];
  if (!pend || !pend.item || pend.item.decided) { toast('该会话没有待决审批'); return false; }
  openChat(sessionId);
  const el = pend.item.el;
  const view = $('#view-chat');
  requestAnimationFrame(() => {
    const vr = view.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    let want = er.top - vr.top + view.scrollTop - 64;
    const wantB = er.bottom - vr.top + view.scrollTop + 64 - view.clientHeight;
    if (wantB > want) want = wantB;
    const max = Math.max(0, view.scrollHeight - view.clientHeight);
    view.scrollTo({ top: Math.max(0, Math.min(want, max)), behavior: 'smooth' });
    setTimeout(() => {
      el.classList.add('flash');
      setTimeout(() => el.classList.remove('flash'), 640 / state.speed);
    }, 300);
  });
  return true;
}
```

## 编辑 9 — JS 第 11 节:permission_request 分支 —— 栈空隙/徽章同步 + notice 联动(优化点 7、8)

参考行号:2005-2017。审批卡入流后:计算与前一张已决单行的 4px 空隙(`stacked`)、同步多审批栈徽章,随后经既有 notice 契约(`emitUpdate` → 第 11 节 `case 'notice'` → `makeNoteItem`,p1 辖区渲染)发一条 warning 系统行「代理正在等待审批:「标题」」;toast/列表刷新/注意力刷新保持原行为,`updateHeaderDot` 现在顺带驱动等待审批横幅。

**old_string**
```js
/* permission_request → 聊天流内嵌审批卡 + 注意力点(无全屏遮罩) */
function handlePermissionRequest(ev) {
  const p = ev.permission;
  const sess = sessionById(p.sessionId);
  const pend = state.approvals[p.sessionId];
  const item = appendItem(p.sessionId, makeApprovalItem(p.sessionId, p));
  if (pend) pend.item = item;
  if (state.view !== 'chat' || state.sessionId !== p.sessionId) {
    toast('会话「' + (sess ? sess.title : p.sessionId) + '」有新的审批请求');
  }
  if (state.view === 'sessions') renderSessionList();
  updateHeaderDot();
}
```

**new_string**
```js
/* permission_request → 聊天流内嵌审批卡 + notice 联动 + 注意力点/等待审批横幅(无全屏遮罩) */
function handlePermissionRequest(ev) {
  const p = ev.permission;
  const sess = sessionById(p.sessionId);
  const pend = state.approvals[p.sessionId];
  const item = appendItem(p.sessionId, makeApprovalItem(p.sessionId, p));
  if (pend) pend.item = item;
  if (approvalStackGap(p.sessionId)) item.el.classList.add('stacked');
  syncApprovalStack(p.sessionId);
  /* notice 联动:三色系统行走既有 notice 契约(第 11 节 case 'notice' → makeNoteItem) */
  emitUpdate(p.sessionId, { sessionUpdate: 'notice', kind: 'warning', message: '代理正在等待审批:「' + clip(p.title || '审批请求', 30) + '」' });
  if (state.view !== 'chat' || state.sessionId !== p.sessionId) {
    toast('会话「' + (sess ? sess.title : p.sessionId) + '」有新的审批请求');
  }
  if (state.view === 'sessions') renderSessionList();
  updateHeaderDot();
}
```

## 编辑 10 — JS 第 11 节:server_request_cancelled 分支改走溶解撤回(优化点 3)

参考行号:2018-2025。`collapseApprovalItem(pend.item, '(已撤回)')` 改为 `withdrawApprovalItem(pend.item)`:高度收起 + 残影淡出 + 原地留 11px muted 系统行「代理已撤回该请求」;引擎在撤回场景随后自带的 warning notice(第 6 节发)仍会追加在其后,不冲突。函数其余部分(turn 放行 / 会话状态复位 / toast)不动。

**old_string**
```js
/* $/cancel_request → 审批卡收成一行,流程继续 */
function handleServerRequestCancelled(ev) {
  const rid = ev.cancelledRequestId;
  const sid = ev.sessionId || state.sessionId;
  const pend = state.approvals[sid];
  if (pend && String(pend.requestId) === String(rid)) {
    delete state.approvals[sid];
    if (pend.item) collapseApprovalItem(pend.item, '(已撤回)');
```

**new_string**
```js
/* $/cancel_request → 审批卡自动撤回:200ms 高度收起 + 残影淡出,原地留一行系统行 */
function handleServerRequestCancelled(ev) {
  const rid = ev.cancelledRequestId;
  const sid = ev.sessionId || state.sessionId;
  const pend = state.approvals[sid];
  if (pend && String(pend.requestId) === String(rid)) {
    delete state.approvals[sid];
    if (pend.item) withdrawApprovalItem(pend.item);
```

---

## 优化点落地对照(8/8)

1. **入场动画** — 编辑 2(`ap-enter` 关键帧 + `fresh` 强调条)、编辑 7(创建即挂类,1.2s 后摘 fresh 淡出)。✅
2. **响应反馈** — 编辑 3(`pressed` scale .97)、编辑 7(点击 → pressed + `.sending` 半透明 + outcome 记录)、编辑 8(`collapseApprovalItem` 点击路径延迟 200ms → `settleApprovalRow` 160ms 高度过渡 → 盾牌+标题+结果 chip;缺省选项名 `approvalOptionName`)。整卡 opacity .5 复用既有 `.ap-card.sending`。✅
3. **自动撤回** — 编辑 4(溶解态 CSS)、编辑 8(`withdrawApprovalItem`)、编辑 10(分支改调用)。原地系统行文案「代理已撤回该请求」。✅
4. **注意力点协同** — 编辑 1(呼吸 ping + 微光晕统一)、编辑 6(`renderAttention`→{dot,spinner,none} + `paintAttention` + `window.__attention` 导出;顶栏/composer 位走统一实现;列表行经 `attentionHtml` 兼容别名零改动吃到统一实现,显式调用见跨区请求 1)。✅
5. **等待审批横幅** — 编辑 4/5(2px amber 不定进度条,300ms 循环)、编辑 6/8(`updateApprovalBanner` 挂在 `updateHeaderDot` 尾部:审批发起(编辑 9)、已决/撤回(第 6 节 `updateTurnChip`→`updateHeaderDot` 链)全路径刷新)。聊天流暂停指示确认:引擎 `awaitApproval` 阻塞场景推进,UI 由「等待审批」turn chip + 呼吸点 + 横幅 + warning notice(编辑 9)共同呈现,无需新增元素。✅
6. **锁屏深链模拟** — 编辑 8(`simulateApprovalDeeplink`:切会话 + 平滑滚动上下各留 64px + 300ms 后 `flash` 边框闪一下)、编辑 6(挂到 `window.__attention.deeplink`);第 14 节 debug 按钮见跨区请求 2。✅
7. **多审批栈** — 编辑 4(`stacked` +4px、`ap-count` 徽章)、编辑 8(`approvalStackGap`/`syncApprovalStack`)、编辑 9(入流时判定 + 同步)。说明:当前引擎与第 14 节 debug 均保证同一会话同时至多一张待决卡(第 14 节有 `已有待审批请求` 守卫),徽章机制已就绪,待其他代理放开并发触发路径后即自动生效。✅
8. **notice 与审批联动** — 编辑 9(permission_request 分支内经既有 `emitUpdate`→notice 契约发 warning 卡,渲染端在 p1 辖区,零改动直接复用)。✅

## 兼容性自查(已核实)

- 第 6 节 `respondPermission` 对 `collapseApprovalItem(pend.item)` 的同步调用:新实现签名 `(item, suffix)` 兼容;`settled`/`rowDone` 守卫使点击路径中「第 6 节同步回调 + 工厂内兜底调用」幂等,不重复收拢。
- 第 9 节 `renderSessionList`/`renderHostList` 继续调用 `attentionHtml(kind)` / `sessionAttention(sess)`,两者签名不变(前者变为 renderAttention 包装),列表行自动获得呼吸 ping 新样式;`renderSessionList` 的中断 banner 用 `.ping failed` 同样自动统一。
- 第 14 节 debug 的 `permission_request` / `server_request_cancelled` 手动按钮走同一分支,行为一致;`resetDemo` 后无残留(待决栈按 `state.msgs` 现算,横幅随 `showHosts`→`updateHeaderDot` 复位为隐藏)。
- `makeSysLine` 因结果 chip 承载决定信息而不再被审批点击调用,其定义保留(条目工厂公共件,非本补丁管辖范围可删)。
- 所有新 CSS 类名/函数名/ID 与现文件零冲突(`ap-count`/`ap-verdict`/`ap-wline`/`ap-enter`/`ap-flash`/`ap-indet`/`hdr-approval-bar`/`__attention`/`renderAttention`/`paintAttention`/`withdrawApprovalItem`/`settleApprovalRow`/`simulateApprovalDeeplink`/`syncApprovalStack`/`approvalStackGap`/`pendingApprovalItems`/`approvalOptionName`/`updateApprovalBanner` 原文计数均为 0)。

## 锚点唯一性自查(对当前 mobile-h5-demo.html 实测)

| 编辑 | 参考行号 | 锚点片段(grep -c,均须为 1) | 实测 |
|---|---|---|---|
| 1 | 44-53 | `@keyframes ping { 0% { transform: scale(1); opacity: 0.75; } 75%, 100%` | 1 |
| 2 | 150-152 | `.ap-card { width: 100%; display: flex; flex-direction: column; gap: 12px;` | 1 |
| 3 | 161-162 | `.ap-btn { border-radius: 6px; padding: 6px 12px; font-size: 13px; font-weight: 500; }` | 1 |
| 4 | 166 | `.ap-done-title { flex: 1 1 auto; min-width: 0; font-size: 12px;` | 1 |
| 5 | 314 | `</header>` | 1 |
| 6 | 1269-1296 | `function attentionHtml(kind) {` | 1 |
| 7 | 1695-1746 | `function makeApprovalItem(sessionId, p) {` | 1 |
| 8 | 1747-1757 | `function collapseApprovalItem(item, suffix) {` | 1 |
| 9 | 2005-2017 | `function handlePermissionRequest(ev) {` | 1 |
| 10 | 2018-2025 | `if (pend.item) collapseApprovalItem(pend.item, '(已撤回)');` | 1 |

另:每个 old_string 整块以字节级精确计数(含多行块)均为 1 次;每个 new_string 在原文件中出现 0 次;换行为 LF(`grep -c $'\r'` = 0)。10 个编辑应用后整体 `<script>` 通过 `node --check` 语法校验。

## 运行时冒烟验证(对补丁后文件提取函数 + DOM 桩驱动,36/36 断言通过)

- **① permission_request**:审批卡入流、enter+fresh 类挂载、首卡无 stacked、pend.item 回写(第 6 节契约)、warning notice「代理正在等待审批:「执行清理脚本」」经既有契约发出、横幅显示、单卡徽章隐藏、缺省选项名映射(拒绝/允许一次/本会话总是允许;按钮排序沿用原文件既有 sort,本补丁未改)
- **② 点击允许**:按钮 pressed、整卡 sending、decided+outcome 记录、respondPermission 清挂起、collapse 排队(settled)且 200ms 内保持半透明、之后收拢为已决单行(结果 chip「已允许」绿)、恢复不透明、collapsing 高度过渡态挂上/清理、内联高度复原
- **③④ 多审批栈**:前一张已决单行与待决卡之间 stacked(+4px);2 张待决时顶部卡显示「还有 1 个待决」、非顶部卡徽章隐藏
- **⑤ server_request_cancelled**:withdrawn/settled 标记、清挂起、turn 以 `{outcome:'cancelled'}` 决议且 withdrawResolve 放行(引擎撤回场景兼容)、dissolving 挂上、原地留「代理已撤回该请求」(ap-wline)、残影淡出(gone)、内联高度复原、横幅隐藏
- **⑥ 锁屏深链**:切到目标会话、平滑滚动 top = rect.top-64 精确计算、300ms 后 flash 边框闪烁、闪烁类自动清理、无待决时安全返回 false
- **⑦ 注意力契约**:renderAttention → working=spinner / permission·failed·idle=dot / null·未知=none;attentionHtml 兼容别名输出一致(第 9 节零改动即生效);顶栏对 awaiting 会话渲染 `ping permission` amber 呼吸点
- **⑧ 缺省名**:自定义 name 优先,kind 兜底映射 允许一次/本会话总是允许/拒绝

## 辖区外零改动核验(对补丁后文件逐字节 diff)

- JS 第 1-6 节(工具函数/线格式/事件总线/mock 数据/全局状态/模拟引擎)与第 7 节(图标表):**逐字节一致**(铁律)
- JS 第 9 节(会话列表行,p5 辖区)与第 12-16 节(状态条/Sheets/演示抽屉/输入栏/初始化):**逐字节一致**
- CSS 令牌/外框/顶栏容器、视图/行/聊天流区块、unknown-card→Toast→reduced-motion 尾段、HTML 视图/底栏区块:**逐字节一致**
- 补丁后总行数 2460 → 2644(+184 行,全部为新增块)

## 跨区依赖请求

1. **→ 第 9 节代理(会话列表行渲染,p5)**:无需强制改动——列表行现调用的 `sessionAttention(sess)` 与 `attentionHtml(kind)` 已分别委托到 `renderAttention` 统一实现(`window.__attention.kindFor` / `__attention.render`)。若 p5 愿意显式化,可将行内 `attentionHtml(kind)` 换成 `window.__attention.render(kind).html`(行为完全一致);请勿另造第二套 ping 样式或 amber 呼吸动画,以编辑 1 的统一实现为准。
2. **→ 第 14 节代理(演示控制抽屉)**:请求在「审批与兜底」组追加一个 chip 按钮「锁屏深链·审批」,实现一行:`{ label: 'deeplink', cn: '锁屏深链到审批卡', run(sid) { window.__attention.deeplink(sid); } }`(沿用该组既有的 `ensureDebugSession()` 取 sid 模式;无待决审批时函数内部以 toast 提示,不会报错)。这使深链模拟能从 UI 直接演示。
3. **(通报,无需动作)→ p1**:notice 联动仅通过既有事件契约(`emitUpdate` → `case 'notice'` → `makeNoteItem`)发卡,未触碰三色系统行渲染代码;若 p1 调整 notice 视觉,本补丁发出的 warning 文案「代理正在等待审批:「…」」需保持可读即可。

## 应用顺序建议

编辑 1-10 互不重叠(锚点分属不同区域),任意顺序可应用;建议按编号顺序应用以便行号从后往前失效时仍可核对。
