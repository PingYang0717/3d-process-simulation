// 瀏覽器裡的基準量測（plan v24 W5）：用真正的擁有者與幫手 Worker 跑同一組操作，顯示各階段毫秒與記憶體。
import { VoxelClient } from '../src/core/client';
import { MATERIALS } from '../src/core/demo';
import type { PushOp, Vec3 } from '../src/core/types';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const OPS: { name: string; mat: number; op: { kind: 'push' | 'translate'; dir: Vec3; n: number } }[] = [
  { name: 'Poly 外推 1', mat: 6, op: { kind: 'push', dir: [0, -1, 0], n: 1 } },
  { name: 'fin 外推 1', mat: 3, op: { kind: 'push', dir: [0, -1, 0], n: 1 } },
  { name: 'fin 平移 1', mat: 3, op: { kind: 'translate', dir: [1, 0, 0], n: 1 } },
  { name: 'fin 側面外推 3', mat: 3, op: { kind: 'push', dir: [1, 0, 0], n: 3 } },
];

const iso = (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
$('env').textContent = `核心數 ${navigator.hardwareConcurrency}；跨來源隔離 ${iso ? '有（可用共用模式）' : '沒有（共用模式會退回複製模式）'}`;

const log = (s: string) => ($('log').textContent += s + '\n');
const rows: string[][] = [];
function row(cells: (string | number)[]) {
  rows.push(cells.map(String));
  $('out').innerHTML = `<tr><th>項目</th><th>合計 ms</th><th>細項</th></tr>` + rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('');
}
const median = (a: number[]) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];

$('run').onclick = async () => {
  ($('run') as HTMLButtonElement).disabled = true;
  rows.length = 0;
  $('log').textContent = '';
  const shared = ($('mode') as HTMLSelectElement).value === 'shared';
  const hv = ($('helpers') as HTMLSelectElement).value;
  const demo = Number(($('demo') as HTMLSelectElement).value) as 1 | 2;
  const scale = Number(($('scale') as HTMLSelectElement).value);
  const reps = Number(($('reps') as HTMLSelectElement).value);
  try {
    const c = VoxelClient.browser({ shared, helpers: hv === 'auto' ? undefined : Number(hv) });
    const r = await c.ready;
    log(`擁有者起來了：${r.shared ? '共用' : '複製'}模式、幫手 ${r.helpers} 個`);
    let meshes = 0;
    let quads = 0;
    c.on('meshes', (e) => {
      meshes += e.chunks.length;
      for (const m of e.chunks) quads += m.quads;
    });
    let t0 = performance.now();
    let structsAt = 0;
    let voxelsAt = 0;
    let meshedAt = 0;
    const off = c.on('structs', () => (structsAt = performance.now() - t0));
    const offS = c.on('state', (e) => {
      if (e.voxelsReady && !voxelsAt) voxelsAt = performance.now() - t0;
    });
    const offM = c.on('meshes', (e) => {
      if (e.layer === 'main' && e.final && voxelsAt && !meshedAt) meshedAt = performance.now() - t0;
    });
    const info = await c.load({ demo, scale }, MATERIALS, (p) => log(`  ${p.phase} ${p.done}/${p.total}`));
    const loadMs = performance.now() - t0;
    await c.idle();
    off();
    offS();
    offM();
    row([`載入 ×${scale}（${info.dims.join('×')}）`, loadMs.toFixed(0), Object.entries(info.ms).map(([k, v]) => `${k} ${v.toFixed(0)}`).join('、') + `；結構清單 ${structsAt.toFixed(0)} ms`]);
    row(['全量網格（磚建好 → main 圖層送完）', (meshedAt - voxelsAt).toFixed(0), `${meshes} 個網格塊、${quads.toLocaleString()} 個矩形、約 ${((quads * 52) / 2 ** 20).toFixed(1)} MB`]);
    const comps = c.structs();
    for (const b of OPS) {
      const key = comps.find((s) => s.mat === b.mat)?.key;
      if (!key) continue;
      const tot: number[] = [];
      let last: Record<string, number> = {};
      for (let i = 0; i < reps; i++) {
        t0 = performance.now();
        const res = await c.apply({ ...b.op, keys: [key] } as PushOp);
        await c.idle();
        tot.push(performance.now() - t0);
        last = res.ms;
        await c.undo();
        await c.idle();
      }
      row([b.name, median(tot).toFixed(0), `算規則 ${last.rules?.toFixed(0)}、提交 ${last.commit?.toFixed(0)}、名牌 ${last.struct?.toFixed(0)}、歷史 ${last.history?.toFixed(0)}（含網格送完；${reps} 次取中位數）`]);
    }
    const m = (await c.metrics()) as { bytes: number; used: number; pool: { jobs: number; ms: Record<string, number> } };
    const heap = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    row(['記憶體', '', `資料池 ${(m.bytes / 2 ** 20).toFixed(0)} MB（使用中 ${m.used} 個槽位）${heap ? `；主執行緒 JS heap ${(heap.usedJSHeapSize / 2 ** 20).toFixed(0)} MB` : ''}`]);
    row(['幫手工作', m.pool.jobs, Object.entries(m.pool.ms).map(([k, v]) => `${k} ${v.toFixed(0)} ms`).join('、')]);
    c.dispose();
  } catch (e) {
    log(`失敗：${(e as Error).message}`);
  }
  ($('run') as HTMLButtonElement).disabled = false;
};
