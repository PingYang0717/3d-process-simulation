// 筆電量測頁（plan v24 W5；plan v25 工作包 10；plan v26 W0）：用真正的擁有者與幫手 Worker 跑載入、量測操作與拖曳情境，
// 每個操作記回覆時間、最後一個 main 圖層網格送達的時間、long task 與記憶體；結果以 JSON 顯示並可下載。
import { VoxelClient } from '../src/core/client';
import { MATERIALS } from '../src/core/demo';
import type { Comp, PushOp, Vec3 } from '../src/core/types';
import { DRAG_OPS, dragText, simulateDrag } from './dragSim';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
type BenchOp = { name: string; mat: number; op: { kind: 'push' | 'translate'; dir: Vec3; n: number } };
/** 簡單範例：和 scripts/checks/cases.ts 的 BENCH_OPS 相同（那個檔案帶 Node 的東西，這裡不匯入），加上 fin 側面外推 8。 */
const OPS: BenchOp[] = [
  { name: 'Poly 外推 1', mat: 6, op: { kind: 'push', dir: [0, -1, 0], n: 1 } },
  { name: 'fin 外推 1', mat: 3, op: { kind: 'push', dir: [0, -1, 0], n: 1 } },
  { name: 'fin 平移 1', mat: 3, op: { kind: 'translate', dir: [1, 0, 0], n: 1 } },
  { name: 'fin 側面外推 3', mat: 3, op: { kind: 'push', dir: [1, 0, 0], n: 3 } },
  { name: 'fin 平移 8', mat: 3, op: { kind: 'translate', dir: [1, 0, 0], n: 8 } },
  { name: 'fin 側面外推 8', mat: 3, op: { kind: 'push', dir: [1, 0, 0], n: 8 } },
];
/** 複雜範例（和 scripts/bench.ts 的 COMPLEX_OPS 相同）：mat 0＝所有結構裡最大的。 */
const COMPLEX_OPS: BenchOp[] = [
  { name: '最大結構 外推 8', mat: 0, op: { kind: 'push', dir: [0, -1, 0], n: 8 } },
  { name: '最大結構 平移 8', mat: 0, op: { kind: 'translate', dir: [1, 0, 0], n: 8 } },
  { name: '最大結構 內縮 4', mat: 0, op: { kind: 'push', dir: [0, -1, 0], n: -4 } },
];
const keyFor = (comps: Comp[], mat: number) => (mat ? comps.find((s) => s.mat === mat)?.key : [...comps].filter((s) => s.mat !== 0).sort((p, q) => q.count - p.count)[0]?.key);

const iso = (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
$('env').textContent = `核心數 ${navigator.hardwareConcurrency}；跨來源隔離 ${iso ? '有（可用共用模式）' : '沒有（共用模式會退回複製模式）'}`;

const log = (s: string) => ($('log').textContent += s + '\n');
const rows: string[][] = [];
function row(cells: (string | number)[]) {
  rows.push(cells.map(String));
  $('out').innerHTML = `<tr><th>項目</th><th>回覆 ms</th><th>網格送達 ms</th><th>細項</th></tr>` + rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('');
}
const median = (a: number[]) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
const r1 = (v: number) => Math.round(v * 10) / 10;

/** long task（Chrome 系才有；沒有就記 null）：每段量測期間的個數、合計、最長。 */
const longTasks: { start: number; dur: number }[] = [];
let longTaskOk = false;
try {
  new PerformanceObserver((l) => {
    for (const e of l.getEntries()) longTasks.push({ start: e.startTime, dur: e.duration });
  }).observe({ type: 'longtask', buffered: false });
  longTaskOk = PerformanceObserver.supportedEntryTypes?.includes('longtask') ?? false;
} catch {
  longTaskOk = false;
}
function longTasksSince(t: number) {
  if (!longTaskOk) return null;
  const xs = longTasks.filter((e) => e.start >= t).map((e) => e.dur);
  return { count: xs.length, totalMs: r1(xs.reduce((a, b) => a + b, 0)), maxMs: r1(Math.max(0, ...xs)) };
}

/** 主執行緒 JS heap（Chrome 的 performance.memory）；跨來源隔離時另外試 measureUserAgentSpecificMemory（含 Worker）。 */
async function memory() {
  const heap = (performance as unknown as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }).memory;
  const out: Record<string, number | null> = { mainHeapMB: heap ? r1(heap.usedJSHeapSize / 2 ** 20) : null, allMB: null };
  const m = (performance as unknown as { measureUserAgentSpecificMemory?: () => Promise<{ bytes: number }> }).measureUserAgentSpecificMemory;
  if (iso && m) {
    try {
      const r = await Promise.race([m.call(performance), new Promise<null>((res) => setTimeout(() => res(null), 3000))]);
      if (r) out.allMB = r1(r.bytes / 2 ** 20);
    } catch {
      /* 瀏覽器不給就算了 */
    }
  }
  return out;
}

let lastResult: unknown = null;

$('run').onclick = async () => {
  ($('run') as HTMLButtonElement).disabled = true;
  ($('download') as HTMLButtonElement).disabled = true;
  rows.length = 0;
  $('log').textContent = '';
  $('json').textContent = '';
  const mode = ($('mode') as HTMLSelectElement).value;
  const shared = mode === 'auto' ? iso : mode === 'shared';
  const hv = ($('helpers') as HTMLSelectElement).value;
  const demo = Number(($('demo') as HTMLSelectElement).value) as 1 | 2;
  const scale = Number(($('scale') as HTMLSelectElement).value);
  const reps = Number(($('reps') as HTMLSelectElement).value);
  const result: Record<string, unknown> = {
    at: new Date().toISOString(),
    userAgent: navigator.userAgent,
    cores: navigator.hardwareConcurrency,
    crossOriginIsolated: iso,
    longTaskSupported: longTaskOk,
    settings: { mode, helpers: hv, demo, scale, reps },
  };
  try {
    const c = VoxelClient.browser({ shared, helpers: hv === 'auto' ? undefined : Number(hv) });
    const r = await c.ready;
    result.shared = r.shared;
    result.helpers = r.helpers;
    log(`擁有者起來了：${r.shared ? '共用' : '複製'}模式、幫手 ${r.helpers} 個`);
    // plan v26 W3：閒置時的名牌對答案（量測操作之間有閒置 2 秒才會跑）
    const structChecks: { version: number; ok: boolean; detail: string }[] = [];
    result.structChecks = structChecks;
    c.on('structCheck', (e) => {
      structChecks.push({ version: e.version, ok: e.ok, detail: e.detail });
      if (!e.ok) log(`名牌對答案不一致：版本 ${e.version}；${e.detail}`);
    });
    let meshes = 0;
    let quads = 0;
    /** 最後一個 main 圖層網格送達的時間（performance.now()）。 */
    let lastMain = 0;
    c.on('meshes', (e) => {
      meshes += e.chunks.length;
      for (const m of e.chunks) quads += m.quads;
      if (e.layer === 'main' && (e.chunks.length || e.removed.length)) lastMain = performance.now();
    });
    let t0 = performance.now();
    let structsAt = 0;
    let voxelsAt = 0;
    const off = c.on('structs', () => (structsAt = performance.now() - t0));
    const offS = c.on('state', (e) => {
      if (e.voxelsReady && !voxelsAt) voxelsAt = performance.now() - t0;
    });
    const info = await c.load({ demo, scale }, MATERIALS, (p) => log(`  ${p.phase} ${p.done}/${p.total}`));
    const loadMs = performance.now() - t0;
    await c.idle();
    off();
    offS();
    const meshedAt = lastMain - t0;
    result.load = {
      dims: info.dims,
      replyMs: r1(loadMs),
      structsMs: r1(structsAt),
      voxelsMs: r1(voxelsAt),
      lastMainMeshMs: r1(meshedAt),
      fullMeshMs: r1(meshedAt - voxelsAt),
      chunks: meshes,
      quads,
      ownerMs: Object.fromEntries(Object.entries(info.ms).map(([k, v]) => [k, r1(v)])),
      longTasks: longTasksSince(t0),
      memory: await memory(),
    };
    row([`載入 ×${scale}（${info.dims.join('×')}）`, loadMs.toFixed(0), meshedAt.toFixed(0), Object.entries(info.ms).map(([k, v]) => `${k} ${v.toFixed(0)}`).join('、') + `；結構清單 ${structsAt.toFixed(0)} ms；全量網格 ${(meshedAt - voxelsAt).toFixed(0)} ms（${meshes} 塊、${quads.toLocaleString()} 個矩形）`]);
    const comps = c.structs();
    const ops: unknown[] = [];
    result.ops = ops;
    for (const b of demo === 2 ? COMPLEX_OPS : OPS) {
      const key = keyFor(comps, b.mat);
      if (!key) continue;
      const runs: Record<string, unknown>[] = [];
      for (let i = 0; i < reps; i++) {
        lastMain = 0;
        t0 = performance.now();
        const res = await c.apply({ ...b.op, keys: [key] } as PushOp);
        const replyMs = performance.now() - t0;
        await c.idle();
        const idleMs = performance.now() - t0;
        runs.push({
          replyMs: r1(replyMs),
          lastMainMeshMs: lastMain ? r1(lastMain - t0) : null,
          idleMs: r1(idleMs),
          done: res.done,
          ownerMs: Object.fromEntries(Object.entries(res.ms).map(([k, v]) => [k, r1(v)])),
          longTasks: longTasksSince(t0),
        });
        await c.undo();
        await c.idle();
      }
      const reply = median(runs.map((x) => x.replyMs as number));
      const mesh = median(runs.map((x) => (x.lastMainMeshMs as number | null) ?? NaN));
      const lt = runs.map((x) => x.longTasks as { maxMs: number } | null);
      const last = runs[runs.length - 1].ownerMs as Record<string, number>;
      ops.push({ name: b.name, op: b.op, medianReplyMs: reply, medianLastMainMeshMs: mesh, runs, memory: await memory() });
      row([
        b.name,
        reply.toFixed(0),
        Number.isNaN(mesh) ? '—' : mesh.toFixed(0),
        `算規則 ${last.rules?.toFixed(0)}、提交 ${last.commit?.toFixed(0)}、名牌 ${last.struct?.toFixed(0)}、歷史 ${last.history?.toFixed(0)}` +
          (lt[0] ? `；long task 最長 ${Math.max(...lt.map((x) => x!.maxMs)).toFixed(0)} ms` : '') +
          `（${reps} 次取中位數）`,
      ]);
    }
    // 拖曳情境（只在簡單範例；改前的每格都送、W1 的手停才送各一次）
    if (demo === 1) {
      const drags: unknown[] = [];
      result.drag = drags;
      for (const op of DRAG_OPS)
        for (const legacy of [true, false]) {
          t0 = performance.now();
          const d = await simulateDrag(c, c.structs(), op, legacy);
          drags.push({ ...d, longTasks: longTasksSince(t0) });
          log(dragText(d));
          row([`拖曳：${op.name}（${legacy ? '每格都送' : '手停才送'}）`, d.releaseToReplyMs.toFixed(0), d.releaseToMainMeshMs.toFixed(0), `拖曳期間 previewTo ${d.previewRunsDuringDrag} 次、擁有者忙 ${d.ownerBusyDuringDragMs.toFixed(0)} ms（時間從放開算起）`]);
        }
    }
    const m = (await c.metrics()) as { bytes: number; used: number; pool: { jobs: number; ms: Record<string, number> }; owner?: Record<string, number> };
    result.owner = m.owner;
    const mem = await memory();
    result.memory = { poolMB: r1(m.bytes / 2 ** 20), usedSlots: m.used, ...mem };
    result.helperJobs = { jobs: m.pool.jobs, ms: Object.fromEntries(Object.entries(m.pool.ms).map(([k, v]) => [k, r1(v)])) };
    row(['記憶體', '', '', `資料池 ${(m.bytes / 2 ** 20).toFixed(0)} MB（使用中 ${m.used} 個槽位）${mem.mainHeapMB != null ? `；主執行緒 JS heap ${mem.mainHeapMB} MB` : ''}${mem.allMB != null ? `；整頁（含 Worker）${mem.allMB} MB` : ''}`]);
    row(['幫手工作', m.pool.jobs, '', Object.entries(m.pool.ms).map(([k, v]) => `${k} ${v.toFixed(0)} ms`).join('、')]);
    c.dispose();
  } catch (e) {
    result.error = (e as Error).message;
    log(`失敗：${(e as Error).message}`);
  }
  lastResult = result;
  $('json').textContent = JSON.stringify(result, null, 1);
  ($('run') as HTMLButtonElement).disabled = false;
  ($('download') as HTMLButtonElement).disabled = false;
};

$('download').onclick = () => {
  if (!lastResult) return;
  const blob = new Blob([JSON.stringify(lastResult, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `bench-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
