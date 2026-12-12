import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { App, ConfigProvider } from 'antd';
import zhTW from 'antd/locale/zh_TW';
import { theme } from './ui/theme';
import './styles.css';

// ?core=old：載入凍結的舊版（src/legacy，整個陣列放在主執行緒的那一版），並排比較用。
const old = new URLSearchParams(location.search).get('core') === 'old';
const Page = old ? lazy(() => import('./legacy/Section3D')) : lazy(() => import('./pages/Section3D'));

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ConfigProvider theme={theme} locale={zhTW}>
      <App>
        <Suspense fallback={null}>
          <Page />
        </Suspense>
      </App>
    </ConfigProvider>
  </StrictMode>,
);
