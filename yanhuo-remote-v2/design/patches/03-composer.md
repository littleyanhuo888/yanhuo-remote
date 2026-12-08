# 补丁 03 · 底部输入区(composer)深度打磨

- **目标文件**: `design/mobile-h5-demo.html`(基线:LF 行尾、UTF-8、2460 行;本补丁所有 old_string 均按基线逐字节复制)
- **辖区**: CSS composer 段(176-215)、HTML 底栏(329-359)、JS §12 状态条/quick keys(2039-2098)、§15 输入栏交互(2332-2365)
- **铁律遵守**: §1-6(线格式/事件总线/mock 数据/模拟引擎)与 §7(图标表)零字节改动;引擎侧只调用已导出契约(`sendPrompt` / `abortTurn` / `writeSetMode` / `writeSetConfig` / `state` / `sessionById` / `hostById`);新图标(camera/album)按要求内联在自有代码中,未动 ICONS 表。
- **应用顺序**: 13 个编辑锚点互不重叠,任意顺序应用均可;参考行号为基线行号(部分编辑应用后行号会偏移,以内容匹配为准)。
- **特别声明**: 编辑 13 的锚点落在 §16(init)内部的 composer 绑定块(基线 2415-2445 行)。该块是 composer 控件(#composer-input / #btn-send / #q-attach / #attach-chip / #chip-mode / #chip-model / #chip-effort)的唯一事件绑定入口,功能上属底部输入区,且是本补丁多项优化(Enter composing 守卫、长按停止、选择 strip、图片气泡)的唯一实现位置,故纳入本补丁;详见文末"跨区依赖请求"第 4 条。

## 优化点 → 编辑对照

| # | 优化清单条目 | 编辑 |
|---|---|---|
| 1 | textarea 自增长(1→10 行,行高 22,过渡 120ms,超 10 行内滚;Enter 发送含 IME composing 守卫,Shift+Enter 换行) | 1、12(§16 收口)、13 |
| 2 | 会话草稿持久化(localStorage,DB_KEY 家族子键 + sessionId 后缀;切会话恢复、发送清除、重置演示一并清) | 9、11、12(+跨区请求 1) |
| 3 | quick keys 状态化(显示当前值 + 行内展开选择 strip,选中态白 14%,写走 commandId 通道) | 3(HTML)、7、12、13 |
| 4 | 图片 quick key 气泡菜单(拍照/相册/取消,自绘 popover + scrim 点击关闭,走既有占位流程) | 2(CSS)、6(HTML)、12 |
| 5 | 发送钮状态机(空=灰禁用;有内容=白底箭头;运行中=红底方块,长按 500ms 停止 + 缩放 0.96 + "松开以停止"细条) | 2、3、7、8、9、12 |
| 6 | 主机离线守卫(composer 整体 opacity .45 + pointer-events none,placeholder "主机离线中…",状态条 amber 点) | 2、5、9(+跨区请求 2、3) |
| 7 | 发送瞬时反馈(输入条 60ms scale 0.98 清空脉冲 + 草稿清除 + 非触摸设备重新聚焦) | 11 |
| 8 | 可及性(全按钮 aria-label;quick keys role=tablist/tab;strip tabpanel+radio;气泡 role=menu) | 3、4、7、9、10 |

---

## 编辑 1:CSS — textarea 自增长容量与过渡(1→10 行)

- 位置: 基线行 199
- 优化点: ① max-height 224→234(10 行 × 行高 22 + 上下 padding 14 = 恰好 10 行);② `overflow-y: auto` 超行内部滚动;③ `transition: height 120ms ease-out`(配合编辑 12 的 autoGrow 双拍手法,显式 px→px 才有过渡);④ `transform 60ms ease-out` 供发送脉冲(编辑 7/11)。`prefers-reduced-motion` 由全局规则(行 288)统一关闭过渡。
- 验证: `grep -cF '#composer-input { flex: 1 1 auto; min-height: 36px; max-height: 224px;' mobile-h5-demo.html` = **1**

**old_string**

```css
#composer-input { flex: 1 1 auto; min-height: 36px; max-height: 224px; border-radius: 11px; background: transparent; border: 0; outline: none; padding: 7px 12px; font-size: 15.5px; line-height: 22px; resize: none; }
```

**new_string**

```css
#composer-input { flex: 1 1 auto; min-height: 36px; max-height: 234px; border-radius: 11px; background: transparent; border: 0; outline: none; padding: 7px 12px; font-size: 15.5px; line-height: 22px; resize: none; overflow-y: auto; transition: height 120ms ease-out, transform 60ms ease-out; transform-origin: 50% 100%; }
```

---

## 编辑 2:CSS — 追加 composer 增强样式块

- 位置: 锚点为基线行 213(`#turn-chip.interrupted`),新块整体插入其后、Sheet 段之前(仍在辖区 CSS 段尾)
- 优化点: ① 主机离线守卫(`#bar-chat.host-off` 覆盖 quick-row/选择条/停止细条/composer,opacity .45 + pointer-events none;输入框自身 opacity 复位 1,避免与 `:disabled` 的 .5 叠加变全灰);② 快捷选择条 `.qstrip/.qopt`(max-height 0→38 展开,选中态白 14%);③ 长按停止细条 `#stop-hint` 与发送钮 `#btn-send` 的禁用/arming 缩放 0.96;④ 发送脉冲 `#composer-input.pulse`(scale 0.98);⑤ 状态条 amber 离线点 `#stat-offline/.off-dot`;⑥ 图片气泡 `#attach-scrim/.att-pop/.att-item`(卡片风格、发丝线分隔、140ms opacity/transform 入场,零新色彩零渐变)。z-index 45/46 刻意低于 Sheets 的 backdrop(50),不与第 13 节体系交叉。
- 验证: `grep -cF '#turn-chip.interrupted { color: var(--failed); }' mobile-h5-demo.html` = **1**

**old_string**

```css
#turn-chip.interrupted { color: var(--failed); }
```

**new_string**

```css
#turn-chip.interrupted { color: var(--failed); }

/* ── composer 深度打磨(补丁 03):离线守卫 / 快捷选择条 / 长按停止 / 图片气泡 ── */
#bar-chat.host-off #quick-row, #bar-chat.host-off #quick-strip, #bar-chat.host-off #stop-hint, #bar-chat.host-off #composer { opacity: 0.45; pointer-events: none; }
#bar-chat.host-off #composer-input { opacity: 1; }
.qstrip { display: flex; align-items: center; gap: 6px; max-height: 0; opacity: 0; overflow: hidden; transition: max-height 160ms ease-out, opacity 160ms ease-out; }
.qstrip.open { max-height: 38px; opacity: 1; overflow-x: auto; overflow-y: hidden; scrollbar-width: none; }
.qstrip::-webkit-scrollbar { display: none; }
.qstrip-label { flex: 0 0 auto; font-size: 11px; color: var(--faint); }
.qopt { flex: 0 0 auto; height: 30px; display: inline-flex; align-items: center; border-radius: 7px; padding: 0 12px; font-family: var(--mono); font-size: 12.5px; color: var(--muted); background: rgba(255, 255, 255, 0.06); }
.qopt:active { background: rgba(255, 255, 255, 0.16); }
.qopt.sel { background: rgba(255, 255, 255, 0.14); color: var(--fg); }
#stop-hint { max-height: 0; opacity: 0; overflow: hidden; text-align: center; font-size: 11px; font-weight: 500; color: var(--amber); transition: max-height 120ms ease-out, opacity 120ms ease-out; }
#stop-hint.show { max-height: 22px; opacity: 1; }
#btn-send { transition: transform 120ms ease-out; }
#btn-send:disabled { cursor: default; opacity: 0.7; }
#btn-send.arming { transform: scale(0.96); }
#composer-input.pulse { transform: scale(0.98); }
#stat-offline { display: inline-flex; align-items: center; color: var(--amber); }
.off-dot { display: inline-block; width: 6px; height: 6px; border-radius: 999px; background: var(--amber); margin-right: 5px; }
#attach-scrim { position: absolute; inset: 0; background: rgba(0, 0, 0, 0.35); z-index: 45; }
.att-pop { position: absolute; left: 12px; bottom: 84px; min-width: 148px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 4px; z-index: 46; box-shadow: 0 12px 34px rgba(0, 0, 0, 0.5); opacity: 0; transform: translateY(6px) scale(0.98); transform-origin: bottom left; transition: opacity 140ms ease-out, transform 140ms ease-out; }
.att-pop.shown { opacity: 1; transform: none; }
.att-item { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 42px; padding: 9px 12px; border-radius: 8px; text-align: left; font-size: 13.5px; color: var(--fg); }
.att-item:active { background: var(--secondary); }
.att-item .ic { color: var(--muted); }
.att-item.cancel { color: var(--muted); }
.att-item + .att-item { border-top: 1px solid var(--hairline); border-radius: 0; }
.att-item:first-child { border-radius: 8px 8px 0 0; }
.att-item:last-child { border-radius: 0 0 8px 8px; }
.att-item:only-child { border-radius: 8px; }
```

---

## 编辑 3:HTML — quick-row 语义化 + 插入选择条与停止细条

- 位置: 基线行 337-344(`#quick-row` 整块)
- 优化点: ① `role=tablist` + 三枚状态 chip 升为 `role=tab`(aria-selected/aria-controls,初始 aria-label 占位,由编辑 7 的 updateQuickChips 写实值);② `#q-attach` 补 `aria-label` + `aria-haspopup="menu"`;③ 块后新增 `#quick-strip`(role=tabpanel,快捷选择条容器)与 `#stop-hint`(role=status,长按"松开以停止"细条,默认 max-height 0 不可见)。
- 验证: `grep -cF '<div id="quick-row">' mobile-h5-demo.html` = **1**(整块含 chip-mode 等唯一 id,必然唯一)

**old_string**

```html
    <div id="quick-row">
      <span class="qatt hidden" id="q-attention"></span>
      <button class="qkey" id="chip-mode">模式 <b>—</b></button>
      <button class="qkey" id="chip-model">模型 <b>—</b></button>
      <button class="qkey" id="chip-effort">档位 <b>—</b></button>
      <button class="qkey" id="q-attach">IC_IMAGE 图片</button>
      <button class="qkey hidden" id="attach-chip"></button>
    </div>
```

**new_string**

```html
    <div id="quick-row" role="tablist" aria-label="会话快捷设置">
      <span class="qatt hidden" id="q-attention"></span>
      <button class="qkey" id="chip-mode" role="tab" aria-selected="false" aria-controls="quick-strip" aria-label="模式,当前未读取,点击展开切换">模式 <b>—</b></button>
      <button class="qkey" id="chip-model" role="tab" aria-selected="false" aria-controls="quick-strip" aria-label="模型,当前未读取,点击展开切换">模型 <b>—</b></button>
      <button class="qkey" id="chip-effort" role="tab" aria-selected="false" aria-controls="quick-strip" aria-label="推理档位,当前未读取,点击展开切换">档位 <b>—</b></button>
      <button class="qkey" id="q-attach" aria-label="插入图片" aria-haspopup="menu">IC_IMAGE 图片</button>
      <button class="qkey hidden" id="attach-chip" aria-label="移除图片附件"></button>
    </div>
    <div class="qstrip" id="quick-strip" role="tabpanel" aria-label="快捷选项"></div>
    <div id="stop-hint" role="status">松开以停止当前 Turn</div>
```

---

## 编辑 4:HTML — composer 行 aria 补全

- 位置: 基线行 346-348
- 优化点: `#btn-menu`、`#composer-input`、`#btn-send` 补 aria-label(`#btn-send` 的动态值由编辑 9 的 updateComposerState 持续刷新)。
- 验证: `grep -cF '<textarea id="composer-input" rows="1"' mobile-h5-demo.html` = **1**

**old_string**

```html
      <button class="cbtn" id="btn-menu" title="会话设置">IC_MENU</button>
      <textarea id="composer-input" rows="1" placeholder="发消息给代理…(Enter 发送)"></textarea>
      <button class="cbtn c-send" id="btn-send" title="发送">IC_UP</button>
```

**new_string**

```html
      <button class="cbtn" id="btn-menu" title="会话设置" aria-label="会话设置">IC_MENU</button>
      <textarea id="composer-input" rows="1" placeholder="发消息给代理…(Enter 发送)" aria-label="消息输入框,Enter 发送,Shift+Enter 换行"></textarea>
      <button class="cbtn c-send" id="btn-send" title="发送" aria-label="发送消息">IC_UP</button>
```

---

## 编辑 5:HTML — 状态条离线 amber 点

- 位置: 基线行 355(`#status-strip` 内末项后追加)
- 优化点: 新增 `#stat-offline`(`.hidden` 默认隐藏;amber 圆点 + "主机离线中"),由编辑 9 的 updateComposerState 按当前会话主机在线态切换。状态条保持全透明度(不被 host-off 守卫变暗),离线信号始终可见。
- 验证: `grep -cF '<span id="stat-time">0s</span>' mobile-h5-demo.html` = **1**

**old_string**

```html
      <span id="stat-time">0s</span>
```

**new_string**

```html
      <span id="stat-time">0s</span>
      <span id="stat-offline" class="hidden"><span class="off-dot"></span>主机离线中</span>
```

---

## 编辑 6:HTML — 图片气泡菜单与 scrim(插入新块,不改 Sheets)

- 位置: 锚点为基线行 359-360(bar-chat 闭合之后的遮罩注释 + backdrop 行),新块插在两者之前,即 `#phone` 内、底栏之后的兄弟节点
- 优化点: 按任务书"在你的 composer HTML 内自绘 popover 气泡式菜单"——`#attach-scrim`(全屏半透明,点击关闭)与 `#attach-pop`(role=menu,内容由编辑 12 的 buildAttachMenu 动态生成:拍照/相册/取消)。不经第 13 节 Sheets 体系(openSheet/closeSheets/backdrop 一概不碰)。
- 验证: `grep -cF '遮罩 + Sheets' mobile-h5-demo.html` = **1**

**old_string**

```html
  <!-- ─────────── 遮罩 + Sheets ─────────── -->
  <div id="backdrop"></div>
```

**new_string**

```html
  <!-- composer 图片来源气泡菜单(补丁 03:自带 scrim,不经 Sheets 体系) -->
  <div class="hidden" id="attach-scrim"></div>
  <div class="att-pop hidden" id="attach-pop" role="menu" aria-label="选择图片来源"></div>

  <!-- ─────────── 遮罩 + Sheets ─────────── -->
  <div id="backdrop"></div>
```

---

## 编辑 7:JS §12 — updateQuickChips 状态化 + aria 写实值

- 位置: 基线行 2068-2074
- 优化点: 三枚 chip 继续显示当前值(读引擎 state:currentModeId / configOptions),同时把 `aria-label` 写成"当前 值,点击展开切换"的完整语义;新增调用 `syncQuickStripSel(sess)`——引擎回执(`current_mode_update` / `config_option_update` 到达 §11 后回调本函数)时,若选择条正开着,同步其选中态。选中态的地面真值永远来自引擎,UI 只做镜像。
- 验证: `grep -cF 'function updateQuickChips(sess) {' mobile-h5-demo.html` = **1**

**old_string**

```js
function updateQuickChips(sess) {
  if (!sess) return;
  const mode = MODES.find(m => m.id === sess.currentModeId) || { name: sess.currentModeId };
  $('#chip-mode').innerHTML = '模式 <b>' + esc(mode.name) + '</b>';
  $('#chip-model').innerHTML = '模型 <b>' + esc(cfgValue(sess, 'model')) + '</b>';
  $('#chip-effort').innerHTML = '档位 <b>' + esc(cfgValue(sess, 'effort')) + '</b>';
}
```

**new_string**

```js
function updateQuickChips(sess) {
  if (!sess) return;
  const mode = MODES.find(m => m.id === sess.currentModeId) || { name: sess.currentModeId };
  const model = cfgValue(sess, 'model');
  const effort = cfgValue(sess, 'effort');
  $('#chip-mode').innerHTML = '模式 <b>' + esc(mode.name) + '</b>';
  $('#chip-model').innerHTML = '模型 <b>' + esc(model) + '</b>';
  $('#chip-effort').innerHTML = '档位 <b>' + esc(effort) + '</b>';
  $('#chip-mode').setAttribute('aria-label', '模式,当前 ' + mode.name + ',点击展开切换');
  $('#chip-model').setAttribute('aria-label', '模型,当前 ' + model + ',点击展开切换');
  $('#chip-effort').setAttribute('aria-label', '推理档位,当前 ' + effort + ',点击展开切换');
  syncQuickStripSel(sess);
}
```

---

## 编辑 8:JS §12 — updateSendLook 发送钮状态机

- 位置: 基线行 2075-2078
- 优化点: 空输入且非运行态时 `#btn-send` 置 `disabled`(视觉沿用 `.c-send` 灰底 + 编辑 2 的 `:disabled` 0.7 透明度);有内容=has-content 白底;运行中绝不 disabled(长按停止通道必须可达),且运行中不挂 has-content(避免白底样式与红底 stop 竞争)。
- 验证: `grep -cF 'function updateSendLook() {' mobile-h5-demo.html` = **1**

**old_string**

```js
function updateSendLook() {
  const input = $('#composer-input');
  $('#btn-send').classList.toggle('has-content', !!(input.value.trim() || state.attach));
}
```

**new_string**

```js
function updateSendLook() {
  const input = $('#composer-input');
  const running = !!(state.sessionId && state.turns[state.sessionId]);
  const has = !!(input.value.trim() || state.attach);
  const send = $('#btn-send');
  send.classList.toggle('has-content', has && !running);
  send.disabled = !running && !has;
}
```

---

## 编辑 9:JS §12 — updateComposerState 重写(草稿恢复 + 离线守卫 + 长按停止文案)

- 位置: 基线行 2079-2097
- 优化点: 本函数是 composer 状态的唯一漏斗(openChat / beginTurn / finalizeTurn 都会回调,签名不变,不影响 §6/§8 调用方):
  ① **会话切换钩子**——检测 `draftSid` 变化,先把输入框现值落回旧会话草稿,再恢复新会话草稿(草稿 API 在编辑 12 定义);
  ② **主机离线守卫**——非运行态时给 `#bar-chat` 挂 `host-off`(CSS 降透明 + 断指针),placeholder 变"主机离线中…",输入框 disabled、composer aria-disabled;运行态不守卫(长按停止必须可用);`#stat-offline` amber 点随在线态切换;
  ③ 运行态 placeholder 改为"长按发送键停止"以引导新交互,并发送钮 aria-label 同步;
  ④ 两个分支统一走 `updateSendLook()` + `autoGrow(input)`(草稿恢复/清空后高度立即正确)。
- 验证: `grep -cF 'function updateComposerState(sess) {' mobile-h5-demo.html` = **1**

**old_string**

```js
function updateComposerState(sess) {
  const input = $('#composer-input');
  const send = $('#btn-send');
  const turn = sess && state.turns[sess.id];
  if (turn) {
    input.disabled = true;
    input.placeholder = 'Turn 运行中…(可停止)';
    send.className = 'cbtn c-send stop';
    send.innerHTML = svg('stop', 16);
    send.title = '停止(session/cancel)';
  } else {
    input.disabled = false;
    input.placeholder = '发消息给代理…(Enter 发送)';
    send.className = 'cbtn c-send';
    send.innerHTML = svg('up', 18);
    send.title = '发送';
    updateSendLook();
  }
}
```

**new_string**

```js
function updateComposerState(sess) {
  const input = $('#composer-input');
  const send = $('#btn-send');
  const turn = sess && state.turns[sess.id];
  // 会话切换:旧草稿落盘 → 新会话草稿恢复(补丁 03)
  if (sess && draftSid !== sess.id) {
    if (draftSid && input.value) saveDraft(draftSid, input.value);
    draftSid = sess.id;
    input.value = loadDraft(sess.id);
  }
  const host = sess ? hostById(sess.hostId) : null;
  const offline = !!(sess && host && !host.online);
  $('#bar-chat').classList.toggle('host-off', offline && !turn);
  $('#stat-offline').classList.toggle('hidden', !offline);
  $('#composer').setAttribute('aria-disabled', (offline && !turn) ? 'true' : 'false');
  if (turn) {
    input.disabled = true;
    input.placeholder = 'Turn 运行中…(长按发送键停止)';
    send.className = 'cbtn c-send stop';
    send.innerHTML = svg('stop', 16);
    send.title = '停止(session/cancel)';
    send.setAttribute('aria-label', '停止运行:长按半秒后松开');
    closeQuickStrip();
  } else {
    input.disabled = !!offline;
    input.placeholder = offline ? '主机离线中…' : '发消息给代理…(Enter 发送)';
    send.className = 'cbtn c-send';
    send.innerHTML = svg('up', 18);
    send.title = '发送';
    send.setAttribute('aria-label', '发送消息');
  }
  updateSendLook();
  autoGrow(input);
}
```

---

## 编辑 10:JS §15 — setAttach 附件 chip aria

- 位置: 基线行 2337-2344(if/else 块)
- 优化点: `#attach-chip`(移除附件按钮)带附件名时写 `aria-label="移除图片附件:xxx"`,清除时移除。
- 验证: `grep -cF "chip.innerHTML = svg('image', 13)" mobile-h5-demo.html` = **1**

**old_string**

```js
  if (attach) {
    chip.innerHTML = svg('image', 13) + '<b> ' + esc(attach.name) + '</b> ' + svg('x', 12);
    chip.classList.remove('hidden');
    q.classList.add('on');
  } else {
    chip.classList.add('hidden');
    q.classList.remove('on');
  }
```

**new_string**

```js
  if (attach) {
    chip.innerHTML = svg('image', 13) + '<b> ' + esc(attach.name) + '</b> ' + svg('x', 12);
    chip.setAttribute('aria-label', '移除图片附件:' + attach.name);
    chip.classList.remove('hidden');
    q.classList.add('on');
  } else {
    chip.classList.add('hidden');
    chip.removeAttribute('aria-label');
    q.classList.remove('on');
  }
```

---

## 编辑 11:JS §15 — composerSend 发送路径(清草稿 + 脉冲 + 聚焦)

- 位置: 基线行 2347-2361
- 优化点: ① 移除旧的"点击即取消 Turn"分支——停止从此只走长按通道(编辑 12 bindSendButton),避免误触;② 发送时:取消挂起的草稿防抖 → `saveDraft(sid, '')` 清草稿 → 清空输入并 autoGrow 收缩;③ `pulse` 类触发 60ms scale 0.98 清空脉冲(编辑 2 CSS);④ 仅非 coarse 指针(桌面)设备重新聚焦输入框,移动端不强制唤起软键盘;⑤ user_message 回显仍由引擎 sendPrompt 负责本层不重复。
- 验证: `grep -cF 'function composerSend() {' mobile-h5-demo.html` = **1**

**old_string**

```js
function composerSend() {
  const sess = sessionById(state.sessionId);
  if (!sess) { toast('请先进入一个会话'); return; }
  if (state.turns[sess.id]) { abortTurn(sess.id, 'cancelled'); return; }
  const host = hostById(sess.hostId);
  if (!host || !host.online) { toast('主机离线,无法下发指令'); return; }
  const input = $('#composer-input');
  const text = input.value.trim();
  if (!text && !state.attach) { toast('输入为空'); return; }
  const attach = state.attach;
  setAttach(null);
  input.value = '';
  autoGrow(input);
  sendPrompt(sess, text || '(图片)', attach);
}
```

**new_string**

```js
function composerSend() {
  const sess = sessionById(state.sessionId);
  if (!sess) { toast('请先进入一个会话'); return; }
  if (state.turns[sess.id]) return; // 停止只走长按通道(bindSendButton),点击不再直接取消
  const host = hostById(sess.hostId);
  if (!host || !host.online) { toast('主机离线,无法下发指令'); return; }
  const input = $('#composer-input');
  const text = input.value.trim();
  if (!text && !state.attach) { toast('输入为空'); return; }
  const attach = state.attach;
  setAttach(null);
  clearTimeout(draftTimer); draftTimer = null;
  saveDraft(sess.id, ''); // 发送即清草稿
  input.value = '';
  autoGrow(input);
  input.classList.add('pulse'); // 发送瞬时反馈:输入条 60ms 微缩
  setTimeout(() => input.classList.remove('pulse'), 80);
  if (!(window.matchMedia && matchMedia('(pointer: coarse)').matches)) input.focus(); // 仅非触摸设备重新聚焦
  sendPrompt(sess, text || '(图片)', attach);
}
```

---

## 编辑 12:JS §15 — autoGrow 重写 + 追加 composer 增强实现块

- 位置: 锚点为基线行 2362-2365(autoGrow 函数,§15 末尾),新实现块整体接在其后、§16 注释之前
- 优化点: 
  **autoGrow**: 双拍手法实现 120ms 高度过渡——先冻结当前渲染高为显式 px,再 rAF 设目标高(1→10 行,TA_MAX=234,超出内部滚动);bar 不可见时(offsetParent 为 null)直接跳过,防量出 0 高。
  **新块**(全部为本补丁自有代码,只调用引擎契约):
  ① **会话草稿**:`DRAFT_PREFIX = DB_KEY + '.draft.'` + sessionId 后缀的 localStorage 子键;输入防抖 350ms + blur/pagehide 即时落盘;`resetComposerDrafts()` 供重置演示调用(跨区请求 1);
  ② **快捷选择条**:toggleQuickStrip/open/close/syncQuickStripSel——读引擎 state 生成选项,写走 `writeSetMode` / `writeSetConfig`(既有 commandId 幂等通道),选中后收回并把焦点还回 chip;`role=radio` 语义;
  ③ **图片气泡**:openAttachMenu/closeAttachMenu/buildAttachMenu——锚定 `#q-attach` 上方(左缘对齐并钳位防溢出),拍照/相册走既有 setAttach 占位流程,取消/scrim 点击关闭;camera/album 为内联 SVG(不动 §7 图标表);
  ④ **发送钮状态机**:bindSendButton——运行态按下 500ms 进入 armed(缩放 0.96 + `#stop-hint` 细条 + 可选振动),armed 态松开才 `abortTurn(sid,'cancelled')`(turns.cancel 等价 mock);提前松开/滑出/pointercancel 一律解除;未 armed 的运行态轻点给"长按"提示 toast;键盘 click(`e.detail=== 0`)保留直接停止的可及性;
  ⑤ **initComposerUX**:composer 全部事件收口(input 自增长/composing 草稿守卫/Enter+IME 守卫/Escape 关闭/气泡与 strip 绑定),由编辑 13 从 init() 调用一次。
- 验证: `grep -cF 'function autoGrow(el) {' mobile-h5-demo.html` = **1**;新标识符(`TA_MAX` / `DRAFT_PREFIX` / `initComposerUX` / `quick-strip` / `stat-offline`)在基线文件中均为 0(已 grep 确认),无重名风险。

**old_string**

```js
function autoGrow(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(224, el.scrollHeight) + 'px';
}
```

**new_string**

```js
const TA_MAX = 234; // 10 行 × 行高 22 + 上下 padding 14,超出内部滚动
function autoGrow(el) {
  if (!el.offsetParent) return; // 底栏不可见时跳过,避免量出 0 高
  const prev = el.offsetHeight;
  el.style.height = 'auto';
  const target = Math.min(TA_MAX, Math.max(36, el.scrollHeight));
  el.style.height = prev + 'px'; // 先冻结当前高度为显式 px,过渡才有起点
  if (Math.abs(target - prev) < 0.5) { el.style.height = target + 'px'; return; }
  requestAnimationFrame(() => { el.style.height = target + 'px'; }); // 120ms 过渡到目标
}

/* ── 补丁 03 新增:会话草稿 / 快捷选择条 / 图片气泡 / 长按停止 / composer 事件收口 ── */

/* 会话草稿:每会话一个 key(DB_KEY 家族子键 + sessionId 后缀),切会话恢复、发送后清除 */
const DRAFT_PREFIX = DB_KEY + '.draft.';
let draftSid = null;     // 输入框当前内容所属会话
let draftTimer = null;   // 草稿防抖句柄
function draftKey(sid) { return DRAFT_PREFIX + sid; }
function saveDraft(sid, text) {
  try { if (text) localStorage.setItem(draftKey(sid), text); else localStorage.removeItem(draftKey(sid)); } catch (e) { /* 隐私模式忽略 */ }
}
function loadDraft(sid) {
  try { return localStorage.getItem(draftKey(sid)) || ''; } catch (e) { return ''; }
}
function queueDraftSave() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(flushDraft, 350);
}
function flushDraft() {
  clearTimeout(draftTimer); draftTimer = null;
  if (!draftSid) return;
  saveDraft(draftSid, $('#composer-input').value);
}
function resetComposerDrafts() { // 供重置演示调用(见本补丁"跨区依赖请求"第 1 条)
  try {
    const kill = [];
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.indexOf(DRAFT_PREFIX) === 0) kill.push(k); }
    for (const k of kill) localStorage.removeItem(k);
  } catch (e) { /* 忽略 */ }
  draftSid = null;
  clearTimeout(draftTimer); draftTimer = null;
  const input = $('#composer-input');
  input.value = '';
  autoGrow(input);
  closeAttachMenu();
  closeQuickStrip();
}

/* 快捷选择条:模式/模型/档位——读引擎 state,写走 writeSetMode/writeSetConfig(commandId 通道) */
let stripOpen = null; // 'mode' | 'model' | 'effort' | null
function stripItems(which, sess) {
  if (which === 'mode') return MODES.map(m => ({ id: m.id, text: m.name, on: m.id === sess.currentModeId }));
  const o = (sess.configOptions || []).find(c => c.id === which);
  if (!o) return [];
  return (o.values || []).map(v => ({ id: v, text: v, on: v === o.value }));
}
function toggleQuickStrip(which) {
  if (stripOpen === which) { closeQuickStrip(); return; }
  const sess = sessionById(state.sessionId);
  if (!sess || !stripItems(which, sess).length) return;
  const strip = $('#quick-strip');
  strip.innerHTML = '';
  const label = document.createElement('span');
  label.className = 'qstrip-label';
  label.textContent = which === 'mode' ? '模式' : which === 'model' ? '模型' : '档位';
  strip.appendChild(label);
  for (const it of stripItems(which, sess)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'qopt' + (it.on ? ' sel' : '');
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', it.on ? 'true' : 'false');
    b.textContent = it.text;
    b.addEventListener('click', () => {
      if (which === 'mode') writeSetMode(sess, it.id);
      else writeSetConfig(sess, which, it.id);
      closeQuickStrip();
      $('#chip-' + which).focus();
    });
    strip.appendChild(b);
  }
  strip.setAttribute('aria-label', '选择' + label.textContent);
  strip.classList.add('open');
  stripOpen = which;
  for (const w of ['mode', 'model', 'effort']) {
    const c = $('#chip-' + w);
    c.classList.toggle('on', w === which);
    c.setAttribute('aria-selected', w === which ? 'true' : 'false');
  }
}
function closeQuickStrip() {
  $('#quick-strip').classList.remove('open');
  for (const w of ['mode', 'model', 'effort']) {
    const c = $('#chip-' + w);
    c.classList.remove('on');
    c.setAttribute('aria-selected', 'false');
  }
  stripOpen = null;
}
function syncQuickStripSel(sess) { // 引擎回执(current_mode_update / config_option_update)到达时同步选中态
  if (!stripOpen) return;
  const cur = stripItems(stripOpen, sess);
  $$('#quick-strip .qopt').forEach((el, i) => {
    const on = !!(cur[i] && cur[i].on);
    el.classList.toggle('sel', on);
    el.setAttribute('aria-checked', on ? 'true' : 'false');
  });
}

/* 图片 quick key 气泡菜单:拍照 / 相册 / 取消(新图标内联 SVG,不动第 7 节图标表) */
const ICO_CAMERA = '<svg class="ic" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>';
const ICO_ALBUM = '<svg class="ic" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3h11a2 2 0 0 1 2 2v11"/><rect x="3" y="6" width="16" height="15" rx="2"/><circle cx="8.5" cy="11.5" r="1.5"/><path d="m19 16-3.4-3.4a2 2 0 0 0-2.8 0L6 19"/></svg>';
let popTimer = null;
function openAttachMenu() {
  const pop = $('#attach-pop');
  const bar = $('#bar-chat');
  const ar = $('#q-attach').getBoundingClientRect();
  const pr = $('#phone').getBoundingClientRect();
  clearTimeout(popTimer);
  pop.classList.remove('hidden');
  const pw = pop.offsetWidth; // 先可见再量宽,钳位防溢出右缘
  pop.style.left = Math.max(8, Math.min(Math.round(ar.left - pr.left), Math.round(pr.width) - pw - 8)) + 'px';
  pop.style.bottom = bar.offsetHeight + 6 + 'px'; // 悬浮于底栏上缘(safe-area 已含在 offsetHeight)
  requestAnimationFrame(() => pop.classList.add('shown'));
  $('#attach-scrim').classList.remove('hidden');
  $('#q-attach').setAttribute('aria-expanded', 'true');
}
function closeAttachMenu() {
  const pop = $('#attach-pop');
  if (pop.classList.contains('hidden')) return;
  pop.classList.remove('shown');
  $('#attach-scrim').classList.add('hidden');
  $('#q-attach').removeAttribute('aria-expanded');
  clearTimeout(popTimer);
  popTimer = setTimeout(() => pop.classList.add('hidden'), 150); // 等退场过渡结束再收起
}
function buildAttachMenu() {
  const pop = $('#attach-pop');
  const mkItem = (icon, text, fn, extra) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'att-item' + (extra || '');
    b.setAttribute('role', 'menuitem');
    b.innerHTML = icon + '<span></span>';
    b.lastChild.textContent = text;
    b.addEventListener('click', () => { fn(); closeAttachMenu(); });
    pop.appendChild(b);
  };
  mkItem(ICO_CAMERA, '拍照', () => {
    const t = new Date();
    setAttach({ name: 'IMG_' + String(t.getHours()).padStart(2, '0') + String(t.getMinutes()).padStart(2, '0') + randInt(10, 99) + '.jpg', dims: '4080×3060', size: '2.1 MB' });
    toast('已插入拍照图片占位(真实 M1 走 attachment 上传通道)');
  });
  mkItem(ICO_ALBUM, '相册', () => {
    const t = new Date();
    setAttach({ name: '相册-' + String(t.getHours()) + String(t.getMinutes()).padStart(2, '0') + '.png', dims: '1024×768', size: '214 KB' });
    toast('已插入相册图片占位(真实 M1 走 attachment 上传通道)');
  });
  mkItem(svg('x', 15), '取消', () => {}, ' cancel');
  $('#attach-scrim').addEventListener('click', closeAttachMenu);
}

/* 发送钮状态机:空=灰禁用(见 updateSendLook);有内容=白底箭头;运行中=红底方块,长按 500ms 才停止 */
function bindSendButton() {
  const send = $('#btn-send');
  const hint = $('#stop-hint');
  let holdTimer = null;
  let armed = false;
  let suppressClick = false;
  const running = () => !!(state.sessionId && state.turns[state.sessionId]);
  const disarm = () => {
    clearTimeout(holdTimer); holdTimer = null;
    if (armed) { armed = false; send.classList.remove('arming'); hint.classList.remove('show'); }
  };
  send.addEventListener('pointerdown', () => {
    if (!running()) return;
    armed = false;
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => { // 按满 500ms 进入待触发态:缩放 0.96 + "松开以停止"细条
      armed = true;
      send.classList.add('arming');
      hint.classList.add('show');
      if (navigator.vibrate) { try { navigator.vibrate(8); } catch (e) { /* 忽略 */ } }
    }, 500);
  });
  send.addEventListener('pointerup', () => {
    if (!holdTimer) return;
    const wasArmed = armed;
    disarm();
    if (wasArmed) { suppressClick = true; abortTurn(state.sessionId, 'cancelled'); } // session/cancel 等价 mock
  });
  send.addEventListener('pointercancel', disarm);
  send.addEventListener('pointerleave', disarm); // 滑出视为放弃
  send.addEventListener('click', (e) => {
    if (suppressClick) { suppressClick = false; return; }
    if (running()) {
      if (e.detail === 0) abortTurn(state.sessionId, 'cancelled'); // 键盘可达性:键盘 click 免长按直接停
      else toast('长按发送键半秒后松开即可停止');
      return;
    }
    composerSend();
  });
}

/* composer 事件收口:替代第 16 节原绑定块(自增长 / composing 守卫 / 草稿 / 选择条 / 气泡 / 长按停止) */
function initComposerUX() {
  const input = $('#composer-input');
  input.addEventListener('input', (e) => {
    autoGrow(input);
    updateSendLook();
    if (!e.isComposing) queueDraftSave(); // 中文输入法组词期不落草稿
  });
  input.addEventListener('blur', flushDraft);
  input.addEventListener('keydown', (e) => {
    // isComposing / keyCode 229:IME 选词的 Enter 不发送;Shift+Enter 原生换行
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); composerSend(); }
  });
  document.addEventListener('pagehide', flushDraft); // 移动端直接杀页也能保住草稿
  bindSendButton();
  buildAttachMenu();
  $('#q-attach').addEventListener('click', openAttachMenu);
  $('#attach-chip').addEventListener('click', () => setAttach(null));
  $('#chip-mode').addEventListener('click', () => toggleQuickStrip('mode'));
  $('#chip-model').addEventListener('click', () => toggleQuickStrip('model'));
  $('#chip-effort').addEventListener('click', () => toggleQuickStrip('effort'));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeAttachMenu(); closeQuickStrip(); } });
}
```

---

## 编辑 13:JS §16 — composer 绑定块收口为 initComposerUX()

- 位置: 基线行 2415-2445(init() 内 `// composer` 注释至 `// quick keys` 块尾;紧随其后的空行与 `// 演示控制抽屉` 不在锚点内)
- 优化点: 原 32 行绑定逻辑(input 监听、Enter 直发无 composing 守卫、点击即取消、chip 轮换、图片占位直插)整体替换为对 `initComposerUX()`(编辑 12)的一次调用。新实现完全覆盖原有能力并升级:Enter 发送 + IME 守卫、Shift+Enter 换行、草稿、选择 strip(替代盲轮换)、图片气泡(替代直插)、长按停止(替代点击即停)。块内声明的 `const input` 局部变量仅本块使用,移除无副作用;init() 其余部分(sheet/新会话/演示抽屉绑定)不受影响。
- ⚠️ 行号落点在 §16,功能属底部输入区——已与 02/05 号补丁交叉核对,无同锚点编辑;仍请父代理按"跨区依赖请求"第 4 条仲裁确认。
- 验证: `grep -cF '  // composer' mobile-h5-demo.html` = **1**;`grep -cF '// quick keys:模式 / 模型 / 档位 一键轮换(高频动作③)' mobile-h5-demo.html` = **1**

**old_string**

```js
  // composer
  const input = $('#composer-input');
  input.addEventListener('input', () => { autoGrow(input); updateSendLook(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); composerSend(); }
  });
  $('#btn-send').addEventListener('click', composerSend);
  $('#q-attach').addEventListener('click', () => {
    if (state.attach) { setAttach(null); return; }
    const d = new Date();
    setAttach({ name: '截图-' + d.getHours() + String(d.getMinutes()).padStart(2, '0') + '.png', dims: '1024×768', size: '214 KB' });
    toast('已插入图片占位(真实 M1 走 attachment 上传通道)');
  });
  $('#attach-chip').addEventListener('click', () => setAttach(null));

  // quick keys:模式 / 模型 / 档位 一键轮换(高频动作③)
  $('#chip-mode').addEventListener('click', () => {
    const sess = sessionById(state.sessionId); if (!sess) return;
    const idx = MODES.findIndex(m => m.id === sess.currentModeId);
    writeSetMode(sess, MODES[(idx + 1) % MODES.length].id);
  });
  $('#chip-model').addEventListener('click', () => {
    const sess = sessionById(state.sessionId); if (!sess) return;
    const o = sess.configOptions.find(c => c.id === 'model'); if (!o) return;
    writeSetConfig(sess, 'model', o.values[(o.values.indexOf(o.value) + 1) % o.values.length]);
  });
  $('#chip-effort').addEventListener('click', () => {
    const sess = sessionById(state.sessionId); if (!sess) return;
    const o = sess.configOptions.find(c => c.id === 'effort'); if (!o) return;
    writeSetConfig(sess, 'effort', o.values[(o.values.indexOf(o.value) + 1) % o.values.length]);
  });
```

**new_string**

```js
  // composer 交互已全部收口到第 15 节 initComposerUX()(补丁 03:自增长 / Enter+composing 守卫 /
  // 会话草稿 / 快捷选择条 / 图片气泡菜单 / 长按停止)
  initComposerUX();
```

---

## 自查结果

### 锚点唯一性(grep -cF,基线文件)

| 编辑 | 验证片段 | 计数 |
|---|---|---|
| 1 | `#composer-input { flex: 1 1 auto; min-height: 36px; max-height: 224px;` | 1 ✓ |
| 2 | `#turn-chip.interrupted { color: var(--failed); }` | 1 ✓ |
| 3 | `<div id="quick-row">` | 1 ✓ |
| 4 | `<textarea id="composer-input" rows="1"` | 1 ✓ |
| 5 | `<span id="stat-time">0s</span>` | 1 ✓ |
| 6 | `遮罩 + Sheets` | 1 ✓ |
| 7 | `function updateQuickChips(sess) {` | 1 ✓ |
| 8 | `function updateSendLook() {` | 1 ✓ |
| 9 | `function updateComposerState(sess) {` | 1 ✓ |
| 10 | `chip.innerHTML = svg('image', 13)` | 1 ✓ |
| 11 | `function composerSend() {` | 1 ✓ |
| 12 | `function autoGrow(el) {` | 1 ✓ |
| 13 | `  // composer` / `// quick keys:模式 / 模型 / 档位 一键轮换(高频动作③)` | 1 / 1 ✓ |

多行 old_string 的字节级核对(基线行区间 ↔ old_string 逐行 diff)13/13 全部通过。

### 端到端模拟验证(在内存中模拟父代理应用本补丁,未写任何文件)

- 按补丁顺序应用全部 13 个编辑:**每个锚点在应用序列中恰好匹配 1 次**(13/13);
- 应用后的完整 `<script>`(基线 §1-16 + 本补丁全部 JS)经 Node `vm.Script` 编译:**语法 OK**;
- 应用后所有涉及 id(`quick-strip` / `stop-hint` / `attach-pop` / `attach-scrim` / `stat-offline` / `composer-input` / `btn-send` / `q-attach` / `attach-chip` / `chip-mode` / `chip-model` / `chip-effort` / `turn-chip`)均唯一 ×1;
- `IC_*` 占位符应用前后零净变化(18 个原样保留,未新增任何占位符——新图标全部为内联 SVG);
- 应用后总行数 2460 → 2725(净 +265)。

### 兼容性与回归自查

- **契约零破坏**: `updateComposerState` / `updateQuickChips` / `updateSendLook` / `composerSend` / `autoGrow` / `setAttach` 签名不变;§6 引擎(beginTurn/finalizeTurn)、§8(openChat)、§11(事件映射)、§14(resetDemo)对它们的调用不受影响。新代码只调用 `sendPrompt` / `abortTurn` / `writeSetMode` / `writeSetConfig` / `sessionById` / `hostById` / `setAttach` / `toast` / `svg` / `esc` / `randInt` / `$` / `$$` / `MODES` / `DB_KEY` 等既有导出。
- **与 Sheets(§13)零交叉**: 图片气泡自带 scrim(z-index 45,低于 backdrop 的 50),不经 openSheet/closeSheets/backdrop。
- **resetDemo 兼容**: 其现有调用链 `setAttach(null)` → `updateSendLook()` 在新代码下正常(disabled 状态由 running/has 推导);草稿清理依赖跨区请求 1,未应用时仅表现为"草稿残留",无报错。
- **prefers-reduced-motion**: 高度过渡/脉冲/展开动画均为 transition,被全局规则(基线行 288)统一关闭,降级为瞬时变化,无功能损失。
- **file:// 可开**: 无外部依赖;localStorage 访问全部 try/catch(隐私模式降级为内存态草稿)。
- **新标识符无重名**: `TA_MAX` / `DRAFT_PREFIX` / `draftSid` / `draftTimer` / `stripOpen` / `popTimer` / `initComposerUX` / `quick-strip` / `stop-hint` / `attach-pop` / `attach-scrim` / `stat-offline` 均为基线文件中不存在的新名字(已 grep 验证 0 次)。
- **已知取舍**: ① 运行中主机被切离线时不挂 host-off 守卫(保住长按停止通道),placeholder 仍为运行文案;② 附件占位不随草稿持久化(沿用现有 state.attach 全局语义,未引入新行为);③ 点击图片 chip 现在总是弹气泡菜单,移除附件改由出现的 attach-chip(x)承担——能力是原有超集。

---

## 跨区依赖请求(请父代理裁决/转交)

1. **§14 resetDemo — 重置演示时清空会话草稿**(必须,否则草稿残留跨重置):
   在 `resetDemo()` 的 `setAttach(null);` 行(基线行约 2289)之后插入一行:
   ```js
   resetComposerDrafts(); // 补丁 03:清除 DB_KEY+'.draft.*' 全部草稿并复位输入框
   ```
   `resetComposerDrafts` 已由本补丁编辑 12 定义并导出,无需其他改动。

2. **§14 toggleHost2 — 主机2 在线态切换时刷新 composer 守卫**(建议,否则 chat 视图下守卫要等下次 openChat 才生效):
   在 `toggleHost2()` 的 `updateHeaderDot();` 行(基线行约 2314)之后插入:
   ```js
   if (state.view === 'chat' && state.sessionId) { const cs = sessionById(state.sessionId); if (cs && cs.hostId === 'host-2') updateComposerState(cs); }
   ```

3. **§8 顶栏注意力点 — 主机离线时顶栏显示 amber ping**(任务书明确"如果状态条在别人辖区,用跨区请求注明"):
   建议 `updateHeaderDot()`(基线行约 1288-1308)在 `state.view === 'chat'` 分支中:当前会话主机离线且无运行中 turn 时,`kind` 取新值 `'offline'`,并在 `attentionHtml()` 增加分支 `if (kind === 'offline') return '<span class="ping permission"></span>';`(复用现有 amber ping 样式,零新视觉)。辖区代理可自行决定具体实现,视觉规范:amber `--amber`,复用 `.ping.permission`。

4. **编辑 13 落点声明(仲裁确认,非代码请求)**: 编辑 13 替换的是 init() 内 composer 事件绑定块(基线 2415-2446 行)。该块仅绑定 composer 控件,是本辖区交互行为的唯一入口,无法避开(Enter composing 守卫、长按停止、strip、气泡都在此绑定);已与 patches/02、patches/05 交叉核对无锚点重叠。若另有代理的补丁触碰同一行区间,请以本补丁为准或转交该代理改绑 `initComposerUX()` 之后的增量。

5. **集成顺序建议**: 若跨区请求 1/2 被采纳,其锚点(`setAttach(null);` 在 resetDemo 内、`updateHeaderDot();` 在 toggleHost2 内)与任何 composer 补丁编辑均不重叠,应用顺序无约束。
