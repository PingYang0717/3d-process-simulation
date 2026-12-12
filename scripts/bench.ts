// 基準量測（plan v24 W0／W3／W5）：
//   npm run bench -- load [scale]     載入：建資料結構、結構標記
//   npm run bench -- step [scale]     四個基準操作：Poly 外推 1、fin 外推 1、fin 平移 1、fin 側面外推 3
//   npm run bench -- memory [scale]   資料結構佔的記憶體
// 參數：--core old|new|both（預設 both；new 在核心寫好之後才有）、--out 檔名（寫進 bench/）
import { writeFileSync, mkdirSync } from 'node:fs';
import { MATERIALS, demoVolume } from '../src/legacy/volume/volume';
import { matNameOf } from '../src/legacy/volume/ops';
import { applyOpCommit, applyOpPrepare } from '../src/legacy/volume/apply';
import { REF_PAD, type SimpleOp, refLoad, toLegacyOp } from './ref';
import { benchNew } from './benchNew';

const matName = matNameOf(MATERIALS);
const args = process.argv.slice(2);
const MODES = ['load', 'step', 'memory'] as const;
type Mode = (typeof MODES)[number];
const mode: Mode = (MODES as readonly string[]).includes(args[0]) ? (args[0] as Mode) : 'step';
const opt = (k: string, d: string) => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 ? args[i + 1] : d;
};
const scale = Number(args.find((a, i) => i > 0 && /^\d+$/.test(a) && !args[i - 1].startsWith('--')) ?? 3);
const core = opt('core', 'both');
const outName = opt('out', '');
const mb = (n: number) => +(n / 2 ** 20).toFixed(1);
const now = () => performance.now();

/** 四個基準操作（fin＝第一個 Si fin、Poly＝第一個 Poly-Si）。 */
export const BENCH_OPS: { name: string; pick: number; op: Omit<SimpleOp, 'keys'> }[] = [
  { name: 'Poly 外推 1', pick: 6, op: { kind: 'push', dir: [0, -1, 0], n: 1 } },
  { name: 'fin 外推 1', pick: 3, op: { kind: 'push', dir: [0, -1, 0], n: 1 } },
  { name: 'fin 平移 1', pick: 3, op: { kind: 'translate', dir: [1, 0, 0], n: 1 } },
  { name: 'fin 側面外推 3', pick: 3, op: { kind: 'push', dir: [1, 0, 0], n: 3 } },
];

const results: Record<string, unknown> = { mode, scale, at: new Date().toISOString() };

async function oldLoad() {
  const vol = demoVolume(scale);
  const t = now();
  const st = refLoad(vol, 24);
  const ms = now() - t;
  console.log(`[舊] 載入 ×${scale}（含外圍 24 格 ${(st.vol.data.length / 1e6).toFixed(1)} M 格）：結構標記 ${ms.toFixed(0)} ms，${st.L.comps.length} 個結構`);
  results.old = { labelMs: Math.round(ms), structs: st.L.comps.length };
}

async function oldStep() {
  const vol = demoVolume(scale);
  const base = refLoad(vol, 24);
  const out: Record<string, unknown>[] = [];
  for (const b of BENCH_OPS) {
    const st = { ...base, vol: { ...base.vol, data: base.vol.data.slice() }, L: { labels: base.L.labels.slice(), comps: base.L.comps }, keySeq: 1000 };
    const key = st.L.comps.find((c) => c.mat === b.pick)!.key;
    const op = toLegacyOp(st, { ...b.op, keys: [key] });
    const ctx = { orig: st.orig, matName, newKey: () => `c${st.keySeq++}` };
    let t = now();
    const prep = applyOpPrepare({ vol: st.vol, L: st.L }, op, ctx);
    const plan = now() - t;
    t = now();
    const r = applyOpCommit({ vol: st.vol, L: st.L }, prep, ctx);
    const commit = now() - t;
    const d = r.step.data;
    let changed = 0;
    if (d) for (let i = 0; i < d.before.length; i++) if (d.before[i] !== d.after[i]) changed++;
    const undoBytes = (d ? d.before.length + d.after.length : 0) + (r.step.labels ? (r.step.labels.before.length + r.step.labels.after.length) * 4 : 0);
    console.log(`[舊] ${b.name}：算規則 ${plan.toFixed(0)} ms、貼回＋結構 ${commit.toFixed(0)} ms；改了 ${changed.toLocaleString()} 格，復原紀錄 ${mb(undoBytes)} MB，做了 ${r.report.done} 格`);
    out.push({ name: b.name, planMs: Math.round(plan), commitMs: Math.round(commit), changed, undoMB: mb(undoBytes), done: r.report.done });
  }
  results.old = out;
}

async function oldMemory() {
  const vol = demoVolume(scale);
  const st = refLoad(vol, 24);
  const N = st.vol.data.length;
  // Worker：原始與目前各一份材質（1 B）＋結構編號（4 B），目前多一份差異（1 B）；主執行緒同樣一份
  const worker = N * (1 + 4) * 2 + N;
  const main = N * (1 + 4 + 1) + N * 5;
  console.log(`[舊] 記憶體 ×${scale}（${(N / 1e6).toFixed(1)} M 格）：Worker 約 ${mb(worker)} MB、主執行緒約 ${mb(main)} MB，合計 ${mb(worker + main)} MB（每格 ${((worker + main) / N).toFixed(0)} B）`);
  results.old = { voxels: N, workerMB: mb(worker), mainMB: mb(main), totalMB: mb(worker + main) };
}

if (core === 'old' || core === 'both') {
  if (mode === 'load') await oldLoad();
  else if (mode === 'step') await oldStep();
  else await oldMemory();
}
if (core === 'new' || core === 'both') {
  const r = await benchNew(mode, scale, args);
  if (r) results.new = r;
}
if (outName) {
  mkdirSync('bench', { recursive: true });
  writeFileSync(`bench/${outName}`, JSON.stringify(results, null, 2) + '\n');
  console.log(`→ bench/${outName}`);
}
void REF_PAD;
