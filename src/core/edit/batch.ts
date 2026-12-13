// 分段規則（plan v26 W4）：推多格時一次算一段。
import { isEmpty } from '../types';
import type { Overlay } from './overlay';
import { getA, rowU, rowW, setA, setTagA, tagA } from './axis';
import { type Rows, due, edges, pushCuts, releaseRows, rowStats } from './cuts';
import { type CpArena, newWalkOut, walk } from './walk';

// ---------------------------------------------------------------- plan v26 W4：推多格時分段一次算

// 開關在 flags.batch（分段一次算）與 flags.batchAssert（每一段做完後用逐格路徑從段的起點重做同樣格數，
// 逐磚比對內容、標記、外框，並確認每一格的排都和段的第一格（移過）相同、F 相同；測試用，很慢）。
/** 測試與量測用：統計（bench 用）：分段做了幾段、幾格；推算段長時多讀了幾格。 */
export const batchStats = { segs: 0, steps: 0, reads: 0, fallback: 0 };

/**
 * 外推（grow）／內縮一格的規則，看成一條無限長的線（走排一定走到內容外框外一格，那一格一定是空氣）：
 * - 外推：切口外插入一格切口的內容（材質與標記），切口外整段往外移一格。
 * - 內縮：拿掉切口那一格，切口外整段往內移一格。
 * 所以只要每一格的「要動的排」都是同一組、切口都照移動方向移一格，k 格可以一次寫：
 * 外推＝切口外插入 k 格切口的內容；內縮＝拿掉切口往內的 k 格。
 *
 * 一組排是不是同一組，看擴散（visit）的每一筆判斷在第 t 格（t＝已經做完的格數）會不會改結果（原計畫 6.2）：
 * 第 t 格同一個判斷讀的是 nr 那一排在 L + t·d 的格子（d＝外推 s、內縮 −s），內容可以從段起點的內容推出來。
 * 結構的排本身：外推一定在（插入的是結構自己的格子）；內縮要切口往內第 t 格還是這個結構的格子。
 * F 在段內不變：結構的排從切口外走到邊界看到的序列不變（外推只多了空氣、內縮只拿掉自己的格子）。
 * 回傳段長 k（1..kMax）。讀格子都在段起點的暫存層上（還沒寫）。
 */
export function segmentLen(ov: Overlay, id: number, a: number, s: number, grow: boolean, rows: Rows, rec: number[], kMax: number): number {
  const { all, order, nStruct, F } = rows;
  let k = kMax;
  const reads0 = ov.reads;
  const pass = (m: number, t: number) => !isEmpty(m) && F[m] === 1 && t !== id;
  // 結構的排（內縮）：切口往內第 t 格要還是自己
  if (!grow)
    for (let i = 0; i < nStruct && k > 1; i++) {
      const r = order[i];
      const c = all.get(r)!;
      const u = rowU(r);
      const w = rowW(r);
      for (let t = 1; t < k; t++)
        if (tagA(ov, a, c - t * s, u, w) !== id) {
          k = t;
          break;
        }
    }
  for (let j = 0; j < rec.length && k > 1; j += 4) {
    const nr = rec[j + 1];
    const L = rec[j + 2];
    const ok = rec[j + 3] === 1;
    const c2 = all.get(nr);
    const out = c2 === undefined ? 0 : s * (L - c2);
    // 一定不變的（不必讀）：外推成功的；nr 跟著動、L 在它切口外側的失敗
    if (grow && ok) continue;
    if (!ok && c2 !== undefined && out > 0) continue;
    const u = rowU(nr);
    const w = rowW(nr);
    for (let t = 1; t < k; t++) {
      const P = grow ? L + t * s : L - t * s;
      let q = P;
      if (c2 !== undefined) {
        const o = s * (P - c2);
        if (grow) q = o <= 0 ? P : o <= t ? c2 : P - t * s;
        else q = o >= -(t - 1) ? P + t * s : P;
      }
      if (pass(getA(ov, a, q, u, w), tagA(ov, a, q, u, w)) !== ok) {
        k = t;
        break;
      }
    }
  }
  batchStats.reads += ov.reads - reads0;
  return k;
}

/**
 * 一排一次移 k 格（外推：切口外插入 k 格切口的內容；內縮：拿掉切口往內的 k 格）。舊內容＝段起點：切口起的變化點
 * （緩衝的 cp0 起 n 筆，最後一段延伸到無限遠，一定是空氣），內縮另外讀切口往內 k−1 格。只寫和舊內容不同的格子。
 * k＝1 時寫的格子與值和 writeShift 相同。
 */
function writeRowK(ov: Overlay, cp: CpArena, a: number, u: number, w: number, c: number, cp0: number, n: number, s: number, k: number, grow: boolean) {
  const CP = cp.a;
  // 位置都用「切口往外第幾格」t＝s·(p − c)
  const oT: number[] = [];
  const oM: number[] = [];
  const oG: number[] = [];
  if (!grow)
    for (let t = -(k - 1); t < 0; t++) {
      oT.push(t);
      oM.push(getA(ov, a, c + t * s, u, w));
      oG.push(tagA(ov, a, c + t * s, u, w));
    }
  for (let i = 0; i < n; i++) {
    oT.push(s * (CP[cp0 + 3 * i] - c));
    oM.push(CP[cp0 + 3 * i + 1]);
    oG.push(CP[cp0 + 3 * i + 2]);
  }
  const nT: number[] = [];
  const nM: number[] = [];
  const nG: number[] = [];
  let tEnd: number;
  if (grow) {
    // 0..k：切口的內容；之後＝舊的往外移 k 格
    nT.push(0);
    nM.push(CP[cp0 + 1]);
    nG.push(CP[cp0 + 2]);
    for (let i = 1; i < n; i++) {
      nT.push(s * (CP[cp0 + 3 * i] - c) + k);
      nM.push(CP[cp0 + 3 * i + 1]);
      nG.push(CP[cp0 + 3 * i + 2]);
    }
    tEnd = nT[nT.length - 1];
  } else {
    // −(k−1) 起：舊的 t + k（變化點都在 t ≥ 0）
    let i0 = 0;
    while (i0 + 1 < n && s * (CP[cp0 + 3 * (i0 + 1)] - c) <= 1) i0++;
    nT.push(-(k - 1));
    nM.push(CP[cp0 + 3 * i0 + 1]);
    nG.push(CP[cp0 + 3 * i0 + 2]);
    for (let i = i0 + 1; i < n; i++) {
      nT.push(s * (CP[cp0 + 3 * i] - c) - k);
      nM.push(CP[cp0 + 3 * i + 1]);
      nG.push(CP[cp0 + 3 * i + 2]);
    }
    tEnd = oT[oT.length - 1];
  }
  // 兩份「從 t 起是這個值」的清單一起走，值不同的區間逐格寫
  let i = 0;
  let j = 0;
  let t = grow ? 1 : -(k - 1);
  while (t <= tEnd) {
    while (i + 1 < oT.length && oT[i + 1] <= t) i++;
    while (j + 1 < nT.length && nT[j + 1] <= t) j++;
    const next = Math.min(i + 1 < oT.length ? oT[i + 1] : Infinity, j + 1 < nT.length ? nT[j + 1] : Infinity, tEnd + 1);
    const dm = oM[i] !== nM[j];
    const dg = oG[i] !== nG[j];
    if (dm || dg)
      for (let x = t; x < next; x++) {
        const p = c + x * s;
        if (dm) setA(ov, a, p, u, w, nM[j]);
        if (dg) setTagA(ov, a, p, u, w, nG[j]);
      }
    t = next;
  }
}

/**
 * 單選的外推（grow）或內縮，從段起點一次做一段（plan v26 W4）：pushCuts 一次（記下擴散的判斷）、算段長 k、
 * 每一排一次移 k 格。回傳 k；0＝這一格要照逐格路徑做（沒有結構的排、有排碰到自己、最外面的空格不是邊界外那一格），
 * 這時暫存層沒有寫。
 */
export function* pushK(ov: Overlay, id: number, a: number, s: number, grow: boolean, kMax: number): Generator<void, number> {
  const rec: number[] = [];
  const rows = yield* pushCuts(ov, id, a, s, rec);
  try {
    const { all, order, nStruct, wq, wa, wc, cp } = rows;
    const wr = newWalkOut();
    if (!nStruct) return 0;
    const [e0, e1] = edges(ov, a);
    const E = s > 0 ? e1 : e0;
    const plan: number[] = [];
    for (let k = 0; k < order.length; k++) {
      if ((k & 255) === 255 && due()) {
        yield;
      }
      const r = order[k];
      const c = all.get(r)!;
      let q: number;
      let air: number;
      let cp0: number;
      let cn: number;
      if (k < nStruct) {
        q = wq[k];
        air = wa[k];
        cp0 = wc[2 * k];
        cn = wc[2 * k + 1];
      } else {
        q = walk(ov, a, rowU(r), rowW(r), c, s, id, e0, e1, null, cp, wr);
        air = wr.air;
        cp0 = wr.cp0;
        cn = wr.n;
      }
      rowStats.cells += Math.abs(q - c);
      // 碰到自己、或最外面的空格不是邊界外那一格：不是「一條無限長的線」，照逐格做
      if (air !== E || q !== E + s) {
        batchStats.fallback++;
        return 0;
      }
      plan.push(r, cp0, cn);
    }
    const k = kMax > 1 ? segmentLen(ov, id, a, s, grow, rows, rec, kMax) : 1;
    for (let p = 0; p < plan.length; p += 3) {
      if ((p % 768) === 765 && due()) {
        yield;
      }
      const r = plan[p];
      writeRowK(ov, cp, a, rowU(r), rowW(r), all.get(r)!, plan[p + 1], plan[p + 2], s, k, grow);
    }
    batchStats.segs++;
    batchStats.steps += k;
    return k;
  } finally {
    releaseRows(rows);
  }
}

/** pushK 的前半：走旁邊的排、確認每一排都是「一條無限長的線」。回傳每排 [排, 變化點起點, 筆數]；null＝要照逐格做。 */
function* planRows(ov: Overlay, id: number, a: number, s: number, rows: Rows): Generator<void, number[] | null> {
  const { all, order, nStruct, wq, wa, wc, cp } = rows;
  const wr = newWalkOut();
  const [e0, e1] = edges(ov, a);
  const E = s > 0 ? e1 : e0;
  const plan: number[] = [];
  for (let k = 0; k < order.length; k++) {
    if ((k & 255) === 255 && due()) {
      yield;
    }
    const r = order[k];
    const c = all.get(r)!;
    let q: number;
    let air: number;
    let cp0: number;
    let cn: number;
    if (k < nStruct) {
      q = wq[k];
      air = wa[k];
      cp0 = wc[2 * k];
      cn = wc[2 * k + 1];
    } else {
      q = walk(ov, a, rowU(r), rowW(r), c, s, id, e0, e1, null, cp, wr);
      air = wr.air;
      cp0 = wr.cp0;
      cn = wr.n;
    }
    rowStats.cells += Math.abs(q - c);
    if (air !== E || q !== E + s) {
      batchStats.fallback++;
      return null;
    }
    plan.push(r, cp0, cn);
  }
  return plan;
}

function* writeRows(ov: Overlay, a: number, s: number, k: number, grow: boolean, rows: Rows, plan: number[]): Generator<void, void> {
  for (let p = 0; p < plan.length; p += 3) {
    if ((p % 768) === 765 && due()) {
      yield;
    }
    const r = plan[p];
    writeRowK(ov, rows.cp, a, rowU(r), rowW(r), rows.all.get(r)!, plan[p + 1], plan[p + 2], s, k, grow);
  }
}

/**
 * 平移（plan v26 W4c，原計畫 6.5）：一格＝前面（s）外推一格＋後面（−s）內縮一格。兩邊各自用段起點的內容找排、
 * 記判斷、算段長（k₁、k₂）。保守的互不干擾判斷：每一條線上，前面會讀寫的範圍是「這條線上前面最內側的切口或判斷過的層」
 * 一路到外側；後面會讀寫的範圍是「後面最內側的切口或判斷過的層 + (k−1) 格」一路到另一邊。兩個範圍不重疊時，
 * 兩邊互不影響：前面的結果和沒有後面時相同、後面也是，所以可以各自一次寫 k 格。段長取 k₁、k₂ 和不重疊允許的最大值。
 * 回傳 k；不到 2 格回傳 0（暫存層沒有寫，呼叫端照逐格做）。
 */
export function* translateK(ov: Overlay, id: number, a: number, s: number, kMax: number): Generator<void, number> {
  const rec1: number[] = [];
  const rec2: number[] = [];
  const front = yield* pushCuts(ov, id, a, s, rec1);
  let back: Rows | null = null;
  try {
    back = yield* pushCuts(ov, id, a, -s, rec2);
    if (!front.nStruct || !back.nStruct) return 0;
    const p1 = yield* planRows(ov, id, a, s, front);
    if (!p1) return 0;
    const p2 = yield* planRows(ov, id, a, -s, back);
    if (!p2) return 0;
    let k = segmentLen(ov, id, a, s, true, front, rec1, kMax);
    if (k > 1) k = segmentLen(ov, id, a, -s, false, back, rec2, k);
    if (k < 2) return 0;
    // 每一條線：前面最內側（s 方向最小）、後面最內側（s 方向最大）
    const lo = new Map<number, number>();
    const hiB = new Map<number, number>();
    const minS = (m: Map<number, number>, r: number, p: number) => {
      const o = m.get(r);
      if (o === undefined || s * (p - o) < 0) m.set(r, p);
    };
    const maxS = (m: Map<number, number>, r: number, p: number) => {
      const o = m.get(r);
      if (o === undefined || s * (p - o) > 0) m.set(r, p);
    };
    for (const [r, c] of front.all) minS(lo, r, c);
    for (let j = 0; j < rec1.length; j += 4) minS(lo, rec1[j + 1], rec1[j + 2]);
    for (const [r, c] of back.all) maxS(hiB, r, c);
    for (let j = 0; j < rec2.length; j += 4) maxS(hiB, rec2[j + 1], rec2[j + 2]);
    for (const [r, b] of hiB) {
      const f = lo.get(r);
      if (f === undefined) continue;
      // 後面寫到 b + (k−1)s、前面從 f 起：要 b + (k−1)s 在 f 的內側
      const lim = s * (f - b);
      if (lim < k) k = lim;
      if (k < 2) return 0;
    }
    yield* writeRows(ov, a, s, k, true, front, p1);
    yield* writeRows(ov, a, -s, k, false, back, p2);
    batchStats.segs++;
    batchStats.steps += k;
    return k;
  } finally {
    releaseRows(front);
    if (back) releaseRows(back);
  }
}
