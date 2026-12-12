// 暫存層（plan v24 §3.5）：在磚表上面蓋一層「寫到才複製」的磚，推拉的規則只讀寫這一層。
// 另外每格一個選取標記（第幾個選到的結構＋1），跟著資料一起移動。checkpoint／rollback 可以疊好幾層（預覽往回拖用）。
import type { Pool } from '../store/pool';
import { type BrickTable, brickAt, contentBox } from '../store/table';
import { type Box, type Vec3, AIR, B, BMASK, BS, BSHIFT, bkey, bkeyVec } from '../types';
import type { Txn } from '../store/txn';
import { type RowMasks, clearCell, fullRowMask } from './rowmask';

interface Level {
  data: Map<number, Uint8Array | null>;
  tags: Map<number, Uint16Array | null>;
  /** 暫存層複本的整排同材質摘要（存法同 data）。 */
  masks: Map<number, Uint32Array | null>;
  bounds: Box;
}

const idx = (x: number, y: number, z: number) => (((z & BMASK) << BSHIFT) + (y & BMASK)) * B + (x & BMASK);

export class Overlay {
  /** 寫過的磚（私有的複本）。 */
  readonly data = new Map<number, Uint8Array>();
  /** 有選取標記的磚。 */
  readonly tags = new Map<number, Uint16Array>();
  /** 暫存層自己的複本的整排同材質摘要（plan v25 工作包 3.3；寫入時只清不設）。 */
  readonly masks = new Map<number, Uint32Array>();
  /** 內容（非空氣）一定在這個範圍裡；範圍外都是空氣。 */
  bounds: Box;
  private levels: Level[] = [];
  /** 讀的快取：上一次讀的那塊磚。 */
  private lk = NaN;
  private ld: Uint8Array | null = null;
  private lu = 0;
  /** 讀了幾格（bench 用）。 */
  reads = 0;
  /** 排快取（plan v25 工作包 8；內容由 rows.ts 管）。rollback 一律清掉。 */
  rowCache: unknown = null;

  constructor(
    readonly pool: Pool,
    readonly base: BrickTable,
    readonly rowMasks: RowMasks | null = null,
  ) {
    const cb = contentBox(base);
    this.bounds = cb ?? { x0: 0, y0: 0, z0: 0, x1: -1, y1: -1, z1: -1 };
  }

  get(x: number, y: number, z: number): number {
    this.reads++;
    const k = bkey(x >> BSHIFT, y >> BSHIFT, z >> BSHIFT);
    if (k !== this.lk) {
      this.lk = k;
      const d = this.data.get(k);
      if (d) this.ld = d;
      else {
        const c = brickAt(this.base, x >> BSHIFT, y >> BSHIFT, z >> BSHIFT);
        if (c >= 0) this.ld = this.pool.data(c);
        else {
          this.ld = null;
          this.lu = -c - 1;
        }
      }
    }
    return this.ld ? this.ld[idx(x, y, z)] : this.lu;
  }

  /** 這塊磚的私有複本（第一次寫到時複製；記進最上面那一層 checkpoint）。 */
  private own(k: number): Uint8Array {
    let d = this.data.get(k);
    if (!d) {
      d = new Uint8Array(BS);
      const [bx, by, bz] = bkeyVec(k);
      const c = brickAt(this.base, bx, by, bz);
      if (c >= 0) d.set(this.pool.data(c));
      else d.fill(-c - 1);
      const top = this.levels[this.levels.length - 1];
      if (top && !top.data.has(k)) {
        top.data.set(k, null);
        top.masks.set(k, null);
      }
      this.data.set(k, d);
      if (this.rowMasks) this.masks.set(k, c >= 0 ? this.rowMasks.of(c).slice() : fullRowMask());
    } else {
      const top = this.levels[this.levels.length - 1];
      if (top && !top.data.has(k)) {
        top.data.set(k, d.slice());
        const m = this.masks.get(k);
        top.masks.set(k, m ? m.slice() : null);
      }
    }
    if (k === this.lk) this.ld = d;
    return d;
  }

  set(x: number, y: number, z: number, m: number) {
    const k = bkey(x >> BSHIFT, y >> BSHIFT, z >> BSHIFT);
    const d = this.data.get(k);
    const i = idx(x, y, z);
    if (d && d[i] === m) {
      // 沒變：不必記
    } else {
      if (!d && this.get(x, y, z) === m) return;
      this.own(k)[i] = m;
      const mk = this.masks.get(k);
      if (mk) clearCell(mk, i);
    }
    if (m !== AIR) {
      const b = this.bounds;
      if (x < b.x0) b.x0 = x;
      if (x > b.x1) b.x1 = x;
      if (y < b.y0) b.y0 = y;
      if (y > b.y1) b.y1 = y;
      if (z < b.z0) b.z0 = z;
      if (z > b.z1) b.z1 = z;
    }
  }

  /**
   * 一塊磚的參照（走排時整段處理用）：rd＝內容（null＝整塊同材質 ru）、rt＝選取標記（null＝沒有）、
   * rc＝整排同材質摘要（null＝沒有；整塊同材質的磚本來就整段跳過）。
   */
  rd: Uint8Array | null = null;
  ru = 0;
  rt: Uint16Array | null = null;
  rc: Uint32Array | null = null;
  ref(bx: number, by: number, bz: number) {
    const k = bkey(bx, by, bz);
    const d = this.data.get(k);
    if (d) {
      this.rd = d;
      this.rc = this.masks.get(k) ?? null;
    } else {
      const c = brickAt(this.base, bx, by, bz);
      if (c >= 0) {
        this.rd = this.pool.data(c);
        this.rc = this.rowMasks ? this.rowMasks.of(c) : null;
      } else {
        this.rd = null;
        this.ru = -c - 1;
        this.rc = null;
      }
    }
    this.rt = this.tags.get(k) ?? null;
  }

  tag(x: number, y: number, z: number): number {
    const t = this.tags.get(bkey(x >> BSHIFT, y >> BSHIFT, z >> BSHIFT));
    return t ? t[idx(x, y, z)] : 0;
  }

  setTag(x: number, y: number, z: number, v: number) {
    const k = bkey(x >> BSHIFT, y >> BSHIFT, z >> BSHIFT);
    let t = this.tags.get(k);
    const i = idx(x, y, z);
    if (!t) {
      if (!v) return;
      t = new Uint16Array(BS);
      this.tags.set(k, t);
      const top = this.levels[this.levels.length - 1];
      if (top && !top.tags.has(k)) top.tags.set(k, null);
    } else {
      if (t[i] === v) return;
      const top = this.levels[this.levels.length - 1];
      if (top && !top.tags.has(k)) top.tags.set(k, t.slice());
    }
    t[i] = v;
  }

  /** 初始的選取標記：一整塊磚的標記直接給（mask[i] 非 0 的格子標成 v）。 */
  initTags(k: number, mask: Uint8Array, v: number) {
    let t = this.tags.get(k);
    if (!t) this.tags.set(k, (t = new Uint16Array(BS)));
    for (let i = 0; i < BS; i++) if (mask[i]) t[i] = v;
  }

  checkpoint(): number {
    this.levels.push({ data: new Map(), tags: new Map(), masks: new Map(), bounds: { ...this.bounds } });
    return this.levels.length - 1;
  }

  /** 回到 checkpoint cp 剛建立時的樣子（cp 這一層也拿掉）。 */
  rollback(cp: number) {
    while (this.levels.length > cp) {
      const lv = this.levels.pop()!;
      for (const [k, d] of lv.data) {
        if (d) this.data.set(k, d);
        else this.data.delete(k);
      }
      for (const [k, t] of lv.tags) {
        if (t) this.tags.set(k, t);
        else this.tags.delete(k);
      }
      for (const [k, m] of lv.masks) {
        if (m) this.masks.set(k, m);
        else this.masks.delete(k);
      }
      this.bounds = lv.bounds;
    }
    this.lk = NaN;
    this.rowCache = null;
  }

  /** 丟掉 cp 以上的 checkpoint，保留目前的內容。 */
  release(cp = 0) {
    while (this.levels.length > cp) {
      const lv = this.levels.pop()!;
      const below = this.levels[this.levels.length - 1];
      if (!below) continue;
      for (const [k, d] of lv.data) if (!below.data.has(k)) below.data.set(k, d);
      for (const [k, t] of lv.tags) if (!below.tags.has(k)) below.tags.set(k, t);
      for (const [k, m] of lv.masks) if (!below.masks.has(k)) below.masks.set(k, m);
    }
  }

  get depth() {
    return this.levels.length;
  }

  /** 和底下的磚表不同的格子的外框（逐格比；只看寫過的磚）。 */
  changedBox(): Box | null {
    let b: Box | null = null;
    for (const [k, d] of this.data) {
      const [bx, by, bz] = bkeyVec(k);
      const c = brickAt(this.base, bx, by, bz);
      const o = c >= 0 ? this.pool.data(c) : null;
      const u = -c - 1;
      for (let i = 0; i < BS; i++) {
        if ((o ? o[i] : u) === d[i]) continue;
        const x = bx * B + (i & 15);
        const y = by * B + ((i >> 4) & 15);
        const z = bz * B + (i >> 8);
        if (!b) b = { x0: x, y0: y, z0: z, x1: x, y1: y, z1: z };
        else {
          if (x < b.x0) b.x0 = x;
          if (x > b.x1) b.x1 = x;
          if (y < b.y0) b.y0 = y;
          if (y > b.y1) b.y1 = y;
          if (z < b.z0) b.z0 = z;
          if (z > b.z1) b.z1 = z;
        }
      }
    }
    return b;
  }

  touchedBricks(): Vec3[] {
    return [...this.data.keys()].map(bkeyVec);
  }

  flushTo(txn: Txn) {
    for (const [k, d] of this.data) {
      const [bx, by, bz] = bkeyVec(k);
      txn.putBrick(bx, by, bz, d);
    }
  }
}
