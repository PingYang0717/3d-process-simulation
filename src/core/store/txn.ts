// 交易（plan v24 §3.3、〈指導〉第 4 節）：寫入時複製。寫到的磚先複製成私有的槽位，commit 時正規化
// （全部相同＝整塊同材質；和原本相同＝不列入 changes），產生新的磚表。abort 丟掉私有的槽位。
import { type Box, type Vec3, B, BMASK, BS, BSHIFT, bkey, bkeyVec } from '../types';
import type { Pool } from './pool';
import { type BrickTable, brickAt, uniformCode, withBricks } from './table';

export interface BrickChange {
  brick: Vec3;
  before: number;
  after: number;
}

/** 磚內容全部相同時回材質，否則 -1。 */
export function uniformOf(d: Uint8Array): number {
  const m = d[0];
  for (let i = 1; i < BS; i++) if (d[i] !== m) return -1;
  return m;
}

export class Txn {
  private priv = new Map<number, number>();
  private done = false;
  constructor(
    readonly pool: Pool,
    readonly base: BrickTable,
  ) {}

  /** 這塊磚的私有槽位（第一次寫到時複製）。 */
  private own(bx: number, by: number, bz: number): Uint8Array {
    const k = bkey(bx, by, bz);
    let s = this.priv.get(k);
    if (s === undefined) {
      s = this.pool.alloc();
      const d = this.pool.data(s);
      const c = brickAt(this.base, bx, by, bz);
      if (c >= 0) d.set(this.pool.data(c));
      else d.fill(-c - 1);
      this.priv.set(k, s);
    }
    return this.pool.data(s);
  }

  get(x: number, y: number, z: number): number {
    const s = this.priv.get(bkey(x >> BSHIFT, y >> BSHIFT, z >> BSHIFT));
    const i = (((z & BMASK) << BSHIFT) + (y & BMASK)) * B + (x & BMASK);
    if (s !== undefined) return this.pool.data(s)[i];
    const c = brickAt(this.base, x >> BSHIFT, y >> BSHIFT, z >> BSHIFT);
    return c < 0 ? -c - 1 : this.pool.data(c)[i];
  }

  set(x: number, y: number, z: number, m: number) {
    this.own(x >> BSHIFT, y >> BSHIFT, z >> BSHIFT)[(((z & BMASK) << BSHIFT) + (y & BMASK)) * B + (x & BMASK)] = m;
  }

  /** 一排寫入（軸序同 readRow）。 */
  writeRow(axis: 0 | 1 | 2, u: number, w: number, from: number, data: Uint8Array) {
    for (let k = 0; k < data.length; k++) {
      const q = from + k;
      if (axis === 0) this.set(q, u, w, data[k]);
      else if (axis === 1) this.set(u, q, w, data[k]);
      else this.set(u, w, q, data[k]);
    }
  }

  writeBox(box: Box, data: Uint8Array) {
    let k = 0;
    for (let z = box.z0; z <= box.z1; z++) for (let y = box.y0; y <= box.y1; y++) for (let x = box.x0; x <= box.x1; x++) this.set(x, y, z, data[k++]);
  }

  /** 整塊磚換成這份內容（暫存層提交時用）。 */
  putBrick(bx: number, by: number, bz: number, data: Uint8Array) {
    this.own(bx, by, bz).set(data);
  }

  /** 整塊磚換成同一材質。 */
  fillBrick(bx: number, by: number, bz: number, m: number) {
    this.own(bx, by, bz).fill(m);
  }

  /** 新的磚表與換掉的磚。after 是一般磚時帶著交易配的那一個引用（呼叫端接手）；沒有改變時回原本的表。 */
  commit(): { table: BrickTable; changes: BrickChange[] } {
    if (this.done) throw new Error('交易已經結束');
    this.done = true;
    const changes: BrickChange[] = [];
    const set: { brick: Vec3; code: number }[] = [];
    const keys = [...this.priv.keys()].sort((a, b) => a - b);
    for (const k of keys) {
      const s = this.priv.get(k)!;
      const [bx, by, bz] = bkeyVec(k);
      const d = this.pool.data(s);
      const before = brickAt(this.base, bx, by, bz);
      const u = uniformOf(d);
      let after: number;
      if (u >= 0) {
        this.pool.release(s);
        after = uniformCode(u);
        if (after === before) continue;
      } else {
        if (before >= 0) {
          const o = this.pool.data(before);
          let same = true;
          for (let i = 0; i < BS; i++)
            if (o[i] !== d[i]) {
              same = false;
              break;
            }
          if (same) {
            this.pool.release(s);
            continue;
          }
        }
        after = s;
      }
      changes.push({ brick: [bx, by, bz], before, after });
      set.push({ brick: [bx, by, bz], code: after });
    }
    this.priv.clear();
    return { table: changes.length ? withBricks(this.base, set) : this.base, changes };
  }

  abort() {
    if (this.done) return;
    this.done = true;
    for (const s of this.priv.values()) this.pool.release(s);
    this.priv.clear();
  }
}
