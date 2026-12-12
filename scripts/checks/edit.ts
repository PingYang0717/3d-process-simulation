// check edit（plan v24 W3）：新核心的推拉、內縮、平移、多選、預覽、復原／重做、重播，每一步和凍結的舊核心逐格比對。
import { MATERIALS, type Volume, demoVolume } from '../../src/legacy/volume/volume';
import { demoComplexVolume } from '../../src/legacy/volume/demoComplex';
import { matNameOf } from '../../src/legacy/volume/ops';
import { type RefState, type SimpleOp, refApply, refLoad } from '../ref';
import { Doc } from '../../src/core/doc';
import type { MoveOp } from '../../src/core/edit/engine';
import { PreviewSession } from '../../src/core/edit/session';
import { readBox } from '../../src/core/store/table';
import { checkInvariants } from '../../src/core/history/history';
import { runSync } from '../../src/core/edit/engine';
import { type Box, type Vec3, unionInto } from '../../src/core/types';
import { exportTable } from '../../src/core/io/export';
import { encodeVti } from '../../src/legacy/volume/vti';
import { encodeNpy } from '../../src/core/demo';
import { ok, pass, rng, section, time } from './util';

const matName = matNameOf(MATERIALS);
const DIRS: Vec3[] = [
  [0, -1, 0],
  [0, 1, 0],
  [-1, 0, 0],
  [1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
];

interface Snap {
  data: Uint8Array;
  /** 每格的 key（intern 的編號；-1＝空氣）。 */
  keys: Int32Array;
  box: Box;
  comps: string[];
}

const internMap = new Map<string, number>();
const internList: string[] = [];
function intern(k: string) {
  let i = internMap.get(k);
  if (i === undefined) {
    i = internList.length;
    internMap.set(k, i);
    internList.push(k);
  }
  return i;
}

/** 舊核心目前的樣子：內容外框（新核心座標）、每格材質與 key、結構清單（依順序）。 */
function refSnap(st: RefState): Snap {
  const { X, Y, Z } = st.vol;
  const p = st.pad;
  let box: Box | null = null;
  for (const c of st.L.comps) {
    const b = c.bbox;
    if (!box) box = { ...b };
    else {
      box.x0 = Math.min(box.x0, b.x0);
      box.y0 = Math.min(box.y0, b.y0);
      box.z0 = Math.min(box.z0, b.z0);
      box.x1 = Math.max(box.x1, b.x1);
      box.y1 = Math.max(box.y1, b.y1);
      box.z1 = Math.max(box.z1, b.z1);
    }
  }
  const b = box!;
  const W = b.x1 - b.x0 + 3;
  const H = b.y1 - b.y0 + 3;
  const D = b.z1 - b.z0 + 3;
  const data = new Uint8Array(W * H * D);
  const keys = new Int32Array(W * H * D).fill(-1);
  const kid = st.L.comps.map((c) => intern(c.key));
  for (let z = 0; z < D; z++)
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const gx = x + b.x0 - 1;
        const gy = y + b.y0 - 1;
        const gz = z + b.z0 - 1;
        if (gx < 0 || gy < 0 || gz < 0 || gx >= X || gy >= Y || gz >= Z) continue;
        const i = (gz * Y + gy) * X + gx;
        const k = (z * H + y) * W + x;
        data[k] = st.vol.data[i];
        const l = st.L.labels[i];
        keys[k] = l >= 0 ? kid[l] : -1;
      }
  const comps = st.L.comps.map((c) => {
    const s = [c.seed % X, Math.floor(c.seed / X) % Y, Math.floor(c.seed / (X * Y))];
    return `${c.key}|${c.label}|${c.mat}|${c.count}|${c.bbox.x0 - p},${c.bbox.y0 - p},${c.bbox.z0 - p},${c.bbox.x1 - p},${c.bbox.y1 - p},${c.bbox.z1 - p}|${s[0] - p},${s[1] - p},${s[2] - p}`;
  });
  return { data, keys, box: { x0: b.x0 - p - 1, y0: b.y0 - p - 1, z0: b.z0 - p - 1, x1: b.x1 - p + 1, y1: b.y1 - p + 1, z1: b.z1 - p + 1 }, comps };
}

function docComps(doc: Doc) {
  return doc.st.list().map((c) => `${c.key}|${c.label}|${c.mat}|${c.count}|${c.bbox.x0},${c.bbox.y0},${c.bbox.z0},${c.bbox.x1},${c.bbox.y1},${c.bbox.z1}|${c.seed.join(',')}`);
}

/** 新核心和快照比；回傳第一個不同的地方（空字串＝相同）。 */
function diff(doc: Doc, s: Snap): string {
  const dc = docComps(doc);
  if (dc.length !== s.comps.length) {
    const a = new Set(dc);
    const b = new Set(s.comps);
    return `結構數 新 ${dc.length} 舊 ${s.comps.length}；只有新的：${dc.filter((x) => !b.has(x)).slice(0, 3).join(' ; ')}；只有舊的：${s.comps.filter((x) => !a.has(x)).slice(0, 3).join(' ; ')}`;
  }
  for (let i = 0; i < dc.length; i++) if (dc[i] !== s.comps[i]) return `清單第 ${i} 個：新 ${dc[i]}／舊 ${s.comps[i]}`;
  const data = readBox(doc.pool, doc.cur, s.box);
  const ids = doc.st.idsBox(doc.cur, s.box);
  const keyOf = new Map<number, number>();
  for (const x of doc.st.byId.values()) keyOf.set(x.id, intern(x.comp.key));
  let bad = 0;
  let first = '';
  const W = s.box.x1 - s.box.x0 + 1;
  const H = s.box.y1 - s.box.y0 + 1;
  for (let k = 0; k < data.length; k++) {
    const kk = ids[k] >= 0 ? (keyOf.get(ids[k]) ?? -2) : -1;
    if (data[k] !== s.data[k] || kk !== s.keys[k]) {
      if (!bad) {
        const x = (k % W) + s.box.x0;
        const y = (Math.floor(k / W) % H) + s.box.y0;
        const z = Math.floor(k / (W * H)) + s.box.z0;
        first = `(${x},${y},${z}) 新 ${data[k]}/${internList[kk] ?? kk} 舊 ${s.data[k]}/${internList[s.keys[k]] ?? s.keys[k]}`;
      }
      bad++;
    }
  }
  return bad ? `${bad} 格不同，第一格 ${first}` : '';
}

const toMove = (op: SimpleOp): MoveOp => ({ kind: op.kind as 'push' | 'translate', keys: op.keys, dir: op.dir!, n: op.n! });

function load(vol: Volume) {
  const ref = refLoad(vol);
  const doc = new Doc(matName);
  doc.load(vol.data, [vol.X, vol.Y, vol.Z]);
  return { ref, doc };
}

function fixed() {
  section('edit：固定案例（v23 §2.4）');
  const vol = demoVolume(1);
  const cases: { name: string; pick: number; op: Omit<SimpleOp, 'keys'> }[] = [
    { name: 'fin 外推 1', pick: 3, op: { kind: 'push', dir: [0, -1, 0], n: 1 } },
    { name: 'fin 內縮 1', pick: 3, op: { kind: 'push', dir: [0, -1, 0], n: -1 } },
    { name: 'Poly 外推 1', pick: 6, op: { kind: 'push', dir: [0, -1, 0], n: 1 } },
    { name: 'fin 外推 5', pick: 3, op: { kind: 'push', dir: [0, -1, 0], n: 5 } },
    { name: 'fin 側面外推 3', pick: 3, op: { kind: 'push', dir: [1, 0, 0], n: 3 } },
    { name: 'Poly 內縮 4', pick: 6, op: { kind: 'push', dir: [0, -1, 0], n: -4 } },
    { name: 'fin 平移 1', pick: 3, op: { kind: 'translate', dir: [1, 0, 0], n: 1 } },
    { name: 'fin 沿長軸平移 3', pick: 3, op: { kind: 'translate', dir: [0, 0, 1], n: 3 } },
  ];
  const { ref: ref0, doc } = load(vol);
  const snap0 = refSnap(ref0);
  for (const c of cases) {
    const ref = refLoad(vol);
    const key = ref.L.comps.find((x) => x.mat === c.pick)!.key;
    const op = { ...c.op, keys: [key] } as SimpleOp;
    const r0 = refApply(ref, op);
    const [r1, ms] = time(() => doc.apply(toMove(op)));
    const d = diff(doc, refSnap(ref));
    const same = r0.done === r1.done && (r0.stop?.why ?? null) === (r1.stop?.why ?? null);
    if (ok(!d && same, `${c.name}：${d || `done/stop 新 ${r1.done}/${r1.stop?.why} 舊 ${r0.done}/${r0.stop?.why}`}`)) pass(`${c.name}：逐格相同（做了 ${r1.done} 格，${ms.toFixed(0)} ms）`);
    doc.undo();
    const back = diff(doc, snap0);
    ok(!back, `${c.name} 復原後：${back}`);
    checkInvariants(doc.pool, doc.scen);
  }
}

/** 隨機操作：推拉、內縮、平移、多選；每一步比對。 */
async function randomRun(name: string, vol: Volume, seed: number, steps: number) {
  section(`edit：隨機 ${steps} 步（${name}，種子 ${seed}）`);
  const R = rng(seed);
  const { ref, doc } = load(vol);
  const snap0 = refSnap(ref);
  const ops: SimpleOp[] = [];
  const snaps: Snap[] = [snap0];
  let tRef = 0;
  let tNew = 0;
  let previews = 0;
  let failed = false;
  const kinds = { push: 0, shrink: 0, translate: 0, material: 0, multi: 0, self: 0, min: 0 };
  for (let step = 1; step <= steps && !failed; step++) {
    const comps = ref.L.comps.filter((c) => c.mat !== 0);
    // 小的結構多挑一點（比較會切開、合併、消失）
    const small = comps.filter((c) => c.count < 20000);
    const pickOne = () => (R.next() < 0.7 && small.length ? R.pick(small) : R.pick(comps)).key;
    const nk = R.next() < 0.2 ? R.int(2, 3) : 1;
    let keys = [...new Set(Array.from({ length: nk }, pickOne))];
    // 大結構（基板、包覆層）常有凹口：往凹口推會被自己擋住
    if (R.next() < 0.12) keys = [[...comps].sort((p, q) => q.count - p.count)[R.int(0, 3)].key];
    const dir = R.pick(DIRS);
    const t = R.next();
    let op: SimpleOp;
    // 換材質（W9）：換成模型裡已有的另一種材質（會和相鄰同材質的結構合併）
    const cur = comps.find((c) => c.key === keys[0])!.mat;
    const mats = [...new Set(comps.map((c) => c.mat))].filter((m) => m !== cur);
    if (t < 0.1) op = { kind: 'material', keys, m: R.pick(mats) };
    else if (t < 0.45) op = { kind: 'push', keys, dir, n: R.int(1, 4) };
    else if (t < 0.75) op = { kind: 'push', keys, dir, n: -R.int(1, 4) };
    else op = { kind: 'translate', keys, dir, n: R.int(1, 3) };
    ops.push(op);
    let ta = performance.now();
    const r0 = refApply(ref, op);
    tRef += performance.now() - ta;
    ta = performance.now();
    let r1: { done: number; stop: { why: string } | null };
    if (op.kind === 'material') {
      const r = doc.material(op.keys, op.m!);
      r1 = { done: r0.done, stop: r0.stop };
      if (r.changed !== r0.changed) r1 = { done: -1, stop: null };
    } else if (step % 7 === 0) {
      // 預覽：拖到 n+2、拉回 1、再拖到 n，然後提交
      previews++;
      const ps = new PreviewSession(doc, { keys: op.keys, kind: op.kind as 'push' | 'translate', dir: op.dir! });
      const n = op.n!;
      runSync(ps.to(n + Math.sign(n) * 2));
      runSync(ps.to(Math.sign(n)));
      const st = runSync(ps.to(n));
      if (st.done) ps.commit();
      r1 = st;
    } else r1 = doc.apply(toMove(op));
    tNew += performance.now() - ta;
    if (op.keys.length > 1) kinds.multi++;
    if (op.kind === 'material') kinds.material++;
    else if (op.kind === 'translate') kinds.translate++;
    else if (op.n! > 0) kinds.push++;
    else kinds.shrink++;
    if (r0.stop?.why === 'self') kinds.self++;
    if (r0.stop?.why === 'min') kinds.min++;
    const s = refSnap(ref);
    // 沒改到東西的一步不進歷史：快照也不記（復原的比對才對得上）
    if (r0.changed) snaps.push(s);
    if (snaps.length > 52) snaps.splice(0, 1);
    const d = diff(doc, s);
    const same = r0.done === r1.done && (r0.stop?.why ?? null) === (r1.stop?.why ?? null);
    if (!ok(!d && same, `第 ${step} 步 ${JSON.stringify(op)}：${d || `done/stop 新 ${r1.done}/${r1.stop?.why} 舊 ${r0.done}/${r0.stop?.why}`}`)) {
      failed = true;
      break;
    }
    try {
      checkInvariants(doc.pool, doc.scen);
    } catch (e) {
      ok(false, `第 ${step} 步：${(e as Error).message}`);
      failed = true;
      break;
    }
    // 換材質：馬上復原、重做各比一次
    if (op.kind === 'material' && r0.changed) {
      doc.undo();
      const du = diff(doc, snaps[snaps.length - 2]);
      doc.redo();
      const dr = diff(doc, s);
      if (!ok(!du && !dr, `第 ${step} 步換材質的復原／重做：${du ? `復原 ${du}` : `重做 ${dr}`}`)) {
        failed = true;
        break;
      }
    }
    if (step % 20 === 0) {
      const u = Math.min(5, doc.scen.undo.length);
      for (let i = 0; i < u; i++) doc.undo();
      const du = diff(doc, snaps[snaps.length - 1 - u]);
      for (let i = 0; i < u; i++) doc.redo();
      const dr = diff(doc, s);
      if (!ok(!du && !dr, `第 ${step} 步的復原 ${u} 步／重做：${du || dr}`)) failed = true;
    }
  }
  if (failed) return;
  pass(`${steps} 步逐格相同（外推 ${kinds.push}、內縮 ${kinds.shrink}、平移 ${kinds.translate}、換材質 ${kinds.material}、多選 ${kinds.multi}、被自己擋 ${kinds.self}、縮到消失 ${kinds.min}、預覽 ${previews}）；舊 ${(tRef / 1000).toFixed(1)} s、新 ${(tNew / 1000).toFixed(1)} s`);
  // 復原到底、全部重做（歷史最多 50 步：能復原幾步就比幾步）
  const n = doc.scen.undo.length;
  let du = '';
  for (let i = 0; i < n; i++) {
    doc.undo();
    const d = diff(doc, snaps[snaps.length - 2 - i]);
    if (d && !du) du = `復原第 ${i + 1} 步：${d}`;
  }
  for (let i = 0; i < n; i++) doc.redo();
  const dr = diff(doc, snaps[snaps.length - 1]);
  if (ok(!du && !dr, `復原 ${n} 步／全部重做：${du || dr}`)) pass(`復原 ${n} 步、全部重做：相同`);
  // 全部還原＝原始；再復原＝回到最後
  doc.reset();
  const d0 = diff(doc, snap0);
  doc.undo();
  const d1 = diff(doc, snaps[snaps.length - 1]);
  if (ok(!d0 && !d1, `全部還原／復原全部還原：${d0 || d1}`)) pass('全部還原＝原始；復原之後回到最後');
  checkInvariants(doc.pool, doc.scen);
  // 匯出（W9）：逐層讀磚的輸出＝舊核心同一個範圍的稠密陣列交給原本的編碼
  {
    const box: Box = { x0: 0, y0: 0, z0: 0, x1: vol.X - 1, y1: vol.Y - 1, z1: vol.Z - 1 };
    const c = doc.content();
    if (c) unionInto(box, c);
    const W = box.x1 - box.x0 + 1;
    const H = box.y1 - box.y0 + 1;
    const D = box.z1 - box.z0 + 1;
    const dense = new Uint8Array(W * H * D);
    const rv = ref.vol;
    for (let z = 0; z < D; z++)
      for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
          const rx = x + box.x0 + ref.pad;
          const ry = y + box.y0 + ref.pad;
          const rz = z + box.z0 + ref.pad;
          dense[(z * H + y) * W + x] = rx < 0 || ry < 0 || rz < 0 || rx >= rv.X || ry >= rv.Y || rz >= rv.Z ? 0 : rv.data[(rz * rv.Y + ry) * rv.X + rx];
        }
    const cat = (ps: Uint8Array[]) => {
      const o = new Uint8Array(ps.reduce((n, q) => n + q.length, 0));
      let k = 0;
      for (const q of ps) (o.set(q, k), (k += q.length));
      return o;
    };
    const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
    const sp = [0.5, 0.5, 0.5];
    const og = [1, 2, 3];
    const v1 = cat(exportTable(doc.pool, doc.cur, box, { format: 'vti', spacing: sp, origin: og, arrayName: 'material' }).parts);
    const v0 = encodeVti({ X: W, Y: H, Z: D, data: dense }, sp, [og[0] + box.x0 * sp[0], og[1] + box.y0 * sp[1], og[2] + box.z0 * sp[2]], 'material');
    const n1 = cat(exportTable(doc.pool, doc.cur, box, { format: 'npy' }).parts);
    const n0 = encodeNpy({ X: W, Y: H, Z: D, data: dense });
    if (ok(same(v1, v0) && same(n1, n0), `匯出和舊的編碼不同（vti ${same(v1, v0)}、npy ${same(n1, n0)}）`)) pass(`匯出 .vti／.npy 和舊的編碼逐位元組相同（${W}×${H}×${D}）`);
  }
  // 重播
  const doc2 = new Doc(matName);
  doc2.load(vol.data, [vol.X, vol.Y, vol.Z]);
  for (const op of ops) {
    if (op.kind === 'material') doc2.material(op.keys, op.m!);
    else doc2.apply(toMove(op));
  }
  const dp = diff(doc2, snaps[snaps.length - 1]);
  if (ok(!dp, `重播：${dp}`)) pass('從原始重播同一串操作：相同');
}

export function run(args: string[]) {
  const steps = Number(args[0] ?? 200);
  fixed();
  return randomRun('簡單範例 ×1', demoVolume(1), 1, steps).then(() => randomRun('複雜範例 ×1', demoComplexVolume(1), 2, steps));
}
