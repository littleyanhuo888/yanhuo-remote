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

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  // 尽早注册/安装 SW;版本比较、更新横幅与 SKIP_WAITING 由 AppUpdater 统一负责。
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((error: unknown) => {
      console.warn('service worker registration failed', error);
    });
  });
}
