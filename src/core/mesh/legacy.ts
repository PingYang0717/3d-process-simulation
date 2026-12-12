// 除錯與對照用（plan v24 §3.7）：精簡的網格展開成舊格式的三個浮點陣列（每個三角形 3 個頂點，非索引）。
import { type ChunkMesh, NORMALS } from './greedy';

export function toLegacyGeometry(m: ChunkMesh, palette: Float32Array) {
  const n = m.indices.length;
  const positions = new Float32Array(n * 3);
  const normals = new Float32Array(n * 3);
  const colors = new Float32Array(n * 3);
  for (let k = 0; k < n; k++) {
    const v = m.indices[k];
    const mat = m.attrs[v * 4];
    const nn = NORMALS[m.attrs[v * 4 + 1]];
    for (let a = 0; a < 3; a++) {
      positions[k * 3 + a] = m.positions[v * 3 + a] + m.origin[a];
      normals[k * 3 + a] = nn[a];
      colors[k * 3 + a] = palette[mat * 3 + a];
    }
  }
  return { positions, normals, colors, quads: m.quads };
}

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
    let hi = [-Infinity, -Infinity, -Infinity];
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
