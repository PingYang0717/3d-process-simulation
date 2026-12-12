import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

// 跨來源隔離的兩個標頭：開了才能用共用模式（SharedArrayBuffer，幫手直接讀資料池；plan v25 工作包 7）。
// 正式部署建議開啟（見 README「部署」）；沒開時自動退回複製模式。
// vite preview 一律送；vite dev 用 VITE_ISOLATE=1 npm run dev 切換（開發時載入外部資源比較不受限）。
const ISOLATION_HEADERS = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', 'VITE_');
  const isolate = env.VITE_ISOLATE === '1';
  return {
    plugins: [react()],
    server: { headers: isolate ? ISOLATION_HEADERS : undefined },
    preview: { headers: ISOLATION_HEADERS },
    // 擁有者 Worker 裡再起幫手 Worker：要用 ES module 格式才能拆包
    worker: { format: 'es' },
    build: {
      rollupOptions: {
        input: { main: 'index.html', bench: 'bench/index.html' },
        output: {
          // three 只有載入檔案後的 3D／切面會用到（views.lazy.tsx），antd 另外一包方便快取
          manualChunks: {
            three: ['three'],
            antd: ['antd', '@ant-design/icons'],
          },
        },
      },
    },
  };
});
