// 磚表（plan v24 §3.3）：不可變的值。每格 >= 0＝槽位；< 0＝整塊同材質（材質＝-v-1）。表外＝空氣。
import { type Box, type Vec3, B, BMASK, BS, BSHIFT } from '../types';
import type { Pool } from './pool';

export interface BrickTable {
  /** 表的 (0,0,0) 是哪一塊磚（磚座標）。 */
  origin: Vec3;
  /** 每軸幾塊磚。 */
  size: Vec3;
  cells: Int32Array;
}

export const AIR_CODE = -1;
export const uniformCode = (m: number) => -m - 1;
export const uniformMat = (code: number) => -code - 1;

export function emptyTable(): BrickTable {
  return { origin: [0, 0, 0], size: [0, 0, 0], cells: new Int32Array(0) };
}

/** 表外回 -1（空氣）。 */
export function brickAt(t: BrickTable, bx: number, by: number, bz: number): number {
  const x = bx - t.origin[0];
  const y = by - t.origin[1];
  const z = bz - t.origin[2];
  if (x < 0 || y < 0 || z < 0 || x >= t.size[0] || y >= t.size[1] || z >= t.size[2]) return AIR_CODE;
  return t.cells[(z * t.size[1] + y) * t.size[0] + x];
}

export const inTable = (t: BrickTable, bx: number, by: number, bz: number) =>
  bx >= t.origin[0] && by >= t.origin[1] && bz >= t.origin[2] && bx < t.origin[0] + t.size[0] && by < t.origin[1] + t.size[1] && bz < t.origin[2] + t.size[2];

export function get(p: Pool, t: BrickTable, x: number, y: number, z: number): number {
  const c = brickAt(t, x >> BSHIFT, y >> BSHIFT, z >> BSHIFT);
  if (c < 0) return -c - 1;
  return p.data(c)[(((z & BMASK) << BSHIFT) + (y & BMASK)) * B + (x & BMASK)];
}

/** 一排（沿 axis，另外兩軸 u、w 固定；u、w 依軸序：x 軸＝(y, z)、y 軸＝(x, z)、z 軸＝(x, y)）從 from 到 to（含）讀進 out[0..]。 */
export function readRow(p: Pool, t: BrickTable, axis: 0 | 1 | 2, u: number, w: number, from: number, to: number, out: Uint8Array): void {
  let k = 0;
  let q = from;
  while (q <= to) {
    const bq = q >> BSHIFT;
    const end = Math.min(to, (bq << BSHIFT) + BMASK);
    const c = axis === 0 ? brickAt(t, bq, u >> BSHIFT, w >> BSHIFT) : axis === 1 ? brickAt(t, u >> BSHIFT, bq, w >> BSHIFT) : brickAt(t, u >> BSHIFT, w >> BSHIFT, bq);
    const n = end - q + 1;
    if (c < 0) out.fill(-c - 1, k, k + n);
    else {
      const d = p.data(c);
      const lu = u & BMASK;
      const lw = w & BMASK;
      let i: number;
      let st: number;
      if (axis === 0) {
        i = (lw * B + lu) * B + (q & BMASK);
        st = 1;
      } else if (axis === 1) {
        i = (lw * B + (q & BMASK)) * B + lu;
        st = B;
      } else {
        i = ((q & BMASK) * B + lw) * B + lu;
        st = B * B;
      }
      for (let j = 0; j < n; j++, i += st) out[k + j] = d[i];
    }
    k += n;
    q = end + 1;
  }
}

/** 外框裡的材質（x 最快）。 */
export function readBox(p: Pool, t: BrickTable, box: Box, out?: Uint8Array): Uint8Array {
  const W = box.x1 - box.x0 + 1;
  const H = box.y1 - box.y0 + 1;
  const D = box.z1 - box.z0 + 1;
  const o = out ?? new Uint8Array(W * H * D);
  const row = new Uint8Array(W);
  for (let z = 0; z < D; z++)
    for (let y = 0; y < H; y++) {
      readRow(p, t, 0, y + box.y0, z + box.z0, box.x0, box.x1, row);
      o.set(row, (z * H + y) * W);
    }
  return o;
}

/** 不是整塊空氣的磚的外框（格座標，磚對齊）；沒有回 null。 */
export function contentBox(t: BrickTable): Box | null {
  const [sx, sy, sz] = t.size;
  let x0 = Infinity;
  let y0 = Infinity;
  let z0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  let z1 = -Infinity;
  for (let z = 0, i = 0; z < sz; z++)
    for (let y = 0; y < sy; y++)
      for (let x = 0; x < sx; x++, i++) {
        if (t.cells[i] === AIR_CODE) continue;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
        if (z < z0) z0 = z;
        if (z > z1) z1 = z;
      }
  if (x1 < 0) return null;
  const [ox, oy, oz] = t.origin;
  return { x0: (x0 + ox) * B, y0: (y0 + oy) * B, z0: (z0 + oz) * B, x1: (x1 + ox + 1) * B - 1, y1: (y1 + oy + 1) * B - 1, z1: (z1 + oz + 1) * B - 1 };
}

/** 磚的內容（整塊同材質的磚填成同一值）。 */
export function brickData(p: Pool, code: number, out?: Uint8Array): Uint8Array {
  if (code >= 0) {
    if (!out) return p.data(code);
    out.set(p.data(code));
    return out;
  }
  const o = out ?? new Uint8Array(BS);
  o.fill(-code - 1);
  return o;
}

/** 每一塊磚：fn(磚座標, 值)。 */
export function forEachBrick(t: BrickTable, fn: (bx: number, by: number, bz: number, code: number) => void) {
  const [sx, sy, sz] = t.size;
  const [ox, oy, oz] = t.origin;
  for (let z = 0, i = 0; z < sz; z++) for (let y = 0; y < sy; y++) for (let x = 0; x < sx; x++, i++) fn(x + ox, y + oy, z + oz, t.cells[i]);
}

/** 換掉幾塊磚之後的新表（不可變：配新表；超出範圍時擴大）。 */
export function withBricks(t: BrickTable, set: { brick: Vec3; code: number }[]): BrickTable {
  let [ox, oy, oz] = t.origin;
  let ex = ox + t.size[0];
  let ey = oy + t.size[1];
  let ez = oz + t.size[2];
  const empty = t.cells.length === 0;
  if (empty && set.length) {
    [ox, oy, oz] = set[0].brick;
    [ex, ey, ez] = [ox + 1, oy + 1, oz + 1];
  }
  for (const { brick: [bx, by, bz], code } of set) {
    if (code === AIR_CODE && !inTable(t, bx, by, bz)) continue;
    ox = Math.min(ox, bx);
    oy = Math.min(oy, by);
    oz = Math.min(oz, bz);
    ex = Math.max(ex, bx + 1);
    ey = Math.max(ey, by + 1);
    ez = Math.max(ez, bz + 1);
  }
  const size: Vec3 = [ex - ox, ey - oy, ez - oz];
  let cells: Int32Array;
  if (!empty && ox === t.origin[0] && oy === t.origin[1] && oz === t.origin[2] && size[0] === t.size[0] && size[1] === t.size[1] && size[2] === t.size[2]) cells = t.cells.slice();
  else {
    cells = new Int32Array(size[0] * size[1] * size[2]).fill(AIR_CODE);
    const [sx, sy, sz] = t.size;
    for (let z = 0; z < sz; z++)
      for (let y = 0; y < sy; y++) {
        const src = (z * sy + y) * sx;
        cells.set(t.cells.subarray(src, src + sx), ((z + t.origin[2] - oz) * size[1] + y + t.origin[1] - oy) * size[0] + t.origin[0] - ox);
      }
  }
  for (const { brick: [bx, by, bz], code } of set) {
    if (bx < ox || by < oy || bz < oz || bx >= ex || by >= ey || bz >= ez) continue;
    cells[((bz - oz) * size[1] + by - oy) * size[0] + bx - ox] = code;
  }
  return { origin: [ox, oy, oz], size, cells };
}
