# 补丁 05 · 列表与导航(mobile-h5-demo.html 深度打磨)

- 目标文件:`design/mobile-h5-demo.html`(基线 2460 行,UTF-8,**LF 换行**,无行尾空白)
- 辖区:CSS 顶栏35/视图57/行63 段、HTML 三视图骨架、JS 第 8 节(1251–1333)、第 9 节(1333–1417);新增自有 sheet 处理(动态创建,复用第 13 节 `openSheet`/`closeSheets` 契约,不改第 13 节)
- 铁律遵守:第 1–6 节(487–1177)与第 7 节图标表**零改动**;仅调用其导出契约(`state`、`Bus`、`svg`、`openSheet`/`closeSheets`、`openNewSessionSheet`、`startBrailleEl` 等)
- 应用语义:每个小节对文件做**精确子串替换**(`old_string` → `new_string`),恰好命中 1 处;按 E1–E10 顺序应用(各锚点互不重叠,顺序无关)。围栏内文本即逐字节内容;若解析器保留/剥离围栏块末尾换行,须对 old/new 使用同一口径(两种口径均已验证命中恰好 1 处)。E5 为"锚点后插入"式(old 锚点 = new 的前缀)。

## 优化点清单(8 项全覆盖)

1. **视图切换动画**:主机→会话→聊天前进 = 新视图 `translateX(24px)`+fade 180ms,返回反向;顶栏标题随视图联动淡入。CSS class 切换 + `transitionend`/兜底双清理,`prefers-reduced-motion` 下跳过(全局 CSS 同时兜底)。→ E3(CSS)+ E6(setView)
2. **空状态**:会话列表空 → 48px 内联 SVG(圆角矩形+聊天气泡线条)+"还没有会话"14px+"创建第一个会话"白底黑字 38px 按钮(走既有 `openNewSessionSheet`);主机列表空 → "未配对主机"+"去配对"→ 动态创建的配对 sheet(复用既有 sheet 契约)。→ E3 + E9 + E10
3. **日期分组**:会话列表按 `updatedAt` 分组:置顶/今天/昨天/更早;组头 11px medium muted 上下 8px;每组独立 `.ws-list`,发丝线只出现在组内。→ E3 + E10
4. **会话搜索**:36px 搜索条(圆角 11、#262626、magnifier 16px muted),实时过滤 标题/代理/摘要/工作目录,清空 X 按钮;无结果显示空态行(含"清空搜索")。查询持久化到本区域 localStorage。→ E3 + E4 + E10
5. **长按上下文菜单**:会话行长按 500ms(位移>10px 取消)弹自绘 popover(#1C1C1C、圆角 12、白10边):置顶/重命名/删除,44px 行高、icon+14px 文字、危险项红字;置顶=移到"置顶"组顶(记录置顶时间戳);重命名=popover 内联 36px 输入框+确认(列表层覆盖,`session_info_update` 到来时让位于引擎标题);删除=行高收起动画 + 列表层过滤(不动引擎数据,独立 localStorage key)。→ E3 + E10
6. **行反馈**:按下态 `scale(0.985)` 80ms;注意力标记统一走 `window.__attention.renderRow` 占位命名空间(默认实现 = attentionHtml + startBrailleEl,含 state.rowBraille 回收),集成时与 p4 的 renderAttention 对齐。→ E1 + E2 + E6 + E10
7. **主机列表**:详情段改"最后心跳 xx"(相对时间,现有 `lastSeen` 数据);在线绿 8px 状态点/离线灰(既有 soldot,保留 busy 盲文);行尾加 chevron-right 16px muted。→ E9
8. **返回手势**:聊天视图左缘 20px 纵向热区,仅触摸设备(`pointer: coarse`)激活;拖拽 translateX 跟手预览,松手 ≥60px 返回(顶栏返回钮保持);<60px 160ms 回弹。→ E3 + E5 + E6 + E10

JS 第 1–6、7、11–16 节的行号与结构不变(新增代码全部位于第 8/9 节内部与文件既有 HTML/CSS 辖区内);`setView`/`showSessions`/`openChat`/`renderHostList`/`renderSessionList` 签名不变,第 11/12/14 节既有调用零影响。

---

## E1 · 行基础样式:按下态过渡 + 防选中(参考行号 64)

**old_string**
```css
.ws-row { display: flex; align-items: center; gap: 12px; min-height: 64px; width: 100%; text-align: left; padding: 12px; border-radius: 12px; }
```
**new_string**
```css
.ws-row { display: flex; align-items: center; gap: 12px; min-height: 64px; width: 100%; text-align: left; padding: 12px; border-radius: 12px; transition: transform 80ms ease-out; -webkit-user-select: none; user-select: none; }
```
**验证**:`grep -c "^\.ws-row { display: flex; align-items: center; gap: 12px; min-height: 64px" 文件` = 1

## E2 · 行按下反馈 scale(参考行号 67)

**old_string**
```css
.ws-row:active { background: var(--secondary); }
```
**new_string**
```css
.ws-row:active { background: var(--secondary); transform: scale(0.985); }
```
**验证**:`grep -c "^\.ws-row:active { background: var(--secondary); }$" 文件` = 1

## E3 · 列表与导航增强 CSS 块(参考行号 76–79,插在行段末尾、聊天流注释之前)

**old_string**
```css
.empty-state { border: 1px solid var(--border); border-radius: 12px; padding: 28px 16px; text-align: center; color: var(--muted); font-size: 13px; background: var(--card); }
.empty-state .big { font-size: 13px; font-family: var(--mono); margin-bottom: 8px; color: var(--faint); }

/* ═════ 聊天流 ═════ */
```
**new_string**
```css
.empty-state { border: 1px solid var(--border); border-radius: 12px; padding: 28px 16px; text-align: center; color: var(--muted); font-size: 13px; background: var(--card); }
.empty-state .big { font-size: 13px; font-family: var(--mono); margin-bottom: 8px; color: var(--faint); }

/* ═════ 列表与导航增强(05-lists-nav) ═════ */
/* 视图切换:前进 = 新视图自右 24px 淡入,返回反向;transitionend / 兜底定时器双清理 */
.view.view-anim { transition: opacity 180ms ease-out, transform 180ms ease-out; }
.view.view-enter-fwd { opacity: 0; transform: translateX(24px); }
.view.view-enter-back { opacity: 0; transform: translateX(-24px); }
#hdr-main { transition: opacity 180ms ease-out, transform 180ms ease-out; }
#hdr-main.hdr-enter { opacity: 0; transform: translateY(3px); }
/* 聊天视图左缘返回手势热区(仅触摸设备激活) */
#edge-back { position: absolute; left: 0; top: 0; bottom: 0; width: 20px; z-index: 20; display: none; touch-action: none; }
#edge-back.active { display: block; }
.view.edge-anim { transition: transform 160ms ease-out; }
/* 会话搜索条:36px,#262626 底,圆角 11 */
.list-search { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; height: 36px; margin: 6px 12px 4px; padding: 0 10px; border-radius: 11px; background: var(--elev); }
.list-search .ls-ic { flex: 0 0 auto; display: flex; color: var(--muted); }
#session-search-input { flex: 1 1 auto; min-width: 0; height: 100%; background: transparent; border: 0; outline: none; font-size: 14px; }
#session-search-input::placeholder { color: var(--faint); }
#session-search-input::-webkit-search-cancel-button { -webkit-appearance: none; display: none; }
.ls-clear { flex: 0 0 auto; width: 24px; height: 24px; border-radius: 999px; background: rgba(255, 255, 255, 0.10); display: flex; align-items: center; justify-content: center; color: var(--muted); }
.ls-clear:active { background: rgba(255, 255, 255, 0.20); }
/* 日期分组组头:11px medium muted,上下 8px */
.ws-group-head { margin: 8px 4px; font-size: 11px; font-weight: 500; color: var(--muted); }
/* 列表空态(会话/主机) */
.list-empty { display: flex; flex-direction: column; align-items: center; text-align: center; padding: 56px 24px 40px; }
.list-empty .le-svg { color: var(--faint); margin-bottom: 14px; }
.le-title { font-size: 14px; font-weight: 500; color: var(--fg); }
.le-sub { margin-top: 5px; font-size: 12px; color: var(--muted); line-height: 1.6; }
.es-btn { margin-top: 16px; min-height: 38px; border-radius: 6px; padding: 8px 18px; background: #fafafa; color: #171717; font-size: 13.5px; font-weight: 500; display: inline-flex; align-items: center; justify-content: center; }
.es-btn:active { opacity: 0.8; }
/* 搜索无结果空态行 */
.search-empty { padding: 36px 16px 32px; text-align: center; color: var(--muted); font-size: 13px; }
.search-empty b { color: var(--fg); font-weight: 500; }
.se-clear { margin-top: 12px; min-height: 32px; border-radius: 999px; background: var(--secondary); padding: 6px 14px; font-size: 12px; font-weight: 500; color: var(--fg); }
.se-clear:active { background: rgba(255, 255, 255, 0.16); }
/* 主机行尾部 chevron */
.ws-chev { flex: 0 0 auto; display: flex; align-items: center; justify-content: center; color: var(--muted); }
/* 长按上下文 popover + 专用遮罩 */
.ctx-scrim { position: absolute; inset: 0; background: rgba(0, 0, 0, 0.35); z-index: 70; display: none; }
.ctx-scrim.show { display: block; }
.ctx-pop { position: absolute; width: 248px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; z-index: 71; overflow: hidden; box-shadow: 0 12px 34px rgba(0, 0, 0, 0.5); display: none; }
.ctx-pop.show { display: block; animation: ctxIn 120ms ease-out; }
@keyframes ctxIn { from { opacity: 0; transform: scale(0.96); } to { opacity: 1; transform: none; } }
.ctx-item { display: flex; align-items: center; gap: 10px; width: 100%; height: 44px; padding: 0 14px; font-size: 14px; text-align: left; color: var(--fg); }
.ctx-item:active { background: var(--secondary); }
.ctx-item + .ctx-item { border-top: 1px solid var(--hairline); }
.ctx-item .ic { color: var(--muted); }
.ctx-item.danger { color: var(--destructive); }
.ctx-item.danger .ic { color: var(--destructive); }
.ctx-label { flex: 1 1 auto; min-width: 0; }
.ctx-rename { display: flex; align-items: center; gap: 8px; padding: 10px 12px; }
.ctx-input { flex: 1 1 auto; min-width: 0; height: 36px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); padding: 0 10px; font-size: 14px; outline: none; }
.ctx-input:focus { border-color: rgba(255, 255, 255, 0.3); }
.ctx-ok { flex: 0 0 auto; height: 36px; border-radius: 6px; padding: 0 14px; background: #fafafa; color: #171717; font-size: 13px; font-weight: 500; }
.ctx-ok:active { opacity: 0.8; }
/* 行删除收起动画 */
.ws-row.row-collapse { min-height: 0; padding-top: 0; padding-bottom: 0; border-top-width: 0; opacity: 0; pointer-events: none; transition: height 200ms ease-out, padding 200ms ease-out, opacity 160ms ease-out; }
/* 配对 sheet 步骤 */
.pair-step { display: flex; align-items: flex-start; gap: 10px; margin-top: 12px; font-size: 13px; color: var(--muted); line-height: 1.6; }
.pair-step .ps-n { flex: 0 0 auto; width: 22px; height: 22px; border-radius: 999px; background: var(--secondary); color: var(--fg); font-size: 12px; font-weight: 600; display: flex; align-items: center; justify-content: center; margin-top: 1px; }
.pair-step code { font-family: var(--mono); color: var(--fg); font-size: 12px; }

/* ═════ 聊天流 ═════ */
```
**验证**:`grep -c "^\.empty-state \.big" 文件` = 1;`grep -c "^/\* ═════ 聊天流 ═════ \*/$" 文件` = 1(块级唯一性见文末自查)

## E4 · 会话视图骨架:插入搜索条(参考行号 321–324)

**old_string**
```html
  <main class="view" id="view-sessions">
    <div class="view-head" id="sessions-head">会话</div>
    <div class="view-scroll" id="session-list"></div>
  </main>
```
**new_string**
```html
  <main class="view" id="view-sessions">
    <div class="view-head" id="sessions-head">会话</div>
    <div class="list-search" id="session-search">
      <span class="ls-ic" id="session-search-ic"></span>
      <input type="search" id="session-search-input" placeholder="搜索会话、代理或摘要" enterkeyhint="search" autocomplete="off" spellcheck="false" aria-label="搜索会话">
      <button class="ls-clear hidden" id="session-search-clear" title="清空搜索" aria-label="清空搜索"></button>
    </div>
    <div class="view-scroll" id="session-list"></div>
  </main>
```
**验证**:`grep -c 'id="view-sessions"' 文件` = 1

## E5 · 聊天视图骨架后插入左缘返回热区(参考行号 325–327)

**old_string**
```html
  <main class="view" id="view-chat">
    <div id="chat-stream"></div>
  </main>
```
**new_string**
```html
  <main class="view" id="view-chat">
    <div id="chat-stream"></div>
  </main>
  <!-- 左缘 20px 返回手势热区(仅触摸设备激活;见 05 补丁 setView / initEdgeBack) -->
  <div id="edge-back" aria-hidden="true"></div>
```
**验证**:`grep -c 'id="view-chat"' 文件` = 1

## E6 · 第 8 节:setView 动画化 + 05 共享前奏(参考行号 1252–1262)

前奏在本节内声明(不触碰第 1–7 节):列表层 UI 状态(`listUi`,独立 localStorage key)、相对时间/日期分桶、私有图标表(lucide 线条风格内联 SVG,不动第 7 节)、`window.__attention` 占位、`window.__listNav.reset` 供第 14 节重置调用、`Bus.on` 撤销列表层重命名覆盖。

**old_string**
```js
function setView(view) {
  state.view = view;
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  $('#bar-hosts').classList.toggle('active', view === 'hosts');
  $('#bar-sessions').classList.toggle('active', view === 'sessions');
  $('#bar-chat').classList.toggle('active', view === 'chat');
  $('#btn-back').disabled = view === 'hosts';
  $('#view-' + view).scrollTop = 0;
}
```
**new_string**
```js
/* ── 05 列表与导航:列表层 UI 状态 / 手势 / 注意力占位(不触碰第 1–7 节) ── */
const LIST_UI_KEY = 'yanhuo-remote-v2.mobileDemoListUi.v1';
function loadListUi() {
  const base = { search: '', pinned: {}, removed: {}, renamed: {} };
  try {
    const raw = localStorage.getItem(LIST_UI_KEY);
    if (raw) {
      const o = JSON.parse(raw);
      return {
        search: typeof o.search === 'string' ? o.search : '',
        pinned: (o.pinned && typeof o.pinned === 'object') ? o.pinned : {},
        removed: (o.removed && typeof o.removed === 'object') ? o.removed : {},
        renamed: (o.renamed && typeof o.renamed === 'object') ? o.renamed : {},
      };
    }
  } catch (e) { /* 隐私模式等场景回退默认 */ }
  return base;
}
function saveListUi() {
  try { localStorage.setItem(LIST_UI_KEY, JSON.stringify(state.listUi)); } catch (e) { /* 忽略 */ }
}
state.listUi = loadListUi(); /* 列表层:置顶/重命名/移除/搜索 —— 只在 UI 层过滤,不改引擎数据 */
function visibleSessionsOfHost(hostId) { return sessionsOfHost(hostId).filter(s => !state.listUi.removed[s.id]); }
function listTitleOf(sess) { return state.listUi.renamed[sess.id] || sess.title; }
const TOUCH_DEVICE = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
function prefersReducedMotion() { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
const VIEW_ORDER = { hosts: 0, sessions: 1, chat: 2 };
const NAV = { suppressClick: false };
function relTime(iso) {
  const t = new Date(iso).getTime();
  if (!isFinite(t)) return '—';
  const diff = Date.now() - t;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return Math.max(1, Math.floor(diff / 60000)) + ' 分钟前';
  if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
  const days = Math.floor(diff / 86400000);
  if (days === 1) return '昨天';
  if (days < 7) return days + ' 天前';
  const d = new Date(t);
  return (d.getMonth() + 1) + '月' + d.getDate() + '日';
}
function dayBucket(iso) {
  const t = new Date(iso).getTime();
  if (!isFinite(t)) return 'earlier';
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (t >= dayStart) return 'today';
  if (t >= dayStart - 86400000) return 'yesterday';
  return 'earlier';
}
/* 05 区域私有图标(lucide 线条风格,viewBox 24 / stroke 2 / round;不动第 7 节图标表) */
const NAV_ICONS = {
  chevR: '<path d="m9 18 6-6-6-6"/>',
  pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1 1.76l-.5.28A2 2 0 0 0 7 14.15V16a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1.85a2 2 0 0 0-1-1.87l-.5-.28A2 2 0 0 1 15 10.76V5a1 1 0 0 0-1-1h-2a1 1 0 0 0-1 1z"/>',
  pencil: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>',
};
function navSvg(name, size) {
  return '<svg class="ic" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + NAV_ICONS[name] + '</svg>';
}
/* 空态大图标(48px,圆角矩形 + 聊天气泡/显示器线条,stroke 1.5) */
const NAV_SVGS = {
  emptyChat: '<svg class="le-svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 14.5a2 2 0 0 1-2 2H8l-4 4V5.5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z"/><path d="M8.5 8h7"/><path d="M8.5 11.5h4"/></svg>',
  emptyHost: '<svg class="le-svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="20" height="14" x="2" y="3.5" rx="2.5"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17.5" y2="21"/></svg>',
};
/* 注意力标记占位命名空间:列表行渲染统一走此入口,集成时与 p4 的 renderAttention 对齐
 * kind ∈ 'working' | 'permission' | 'failed' | 'idle' | null;返回值无约定 */
window.__attention = window.__attention || {};
if (!window.__attention.renderRow) {
  window.__attention.renderRow = function (el, kind) {
    el.innerHTML = attentionHtml(kind);
    const b = el.querySelector('.att-braille');
    if (b) state.rowBraille.push(startBrailleEl(b));
  };
}
/* 供 resetDemo(第 14 节)调用:清除 05 列表层状态(见跨区依赖请求) */
window.__listNav = {
  reset: function () {
    state.listUi = { search: '', pinned: {}, removed: {}, renamed: {} };
    try { localStorage.removeItem(LIST_UI_KEY); } catch (e) { /* 忽略 */ }
    const input = $('#session-search-input');
    if (input) input.value = '';
    const clearBtn = $('#session-search-clear');
    if (clearBtn) clearBtn.classList.add('hidden');
    if (state.view === 'sessions') renderSessionList();
    if (state.view === 'hosts') renderHostList();
  },
};
/* 代理侧改标题(session_info_update)时,撤销列表层重命名覆盖,以引擎为准 */
Bus.on(function (ev) {
  if (ev && ev.kind === 'session_info_update' && state.listUi.renamed[ev.sessionId]) {
    delete state.listUi.renamed[ev.sessionId];
    saveListUi();
  }
});

function setView(view) {
  const prev = state.view;
  state.view = view;
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  $('#bar-hosts').classList.toggle('active', view === 'hosts');
  $('#bar-sessions').classList.toggle('active', view === 'sessions');
  $('#bar-chat').classList.toggle('active', view === 'chat');
  $('#btn-back').disabled = view === 'hosts';
  const el = $('#view-' + view);
  el.scrollTop = 0;
  const edge = $('#edge-back');
  if (edge) edge.classList.toggle('active', view === 'chat' && TOUCH_DEVICE);
  if (prev !== view) {
    animateViewIn(el, (VIEW_ORDER[view] || 0) > (VIEW_ORDER[prev] || 0));
    fadeHeaderMain();
  }
}
/* 视图进入动画:前进 = 新视图自右 24px 淡入,返回反向;transitionend + 兜底定时器双清理 */
function animateViewIn(el, fwd) {
  if (prefersReducedMotion()) return;
  const cls = fwd ? 'view-enter-fwd' : 'view-enter-back';
  el.classList.add('view-anim', cls);
  void el.offsetWidth; /* 强制回流锁定起始态 */
  el.classList.remove(cls);
  let timer = 0;
  const cleanup = () => { el.classList.remove('view-anim'); el.removeEventListener('transitionend', onEnd); if (timer) clearTimeout(timer); };
  const onEnd = (e) => { if (e.target === el && (e.propertyName === 'opacity' || e.propertyName === 'transform')) cleanup(); };
  el.addEventListener('transitionend', onEnd);
  timer = setTimeout(cleanup, 300);
}
/* 顶栏标题随视图联动淡入 */
function fadeHeaderMain() {
  if (prefersReducedMotion()) return;
  const hm = $('#hdr-main');
  if (!hm) return;
  hm.classList.add('hdr-enter');
  void hm.offsetWidth;
  hm.classList.remove('hdr-enter');
}
```
**验证**:`grep -c "^function setView(view) {$" 文件` = 1

## E7 · showSessions:顶栏副标题统计改用列表层可见会话(参考行号 1310)

**old_string**
```js
  $('#hdr-sub').textContent = host.online ? '在线 · ' + sessionsOfHost(hostId).length + ' 个会话' : '离线 · 仅缓存会话';
```
**new_string**
```js
  $('#hdr-sub').textContent = host.online ? '在线 · ' + visibleSessionsOfHost(hostId).length + ' 个会话' : '离线 · 仅缓存会话';
```
**验证**:`grep -c "在线 · " 文件` = 1

## E8 · openChat:顶栏标题尊重列表层重命名(参考行号 1320–1321)

**old_string**
```js
  const agent = agentById(sess.agentId);
  $('#hdr-title').textContent = sess.title;
```
**new_string**
```js
  const agent = agentById(sess.agentId);
  $('#hdr-title').textContent = listTitleOf(sess);
```
**验证**:两行组合唯一(单行 `const agent = agentById(sess.agentId);` 在旧 renderSessionList 中另有 1 处,已随 E10 一并替换;`$('#hdr-title').textContent = sess.title;` 另 1 处在第 11 节,不与本锚点冲突)

## E9 · renderHostList:主机空态 + 最后心跳 + chevron(参考行号 1335–1362)

**old_string**
```js
function renderHostList() {
  clearRowBraille();
  const wrap = $('#host-list');
  wrap.innerHTML = '';
  const list = document.createElement('div');
  list.className = 'ws-list';
  for (const host of state.db.hosts) {
    const sessions = sessionsOfHost(host.id);
    const busy = host.online && sessions.some(s => s.status === 'running' || s.status === 'awaiting');
    const cost = sessions.reduce((a, s) => a + (s.costUsd || 0), 0);
    const row = document.createElement('button');
    row.className = 'ws-row';
    const lead = busy ? '<span class="att-braille"></span>' : (host.online ? '<span class="soldot"></span>' : '<span class="soldot offline"></span>');
    row.innerHTML = '<span class="ws-lead">' + lead + '</span>' +
      '<span class="ws-main"><span class="ws-name"></span><span class="ws-detail"></span></span>';
    $('.ws-name', row).textContent = host.name;
    const segs = [esc(host.os + '/' + host.arch), esc(host.version),
      '<b>' + sessions.length + ' 会话</b>', fmtCost(cost),
      host.online ? '心跳 ' + (host.lastSeen ? timeHm(host.lastSeen) : '—') : '离线 · 仅缓存'];
    $('.ws-detail', row).innerHTML = segs.join(' · ');
    const bEl = $('.att-braille', row);
    if (bEl) state.rowBraille.push(startBrailleEl(bEl));
    row.addEventListener('click', () => showSessions(host.id));
    list.appendChild(row);
  }
  wrap.appendChild(list);
  const note = document.createElement('div');
  note.className = 'bar-note';
  note.style.padding = '14px 4px 4px';
  note.innerHTML = '状态灯沿用注意力色:绿=在线,橙色盲文=有 Agent 运行,灰=离线。<br>顶栏烧瓶按钮打开演示控制,可切换主机2 在线状态。';
  wrap.appendChild(note);
}
```
**new_string**
```js
function renderHostList() {
  clearRowBraille();
  const wrap = $('#host-list');
  wrap.innerHTML = '';
  if (!state.db.hosts.length) {
    wrap.appendChild(buildHostEmptyState());
    return;
  }
  const list = document.createElement('div');
  list.className = 'ws-list';
  for (const host of state.db.hosts) {
    const sessions = visibleSessionsOfHost(host.id);
    const busy = host.online && sessions.some(s => s.status === 'running' || s.status === 'awaiting');
    const cost = sessions.reduce((a, s) => a + (s.costUsd || 0), 0);
    const row = document.createElement('button');
    row.className = 'ws-row';
    const lead = busy ? '<span class="att-braille"></span>' : (host.online ? '<span class="soldot"></span>' : '<span class="soldot offline"></span>');
    row.innerHTML = '<span class="ws-lead">' + lead + '</span>' +
      '<span class="ws-main"><span class="ws-name"></span><span class="ws-detail"></span></span>' +
      '<span class="ws-chev">' + navSvg('chevR', 16) + '</span>';
    $('.ws-name', row).textContent = host.name;
    const segs = [esc(host.os + '/' + host.arch), esc(host.version),
      '<b>' + sessions.length + ' 会话</b>', fmtCost(cost),
      '最后心跳 ' + (host.lastSeen ? relTime(host.lastSeen) : '—')];
    if (!host.online) segs.push('离线 · 仅缓存');
    $('.ws-detail', row).innerHTML = segs.join(' · ');
    const bEl = $('.att-braille', row);
    if (bEl) state.rowBraille.push(startBrailleEl(bEl));
    row.addEventListener('click', () => showSessions(host.id));
    list.appendChild(row);
  }
  wrap.appendChild(list);
  const note = document.createElement('div');
  note.className = 'bar-note';
  note.style.padding = '14px 4px 4px';
  note.innerHTML = '状态灯沿用注意力色:绿=在线,橙色盲文=有 Agent 运行,灰=离线。<br>顶栏烧瓶按钮打开演示控制,可切换主机2 在线状态。';
  wrap.appendChild(note);
}
```
**验证**:`grep -c "^function renderHostList() {$" 文件` = 1

## E10 · renderSessionList:搜索/分组/长按/空态 + 05 新函数群(参考行号 1374–1415)

替换原函数,并在其后追加 05 区域全部新函数(行工厂、长按、popover、置顶/重命名/移除、空态、配对 sheet、边缘手势、自初始化)。`sessionStatusInfo`(1364–1370)保持不动,位于本锚点之后。

**old_string**
```js
function renderSessionList() {
  clearRowBraille();
  const wrap = $('#session-list');
  wrap.innerHTML = '';
  const host = hostById(state.hostId);
  if (!host) return;
  const sessions = sessionsOfHost(host.id);
  const interrupted = sessions.filter(s => s.status === 'interrupted');
  if (interrupted.length) {
    const b = document.createElement('div');
    b.className = 'banner';
    b.innerHTML = '<span class="ping failed"></span><span><b>' + interrupted.length + ' 个会话</b>的上一轮 Turn 被中断(错误或手动停止),点击行继续处理。</span>';
    wrap.appendChild(b);
  }
  if (!sessions.length) {
    const e = document.createElement('div');
    e.className = 'empty-state';
    e.innerHTML = '<div class="big">// empty</div>暂无会话<br>点下方「新会话」从 10 个预设代理中创建';
    wrap.appendChild(e);
    return;
  }
  const list = document.createElement('div');
  list.className = 'ws-list';
  for (const sess of sessions) {
    const agent = agentById(sess.agentId);
    const kind = sessionAttention(sess);
    const st = sessionStatusInfo(sess);
    const row = document.createElement('button');
    row.className = 'ws-row';
    row.innerHTML = '<span class="ws-lead">' + attentionHtml(kind) + '</span>' +
      '<span class="ws-main"><span class="ws-name"></span><span class="ws-detail"></span></span>';
    $('.ws-name', row).textContent = sess.title;
    const segs = [esc(agent.label), st.txt, esc(clip(sess.lastSummary || '暂无摘要', 36)),
      fmtCost(sess.costUsd || 0), sess.turnCount + ' 轮', timeHm(sess.updatedAt)];
    $('.ws-detail', row).innerHTML = segs.join(' · ');
    const bEl = $('.att-braille', row);
    if (bEl) state.rowBraille.push(startBrailleEl(bEl));
    row.addEventListener('click', () => openChat(sess.id));
    list.appendChild(row);
  }
  wrap.appendChild(list);
}
```
**new_string**
```js
function renderSessionList() {
  clearRowBraille();
  const wrap = $('#session-list');
  wrap.innerHTML = '';
  const host = hostById(state.hostId);
  if (!host) return;
  const sessions = visibleSessionsOfHost(host.id);
  const searchWrap = $('#session-search');
  if (searchWrap) searchWrap.classList.toggle('hidden', sessions.length === 0);
  if (!sessions.length) {
    wrap.appendChild(buildSessionEmptyState());
    return;
  }
  const q = (state.listUi.search || '').toLowerCase();
  let visible = sessions;
  if (q) {
    visible = sessions.filter(s => {
      const agent = agentById(s.agentId);
      return [listTitleOf(s), agent.label, s.lastSummary || '', s.cwd || ''].join(' ').toLowerCase().indexOf(q) >= 0;
    });
    if (!visible.length) {
      wrap.appendChild(buildSearchEmptyState());
      return;
    }
  }
  const interrupted = visible.filter(s => s.status === 'interrupted');
  if (interrupted.length) {
    const b = document.createElement('div');
    b.className = 'banner';
    b.innerHTML = '<span class="ping failed"></span><span><b>' + interrupted.length + ' 个会话</b>的上一轮 Turn 被中断(错误或手动停止),点击行继续处理。</span>';
    wrap.appendChild(b);
  }
  /* 日期分组:置顶 → 今天 → 昨天 → 更早;组内按最后活动倒序;发丝线只出现在组内 */
  const groups = [];
  const pinned = visible.filter(s => state.listUi.pinned[s.id]);
  if (pinned.length) groups.push({ label: '置顶', items: pinned.sort((a, b) => (state.listUi.pinned[b.id] || 0) - (state.listUi.pinned[a.id] || 0)) });
  const rest = visible.filter(s => !state.listUi.pinned[s.id]);
  const buckets = [['today', '今天'], ['yesterday', '昨天'], ['earlier', '更早']];
  for (const bk of buckets) {
    const items = rest.filter(s => dayBucket(s.updatedAt) === bk[0]).sort(sortByUpdatedDesc);
    if (items.length) groups.push({ label: bk[1], items: items });
  }
  for (const g of groups) {
    const head = document.createElement('div');
    head.className = 'ws-group-head';
    head.textContent = g.label;
    wrap.appendChild(head);
    const list = document.createElement('div');
    list.className = 'ws-list';
    for (const sess of g.items) list.appendChild(buildSessionRow(sess));
    wrap.appendChild(list);
  }
}
function sortByUpdatedDesc(a, b) { return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(); }
/* 会话行工厂:注意力走 __attention 占位;点击带长按抑制;长按弹上下文菜单 */
function buildSessionRow(sess) {
  const agent = agentById(sess.agentId);
  const kind = sessionAttention(sess);
  const st = sessionStatusInfo(sess);
  const row = document.createElement('button');
  row.className = 'ws-row';
  row.setAttribute('data-sid', sess.id);
  row.innerHTML = '<span class="ws-lead"></span>' +
    '<span class="ws-main"><span class="ws-name"></span><span class="ws-detail"></span></span>';
  window.__attention.renderRow($('.ws-lead', row), kind);
  $('.ws-name', row).textContent = listTitleOf(sess);
  const segs = [esc(agent.label), st.txt, esc(clip(sess.lastSummary || '暂无摘要', 36)),
    fmtCost(sess.costUsd || 0), sess.turnCount + ' 轮', timeHm(sess.updatedAt)];
  $('.ws-detail', row).innerHTML = segs.join(' · ');
  row.addEventListener('click', () => {
    if (NAV.suppressClick) { NAV.suppressClick = false; return; }
    openChat(sess.id);
  });
  attachSessionLongPress(row, sess);
  return row;
}
/* 长按 500ms → popover;位移超 10px 或提前抬手即取消 */
function attachSessionLongPress(row, sess) {
  let timer = 0, x0 = 0, y0 = 0;
  row.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    NAV.suppressClick = false;
    x0 = e.clientX; y0 = e.clientY;
    timer = setTimeout(() => {
      timer = 0;
      NAV.suppressClick = true;
      openCtxPopover(sess.id, row);
    }, 500);
  });
  const cancel = () => { if (timer) { clearTimeout(timer); timer = 0; } };
  row.addEventListener('pointermove', (e) => {
    if (!timer) return;
    if (Math.abs(e.clientX - x0) > 10 || Math.abs(e.clientY - y0) > 10) cancel();
  });
  row.addEventListener('pointerup', cancel);
  row.addEventListener('pointercancel', cancel);
  row.addEventListener('contextmenu', (e) => { if (NAV.suppressClick) e.preventDefault(); });
}
/* 自绘上下文 popover(置顶/重命名/删除)+ 专用遮罩,挂在 #phone 内 */
const CTX = { el: null, scrim: null, sid: null };
function ensureCtxPopover() {
  if (CTX.el) return;
  const phone = $('#phone');
  CTX.scrim = document.createElement('div');
  CTX.scrim.className = 'ctx-scrim';
  CTX.scrim.addEventListener('click', closeCtxPopover);
  phone.appendChild(CTX.scrim);
  CTX.el = document.createElement('div');
  CTX.el.className = 'ctx-pop';
  CTX.el.setAttribute('role', 'menu');
  phone.appendChild(CTX.el);
}
function openCtxPopover(sid, anchor) {
  ensureCtxPopover();
  CTX.sid = sid;
  renderCtxMenu();
  const pr = $('#phone').getBoundingClientRect();
  const ar = anchor.getBoundingClientRect();
  CTX.el.classList.add('show');
  const pw = CTX.el.offsetWidth, ph = CTX.el.offsetHeight;
  const left = Math.max(8, Math.min(pr.width - pw - 8, (pr.width - pw) / 2));
  const top = Math.max(8, Math.min(pr.height - ph - 8, ar.top - pr.top + (ar.height - ph) / 2));
  CTX.el.style.left = left + 'px';
  CTX.el.style.top = top + 'px';
  CTX.scrim.classList.add('show');
}
function closeCtxPopover() {
  if (!CTX.el) return;
  CTX.el.classList.remove('show');
  CTX.scrim.classList.remove('show');
  CTX.sid = null;
}
function renderCtxMenu() {
  const sess = sessionById(CTX.sid);
  CTX.el.innerHTML = '';
  if (!sess) { closeCtxPopover(); return; }
  const mkItem = (icon, label, danger, fn) => {
    const b = document.createElement('button');
    b.className = 'ctx-item' + (danger ? ' danger' : '');
    b.innerHTML = icon + '<span class="ctx-label"></span>';
    $('.ctx-label', b).textContent = label;
    b.addEventListener('click', fn);
    CTX.el.appendChild(b);
  };
  mkItem(navSvg('pin', 17), state.listUi.pinned[sess.id] ? '取消置顶' : '置顶', false, () => togglePin(sess.id));
  mkItem(navSvg('pencil', 17), '重命名', false, () => renderCtxRename(sess));
  mkItem(svg('trash', 17), '删除', true, () => { closeCtxPopover(); removeSessionById(sess.id); });
}
/* 重命名:popover 内联 36px 输入框 + 确认(Enter 同效);列表层覆盖,session_info_update 时让位 */
function renderCtxRename(sess) {
  CTX.el.innerHTML = '';
  const box = document.createElement('div');
  box.className = 'ctx-rename';
  const input = document.createElement('input');
  input.className = 'ctx-input';
  input.setAttribute('maxlength', '40');
  input.setAttribute('spellcheck', 'false');
  input.value = listTitleOf(sess);
  const ok = document.createElement('button');
  ok.className = 'ctx-ok';
  ok.textContent = '确认';
  const applyRename = () => {
    const v = input.value.trim();
    if (v && v !== listTitleOf(sess)) {
      state.listUi.renamed[sess.id] = v;
      saveListUi();
      if (state.sessionId === sess.id) $('#hdr-title').textContent = v;
    }
    closeCtxPopover();
    renderSessionList();
  };
  ok.addEventListener('click', applyRename);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyRename(); } });
  box.appendChild(input);
  box.appendChild(ok);
  CTX.el.appendChild(box);
  input.focus();
  input.select();
}
function togglePin(sid) {
  if (state.listUi.pinned[sid]) delete state.listUi.pinned[sid];
  else state.listUi.pinned[sid] = Date.now(); /* 新置顶排组顶 */
  saveListUi();
  closeCtxPopover();
  renderSessionList();
}
/* 删除:仅列表层过滤(UI state + 独立 localStorage,引擎数据不动);行高收起动画后重渲染 */
function removeSessionById(sid) {
  const sess = sessionById(sid);
  const title = sess ? listTitleOf(sess) : sid;
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    state.listUi.removed[sid] = true;
    delete state.listUi.pinned[sid];
    delete state.listUi.renamed[sid];
    saveListUi();
    renderSessionList();
    toast('已从列表移除「' + title + '」');
  };
  const row = $('#session-list .ws-row[data-sid="' + sid + '"]');
  if (!row || prefersReducedMotion()) { done(); return; }
  row.style.height = row.offsetHeight + 'px';
  void row.offsetWidth;
  row.classList.add('row-collapse');
  row.style.height = '0px';
  const t = setTimeout(done, 240);
  row.addEventListener('transitionend', function onEnd(e) {
    if (e.target !== row || e.propertyName !== 'height') return;
    clearTimeout(t);
    row.removeEventListener('transitionend', onEnd);
    done();
  });
}
/* 空态:会话列表 / 主机列表 / 搜索无结果 */
function buildSessionEmptyState() {
  const e = document.createElement('div');
  e.className = 'list-empty';
  e.innerHTML = NAV_SVGS.emptyChat +
    '<div class="le-title">还没有会话</div>' +
    '<div class="le-sub">从 10 个预设代理中创建第一个会话</div>';
  const btn = document.createElement('button');
  btn.className = 'es-btn';
  btn.textContent = '创建第一个会话';
  btn.addEventListener('click', openNewSessionSheet);
  e.appendChild(btn);
  return e;
}
function buildHostEmptyState() {
  const e = document.createElement('div');
  e.className = 'list-empty';
  e.innerHTML = NAV_SVGS.emptyHost +
    '<div class="le-title">未配对主机</div>' +
    '<div class="le-sub">在电脑上完成一次配对,主机将出现在这里</div>';
  const btn = document.createElement('button');
  btn.className = 'es-btn';
  btn.textContent = '去配对';
  btn.addEventListener('click', openPairSheet);
  e.appendChild(btn);
  return e;
}
function buildSearchEmptyState() {
  const e = document.createElement('div');
  e.className = 'search-empty';
  e.innerHTML = '<div>没有匹配「<b></b>」的会话</div>';
  $('b', e).textContent = state.listUi.search;
  const btn = document.createElement('button');
  btn.className = 'se-clear';
  btn.textContent = '清空搜索';
  btn.addEventListener('click', clearSessionSearch);
  e.appendChild(btn);
  return e;
}
function clearSessionSearch() {
  state.listUi.search = '';
  saveListUi();
  const input = $('#session-search-input');
  const clearBtn = $('#session-search-clear');
  if (input) input.value = '';
  if (clearBtn) clearBtn.classList.add('hidden');
  renderSessionList();
  if (input) input.focus();
}
/* 配对 sheet:动态创建,结构复用既有 .sheet 样式与 openSheet/closeSheets 契约 */
function ensurePairSheet() {
  let s = $('#sheet-pair');
  if (s) return s;
  s = document.createElement('section');
  s.className = 'sheet';
  s.id = 'sheet-pair';
  s.innerHTML =
    '<div class="sheet-grab"></div>' +
    '<div class="sheet-head"><div class="sheet-title">配对主机</div><button class="sheet-close" data-close>' + svg('x', 16) + '</button></div>' +
    '<div class="sheet-body">' +
    '<div class="pair-step"><span class="ps-n">1</span><span>在电脑上安装 hostd 并运行 <code>yanhuo-remote pair</code>,屏幕会显示 6 位配对码。</span></div>' +
    '<div class="pair-step"><span class="ps-n">2</span><span>在下方输入配对码,hostd 校验通过后建立加密中继连接。</span></div>' +
    '<div class="pair-step"><span class="ps-n">3</span><span>配对成功的主机会出现在主机列表,并显示在线状态与最后心跳。</span></div>' +
    '<label class="field-label" for="pair-code">配对码</label>' +
    '<input class="text-input" id="pair-code" inputmode="numeric" maxlength="6" placeholder="000000" spellcheck="false">' +
    '<div class="set-note">演示说明:mock 引擎未接入真实配对通道,此处仅演示空态入口与流程文案。</div>' +
    '</div>' +
    '<div class="sheet-foot"><button class="pbtn block" id="btn-pair-go" disabled>开始配对</button></div>';
  $('#phone').appendChild(s);
  $('[data-close]', s).addEventListener('click', closeSheets);
  const code = $('#pair-code');
  const go = $('#btn-pair-go');
  code.addEventListener('input', () => { go.disabled = !/^\d{6}$/.test(code.value.trim()); });
  go.addEventListener('click', () => {
    closeSheets();
    toast('(演示)配对码已提交:真实实现走 hostd /pair 通道');
  });
  return s;
}
function openPairSheet() { ensurePairSheet(); openSheet('#sheet-pair'); }
/* 聊天视图左缘返回手势:仅触摸设备;拖拽 translateX 跟手,松手 ≥60px 返回,否则 160ms 回弹 */
function initEdgeBack() {
  const zone = $('#edge-back');
  if (!zone || !TOUCH_DEVICE) return;
  const chat = () => $('#view-chat');
  const drag = { id: null, x0: 0, dx: 0 };
  zone.addEventListener('pointerdown', (e) => {
    if (state.view !== 'chat' || drag.id !== null) return;
    drag.id = e.pointerId;
    drag.x0 = e.clientX;
    drag.dx = 0;
    try { zone.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    chat().classList.remove('edge-anim');
    chat().style.transform = 'translateX(0px)';
  });
  zone.addEventListener('pointermove', (e) => {
    if (e.pointerId !== drag.id) return;
    drag.dx = Math.max(0, e.clientX - drag.x0);
    chat().style.transform = 'translateX(' + Math.min(drag.dx, 240) + 'px)';
  });
  const release = (e, cancelled) => {
    if (e.pointerId !== drag.id) return;
    const dx = drag.dx;
    drag.id = null;
    const c = chat();
    if (!cancelled && dx >= 60) {
      c.style.transform = '';
      showSessions(state.hostId);
    } else {
      c.classList.add('edge-anim');
      c.style.transform = '';
      setTimeout(() => c.classList.remove('edge-anim'), 220);
    }
  };
  zone.addEventListener('pointerup', (e) => release(e, false));
  zone.addEventListener('pointercancel', (e) => release(e, true));
}
/* 05 自初始化:主 init()(图标注入 + 全局绑定)之后再绑定搜索条与手势 */
function initListsNav() {
  const input = $('#session-search-input');
  const clearBtn = $('#session-search-clear');
  if (input && clearBtn) {
    $('#session-search-ic').innerHTML = svg('search', 16);
    clearBtn.innerHTML = svg('x', 13);
    input.value = state.listUi.search || '';
    clearBtn.classList.toggle('hidden', !input.value);
    input.addEventListener('input', () => {
      state.listUi.search = input.value.trim();
      saveListUi();
      clearBtn.classList.toggle('hidden', !input.value);
      renderSessionList();
    });
    clearBtn.addEventListener('click', clearSessionSearch);
  }
  initEdgeBack();
}
document.addEventListener('DOMContentLoaded', function () { setTimeout(initListsNav, 0); });
```
**验证**:`grep -c "^function renderSessionList() {$" 文件` = 1

---

## 跨区依赖请求(请父代理裁决)

1. **第 14 节 resetDemo(参考行号 ~2299–2312)**:请在 `state.db = defaultDb();` 之后(或函数末尾 `showHosts();` 之前)追加一行 `window.__listNav.reset();`。原因:05 的删除/置顶/重命名/搜索是列表层过滤,存于独立 localStorage key `yanhuo-remote-v2.mobileDemoListUi.v1`;重置演示若不同步清除,种子会话(sess-alpha 等)会因 `removed` 记录保持隐藏。`window.__listNav.reset()` 已由 E6 提供并自含重渲染。
2. **p4 注意力渲染对齐**:05 的行注意力统一调用 `window.__attention.renderRow(el, kind)`,kind ∈ `'working' | 'permission' | 'failed' | 'idle' | null`。当前 E6 内置默认实现(attentionHtml + startBrailleEl,盲文计时器入 `state.rowBraille`)。若 p4 交付的 renderAttention 签名不同,请以包装函数挂到 `window.__attention.renderRow`(保持"渲染进 el + 注册计时器可回收"两个语义即可),05 侧无需改动。
3. **告知性说明**(无需改动):第 11/12 节在事件中调用 `renderSessionList()`、第 14 节调用 `renderHostList()`/`showSessions()`/`openChat()`/`setView()` 的签名与副作用均未变化;`const agent = agentById(sess.agentId);` 在旧 renderSessionList 中的那 1 处出现随 E10 消失,替换后全文唯一处位于 openChat(E8 锚点)。
4. **HTML 边界告知**:E5 新增的 `#edge-back` 热区紧随 view-chat 之后、位于"视图"注释块内(05 辖区);若负责底部栏的代理在 `</main>` 与底部栏之间插入元素,请保持该顺序即可,无行为耦合。

## 自查(逐锚点验证,已实际执行)

验证方式:① `grep -c` 单行锚点;② node v24 内存逐字节块匹配(从本补丁围栏块提取 old/new,对基线文件做精确子串计数,再按 E1→E10 顺序在内存中应用全部编辑做整体校验)。围栏内容解析口径(含/不含末尾换行)对 old/new 对称即可,两种口径均验证通过。

实际结果:

| 编辑 | 参考行号 | 单行锚点 grep -c | old_string 块级精确匹配(原样/去尾换行) | 应用后残留 | 结论 |
|------|----------|------------------|------------------------------------------|------------|------|
| E1 | 64 | 1 | 1 / 1 | 0 | PASS |
| E2 | 67 | 1 | 1 / 1 | 0 | PASS |
| E3 | 76–79 | 1(`.empty-state .big` 行)、1(`聊天流` 注释行) | 1 / 1 | 0 | PASS |
| E4 | 321–324 | 1 | 1 / 1 | 0 | PASS |
| E5 | 325–327 | 1 | 1 / 1 | 1(插入式编辑:锚点保留为 new 开头,符合"锚点+新块"语义) | PASS |
| E6 | 1252–1262 | 1 | 1 / 1 | 0 | PASS |
| E7 | 1310 | 1 | 1 / 1 | 0 | PASS |
| E8 | 1320–1321 | 2 / 1(单行 `const agent = agentById…` 全文 2 处,另一处随 E10 替换消失;两行组合锚点唯一) | 1 / 1 | 0 | PASS |
| E9 | 1335–1362 | 1 | 1 / 1 | 0 | PASS |
| E10 | 1374–1415 | 1 | 1 / 1 | 0 | PASS |

附加整体校验(全部通过):
- 10 个 old_string 互不重叠,按顺序应用时每个均在"已应用前面编辑"的文本中恰好命中 1 次。
- 应用后 `<script>` 内容通过 `new Function()` 编译检查(仅编译不执行),无语法错误;基线脚本同样通过(对照)。
- **冷冻区字节级校验**:第 1–6 节区间(`1. 工具函数` → `8. 视图切换与顶栏` 之间)与第 7 节图标表区间(`const ICONS = {` → 盲文 spinner 之间)在补丁后与基线**逐字节一致**;新增图标全部以 NAV_ICONS/NAV_SVGS 内联,未动 ICONS/svg()/injectIcons()。
- 换行保持 LF,无 CRLF 引入;补丁后文件 2969 行(基线 2460 行,新增约 509 行:CSS 块 + 搜索条/热区 HTML + 05 函数群)。
- 新增标识符(LIST_UI_KEY/loadListUi/saveListUi/TOUCH_DEVICE/prefersReducedMotion/VIEW_ORDER/NAV/CTX/NAV_ICONS/NAV_SVGS/navSvg/relTime/dayBucket/visibleSessionsOfHost/listTitleOf/sortByUpdatedDesc/buildSessionRow/attachSessionLongPress/ensureCtxPopover/openCtxPopover/closeCtxPopover/renderCtxMenu/renderCtxRename/togglePin/removeSessionById/buildSessionEmptyState/buildHostEmptyState/buildSearchEmptyState/clearSessionSearch/ensurePairSheet/openPairSheet/initEdgeBack/initListsNav/animateViewIn/fadeHeaderMain)与基线全文零冲突(应用前 grep 计数均为 0),无重复 const 声明(由编译检查兜底)。
- 既有契约引用完好:`openNewSessionSheet` 3 处、`openSheet('#sheet-pair')` 1 处、`startBrailleEl` 6 处、`attentionHtml` 4 处、`Bus.on` 2 处(init 的 handleEvent + 05 的重命名让位钩子);`renderSessionList()` 调用点从 7 处增至 13 处(基线 5 处事件刷新 + showSessions 1 处 + 定义 1 处,新增 6 处为 05 交互闭环:重命名/置顶/移除/清空搜索/reset/输入过滤)。
