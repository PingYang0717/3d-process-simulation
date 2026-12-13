// 切面（plan v24 §3.8）：一張切面的材質、是否選到、是否與原始不同。可以要求讀「磚表加預覽的暫存層」。
import type { OverlayView } from '../store/overlayView';
import type { Pool } from '../store/pool';
import { type BrickTable, readBox } from '../store/table';
import type { Structures } from '../struct/graph';
import type { Box } from '../types';
import { overlayBox } from './faces';

export interface SliceData {
  axis: 0 | 1 | 2;
  at: number;
  /** 切面的範圍（沿 axis 那一軸＝at）。資料依 x、y、z 的順序（x 最快），少掉 axis 那一軸。 */
  box: Box;
  mats: Uint8Array;
  sel: Uint8Array;
  diff: Uint8Array;
}

/** 畫面未使用；check threads 與指紋在用（plan v27 第 12 節，這一輪保留）。 */
export function slice(
  src: { pool: Pool; table: BrickTable; base: BrickTable; st: Structures; ov?: OverlayView | null },
  axis: 0 | 1 | 2,
  at: number,
  area: Box,
  selection: Set<number>,
): SliceData {
  const box: Box = { ...area };
  if (axis === 0) box.x0 = box.x1 = at;
  else if (axis === 1) box.y0 = box.y1 = at;
  else box.z0 = box.z1 = at;
  const mats = src.ov ? overlayBox(src.ov, box) : readBox(src.pool, src.table, box);
  const orig = readBox(src.pool, src.base, box);
  const n = mats.length;
  const sel = new Uint8Array(n);
  const diff = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (mats[i] !== orig[i]) diff[i] = 1;
  if (selection.size) {
    const ids = src.st.idsBox(src.table, box);
    for (let i = 0; i < n; i++) if (ids[i] >= 0 && selection.has(ids[i])) sel[i] = 1;
  }
  return { axis, at, box, mats, sel, diff };
}
