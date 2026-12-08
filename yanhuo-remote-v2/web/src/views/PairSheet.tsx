import { useEffect, useState } from 'react';
import type { ConnectionSettings } from '../lib/api';
import { createPairingCode, toErrorMessage } from '../lib/api';
import { formatDateTime } from '../lib/format';
import type { PairingCode } from '../lib/types';

export interface PairSheetProps {
  open: boolean;
  settings: ConnectionSettings;
  onClose: () => void;
}

/** 配对弹层:向 relayd 申请一次性配对码,hostd 侧用 CLI 完成配对。 */
export function PairSheet({ open, settings, onClose }: PairSheetProps) {
  const [code, setCode] = useState<PairingCode | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (open) {
      setCode(null);
      setError(undefined);
      setCreating(false);
    }
  }, [open]);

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

  const generate = async (): Promise<void> => {
    setCreating(true);
    setError(undefined);
    try {
      setCode(await createPairingCode(settings));
    } catch (cause) {
      setError(toErrorMessage(cause));
    } finally {
      setCreating(false);
    }
  };

  return (
    <>
      <div className="app-sheet-backdrop" onClick={onClose} />
      <div className="app-sheet" role="dialog" aria-modal="true" aria-label="配对新主机">
        <div className="app-sheet-head">
          <span className="app-sheet-title">配对新主机</span>
          <button type="button" className="app-sheet-close hit" aria-label="关闭" onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
        {error ? <p className="app-sheet-error">{error}</p> : null}
        {code ? (
          <>
            <div className="pair-code" aria-live="polite">
              {code.code}
            </div>
            <p className="pair-meta">有效期至 {formatDateTime(code.expiresAt)}</p>
            <p className="pair-tip">
              在目标电脑上运行:
              <br />
              <code>hostd --relay {'{Relay 地址}'} --pair {code.code} --name 我的电脑</code>
            </p>
            <button type="button" className="app-btn app-btn-ghost" onClick={() => void generate()} disabled={creating}>
              {creating ? '生成中…' : '重新生成配对码'}
            </button>
          </>
        ) : (
          <>
            <p className="pair-tip">
              生成一次性 8 位配对码,然后在 Windows 主机上运行 hostd 完成配对。配对码一次有效,过期可重新生成。
            </p>
            <button type="button" className="app-btn" onClick={() => void generate()} disabled={creating}>
              {creating ? '生成中…' : '生成配对码'}
            </button>
          </>
        )}
      </div>
    </>
  );
}

export default PairSheet;
