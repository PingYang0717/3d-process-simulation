// 階段 1 的逐格迴圈（plan v27 第 3.2 節）：只收數字與陣列的一般函式，不放在產生器或閉包裡。
import { BS } from '../../types';

/**
 * 階段 1 的逐格迴圈（plan v27 第 3.2 節）：獨立的一般函式，參數只有數字與陣列，讓引擎能穩定地最佳化它
 * （放在大產生器裡時會一再被退回未最佳化的版本，時間在 22 與 190 ms 之間跳）。
 * 逐格累加（舊片段, 新片段）這一對的格數與第一格（cnt、fst），回傳舊新資料不同的格數，改到的格子的磚內外框寫進 out。
 * 依輸入的種類分四個版本，迴圈裡不再有「陣列可能是 null」的判斷；四個版本的結果完全相同：
 * scan8（主要路徑：兩邊都是一般磚、磚內名牌都是 Uint8Array）、scanOldUniform／scanNewUniform（一邊是整塊同材質，值是 om／nm）、
 * scanAny（其他：磚內名牌是 Uint16Array 等；可以慢）。
 */
export function scanPairs(oloc: Uint8Array | Uint16Array | null, nloc: Uint8Array | Uint16Array | null, od: Uint8Array | null, nd: Uint8Array | null, oU: number, nU: number, om: number, nm: number, nN: number, cnt: Int32Array, fst: Int32Array, out: Int32Array): number {
  const o8 = oloc instanceof Uint8Array;
  const n8 = nloc instanceof Uint8Array;
  if (o8 && n8 && od && nd) return scan8(oloc, nloc, od, nd, nN, cnt, fst, out);
  if (!oloc && !od && n8 && nd) return scanOldUniform(nloc, nd, oU, om, nN, cnt, fst, out);
  if (!nloc && !nd && o8 && od) return scanNewUniform(oloc, od, nU, nm, nN, cnt, fst, out);
  return scanAny(oloc, nloc, od, nd, oU, nU, om, nm, nN, cnt, fst, out);
}

function scan8(oloc: Uint8Array, nloc: Uint8Array, od: Uint8Array, nd: Uint8Array, nN: number, cnt: Int32Array, fst: Int32Array, out: Int32Array): number {
  let lx0 = 16;
  let ly0 = 16;
  let lz0 = 16;
  let lx1 = -1;
  let ly1 = -1;
  let lz1 = -1;
  let changedCells = 0;
  for (let i = 0; i < BS; i++) {
    const k = oloc[i] * nN + nloc[i];
    if (cnt[k]++ === 0) fst[k] = i;
    if (od[i] !== nd[i]) {
      changedCells++;
      const x = i & 15;
      const y = (i >> 4) & 15;
      const z = i >> 8;
      if (x < lx0) lx0 = x;
      if (x > lx1) lx1 = x;
      if (y < ly0) ly0 = y;
      if (y > ly1) ly1 = y;
      if (z < lz0) lz0 = z;
      if (z > lz1) lz1 = z;
    }
  }
  return setBox(out, changedCells, lx0, ly0, lz0, lx1, ly1, lz1);
}

function scanOldUniform(nloc: Uint8Array, nd: Uint8Array, oU: number, om: number, nN: number, cnt: Int32Array, fst: Int32Array, out: Int32Array): number {
  let lx0 = 16;
  let ly0 = 16;
  let lz0 = 16;
  let lx1 = -1;
  let ly1 = -1;
  let lz1 = -1;
  let changedCells = 0;
  const base = (oU + 1) * nN;
  for (let i = 0; i < BS; i++) {
    const k = base + nloc[i];
    if (cnt[k]++ === 0) fst[k] = i;
    if (om !== nd[i]) {
      changedCells++;
      const x = i & 15;
      const y = (i >> 4) & 15;
      const z = i >> 8;
      if (x < lx0) lx0 = x;
      if (x > lx1) lx1 = x;
      if (y < ly0) ly0 = y;
      if (y > ly1) ly1 = y;
      if (z < lz0) lz0 = z;
      if (z > lz1) lz1 = z;
    }
  }
  return setBox(out, changedCells, lx0, ly0, lz0, lx1, ly1, lz1);
}

function scanNewUniform(oloc: Uint8Array, od: Uint8Array, nU: number, nm: number, nN: number, cnt: Int32Array, fst: Int32Array, out: Int32Array): number {
  let lx0 = 16;
  let ly0 = 16;
  let lz0 = 16;
  let lx1 = -1;
  let ly1 = -1;
  let lz1 = -1;
  let changedCells = 0;
  const add = nU + 1;
  for (let i = 0; i < BS; i++) {
    const k = oloc[i] * nN + add;
    if (cnt[k]++ === 0) fst[k] = i;
    if (od[i] !== nm) {
      changedCells++;
      const x = i & 15;
      const y = (i >> 4) & 15;
      const z = i >> 8;
      if (x < lx0) lx0 = x;
      if (x > lx1) lx1 = x;
      if (y < ly0) ly0 = y;
      if (y > ly1) ly1 = y;
      if (z < lz0) lz0 = z;
      if (z > lz1) lz1 = z;
    }
  }
  return setBox(out, changedCells, lx0, ly0, lz0, lx1, ly1, lz1);
}

function scanAny(oloc: Uint8Array | Uint16Array | null, nloc: Uint8Array | Uint16Array | null, od: Uint8Array | null, nd: Uint8Array | null, oU: number, nU: number, om: number, nm: number, nN: number, cnt: Int32Array, fst: Int32Array, out: Int32Array): number {
  let lx0 = 16;
  let ly0 = 16;
  let lz0 = 16;
  let lx1 = -1;
  let ly1 = -1;
  let lz1 = -1;
  let changedCells = 0;
  for (let i = 0; i < BS; i++) {
    const k = (oloc ? oloc[i] : oU + 1) * nN + (nloc ? nloc[i] : nU + 1);
    if (cnt[k]++ === 0) fst[k] = i;
    if ((od ? od[i] : om) !== (nd ? nd[i] : nm)) {
      changedCells++;
      const x = i & 15;
      const y = (i >> 4) & 15;
      const z = i >> 8;
      if (x < lx0) lx0 = x;
      if (x > lx1) lx1 = x;
      if (y < ly0) ly0 = y;
      if (y > ly1) ly1 = y;
      if (z < lz0) lz0 = z;
      if (z > lz1) lz1 = z;
    }
  }
  return setBox(out, changedCells, lx0, ly0, lz0, lx1, ly1, lz1);
}

function setBox(out: Int32Array, changedCells: number, lx0: number, ly0: number, lz0: number, lx1: number, ly1: number, lz1: number): number {
  out[0] = lx0;
  out[1] = ly0;
  out[2] = lz0;
  out[3] = lx1;
  out[4] = ly1;
  out[5] = lz1;
  return changedCells;
}
