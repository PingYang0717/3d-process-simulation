// 從稠密陣列建磚（plan v24 §3.3）：按 z 每 16 層切成一批，可以交給幫手平行做；assemble 把各批組成磚表。
import { type Vec3, B, BS } from '../types';
import type { Pool } from './pool';
import { type BrickTable, uniformCode } from './table';

export interface BuildBatch {
  /** 這一批的磚 z 範圍 [bz0, bz1)。 */
  bz0: number;
  bz1: number;
  /** 每塊磚：< 0＝整塊同材質；>= 0＝dense 裡的第幾塊。順序 (bz, by, bx)。 */
  codes: Int32Array;
  dense: Uint8Array;
}

/** 磚 z 範圍 [bz0, bz1) 的磚（data 是整個模型，x 最快）。模型外的格子＝空氣。 */
export function buildBatch(data: Uint8Array, dims: Vec3, bz0: number, bz1: number): BuildBatch {
  const [X, Y, Z] = dims;
  const sx = Math.ceil(X / B);
  const sy = Math.ceil(Y / B);
  const codes = new Int32Array((bz1 - bz0) * sx * sy);
  const tmp = new Uint8Array(BS);
  const chunks: Uint8Array[] = [];
  let k = 0;
  for (let bz = bz0; bz < bz1; bz++)
    for (let by = 0; by < sy; by++)
      for (let bx = 0; bx < sx; bx++, k++) {
        const x0 = bx * B;
        const y0 = by * B;
        const z0 = bz * B;
        const w = Math.min(B, X - x0);
        const full = w === B && y0 + B <= Y && z0 + B <= Z;
        if (!full) tmp.fill(0);
        let first = -1;
        let same = full;
        for (let lz = 0; lz < B && z0 + lz < Z; lz++)
          for (let ly = 0; ly < B && y0 + ly < Y; ly++) {
            const src = ((z0 + lz) * Y + y0 + ly) * X + x0;
            const dst = (lz * B + ly) * B;
            tmp.set(data.subarray(src, src + w), dst);
            if (same) {
              if (first < 0) first = data[src];
              for (let i = 0; i < w; i++)
                if (data[src + i] !== first) {
                  same = false;
                  break;
                }
            }
          }
        if (!full) {
          // 邊緣的磚（有一部分在模型外＝空氣）：重新看一次是不是整塊相同
          first = tmp[0];
          same = true;
          for (let i = 1; i < BS; i++)
            if (tmp[i] !== first) {
              same = false;
              break;
            }
        }
        if (same) codes[k] = uniformCode(first);
        else {
          codes[k] = chunks.length;
          chunks.push(tmp.slice());
        }
      }
  const dense = new Uint8Array(chunks.length * BS);
  chunks.forEach((c, i) => dense.set(c, i * BS));
  return { bz0, bz1, codes, dense };
}

/** 各批組成磚表（原點 (0,0,0)）。 */
export function assemble(pool: Pool, dims: Vec3, batches: BuildBatch[]): BrickTable {
  const size: Vec3 = [Math.ceil(dims[0] / B), Math.ceil(dims[1] / B), Math.ceil(dims[2] / B)];
  const cells = new Int32Array(size[0] * size[1] * size[2]).fill(-1);
  const plane = size[0] * size[1];
  for (const b of batches) {
    for (let k = 0; k < b.codes.length; k++) {
      const c = b.codes[k];
      let v = c;
      if (c >= 0) {
        v = pool.alloc();
        pool.data(v).set(b.dense.subarray(c * BS, (c + 1) * BS));
      }
      cells[b.bz0 * plane + k] = v;
    }
  }
  return { origin: [0, 0, 0], size, cells };
}

/** 一次建完（單執行緒）。 */
export function buildTable(pool: Pool, data: Uint8Array, dims: Vec3, batchBricks = 1): BrickTable {
  const sz = Math.ceil(dims[2] / B);
  const batches: BuildBatch[] = [];
  for (let z = 0; z < sz; z += batchBricks) batches.push(buildBatch(data, dims, z, Math.min(sz, z + batchBricks)));
  return assemble(pool, dims, batches);
}
