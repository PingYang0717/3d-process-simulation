// 這一步要動的排（plan v24 §3.5 的 pushCuts）：結構的每一排切口、往外走、再擴散到旁邊跟著動的排。
import { B, bkeyVec, hi, isEmpty, lo } from '../types';
import type { Overlay } from './overlay';
import { getA, lidx, lstride, rowKey, rowU, rowW, tagA } from './axis';
import { type CpArena, giveArena, newWalkOut, takeArena, walk } from './walk';

export interface Rows {
  /** 每一排這一步的切口（沿 a 的座標）。 */
  all: Map<number, number>;
  /** 結構的排（order 的前 nStruct 個）往外走的結果：停在哪一格、最外面那一格空的。 */
  wq: number[];
  wa: number[];
  /** 結構的排的變化點：每排兩個數（緩衝起點、筆數）。 */
  wc: number[];
  /** 這一次的變化點緩衝。 */
  cp: CpArena;
  /** 要動的排：結構的排在前（依 rowKey），旁邊跟著動的排在後（依找到的順序）。 */
  order: number[];
  nStruct: number;
  /** 結構的排走過的非空材質（旁邊的排要跟著動的條件）。 */
  F: Uint8Array;
}
export interface RowStats {
  rows: number;
  cells: number;
}
/** 測試與量測用：bench 統計走了幾排、幾格。 */
export const rowStats: RowStats = { rows: 0, cells: 0 };

/**
 * 讓出（plan v25 工作包 5.1）：排的外層迴圈每 256 排看一次離上次讓出多久，超過 8 毫秒就 yield。
 * 「上次讓出時間」是模組層級的，由 runOp 在每次讓出後更新（巢狀的產生器不必互相傳時間）。
 * 產生器只在外層迴圈；walk 與寫入的內層迴圈是一般函式。
 */
export const rowClock = { t: 0 };
const YIELD_MS = 8;
export const due = () => performance.now() - rowClock.t > YIELD_MS;


/** 結構 id（選取標記）每一排在 s 方向最外側那一格。 */
function* structCuts(ov: Overlay, id: number, a: number, s: number): Generator<void, Map<number, number>> {
  const cut = new Map<number, number>();
  let nb = 0;
  for (const [k, t] of ov.tags) {
    if ((++nb & 63) === 0 && due()) yield;
    const [bx, by, bz] = bkeyVec(k);
    const bq = a === 0 ? bx : a === 1 ? by : bz;
    const bu = a === 0 ? by : bx;
    const bw = a === 2 ? by : bz;
    const st = s * lstride(a);
    const q0 = s > 0 ? 15 : 0;
    // 磚裡的每一排從外側往內找第一格標記：一排只更新一次 cut（結果和逐格取最外側相同）
    for (let lw = 0; lw < 16; lw++)
      for (let lu = 0; lu < 16; lu++) {
        let i = lidx(a, q0, lu, lw);
        for (let lq = 0; lq < 16; lq++, i -= st) {
          if (t[i] !== id) continue;
          const p = bq * B + (s > 0 ? 15 - lq : lq);
          const r = rowKey(bu * B + lu, bw * B + lw);
          const c = cut.get(r);
          if (c === undefined || (s > 0 ? p > c : p < c)) cut.set(r, p);
          break;
        }
      }
  }
  return cut;
}

/**
 * 擴散的判斷記錄（plan v26 W4）：擴散每做一次「真的讀了格子的判斷」記一筆：
 * 從哪一排 r、檢查的排 nr、層 L、成功與否 ok。排的編號 rowKey 超過 int32，所以用 Float64Array。
 */
export class VisitLog {
  private a = new Float64Array(1024);
  private len = 0;
  get count() {
    return this.len >> 2;
  }
  push(r: number, nr: number, L: number, ok: boolean) {
    let a = this.a;
    const n = this.len;
    if (n + 4 > a.length) {
      a = new Float64Array(a.length * 2);
      a.set(this.a);
      this.a = a;
    }
    a[n] = r;
    a[n + 1] = nr;
    a[n + 2] = L;
    a[n + 3] = ok ? 1 : 0;
    this.len = n + 4;
  }
  r(i: number) {
    return this.a[i << 2];
  }
  nr(i: number) {
    return this.a[(i << 2) + 1];
  }
  L(i: number) {
    return this.a[(i << 2) + 2];
  }
  ok(i: number) {
    return this.a[(i << 2) + 3] === 1;
  }
}

/**
 * 寫入計畫：每一排一筆，記排 row、最外面那一格空的 air（逐格規則的外推用；分段規則不用）、
 * 變化點在緩衝裡的起點 cp0 與筆數 n。底層是一整塊平坦陣列（排的編號超過 int32，用 Float64Array）。
 */
export class RowPlan {
  private a = new Float64Array(1024);
  private len = 0;
  get count() {
    return this.len >> 2;
  }
  push(row: number, air: number, cp0: number, n: number) {
    let a = this.a;
    const k = this.len;
    if (k + 4 > a.length) {
      a = new Float64Array(a.length * 2);
      a.set(this.a);
      this.a = a;
    }
    a[k] = row;
    a[k + 1] = air;
    a[k + 2] = cp0;
    a[k + 3] = n;
    this.len = k + 4;
  }
  row(i: number) {
    return this.a[i << 2];
  }
  air(i: number) {
    return this.a[(i << 2) + 1];
  }
  cp0(i: number) {
    return this.a[(i << 2) + 2];
  }
  n(i: number) {
    return this.a[(i << 2) + 3];
  }
}

/** 沿 a 的內容範圍外一格（含）：走到這裡一定是空氣。 */
export const edges = (ov: Overlay, a: number) => [lo(ov.bounds, a) - 1, hi(ov.bounds, a) + 1];
/**
 * 這一步要動的每一排（舊核心的 pushCuts）。產生器：中途讓出。
 * rec（plan v26 W4）：擴散每做一次「真的讀了格子的判斷」記一筆；
 * 因為 all 已經有 nr 而跳過的不記。null＝不記（路徑和之前相同）。
 */
export function* pushCuts(ov: Overlay, id: number, a: number, s: number, rec: VisitLog | null = null): Generator<void, Rows> {
  const cut = yield* structCuts(ov, id, a, s);
  const keys = [...cut.keys()].sort((p, q) => p - q);
  const all = new Map<number, number>();
  const order: number[] = [];
  const F = new Uint8Array(256);
  let anyF = false;
  let uniform = true;
  let first = NaN;
  const [e0, e1] = edges(ov, a);
  const wq: number[] = [];
  const wa: number[] = [];
  const wc: number[] = [];
  const wr = newWalkOut();
  const cp = takeArena();
  cp.n = 0;
  let nr = 0;
  for (const r of keys) {
    if ((++nr & 255) === 0 && due()) {
      yield;
    }
    const c = cut.get(r)!;
    all.set(r, c);
    if (Number.isNaN(first)) first = c;
    else if (c !== first) uniform = false;
    order.push(r);
    const u = rowU(r);
    const w = rowW(r);
    wq.push(walk(ov, a, u, w, c, s, id, e0, e1, F, cp, wr));
    wa.push(wr.air);
    wc.push(wr.cp0, wr.n);
  }
  for (let m = 0; m < 256; m++) if (F[m] && !isEmpty(m)) anyF = true;
  const nStruct = order.length;
  if (anyF && nStruct) {
    const seeds = order.slice(0, nStruct);
    if (!uniform) seeds.sort((p, q) => s * (cut.get(q)! - cut.get(p)!) || p - q);
    const stack: number[] = [];
    let from = 0;
    const visit = (u: number, w: number, L: number) => {
      const nr = rowKey(u, w);
      if (all.has(nr)) return;
      const m = getA(ov, a, L, u, w);
      if (isEmpty(m) || !F[m] || tagA(ov, a, L, u, w) === id) {
        if (rec) rec.push(from, nr, L, false);
        return;
      }
      if (rec) rec.push(from, nr, L, true);
      all.set(nr, L);
      order.push(nr);
      stack.push(nr);
    };
    for (const sd of seeds) {
      stack.push(sd);
      while (stack.length) {
        if ((++nr & 255) === 0 && due()) {
          yield;
        }
        const r = stack.pop()!;
        const L = all.get(r)!;
        const u = rowU(r);
        const w = rowW(r);
        from = r;
        visit(u - 1, w, L);
        visit(u + 1, w, L);
        visit(u, w - 1, L);
        visit(u, w + 1, L);
      }
    }
  }
  rowStats.rows += order.length;
  return { all, order, nStruct, wq, wa, wc, cp, F };
}

/** 用完的 pushCuts 結果：變化點緩衝放回（給下一次 pushCuts 用）。 */
export function releaseRows(r: Rows) {
  giveArena(r.cp);
}
