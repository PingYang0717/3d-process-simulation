import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

// VITE_ISOLATE=1 npm run dev：送出跨來源隔離的兩個標頭，本機測共用模式（SharedArrayBuffer）。正式部署不需要。
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', 'VITE_');
  const isolate = env.VITE_ISOLATE === '1';
  const headers = isolate ? { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' } : undefined;
  return {
    plugins: [react()],
    server: { headers },
    preview: { headers },
    // 擁有者 Worker 裡再起幫手 Worker：要用 ES module 格式才能拆包
    worker: { format: 'es' },
    build: {
      rollupOptions: {
        input: { main: 'index.html', bench: 'bench/index.html' },
        output: {
          // three 只有載入檔案後的 3D／切面會用到（views.lazy.tsx），antd 另外一包方便快取
          manualChunks: {
            three: ['three', 'three-mesh-bvh'],
            antd: ['antd', '@ant-design/icons'],
          },
        },
      },
    },
  };
});
