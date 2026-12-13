// check mesh（plan v25 工作包 1.3）：單位面＝逐格暴力列舉（主、隱藏材質、選取、預覽）；增量重建 50 步＝全量重建
// （主圖層含隱藏材質、選取圖層照 owner 的排法）；切面＝直接讀出；射線＝稠密陣列逐格前進。
import type { Doc } from '../../src/core/doc';
import type { Overlay } from '../../src/core/edit/overlay';
import { type LayerId, type ViewSpec, buildChunk, chunkCodes, chunkPadBox, chunksOf, chunkSkippable, overlayBox } from '../../src/core/mesh/faces';
import { MeshPlanner } from '../../src/core/mesh/planner';
import { type ChunkMesh, chunkKey, chunkVec, greedyChunk } from '../../src/core/mesh/greedy';
import { pick, walkRay } from '../../src/core/mesh/pick';
import { slice } from '../../src/core/mesh/slice';
import { PreviewSession } from '../../src/core/edit/session';
import { runSync } from '../../src/core/edit/engine';
import { readBox, contentBox } from '../../src/core/store/table';
import { type Box, type Vec3, AIR } from '../../src/core/types';
import { BufferAttribute, BufferGeometry, EdgesGeometry } from 'three';
import { outlineChunk } from '../../src/core/mesh/outline';
import { unitLines } from '../ref/unitLines';
import { unitFaces } from '../ref/unitFaces';
import { type Model, DIRS, loadDoc, matName } from './cases';
import { eqBytes, ok, pass, rng, section, time } from './util';

/** 逐格暴力列舉單位面：code(x,y,z) 非 0 而鄰居是 0。 */
function bruteFaces(box: Box, code: (x: number, y: number, z: number) => number) {
  const out = new Map<string, number>();
  for (let z = box.z0; z <= box.z1; z++)
    for (let y = box.y0; y <= box.y1; y++)
      for (let x = box.x0; x <= box.x1; x++) {
        const c = code(x, y, z);
        if (!c) continue;
        DIRS6.forEach((d, ni) => {
          if (!code(x + d[0], y + d[1], z + d[2])) out.set(`${x},${y},${z},${ni}`, c);
        });
      }
  return out;
}
const DIRS6: Vec3[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

export function meshAll(doc: Doc, layer: LayerId, view: ViewSpec, n: number, ov: Overlay | null = null) {
  const src = { pool: doc.pool, table: doc.cur, st: doc.st, ov };
  const meshes = new Map<number, ChunkMesh>();
  for (const [x, y, z] of chunksOf(doc.cur, n)) {
    if (layer !== 'preview' && chunkSkippable(doc.cur, n, x, y, z)) continue;
    const m = buildChunk(layer, src, view, n, x, y, z);
    if (m.quads) meshes.set(m.key, m);
  }
  return meshes;
}

function compareFaces(name: string, box: Box, meshes: Map<number, ChunkMesh>, code: (x: number, y: number, z: number) => number) {
  const got = new Map<string, number>();
  const dup = { n: 0 };
  for (const m of meshes.values()) unitFaces(m, got, dup);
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
  if (ok(!bad && !dup.n, `${name}：單位面不同 ${bad}、重複 ${dup.n}；${first}`)) pass(`${name}：${want.size.toLocaleString()} 個單位面和逐格列舉相同（${meshes.size} 個網格塊）`);
}

export function sameMesh(a: ChunkMesh | undefined, b: ChunkMesh | undefined) {
  if (!a || !b) return !a === !b;
  const u8 = (v: ArrayBufferView) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return a.quads === b.quads && eqBytes(u8(a.positions), u8(b.positions)) && eqBytes(u8(a.attrs), u8(b.attrs)) && eqBytes(u8(a.indices), u8(b.indices)) && !a.lines === !b.lines && (!a.lines || eqBytes(u8(a.lines), u8(b.lines!)));
}

/** 一步之後選取圖層要排的網格塊（照 owner.afterStep）。 */
function selectionAfterStep(planner: MeshPlanner, doc: Doc, changes: { brick: Vec3; before: number; after: number }[], before: Set<number>, after: Set<number>, present: Set<number>) {
  const chunks = planner.afterStep(changes);
  const changedSel = before.size !== after.size || [...before].some((i) => !after.has(i));
  const sel = changedSel ? planner.selection(doc.st, [...before, ...after]) : [];
  if (changedSel) for (const k of present) sel.push(chunkVec(k));
  const seen = new Set<number>();
  return [...chunks, ...sel].filter(([x, y, z]) => {
    const k = chunkKey(x, y, z);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function one(name: string, model: Model) {
  section(`mesh：${name}`);
  const doc = loadDoc(model);
  const n = 32;
  const view: ViewSpec = { hidden: new Uint8Array(256), selection: new Set() };
  const cb = contentBox(doc.cur)!;
  const pad: Box = { x0: cb.x0 - 1, y0: cb.y0 - 1, z0: cb.z0 - 1, x1: cb.x1 + 1, y1: cb.y1 + 1, z1: cb.z1 + 1 };
  const W = pad.x1 - pad.x0 + 1;
  const H = pad.y1 - pad.y0 + 1;
  const inPad = (x: number, y: number, z: number) => x >= pad.x0 && y >= pad.y0 && z >= pad.z0 && x <= pad.x1 && y <= pad.y1 && z <= pad.z1;
  const at = (x: number, y: number, z: number) => ((z - pad.z0) * H + (y - pad.y0)) * W + (x - pad.x0);
  const D = readBox(doc.pool, doc.cur, pad);
  const code = (x: number, y: number, z: number) => (inPad(x, y, z) ? D[at(x, y, z)] : 0);
  const [main, ms] = time(() => meshAll(doc, 'main', view, n));
  compareFaces(`主圖層（${ms.toFixed(0)} ms）`, cb, main, code);
  const comps = doc.st.list();
  const mats = [...new Set(comps.map((c) => c.mat))];
  const hv: ViewSpec = { hidden: new Uint8Array(256), selection: new Set() };
  hv.hidden[mats[1]] = hv.hidden[mats[2]] = 1;
  compareFaces(`主圖層隱藏 ${matName(mats[1])}、${matName(mats[2])}`, cb, meshAll(doc, 'main', hv, n), (x, y, z) => {
    const m = code(x, y, z);
    return m && !hv.hidden[m] ? m : 0;
  });
  // 選取層（多選；也帶隱藏材質）
  const selIds = new Set([doc.st.idOfKey(comps.find((c) => c.mat === 3)!.key), doc.st.idOfKey(comps[comps.length - 1].key), doc.st.idOfKey(comps.find((c) => c.mat === mats[1])!.key)]);
  const ids = doc.st.idsBox(doc.cur, pad);
  for (const hid of [view.hidden, hv.hidden]) {
    const sv: ViewSpec = { hidden: hid, selection: selIds };
    compareFaces(`選取層（${selIds.size} 個結構${hid === hv.hidden ? '，隱藏兩種材質' : ''}）`, cb, meshAll(doc, 'selection', sv, n), (x, y, z) => {
      if (!inPad(x, y, z)) return 0;
      const id = ids[at(x, y, z)];
      const m = D[at(x, y, z)];
      return id >= 0 && selIds.has(id) && m && !hid[m] ? m : 0;
    });
  }
  // 預覽層：外推 3 格
  const fin = comps.find((c) => c.mat === 3)!.key;
  const ps = new PreviewSession(doc, { keys: [fin], kind: 'push', dir: [0, -1, 0] });
  runSync(ps.to(3));
  const ov = ps.overlay;
  const pbox: Box = { x0: pad.x0, y0: pad.y0 - 4, z0: pad.z0, x1: pad.x1, y1: pad.y1, z1: pad.z1 };
  {
    const pa = overlayBox(ov, pbox);
    const PW = pbox.x1 - pbox.x0 + 1;
    const PH = pbox.y1 - pbox.y0 + 1;
    const pcode = (x: number, y: number, z: number) => (x < pbox.x0 || y < pbox.y0 || z < pbox.z0 || x > pbox.x1 || y > pbox.y1 || z > pbox.z1 ? 0 : pa[((z - pbox.z0) * PH + (y - pbox.y0)) * PW + (x - pbox.x0)]);
    const src = { pool: doc.pool, table: doc.cur, st: doc.st, ov };
    const meshes = new Map<number, ChunkMesh>();
    for (let cz = Math.floor(pbox.z0 / n); cz <= Math.floor(pbox.z1 / n); cz++)
      for (let cy = Math.floor(pbox.y0 / n); cy <= Math.floor(pbox.y1 / n); cy++)
        for (let cx = Math.floor(pbox.x0 / n); cx <= Math.floor(pbox.x1 / n); cx++) {
          const m = buildChunk('preview', src, view, n, cx, cy, cz);
          if (m.quads) meshes.set(m.key, m);
        }
    compareFaces('預覽層（外推 3 格）', { x0: pbox.x0 + 1, y0: pbox.y0 + 1, z0: pbox.z0 + 1, x1: pbox.x1 - 1, y1: pbox.y1 - 1, z1: pbox.z1 - 1 }, meshes, pcode);
  }
  // 切面（含預覽）和直接讀出的相同
  {
    let bad = 0;
    for (const axis of [0, 1, 2] as const) {
      const a = [Math.floor((cb.x0 + cb.x1) / 2), Math.floor((cb.y0 + cb.y1) / 2), Math.floor((cb.z0 + cb.z1) / 2)][axis];
      const s = slice({ pool: doc.pool, table: doc.cur, base: doc.base, st: doc.st }, axis, a, pad, new Set());
      if (!eqBytes(s.mats, readBox(doc.pool, doc.cur, s.box))) bad++;
      const sp = slice({ pool: doc.pool, table: doc.cur, base: doc.base, st: doc.st, ov }, axis, a, pbox, new Set());
      if (!eqBytes(sp.mats, overlayBox(ov, sp.box))) bad++;
    }
    if (ok(!bad, `切面不同 ${bad} 張`)) pass('三個方向的切面（含預覽）和直接讀出的相同');
  }
  // 連續 50 步：只重建規劃器說要重建的網格塊（主圖層隱藏兩種材質；選取圖層照 owner 的排法），結果和全量相同
  {
    const planner = new MeshPlanner(n);
    let selKeys = [fin, comps[comps.length - 1].key];
    const resolve = () => new Set(selKeys.map((k) => doc.st.idOfKey(k)).filter((i) => i >= 0));
    let sel = resolve();
    let curMain = meshAll(doc, 'main', hv, n);
    let curSel = meshAll(doc, 'selection', { hidden: hv.hidden, selection: sel }, n);
    const R = rng(7);
    let rebuilt = 0;
    let rebuiltSel = 0;
    for (let step = 0; step < 50; step++) {
      const list = doc.st.list().filter((c) => c.mat !== AIR && c.count < 50000);
      const key = R.pick(list).key;
      const dir = R.pick(DIRS);
      const r = R.next() < 0.3 ? doc.apply({ kind: 'translate', keys: [key], dir, n: 1 }) : doc.apply({ kind: 'push', keys: [key], dir, n: R.next() < 0.5 ? 1 : -1 });
      if (step % 10 === 5) selKeys = [key];
      if (!r.changed) continue;
      const src = { pool: doc.pool, table: doc.cur, st: doc.st };
      for (const [x, y, z] of planner.afterStep(r.changes)) {
        const m = chunkSkippable(doc.cur, n, x, y, z) ? null : buildChunk('main', src, hv, n, x, y, z);
        rebuilt++;
        if (m?.quads) curMain.set(m.key, m);
        else curMain.delete(chunkKey(x, y, z));
      }
      const before = sel;
      sel = resolve();
      const sv: ViewSpec = { hidden: hv.hidden, selection: sel };
      // 照 owner.prepChunk：外擴 1 格裡沒有選到的格子＝空的（plan v25 工作包 2.1）
      const selChunks = planner.selectionKeys(doc.st, sel);
      for (const [x, y, z] of selectionAfterStep(planner, doc, r.changes, before, sel, new Set(curSel.keys()))) {
        const m = !sel.size || chunkSkippable(doc.cur, n, x, y, z) || !selChunks.has(chunkKey(x, y, z)) ? null : buildChunk('selection', src, sv, n, x, y, z);
        rebuiltSel++;
        if (m?.quads) curSel.set(m.key, m);
        else curSel.delete(chunkKey(x, y, z));
      }
    }
    let bad = 0;
    const full = meshAll(doc, 'main', hv, n);
    for (const k of new Set([...curMain.keys(), ...full.keys()])) if (!sameMesh(curMain.get(k), full.get(k))) bad++;
    const fullSel = meshAll(doc, 'selection', { hidden: hv.hidden, selection: sel }, n);
    let badSel = 0;
    for (const k of new Set([...curSel.keys(), ...fullSel.keys()])) if (!sameMesh(curSel.get(k), fullSel.get(k))) badSel++;
    if (ok(!bad && !badSel, `50 步之後增量和全量不同的網格塊：主 ${bad}、選取 ${badSel}`)) pass(`連續 50 步編輯，主圖層重建 ${rebuilt}、選取圖層重建 ${rebuiltSel} 個網格塊，結果和全量重建相同`);
    curMain = full;
    curSel = fullSel;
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
    hid[mats[1]] = 1;
    let bad = 0;
    let hits = 0;
    const lo: Vec3 = [doc.cur.origin[0] * 16, doc.cur.origin[1] * 16, doc.cur.origin[2] * 16];
    const hi: Vec3 = [lo[0] + doc.cur.size[0] * 16 - 1, lo[1] + doc.cur.size[1] * 16 - 1, lo[2] + doc.cur.size[2] * 16 - 1];
    for (let k = 0; k < 1000; k++) {
      const c: Vec3 = [(cb2.x0 + cb2.x1) / 2, (cb2.y0 + cb2.y1) / 2, (cb2.z0 + cb2.z1) / 2];
      const th = R.next() * Math.PI * 2;
      const ph = Math.acos(2 * R.next() - 1);
      const dir: Vec3 = [Math.sin(ph) * Math.cos(th), Math.sin(ph) * Math.sin(th), Math.cos(ph)];
      const origin: Vec3 = [c[0] - dir[0] * 600 + (R.next() - 0.5) * 80, c[1] - dir[1] * 600 + (R.next() - 0.5) * 80, c[2] - dir[2] * 600 + (R.next() - 0.5) * 80];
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
    if (ok(!bad, `射線不同 ${bad} 條`)) pass(`1,000 條射線：命中序列和稠密陣列逐格前進相同（共 ${hits.toLocaleString()} 個命中）`);
  }
}

/** 舊寫法（7fd1b81 的 chunkCodes 'selection' 分支）：readBox＋idsBox 逐格判斷。對照用。 */
function selectionCodesOld(doc: Doc, view: ViewSpec, n: number, cx: number, cy: number, cz: number): Uint16Array {
  const box = chunkPadBox(n, cx, cy, cz);
  const m = readBox(doc.pool, doc.cur, box);
  const ids = doc.st.idsBox(doc.cur, box);
  const o = new Uint16Array(m.length);
  for (let i = 0; i < m.length; i++) {
    const v = m[i];
    o[i] = v !== AIR && !view.hidden[v] && ids[i] >= 0 && view.selection.has(ids[i]) ? v : 0;
  }
  return o;
}

/** 隨機 200 個網格塊（含邊界、隱藏材質、多選）：selectionCodes＝舊寫法；選取網格塊集合以外的一定全是 0。 */
function selectionCodesCheck(name: string, model: Model) {
  const doc = loadDoc(model);
  const R = rng(17);
  const n = 32;
  const cb = contentBox(doc.cur)!;
  const comps = doc.st.list();
  const planner = new MeshPlanner(n);
  let bad = 0;
  let outside = 0;
  let nonzero = 0;
  for (let k = 0; k < 200; k++) {
    if (k % 20 === 0 && k) {
      // 偶爾改一下模型（換掉的磚、新的片段）
      const c = R.pick(comps.filter((x) => x.count < 50000));
      doc.apply({ kind: R.next() < 0.5 ? 'translate' : 'push', keys: [doc.st.list().find((x) => x.mat === c.mat)!.key], dir: R.pick(DIRS), n: 1 });
    }
    const list = doc.st.list();
    const ids = new Set(Array.from({ length: R.int(1, 3) }, () => doc.st.idOfKey(R.pick(list).key)));
    const hidden = new Uint8Array(256);
    if (R.next() < 0.4) hidden[R.pick(list).mat] = 1;
    const view: ViewSpec = { hidden, selection: ids };
    // 含內容外框外面一點（邊界）
    const cx = R.int(Math.floor(cb.x0 / n) - 1, Math.floor(cb.x1 / n) + 1);
    const cy = R.int(Math.floor(cb.y0 / n) - 1, Math.floor(cb.y1 / n) + 1);
    const cz = R.int(Math.floor(cb.z0 / n) - 1, Math.floor(cb.z1 / n) + 1);
    const want = selectionCodesOld(doc, view, n, cx, cy, cz);
    const got = chunkCodes('selection', { pool: doc.pool, table: doc.cur, st: doc.st }, view, n, cx, cy, cz);
    if (!eqBytes(new Uint8Array(want.buffer), new Uint8Array(got.buffer))) bad++;
    const any = want.some((v) => v !== 0);
    if (any) nonzero++;
    if (any && !planner.selectionKeys(doc.st, ids).has(chunkKey(cx, cy, cz))) outside++;
  }
  if (ok(!bad && !outside, `${name}：selectionCodes 和舊寫法不同 ${bad} 塊；選取網格塊集合以外卻有內容 ${outside} 塊`)) pass(`${name}：200 個網格塊的選取顯示碼和舊寫法逐格相同（${nonzero} 塊有內容）`);
}

/** 選取描邊（plan v27 §5.5）：網格塊 16 與 32 拆回單位線相同且無重複；和整個選取網格的 EdgesGeometry（30°）線集合相同。 */
function outlineCheck(name: string, model: Model) {
  const doc = loadDoc(model);
  const comps = doc.st.list();
  const mats = [...new Set(comps.map((c) => c.mat))];
  const R = rng(23);
  const sels: { label: string; ids: Set<number>; hid: Uint8Array }[] = [];
  const idOf = (c: { key: string }) => doc.st.idOfKey(c.key);
  const hid = new Uint8Array(256);
  hid[mats[1]] = 1;
  sels.push({ label: '3 個結構', ids: new Set([idOf(comps.find((c) => c.mat === 3)!), idOf(comps[comps.length - 1]), idOf(comps.find((c) => c.mat === mats[1])!)]), hid: new Uint8Array(256) });
  sels.push({ label: '隱藏一種材質', ids: sels[0].ids, hid });
  sels.push({ label: '全部結構', ids: new Set(comps.map(idOf)), hid: new Uint8Array(256) });
  const small = comps.filter((c) => c.count < 3000);
  for (let k = 0; k < 3 && small.length; k++) sels.push({ label: `隨機 ${k + 1}`, ids: new Set(Array.from({ length: R.int(1, 4) }, () => idOf(R.pick(small)))), hid: new Uint8Array(256) });
  for (const s of sels) {
    const sv: ViewSpec = { hidden: s.hid, selection: s.ids };
    const sets: Set<string>[] = [];
    let dups = 0;
    for (const n of [16, 32]) {
      const set = new Set<string>();
      const dup = { n: 0 };
      for (const m of meshAll(doc, 'selection', sv, n).values()) {
        if (!m.lines) dups++;
        else unitLines(m.lines, m.origin, set, dup);
      }
      dups += dup.n;
      sets.push(set);
    }
    let diff = 0;
    for (const k of sets[0]) if (!sets[1].has(k)) diff++;
    for (const k of sets[1]) if (!sets[0].has(k)) diff++;
    // 對照：整個選取網格（單位面）做一次 EdgesGeometry
    const faces = new Map<string, number>();
    const fd = { n: 0 };
    for (const m of meshAll(doc, 'selection', sv, 32).values()) unitFaces(m, faces, fd);
    const pos: number[] = [];
    for (const key of faces.keys()) {
      const [x, y, z, ni] = key.split(',').map(Number);
      const a = ni >> 1;
      const u = (a + 1) % 3;
      const v = (a + 2) % 3;
      const c = [x, y, z];
      const base = c[a] + (ni & 1 ? 0 : 1);
      const pt = (du: number, dv: number) => {
        const p = [0, 0, 0];
        p[a] = base;
        p[u] = c[u] + du;
        p[v] = c[v] + dv;
        return p;
      };
      const q = [pt(0, 0), pt(1, 0), pt(1, 1), pt(0, 1)];
      const tri = ni & 1 ? [0, 2, 1, 0, 3, 2] : [0, 1, 2, 0, 2, 3];
      for (const i of tri) pos.push(...q[i]);
    }
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
    const e = new EdgesGeometry(g, 30).getAttribute('position');
    const ref = new Set<string>();
    for (let i = 0; i < e.count; i += 2) {
      const p = [e.getX(i), e.getY(i), e.getZ(i)];
      const q = [e.getX(i + 1), e.getY(i + 1), e.getZ(i + 1)];
      const a = p[0] !== q[0] ? 0 : p[1] !== q[1] ? 1 : 2;
      const lo = p[a] < q[a] ? p : q;
      ref.add(`${a}:${lo.join(',')}`);
    }
    let bad = 0;
    for (const k of ref) if (!sets[0].has(k)) bad++;
    for (const k of sets[0]) if (!ref.has(k)) bad++;
    if (ok(!dups && !diff && !bad && sets[0].size > 0, `${name} 選取描邊（${s.label}）：缺 lines 或重複 ${dups}、16 與 32 不同 ${diff}、和 EdgesGeometry 不同 ${bad}（線 ${sets[0].size}）`))
      pass(`${name} 選取描邊（${s.label}）：${sets[0].size.toLocaleString()} 條單位線，網格塊 16＝32、無重複，和整個網格的 EdgesGeometry 相同（${faces.size.toLocaleString()} 個單位面）`);
  }
}

/** 正式路徑：只有 greedyChunk 有面（quads > 0）的網格塊才算線（faces.ts、jobs.ts、owner 都是這樣）。 */
function formalLines(codes: Uint16Array, n: number, origin: Vec3) {
  return greedyChunk(codes, n, 0, origin).quads ? outlineChunk(codes, n) : null;
}

/** 體素函式 at 在 [lo, lo+S)³ 裡：網格塊 16 與 32（正式路徑）拆回單位線相同、無重複，而且等於逐線暴力數 4 格。 */
function outlineVoxCheck(label: string, at: (x: number, y: number, z: number) => number, lo: number, S: number) {
  const sets: Set<string>[] = [];
  const dup = { n: 0 };
  for (const n of [16, 32]) {
    const set = new Set<string>();
    for (let cz = Math.floor(lo / n); cz * n < lo + S; cz++)
      for (let cy = Math.floor(lo / n); cy * n < lo + S; cy++)
        for (let cx = Math.floor(lo / n); cx * n < lo + S; cx++) {
          const P = n + 2;
          const codes = new Uint16Array(P * P * P);
          for (let z = 0; z < P; z++) for (let y = 0; y < P; y++) for (let x = 0; x < P; x++) codes[(z * P + y) * P + x] = at(cx * n + x - 1, cy * n + y - 1, cz * n + z - 1);
          const l = formalLines(codes, n, [cx * n, cy * n, cz * n]);
          if (l) unitLines(l, [cx * n, cy * n, cz * n], set, dup);
        }
    sets.push(set);
  }
  // 暴力：每條單位線看圍著它的 4 格
  const want = new Set<string>();
  for (let z = lo; z <= lo + S; z++)
    for (let y = lo; y <= lo + S; y++)
      for (let x = lo; x <= lo + S; x++)
        for (let a = 0; a < 3; a++) {
          const u = (a + 1) % 3;
          const v = (a + 2) % 3;
          const p = [x, y, z];
          const c = [0, 0, 0, 0].map((_, i) => {
            const q = [p[0], p[1], p[2]];
            q[u] -= i & 1 ? 0 : 1;
            q[v] -= i & 2 ? 0 : 1;
            return at(q[0], q[1], q[2]);
          });
          const cnt = c[0] + c[1] + c[2] + c[3];
          if (cnt === 1 || cnt === 3 || (cnt === 2 && c[0] === c[3])) want.add(`${a}:${p.join(',')}`);
        }
  let diff = 0;
  for (const k of want) if (!sets[0].has(k) || !sets[1].has(k)) diff++;
  for (const k of sets[0]) if (!want.has(k)) diff++;
  for (const k of sets[1]) if (!want.has(k)) diff++;
  if (ok(!dup.n && !diff && want.size > 0, `${label}描邊：重複 ${dup.n}、和暴力不同 ${diff}`)) pass(`${label}描邊：${want.size.toLocaleString()} 條單位線，網格塊 16＝32＝逐線暴力、無重複（只收有面的網格塊）`);
}

/** 隨機雜訊體素（有很多對角、交叉）。 */
function outlineNoiseCheck() {
  const R = rng(31);
  const S = 64;
  const lo = -3;
  const vox = new Uint8Array(S * S * S);
  for (let i = 0; i < vox.length; i++) vox[i] = R.next() < 0.3 ? 1 : 0;
  outlineVoxCheck('雜訊體素', (x, y, z) => (x < lo || y < lo || z < lo || x >= lo + S || y >= lo + S || z >= lo + S ? 0 : vox[((z - lo) * S + (y - lo)) * S + (x - lo)]), lo, S);
}

/** 實心塊挖掉一柱（柱沿 axis，另兩軸從 32 起挖到底）：凹角稜線在 n 的倍數上，歸屬格可能完全在內部的網格塊。 */
function outlineDugCheck() {
  for (const axis of [0, 1, 2])
    outlineVoxCheck(
      `實心塊挖一柱（軸 ${'xyz'[axis]}）`,
      (x, y, z) => {
        const p = [x, y, z];
        if (p.some((v) => v < 0 || v >= 64)) return 0;
        return p[(axis + 1) % 3] >= 32 && p[(axis + 2) % 3] >= 32 ? 0 : 1;
      },
      -2,
      68,
    );
}

export function run() {
  section('mesh：選取顯示碼逐磚產生（plan v25 工作包 2.2）');
  selectionCodesCheck('簡單範例 ×1', { demo: 1, scale: 1 });
  selectionCodesCheck('複雜範例 ×1', { demo: 2, scale: 1 });
  section('mesh：選取描邊（plan v27 §5.5）');
  outlineNoiseCheck();
  outlineDugCheck();
  outlineCheck('簡單範例 ×1', { demo: 1, scale: 1 });
  outlineCheck('複雜範例 ×1', { demo: 2, scale: 1 });
  one('簡單範例 ×1', { demo: 1, scale: 1 });
  one('複雜範例 ×1', { demo: 2, scale: 1 });
}
