// 單位面展開（取回自 c314ca2:src/core/mesh/legacy.ts 的 unitFaces；只給對照腳本用，不進 src/）。
import type { ChunkMesh } from '../../src/core/mesh/greedy';

/** 展開成單位面：每個面＝(格子, 法線編號, 顯示碼)。對照腳本用。 */
export function unitFaces(m: ChunkMesh, out: Map<string, number>, dup: { n: number }) {
  for (let q = 0; q < m.quads; q++) {
    const at = m.attrs;
    const code = at[q * 16] | (at[q * 16 + 2] << 8);
    const ni = at[q * 16 + 1];
    const a = ni >> 1;
    const neg = ni & 1;
    const P = m.positions;
    let lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (let c = 0; c < 4; c++)
      for (let k = 0; k < 3; k++) {
        const v = P[(q * 4 + c) * 3 + k] + m.origin[k];
        lo[k] = Math.min(lo[k], v);
        hi[k] = Math.max(hi[k], v);
      }
    const u = (a + 1) % 3;
    const w = (a + 2) % 3;
    const cell = [0, 0, 0];
    cell[a] = neg ? lo[a] : lo[a] - 1;
    for (let i = lo[u]; i < hi[u]; i++)
      for (let j = lo[w]; j < hi[w]; j++) {
        cell[u] = i;
        cell[w] = j;
        const key = `${cell[0]},${cell[1]},${cell[2]},${ni}`;
        if (out.has(key)) dup.n++;
        out.set(key, code);
      }
    lo = hi;
  }
}
