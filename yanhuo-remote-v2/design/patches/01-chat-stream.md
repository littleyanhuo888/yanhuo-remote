# 补丁 01 · chat-stream — 聊天消息流渲染深度打磨

- **目标文件**:`design/mobile-h5-demo.html`(**LF 换行**,已验证无任何 CR;应用补丁时必须保持 LF,勿做 CRLF 转换)
- **辖区**:CSS 聊天流(消息/思考/系统行部分,行 79-121 内的 msg/attach/md/act-btn/sys-line/shimmer)· JS 第 10 节 user/agent/thought/system 条目工厂与流基础设施(scrollStream/appendItem/rebuildStream/sweepSession)· 第 11 节对应事件分支(user_message / agent_message / agent_message_chunk)与共享滚动调用 · 相关 HTML(`#view-chat` 块)
- **铁律遵守**:JS 第 1-6 节(线格式/事件总线/mock/引擎)与第 7 节图标表**零字节改动**;仅通过既有契约(`esc`/`svg`/`$`/`toast`/`state`/`sessionById`/ICONS 只读)交互。新图标按规内联 SVG 字符串。
- **设计语言遵守**:无新色彩(#7ab8ff 链接色为任务指定)、无阴影堆砌、无渐变;动效全部为 120-200ms transform/opacity 微动;新增动画(sl-breathe / jump-in)被文件行 ~307 既有的全局 `@media (prefers-reduced-motion: reduce)` 规则自动降级,无需重复声明。

## 优化点 → 编辑映射

| # 优化项 | 编辑 |
|---|---|
| 1 markdown-lite 渲染(粗体/行内码/fence+复制/列表/链接/标题,防抖 80ms) | 3(CSS)、12、13、17、18 |
| 2 打字光标 → paradev 2px 竖块 | 2 |
| 3 粘底滚动 + 「回到最新」悬浮钮 | 4(CSS)、7(HTML)、8、9、19 |
| 4 「载入更早消息」胶囊 + UI 层 mock 注入 | 4(CSS)、9、10 |
| 5 用户消息 96px 预览条 + 失败态/重试 | 1(CSS)、11、13、15、16 |
| 6 操作行:Check 反馈回落 + 真分支 | 4(CSS)、13、14 |
| 7 notice 色点呼吸 + Working… reduced-motion 静态字 | 5、6 |
| 附:响应 06 号补丁跨区请求 R1/R3(aria-label、contain) | 14、20 |

**共 20 个编辑**。每节 old_string 从当前文件逐字节复制;`grep -cF` 计数已验证为 1。代码块围栏使用四反引号(内容含 JS 正则的三反引号,不能干扰围栏)。

---

## 编辑 01 · CSS · 附件占位 → 96px 深色预览条 + 失败态(优化项 5)

参考行号:87-88。
验证:`grep -cF '.attach-block { margin-top: 8px; display: flex; align-items: center; gap: 8px;' mobile-h5-demo.html` → **1**;`grep -cF '.attach-block .ab-name { font-family: var(--mono); font-size: 11px;' mobile-h5-demo.html` → **1**。

**old_string**

````
.attach-block { margin-top: 8px; display: flex; align-items: center; gap: 8px; background: rgba(0, 0, 0, 0.3); border-radius: 10px; padding: 8px 10px; color: var(--muted); font-size: 12px; }
.attach-block .ab-name { font-family: var(--mono); font-size: 11px; color: var(--fg); }
````

**new_string**

````
.attach-block { margin-top: 8px; height: 96px; display: flex; align-items: center; gap: 12px; background: rgba(0, 0, 0, 0.3); border-radius: 10px; padding: 12px 14px; color: var(--muted); font-size: 12px; overflow: hidden; }
.attach-block .ab-ico { flex: 0 0 auto; color: var(--muted); }
.attach-block .ab-meta { flex: 1 1 auto; min-width: 0; }
.attach-block .ab-name { display: block; font-family: var(--mono); font-size: 11.5px; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.attach-block .ab-dims { display: block; margin-top: 3px; font-size: 11px; color: var(--muted); }
.attach-block.failed { cursor: pointer; }
.attach-block.failed .ab-ico { color: var(--destructive); }
.attach-block.failed .ab-dims { color: var(--failed); }
.msg.user.failed .bubble { opacity: 0.55; }
````

---

## 编辑 02 · CSS · 流式光标 → paradev 2px 竖块闪烁(优化项 2)

参考行号:89。原 `"▍"` 字符光标(U+258D)替换为 2px 前景色竖块,闪烁节奏不变。
验证:`grep -cF '.md.streaming::after { content: "▍";' mobile-h5-demo.html` → **1**。

**old_string**

````
.md.streaming::after { content: "▍"; color: var(--muted); animation: blink 0.9s steps(1) infinite; }
````

**new_string**

````
.md.streaming::after { content: ""; display: inline-block; width: 2px; height: 0.95em; margin-left: 3px; vertical-align: -0.15em; background: var(--fg); animation: blink 0.9s steps(1) infinite; }
````

---

## 编辑 03 · CSS · markdown-lite 样式插入(优化项 1)

锚点后插入式。参考行号:90(`@keyframes blink`)。
验证:`grep -cF '@keyframes blink { 50% { opacity: 0; } }' mobile-h5-demo.html` → **1**。

**old_string**

````
@keyframes blink { 50% { opacity: 0; } }
````

**new_string**

````
@keyframes blink { 50% { opacity: 0; } }
/* markdown-lite:行内码 / fence 代码块(#101010 底 + 右上角复制)/ 列表 / 链接 / 标题 */
.md-ic { font-family: var(--mono); font-size: 0.86em; background: rgba(0, 0, 0, 0.35); border-radius: 5px; padding: 1px 5px; }
.md-code { position: relative; margin: 8px 0; max-width: 100%; }
.md-code pre { margin: 0; background: #101010; border-radius: 8px; padding: 10px 42px 10px 12px; font-family: var(--mono); font-size: 12.5px; line-height: 1.55; color: #e5e5e5; white-space: pre; overflow-x: auto; }
.md-copy { position: absolute; top: 6px; right: 6px; width: 26px; height: 26px; border-radius: 6px; background: rgba(255, 255, 255, 0.06); color: var(--muted); display: flex; align-items: center; justify-content: center; }
.md-copy:active { background: rgba(255, 255, 255, 0.16); color: var(--fg); }
.md-ul { margin: 6px 0; padding-left: 20px; }
.md-ul li { margin: 3px 0; }
.md-h1 { font-size: 16px; font-weight: 600; margin: 8px 0 2px; }
.md-h2 { font-size: 15px; font-weight: 600; margin: 8px 0 2px; }
a.md-link { color: #7ab8ff; text-decoration: underline; text-underline-offset: 2px; overflow-wrap: anywhere; }
````

---

## 编辑 04 · CSS · 「回到最新」悬浮钮 + 「载入更早」胶囊 + 复制成功色(优化项 3/4/6)

锚点后插入式。参考行号:94(`.act-btn:active`)。
验证:`grep -cF '.act-btn:active { background: var(--secondary); color: var(--fg); }' mobile-h5-demo.html` → **1**。

说明:`#chat-jump` 采用 **sticky** 定位(非 display:none 切换)——按钮始终占流,`scrollHeight` 恒定,避免显隐切换引发的 16px 滞回抖动;显隐走 opacity/visibility,可聚焦性由 `visibility` 控制。`margin-top: -52px` 使其不产生额外滚动空间(与 `#chat-stream` 的 16px 底 padding 相抵)。

**old_string**

````
.act-btn:active { background: var(--secondary); color: var(--fg); }
````

**new_string**

````
.act-btn:active { background: var(--secondary); color: var(--fg); }
.act-btn.copied { color: var(--idle); }

/* 粘底「回到最新」悬浮钮:sticky 于聊天视口底缘(36px 圆钮,#2F2F2F,白 10% 边) */
#chat-jump { position: sticky; bottom: 14px; flex: 0 0 auto; align-self: center; width: 36px; height: 36px; border-radius: 999px; background: var(--secondary); border: 1px solid rgba(255, 255, 255, 0.10); color: var(--fg); display: flex; align-items: center; justify-content: center; margin-top: -52px; z-index: 6; opacity: 0; visibility: hidden; pointer-events: none; transition: opacity 140ms ease, visibility 140ms ease; }
#chat-jump.show { opacity: 1; visibility: visible; pointer-events: auto; animation: jump-in 140ms ease-out; }
#chat-jump:active { background: rgba(255, 255, 255, 0.16); }
@keyframes jump-in { from { opacity: 0; transform: translateY(4px) scale(0.92); } to { opacity: 1; transform: none; } }

/* 「载入更早消息」胶囊(chip 语言与设置 sheet / 演示抽屉一致) */
.load-earlier { flex: 0 0 auto; align-self: center; border-radius: 999px; background: var(--secondary); padding: 6px 14px; font-size: 12px; font-weight: 500; color: var(--muted); }
.load-earlier:active { background: rgba(255, 255, 255, 0.16); color: var(--fg); }
.load-earlier.done { color: var(--faint); opacity: 0.7; }
````

---

## 编辑 05 · CSS · notice 色点呼吸动画 + info 级改绿(优化项 7)

参考行号:99-102。呼吸 2s ease-in-out infinite;info=绿(idle)、warning=amber、error=red;全局 reduced-motion 规则自动停摆为静止实心点。
验证:`grep -cF '.sys-line .sl-dot { display: inline-block;' mobile-h5-demo.html` → **1**;`grep -cF '.sys-line.info .sl-dot { background: var(--muted); }' mobile-h5-demo.html` → **1**(整段 4 行作为单锚点,行 99/100/101/102 连续唯一)。

**old_string**

````
.sys-line .sl-dot { display: inline-block; width: 6px; height: 6px; border-radius: 999px; margin-right: 6px; vertical-align: 1px; }
.sys-line.info .sl-dot { background: var(--muted); }
.sys-line.warning .sl-dot { background: var(--amber); }
.sys-line.error .sl-dot { background: var(--failed); }
````

**new_string**

````
.sys-line .sl-dot { display: inline-block; width: 6px; height: 6px; border-radius: 999px; margin-right: 6px; vertical-align: 1px; animation: sl-breathe 2s ease-in-out infinite; }
.sys-line.info .sl-dot { background: var(--idle); }
.sys-line.warning .sl-dot { background: var(--amber); }
.sys-line.error .sl-dot { background: var(--failed); }
@keyframes sl-breathe { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }
````

---

## 编辑 06 · CSS · shimmer 的 reduced-motion 静态字降级(优化项 7)

锚点后插入式。参考行号:110(`@keyframes shimmer`)。文件行 ~307 的全局规则只停动画,不停 `background-clip: text` + `color: transparent`,文本会呈残缺渐变;此处补上静态 muted 降级(覆盖 Working… 与 Thinking… 两处 shimmer)。
验证:`grep -cF '@keyframes shimmer { 0% { background-position: 120% 0; } 100% { background-position: -120% 0; } }' mobile-h5-demo.html` → **1**。

**old_string**

````
@keyframes shimmer { 0% { background-position: 120% 0; } 100% { background-position: -120% 0; } }
````

**new_string**

````
@keyframes shimmer { 0% { background-position: 120% 0; } 100% { background-position: -120% 0; } }
/* reduced-motion:shimmer(Working… / Thinking…)降级为静态 muted 字 */
@media (prefers-reduced-motion: reduce) { .shimmer { background: none; color: var(--muted); } }
````

---

## 编辑 07 · HTML · `#view-chat` 增加「回到最新」按钮(优化项 3)

参考行号:325-327。按钮为滚动容器的**流内 sticky 子元素**(置于 `#chat-stream` 之后);图标为内联 SVG(lucide arrow-down 线条风格,stroke 2 圆头,与第 7 节画法一致),不占用 IC_* 占位符机制,`injectIcons` 的 innerHTML 替换不影响它。
验证:`grep -cF '<div id="chat-stream"></div>' mobile-h5-demo.html` → **1**。

**old_string**

````
  <main class="view" id="view-chat">
    <div id="chat-stream"></div>
  </main>
````

**new_string**

````
  <main class="view" id="view-chat">
    <div id="chat-stream"></div>
    <button id="chat-jump" title="回到最新" aria-label="回到最新"><svg class="ic" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="m19 12-7 7-7-7"/></svg></button>
  </main>
````

---

## 编辑 08 · JS · scrollStream → 粘底滚动套件(优化项 3)

参考行号:1418-1422(第 10 节顶部)。新签名 `scrollStream(force, smooth)`,第二参可省——其他区域既有 `scrollStream(true)` 调用仍兼容(表现为立即滚到底)。
验证:`grep -cF 'function scrollStream(force) {' mobile-h5-demo.html` → **1**。

**old_string**

````
function scrollStream(force) {
  const st = $('#view-chat');
  const nearBottom = st.scrollHeight - st.scrollTop - st.clientHeight < 180;
  if (force || nearBottom) st.scrollTop = st.scrollHeight;
}
````

**new_string**

````
/* 粘底滚动:距底 >80px 视为脱底(暂停自动滚 + 浮现「回到最新」);smooth 尊重 reduced-motion */
const CHAT_REDUCE_MOTION = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
let chatFloatBound = false;
function distFromBottom(st) { return st.scrollHeight - st.scrollTop - st.clientHeight; }
function updateChatFloat() {
  const st = $('#view-chat');
  const btn = $('#chat-jump');
  if (st && btn) btn.classList.toggle('show', distFromBottom(st) > 80);
}
function bindChatFloat() {
  if (chatFloatBound) return;
  chatFloatBound = true;
  $('#view-chat').addEventListener('scroll', updateChatFloat, { passive: true });
  $('#chat-jump').addEventListener('click', () => scrollStream(true, true));
}
function scrollStream(force, smooth) {
  const st = $('#view-chat');
  if (!st) return;
  if (force || distFromBottom(st) < 80) {
    st.scrollTo({ top: st.scrollHeight, behavior: smooth && !CHAT_REDUCE_MOTION ? 'smooth' : 'auto' });
  }
  updateChatFloat();
}
````

---

## 编辑 09 · JS · appendItem → 粘底滚 + 「载入更早」胶囊常驻(优化项 3/4)

参考行号:1425-1436。新消息一律走粘底判定(不再强制拉底);流顶部自动补一个胶囊(chip 幂等)。
验证:`grep -cF 'function appendItem(sessionId, item) {' mobile-h5-demo.html` → **1**。

**old_string**

````
function appendItem(sessionId, item) {
  if (!state.msgs[sessionId]) state.msgs[sessionId] = [];
  state.msgs[sessionId].push(item);
  const root = chatRoot(sessionId);
  if (root) {
    const empty = $('#chat-empty');
    if (empty) empty.remove();
    root.appendChild(item.el);
    scrollStream(true);
  }
  return item;
}
````

**new_string**

````
function appendItem(sessionId, item) {
  if (!state.msgs[sessionId]) state.msgs[sessionId] = [];
  state.msgs[sessionId].push(item);
  const root = chatRoot(sessionId);
  if (root) {
    const empty = $('#chat-empty');
    if (empty) empty.remove();
    if (!$('.load-earlier', root)) root.insertBefore(makeEarlierChip(sessionId), root.firstChild);
    root.appendChild(item.el);
    scrollStream(false, true); // 仅粘底态自动滚
  }
  return item;
}
````

---

## 编辑 10 · JS · rebuildStream + 历史 chip 三件套(优化项 3/4)

参考行号:1437-1457。rebuildStream 开头绑定悬浮钮监听(幂等);非空流在顶部渲染胶囊;新增 `histLoaded`(从 `state.msgs` 派生,`resetDemo` 清空 msgs 后自动复位,无需额外状态)/`makeEarlierChip`/`loadEarlierMessages`(UI 层直接 DOM 插入 2 条历史消息,不经引擎/事件总线,`historic` 标记 + 合理 messageId)。
验证:`grep -cF 'function rebuildStream(sessionId) {' mobile-h5-demo.html` → **1**。

**old_string**

````
function rebuildStream(sessionId) {
  const root = $('#chat-stream');
  root.innerHTML = '';
  const items = state.msgs[sessionId] || [];
  if (!items.length) {
    const hint = document.createElement('div');
    hint.className = 'demo-hint';
    hint.id = 'chat-empty';
    hint.innerHTML = '<b>演示提示</b> — 发任意消息即可触发脚本化场景;或用关键词:<br>' +
      '· 含 <span class="kw">删 / 危险 / 测试</span> → 弹出审批卡(permission_request)<br>' +
      '· 含 <span class="kw">报错 / 失败</span> → Turn 中断(stopReason=error)<br>' +
      '· 含 <span class="kw">计划 / 方案</span> → 计划卡(plan + plan_update)<br>' +
      '· 含 <span class="kw">撤回</span> → 审批出现后被代理自动撤回($/cancel_request)<br>' +
      '· 顶栏烧瓶按钮可手动触发全部 20 种 ACP 事件 kind。';
    root.appendChild(hint);
    return;
  }
  for (const it of items) root.appendChild(it.el);
  scrollStream(true);
}
````

**new_string**

````
function rebuildStream(sessionId) {
  bindChatFloat();
  const root = $('#chat-stream');
  root.innerHTML = '';
  const items = state.msgs[sessionId] || [];
  if (!items.length) {
    const hint = document.createElement('div');
    hint.className = 'demo-hint';
    hint.id = 'chat-empty';
    hint.innerHTML = '<b>演示提示</b> — 发任意消息即可触发脚本化场景;或用关键词:<br>' +
      '· 含 <span class="kw">删 / 危险 / 测试</span> → 弹出审批卡(permission_request)<br>' +
      '· 含 <span class="kw">报错 / 失败</span> → Turn 中断(stopReason=error)<br>' +
      '· 含 <span class="kw">计划 / 方案</span> → 计划卡(plan + plan_update)<br>' +
      '· 含 <span class="kw">撤回</span> → 审批出现后被代理自动撤回($/cancel_request)<br>' +
      '· 顶栏烧瓶按钮可手动触发全部 20 种 ACP 事件 kind。';
    root.appendChild(hint);
    return;
  }
  root.appendChild(makeEarlierChip(sessionId));
  for (const it of items) root.appendChild(it.el);
  scrollStream(true, false);
}
/* 「载入更早消息」胶囊:点击由 UI 层直接注入 2 条历史消息(不经引擎/事件总线) */
function histLoaded(sessionId) { return (state.msgs[sessionId] || []).some(m => m.historic); }
function makeEarlierChip(sessionId) {
  const chip = document.createElement('button');
  chip.className = 'load-earlier';
  if (histLoaded(sessionId)) {
    chip.classList.add('done');
    chip.disabled = true;
    chip.textContent = '已到最早消息';
    return chip;
  }
  chip.textContent = '载入更早消息';
  chip.addEventListener('click', () => loadEarlierMessages(sessionId, chip));
  return chip;
}
function loadEarlierMessages(sessionId, chip) {
  if (histLoaded(sessionId)) return;
  const u = makeUserItem(sessionId, [{ type: 'text', text: '帮我看下 relay 配置加载为什么偶发超时' }]);
  u.messageId = 'hist-user-1'; u.historic = true;
  u.bubble.classList.remove('sending');
  const a = makeAgentItem(sessionId);
  a.messageId = 'hist-agent-1'; a.historic = true;
  a.text = '已定位:配置加载在路径含中文时触发 O(n²) 展开,改为预展开缓存后 `go test ./...` 全部通过。详见 internal/relay/config.go。';
  a.textEl.classList.remove('streaming');
  scheduleAgentRender(a, true);
  state.msgs[sessionId] = [u, a].concat(state.msgs[sessionId] || []);
  const root = chatRoot(sessionId) || $('#chat-stream');
  const st = $('#view-chat');
  const hBefore = st.scrollHeight;
  root.insertBefore(a.el, chip.nextSibling);
  root.insertBefore(u.el, a.el);
  st.scrollTop += st.scrollHeight - hBefore; // 锚定视口:历史插入上方不跳动
  chip.classList.add('done');
  chip.disabled = true;
  chip.textContent = '已到最早消息';
  toast('已载入 2 条更早消息(UI 层 mock 注入)');
}
````

---

## 编辑 11 · JS · makeUserItem → 96px 预览条 + 失败/重试(优化项 5)

参考行号:1460-1478。结构改为 `ab-ico + ab-meta(name/dims)`;`dataset.label` 保留原尺寸标签供重试还原;点按失败条 = UI 层模拟重试(去失败标记、恢复 opacity 1、toast「已重试」);新增 `setAttachFailed`。
验证:`grep -cF 'function makeUserItem(sessionId, blocks) {' mobile-h5-demo.html` → **1**。

**old_string**

````
function makeUserItem(sessionId, blocks) {
  const el = document.createElement('div');
  el.className = 'msg user';
  const bubble = document.createElement('div');
  bubble.className = 'bubble sending';
  el.appendChild(bubble);
  let text = '';
  for (const b of blocks) {
    if (b.type === 'text') { bubble.appendChild(document.createTextNode(b.text)); text += b.text; }
    else if (b.type === 'image') {
      const ab = document.createElement('div');
      ab.className = 'attach-block';
      ab.innerHTML = svg('image', 16) + '<span class="ab-name"></span><span></span>';
      $('.ab-name', ab).textContent = b.name || 'image.png';
      $('span:last-child', ab).textContent = (b.dims || '1024×768') + ' · ' + (b.size || '214 KB') + ' · 占位';
      bubble.appendChild(ab);
    }
  }
  setTimeout(() => bubble.classList.remove('sending'), 320 / state.speed);
  return { id: uid('item'), type: 'user', el: el, bubble: bubble, text: text, messageId: null };
}
````

**new_string**

````
function makeUserItem(sessionId, blocks) {
  const el = document.createElement('div');
  el.className = 'msg user';
  const bubble = document.createElement('div');
  bubble.className = 'bubble sending';
  el.appendChild(bubble);
  const item = { id: uid('item'), type: 'user', el: el, bubble: bubble, text: '', messageId: null, attachEl: null, failed: false, uploadPending: false };
  for (const b of blocks) {
    if (b.type === 'text') { bubble.appendChild(document.createTextNode(b.text)); item.text += b.text; }
    else if (b.type === 'image') {
      const ab = document.createElement('div');
      ab.className = 'attach-block';
      const label = (b.dims || '1024×768') + ' · ' + (b.size || '214 KB') + ' · 占位';
      ab.dataset.label = label;
      ab.innerHTML = '<span class="ab-ico">' + svg('image', 22) + '</span><span class="ab-meta"><span class="ab-name"></span><span class="ab-dims"></span></span>';
      $('.ab-name', ab).textContent = b.name || 'image.png';
      $('.ab-dims', ab).textContent = label;
      ab.addEventListener('click', () => { if (!item.failed) return; setAttachFailed(item, false); toast('已重试'); });
      bubble.appendChild(ab);
      item.attachEl = ab;
    }
  }
  setTimeout(() => bubble.classList.remove('sending'), 320 / state.speed);
  return item;
}
/* 附件失败态(paradev):左侧红 CircleAlert + 气泡降透明度;点按 = UI 层模拟重试 */
function setAttachFailed(item, failed) {
  item.failed = failed;
  item.el.classList.toggle('failed', failed);
  const ab = item.attachEl;
  if (!ab) return;
  ab.classList.toggle('failed', failed);
  $('.ab-ico', ab).innerHTML = failed ? MD_ICON_ALERT : svg('image', 22);
  $('.ab-dims', ab).textContent = failed ? '上传失败 · 点按重试' : (ab.dataset.label || '');
}
````

---

## 编辑 12 · JS · makeAgentItem → 委托点击(代码块复制 / file:// 链接降级)(优化项 1)

参考行号:1481-1489。监听挂在容器 `md` 上,innerHTML 重渲染不丢;新增 `renderTimer` 字段供防抖。
验证:`grep -cF 'function makeAgentItem(sessionId) {' mobile-h5-demo.html` → **1**。

**old_string**

````
function makeAgentItem(sessionId) {
  const el = document.createElement('div');
  el.className = 'msg agent';
  const md = document.createElement('div');
  md.className = 'md streaming';
  el.appendChild(md);
  return { id: uid('item'), type: 'agent', el: el, textEl: md, text: '', messageId: null, actionsEl: null };
}
````

**new_string**

````
function makeAgentItem(sessionId) {
  const el = document.createElement('div');
  el.className = 'msg agent';
  const md = document.createElement('div');
  md.className = 'md streaming';
  el.appendChild(md);
  md.addEventListener('click', (e) => {
    const btn = e.target.closest('.md-copy');
    if (btn) {
      const pre = $('pre', btn.parentElement);
      if (pre) copyText(pre.textContent, '已复制代码');
      return;
    }
    const a = e.target.closest('a.md-link');
    if (a && location.protocol === 'file:') {
      e.preventDefault();
      copyText(a.getAttribute('href') || '', '已复制链接(file:// 下不打开外部页)');
    }
  });
  return { id: uid('item'), type: 'agent', el: el, textEl: md, text: '', messageId: null, actionsEl: null, renderTimer: null };
}
````

---

## 编辑 13 · JS · copyReply → copyText + markdown-lite 渲染器 + 防抖 + 上传结算(优化项 1/5/6)

参考行号:1490-1501。核心新增(转义优先,无外部库,~60 行):

- `copyText(text, msg, onDone)`:clipboard API + execCommand 兜底,成功回调供图标反馈;
- `renderMdLite(text)`:先 `esc()` 再逐行解析——fence(三反引号)→ 代码块(#101010 底 + 右上角复制按钮)、`- `/`• ` 连续行聚合 `<ul>`、`#`/`##` 标题、行内 `**粗体**`/反引号行内码(占位符保护,防交叉解析)、`[文本](https?://…)` 链接(仅 http(s),杜绝 javascript: 注入);
- `scheduleAgentRender(item, now)`:流式防抖 80ms 重渲染同一消息;`now=true` 清挂起计时并立即渲染(整条落盘/收尾时去光标);
- `markUploadOutcome(sid)`:Turn 收尾时结算本轮用户消息的图片占位——`stopReason=error` 中断 → 失败态,否则视为完成(一次性决策,防重复扫掠)。

验证:`grep -cF 'function copyReply(text) {' mobile-h5-demo.html` → **1**。

**old_string**

````
function copyReply(text) {
  const done = () => toast('已复制回复');
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败(浏览器限制)'); }
    ta.remove();
  };
  if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).then(done, fallback); }
  else fallback();
}
````

**new_string**

````
/* 复制(clipboard API + execCommand 兜底);onDone 用于成功后的图标反馈 */
function copyText(text, msg, onDone) {
  let fired = false;
  const ok = () => { if (fired) return; fired = true; if (msg) toast(msg); if (onDone) onDone(); };
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    let done = false;
    try { done = document.execCommand('copy'); } catch (e) { /* 老浏览器兜底 */ }
    ta.remove();
    if (done) ok(); else toast('复制失败(浏览器限制)');
  };
  if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).then(ok, fallback); }
  else fallback();
}
/* ── markdown-lite 渲染(转义优先,无外部库)。
 * 支持:**粗体**、反引号行内码、三反引号 fence 代码块(右上角复制)、- 无序列表、
 * [链接](url)(file:// 下降级为复制)、#/## 标题;流式防抖 80ms 重渲染。── */
const MD_ICON_COPY = '<svg class="ic" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const MD_ICON_CHECK = '<svg class="ic" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
const MD_ICON_ALERT = '<svg class="ic" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>';
function mdInline(s) {
  const codes = [];
  s = s.replace(/`([^`]+)`/g, (m, c) => { codes.push(c); return '\u0000' + (codes.length - 1) + '\u0000'; });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a class="md-link" href="$2" target="_blank" rel="noopener">$1</a>');
  return s.replace(/\u0000(\d+)\u0000/g, (m, i) => '<code class="md-ic">' + codes[+i] + '</code>');
}
function renderMdLite(text) {
  const src = esc(text).split('\n');
  const out = [];
  let html = '';
  let list = null;
  const flushText = () => { if (html) { out.push(html); html = ''; } };
  const flushList = () => { if (list) { flushText(); out.push('<ul class="md-ul">' + list.join('') + '</ul>'); list = null; } };
  for (let i = 0; i < src.length; i++) {
    const line = src[i];
    if (/^\s*```/.test(line)) {
      flushList(); flushText();
      const buf = [];
      i++;
      while (i < src.length && !/^\s*```/.test(src[i])) { buf.push(src[i]); i++; }
      out.push('<div class="md-code"><button class="md-copy" type="button" title="复制代码">' + MD_ICON_COPY + '</button><pre>' + buf.join('\n') + '</pre></div>');
      continue;
    }
    const li = line.match(/^\s*[-•]\s+(.*)$/);
    if (li) { flushText(); list = list || []; list.push('<li>' + mdInline(li[1]) + '</li>'); continue; }
    flushList();
    const h = line.match(/^\s*(#{1,2})\s+(.*)$/);
    if (h) { flushText(); out.push('<div class="md-h' + h[1].length + '">' + mdInline(h[2]) + '</div>'); continue; }
    html += (html ? '\n' : '') + mdInline(line);
  }
  flushList(); flushText();
  return out.join('');
}
/* 流式渲染:同一消息防抖 80ms 增量重渲染;now=true 立即渲染(整条落盘/收尾) */
function scheduleAgentRender(item, now) {
  if (item.renderTimer) { clearTimeout(item.renderTimer); item.renderTimer = null; }
  if (now) { item.textEl.innerHTML = renderMdLite(item.text); return; }
  item.renderTimer = setTimeout(() => { item.renderTimer = null; item.textEl.innerHTML = renderMdLite(item.text); }, 80);
}
/* Turn 收尾:结算本轮用户消息的图片占位——error 中断 → 失败态(点按重试),其余视为完成 */
function markUploadOutcome(sid) {
  const arr = state.msgs[sid] || [];
  for (let i = arr.length - 1; i >= 0; i--) {
    const m = arr[i];
    if (m.type !== 'user') continue;
    if (m.uploadPending && m.attachEl) {
      m.uploadPending = false;
      const sess = sessionById(sid);
      if (sess && sess.lastTurnStatus === 'interrupted' && sess.lastStopReason === 'error') setAttachFailed(m, true);
    }
    break;
  }
}
````

---

## 编辑 14 · JS · ensureAgentActions → Check 图标反馈 + 真分支(优化项 6)

参考行号:1502-1521。复制成功:图标变 Check(绿,idle)+ 800ms 回落(替代纯 toast 的静默感);「分支」按钮改为真实行为:复制当前消息文本 + toast。仅最后一条已完成消息显示操作行的既有逻辑不变。
验证:`grep -cF "copy.addEventListener('click', () => copyReply(item.text));" mobile-h5-demo.html` → **1**;`grep -cF "fork.addEventListener('click', () => toast('已从此消息创建分支(演示占位)'));" mobile-h5-demo.html` → **1**。

**old_string**

````
function ensureAgentActions(sessionId, item) {
  const prev = state.lastAgentRow[sessionId];
  if (prev && prev !== item && prev.actionsEl) { prev.actionsEl.remove(); prev.actionsEl = null; }
  if (!item.actionsEl) {
    const row = document.createElement('div');
    row.className = 'msg-actions';
    const copy = document.createElement('button');
    copy.className = 'act-btn'; copy.title = '复制';
    copy.innerHTML = svg('copy', 20);
    copy.addEventListener('click', () => copyReply(item.text));
    const fork = document.createElement('button');
    fork.className = 'act-btn'; fork.title = '从这里分支';
    fork.innerHTML = svg('branch', 20);
    fork.addEventListener('click', () => toast('已从此消息创建分支(演示占位)'));
    row.appendChild(copy); row.appendChild(fork);
    item.el.appendChild(row);
    item.actionsEl = row;
  }
  state.lastAgentRow[sessionId] = item;
}
````

**new_string**

````
function ensureAgentActions(sessionId, item) {
  const prev = state.lastAgentRow[sessionId];
  if (prev && prev !== item && prev.actionsEl) { prev.actionsEl.remove(); prev.actionsEl = null; }
  if (!item.actionsEl) {
    const row = document.createElement('div');
    row.className = 'msg-actions';
    const copy = document.createElement('button');
    copy.className = 'act-btn'; copy.title = '复制';
    copy.setAttribute('aria-label', '复制');
    copy.innerHTML = svg('copy', 20);
    let revertT = null;
    copy.addEventListener('click', () => {
      copyText(item.text, '已复制回复', () => {
        copy.innerHTML = MD_ICON_CHECK; // 复制成功:图标变 Check + 800ms 回落
        copy.classList.add('copied');
        copy.title = '已复制';
        clearTimeout(revertT);
        revertT = setTimeout(() => { copy.innerHTML = svg('copy', 20); copy.classList.remove('copied'); copy.title = '复制'; }, 800);
      });
    });
    const fork = document.createElement('button');
    fork.className = 'act-btn'; fork.title = '从这里分支';
    fork.setAttribute('aria-label', '从这里分支');
    fork.innerHTML = svg('branch', 20);
    fork.addEventListener('click', () => copyText(item.text, '已复制该消息,粘贴到新会话即可开启分支'));
    row.appendChild(copy); row.appendChild(fork);
    item.el.appendChild(row);
    item.actionsEl = row;
  }
  state.lastAgentRow[sessionId] = item;
}
````

---

## 编辑 15 · JS · sweepSession 收尾冲刷 + 上传结算挂载(优化项 1/5)

参考行号:1789-1792。中断收尾时立即冲刷代理消息的最终渲染(去光标),并触发图片占位的一次性结算。
验证:`grep -cF "if (st.agent && st.agent.textEl) st.agent.textEl.classList.remove('streaming');" mobile-h5-demo.html` → **1**;`grep -cF 'if (st.thought && !st.thought.done) setThoughtState(st.thought, false);' mobile-h5-demo.html` → **1**。

**old_string**

````
  const st = state.streams[sid] || {};
  if (st.agent && st.agent.textEl) st.agent.textEl.classList.remove('streaming');
  if (st.thought && !st.thought.done) setThoughtState(st.thought, false);
}
````

**new_string**

````
  const st = state.streams[sid] || {};
  if (st.agent && st.agent.textEl) { st.agent.textEl.classList.remove('streaming'); scheduleAgentRender(st.agent, true); }
  if (st.thought && !st.thought.done) setThoughtState(st.thought, false);
  markUploadOutcome(sid);
}
````

---

## 编辑 16 · JS · user_message 分支 → 上传挂起标记(优化项 5)

参考行号:1811-1819。Turn 运行中到达的带图消息标记 `uploadPending`,由收尾结算决定成败(见编辑 13/15)。
验证:`grep -cF "case 'user_message': {" mobile-h5-demo.html` → **1**。

**old_string**

````
    case 'user_message': {
      if (streams.user) { streams.user.bubble.classList.remove('sending'); streams.user = null; }
      const item = makeUserItem(ev.sessionId, ev.raw.content || []);
      item.messageId = ev.messageId;
      appendItem(ev.sessionId, item);
      ensureWorkingRow(ev.sessionId);
      scrollNeeded = true;
      break;
    }
````

**new_string**

````
    case 'user_message': {
      if (streams.user) { streams.user.bubble.classList.remove('sending'); streams.user = null; }
      const item = makeUserItem(ev.sessionId, ev.raw.content || []);
      item.messageId = ev.messageId;
      if (item.attachEl && state.turns[ev.sessionId]) item.uploadPending = true;
      appendItem(ev.sessionId, item);
      ensureWorkingRow(ev.sessionId);
      scrollNeeded = true;
      break;
    }
````

---

## 编辑 17 · JS · agent_message 分支 → markdown-lite 整条渲染(优化项 1)

参考行号:1835-1853。整条落盘:清挂起防抖、立即渲染、去光标。新路径改为「先入流、同 tick 同步渲染」,与原「先填文再入流」视觉等价(无空帧)。
验证:`grep -cF 'streams.agent.messageId === ev.messageId' mobile-h5-demo.html` → **1**;`grep -cF 'item.textEl.textContent = ev.text;' mobile-h5-demo.html` → **2**(两处均在本锚点块内,块整体唯一)。

**old_string**

````
    case 'agent_message': {
      let item;
      if (streams.agent && streams.agent.messageId === ev.messageId) {
        item = streams.agent;
        item.textEl.classList.remove('streaming');
        item.textEl.textContent = ev.text;
        item.text = ev.text;
        streams.agent = null;
      } else {
        item = makeAgentItem(ev.sessionId);
        item.messageId = ev.messageId;
        item.textEl.classList.remove('streaming');
        item.textEl.textContent = ev.text;
        item.text = ev.text;
        appendItem(ev.sessionId, item);
      }
      ensureAgentActions(ev.sessionId, item);
      if (sess.lastTurnStatus !== 'interrupted') sess.lastSummary = clip(ev.text, 60);
      scrollNeeded = true;
      break;
    }
````

**new_string**

````
    case 'agent_message': {
      let item;
      if (streams.agent && streams.agent.messageId === ev.messageId) {
        item = streams.agent;
        streams.agent = null;
      } else {
        item = makeAgentItem(ev.sessionId);
        item.messageId = ev.messageId;
        appendItem(ev.sessionId, item);
      }
      item.text = ev.text;
      item.textEl.classList.remove('streaming');
      scheduleAgentRender(item, true); // 整条落盘:立即渲染 markdown-lite 并去光标
      ensureAgentActions(ev.sessionId, item);
      if (sess.lastTurnStatus !== 'interrupted') sess.lastSummary = clip(ev.text, 60);
      scrollNeeded = true;
      break;
    }
````

---

## 编辑 18 · JS · agent_message_chunk 分支 → 80ms 防抖重渲染(优化项 1/2)

参考行号:1854-1863。chunk 只累计文本,渲染层防抖;光标由 `.md.streaming` CSS 伪元素承担,不额外 setTimeout 做 chunk 节奏(节奏由引擎负责)。
验证:`grep -cF 'streams.agent.textEl.insertBefore(document.createTextNode(ev.text), null);' mobile-h5-demo.html` → **1**。

**old_string**

````
    case 'agent_message_chunk': {
      if (!streams.agent || streams.agent.messageId !== ev.messageId) {
        const item = makeAgentItem(ev.sessionId);
        item.messageId = ev.messageId;
        streams.agent = appendItem(ev.sessionId, item);
      }
      streams.agent.textEl.insertBefore(document.createTextNode(ev.text), null);
      streams.agent.text += ev.text;
      scrollNeeded = true;
      break;
    }
````

**new_string**

````
    case 'agent_message_chunk': {
      if (!streams.agent || streams.agent.messageId !== ev.messageId) {
        const item = makeAgentItem(ev.sessionId);
        item.messageId = ev.messageId;
        streams.agent = appendItem(ev.sessionId, item);
      }
      streams.agent.text += ev.text;
      scheduleAgentRender(streams.agent, false); // 防抖 80ms 重渲染同一消息
      scrollNeeded = true;
      break;
    }
````

---

## 编辑 19 · JS · handleEvent 尾部滚动调用 → 粘底签名(优化项 3)

参考行号:2003。共享尾调用改走粘底判定 + smooth(尊重 reduced-motion)。该行是本辖区(滚动行为)的必要触点,所有会触发滚动的 kind(工具/计划/审批/notice/unknown 等分支)统一经此收口。
验证:`grep -cF "if (scrollNeeded && state.view === 'chat' && state.sessionId === ev.sessionId) scrollStream(false);" mobile-h5-demo.html` → **1**。

**old_string**

````
  if (scrollNeeded && state.view === 'chat' && state.sessionId === ev.sessionId) scrollStream(false);
````

**new_string**

````
  if (scrollNeeded && state.view === 'chat' && state.sessionId === ev.sessionId) scrollStream(false, true);
````

---

## 编辑 20 · CSS · `#chat-stream` 加 `contain: layout paint`(响应 06 号补丁跨区请求 R3)

参考行号:80。聊天流条目众多且频繁重渲染,布局/绘制围栏把重排重绘限制在流内,长会话流式时全页开销显著降低。已核对:`#chat-jump` 为 `#view-chat` 的子元素(不在 `#chat-stream` 内),sticky 不受围栏影响;流内绝对定位元素仅 `.md-copy`(位于 `.md-code` 内),不出界。
验证:`grep -cF '#chat-stream { padding: 10px 16px 16px; display: flex; flex-direction: column; gap: 12px; }' mobile-h5-demo.html` → **1**。

**old_string**

````
#chat-stream { padding: 10px 16px 16px; display: flex; flex-direction: column; gap: 12px; }
````

**new_string**

````
#chat-stream { padding: 10px 16px 16px; display: flex; flex-direction: column; gap: 12px; contain: layout paint; }
````

---

## 自查记录(grep 验证汇总)

以下命令均在 `design/` 目录对当前 `mobile-h5-demo.html` 执行,计数全部为 **1**:

| 编辑 | 验证片段(grep -cF) | 计数 |
|---|---|---|
| 01 | `.attach-block { margin-top: 8px; display: flex; align-items: center; gap: 8px;` | 1 |
| 01 | `.attach-block .ab-name { font-family: var(--mono); font-size: 11px;` | 1 |
| 02 | `.md.streaming::after { content: "▍";` | 1 |
| 03 | `@keyframes blink { 50% { opacity: 0; } }` | 1 |
| 04 | `.act-btn:active { background: var(--secondary); color: var(--fg); }` | 1 |
| 05 | `.sys-line .sl-dot { display: inline-block;` | 1 |
| 05 | `.sys-line.info .sl-dot { background: var(--muted); }` | 1 |
| 06 | `@keyframes shimmer { 0% { background-position: 120% 0; } 100% { background-position: -120% 0; } }` | 1 |
| 07 | `<div id="chat-stream"></div>` | 1 |
| 08 | `function scrollStream(force) {` | 1 |
| 09 | `function appendItem(sessionId, item) {` | 1 |
| 10 | `function rebuildStream(sessionId) {` | 1 |
| 11 | `function makeUserItem(sessionId, blocks) {` | 1 |
| 12 | `function makeAgentItem(sessionId) {` | 1 |
| 13 | `function copyReply(text) {` | 1 |
| 14 | `copy.addEventListener('click', () => copyReply(item.text));` | 1 |
| 14 | `fork.addEventListener('click', () => toast('已从此消息创建分支(演示占位)'));` | 1 |
| 15 | `if (st.agent && st.agent.textEl) st.agent.textEl.classList.remove('streaming');` | 1 |
| 15 | `if (st.thought && !st.thought.done) setThoughtState(st.thought, false);` | 1 |
| 16 | `case 'user_message': {` | 1 |
| 17 | `streams.agent.messageId === ev.messageId` | 1 |
| 17 | `item.textEl.textContent = ev.text;`(2 处,均含于编辑 17 唯一锚点块内) | 2→块唯一 |
| 18 | `streams.agent.textEl.insertBefore(document.createTextNode(ev.text), null);` | 1 |
| 19 | `if (scrollNeeded && state.view === 'chat' && state.sessionId === ev.sessionId) scrollStream(false);` | 1 |
| 20 | `#chat-stream { padding: 10px 16px 16px; display: flex; flex-direction: column; gap: 12px; }` | 1 |

新增标识符与文件现状无冲突(均验证计数 0):`renderMdLite`、`mdInline`、`scheduleAgentRender`、`copyText`、`chat-jump`、`load-earlier`、`distFromBottom`、`setAttachFailed`、`markUploadOutcome`、`MD_ICON_`、`sl-breathe`、`jump-in`。

### 应用模拟验证(node,内存中执行,未写任何文件)

用 node 读取本补丁与 demo 原文,按序在内存中应用全部编辑对并校验,结果:

```
提取编辑对: 20            ← 补丁可机读,数量与编号一致
应用编辑: 20/20,锚点计数全部 = 1  ← 每个 old_string 恰好出现一次并完成替换
JS 语法检查: OK            ← new Function 编译整个 <script> 体通过
第 1-6 节零改动: OK         ← 「工具函数→模拟引擎」区间逐字节相等(铁律)
第 7 节零改动: OK           ← 图标表区间逐字节相等(铁律)
工具/计划/审批 CSS 零改动: OK   ← 其他代理辖区未被波及
JS/CSS 花括号配平: OK
旧标记清除: OK(copyReply / agent textNode 注入 / ▍ 光标 / 占位分支 toast 等全部消失;
             streams.user.bubble.insertBefore 为用户回显纯文本,按设计保留)
新增关键标记存在: OK(#chat-jump / renderMdLite / mdInline(line) / markUploadOutcome /
                  aria-label / contain: layout paint 等)
渲染器功能测试: 14/14 PASS   ← stub DOM 中真实执行 renderMdLite:
  纯文本换行保留 / 空行保留 / HTML 转义优先(script 注入被转义)/ **粗体** /
  `行内码`(码内不再解析粗体链接)/ - 列表聚合 / # 与 ## 标题 /
  [https 链接](#7ab8ff + _blank) / javascript: 链接不渲染(防注入) /
  fence 代码块(#101010 + 复制钮 + 内容转义)/ 未闭合 fence(流式中途安全) /
  mock 回答格式零影响(· 行不误判为列表) / 混合场景
行数: 原 2460 → 补丁后 2653(净增 193 行,含 ~60 行 markdown-lite 渲染器)
```

验证过程中发现并已修复一处补丁内 bug:普通文本行累计时漏调 `mdInline`(粗体/行内码/链接在纯文本行不生效),已在编辑 13 的 new_string 中改为 `html += (html ? '\n' : '') + mdInline(line);`。设计性说明:块级元素(ul/md-h/md-code)与相邻文本之间不输出显式 `\n`,换行由块级盒模型天然承担,空段落间距由块 margin 提供,视觉等价。


---

## 跨区依赖请求与集成说明(交父代理裁决)

> 以下 1-2 为请求;3-6 为对其他补丁(patches/02-06)做过的只读冲突扫描结论,供集成排序参考。

1. **审批卡脱底可见性**(对「审批卡」代理或父代理):`handlePermissionRequest` 走共享 `appendItem`,现改为粘底滚动——若希望审批卡**无视脱底强制滚入视口**,请在该分支 `appendItem(...)` 之后补一行 `scrollStream(true, true);`(签名兼容,第二参可省)。04 号补丁的深链模拟(`simulateApprovalDeeplink`)自行滚动,不覆盖常规到达路径;其新增的等待审批横幅 + warning notice 已部分补偿注意力。本补丁未越区改动该分支。
2. **滚动签名兼容声明**:任何区域若需直接滚动聊天流,请使用新签名 `scrollStream(force, smooth)`;旧的 `scrollStream(true)` 单参调用仍兼容(立即滚到底,行为 auto)。
3. **与 05 号(view-chat HTML)的锚点顺序依赖**:05 的 E5 与本补丁编辑 07 锚定**同一个三行 `<main id="view-chat">` 块**(05 在块后插 `#edge-back`,本补丁在块内 `</main>` 前插 `#chat-jump`)。**先应用 05 的 E5,再应用本补丁编辑 07**,两者可无冲突依次落地(05 的 new 保持了原三行块完整,本补丁锚点仍唯一命中);反序则 05 的 E5 锚点失效,需人工合并(合并方向:按钮进 `</main>` 内、`#edge-back` 留块外)。
4. **与 02 号(sweepSession)无冲突**:02 的编辑 7 锚定工具循环内的 `INTERRUPTED` 徽章行(1781-1787),本补丁编辑 15 锚定其后的 `const st = state.streams[sid]…` 尾部(1789-1792),区间不重叠,任意顺序可应用。
5. **与 06 号(reduced-motion)语义兼容**:06 的 E6 将全局通杀改为 `.01ms + iteration-count:1` 并自带 shimmer 静态豁免(`.shimmer { … !important }`)。若 06 应用,本补丁编辑 06 的 shimmer 降级与其取值一致而被 `!important` 覆盖,冗余无害,父代理可择一保留;本补丁编辑 02 的 2px 光标在 06 的方案下停于可见端点,行为正确。
6. **已吸收 06 号跨区请求 R1/R3**:R1(`ensureAgentActions` 两按钮补 `aria-label`)已并入本补丁编辑 14;R3(`#chat-stream` 加 `contain: layout paint`)为本补丁编辑 20。R1 中 `makeToolItem` 的 aria-label 属 02 号辖区,仍需其处理。06 的 E3 给 `.act-btn` 全局加 `::after` 命中区与 `position: relative`,与本补丁的按钮 DOM/类名改动正交,无冲突。
7. **信息性说明**:`user_message_chunk`(用户回显流式)保持纯文本,不做 markdown(与 paradev 用户气泡一致,非遗漏);历史注入的 `historic` 消息不参与 `ensureAgentActions` 的"最后一条已完成消息"竞争,`resetDemo` 清空 `state.msgs` 后「载入更早」胶囊自动复位,无需改动第 14 节;`#view-chat` 须保持滚动容器(`overflow-y: auto`,现状由 `.view` 提供),若 05 号重构视图结构请保留,否则粘底悬浮钮降级为不可见(已做 null 防御,不报错)。
