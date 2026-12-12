// check mesh（plan v24 W4）：網格展開成單位面和逐格暴力列舉相同；增量重建和全量相同；切面；射線；箭頭。
import { MATERIALS, type Volume, demoVolume, initialLabeled } from '../../src/legacy/volume/volume';
import { demoComplexVolume } from '../../src/legacy/volume/demoComplex';
import { matNameOf } from '../../src/legacy/volume/ops';
import { surfaceHandles as legacyHandles } from '../../src/legacy/Section3D/handles3d';
import { Doc } from '../../src/core/doc';
import { type LayerId, type ViewSpec, buildChunk, chunksOf, chunkSkippable, overlayBox } from '../../src/core/mesh/faces';
import { MeshPlanner } from '../../src/core/mesh/planner';
import { type ChunkMesh, chunkKey } from '../../src/core/mesh/greedy';
import { unitFaces } from '../../src/core/mesh/legacy';
import { pick, walkRay } from '../../src/core/mesh/pick';
import { slice } from '../../src/core/mesh/slice';
import { surfaceHandles } from '../../src/core/mesh/handles';
import { PreviewSession } from '../../src/core/edit/session';
import { runSync } from '../../src/core/edit/engine';
import { readBox, contentBox } from '../../src/core/store/table';
import { type Box, type Vec3, AIR } from '../../src/core/types';
import { eqBytes, ok, pass, rng, section, time } from './util';

const matName = matNameOf(MATERIALS);
const N6: Vec3[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

/** 逐格暴力列舉單位面：code(x,y,z) 非 0 而鄰居是 0。 */
function bruteFaces(box: Box, code: (x: number, y: number, z: number) => number) {
  const out = new Map<string, number>();
  for (let z = box.z0; z <= box.z1; z++)
    for (let y = box.y0; y <= box.y1; y++)
      for (let x = box.x0; x <= box.x1; x++) {
        const c = code(x, y, z);
        if (!c) continue;
        N6.forEach((d, ni) => {
          if (!code(x + d[0], y + d[1], z + d[2])) out.set(`${x},${y},${z},${ni}`, c);
        });
      }
  return out;
}

function meshAll(doc: Doc, layer: LayerId, view: ViewSpec, n: number, ov: import('../../src/core/edit/overlay').Overlay | null = null) {
  const src = { pool: doc.pool, table: doc.cur, st: doc.st, ov };
  const list = chunksOf(doc.cur, n);
  const meshes = new Map<number, ChunkMesh>();
  for (const [x, y, z] of list) {
    if (layer !== 'preview' && chunkSkippable(doc.cur, n, x, y, z)) continue;
    const m = buildChunk(layer, src, view, n, x, y, z);
    if (m.quads) meshes.set(m.key, m);
  }
  return meshes;
}

function compareFaces(name: string, doc: Doc, meshes: Map<number, ChunkMesh>, code: (x: number, y: number, z: number) => number) {
  const got = new Map<string, number>();
  const dup = { n: 0 };
  for (const m of meshes.values()) unitFaces(m, got, dup);
  const box = { ...contentBox(doc.cur)! };
  const want = bruteFaces(box, code);
  let bad = 0;
  let first = '';
  for (const [k, c] of want)
    if (got.get(k) !== c) {
      if (!bad) first = `缺 ${k}（${c}，得到 ${got.get(k)}）`;
      bad++;
    }
  for (const k of got.keys())
    if (!want.has(k)) {
      if (!bad) first = `多 ${k}`;
      bad++;
    }
  const quads = [...meshes.values()].reduce((s, m) => s + m.quads, 0);
  if (ok(!bad && !dup.n, `${name}：單位面不同 ${bad}、重複 ${dup.n}；${first}`)) pass(`${name}：${want.size.toLocaleString()} 個單位面和逐格列舉相同（${meshes.size} 個網格塊、${quads.toLocaleString()} 個矩形）`);
}

function sameMesh(a: ChunkMesh | undefined, b: ChunkMesh | undefined) {
  if (!a || !b) return !a === !b;
  return a.quads === b.quads && eqBytes(new Uint8Array(a.positions.buffer, a.positions.byteOffset, a.positions.byteLength), new Uint8Array(b.positions.buffer, b.positions.byteOffset, b.positions.byteLength)) && eqBytes(a.attrs, b.attrs);
}

function one(name: string, vol: Volume) {
  section(`mesh：${name}`);
  const doc = new Doc(matName);
  doc.load(vol.data, [vol.X, vol.Y, vol.Z]);
  const n = 32;
  const hidden = new Uint8Array(256);
  const view: ViewSpec = { hidden, selection: new Set() };
  // 用稠密陣列加速暴力列舉
  const cb = contentBox(doc.cur)!;
  const pad: Box = { x0: cb.x0 - 1, y0: cb.y0 - 1, z0: cb.z0 - 1, x1: cb.x1 + 1, y1: cb.y1 + 1, z1: cb.z1 + 1 };
  const dense = (d: Doc) => {
    const a = readBox(d.pool, d.cur, pad);
    const W = pad.x1 - pad.x0 + 1;
    const H = pad.y1 - pad.y0 + 1;
    return (x: number, y: number, z: number) => (x < pad.x0 || y < pad.y0 || z < pad.z0 || x > pad.x1 || y > pad.y1 || z > pad.z1 ? 0 : a[((z - pad.z0) * H + (y - pad.y0)) * W + (x - pad.x0)]);
  };
  let D = dense(doc);
  const [main, ms] = time(() => meshAll(doc, 'main', view, n));
  compareFaces(`主模型（${ms.toFixed(0)} ms）`, doc, main, (x, y, z) => D(x, y, z));
  // 隱藏兩種材質
  const comps = doc.st.list();
  const mats = [...new Set(comps.map((c) => c.mat))];
  const h1 = mats[1];
  const h2 = mats[2];
  const hv: ViewSpec = { hidden: new Uint8Array(256), selection: new Set() };
  hv.hidden[h1] = hv.hidden[h2] = 1;
  compareFaces(`隱藏 ${matName(h1)}、${matName(h2)}`, doc, meshAll(doc, 'main', hv, n), (x, y, z) => {
    const m = D(x, y, z);
    return m && !hv.hidden[m] ? m : 0;
  });
  // 選取層
  const selIds = new Set([doc.st.idOfKey(comps.find((c) => c.mat === 3)!.key), doc.st.idOfKey(comps[comps.length - 1].key)]);
  const sv: ViewSpec = { hidden: new Uint8Array(256), selection: selIds };
  const ids = doc.st.idsBox(doc.cur, pad);
  const W = pad.x1 - pad.x0 + 1;
  const H = pad.y1 - pad.y0 + 1;
  compareFaces('選取層', doc, meshAll(doc, 'selection', sv, n), (x, y, z) => {
    if (x < pad.x0 || y < pad.y0 || z < pad.z0 || x > pad.x1 || y > pad.y1 || z > pad.z1) return 0;
    const id = ids[((z - pad.z0) * H + (y - pad.y0)) * W + (x - pad.x0)];
    return id >= 0 && selIds.has(id) ? D(x, y, z) : 0;
  });
  // 預覽層：拖一格
  const fin = comps.find((c) => c.mat === 3)!.key;
  const ps = new PreviewSession(doc, { keys: [fin], kind: 'push', dir: [0, -1, 0] });
  runSync(ps.to(3));
  const ov = ps.overlay;
  const pbox: Box = { x0: pad.x0, y0: pad.y0 - 4, z0: pad.z0, x1: pad.x1, y1: pad.y1, z1: pad.z1 };
  const pa = overlayBox(ov, pbox);
  const PW = pbox.x1 - pbox.x0 + 1;
  const PH = pbox.y1 - pbox.y0 + 1;
  const pcode = (x: number, y: number, z: number) => (x < pbox.x0 || y < pbox.y0 || z < pbox.z0 || x > pbox.x1 || y > pbox.y1 || z > pbox.z1 ? 0 : pa[((z - pbox.z0) * PH + (y - pbox.y0)) * PW + (x - pbox.x0)]);
  {
    const src = { pool: doc.pool, table: doc.cur, st: doc.st, ov };
    const meshes = new Map<number, ChunkMesh>();
    const seen = new Set<number>();
    for (let cz = Math.floor(pbox.z0 / n); cz <= Math.floor(pbox.z1 / n); cz++)
      for (let cy = Math.floor(pbox.y0 / n); cy <= Math.floor(pbox.y1 / n); cy++)
        for (let cx = Math.floor(pbox.x0 / n); cx <= Math.floor(pbox.x1 / n); cx++) {
          const k = chunkKey(cx, cy, cz);
          if (seen.has(k)) continue;
          seen.add(k);
          const m = buildChunk('preview', src, view, n, cx, cy, cz);
          if (m.quads) meshes.set(k, m);
        }
    const got = new Map<string, number>();
    const dup = { n: 0 };
    for (const m of meshes.values()) unitFaces(m, got, dup);
    const want = bruteFaces({ x0: pbox.x0 + 1, y0: pbox.y0 + 1, z0: pbox.z0 + 1, x1: pbox.x1 - 1, y1: pbox.y1 - 1, z1: pbox.z1 - 1 }, pcode);
    let bad = 0;
    for (const [k, c] of want) if (got.get(k) !== c) bad++;
    for (const k of got.keys()) if (!want.has(k)) bad++;
    if (ok(!bad && !dup.n, `預覽層：不同 ${bad}、重複 ${dup.n}`)) pass(`預覽層（外推 3 格）：${want.size.toLocaleString()} 個單位面相同`);
  }
  // 切面（含預覽）和 readBox 相同
  {
    let bad = 0;
    for (const axis of [0, 1, 2] as const) {
      const at = [Math.floor((cb.x0 + cb.x1) / 2), Math.floor((cb.y0 + cb.y1) / 2), Math.floor((cb.z0 + cb.z1) / 2)][axis];
      const s = slice({ pool: doc.pool, table: doc.cur, base: doc.base, st: doc.st }, axis, at, pad, new Set());
      if (!eqBytes(s.mats, readBox(doc.pool, doc.cur, s.box))) bad++;
      const sp = slice({ pool: doc.pool, table: doc.cur, base: doc.base, st: doc.st, ov }, axis, at, pbox, new Set());
      if (!eqBytes(sp.mats, overlayBox(ov, sp.box))) bad++;
    }
    if (ok(!bad, `切面不同 ${bad} 張`)) pass('三個方向的切面（含預覽）和直接讀出的相同');
  }
  // 連續 50 步編輯：只重建規劃器說要重建的網格塊，結果和全量相同
  {
    const planner = new MeshPlanner(n);
    let cur = meshAll(doc, 'main', view, n);
    const R = rng(7);
    let rebuilt = 0;
    let bad = 0;
    for (let step = 0; step < 50; step++) {
      const list = doc.st.list().filter((c) => c.mat !== AIR && c.count < 50000);
      const key = R.pick(list).key;
      const dir = R.pick(N6);
      const r = R.next() < 0.3 ? doc.apply({ kind: 'translate', keys: [key], dir, n: 1 }) : doc.apply({ kind: 'push', keys: [key], dir, n: R.next() < 0.5 ? 1 : -1 });
      if (!r.changed) continue;
      const src = { pool: doc.pool, table: doc.cur, st: doc.st };
      for (const [x, y, z] of planner.afterStep(r.changes)) {
        const m = buildChunk('main', src, view, n, x, y, z);
        rebuilt++;
        if (m.quads) cur.set(m.key, m);
        else cur.delete(m.key);
      }
    }
    const full = meshAll(doc, 'main', view, n);
    for (const k of new Set([...cur.keys(), ...full.keys()])) if (!sameMesh(cur.get(k), full.get(k))) bad++;
    if (ok(!bad, `50 步之後增量和全量不同的網格塊 ${bad} 個`)) pass(`連續 50 步編輯，只重建 ${rebuilt} 個網格塊，結果和全量重建相同`);
    D = dense(doc);
    cur = full;
  }
  // 射線：和稠密陣列逐格前進相同
  {
    const R = rng(11);
    const cb2 = contentBox(doc.cur)!;
    const big: Box = { x0: cb2.x0 - 2, y0: cb2.y0 - 2, z0: cb2.z0 - 2, x1: cb2.x1 + 2, y1: cb2.y1 + 2, z1: cb2.z1 + 2 };
    const da = readBox(doc.pool, doc.cur, big);
    const di = doc.st.idsBox(doc.cur, big);
    const BW = big.x1 - big.x0 + 1;
    const BH = big.y1 - big.y0 + 1;
    const hid = new Uint8Array(256);
    hid[h1] = 1;
    let bad = 0;
    let hits = 0;
    const lo: Vec3 = [doc.cur.origin[0] * 16, doc.cur.origin[1] * 16, doc.cur.origin[2] * 16];
    const hi: Vec3 = [lo[0] + doc.cur.size[0] * 16 - 1, lo[1] + doc.cur.size[1] * 16 - 1, lo[2] + doc.cur.size[2] * 16 - 1];
    for (let k = 0; k < 1000; k++) {
      const c: Vec3 = [(cb2.x0 + cb2.x1) / 2, (cb2.y0 + cb2.y1) / 2, (cb2.z0 + cb2.z1) / 2];
      const th = R.next() * Math.PI * 2;
      const ph = Math.acos(2 * R.next() - 1);
      const dir: Vec3 = [Math.sin(ph) * Math.cos(th), Math.sin(ph) * Math.sin(th), Math.cos(ph)];
      const dist = 600;
      const origin: Vec3 = [c[0] - dir[0] * dist + (R.next() - 0.5) * 80, c[1] - dir[1] * dist + (R.next() - 0.5) * 80, c[2] - dir[2] * dist + (R.next() - 0.5) * 80];
      const got = pick(doc.pool, doc.cur, doc.st, hid, { origin, dir }, 8);
      const want: string[] = [];
      const seen = new Set<number>();
      walkRay({ origin, dir }, lo, hi, (x, y, z) => {
        if (x < big.x0 || y < big.y0 || z < big.z0 || x > big.x1 || y > big.y1 || z > big.z1) return false;
        const i = ((z - big.z0) * BH + (y - big.y0)) * BW + (x - big.x0);
        const m = da[i];
        if (m === AIR || hid[m] || di[i] < 0 || seen.has(di[i])) return false;
        seen.add(di[i]);
        want.push(`${x},${y},${z}`);
        return want.length >= 8;
      });
      hits += want.length;
      if (got.map((h) => h.cell.join()).join('|') !== want.join('|')) bad++;
    }
    if (ok(!bad, `射線不同 ${bad} 條`)) pass(`1,000 條射線（隱藏 ${matName(h1)}）：命中序列和稠密陣列逐格前進相同（共 ${hits.toLocaleString()} 個命中）`);
  }
}

function handles() {
  section('mesh：箭頭位置');
  const vol = demoVolume(1);
  const L = initialLabeled(vol, matName);
  const doc = new Doc(matName);
  doc.load(vol.data, [vol.X, vol.Y, vol.Z]);
  const R = rng(5);
  let bad = 0;
  let n = 0;
  for (let k = 0; k < L.comps.length; k++) {
    const c = L.comps[k];
    if (c.mat === AIR) continue;
    const b = c.bbox;
    for (let j = 0; j < 4; j++) {
      const anchor: Vec3 = [R.int(b.x0, b.x1) + 0.3, R.int(b.y0, b.y1) + 0.3, R.int(b.z0, b.z1) + 0.3];
      const want = legacyHandles(L.labels, vol.X, vol.Y, k, b, anchor);
      const got = surfaceHandles(doc.st, doc.cur, doc.st.idOfKey(c.key), anchor);
      n++;
      if (JSON.stringify(want.map((h) => h.pos)) !== JSON.stringify(got.map((h) => h.pos))) bad++;
    }
  }
  if (ok(!bad, `箭頭位置不同 ${bad} / ${n}`)) pass(`${n} 組（結構 × 十字位置）的六個箭頭位置和 surfaceHandles 相同`);
}

function speed() {
  section('mesh：放大 3 倍的全量網格（單核）');
  const vol = demoVolume(3);
  const doc = new Doc(matName);
  doc.load(vol.data, [vol.X, vol.Y, vol.Z]);
  const n = 64;
  const view: ViewSpec = { hidden: new Uint8Array(256), selection: new Set() };
  const [m, ms] = time(() => meshAll(doc, 'main', view, n));
  const quads = [...m.values()].reduce((s, x) => s + x.quads, 0);
  const bytes = [...m.values()].reduce((s, x) => s + x.positions.byteLength + x.attrs.byteLength + x.indices.byteLength, 0);
  ok(ms < 1500, `×3 全量網格 ${ms.toFixed(0)} ms（預算 1.5 秒）`);
  pass(`×3 全量網格 ${ms.toFixed(0)} ms：${m.size} 個網格塊（邊長 ${n}）、${quads.toLocaleString()} 個矩形、${(bytes / 2 ** 20).toFixed(1)} MB（每個矩形 ${(bytes / quads).toFixed(0)} B）`);
}

export function run() {
  one('簡單範例 ×1', demoVolume(1));
  one('複雜範例 ×1', demoComplexVolume(1));
  handles();
  speed();
}
