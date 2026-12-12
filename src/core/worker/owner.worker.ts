// 瀏覽器的擁有者 Worker 入口：等主執行緒送來 init（幫手數、是否用共用模式），再起幫手與擁有者。
import { Owner } from './owner';
import { InlinePool, WorkerPool, helperCount } from './pool';
import { type Port, webPort } from './transport';

const scope = self as unknown as Parameters<typeof webPort>[0];
const first = (e: MessageEvent) => {
  const init = (e.data as { init?: { shared?: boolean; helpers?: number } }).init;
  if (!init) return;
  self.removeEventListener('message', first);
  const canShare = typeof SharedArrayBuffer !== 'undefined' && (self as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
  const shared = (init.shared ?? canShare) && canShare;
  const n = init.helpers ?? helperCount(navigator.hardwareConcurrency || 4);
  console.info(
    shared
      ? `[體素] 共用模式（SharedArrayBuffer）：幫手直接讀資料池；幫手 ${Math.max(1, n)} 個`
      : `[體素] 複製模式：${canShare ? '網址指定 shared=0' : '頁面沒有跨來源隔離（crossOriginIsolated 為 false）'}，幫手拿到的是複製的資料；幫手 ${Math.max(1, n)} 個`,
  );
  new Owner(webPort(scope), {
    shared,
    makePool: (slots) => {
      if (n <= 0) return new InlinePool(slots);
      const ports: Port[] = [];
      for (let i = 0; i < n; i++) ports.push(webPort(new Worker(new URL('./helper.worker.ts', import.meta.url), { type: 'module', name: `helper-${i}` })));
      return new WorkerPool(ports, slots);
    },
  });
  self.postMessage({ ready: { shared, helpers: Math.max(1, n) } });
};
self.addEventListener('message', first);
