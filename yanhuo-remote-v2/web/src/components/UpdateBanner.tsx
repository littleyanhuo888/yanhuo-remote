import type { CSSProperties } from 'react';
import type { AppUpdateState } from '../lib/appUpdater';
import { downloadApk } from '../lib/appUpdater';

export interface UpdateBannerProps {
  state: AppUpdateState | null;
  onRefresh: () => void;
  onDismiss: () => void;
}

const overlayStyle: CSSProperties = {
  position: 'fixed',
  inset: 0,
  zIndex: 120,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: '24px',
  background: 'rgba(0,0,0,0.6)',
  backdropFilter: 'blur(2px)',
};

const cardStyle: CSSProperties = {
  width: '100%',
  maxWidth: '360px',
  background: 'var(--elev)',
  color: 'var(--fg)',
  border: '1px solid var(--border)',
  borderRadius: '16px',
  padding: '20px',
  display: 'flex',
  flexDirection: 'column',
  gap: '12px',
};

const buttonStyle: CSSProperties = {
  height: '42px',
  borderRadius: '10px',
  border: '1px solid var(--border)',
  background: 'var(--accent, var(--fg))',
  color: 'var(--accent-fg, var(--bg))',
  fontSize: '14px',
  fontWeight: 600,
  cursor: 'pointer',
};

export function UpdateBanner({ state, onRefresh, onDismiss }: UpdateBannerProps) {
  if (!state) {
    return null;
  }
  const apk = state.apk;
  if (state.forced && apk) {
    return (
      <div style={overlayStyle} role="dialog" aria-modal="true" aria-label="必须更新">
        <div style={cardStyle}>
          <strong style={{ fontSize: '17px' }}>需要更新才能继续使用</strong>
          <span style={{ color: 'var(--muted)', fontSize: '13px', lineHeight: 1.5 }}>
            当前版本 {apk.versionName}（{state.nativeVersionCode}）已低于云端要求的最低版本。请下载安装新版 APK。
          </span>
          {apk.changelog ? (
            <span style={{ color: 'var(--fg)', fontSize: '13px', lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>{apk.changelog}</span>
          ) : null}
          <button type="button" style={buttonStyle} onClick={() => downloadApk(apk)}>
            下载更新 APK
          </button>
        </div>
      </div>
    );
  }
  if (state.apkUpdate && apk) {
    return (
      <div style={overlayStyle} role="dialog" aria-modal="true" aria-label="发现新版本">
        <div style={cardStyle}>
          <strong style={{ fontSize: '17px' }}>发现新版本 {apk.versionName}</strong>
          <span style={{ color: 'var(--muted)', fontSize: '13px', lineHeight: 1.5 }}>
            当前原生版本 {state.nativeVersionCode}，云端版本 {apk.versionCode}。
          </span>
          {apk.changelog ? (
            <span style={{ color: 'var(--fg)', fontSize: '13px', lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>{apk.changelog}</span>
          ) : null}
          <div style={{ display: 'flex', gap: '8px' }}>
            <button type="button" style={{ ...buttonStyle, flex: 1 }} onClick={() => downloadApk(apk)}>
              下载更新 APK
            </button>
            <button
              type="button"
              style={{ ...buttonStyle, flex: 1, background: 'transparent', color: 'var(--fg)' }}
              onClick={onDismiss}
            >
              稍后
            </button>
          </div>
        </div>
      </div>
    );
  }
  if (!state.webUpdate) {
    return null;
  }
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label="云端有新版本，点击立即刷新"
      onClick={onRefresh}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onRefresh();
        }
      }}
      style={{
        position: 'fixed',
        left: '16px',
        right: '16px',
        bottom: 'calc(12px + env(safe-area-inset-bottom))',
        zIndex: 110,
        minHeight: '44px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '8px',
        background: 'var(--elev)',
        color: 'var(--fg)',
        border: '1px solid var(--border)',
        borderRadius: '12px',
        fontSize: '14px',
        fontWeight: 500,
        cursor: 'pointer',
      }}
    >
      云端有新版本，点击立即刷新
    </div>
  );
}
