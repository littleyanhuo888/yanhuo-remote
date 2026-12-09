import { useEffect, useState } from 'react';
import type { ConnectionSettings } from '../lib/api';

export interface ConnectSheetProps {
  open: boolean;
  settings: ConnectionSettings;
  onClose: () => void;
  onSave: (relayUrl: string, ownerToken: string) => void;
  onUseDemo: () => void;
}

/** 连接设置弹层:Relay 地址 + Owner Token,或切换回演示模式。 */
export function ConnectSheet({ open, settings, onClose, onSave, onUseDemo }: ConnectSheetProps) {
  const [relayUrl, setRelayUrl] = useState(settings.relayUrl);
  const [ownerToken, setOwnerToken] = useState(settings.ownerToken);

  useEffect(() => {
    if (open) {
      setRelayUrl(settings.relayUrl);
      setOwnerToken(settings.ownerToken);
    }
  }, [open, settings]);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeydown);
    return () => window.removeEventListener('keydown', onKeydown);
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  const valid = relayUrl.trim() !== '' && ownerToken.trim() !== '';
  let plaintextWarning = false;
  try {
    const parsed = new URL(relayUrl.trim());
    plaintextWarning = parsed.protocol === 'http:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost';
  } catch {
    plaintextWarning = false;
  }

  return (
    <>
      <div className="app-sheet-backdrop" onClick={onClose} />
      <div className="app-sheet" role="dialog" aria-modal="true" aria-label="连接设置">
        <div className="app-sheet-head">
          <span className="app-sheet-title">连接设置</span>
          <button type="button" className="app-sheet-close hit" aria-label="关闭" onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
        <label className="app-field">
          <span className="app-field-label">Relay 地址</span>
          <input
            className="app-field-input"
            value={relayUrl}
            placeholder="http://192.168.1.10:4735"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(event) => setRelayUrl(event.target.value)}
          />
        </label>
        <label className="app-field">
          <span className="app-field-label">Owner Token</span>
          <input
            className="app-field-input"
            value={ownerToken}
            type="password"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setOwnerToken(event.target.value)}
          />
        </label>
        {plaintextWarning ? (
          <div className="app-inline-warning" role="alert">
            当前 Relay 使用非本机明文 http://，Owner Token 与会话内容可能在局域网中暴露；仅建议在受信调试网络中临时使用，正式远程访问请改用 https://。
          </div>
        ) : null}
        <button type="button" className="app-btn" disabled={!valid} onClick={() => onSave(relayUrl.trim(), ownerToken.trim())}>
          保存并连接
        </button>
        <button type="button" className="app-btn app-btn-ghost" onClick={onUseDemo}>
          使用演示模式
        </button>
      </div>
    </>
  );
}

export default ConnectSheet;
