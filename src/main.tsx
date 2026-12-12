import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { App, ConfigProvider } from 'antd';
import zhTW from 'antd/locale/zh_TW';
import { theme } from './ui/theme';
import './styles.css';

const Page = lazy(() => import('./pages/Section3D'));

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
