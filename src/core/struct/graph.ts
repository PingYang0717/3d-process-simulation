// 兩層名牌的第二層（plan v24 §3.4、〈指導〉第 6 節）：片段（磚內名牌）跨磚相連成結構。
// Structures 跟著 Scenario 走，不是全域單例。片段的編號＝磚座標的編碼 × 4096 ＋ 磚內第幾個片段。
import type { Pool } from '../store/pool';
import { type BrickTable, brickAt } from '../store/table';
import { type Box, type Comp, type Vec3, AIR, B, BS, bkey, bkeyVec, scanKey, scanKeyVec } from '../types';
import { type SlotLabels, fragAt, labelBrick, uniformLabels } from './local';
import { initialNames } from './names';

export interface SInfo {
  id: number;
  comp: Comp;
  /** 片段所在的磚 → 片段（磚內編號）。 */
  bricks: Map<number, number[]>;
  /** 掃描順序最前面的那一格（scanKey）。 */
  first: number;
}

export const fragId = (bk: number, fi: number) => bk * 4096 + fi;
export const fragBrick = (f: number) => Math.floor(f / 4096);
export const fragLocal = (f: number) => f % 4096;

/** 一步之後名牌的變化（復原／重做用）：受影響的結構換掉前後的樣子、片段歸屬、清單順序。 */
export interface StructPatch {
  before: SInfo[];
  after: SInfo[];
  orderBefore: number[];
  orderAfter: number[];
  keySeqBefore: number;
  keySeqAfter: number;
  /** 片段歸屬的變化：[片段, 之前的結構, 之後的結構]（-1＝沒有）。 */
  own: [number, number, number][];
  bytes: number;
}

/** 平移的結構：照位移對應（名稱延續的投票用）。 */
export interface MoveHint {
  ids: Set<number>;
  shift: Vec3;
}

/** 名稱延續的各階段計時（bench 用）。 */
export const structStats = { frags: 0, cells: 0, ms: 0 };

export class Structures {
  byId = new Map<number, SInfo>();
  /** 清單順序（和舊核心 comps 陣列的順序相同：名稱延續的新 key 依這個順序配）。 */
  order: number[] = [];
  /** 片段 → 結構。 */
  owner = new Map<number, number>();
  nextId = 1;
  /** 新結構的 key 從這裡開始（和舊核心的編輯器相同）。 */
  keySeq = 1000;
  /** 磚內名牌（掛在槽位上）。 */
  private cache = new Map<number, SlotLabels>();
  /** 唯讀共用另一份的磚內名牌快取（view）：缺的現算、不存。 */
  private src: Structures | null = null;

  constructor(
    readonly pool: Pool,
    public matName: (id: number) => string,
    hook = true,
  ) {
    if (!hook) return;
    const prev = pool.onFree;
    pool.onFree = (slot) => {
      this.cache.delete(slot);
      prev?.(slot);
    };
  }

  /**
   * 對答案用（plan v26 W3）：一份新的 Structures，唯讀共用 src 的磚內名牌快取。
   * 不掛 pool.onFree、不寫進 src 的快取（缺的現算、用完就丟）。
   */
  static view(src: Structures): Structures {
    const v = new Structures(src.pool, src.matName, false);
    v.src = src;
    return v;
  }

  /** 磚內名牌：整塊同材質的磚直接給；一般磚第一次用到才算（或由幫手算好放進來）。 */
  labelsOf(code: number): SlotLabels {
    if (code < 0) return uniformLabels(-code - 1);
    if (this.src) return this.src.cache.get(code) ?? labelBrick(this.pool.data(code));
    let l = this.cache.get(code);
    if (!l) {
      l = labelBrick(this.pool.data(code));
      this.cache.set(code, l);
    }
    return l;
  }

  /** 幫手算好的磚內名牌。 */
  putLabels(slot: number, l: SlotLabels) {
    this.cache.set(slot, l);
  }

  hasLabels(slot: number) {
    return this.cache.has(slot);
  }

  /** 全部重建（載入時）。 */
  build(t: BrickTable) {
    const g = this.buildSteps(t, Infinity);
    while (!g.next().done);
  }

  /** 全部重建，可讓出：每 yieldMs 讓出一次（對答案用；build 是一口氣跑完）。結果和 build 相同。 */
  *buildSteps(t: BrickTable, yieldMs = 8): Generator<void, void> {
    let ty = performance.now();
    let nb = 0;
    const due = () => (++nb & 63) === 0 && performance.now() - ty > yieldMs;
    this.byId.clear();
    this.owner.clear();
    this.order = [];
    const frags: { id: number; mat: number; count: number; box: Box; first: number }[] = [];
    const index = new Map<number, number>();
    const [sx, sy, sz] = t.size;
    const [ox, oy, oz] = t.origin;
    for (let z = 0, i = 0; z < sz; z++)
      for (let y = 0; y < sy; y++)
        for (let x = 0; x < sx; x++, i++) {
          const code = t.cells[i];
          if (code === -1) continue;
          if (due()) {
            yield;
            ty = performance.now();
          }
          const bx = x + ox;
          const by = y + oy;
          const bz = z + oz;
          const l = this.labelsOf(code);
          const bk = bkey(bx, by, bz);
          l.frags.forEach((f, fi) => {
            index.set(fragId(bk, fi), frags.length);
            frags.push({ id: fragId(bk, fi), mat: f.mat, count: f.count, box: globalBox(bx, by, bz, f.box), first: firstKey(bx, by, bz, f.first) });
          });
        }
    const uf = new UnionFind(frags.length);
    for (let z = 0, i = 0; z < sz; z++)
      for (let y = 0; y < sy; y++)
        for (let x = 0; x < sx; x++, i++) {
          const code = t.cells[i];
          if (code === -1) continue;
          if (due()) {
            yield;
            ty = performance.now();
          }
          const bx = x + ox;
          const by = y + oy;
          const bz = z + oz;
          for (let a = 0; a < 3; a++) {
            const nx = bx + (a === 0 ? 1 : 0);
            const ny = by + (a === 1 ? 1 : 0);
            const nz = bz + (a === 2 ? 1 : 0);
            const nc = brickAt(t, nx, ny, nz);
            if (nc === -1) continue;
            this.joinFace(code, bkey(bx, by, bz), nc, bkey(nx, ny, nz), a, (p, q) => uf.union(index.get(p)!, index.get(q)!));
          }
        }
    const groups = new Map<number, number[]>();
    for (let k = 0; k < frags.length; k++) {
      const r = uf.find(k);
      const g = groups.get(r);
      if (g) g.push(k);
      else groups.set(r, [k]);
    }
    const raw: SInfo[] = [];
    for (const ks of groups.values()) {
      const s = this.newInfo(ks.map((k) => frags[k]));
      raw.push(s);
    }
    raw.sort((p, q) => p.first - q.first);
    initialNames(raw.map((s) => s.comp), this.matName);
    raw.forEach((s, i) => {
      s.comp.key = `c${i}`;
      this.byId.set(s.id, s);
      this.order.push(s.id);
      for (const [bk, fis] of s.bricks) for (const fi of fis) this.owner.set(fragId(bk, fi), s.id);
    });
    this.keySeq = 1000;
  }

  /** 一個新的結構（片段的資料 → 數量、外框、第一格）。key／label 之後再給。 */
  newInfo(fs: { id: number; mat: number; count: number; box: Box; first: number }[]): SInfo {
    const bricks = new Map<number, number[]>();
    let count = 0;
    let first = Infinity;
    const bb: Box = { ...fs[0].box };
    for (const f of fs) {
      count += f.count;
      if (f.first < first) first = f.first;
      bb.x0 = Math.min(bb.x0, f.box.x0);
      bb.y0 = Math.min(bb.y0, f.box.y0);
      bb.z0 = Math.min(bb.z0, f.box.z0);
      bb.x1 = Math.max(bb.x1, f.box.x1);
      bb.y1 = Math.max(bb.y1, f.box.y1);
      bb.z1 = Math.max(bb.z1, f.box.z1);
      const bk = Math.floor(f.id / 4096);
      const l = bricks.get(bk);
      if (l) l.push(f.id % 4096);
      else bricks.set(bk, [f.id % 4096]);
    }
    return { id: this.nextId++, comp: { key: '', label: '', mat: fs[0].mat, count, bbox: bb, seed: scanKeyVec(first) }, bricks, first };
  }

  /**
   * 兩塊相鄰的磚（b 在 a 的 +axis 那一邊）貼著的那一面：同材質的格子所屬的片段連起來。
   */
  joinFace(ca: number, ka: number, cb: number, kb: number, axis: number, join: (fa: number, fb: number) => void) {
    if (ca < 0 && cb < 0) {
      if (ca === cb && ca !== -1) join(fragId(ka, 0), fragId(kb, 0));
      return;
    }
    const la = this.labelsOf(ca);
    const lb = this.labelsOf(cb);
    const da = ca >= 0 ? this.pool.data(ca) : null;
    const db = cb >= 0 ? this.pool.data(cb) : null;
    const ma = -ca - 1;
    const mb = -cb - 1;
    // 同一對片段只連一次
    let lastA = -1;
    let lastB = -1;
    for (let v = 0; v < B; v++)
      for (let u = 0; u < B; u++) {
        // a 那一面（axis 方向 15）與 b 那一面（0）
        let ia: number;
        let ib: number;
        if (axis === 0) {
          ia = (v * B + u) * B + 15;
          ib = (v * B + u) * B;
        } else if (axis === 1) {
          ia = (v * B + 15) * B + u;
          ib = v * B * B + u;
        } else {
          ia = (15 * B + v) * B + u;
          ib = v * B + u;
        }
        const m = da ? da[ia] : ma;
        if (m === AIR) continue;
        const n = db ? db[ib] : mb;
        if (m !== n) continue;
        const fa = fragAt(la, ia);
        const fb = fragAt(lb, ib);
        if (fa === lastA && fb === lastB) continue;
        lastA = fa;
        lastB = fb;
        join(fragId(ka, fa), fragId(kb, fb));
      }
  }

  /** 這一格屬於哪個結構（id；-1＝空氣）。 */
  structAt(t: BrickTable, x: number, y: number, z: number, owner: Map<number, number> = this.owner): number {
    const bx = x >> 4;
    const by = y >> 4;
    const bz = z >> 4;
    const c = brickAt(t, bx, by, bz);
    if (c === -1) return -1;
    const fi = fragAt(this.labelsOf(c), (((z & 15) << 4) + (y & 15)) * B + (x & 15));
    if (fi < 0) return -1;
    return owner.get(fragId(bkey(bx, by, bz), fi)) ?? -1;
  }

  /** 一個範圍裡每一格的結構 id（-1＝空氣），x 最快、z 最慢。 */
  idsBox(t: BrickTable, box: Box, out?: Int32Array, owner: Map<number, number> = this.owner): Int32Array {
    const W = box.x1 - box.x0 + 1;
    const H = box.y1 - box.y0 + 1;
    const D = box.z1 - box.z0 + 1;
    const o = out ?? new Int32Array(W * H * D);
    o.fill(-1);
    for (let bz = box.z0 >> 4; bz <= box.z1 >> 4; bz++)
      for (let by = box.y0 >> 4; by <= box.y1 >> 4; by++)
        for (let bx = box.x0 >> 4; bx <= box.x1 >> 4; bx++) {
          const c = brickAt(t, bx, by, bz);
          if (c === -1) continue;
          const l = this.labelsOf(c);
          const bk = bkey(bx, by, bz);
          const ids = l.frags.map((_, fi) => owner.get(fragId(bk, fi)) ?? -9);
          const x0 = Math.max(box.x0, bx * B);
          const x1 = Math.min(box.x1, bx * B + 15);
          const y0 = Math.max(box.y0, by * B);
          const y1 = Math.min(box.y1, by * B + 15);
          const z0 = Math.max(box.z0, bz * B);
          const z1 = Math.min(box.z1, bz * B + 15);
          for (let z = z0; z <= z1; z++)
            for (let y = y0; y <= y1; y++) {
              let k = ((z - box.z0) * H + (y - box.y0)) * W + (x0 - box.x0);
              let i = (((z & 15) << 4) + (y & 15)) * B + (x0 & 15);
              for (let x = x0; x <= x1; x++, k++, i++) {
                const f = l.local ? l.local[i] - 1 : 0;
                if (f >= 0) o[k] = ids[f];
              }
            }
        }
    return o;
  }

  keyAt(t: BrickTable, x: number, y: number, z: number): string | null {
    const id = this.structAt(t, x, y, z);
    return id < 0 ? null : (this.byId.get(id)?.comp.key ?? null);
  }

  idOfKey(key: string): number {
    for (const s of this.byId.values()) if (s.comp.key === key) return s.id;
    return -1;
  }

  /** 結構所佔的磚。 */
  bricksOf(id: number): Iterable<Vec3> {
    const s = this.byId.get(id);
    return s ? [...s.bricks.keys()].map(bkeyVec) : [];
  }

  list(): Comp[] {
    return this.order.map((id) => this.byId.get(id)!.comp);
  }

  /** 這個結構在這塊磚裡佔的格子（1＝是）。 */
  maskIn(t: BrickTable, id: number, bk: number, out: Uint8Array): boolean {
    const s = this.byId.get(id);
    const fis = s?.bricks.get(bk);
    out.fill(0);
    if (!fis) return false;
    const [bx, by, bz] = bkeyVec(bk);
    const l = this.labelsOf(brickAt(t, bx, by, bz));
    if (!l.local) {
      out.fill(1);
      return true;
    }
    const want = new Uint8Array(l.frags.length + 1);
    for (const fi of fis) want[fi + 1] = 1;
    const loc = l.local;
    for (let i = 0; i < BS; i++) if (want[loc[i]]) out[i] = 1;
    return true;
  }

  /** 套用一步的名牌變化（update 算完、重做）。 */
  reapply(p: StructPatch) {
    for (const s of p.before) this.byId.delete(s.id);
    for (const s of p.after) this.byId.set(s.id, s);
    for (const [f, , a] of p.own) {
      if (a < 0) this.owner.delete(f);
      else this.owner.set(f, a);
    }
    this.order = p.orderAfter.slice();
    this.keySeq = p.keySeqAfter;
  }

  /** 復原一步的名牌變化。 */
  revert(p: StructPatch) {
    for (const s of p.after) this.byId.delete(s.id);
    for (const s of p.before) this.byId.set(s.id, s);
    for (const [f, b] of p.own) {
      if (b < 0) this.owner.delete(f);
      else this.owner.set(f, b);
    }
    this.order = p.orderBefore.slice();
    this.keySeq = p.keySeqBefore;
  }

  /** 改材質名稱：label 的前綴跟著換。 */
  rename(id: number, old: string, name: string) {
    for (const s of this.byId.values()) if (s.comp.mat === id && s.comp.label.startsWith(old)) s.comp = { ...s.comp, label: name + s.comp.label.slice(old.length) };
  }
}

export const globalBox = (bx: number, by: number, bz: number, b: [number, number, number, number, number, number]): Box => ({
  x0: bx * B + b[0],
  y0: by * B + b[1],
  z0: bz * B + b[2],
  x1: bx * B + b[3],
  y1: by * B + b[4],
  z1: bz * B + b[5],
});
export const firstKey = (bx: number, by: number, bz: number, i: number) => scanKey(bx * B + (i & 15), by * B + ((i >> 4) & 15), bz * B + (i >> 8));

export class UnionFind {
  parent: Int32Array;
  constructor(n: number) {
    this.parent = new Int32Array(n);
    for (let i = 0; i < n; i++) this.parent[i] = i;
  }
  find(k: number): number {
    const p = this.parent;
    while (p[k] !== k) {
      p[k] = p[p[k]];
      k = p[k];
    }
    return k;
  }
  union(a: number, b: number) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[Math.max(ra, rb)] = Math.min(ra, rb);
  }
}
