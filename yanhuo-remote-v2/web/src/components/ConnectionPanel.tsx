import type { FormEvent } from 'react';
import { ErrorBox } from './ErrorBox';

interface ConnectionPanelProps {
  relayUrl: string;
  ownerToken: string;
  loading: boolean;
  dirty: boolean;
  hasActiveSettings: boolean;
  notice?: string;
  error?: string;
  onRelayUrlChange: (value: string) => void;
  onOwnerTokenChange: (value: string) => void;
  onUseCurrentOrigin: () => void;
  onSaveAndLoad: () => void;
  onClear: () => void;
}

export function ConnectionPanel({
  relayUrl,
  ownerToken,
  loading,
  dirty,
  hasActiveSettings,
  notice,
  error,
  onRelayUrlChange,
  onOwnerTokenChange,
  onUseCurrentOrigin,
  onSaveAndLoad,
  onClear,
}: ConnectionPanelProps) {
  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onSaveAndLoad();
  }

  return (
    <section className="card connection-card" aria-labelledby="connection-title">
      <div className="card-title-row">
        <div>
          <p className="eyebrow">连接</p>
          <h2 id="connection-title">Relay 与 Owner Token</h2>
        </div>
        <span className={hasActiveSettings ? 'pill success' : 'pill neutral'}>{hasActiveSettings ? '已保存' : '未连接'}</span>
      </div>

      <form onSubmit={handleSubmit} noValidate>
        <label className="field">
          <span>Relay URL</span>
          <input
            value={relayUrl}
            onChange={(event) => onRelayUrlChange(event.target.value)}
            placeholder="http://127.0.0.1:4735"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            required
          />
        </label>
        <button className="link-button" type="button" onClick={onUseCurrentOrigin}>
          使用当前页面地址
        </button>

        <label className="field">
          <span>Owner Token</span>
          <input
            value={ownerToken}
            onChange={(event) => onOwnerTokenChange(event.target.value)}
            placeholder="yh_owner_…"
            type="password"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            required
          />
        </label>

        <p className="security-note">Token 会按 M0 要求以明文保存在此浏览器的 localStorage 中；请勿在共享设备上保存。</p>

        {dirty && hasActiveSettings ? <div className="warning-box">连接信息已修改。请重新“保存并加载主机”后再调用 RPC。</div> : null}
        {notice ? <div className="success-box">{notice}</div> : null}
        <ErrorBox title="连接信息错误" message={error} />

        <div className="button-row">
          <button className="button primary" type="submit" disabled={loading}>
            {loading ? '连接中…' : '保存并加载主机'}
          </button>
          <button className="button secondary" type="button" onClick={onClear} disabled={loading}>
            清除保存信息
          </button>
        </div>
      </form>
    </section>
  );
}
