import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './theme/tokens.css';
import './theme/base.css';
import './theme/shell.css';
import './theme/ui.css';
import './theme/moments.css';
import { App } from './App';
import { ErrorBoundary } from './ui/ErrorBoundary';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

// 离线可用（§7）：仅正式构建注册，开发时交给 Vite HMR；APK 里产物本来就在包里，
// 再套一层运行期缓存只会让升级后的旧页面留在屏上，所以原生壳直接跳过。
import { isNative } from './core/native';

if (import.meta.env.PROD && !isNative() && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
