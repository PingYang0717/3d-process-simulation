// 傳輸（plan v24 §3.2）：同一份擁有者與幫手的程式可以跑在瀏覽器 Worker、Node 的 worker_threads，或同一條執行緒（對照用）。
export interface Port {
  post(msg: unknown, transfer?: Transferable[]): void;
  onMessage(fn: (msg: unknown) => void): void;
  close?(): void;
}

/** 瀏覽器：Worker（主執行緒那一端）或 Worker 裡的 self。 */
export function webPort(w: { postMessage(m: unknown, t?: Transferable[]): void; addEventListener(t: 'message', fn: (e: MessageEvent) => void): void; terminate?(): void }): Port {
  return {
    post: (m, t) => w.postMessage(m, t ?? []),
    onMessage: (fn) => w.addEventListener('message', (e: MessageEvent) => fn(e.data)),
    close: () => w.terminate?.(),
  };
}

/** Node 的 worker_threads（Worker 或 parentPort）。 */
export function nodePort(w: { postMessage(m: unknown, t?: readonly unknown[]): void; on(t: 'message', fn: (m: unknown) => void): void; terminate?(): unknown }): Port {
  return {
    post: (m, t) => w.postMessage(m, (t ?? []) as unknown[]),
    onMessage: (fn) => w.on('message', fn),
    close: () => void w.terminate?.(),
  };
}

/** 同一條執行緒的一對：a.post 送到 b、b.post 送到 a（非同步、不複製）。 */
export function inlinePair(): [Port, Port] {
  const fa: ((m: unknown) => void)[] = [];
  const fb: ((m: unknown) => void)[] = [];
  const later = (fns: ((m: unknown) => void)[], m: unknown) => setTimeout(() => fns.forEach((f) => f(m)), 0);
  return [
    { post: (m) => later(fb, m), onMessage: (f) => void fa.push(f) },
    { post: (m) => later(fa, m), onMessage: (f) => void fb.push(f) },
  ];
}

/** 讓出：讓訊息（取消、唯讀查詢）有機會進來。MessageChannel 比 setTimeout(0) 快（瀏覽器的 setTimeout 有 4 ms 的下限）。 */
let ch: MessageChannel | null = null;
const waiting: (() => void)[] = [];
export function tick(): Promise<void> {
  // Node：MessagePort 一次會連續處理最多 1,000 則訊息才回到事件迴圈，用 MessageChannel 一直讓出時，
  // parentPort 進來的取消與查詢會被餓死（plan v25 工作包 5 發現）。setImmediate 每次都會先處理 I/O 與其他 port。
  const si = (globalThis as { setImmediate?: (f: () => void) => unknown }).setImmediate;
  if (si) return new Promise((r) => si(r));
  if (typeof MessageChannel === 'undefined') return new Promise((r) => setTimeout(r, 0));
  if (!ch) {
    ch = new MessageChannel();
    ch.port1.onmessage = () => waiting.shift()?.();
    // Node：不要讓這個 port 撐住程序
    (ch.port1 as unknown as { unref?: () => void }).unref?.();
    (ch.port2 as unknown as { unref?: () => void }).unref?.();
  }
  return new Promise((r) => {
    waiting.push(r);
    ch!.port2.postMessage(0);
  });
}
