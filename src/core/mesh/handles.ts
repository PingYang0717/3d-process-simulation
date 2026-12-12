// 箭頭的位置（plan v24 §3.8；搬自 handles3d.ts 的 surfaceHandles）：六個面把手貼在結構實際的表面上，
// 每一面挑「那個方向最外側的格子」裡、面內離 anchor 最近的那一格。讀名牌陣列換成讀結構所佔的磚的選取遮罩。
import type { BrickTable } from '../store/table';
import type { Structures } from '../struct/graph';
import { type Box, type Vec3, B, BS, bkeyVec } from '../types';

export interface FaceHandle {
  kind: 'face';
  dir: Vec3;
  /** 面中央（格子角＝整數）。 */
  pos: Vec3;
}

const SIX: Vec3[] = [
  [0, -1, 0],
  [0, 1, 0],
  [-1, 0, 0],
  [1, 0, 0],
  [0, 0, -1],
  [0, 0, 1],
];

const OFF = 32768;
const rk = (u: number, w: number) => (w + OFF) * 65536 + (u + OFF);

/** 結構每一排在三個軸上的最小、最大座標：ext[a]＝Map(排 → [min, max])。 */
export function rowExtents(st: Structures, t: BrickTable, id: number): Map<number, [number, number]>[] {
  const s = st.byId.get(id);
  const ext = [new Map<number, [number, number]>(), new Map<number, [number, number]>(), new Map<number, [number, number]>()];
  if (!s) return ext;
  const mask = new Uint8Array(BS);
  const mn = new Int32Array(256 * 3);
  const mx = new Int32Array(256 * 3);
  for (const bk of s.bricks.keys()) {
    st.maskIn(t, id, bk, mask);
    const [bx, by, bz] = bkeyVec(bk);
    mn.fill(99);
    mx.fill(-1);
    for (let i = 0; i < BS; i++) {
      if (!mask[i]) continue;
      const x = i & 15;
      const y = (i >> 4) & 15;
      const z = i >> 8;
      // 軸 0 的排＝(y, z)；軸 1＝(x, z)；軸 2＝(x, y)
      let r = z * 16 + y;
      if (x < mn[r]) mn[r] = x;
      if (x > mx[r]) mx[r] = x;
      r = 256 + z * 16 + x;
      if (y < mn[r]) mn[r] = y;
      if (y > mx[r]) mx[r] = y;
      r = 512 + y * 16 + x;
      if (z < mn[r]) mn[r] = z;
      if (z > mx[r]) mx[r] = z;
    }
    const base = [bx * B, by * B, bz * B];
    for (let a = 0; a < 3; a++) {
      const u = a === 0 ? 1 : 0;
      const w = a === 2 ? 1 : 2;
      for (let lw = 0; lw < 16; lw++)
        for (let lu = 0; lu < 16; lu++) {
          const r = a * 256 + lw * 16 + lu;
          if (mx[r] < 0) continue;
          const key = rk(base[u] + lu, base[w] + lw);
          const lo = base[a] + mn[r];
          const hi = base[a] + mx[r];
          const e = ext[a].get(key);
          if (!e) ext[a].set(key, [lo, hi]);
          else {
            if (lo < e[0]) e[0] = lo;
            if (hi > e[1]) e[1] = hi;
          }
        }
    }
  }
  return ext;
}

export function surfaceHandles(st: Structures, t: BrickTable, id: number, anchor: Vec3): FaceHandle[] {
  const s = st.byId.get(id);
  if (!s) return [];
  const b: Box = s.comp.bbox;
  const ext = rowExtents(st, t, id);
  const l = [b.x0, b.y0, b.z0];
  const h = [b.x1, b.y1, b.z1];
  return SIX.map((dir) => {
    const a = dir[0] ? 0 : dir[1] ? 1 : 2;
    const sg = dir[a];
    const u = a === 0 ? 1 : 0;
    const w = a === 2 ? 1 : 2;
    const outer = (pu: number, pw: number) => {
      const e = ext[a].get(rk(pu, pw));
      return e ? (sg > 0 ? e[1] : e[0]) : null;
    };
    const cu = Math.max(l[u], Math.min(h[u], Math.floor(anchor[u])));
    const cw = Math.max(l[w], Math.min(h[w], Math.floor(anchor[w])));
    const R = Math.max(cu - l[u], h[u] - cu, cw - l[w], h[w] - cw);
    let bd = Infinity;
    let best: Vec3 | null = null;
    const tryRow = (pu: number, pw: number) => {
      if (pu < l[u] || pu > h[u] || pw < l[w] || pw > h[w]) return;
      const d = (pu - cu) ** 2 + (pw - cw) ** 2;
      if (d >= bd) return;
      const tt = outer(pu, pw);
      if (tt === null) return;
      bd = d;
      const pos: Vec3 = [0, 0, 0];
      pos[u] = pu + 0.5;
      pos[w] = pw + 0.5;
      pos[a] = sg > 0 ? tt + 1 : tt;
      best = pos;
    };
    for (let r = 0; r <= R && r * r < bd; r++) {
      if (r === 0) {
        tryRow(cu, cw);
        continue;
      }
      for (let d = -r; d <= r; d++) {
        tryRow(cu + d, cw - r);
        tryRow(cu + d, cw + r);
        if (d > -r && d < r) {
          tryRow(cu - r, cw + d);
          tryRow(cu + r, cw + d);
        }
      }
    }
    const fb: Vec3 = [(l[0] + h[0] + 1) / 2, (l[1] + h[1] + 1) / 2, (l[2] + h[2] + 1) / 2];
    fb[a] = sg > 0 ? h[a] + 1 : l[a];
    return { kind: 'face' as const, dir, pos: best ?? fb };
  });
}
