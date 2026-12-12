// 新核心的量測（plan v24 W3 起）：load、step（StepMetrics）、memory。
import { MATERIALS, demoVolume } from '../src/legacy/volume/volume';
import { matNameOf } from '../src/legacy/volume/ops';
import { Doc } from '../src/core/doc';
import { buildTable } from '../src/core/store/build';
import { Pool } from '../src/core/store/pool';
import { Structures } from '../src/core/struct/graph';
import { BENCH_OPS } from './bench';
import { updateStats } from '../src/core/struct/update';

const matName = matNameOf(MATERIALS);
const mb = (n: number) => +(n / 2 ** 20).toFixed(1);

export async function benchNew(mode: string, scale: number, _args: string[]): Promise<unknown> {
  const vol = demoVolume(scale);
  const dims: [number, number, number] = [vol.X, vol.Y, vol.Z];
  if (mode === 'load') {
    const pool = new Pool();
    let t = performance.now();
    const table = buildTable(pool, vol.data, dims);
    const buildMs = performance.now() - t;
    const st = new Structures(pool, matName);
    t = performance.now();
    st.build(table);
    const labelMs = performance.now() - t;
    console.log(`[新] 載入 ×${scale}（${(vol.data.length / 1e6).toFixed(1)} M 格）：建磚 ${buildMs.toFixed(0)} ms、結構標記 ${labelMs.toFixed(0)} ms（單核），${st.order.length} 個結構，資料池 ${mb(pool.bytes())} MB`);
    return { buildMs: Math.round(buildMs), labelMs: Math.round(labelMs), structs: st.order.length, poolMB: mb(pool.bytes()) };
  }
  const doc = new Doc(matName);
  doc.load(vol.data, dims);
  if (mode === 'memory') {
    const used = doc.pool.used() * 4096;
    let labels = 0;
    // 名牌：每個一般磚的磚內名牌（第一次用到才算；這裡全部算出來）
    for (const c of doc.cur.cells) if (c >= 0) labels += (doc.st.labelsOf(c).local?.byteLength ?? 0) + doc.st.labelsOf(c).frags.length * 48;
    const owner = doc.st.owner.size * 40;
    const total = used + labels + owner + doc.cur.cells.byteLength;
    console.log(`[新] 記憶體 ×${scale}（${(vol.data.length / 1e6).toFixed(1)} M 格）：材質 ${mb(used)} MB、磚內名牌 ${mb(labels)} MB、片段歸屬約 ${mb(owner)} MB、磚表 ${mb(doc.cur.cells.byteLength)} MB，合計約 ${mb(total)} MB`);
    return { voxels: vol.data.length, materialMB: mb(used), labelsMB: mb(labels), ownerMB: mb(owner), totalMB: mb(total) };
  }
  const out: Record<string, unknown>[] = [];
  for (const b of BENCH_OPS) {
    const key = doc.st.list().find((c) => c.mat === b.pick)!.key;
    const t = performance.now();
    const r = doc.apply({ kind: b.op.kind as 'push' | 'translate', keys: [key], dir: b.op.dir!, n: b.op.n! });
    const total = performance.now() - t;
    const m = doc.metrics;
    const ratio = m.changedCells ? m.reads / m.changedCells : 0;
    console.log(
      `[新] ${b.name}：合計 ${total.toFixed(0)} ms（算規則 ${m.rulesMs.toFixed(0)}、提交 ${m.commitMs.toFixed(0)}、名牌 ${m.structMs.toFixed(0)}、歷史 ${m.historyMs.toFixed(0)}）；` +
        `讀 ${m.reads.toLocaleString()} 格／改 ${m.changedCells.toLocaleString()} 格（${ratio.toFixed(1)} 倍）、換 ${m.bricks} 塊磚、重看 ${m.frags} 個片段、復原紀錄 ${mb(m.undoBytes)} MB，做了 ${r.done} 格`,
    );
    console.log('    名牌各階段', Object.entries(updateStats.phases).map(([k, v]) => `${k}:${v.toFixed(0)}`).join(' '), `投票逐格 ${updateStats.voteCells}`);
    updateStats.phases = {};
    out.push({ name: b.name, totalMs: Math.round(total), ...Object.fromEntries(Object.entries(m).map(([k, v]) => [k, k.endsWith('Ms') ? Math.round(v) : v])), undoMB: mb(m.undoBytes), done: r.done });
    doc.undo();
  }
  return out;
}
