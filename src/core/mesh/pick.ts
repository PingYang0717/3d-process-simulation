// 點選（plan v24 §3.8）：射線逐格前進（和在稠密陣列上逐格走的結果相同），整塊空氣或整塊被隱藏的磚不讀內容。
// 碰到之後繼續往前，每碰到一個新的結構記一個命中，最多 max 個。
import type { Pool } from '../store/pool';
import { type BrickTable, brickAt } from '../store/table';
import type { Structures } from '../struct/graph';
import { type Vec3, AIR, B } from '../types';

export interface PickHit {
  key: string;
  /** 命中的那一格。 */
  cell: Vec3;
  /** 射線進入那一格的面的法線（朝射線來的方向）。 */
  normal: Vec3;
  /** 射線上的距離（dir 為單位向量時＝格數）。 */
  t: number;
}

export interface Ray {
  origin: Vec3;
  dir: Vec3;
}

/** 射線和外框的交集 [t0, t1]；沒有交到回 null。 */
function clip(r: Ray, lo: Vec3, hi: Vec3): [number, number] | null {
  let t0 = 0;
  let t1 = Infinity;
  for (let a = 0; a < 3; a++) {
    const o = r.origin[a];
    const d = r.dir[a];
    if (Math.abs(d) < 1e-12) {
      if (o < lo[a] || o > hi[a]) return null;
      continue;
    }
    let ta = (lo[a] - o) / d;
    let tb = (hi[a] - o) / d;
    if (ta > tb) [ta, tb] = [tb, ta];
    if (ta > t0) t0 = ta;
    if (tb < t1) t1 = tb;
    if (t0 > t1) return null;
  }
  return [t0, t1];
}

/**
 * 逐格走過射線（Amanatides–Woo）。visit(x, y, z, axis, t) 回傳 true 就停；axis＝進入這一格時跨過的軸（第一格＝-1）。
 * 範圍：lo..hi（格座標，含）。
 */
export function walkRay(r: Ray, lo: Vec3, hi: Vec3, visit: (x: number, y: number, z: number, axis: number, t: number) => boolean) {
  const c = clip(r, lo, [hi[0] + 1, hi[1] + 1, hi[2] + 1]);
  if (!c) return;
  const [t0, t1] = c;
  const p = [0, 0, 0];
  const step = [0, 0, 0];
  const tMax = [Infinity, Infinity, Infinity];
  const tDelta = [Infinity, Infinity, Infinity];
  for (let a = 0; a < 3; a++) {
    const x = r.origin[a] + r.dir[a] * (t0 + 1e-9);
    p[a] = Math.min(hi[a], Math.max(lo[a], Math.floor(x)));
    const d = r.dir[a];
    if (d > 0) {
      step[a] = 1;
      tMax[a] = (p[a] + 1 - r.origin[a]) / d;
      tDelta[a] = 1 / d;
    } else if (d < 0) {
      step[a] = -1;
      tMax[a] = (p[a] - r.origin[a]) / d;
      tDelta[a] = -1 / d;
    }
  }
  let axis = -1;
  let t = t0;
  for (;;) {
    if (visit(p[0], p[1], p[2], axis, t)) return;
    const a = tMax[0] < tMax[1] ? (tMax[0] < tMax[2] ? 0 : 2) : tMax[1] < tMax[2] ? 1 : 2;
    t = tMax[a];
    if (t > t1) return;
    p[a] += step[a];
    if (p[a] < lo[a] || p[a] > hi[a]) return;
    tMax[a] += tDelta[a];
    axis = a;
  }
}

export function pick(pool: Pool, table: BrickTable, st: Pick<Structures, 'structAt' | 'byId'>, hidden: Uint8Array, r: Ray, max = 8): PickHit[] {
  const lo: Vec3 = [table.origin[0] * B, table.origin[1] * B, table.origin[2] * B];
  const hi: Vec3 = [lo[0] + table.size[0] * B - 1, lo[1] + table.size[1] * B - 1, lo[2] + table.size[2] * B - 1];
  const hits: PickHit[] = [];
  const seen = new Set<number>();
  let bk = NaN;
  let skip = false;
  let data: Uint8Array | null = null;
  let um = 0;
  walkRay(r, lo, hi, (x, y, z, axis, t) => {
    const bx = x >> 4;
    const by = y >> 4;
    const bz = z >> 4;
    const k = (bz * 4096 + by) * 4096 + bx;
    if (k !== bk) {
      bk = k;
      const c = brickAt(table, bx, by, bz);
      data = c >= 0 ? pool.data(c) : null;
      um = -c - 1;
      skip = !data && (um === AIR || !!hidden[um]);
    }
    if (skip) return false;
    const m = data ? data[(((z & 15) << 4) + (y & 15)) * B + (x & 15)] : um;
    if (m === AIR || hidden[m]) return false;
    const id = st.structAt(table, x, y, z);
    if (id < 0 || seen.has(id)) return false;
    seen.add(id);
    const normal: Vec3 = [0, 0, 0];
    if (axis >= 0) normal[axis] = r.dir[axis] > 0 ? -1 : 1;
    hits.push({ key: st.byId.get(id)!.comp.key, cell: [x, y, z], normal, t });
    return hits.length >= max;
  });
  return hits;
}
