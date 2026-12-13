import type { AppUpdateSnapshot } from '../lib/appUpdater';
import './UpdateBanner.css';

export interface UpdateBannerProps {
  snapshot: AppUpdateSnapshot;
  onRefreshWeb: () => void;
  onDismissWeb: () => void;
  onDismissApk: () => void;
}

function changelogText(value: string | undefined): string {
  const text = value?.trim() ?? '';
  return text || '本次更新包含稳定性与体验改进。';
}

/** 云端更新入口。Web 更新是非侵入底部条;强制 APK 升级才是整页遮罩。 */
export function UpdateBanner({ snapshot, onRefreshWeb, onDismissWeb, onDismissApk }: UpdateBannerProps) {
  const apk = snapshot.apk ?? null;
  if (snapshot.apkBlocking && apk) {
    return (
      <div className="update-blocking" role="alertdialog" aria-modal="true" aria-labelledby="update-blocking-title">
        <div className="update-blocking-card">
          <div className="update-blocking-kicker">需要升级</div>
          <h2 id="update-blocking-title">当前版本已无法继续使用</h2>
          <p className="update-copy">
            请升级到烟火远程 {apk.versionName}（版本 {apk.versionCode}）后继续。
          </p>
          <pre className="update-changelog">{changelogText(apk.changelog)}</pre>
          {snapshot.apkDownloadUrl ? (
            <a className="update-primary update-link" href={snapshot.apkDownloadUrl} rel="noopener noreferrer">
              下载并安装新版本
            </a>
          ) : null}
        </div>
      </div>
    );
  }

  if (!snapshot.webUpdateAvailable && !snapshot.apkUpdateAvailable) {
    return null;
  }

  return (
    <div className="update-stack" aria-live="polite">
      {snapshot.apkUpdateAvailable && apk ? (
        <section className="update-card" aria-label="Android 应用更新">
          <div className="update-card-main">
            <div className="update-title">发现新版 App {apk.versionName}</div>
            <div className="update-desc">版本 {apk.versionCode} · {changelogText(apk.changelog)}</div>
          </div>
          <div className="update-actions">
            {snapshot.apkDownloadUrl ? (
              <a className="update-primary update-link" href={snapshot.apkDownloadUrl} rel="noopener noreferrer">
                下载
              </a>
            ) : null}
            <button type="button" className="update-secondary" onClick={onDismissApk}>
              稍后
            </button>
          </div>
        </section>
      ) : null}
      {snapshot.webUpdateAvailable ? (
        <section className="update-card update-card-web" aria-label="云端页面更新">
          <div className="update-card-main">
            <div className="update-title">云端有新版本</div>
            <div className="update-desc">{snapshot.webUpdateReady ? '已准备好，刷新后立即生效。' : '正在后台准备，点击刷新会完成更新。'}</div>
          </div>
          <div className="update-actions">
            <button type="button" className="update-primary" onClick={onRefreshWeb}>
              点击刷新
            </button>
            <button type="button" className="update-secondary" aria-label="暂不更新" onClick={onDismissWeb}>
              稍后
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
