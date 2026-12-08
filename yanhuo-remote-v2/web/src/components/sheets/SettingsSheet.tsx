import { useEffect, useState } from 'react';
import type { SessionRecord } from '../../lib/types';
import type { ConfigOption } from '../../lib/viewModels';
import './sheets.css';

/**
 * 会话设置弹层(M1 设计 §6.1:modes + model/effort + 可用指令)。
 * 模式 chips / 配置行 / 值选择小卡(底部小卡)/ 指令清单全部走 props 回调;
 * busy 期间全部控件禁用,顶部出现 amber 2px 不定进度条。
 */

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

  /* 每次打开重置值选择小卡 */
  useEffect(() => {
    if (open) {
      setPickerOption(null);
    }
  }, [open]);

  /* Esc:优先关值选择小卡,其次关弹层 */
  useEffect(() => {
    if (!open) {
      return;
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key !== 'Escape') {
        return;
      }
      if (pickerOption !== null) {
        setPickerOption(null);
      } else {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, onClose, pickerOption]);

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
      <section className="sheet-root" role="dialog" aria-modal="true" aria-label="会话设置">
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
                    onClick={() => setPickerOption(option)}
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
            <div className="sheet-picker" role="dialog" aria-label={`选择${pickerOption.label}`}>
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
