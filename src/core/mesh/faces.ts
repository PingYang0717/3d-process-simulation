// 顯示碼與圖層（plan v24 §3.7）：這一格要不要畫、畫成什麼材質。0＝不畫（空氣或被隱藏的材質）。
// main＝磚表；selection＝只畫選到的結構；preview＝磚表加暫存層，只限暫存層碰到的網格塊。
import type { Pool } from '../store/pool';
import { type BrickTable, brickAt, readBox } from '../store/table';
import { type Structures, fragId } from '../struct/graph';
import type { OverlayView } from '../store/overlayView';
import { type Box, type Vec3, AIR, B, bkey, bkeyVec } from '../types';
import { type ChunkMesh, chunkKey, greedyChunk } from './greedy';
import { outlineChunk } from './outline';

export type LayerId = 'main' | 'selection' | 'preview';

export interface ViewSpec {
  /** 隱藏的材質（256 格，1＝隱藏）。 */
  hidden: Uint8Array;
  /** 選到的結構 id。 */
  selection: Set<number>;
}

/** 網格塊 (cx, cy, cz) 外擴 1 格的範圍。 */
export const chunkPadBox = (n: number, cx: number, cy: number, cz: number): Box => ({
  x0: cx * n - 1,
  y0: cy * n - 1,
  z0: cz * n - 1,
  x1: cx * n + n,
  y1: cy * n + n,
  z1: cz * n + n,
});

/** 共用模式（plan v25 工作包 7）：網格塊外擴 1 格碰到的磚的表值（幫手照表值直接讀資料池）。 */
export function chunkTableCells(t: BrickTable, n: number, cx: number, cy: number, cz: number): { origin: Vec3; size: Vec3; cells: Int32Array } {
  const pb = chunkPadBox(n, cx, cy, cz);
  const o: Vec3 = [pb.x0 >> 4, pb.y0 >> 4, pb.z0 >> 4];
  const size: Vec3 = [(pb.x1 >> 4) - o[0] + 1, (pb.y1 >> 4) - o[1] + 1, (pb.z1 >> 4) - o[2] + 1];
  const cells = new Int32Array(size[0] * size[1] * size[2]);
  let k = 0;
  for (let z = 0; z < size[2]; z++) for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) cells[k++] = brickAt(t, o[0] + x, o[1] + y, o[2] + z);
  return { origin: o, size, cells };
}

/** 暫存層的一個範圍（寫過的磚讀暫存層，其他讀磚表）。 */
export function overlayBox(ov: OverlayView, box: Box, out?: Uint8Array): Uint8Array {
  const o = readBox(ov.pool, ov.base, box, out);
  const W = box.x1 - box.x0 + 1;
  const H = box.y1 - box.y0 + 1;
  for (const [k, d] of ov.data) {
    const [bx, by, bz] = bkeyVec(k);
    const x0 = Math.max(box.x0, bx * B);
    const x1 = Math.min(box.x1, bx * B + 15);
    const y0 = Math.max(box.y0, by * B);
    const y1 = Math.min(box.y1, by * B + 15);
    const z0 = Math.max(box.z0, bz * B);
    const z1 = Math.min(box.z1, bz * B + 15);
    if (x0 > x1 || y0 > y1 || z0 > z1) continue;
    for (let z = z0; z <= z1; z++)
      for (let y = y0; y <= y1; y++) {
        let k2 = ((z - box.z0) * H + (y - box.y0)) * W + (x0 - box.x0);
        let i = (((z & 15) << 4) + (y & 15)) * B + (x0 & 15);
        for (let x = x0; x <= x1; x++) o[k2++] = d[i++];
      }
  }
  return o;
}

let matBuf = new Uint8Array(0);

/** 一個網格塊的顯示碼（(n+2)³）。 */
export function chunkCodes(
  layer: LayerId,
  src: { pool: Pool; table: BrickTable; st: Structures; ov?: OverlayView | null },
  view: ViewSpec,
  n: number,
  cx: number,
  cy: number,
  cz: number,
  out?: Uint16Array,
): Uint16Array {
  const box = chunkPadBox(n, cx, cy, cz);
  const N = (n + 2) ** 3;
  const o = out ?? new Uint16Array(N);
  const hid = view.hidden;
  if (layer === 'main') return mainCodes(src.pool, src.table, hid, box, o);
  if (layer === 'selection') return selectionCodes(src.pool, src.table, src.st, view.selection, hid, box, o);
  if (matBuf.length < N) matBuf = new Uint8Array(N);
  const m = matBuf.subarray(0, N);
  if (layer === 'preview' && src.ov) overlayBox(src.ov, box, m);
  else readBox(src.pool, src.table, box, m);
  for (let i = 0; i < N; i++) {
    const v = m[i];
    o[i] = v !== AIR && !hid[v] ? v : 0;
  }
  return o;
}

/**
 * selection 圖層（plan v25 工作包 2.2）：逐磚產生。磚裡沒有選到的片段就整塊跳過、不讀格子；
 * 整塊同材質而且唯一的片段被選到＝整段填；其他逐格看那一格的片段有沒有被選到。輸出和「readBox＋idsBox 逐格判斷」相同。
 */
export function selectionCodes(pool: Pick<Pool, 'data'>, table: BrickTable, st: Structures, selIds: Set<number>, hidden: Uint8Array, box: Box, out: Uint16Array): Uint16Array {
  out.fill(0);
  if (!selIds.size) return out;
  const W = box.x1 - box.x0 + 1;
  const H = box.y1 - box.y0 + 1;
  for (let bz = box.z0 >> 4; bz <= box.z1 >> 4; bz++)
    for (let by = box.y0 >> 4; by <= box.y1 >> 4; by++)
      for (let bx = box.x0 >> 4; bx <= box.x1 >> 4; bx++) {
        const c = brickAt(table, bx, by, bz);
        if (c === -1) continue;
        const l = st.labelsOf(c);
        const bk = bkey(bx, by, bz);
        const nf = l.frags.length;
        if (wantBuf.length < nf + 1) wantBuf = new Uint8Array(nf * 2 + 2);
        const want = wantBuf;
        want[0] = 0;
        let any = false;
        for (let fi = 0; fi < nf; fi++) {
          const id = st.owner.get(fragId(bk, fi));
          const w = id !== undefined && selIds.has(id) ? 1 : 0;
          want[fi + 1] = w;
          if (w) any = true;
        }
        if (!any) continue;
        const x0 = Math.max(box.x0, bx * B);
        const x1 = Math.min(box.x1, bx * B + 15);
        const y0 = Math.max(box.y0, by * B);
        const y1 = Math.min(box.y1, by * B + 15);
        const z0 = Math.max(box.z0, bz * B);
        const z1 = Math.min(box.z1, bz * B + 15);
        const len = x1 - x0 + 1;
        if (c < 0) {
          const m = -c - 1;
          const v = m !== AIR && !hidden[m] ? m : 0;
          if (!v) continue;
          for (let z = z0; z <= z1; z++)
            for (let y = y0; y <= y1; y++) {
              const k = ((z - box.z0) * H + (y - box.y0)) * W + (x0 - box.x0);
              out.fill(v, k, k + len);
            }
          continue;
        }
        const d = pool.data(c);
        const loc = l.local!;
        for (let z = z0; z <= z1; z++)
          for (let y = y0; y <= y1; y++) {
            let k = ((z - box.z0) * H + (y - box.y0)) * W + (x0 - box.x0);
            let i = (((z & 15) << 4) + (y & 15)) * B + (x0 & 15);
            for (let x = 0; x < len; x++, i++, k++) {
              if (!want[loc[i]]) continue;
              const v = d[i];
              if (v !== AIR && !hidden[v]) out[k] = v;
            }
          }
      }
  return out;
}
let wantBuf = new Uint8Array(64);

/** main 圖層：逐塊磚直接寫顯示碼（整塊的磚整段填）。共用模式的幫手也用它（pool 只要能讀槽位）。 */
export function mainCodes(pool: Pick<Pool, 'data'>, t: BrickTable, hid: Uint8Array, box: Box, o: Uint16Array): Uint16Array {
  const W = box.x1 - box.x0 + 1;
  const H = box.y1 - box.y0 + 1;
  const map = (v: number) => (v !== AIR && !hid[v] ? v : 0);
  for (let bz = box.z0 >> 4; bz <= box.z1 >> 4; bz++)
    for (let by = box.y0 >> 4; by <= box.y1 >> 4; by++)
      for (let bx = box.x0 >> 4; bx <= box.x1 >> 4; bx++) {
        const c = brickAt(t, bx, by, bz);
        const x0 = Math.max(box.x0, bx * B);
        const x1 = Math.min(box.x1, bx * B + 15);
        const y0 = Math.max(box.y0, by * B);
        const y1 = Math.min(box.y1, by * B + 15);
        const z0 = Math.max(box.z0, bz * B);
        const z1 = Math.min(box.z1, bz * B + 15);
        const len = x1 - x0 + 1;
        if (c < 0) {
          const v = map(-c - 1);
          for (let z = z0; z <= z1; z++)
            for (let y = y0; y <= y1; y++) {
              const k = ((z - box.z0) * H + (y - box.y0)) * W + (x0 - box.x0);
              o.fill(v, k, k + len);
            }
          continue;
        }
        const d = pool.data(c);
        for (let z = z0; z <= z1; z++)
          for (let y = y0; y <= y1; y++) {
            let k = ((z - box.z0) * H + (y - box.y0)) * W + (x0 - box.x0);
            let i = (((z & 15) << 4) + (y & 15)) * B + (x0 & 15);
            for (let x = 0; x < len; x++) {
              const v = d[i++];
              o[k++] = v !== AIR && !hid[v] ? v : 0;
            }
          }
      }
  return o;
}

/**
 * 哪些地方可能有面：每個平面切成磚大小的方塊（nb×nb 個），平面兩側的那兩塊磚是同一塊整塊的磚、
 * 或兩塊都是同一種整塊（表值相同），這一塊就一定沒有面。暫存層寫過的磚算一般磚。
 * 回傳 3 × (n+1) × nb × nb 個旗標（1＝要看）。
 */
export function candidateTiles(t: BrickTable, n: number, cx: number, cy: number, cz: number, ov?: OverlayView | null, out?: Uint8Array): Uint8Array {
  const nb = n / B;
  const o = out ?? new Uint8Array(3 * (n + 1) * nb * nb);
  const org = [cx * n, cy * n, cz * n];
  const code = (p: number[]) => {
    if (ov && ov.data.has(bkey(p[0], p[1], p[2]))) return 0;
    return brickAt(t, p[0], p[1], p[2]);
  };
  const p = [0, 0, 0];
  const q = [0, 0, 0];
  for (let a = 0; a < 3; a++) {
    const u = (a + 1) % 3;
    const v = (a + 2) % 3;
    for (let tt = 0; tt <= n; tt++) {
      const g = org[a] - 1 + tt;
      for (let j = 0; j < nb; j++)
        for (let i = 0; i < nb; i++) {
          p[a] = g >> 4;
          q[a] = (g + 1) >> 4;
          p[u] = q[u] = (org[u] >> 4) + i;
          p[v] = q[v] = (org[v] >> 4) + j;
          const ca = code(p);
          const cb = p[a] === q[a] ? ca : code(q);
          o[((a * (n + 1) + tt) * nb + j) * nb + i] = ca < 0 && ca === cb ? 0 : 1;
        }
    }
  }
  return o;
}

export function buildChunk(layer: LayerId, src: Parameters<typeof chunkCodes>[1], view: ViewSpec, n: number, cx: number, cy: number, cz: number): ChunkMesh {
  const codes = chunkCodes(layer, src, view, n, cx, cy, cz);
  const tiles = candidateTiles(src.table, n, cx, cy, cz, layer === 'preview' ? src.ov : null);
  const m = greedyChunk(codes, n, chunkKey(cx, cy, cz), [cx * n, cy * n, cz * n], tiles);
  if (layer === 'selection' && m.quads) m.lines = outlineChunk(codes, n);
  return m;
}

/** 一塊磚的表值在這個網格塊的範圍裡是不是「整塊同一種」：回傳那個表值（一般磚回 null）。 */
const uniformAt = (t: BrickTable, bx: number, by: number, bz: number) => {
  const c = brickAt(t, bx, by, bz);
  return c < 0 ? c : null;
};

/**
 * 可以直接跳過的網格塊（plan v24 §3.7）：它和外擴 1 格碰到的所有磚都是同一種整塊（整塊空氣＝沒有面；整塊同材質＝內部沒有面）。
 * 只對 main 與 selection 圖層成立（selection 另外看選取）。
 */
export function chunkSkippable(t: BrickTable, n: number, cx: number, cy: number, cz: number): boolean {
  const box = chunkPadBox(n, cx, cy, cz);
  let code: number | null | undefined;
  for (let bz = box.z0 >> 4; bz <= box.z1 >> 4; bz++)
    for (let by = box.y0 >> 4; by <= box.y1 >> 4; by++)
      for (let bx = box.x0 >> 4; bx <= box.x1 >> 4; bx++) {
        const c = uniformAt(t, bx, by, bz);
        if (c === null) return false;
        if (code === undefined) code = c;
        else if (c !== code) return false;
      }
  return true;
}

/** 磚表裡（含外擴一格）有內容的網格塊。 */
export function chunksOf(t: BrickTable, n: number): Vec3[] {
  const bricks: Vec3[] = [];
  for (let z = 0; z < t.size[2]; z++)
    for (let y = 0; y < t.size[1]; y++)
      for (let x = 0; x < t.size[0]; x++)
        if (t.cells[(z * t.size[1] + y) * t.size[0] + x] !== -1) bricks.push([x + t.origin[0], y + t.origin[1], z + t.origin[2]]);
  return chunksOfBricks(bricks, n);
}

/** 換掉的磚影響到的網格塊（磚外擴 1 格碰到的）。 */
export function chunksOfBricks(bricks: Vec3[], n: number): Vec3[] {
  const seen = new Set<number>();
  const out: Vec3[] = [];
  for (const [bx, by, bz] of bricks) {
    const x0 = Math.floor((bx * B - 1) / n);
    const x1 = Math.floor((bx * B + B) / n);
    const y0 = Math.floor((by * B - 1) / n);
    const y1 = Math.floor((by * B + B) / n);
    const z0 = Math.floor((bz * B - 1) / n);
    const z1 = Math.floor((bz * B + B) / n);
    for (let cz = z0; cz <= z1; cz++)
      for (let cy = y0; cy <= y1; cy++)
        for (let cx = x0; cx <= x1; cx++) {
          const k = chunkKey(cx, cy, cz);
          if (seen.has(k)) continue;
          seen.add(k);
          out.push([cx, cy, cz]);
        }
  }
  return out;
}

