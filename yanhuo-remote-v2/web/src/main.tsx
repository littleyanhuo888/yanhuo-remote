import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import './styles/tokens.css';
import './app.css';

// 根级错误边界(P0-2):任何渲染异常都不再清空 #root 造成整页黑屏,
// 而是降级为带「重试/刷新」按钮的错误面板。
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

// ── PWA 更新提示:检测到新 SW 时页面底部出现提示条,点击刷新 ──
// App.tsx / app.css 不动,提示条样式全部内联,颜色只用 var(--*) 令牌。
function showUpdateToast() {
  if (document.getElementById('app-update-toast')) return;
  const toast = document.createElement('div');
  toast.id = 'app-update-toast';
  toast.setAttribute('role', 'button');
  toast.tabIndex = 0;
  toast.textContent = '有新版本,点击刷新';
  Object.assign(toast.style, {
    position: 'fixed',
    left: '16px',
    right: '16px',
    bottom: 'calc(12px + env(safe-area-inset-bottom))',
    zIndex: '100',
    height: '44px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: 'var(--elev)',
    color: 'var(--fg)',
    border: '1px solid var(--border)',
    borderRadius: '12px',
    fontSize: '14px',
    fontWeight: '500',
    cursor: 'pointer',
    opacity: '0',
    transform: 'translateY(8px)',
    transition: 'opacity 200ms ease-out, transform 200ms ease-out',
  });
  const reload = () => window.location.reload();
  toast.addEventListener('click', reload);
  toast.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      reload();
    }
  });
  document.body.appendChild(toast);
  requestAnimationFrame(() => {
    toast.style.opacity = '1';
    toast.style.transform = 'translateY(0)';
  });
  window.setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(8px)';
    window.setTimeout(() => toast.remove(), 220);
  }, 5000);
}

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    window.addEventListener('app-update-available', showUpdateToast);

    navigator.serviceWorker
      .register('/sw.js')
      .then((registration) => {
        // 场景一:打开页面时已存在等待激活的新 SW(上次提示过但没刷新)
        if (registration.waiting && navigator.serviceWorker.controller) {
          window.dispatchEvent(new CustomEvent('app-update-available'));
        }
        // 场景二:本次会话内发现新 SW(updatefound → installed)
        registration.addEventListener('updatefound', () => {
          const installing = registration.installing;
          if (!installing) return;
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              window.dispatchEvent(new CustomEvent('app-update-available'));
            }
          });
        });
      })
      .catch((error: unknown) => {
        console.warn('service worker registration failed', error);
      });

    // 场景三:新 SW 已接管(skipWaiting + claim → controllerchange)
    let sawController = navigator.serviceWorker.controller !== null;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!sawController) {
        sawController = true; // 首次激活,不是版本更新
        return;
      }
      window.dispatchEvent(new CustomEvent('app-update-available'));
    });
  });
}
