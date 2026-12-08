# 补丁 06 — 演示控制台重构 + 全局品质(console-global)

- 目标文件:`design/mobile-h5-demo.html`(当前 2460 行,LF 行尾,UTF-8)
- 辖区:JS 第 14 节(2195-2331)、第 16 节初始化(2367-2457)、`<head>` meta、文件头注释、CSS Toast 段(289-291)与全局性基础规则、`#sheet-debug` / `#toast` / 新增 `#kbd-hint` 标记、演示控制台全部 JS/CSS/HTML
- 铁律遵守:JS 第 1-6 节与第 7 节图标表**零字节改动**。`toast()`(第 1 节)与 `startBrailleEl()`(第 7 节)的升级通过**同作用域函数重声明**(脚本语义:后声明接管同名绑定,契约入参/返回兼容)实现,冻结区原字节不动;事件时间线仅 `Bus.on()` 订阅,不改第 3 节;线格式帧的清空通过 `wireLog.splice()` 内容变更(原为 const 数组,不重新赋值)。
- 行号参考均为**当前文件**(应用补丁前)的 1 基行号。

## 编辑总览

| # | 位置(当前行号) | 内容 |
|---|---|---|
| E1 | 6-7(head) | meta description / apple-mobile-web-app-capable / format-detection |
| E2 | 18-19(头注释) | 快捷键说明一行 |
| E3 | 33(CSS 基础) | 全局 :focus-visible / 细滚动条 / 命中区补偿 |
| E4 | 287(CSS 演示抽屉段末) | 控制台 tabs / 时间线 / 线格式色条与复制按钮样式 |
| E5 | 289-291(CSS Toast 段) | Toast 堆叠体系 + kbd-hint |
| E6 | 298(CSS 全局) | reduced-motion 精细化(豁免 shimmer/ping) |
| E7 | 306 | `#btn-back` aria-label |
| E8 | 312-313 | `#btn-settings` / `#btn-debug` aria-label(后者文案改「演示控制台」) |
| E9 | 346 | `#btn-menu` aria-label |
| E10 | 348 | `#btn-send` aria-label(动态同步见跨区请求 R2) |
| E11 | 365-366 | 新会话 sheet 关闭钮 aria-label |
| E12 | 387-388 | 设置 sheet 关闭钮 aria-label |
| E13 | 411-447 | `#sheet-debug` 整体重写为三 tab 演示控制台 |
| E14 | 449 | `#toast` 转 role=status 堆叠容器 + 新增 `#kbd-hint` |
| E15 | 2195-2212(第 14 节头+renderWireLog) | 控制台核心:Toast 2.0 / 盲文静态化 / tabs / 线格式升级 |
| E16 | 2232-2235(ensureTool 后) | 插入事件时间线(订阅总线) |
| E17 | 2323-2330(debugInterrupt 后) | 插入 3 个整段剧本 |
| E18 | 2367-2457(第 16 节) | init 重构:DOM 查询缓存合并 + 键盘快捷键 + 新绑定 |

---

## E1 — `<head>` meta 补全(参考行 4-7)

```text
old_string:
<meta name="theme-color" content="#171717">
<title>烟火远程 V2 · 手机端 H5 交互演示</title>

new_string:
<meta name="theme-color" content="#171717">
<meta name="description" content="烟火远程 V2 手机端 H5 交互演示:mock 引擎驱动的 ACP 线格式活规格,20 种事件 kind 全覆盖,单文件零依赖,file:// 双击可开。">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="format-detection" content="telephone=no, date=no, email=no, address=no">
<title>烟火远程 V2 · 手机端 H5 交互演示</title>
```

## E2 — 文件头注释加快捷键说明(参考行 18-19)

```text
old_string:
  · mock 持久化:localStorage(key 见 JS 常量 DB_KEY),演示控制抽屉可重置
-->

new_string:
  · mock 持久化:localStorage(key 见 JS 常量 DB_KEY),演示控制台可重置
  · 桌面预览快捷键:1/2/3 切换主机/会话/聊天视图,Esc 关闭面板,? 打开演示控制台
-->
```

## E3 — 全局基础规则:focus-visible / 细滚动条 / 命中区补偿(参考行 33,锚点后插入)

```text
old_string:
.ic { flex: 0 0 auto; display: block; }

new_string:
.ic { flex: 0 0 auto; display: block; }

/* ═════ 全局品质:焦点可见 / 细滚动条 / 命中区补偿 ═════ */
:focus-visible { outline: 2px solid rgba(250, 250, 250, 0.4); outline-offset: 2px; }
* { scrollbar-width: thin; scrollbar-color: #2F2F2F transparent; }
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-thumb { background: #2F2F2F; border-radius: 4px; }
::-webkit-scrollbar-thumb:hover { background: #3a3a3a; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-corner { background: transparent; }
/* 视觉小于 44px 的按钮:命中区用透明 ::after 向四周扩张(不改布局;相邻间距内就近取值,已避开 ::after 被占用的 .toggle) */
.act-btn, .chip-btn, .qkey, .cbtn, .sheet-close, .ap-more, .f-copy, .dbg-tab, .mode-chip, .tool-head { position: relative; }
.act-btn::after, .chip-btn::after, .qkey::after, .cbtn::after, .sheet-close::after, .ap-more::after, .f-copy::after, .dbg-tab::after, .mode-chip::after { content: ""; position: absolute; inset: -6px; }
.tool-head::after { content: ""; position: absolute; inset: -5px -6px; }
```

说明:`#quick-row` / `#status-strip` 既有的 `scrollbar-width: none`(ID 选择器)优先于本 `*` 规则,保持隐藏不受影响;代码块与线格式日志的 `pre` 滚动自动继承同款细条。

## E4 — 演示控制台 CSS:tabs / 时间线 / 线格式色条与复制(参考行 287,锚点后插入)

```text
old_string:
#wire-log .frame pre { margin: 0; font-family: var(--mono); font-size: 10.5px; color: var(--faint); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 88px; overflow-y: auto; }

new_string:
#wire-log .frame pre { margin: 0; font-family: var(--mono); font-size: 10.5px; color: var(--faint); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 88px; overflow-y: auto; }

/* 演示控制台:顶部 tab chips(场景/时间线/线格式) */
.dbg-tabs { display: flex; gap: 6px; margin: 4px 0 2px; }
.dbg-tab { flex: 1 1 auto; min-height: 36px; border-radius: 999px; background: var(--secondary); padding: 7px 0; font-size: 13px; font-weight: 500; color: var(--muted); }
.dbg-tab.on { background: #fafafa; color: #171717; }
.chip-btn.on { background: rgba(255, 255, 255, 0.16); color: var(--fg); }
/* 线格式帧方向色条:↑ client→agent 灰 / ↓ agent→client 蓝(文字配色沿用原语义) */
#wire-log .frame { border-left: 3px solid #a3a3a3; }
#wire-log .frame.in { border-left-color: #60a5fa; }
.f-right { display: inline-flex; align-items: center; gap: 6px; }
.f-copy { flex: 0 0 auto; width: 16px; height: 16px; padding: 0; color: var(--faint); display: inline-flex; align-items: center; justify-content: center; }
.f-copy:active { color: var(--fg); }
.f-copy.ok { color: var(--idle); }
/* 会话事件时间线:横向泳道,竖色条按 kind 着色 */
.tl-lane { display: flex; align-items: stretch; gap: 4px; overflow-x: auto; min-height: 56px; padding: 10px 2px 12px; border-radius: 8px; background: rgba(0, 0, 0, 0.3); contain: layout paint; }
.tl-bar { flex: 0 0 auto; width: 7px; min-height: 40px; border-radius: 3px; padding: 0; transition: transform 120ms ease-out; }
.tl-bar:active { transform: scaleY(0.85); }
.tl-empty { align-self: center; margin: auto; font-family: var(--mono); font-size: 11px; color: var(--faint); }
.tl-legend { display: flex; flex-wrap: wrap; gap: 8px 12px; margin-top: 8px; font-family: var(--mono); font-size: 10.5px; color: var(--faint); }
.tl-legend i { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 4px; }
.tl-detail { margin-top: 10px; border-radius: 8px; background: rgba(0, 0, 0, 0.4); padding: 10px 12px; font-family: var(--mono); font-size: 11px; line-height: 1.6; color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
```

## E5 — Toast CSS 段升级:竖排堆叠 + 类型色条 + 桌面快捷键提示(替换参考行 289-291)

```text
old_string:
/* ═════ Toast ═════ */
#toast { position: absolute; left: 50%; bottom: 96px; transform: translateX(-50%) translateY(8px); background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 10px 16px; font-size: 13px; font-weight: 500; max-width: 86%; text-align: center; opacity: 0; pointer-events: none; transition: opacity 200ms ease, transform 200ms ease; z-index: 90; box-shadow: 0 12px 34px rgba(0, 0, 0, 0.5); }
#toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }

new_string:
/* ═════ Toast(竖排堆叠,最多 3 条;新 toast 从底部进入;类型色条 3px 左缘) ═════ */
#toast { position: absolute; left: 50%; bottom: 96px; transform: translateX(-50%); display: flex; flex-direction: column; align-items: center; gap: 6px; width: max-content; max-width: 86%; pointer-events: none; z-index: 90; }
.toast-item { background: var(--card); border: 1px solid var(--border); border-left: 3px solid var(--fg); border-radius: 10px; padding: 9px 14px; font-size: 13px; font-weight: 500; max-width: 100%; text-align: center; opacity: 0; transform: translateY(8px); transition: opacity 160ms ease-out, transform 160ms ease-out; box-shadow: 0 12px 34px rgba(0, 0, 0, 0.5); }
.toast-item.show { opacity: 1; transform: translateY(0); }
.toast-item.warn { border-left-color: var(--amber); }
.toast-item.error { border-left-color: var(--failed); }

/* 桌面预览快捷键提示(仅外框模式宽度显示,固定于手机外框下方) */
#kbd-hint { display: none; position: fixed; left: 50%; bottom: 7px; transform: translateX(-50%); font-size: 11px; color: var(--faint); white-space: nowrap; pointer-events: none; z-index: 95; }
@media (min-width: 560px) and (min-height: 720px) { #kbd-hint { display: block; } }
```

## E6 — reduced-motion 精细化(替换参考行 298)

```text
old_string:
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }

new_string:
/* reduced-motion:通杀改 .01ms + iteration 1(动效瞬时任一端点);shimmer/ping 单独豁免为静态,盲文 spinner 由 JS 侧重声明转静态字符 */
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 0.01ms !important; animation-iteration-count: 1 !important; transition-duration: 0.01ms !important; }
  .shimmer { animation: none !important; background: none !important; color: var(--muted) !important; -webkit-text-fill-color: var(--muted) !important; }
  .ping::before { animation: none !important; opacity: 0.55; }
}
```

说明:盲文 spinner 是 JS interval(非 CSS 动画),在 E15 中由 `startBrailleEl` 重声明处理为静态字符 `⠿`;`.md.streaming::after` 光标经 iteration-count 1 后停在可见端点;toast 进入/退出由 E15 的 JS 分支直接显示/移除。

## E7 — `#btn-back` aria-label(参考行 306)

```text
old_string:
    <button class="hbtn" id="btn-back" title="返回" disabled>IC_BACK</button>

new_string:
    <button class="hbtn" id="btn-back" title="返回" aria-label="返回" disabled>IC_BACK</button>
```

## E8 — `#btn-settings` / `#btn-debug` aria-label(参考行 312-313)

```text
old_string:
    <button class="hbtn" id="btn-settings" title="会话设置">IC_GEAR</button>
    <button class="hbtn" id="btn-debug" title="演示控制">IC_FLASK</button>

new_string:
    <button class="hbtn" id="btn-settings" title="会话设置" aria-label="会话设置">IC_GEAR</button>
    <button class="hbtn" id="btn-debug" title="演示控制台" aria-label="演示控制台">IC_FLASK</button>
```

## E9 — `#btn-menu` aria-label(参考行 346)

```text
old_string:
      <button class="cbtn" id="btn-menu" title="会话设置">IC_MENU</button>

new_string:
      <button class="cbtn" id="btn-menu" title="会话设置" aria-label="会话设置">IC_MENU</button>
```

## E10 — `#btn-send` aria-label(参考行 348;动态「停止」态的同步见跨区请求 R2)

```text
old_string:
      <button class="cbtn c-send" id="btn-send" title="发送">IC_UP</button>

new_string:
      <button class="cbtn c-send" id="btn-send" title="发送" aria-label="发送">IC_UP</button>
```

## E11 — 新会话 sheet 关闭钮 aria-label(参考行 365-366)

```text
old_string:
      <div class="sheet-title">新会话</div>
      <button class="sheet-close" data-close>IC_X</button>

new_string:
      <div class="sheet-title">新会话</div>
      <button class="sheet-close" data-close aria-label="关闭">IC_X</button>
```

## E12 — 设置 sheet 关闭钮 aria-label(参考行 387-388)

```text
old_string:
      <div class="sheet-title">会话设置</div>
      <button class="sheet-close" data-close>IC_X</button>

new_string:
      <div class="sheet-title">会话设置</div>
      <button class="sheet-close" data-close aria-label="关闭">IC_X</button>
```

## E13 — `#sheet-debug` 整体重写:三 tab 演示控制台(替换参考行 411-447)

```text
old_string:
  <section class="sheet" id="sheet-debug">
    <div class="sheet-grab"></div>
    <div class="sheet-head">
      <div class="sheet-title">演示控制</div>
      <button class="sheet-close" data-close>IC_X</button>
    </div>
    <div class="sheet-body">
      <div class="db-group">
        <div class="db-group-title">模拟速度</div>
        <div class="speed-row">
          <input type="range" id="speed-slider" min="0.5" max="3" step="0.25" value="1">
          <span id="speed-label">1.0×</span>
        </div>
      </div>
      <div class="db-group">
        <div class="db-group-title">手动触发 ACP 事件(作用于当前会话;20 种 KIND 全部可达)</div>
        <div id="debug-events"></div>
      </div>
      <div class="db-group">
        <div class="db-group-title">场景控制</div>
        <div class="db-btns">
          <button class="chip-btn danger" id="btn-interrupt">模拟 TURN 中断(STOPREASON=ERROR)</button>
          <button class="chip-btn" id="btn-host-toggle">主机2 上线/离线切换</button>
        </div>
      </div>
      <div class="db-group">
        <div class="db-group-title">最近线格式帧(事件总线实时输入 · 活规格)</div>
        <div id="wire-log"><div class="frame"><pre>(尚无帧)</pre></div></div>
      </div>
      <div class="db-group">
        <div class="db-group-title">危险区</div>
        <div class="db-btns">
          <button class="chip-btn danger" id="btn-reset">重置演示(清除 LOCALSTORAGE)</button>
        </div>
      </div>
    </div>
  </section>

new_string:
  <section class="sheet" id="sheet-debug">
    <div class="sheet-grab"></div>
    <div class="sheet-head">
      <div class="sheet-title">演示控制台</div>
      <button class="sheet-close" data-close aria-label="关闭">IC_X</button>
    </div>
    <div class="sheet-body">
      <div class="dbg-tabs" role="tablist" aria-label="演示控制台分区">
        <button class="dbg-tab on" id="tab-scene" role="tab" aria-selected="true">场景</button>
        <button class="dbg-tab" id="tab-timeline" role="tab" aria-selected="false">时间线</button>
        <button class="dbg-tab" id="tab-wire" role="tab" aria-selected="false">线格式</button>
      </div>
      <div class="dbg-pane" id="pane-scene">
        <div class="db-group">
          <div class="db-group-title">场景快捷(整段剧本 · 作用于当前会话)</div>
          <div class="db-btns">
            <button class="chip-btn" id="btn-scen-approval">审批全流程</button>
            <button class="chip-btn" id="btn-scen-interrupt">中断恢复</button>
            <button class="chip-btn" id="btn-scen-tools">多工具链</button>
          </div>
        </div>
        <div class="db-group">
          <div class="db-group-title">模拟速度</div>
          <div class="speed-row">
            <input type="range" id="speed-slider" min="0.5" max="3" step="0.25" value="1" aria-label="模拟速度">
            <span id="speed-label">1.0×</span>
          </div>
        </div>
        <div class="db-group">
          <div class="db-group-title">手动触发 ACP 事件(作用于当前会话;20 种 KIND 全部可达)</div>
          <div id="debug-events"></div>
        </div>
        <div class="db-group">
          <div class="db-group-title">场景控制</div>
          <div class="db-btns">
            <button class="chip-btn danger" id="btn-interrupt">模拟 TURN 中断(STOPREASON=ERROR)</button>
            <button class="chip-btn" id="btn-host-toggle">主机2 上线/离线切换</button>
          </div>
        </div>
        <div class="db-group">
          <div class="db-group-title">危险区</div>
          <div class="db-btns">
            <button class="chip-btn danger" id="btn-reset">重置演示(清除 LOCALSTORAGE)</button>
          </div>
        </div>
      </div>
      <div class="dbg-pane hidden" id="pane-timeline">
        <div class="db-group">
          <div class="db-group-title">会话事件时间线(订阅事件总线 · 按 kind 着色,点击色条看详情)</div>
          <div class="tl-lane" id="tl-lane"></div>
          <div class="tl-legend" id="tl-legend"></div>
          <div class="tl-detail" id="tl-detail">点击色条查看事件详情</div>
        </div>
      </div>
      <div class="dbg-pane hidden" id="pane-wire">
        <div class="db-group">
          <div class="db-group-title">线格式帧(事件总线实时输入 · 活规格)</div>
          <div class="db-btns" style="margin-bottom:8px">
            <button class="chip-btn" id="wire-pause" aria-pressed="false">暂停滚动</button>
            <button class="chip-btn" id="wire-clear">清空</button>
          </div>
          <div id="wire-log"><div class="frame"><pre>(尚无帧)</pre></div></div>
        </div>
      </div>
    </div>
  </section>
```

## E14 — `#toast` 容器语义化 + `#kbd-hint` 提示行(替换参考行 449)

```text
old_string:
  <div id="toast"></div>

new_string:
  <div id="toast" role="status" aria-live="polite"></div>
  <div id="kbd-hint">桌面预览:1 / 2 / 3 切换主机 · 会话 · 聊天,Esc 关闭面板,? 打开演示控制台</div>
```

## E15 — 第 14 节核心:Toast 2.0 / 盲文静态化 / 控制台 tabs / 线格式升级(替换参考行 2195-2212)

```text
old_string:
/* ═════════ 14. 演示控制(debug)抽屉 ═════════ */
function renderWireLog() {
  const wrap = $('#wire-log');
  if (!wrap) return;
  wrap.innerHTML = '';
  if (!wireLog.length) { wrap.innerHTML = '<div class="frame"><pre>(尚无帧)</pre></div>'; return; }
  for (const f of wireLog) {
    const div = document.createElement('div');
    div.className = 'frame ' + f.dir;
    const t = f.at.toTimeString().slice(0, 8);
    div.innerHTML = '<div class="f-method"><span></span><span class="dir">' +
      (f.dir === 'in' ? '↓ agent→client' : '↑ client→agent') + ' · ' + t + '</span></div><pre></pre>';
    $('.f-method span', div).textContent = f.method;
    $('pre', div).textContent = clip(condense(f.frame), 360);
    wrap.appendChild(div);
  }
}

new_string:
/* ═════════ 14. 演示控制台(debug console) ═════════ */
/* 14.0 全局品质:reduced-motion 检测 / Toast 堆叠 / 盲文 spinner 静态化。
 * toast() 与 startBrailleEl() 为「同作用域函数重声明」:脚本语义由后声明接管同名绑定,
 * 第 1 节与第 7 节的原始字节零改动;调用方(含冻结区)按原函数名调用即得新实现。 */
const REDUCED_MOTION = (typeof matchMedia === 'function') ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
/* Toast 2.0:竖排堆叠(最多 3 条,新的从底部进入,3s 自动消失);
 * type:'warn' → amber / 'error' → 红 / 默认 info → 白(3px 左缘色条)。reduced-motion 直接显示/移除。 */
const TOAST_MAX = 3;
function toast(msg, type) {
  const stack = $('#toast');
  if (!stack) return;
  const item = document.createElement('div');
  item.className = 'toast-item' + (type === 'warn' ? ' warn' : type === 'error' ? ' error' : '');
  item.textContent = msg;
  stack.appendChild(item);
  while (stack.children.length > TOAST_MAX) stack.firstElementChild.remove();
  if (REDUCED_MOTION.matches) {
    item.classList.add('show');
    setTimeout(() => item.remove(), 3000);
    return;
  }
  requestAnimationFrame(() => item.classList.add('show'));
  setTimeout(() => {
    item.classList.remove('show');
    setTimeout(() => item.remove(), 180);
  }, 3000);
}
/* reduced-motion 下盲文 spinner 静态化为单字符(返回 null 安全:stopTimer 判空) */
function startBrailleEl(el) {
  if (REDUCED_MOTION.matches) { el.textContent = '⠿'; return null; }
  let i = 0;
  el.textContent = BRAILLE[0];
  return setInterval(() => { i = (i + 1) % BRAILLE.length; el.textContent = BRAILLE[i]; }, 80);
}

/* 14.1 控制台 tabs:场景 / 时间线 / 线格式 */
const DBG_TABS = ['scene', 'timeline', 'wire'];
const dbg = { tab: 'scene', wirePaused: false };
function setDbgTab(name) {
  dbg.tab = name;
  for (const t of DBG_TABS) {
    const tab = $('#tab-' + t);
    const pane = $('#pane-' + t);
    if (!tab || !pane) continue;
    tab.classList.toggle('on', t === name);
    tab.setAttribute('aria-selected', t === name ? 'true' : 'false');
    pane.classList.toggle('hidden', t !== name);
  }
  if (name === 'timeline') renderTimeline();
  if (name === 'wire') renderWireLog();
}
function openDebugConsole() {
  renderDebugEvents();
  renderTimeline();
  renderWireLog();
  setDbgTab(dbg.tab);
  openSheet('#sheet-debug');
}

/* 14.2 线格式帧:↑client→agent 灰色条 / ↓agent→client 蓝色条 + 每帧复制 + 暂停/继续 + 清空 */
const ICON_CHECK = '<svg class="ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
function copyText(text, onDone, onFail) {
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); onDone(); } catch (e) { onFail(); }
    ta.remove();
  };
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(onDone, fallback);
  else fallback();
}
function renderWireLog() {
  const wrap = $('#wire-log');
  if (!wrap) return;
  if (dbg.wirePaused) return; // 暂停滚动:帧照常进入 wireLog(上限 12),恢复时整体重绘
  buildWireFrames(wrap);
}
function buildWireFrames(wrap) {
  wrap.innerHTML = '';
  if (!wireLog.length) { wrap.innerHTML = '<div class="frame"><pre>(尚无帧)</pre></div>'; return; }
  for (const f of wireLog) {
    const div = document.createElement('div');
    div.className = 'frame ' + f.dir;
    const t = f.at.toTimeString().slice(0, 8);
    div.innerHTML = '<div class="f-method"><span></span><span class="f-right"><span class="dir"></span>' +
      '<button class="f-copy" aria-label="复制此帧 JSON"></button></span></div><pre></pre>';
    $('.f-method span', div).textContent = f.method;
    $('.dir', div).textContent = (f.dir === 'in' ? '↓ agent→client' : '↑ client→agent') + ' · ' + t;
    $('pre', div).textContent = clip(condense(f.frame), 360);
    const cp = $('.f-copy', div);
    cp.innerHTML = svg('copy', 14);
    cp.addEventListener('click', () => {
      copyText(condense(f.frame), () => {
        cp.innerHTML = ICON_CHECK;
        cp.classList.add('ok');
        setTimeout(() => { cp.innerHTML = svg('copy', 14); cp.classList.remove('ok'); }, 600);
      }, () => toast('复制失败(浏览器限制)', 'warn'));
    });
    wrap.appendChild(div);
  }
}
function setWirePaused(p) {
  dbg.wirePaused = p;
  const btn = $('#wire-pause');
  if (btn) {
    btn.textContent = p ? '继续滚动' : '暂停滚动';
    btn.classList.toggle('on', p);
    btn.setAttribute('aria-pressed', p ? 'true' : 'false');
  }
  if (!p) renderWireLog();
}
function clearWireLog() {
  wireLog.splice(0, wireLog.length); // wireLog 为冻结区 const 数组:仅内容变更,不重新赋值
  renderWireLog();
  toast('线格式帧已清空');
}
```

## E16 — 会话事件时间线(订阅事件总线;在 ensureTool 之后、DEBUG_GROUPS 之前插入;参考行 2232-2235)

```text
old_string:
  emitUpdate(sid, Object.assign({ sessionUpdate: 'tool_call', toolCallId: tcId, title: '演示工具调用', name: 'Read', kind: 'execute', status: 'pending', rawInput: { demo: true } }, partial || {}));
  return tcId;
}
const DEBUG_GROUPS = [

new_string:
  emitUpdate(sid, Object.assign({ sessionUpdate: 'tool_call', toolCallId: tcId, title: '演示工具调用', name: 'Read', kind: 'execute', status: 'pending', rawInput: { demo: true } }, partial || {}));
  return tcId;
}

/* 14.3 会话事件时间线:只订阅事件总线(Bus.on,不改第 3 节),横向泳道,竖色条按 kind 着色。
 * 着色:消息白 / 思考紫 / 工具蓝 / 审批 amber / usage 绿 / 错误红 / 其他灰;点击色条弹详情卡(mono)。 */
const TL_MAX = 64;
const timeline = [];
function tlMetaOf(ev) {
  const k = ev.kind;
  if (k === 'permission_request' || k === 'server_request_cancelled') return { c: 'var(--amber)', l: '审批' };
  if (k === 'usage_update') return { c: 'var(--idle)', l: '用量' };
  if (k === 'notice') {
    const lvl = ev.raw && ev.raw.kind;
    if (lvl === 'error') return { c: 'var(--failed)', l: '错误' };
    if (lvl === 'warning') return { c: 'var(--amber)', l: '警告' };
    return { c: '#a3a3a3', l: '提示' };
  }
  if (/^(agent|user)_message/.test(k)) return { c: '#fafafa', l: '消息' };
  if (/^agent_thought/.test(k)) return { c: '#a78bfa', l: '思考' };
  if (/^tool_call/.test(k)) {
    if (ev.toolCall && ev.toolCall.status === 'failed') return { c: 'var(--failed)', l: '工具失败' };
    return { c: '#60a5fa', l: '工具' };
  }
  return { c: '#737373', l: '其他' };
}
function makeTlBar(rec) {
  const b = document.createElement('button');
  b.className = 'tl-bar';
  b.style.background = rec.color;
  const label = rec.label + ' · ' + rec.kind + ' · ' + rec.at.toTimeString().slice(0, 8);
  b.title = label;
  b.setAttribute('aria-label', label);
  b.addEventListener('click', () => showTlDetail(rec));
  return b;
}
function recordTimeline(ev) {
  const meta = tlMetaOf(ev);
  timeline.push({
    kind: ev.kind, label: meta.l, color: meta.c,
    sid: ev.sessionId || '', ref: ev.messageId || (ev.toolCall && ev.toolCall.toolCallId) || '',
    at: new Date(), payload: condense(ev.raw || {}),
  });
  if (timeline.length > TL_MAX) timeline.shift();
  const lane = $('#tl-lane');
  if (!lane || $('#pane-timeline').classList.contains('hidden')) return; // 面板不可见时只记录不重绘
  const empty = lane.querySelector('.tl-empty');
  if (empty) empty.remove();
  lane.appendChild(makeTlBar(timeline[timeline.length - 1]));
  while (lane.children.length > TL_MAX) lane.firstElementChild.remove();
  if (lane.scrollWidth - lane.scrollLeft - lane.clientWidth < 60) lane.scrollLeft = lane.scrollWidth;
}
function renderTimeline() {
  const lane = $('#tl-lane');
  if (!lane) return;
  lane.innerHTML = '';
  if (!timeline.length) {
    const e = document.createElement('span');
    e.className = 'tl-empty';
    e.textContent = '尚无事件 · 到「场景」页触发';
    lane.appendChild(e);
    return;
  }
  for (const rec of timeline) lane.appendChild(makeTlBar(rec));
  lane.scrollLeft = lane.scrollWidth;
}
function showTlDetail(rec) {
  const d = $('#tl-detail');
  if (!d) return;
  const head = 'kind: ' + rec.kind + (rec.sid ? '\nsession: ' + rec.sid : '') +
    (rec.ref ? '\nref: ' + rec.ref : '') + '\nat: ' + rec.at.toTimeString().slice(0, 8) + '\n\n';
  d.textContent = head + clip(rec.payload, 300); // payload 前 300 字,mono(CSS)
}
function renderTlLegend() {
  const lg = $('#tl-legend');
  if (!lg) return;
  const items = [['#fafafa', '消息'], ['#a78bfa', '思考'], ['#60a5fa', '工具'], ['var(--amber)', '审批'], ['var(--idle)', '用量'], ['var(--failed)', '错误'], ['#737373', '其他']];
  for (const p of items) {
    const s = document.createElement('span');
    s.innerHTML = '<i style="background:' + p[0] + '"></i>';
    s.appendChild(document.createTextNode(p[1]));
    lg.appendChild(s);
  }
}
const DEBUG_GROUPS = [
```

说明:事件无 turnId 字段(线格式归一化产物为 NormalizedEvent),详情卡展示 kind + sessionId + messageId/toolCallId(ref)+ 时间 + payload 前 300 字,语义等价。

## E17 — 场景快捷:3 个整段剧本(在 debugInterrupt 之后、第 15 节之前插入;参考行 2323-2330)

```text
old_string:
function debugInterrupt() {
  const sid = state.sessionId || ensureDebugSession();
  const turn = state.turns[sid];
  const sess = sessionById(sid);
  if (!turn) { toast('当前没有运行中的 Turn(可用「报错」关键词触发)'); return; }
  addSysNote(sess, 'error', '(演示)hostd 报告子进程崩溃,Turn 异常中断。');
  abortTurn(sid, 'error');
}

new_string:
function debugInterrupt() {
  const sid = state.sessionId || ensureDebugSession();
  const turn = state.turns[sid];
  const sess = sessionById(sid);
  if (!turn) { toast('当前没有运行中的 Turn(可用「报错」关键词触发)'); return; }
  addSysNote(sess, 'error', '(演示)hostd 报告子进程崩溃,Turn 异常中断。');
  abortTurn(sid, 'error');
}

/* 14.4 场景快捷(整段剧本):复用第 6 节引擎与线格式发射器,一键跑完整流程 */
function scenGuard(sid) {
  if (state.turns[sid]) { toast('Turn 运行中,请先停止或等待', 'warn'); return false; }
  closeSheets();
  return true;
}
function scenarioApprovalFlow() {
  const sid = ensureDebugSession();
  if (!sid || !scenGuard(sid)) return;
  sendPrompt(sessionById(sid), '删除 build\\dist 目录并跑一遍测试(含危险操作)', null);
  toast('剧本已开跑:审批全流程 · 稍后请在审批卡上选择「允许一次」');
}
function scenarioInterruptRecover() {
  const sid = ensureDebugSession();
  if (!sid || !scenGuard(sid)) return;
  sendPrompt(sessionById(sid), '运行 go test ./internal/...,报错的话直接中断', null);
  toast('剧本已开跑:中断(stopReason=error)→ 自动发送恢复消息');
  const recover = () => {
    if (state.turns[sid]) { setTimeout(recover, 600 / state.speed); return; }
    const sess = sessionById(sid);
    if (sess) sendPrompt(sess, '继续:修复刚才的问题并重新运行构建', null);
  };
  setTimeout(recover, 2400 / state.speed);
}
async function scenarioMultiTool() {
  const sid = ensureDebugSession();
  if (!sid || !scenGuard(sid)) return;
  toast('剧本已开跑:多工具链(Grep → Read → Bash)');
  const chain = [
    { name: 'Grep', kind: 'search', title: '搜索 TODO 标记', input: { pattern: 'TODO', glob: '**/*.go' }, out: ['internal/runtime/session.go: 12 处匹配'] },
    { name: 'Read', kind: 'read', title: '读取 session.go', input: { path: 'internal/runtime/session.go' }, out: ['读取完成:412 行,定位到审批门禁入口'] },
    { name: 'Bash', kind: 'execute', title: 'go build ./...', input: { command: 'go build ./...' }, out: ['编译通过,耗时 4.2s'] },
  ];
  for (const t of chain) {
    const tcId = uid('tc');
    emitUpdate(sid, { sessionUpdate: 'tool_call', toolCallId: tcId, title: t.title, name: t.name, kind: t.kind, status: 'pending', rawInput: t.input });
    await sleep(280 / state.speed);
    emitUpdate(sid, { sessionUpdate: 'tool_call_update', toolCallId: tcId, status: 'in_progress' });
    await sleep(420 / state.speed);
    for (const line of t.out) {
      emitUpdate(sid, { sessionUpdate: 'tool_call_content_chunk', toolCallId: tcId, content: { type: 'text', text: line + '\n' } });
      await sleep(260 / state.speed);
    }
    emitUpdate(sid, { sessionUpdate: 'tool_call_update', toolCallId: tcId, status: 'completed', rawOutput: { ok: true, summary: t.out.join('\n') } });
    await sleep(340 / state.speed);
  }
  emitUpdate(sid, { sessionUpdate: 'notice', kind: 'info', message: '(剧本)多工具链执行完毕:Grep → Read → Bash。' });
}
```

说明:
- 审批全流程:提示词含「删/危险/测试」→ 第 6 节 runScenario 走 permission_request 全分支(等待用户在审批卡点选后继续至 end_turn)。
- 中断恢复:提示词含「报错」→ fail 分支(stopReason=error,Turn 中断);剧本轮询 `state.turns` 归空后自动补发一条不含任何触发关键词的恢复消息,跑通「中断 → 恢复 → 完成」。
- 多工具链:依次发射 tool_call/tool_call_update/tool_call_content_chunk(完整生命周期 ×3),全部经 `emitUpdate` 走真实总线(时间线/线格式页同步可见)。

## E18 — 第 16 节 init 重构:DOM 查询缓存合并 + 键盘快捷键 + 控制台绑定(替换参考行 2367-2457)

```text
old_string:
/* ═════════ 16. 初始化 ═════════ */
function init() {
  injectIcons();
  state.db = loadDb();
  // 重载后残留的运行态归一为中断(内存中的 turn 不持久化)
  for (const s of state.db.sessions) {
    if (s.status === 'running' || s.status === 'awaiting') { s.status = 'interrupted'; s.lastTurnStatus = 'interrupted'; }
  }
  saveDb();
  Bus.on(handleEvent);
  renderDebugEvents();
  renderWireLog();
  showHosts();

  // 顶栏
  $('#btn-back').addEventListener('click', () => {
    if (state.view === 'chat') showSessions(state.hostId);
    else if (state.view === 'sessions') showHosts();
  });
  $('#btn-settings').addEventListener('click', () => {
    const sess = sessionById(state.sessionId);
    if (!sess) { toast('请先进入一个会话'); return; }
    renderSettingsSheet(sess);
    openSheet('#sheet-settings');
  });
  $('#btn-debug').addEventListener('click', () => { renderDebugEvents(); renderWireLog(); openSheet('#sheet-debug'); });
  $('#btn-menu').addEventListener('click', () => {
    const sess = sessionById(state.sessionId);
    if (!sess) { toast('请先进入一个会话'); return; }
    renderSettingsSheet(sess);
    openSheet('#sheet-settings');
  });

  // sheet 通用关闭
  $('#backdrop').addEventListener('click', closeSheets);
  $$('[data-close]').forEach(b => b.addEventListener('click', closeSheets));

  // 新会话
  $('#btn-new-session').addEventListener('click', openNewSessionSheet);
  $('#btn-create-session').addEventListener('click', () => {
    if (!newSessionPick) { toast('请先选择一个已安装的代理'); return; }
    const cwd = $('#cwd-input').value.trim() || 'D:\\demo';
    const sess = createSession(state.hostId, newSessionPick, cwd);
    newSessionPick = null;
    closeSheets();
    openChat(sess.id);
  });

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

  // 演示控制抽屉
  $('#speed-slider').addEventListener('input', (e) => {
    state.speed = parseFloat(e.target.value);
    $('#speed-label').textContent = state.speed.toFixed(1) + '×';
  });
  $('#btn-interrupt').addEventListener('click', debugInterrupt);
  $('#btn-host-toggle').addEventListener('click', toggleHost2);
  $('#btn-reset').addEventListener('click', resetDemo);
}

new_string:
/* ═════════ 16. 初始化 ═════════ */
/* 一次性 DOM 查询缓存:init 内全部绑定共用 ui[],不再重复 $()(injectIcons 重建 body 后再缓存) */
const ui = Object.create(null);
const UI_IDS = ['btn-back', 'btn-settings', 'btn-debug', 'btn-menu', 'backdrop', 'btn-new-session',
  'btn-create-session', 'cwd-input', 'composer-input', 'btn-send', 'q-attach', 'attach-chip',
  'chip-mode', 'chip-model', 'chip-effort', 'speed-slider', 'speed-label', 'btn-interrupt',
  'btn-host-toggle', 'btn-reset', 'tab-scene', 'tab-timeline', 'tab-wire', 'wire-pause', 'wire-clear',
  'btn-scen-approval', 'btn-scen-interrupt', 'btn-scen-tools'];
function uiCache() { for (const id of UI_IDS) ui[id] = document.getElementById(id); }
function bindUi(id, evt, fn) { ui[id].addEventListener(evt, fn); }
/* 快捷键 1/2/3 的视图跳转:缺上下文时自动选第一台在线主机 / 最新会话 */
function gotoView(view) {
  if (view === 'hosts') return showHosts();
  if (view === 'sessions') {
    let hid = state.hostId && hostById(state.hostId) ? state.hostId : null;
    if (!hid) { const h = state.db.hosts.find(x => x.online) || state.db.hosts[0]; hid = h && h.id; }
    if (!hid) { toast('没有可用主机', 'warn'); return; }
    return showSessions(hid);
  }
  let sid = state.sessionId && sessionById(state.sessionId) ? state.sessionId : null;
  if (!sid) {
    const pool = state.hostId ? sessionsOfHost(state.hostId) : state.db.sessions;
    sid = pool.length ? pool[0].id : null; // 最新会话排在最前
  }
  if (!sid) { toast('没有可打开的会话', 'warn'); return; }
  openChat(sid);
}
/* 桌面预览快捷键:1/2/3 切视图,Esc 关面板,? 开演示控制台(输入框聚焦时仅 Esc 生效;「/」预留给搜索聚焦,见跨区请求 R4) */
function onKeydown(e) {
  if (e.key === 'Escape') {
    if ($$('.sheet.open').length) { closeSheets(); e.preventDefault(); }
    return;
  }
  if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  if (e.key === '1') { gotoView('hosts'); e.preventDefault(); }
  else if (e.key === '2') { gotoView('sessions'); e.preventDefault(); }
  else if (e.key === '3') { gotoView('chat'); e.preventDefault(); }
  else if (e.key === '?') { openDebugConsole(); e.preventDefault(); }
}
function init() {
  injectIcons();
  state.db = loadDb();
  // 重载后残留的运行态归一为中断(内存中的 turn 不持久化)
  for (const s of state.db.sessions) {
    if (s.status === 'running' || s.status === 'awaiting') { s.status = 'interrupted'; s.lastTurnStatus = 'interrupted'; }
  }
  saveDb();
  Bus.on(handleEvent);
  Bus.on(recordTimeline); // 时间线:只订阅事件总线,不改第 3 节
  uiCache();
  renderDebugEvents();
  renderTlLegend();
  renderTimeline();
  renderWireLog();
  showHosts();

  // 顶栏
  bindUi('btn-back', 'click', () => {
    if (state.view === 'chat') showSessions(state.hostId);
    else if (state.view === 'sessions') showHosts();
  });
  bindUi('btn-settings', 'click', () => {
    const sess = sessionById(state.sessionId);
    if (!sess) { toast('请先进入一个会话'); return; }
    renderSettingsSheet(sess);
    openSheet('#sheet-settings');
  });
  bindUi('btn-debug', 'click', openDebugConsole);
  bindUi('btn-menu', 'click', () => {
    const sess = sessionById(state.sessionId);
    if (!sess) { toast('请先进入一个会话'); return; }
    renderSettingsSheet(sess);
    openSheet('#sheet-settings');
  });

  // sheet 通用关闭
  bindUi('backdrop', 'click', closeSheets);
  $$('[data-close]').forEach(b => b.addEventListener('click', closeSheets));

  // 新会话
  bindUi('btn-new-session', 'click', openNewSessionSheet);
  bindUi('btn-create-session', 'click', () => {
    if (!newSessionPick) { toast('请先选择一个已安装的代理'); return; }
    const cwd = ui['cwd-input'].value.trim() || 'D:\\demo';
    const sess = createSession(state.hostId, newSessionPick, cwd);
    newSessionPick = null;
    closeSheets();
    openChat(sess.id);
  });

  // composer
  bindUi('composer-input', 'input', () => { autoGrow(ui['composer-input']); updateSendLook(); });
  bindUi('composer-input', 'keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); composerSend(); }
  });
  bindUi('btn-send', 'click', composerSend);
  bindUi('q-attach', 'click', () => {
    if (state.attach) { setAttach(null); return; }
    const d = new Date();
    setAttach({ name: '截图-' + d.getHours() + String(d.getMinutes()).padStart(2, '0') + '.png', dims: '1024×768', size: '214 KB' });
    toast('已插入图片占位(真实 M1 走 attachment 上传通道)');
  });
  bindUi('attach-chip', 'click', () => setAttach(null));

  // quick keys:模式 / 模型 / 档位 一键轮换(高频动作③)
  bindUi('chip-mode', 'click', () => {
    const sess = sessionById(state.sessionId); if (!sess) return;
    const idx = MODES.findIndex(m => m.id === sess.currentModeId);
    writeSetMode(sess, MODES[(idx + 1) % MODES.length].id);
  });
  bindUi('chip-model', 'click', () => {
    const sess = sessionById(state.sessionId); if (!sess) return;
    const o = sess.configOptions.find(c => c.id === 'model'); if (!o) return;
    writeSetConfig(sess, 'model', o.values[(o.values.indexOf(o.value) + 1) % o.values.length]);
  });
  bindUi('chip-effort', 'click', () => {
    const sess = sessionById(state.sessionId); if (!sess) return;
    const o = sess.configOptions.find(c => c.id === 'effort'); if (!o) return;
    writeSetConfig(sess, 'effort', o.values[(o.values.indexOf(o.value) + 1) % o.values.length]);
  });

  // 演示控制台:速度 / 场景控制 / tab / 线格式工具 / 整段剧本
  bindUi('speed-slider', 'input', (e) => {
    state.speed = parseFloat(e.target.value);
    ui['speed-label'].textContent = state.speed.toFixed(1) + '×';
  });
  bindUi('btn-interrupt', 'click', debugInterrupt);
  bindUi('btn-host-toggle', 'click', toggleHost2);
  bindUi('btn-reset', 'click', resetDemo);
  bindUi('tab-scene', 'click', () => setDbgTab('scene'));
  bindUi('tab-timeline', 'click', () => setDbgTab('timeline'));
  bindUi('tab-wire', 'click', () => setDbgTab('wire'));
  bindUi('wire-pause', 'click', () => setWirePaused(!dbg.wirePaused));
  bindUi('wire-clear', 'click', clearWireLog);
  bindUi('btn-scen-approval', 'click', scenarioApprovalFlow);
  bindUi('btn-scen-interrupt', 'click', scenarioInterruptRecover);
  bindUi('btn-scen-tools', 'click', scenarioMultiTool);

  // 桌面预览快捷键
  document.addEventListener('keydown', onKeydown);
}
```

---

## 自查记录(grep -c 于当前文件,计数均为 1)

| # | 验证片段(grep -c) | 计数 | 参考行 |
|---|---|---|---|
| E1 | `meta name="theme-color" content="#171717"` | 1 | 6 |
| E2 | `DB_KEY),演示控制抽屉可重置` | 1 | 18 |
| E3 | `^\.ic \{ flex: 0 0 auto; display: block; \}$` | 1 | 33 |
| E4 | `#wire-log \.frame pre \{ margin: 0` | 1 | 287 |
| E5 | `═════ Toast ═════` | 1 | 289 |
| E6 | `prefers-reduced-motion: reduce) \{ \*` | 1 | 298 |
| E7 | `id="btn-back" title="返回" disabled` | 1 | 306 |
| E8 | `id="btn-settings" title="会话设置">IC_GEAR` 与 `id="btn-debug" title="演示控制">IC_FLASK`(相邻两行,md5 f550a280956ff05e248c725960cbbf74) | 1 / 1 | 312-313 |
| E9 | `id="btn-menu" title="会话设置">IC_MENU` | 1 | 346 |
| E10 | `id="btn-send" title="发送">IC_UP` | 1 | 348 |
| E11 | `sheet-title">新会话` + 相邻 data-close(md5 ec1b28b1b677050b60381f784dd2be49) | 1 | 365-366 |
| E12 | `sheet-title">会话设置` + 相邻 data-close(md5 d774d1b56d39c045061cbc95afebd7b4) | 1 | 387-388 |
| E13 | `<section class="sheet" id="sheet-debug">`(整块 411-447 md5 4342a02526b0f9509a158fc2927f1840) | 1 | 411-447 |
| E14 | `<div id="toast"></div>` | 1 | 449 |
| E15 | `14\. 演示控制\(debug\)抽屉`(整块 2195-2212 md5 5627c2738fd0ec2996652107b8c1ef7c) | 1 | 2195-2212 |
| E16 | `const DEBUG_GROUPS = \[` | 1 | 2235 |
| E17 | `function debugInterrupt` | 1 | 2323 |
| E18 | `function init\(\)`(整块 2367-2457 md5 998c56ebf98d3157c7b4a5c171fdf298) | 1 | 2367-2457 |

多行 old_string 的字节准确性以「sed -n 起行,止行 p | md5sum」核对(值列于上表);`sheet-close` 关闭钮单独出现 3 次,E11/E12 通过相邻 `sheet-title` 行消除歧义,E13 中的第三处在整块替换内一并处理。

**附加自查(脚本化)**:用 Node 从本补丁提取全部 18 对 old/new,在源文件副本上模拟应用——18 个编辑全部命中且恰好替换 1 次;应用后产物 2825 行,提取内联 `<script>` 通过 `node --check` 语法检查;关键标记计数:`dbg-tab`×7、`toast-item`×5、`tl-lane`×4、`kbd-hint`×3;`function toast(`/`function startBrailleEl(` 各 2 处(冻结区原定义 + 本补丁重声明,后者按脚本语义接管),`function renderWireLog(` 仅 1 处(本补丁重写),旧 `#toast.show` CSS 与旧「最近线格式帧」文案残留为 0。

## 冲突预警(供父代理合并时参考)

- E7-E10 触碰顶栏/composer 的按钮行(306/312-313/346/348),E11/E12 触碰两个 sheet 头(365-366/387-388):均为**仅新增 aria-label/同步 title 文案**的属性级改动。若顶栏/输入栏/Sheets 代理的补丁锚点恰好包含这些行,请以「属性合并」方式融合(保留双方改动),不要丢弃 aria-label。
- E13/E14/E15/E16/E17/E18 均在本补丁辖区(sheet-debug / toast / 第 14 节 / 第 16 节),其他代理不应直接编辑这些区域;若他们提出了对 init 的绑定需求,应走跨区请求由本补丁的 init 承载。
- 第 13 节 Sheets(openSheet/closeSheets/renderSettingsSheet)零改动,本补丁仅调用其既有契约。

## 跨区依赖请求

1. **[聊天条目工厂 · 第 10 节]** `ensureAgentActions` 的两个 `.act-btn`(复制 / 从这里分支)仅有 title,请补 `aria-label="复制"` / `aria-label="从这里分支"`;`makeToolItem` 的 `tool-head` 按钮建议补 `aria-label`(工具名 + 标题)。命中区补偿已由本补丁 E3 的 `.act-btn::after`/`.tool-head::after` 全局规则覆盖,无需其改动。
2. **[状态条 quickkeys · 第 12 节]** `updateComposerState` 在 Turn 运行/停止切换 `#btn-send` 的 title 时,请同步 `send.setAttribute('aria-label', …)`(发送 / 停止(session/cancel)),保持无障碍名一致。本补丁已给静态态 `aria-label="发送"`。
3. **[聊天流 CSS 区]** 请求给 `#chat-stream`(或其外层滚动容器 `#view-chat`)加 `contain: layout paint;`——聊天流容器 class 属聊天流辖区,本补丁不越界代改;仅在我辖区内的时间线泳道(`.tl-lane`)已自带该规则。
4. **[输入栏 · 第 15 节]** 若实现了会话/消息搜索,请暴露全局聚焦入口(如 `function focusSearch()` 或固定元素 id),本补丁即可在 `onKeydown` 中补绑 `/` 键(当前未实现,故暂不绑定,提示文案也未提及 `/`)。
5. **[Sheets CSS 区]** 设置 sheet 内 `.seg button`(34px)与 `.toggle`(46×27)命中区不足 44px:本补丁未代改(`.toggle::after` 已被开关圆点占用,无法套用统一 `::after` 方案),建议由 Sheets 代理用 `::before` 或 wrapper padding 补偿。

## 实现要点速览(验收对照)

1. **控制台重构**:`#sheet-debug` → 三 tab(场景/时间线/线格式);场景 tab 含 20 kind 按钮 + 3 个整段剧本 + 主机上下线 + 中断 + 速度条 + 危险区;时间线 tab 横向泳道竖色条(kind 着色:消息白/思考紫/工具蓝/审批 amber/usage 绿/错误红,其他灰),点击弹 mono 详情卡(kind + session + ref + 前 300 字 payload),仅 `Bus.on` 订阅;线格式 tab 每帧 16px 复制按钮(成功变 Check 600ms)+ 暂停/继续滚动 + 清空 + ↑灰/↓蓝左缘色条(文字配色沿用原语义)。
2. **键盘快捷键**:1/2/3 切主机/会话/聊天(Esc 关 sheet/抽屉,? 开控制台;输入框聚焦时数字键不劫持,Esc 始终生效);文件头注释 + 页面底部 11px muted 提示(`#kbd-hint`,仅桌面外框宽度显示)。
3. **全局可及性**:icon-only 按钮 aria-label 全量补齐(E7-E14 + 控制台内新生成元素);`:focus-visible` 2px rgba(250,250,250,.4) 圆环;<44px 按钮透明 `::after` 命中区补偿。
4. **reduced-motion**:通杀改 `.01ms` + `iteration-count:1`,shimmer/ping 单独豁免为静态;盲文 spinner 经 `startBrailleEl` 重声明在 reduced-motion 下显示静态字符 `⠿`(返回 null 与 `stopTimer` 判空兼容)。
5. **滚动条**:全局 8px 细条,thumb `#2F2F2F` / hover `#3a3a3a` / track 透明;代码块、wire log、时间线泳道同款;既有 `scrollbar-width:none` 的 quick-row/status-strip 不受影响。
6. **Toast 体系**:`#toast` 转为堆叠容器,最多 3 条,新 toast 从底部进入(translateY+fade 160ms),3s 自动消失,reduced-motion 下直接显示/移除;左缘 3px 类型色条(info 白 / warn amber / error 红);`toast()` 通过同作用域重声明升级,冻结区零字节改动。
7. **性能细节**:init 一次性 DOM 查询合并为 `uiCache()`(28 个元素一次 `getElementById`);时间线面板不可见时只记录不重绘(流式场景零 DOM 抖动),`.tl-lane` 带 `contain: layout paint`;`#chat-stream` 的 contain 走跨区请求 R3。
8. **meta/head**:补 `description` / `apple-mobile-web-app-capable=yes` / `format-detection`(telephone/date/email/address 均 no);title 保持不变。
