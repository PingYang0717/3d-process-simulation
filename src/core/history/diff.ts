// 和原始比（plan v24 W3）：與原始不同的磚、差異格數與外框、「改了哪些」要的每個結構的差異格數。
// 只看目前和原始的磚表不同的磚；格子逐一比只在這些磚裡做。
import type { Doc } from '../doc';
import { brickAt, forEachBrick } from '../store/table';
import { type Box, type Comp, type Vec3, B, BS } from '../types';

export interface DiffSummary {
  /** 和原始不同的磚。 */
  bricks: Vec3[];
  count: number;
  box: Box | null;
}

/** 目前和原始不同的磚（表值不同；同一個槽位或同一種整塊＝相同）。 */
export function diffBricks(doc: Doc): Vec3[] {
  const out: Vec3[] = [];
  const seen = new Set<string>();
  const visit = (bx: number, by: number, bz: number) => {
    const k = `${bx},${by},${bz}`;
    if (seen.has(k)) return;
    seen.add(k);
    if (brickAt(doc.cur, bx, by, bz) !== brickAt(doc.base, bx, by, bz)) out.push([bx, by, bz]);
  };
  if (doc.cur !== doc.base) {
    forEachBrick(doc.cur, visit);
    forEachBrick(doc.base, visit);
  }
  return out;
}

const brickBytes = (doc: Doc, code: number, out: Uint8Array) => (code >= 0 ? doc.pool.data(code) : out.fill(-code - 1));

export function diffSummary(doc: Doc): DiffSummary {
  const g = diffSummarySteps(doc);
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

/** 同 diffSummary，每 64 塊磚讓出一次（owner 在一步之後分段算，plan v25 工作包 5）。 */
export function* diffSummarySteps(doc: Doc): Generator<void, DiffSummary> {
  const bricks = diffBricks(doc);
  let count = 0;
  let box: Box | null = null;
  const ta = new Uint8Array(BS);
  const tb = new Uint8Array(BS);
  let n = 0;
  for (const [bx, by, bz] of bricks) {
    if ((++n & 63) === 0) yield;
    const a = brickBytes(doc, brickAt(doc.cur, bx, by, bz), ta);
    const b = brickBytes(doc, brickAt(doc.base, bx, by, bz), tb);
    for (let i = 0; i < BS; i++) {
      if (a[i] === b[i]) continue;
      count++;
      const x = bx * B + (i & 15);
      const y = by * B + ((i >> 4) & 15);
      const z = bz * B + (i >> 8);
      if (!box) box = { x0: x, y0: y, z0: z, x1: x, y1: y, z1: z };
      else {
        if (x < box.x0) box.x0 = x;
        if (x > box.x1) box.x1 = x;
        if (y < box.y0) box.y0 = y;
        if (y > box.y1) box.y1 = y;
        if (z < box.z0) box.z0 = z;
        if (z > box.z1) box.z1 = z;
      }
    }
  }
  return { bricks, count, box };
}

/** 「改了哪些」的一個結構：目前的（null＝已經消失）、原始的（null＝新出現）、和原始不同的格數。 */
export interface StructureChange {
  cur: Comp | null;
  orig: Comp | null;
  voxels: number;
}

/**
 * 搬自 changes.ts 的比對：每個目前的結構和原始的同 key 結構配對；整個搬走而換了 key 的，用「同材質、同格數、同外框大小」
 * （配不到而那個材質剛好各只有一個也算）配回去。組文字留在畫面那一邊。
 */
export function structureChanges(doc: Doc): StructureChange[] {
  const snap = doc.baseSnap;
  if (!snap || doc.cur === doc.base) return [];
  const cc = doc.st.list();
  const curIdx = new Map(doc.st.order.map((id, i) => [id, i]));
  const baseById = new Map(snap.infos.map((s) => [s.id, s]));
  const oc = snap.order.map((id) => baseById.get(id)!.comp);
  const baseIdx = new Map(snap.order.map((id, i) => [id, i]));
  const nCur = new Int32Array(cc.length);
  const nOrig = new Int32Array(oc.length);
  const ta = new Uint8Array(BS);
  const tb = new Uint8Array(BS);
  for (const [bx, by, bz] of diffBricks(doc)) {
    const box = { x0: bx * B, y0: by * B, z0: bz * B, x1: bx * B + 15, y1: by * B + 15, z1: bz * B + 15 };
    const a = brickBytes(doc, brickAt(doc.cur, bx, by, bz), ta);
    const b = brickBytes(doc, brickAt(doc.base, bx, by, bz), tb);
    const ia = doc.st.idsBox(doc.cur, box);
    const ib = doc.st.idsBox(doc.base, box, undefined, snap.owner);
    for (let i = 0; i < BS; i++) {
      if (a[i] === b[i]) continue;
      const ca = ia[i] >= 0 ? (curIdx.get(ia[i]) ?? -1) : -1;
      const cb = ib[i] >= 0 ? (baseIdx.get(ib[i]) ?? -1) : -1;
      if (ca >= 0) nCur[ca]++;
      if (cb >= 0 && (ca < 0 || cc[ca].key !== oc[cb].key)) nOrig[cb]++;
    }
  }
  const origIdx = new Map(oc.map((c, i) => [c.key, i]));
  const alive = new Set(cc.map((c) => c.key));
  const gone = oc.flatMap((o, i) => (o.mat !== 0 && !alive.has(o.key) ? [i] : []));
  const fresh = cc.flatMap((c, i) => (c.mat !== 0 && !origIdx.has(c.key) ? [i] : []));
  const dims = (b: Box) => `${b.x1 - b.x0},${b.y1 - b.y0},${b.z1 - b.z0}`;
  const pair = new Map<number, number>();
  const used = new Set<number>();
  for (const ci of fresh) {
    const c = cc[ci];
    const oi = gone.find((g) => !used.has(g) && oc[g].mat === c.mat && oc[g].count === c.count && dims(oc[g].bbox) === dims(c.bbox));
    if (oi !== undefined) (pair.set(ci, oi), used.add(oi));
  }
  for (const ci of fresh) {
    if (pair.has(ci)) continue;
    const same = (m: number) => fresh.filter((f) => !pair.has(f) && cc[f].mat === m).length === 1;
    const cand = gone.filter((g) => !used.has(g) && oc[g].mat === cc[ci].mat);
    if (cand.length === 1 && same(cc[ci].mat)) (pair.set(ci, cand[0]), used.add(cand[0]));
  }
  const out: StructureChange[] = [];
  cc.forEach((c, i) => {
    if (c.mat === 0) return;
    const oi = origIdx.get(c.key) ?? pair.get(i);
    const o = oi === undefined ? null : oc[oi];
    const voxels = nCur[i] + (oi === undefined ? 0 : nOrig[oi]);
    if (!voxels && o && o.mat === c.mat) return;
    out.push({ cur: c, orig: o, voxels });
  });
  for (const i of gone) if (!used.has(i)) out.push({ cur: null, orig: oc[i], voxels: nOrig[i] });
  return out;
}
