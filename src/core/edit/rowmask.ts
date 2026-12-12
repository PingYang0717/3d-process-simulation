// 磚內整排同材質的摘要（plan v25 工作包 3）：一般磚、軸 a、磚內的排 (lu, lw)：沿 a 的 16 格材質都相同＝1。
// 每軸 256 位元（8 個 Uint32），三軸共 24 個 Uint32；位元編號：軸 a 的第 lw*16+lu 位（lu、lw 同 rows.ts 的 lidx）。
// 池裡的槽位提交後內容不會再變，所以以槽位為 key 快取；槽位被回收時清掉。
import type { Pool } from '../store/pool';

/** 算一塊磚的整排同材質摘要。 */
export function computeRowMask(d: Uint8Array, out?: Uint32Array): Uint32Array {
  const m = out ?? new Uint32Array(24);
  m.fill(0);
  // x 軸：lu＝y、lw＝z；index＝(z*16+y)*16+x
  for (let z = 0; z < 16; z++)
    for (let y = 0; y < 16; y++) {
      const i0 = (z * 16 + y) * 16;
      const v = d[i0];
      let same = true;
      for (let x = 1; x < 16; x++)
        if (d[i0 + x] !== v) {
          same = false;
          break;
        }
      if (same) {
        const b = z * 16 + y;
        m[b >> 5] |= 1 << (b & 31);
      }
    }
  // y 軸：lu＝x、lw＝z；index＝(z*16+y)*16+x
  for (let z = 0; z < 16; z++)
    for (let x = 0; x < 16; x++) {
      const i0 = z * 256 + x;
      const v = d[i0];
      let same = true;
      for (let y = 1; y < 16; y++)
        if (d[i0 + y * 16] !== v) {
          same = false;
          break;
        }
      if (same) {
        const b = z * 16 + x;
        m[8 + (b >> 5)] |= 1 << (b & 31);
      }
    }
  // z 軸：lu＝x、lw＝y；index＝(z*16+y)*16+x
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 16; x++) {
      const i0 = y * 16 + x;
      const v = d[i0];
      let same = true;
      for (let z = 1; z < 16; z++)
        if (d[i0 + z * 256] !== v) {
          same = false;
          break;
        }
      if (same) {
        const b = y * 16 + x;
        m[16 + (b >> 5)] |= 1 << (b & 31);
      }
    }
  return m;
}

export const rowUniform = (mask: Uint32Array, a: number, lu: number, lw: number) => ((mask[a * 8 + (lw >> 1)] >>> (((lw & 1) << 4) + lu)) & 1) === 1;

/** 寫入一格之後：那一格在三個軸上所屬的排清成 0。 */
export function clearCell(mask: Uint32Array, i: number): void {
  const x = i & 15;
  const y = (i >> 4) & 15;
  const z = i >> 8;
  let b = z * 16 + y;
  mask[b >> 5] &= ~(1 << (b & 31));
  b = z * 16 + x;
  mask[8 + (b >> 5)] &= ~(1 << (b & 31));
  b = y * 16 + x;
  mask[16 + (b >> 5)] &= ~(1 << (b & 31));
}

/** 整塊同材質的磚：每一排都同材質。 */
export const fullRowMask = () => new Uint32Array(24).fill(0xffffffff);

/** 池裡槽位的摘要快取：第一次用到才算；槽位被回收時清掉。 */
export class RowMasks {
  private cache = new Map<number, Uint32Array>();
  constructor(readonly pool: Pool) {
    const prev = pool.onFree;
    pool.onFree = (slot) => {
      this.cache.delete(slot);
      prev?.(slot);
    };
  }

  of(slot: number): Uint32Array {
    let m = this.cache.get(slot);
    if (!m) {
      m = computeRowMask(this.pool.data(slot));
      this.cache.set(slot, m);
    }
    return m;
  }

  get size() {
    return this.cache.size;
  }
}
