import { useEffect, useRef, useState } from 'react';
import type { SessionRecord } from '../../lib/types';
import type { ConfigOption } from '../../lib/viewModels';
import './sheets.css';

/**
 * 会话设置弹层(M1 设计 §6.1:modes + model/effort + 可用指令)。
 * 模式 chips / 配置行 / 值选择小卡(底部小卡)/ 指令清单全部走 props 回调;
 * busy 期间全部控件禁用,顶部出现 amber 2px 不定进度条。
 * 焦点管理:打开时记录打开前焦点并移入弹层,关闭/卸载还原;
 * 值选择小卡打开时焦点移入小卡,关闭时还原到打开它的配置行;
 * Tab 圈禁随层级切换(picker 开 → 圈在小卡内;否则圈在弹层内),
 * 与既有"Esc 优先关小卡、其次关弹层"合并为单一 keydown 监听。
 */

/** 圈禁候选:容器内可聚焦且未禁用的控件(按钮/输入;隐藏目标排除)。 */
function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]',
    ),
  ).filter((el) => el.offsetWidth > 0 || el.offsetHeight > 0);
}

export interface SettingsSheetProps {
  open: boolean;
  session: SessionRecord | null;
  modeId: string | null;
  modes: { id: string; label: string }[];
  configOptions: ConfigOption[];
  availableCommands: string[];
  busy: boolean;
  onClose: () => void;
  onSetMode: (modeId: string) => void;
  onSetConfig: (optionId: string, valueId: string) => void;
}

const closeIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

const chevronIcon = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m9 18 6-6-6-6" />
  </svg>
);

const checkIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 6 9 17l-5-5" />
  </svg>
);

export function SettingsSheet({
  open,
  session,
  modeId,
  modes,
  configOptions,
  availableCommands,
  busy,
  onClose,
  onSetMode,
  onSetConfig,
}: SettingsSheetProps) {
  const [pickerOption, setPickerOption] = useState<ConfigOption | null>(null);

  const rootRef = useRef<HTMLElement | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const pickerOpenerRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const pickerOpenRef = useRef(false);

  /* 每次打开重置值选择小卡 */
  useEffect(() => {
    if (open) {
      setPickerOption(null);
    }
  }, [open]);

  /* 回调/小卡开合状态最新化:onClose 是内联箭头,引用每次渲染都变;
   * 用 ref 供稳定监听读取,焦点/圈禁 effect 只随 open 变化重跑 */
  useEffect(() => {
    onCloseRef.current = onClose;
    pickerOpenRef.current = pickerOption !== null;
  });

  /* 焦点管理:打开时记录打开前焦点(document.activeElement)并移入弹层;
   * 关闭/卸载时还原(prev 已随视图卸载则跳过) */
  useEffect(() => {
    if (!open) {
      return;
    }
    if (document.activeElement instanceof HTMLElement) {
      prevFocusRef.current = document.activeElement;
    }
    rootRef.current?.focus();
    return () => {
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, [open]);

  /* Esc(优先关小卡,其次关弹层)+ Tab 圈禁,合并为单一 keydown 监听:
   * 小卡打开时圈在其内(其后被 scrim 遮住的配置行不可达),否则圈在弹层内 */
  useEffect(() => {
    if (!open) {
      return;
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        if (pickerOpenRef.current) {
          setPickerOption(null);
        } else {
          onCloseRef.current();
        }
        return;
      }
      if (event.key !== 'Tab') {
        return;
      }
      const scope = (pickerOpenRef.current ? pickerRef.current : null) ?? rootRef.current;
      if (!scope) {
        return;
      }
      const focusables = focusableIn(scope);
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !scope.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !scope.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open]);

  /* 小卡焦点:打开时移入小卡;关闭(Esc/选中/scrim 点击)时还原到打开它的配置行 */
  useEffect(() => {
    if (pickerOption !== null) {
      pickerRef.current?.focus();
    } else {
      const opener = pickerOpenerRef.current;
      pickerOpenerRef.current = null;
      if (opener && opener.isConnected) {
        opener.focus();
      }
    }
  }, [pickerOption]);

  if (!open) {
    return null;
  }

  function currentValueLabel(option: ConfigOption): string {
    if (!option.currentId) {
      return '未设置';
    }
    return option.values.find((value) => value.id === option.currentId)?.label ?? option.currentId;
  }

  function handlePick(optionId: string, valueId: string) {
    onSetConfig(optionId, valueId);
    setPickerOption(null);
  }

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <section
        className="sheet-root"
        role="dialog"
        aria-modal="true"
        aria-label="会话设置"
        ref={rootRef}
        tabIndex={-1}
      >
        {busy ? <div className="sheet-busy" aria-hidden="true" /> : null}
        <div className="sheet-grab" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title">会话设置</div>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="关闭" title="关闭">
            {closeIcon}
          </button>
        </div>
        <div className="sheet-body">
          {session ? (
            <div className="sheet-session">
              <div className="sheet-session-title">{session.title || '未命名会话'}</div>
              <div className="sheet-session-meta">
                {session.profileId ? <span className="sheet-pill">{session.profileId}</span> : null}
                {session.activeModel ? <span className="sheet-model">{session.activeModel}</span> : null}
              </div>
            </div>
          ) : (
            <div className="sheet-note">当前未打开会话,以下设置写入可能不会生效。</div>
          )}
          <div className="sheet-section">
            <div className="sheet-section-title">模式</div>
            <div className="sheet-mode-chips" role="group" aria-label="模式">
              {modes.length === 0 ? (
                <span className="sheet-faint-note">尚未收到模式列表。</span>
              ) : (
                modes.map((mode) => (
                  <button
                    type="button"
                    key={mode.id}
                    className={`sheet-mode-chip${mode.id === modeId ? ' sheet-mode-current' : ''}`}
                    disabled={busy}
                    aria-pressed={mode.id === modeId}
                    onClick={() => onSetMode(mode.id)}
                  >
                    {mode.label}
                  </button>
                ))
              )}
            </div>
          </div>
          <div className="sheet-section">
            <div className="sheet-section-title">配置</div>
            {configOptions.length === 0 ? (
              <span className="sheet-faint-note">尚未收到配置项。</span>
            ) : (
              <div className="sheet-cfg-list">
                {configOptions.map((option) => (
                  <button
                    type="button"
                    key={option.id}
                    className="sheet-cfg-row"
                    disabled={busy}
                    aria-haspopup="dialog"
                    onClick={(e) => {
                      pickerOpenerRef.current = e.currentTarget;
                      setPickerOption(option);
                    }}
                  >
                    <span className="sheet-cfg-main">
                      <span className="sheet-cfg-label">{option.label}</span>
                    </span>
                    <span className="sheet-cfg-chip">{currentValueLabel(option)}</span>
                    <span className="sheet-cfg-chev" aria-hidden="true">
                      {chevronIcon}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="sheet-section">
            <div className="sheet-section-title">可用指令</div>
            {availableCommands.length === 0 ? (
              <span className="sheet-faint-note">尚未收到 available_commands_update。</span>
            ) : (
              <div className="sheet-cmd-list">
                {availableCommands.map((command) => (
                  <div key={command} className="sheet-cmd-row">
                    <code>{command}</code>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
        {pickerOption ? (
          <>
            <div className="sheet-picker-scrim" onClick={() => setPickerOption(null)} aria-hidden="true" />
            <div
              className="sheet-picker"
              role="dialog"
              aria-label={`选择${pickerOption.label}`}
              ref={pickerRef}
              tabIndex={-1}
            >
              <div className="sheet-picker-title">{pickerOption.label}</div>
              <div className="sheet-picker-list">
                {pickerOption.values.length === 0 ? (
                  <div className="sheet-picker-empty">暂无可选值</div>
                ) : (
                  pickerOption.values.map((value) => (
                    <button
                      type="button"
                      key={value.id}
                      className="sheet-picker-item"
                      disabled={busy}
                      aria-pressed={value.id === pickerOption.currentId}
                      onClick={() => handlePick(pickerOption.id, value.id)}
                    >
                      <span className="sheet-picker-label">{value.label}</span>
                      {value.id === pickerOption.currentId ? (
                        <span className="sheet-picker-check" aria-hidden="true">
                          {checkIcon}
                        </span>
                      ) : null}
                    </button>
                  ))
                )}
              </div>
            </div>
          </>
        ) : null}
      </section>
    </>
  );
}

export default SettingsSheet;
