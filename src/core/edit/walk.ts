// 走排與變化點緩衝（plan v25 工作包 4）：沿軸走一排、記下（材質, 標記）的變化點，再照變化點寫入。
import { isEmpty } from '../types';
import type { Overlay } from './overlay';
import { rowUniform } from './rowmask';
import { brickRef, getA, lidx, lstride, setA, setTagA, tagA } from './axis';

/**
 * 變化點（plan v25 工作包 4.1）：走排時記下這一排（材質, 標記）和前一格不同的位置，每個 3 個 int（位置、材質、標記）。
 * 第一個是切口那一格（起點）。可重用的緩衝，不夠時加倍。
 * 每一次 pushCuts 有自己的緩衝（放在 Rows 上，用參數傳給 walk 與寫入函式）：規則做到一半讓出時，
 * 唯讀查詢（probe）也會跑 pushCuts，各用各的就不會蓋掉暫停中那一步的變化點。
 */
export interface CpArena {
  a: Int32Array;
  n: number;
}
/** walk 的結果（由呼叫端提供）：最外面那一格空的（NaN＝沒有）、這一排的變化點在緩衝裡的起點與筆數。 */
export interface WalkOut {
  air: number;
  cp0: number;
  n: number;
}
export const newWalkOut = (): WalkOut => ({ air: NaN, cp0: 0, n: 0 });
// 緩衝池（重複使用已配置的陣列）：只在 pushCuts 取、releaseRows 還
const freeArenas: CpArena[] = [];
export const takeArena = (): CpArena => freeArenas.pop() ?? { a: new Int32Array(3 * 8192), n: 0 };
export const giveArena = (cp: CpArena) => {
  freeArenas.push(cp);
};

function cpPush(cp: CpArena, p: number, m: number, t: number) {
  let a = cp.a;
  const n = cp.n;
  if (n + 3 > a.length) {
    a = new Int32Array(a.length * 2);
    a.set(cp.a);
    cp.a = a;
  }
  a[n] = p;
  a[n + 1] = m;
  a[n + 2] = t;
  cp.n = n + 3;
}

/**
 * 從切口 c 的外一格沿 s 走，直到碰到選取標記 id（回傳那一格）或走出 [e0, e1]（回傳出界的那一格）。
 * air＝走過的最外面那一格空的（NaN＝沒有）；F 有給就記下走過的非空材質。
 * 整塊同材質、沒有標記的磚，或這一排在磚裡整排同材質、沒有標記（plan v25 工作包 3 的整排摘要）：整段跳過，只和前一格比第一格。
 * 邊走邊記變化點（寫進 cp；起點與筆數連同 air 寫進 out）。
 */
export function walk(ov: Overlay, a: number, u: number, w: number, c: number, s: number, id: number, e0: number, e1: number, F: Uint8Array | null, cp: CpArena, out: WalkOut): number {
  let air = NaN;
  const bu = u >> 4;
  const bw = w >> 4;
  const lu = u & 15;
  const lw = w & 15;
  const st = s * lstride(a);
  const cp0 = cp.n;
  // 起點：切口那一格
  let pm = getA(ov, a, c, u, w);
  let pt = tagA(ov, a, c, u, w);
  cpPush(cp, c, pm, pt);
  let q = c + s;
  while (q >= e0 && q <= e1) {
    const bq = q >> 4;
    brickRef(ov, a, bq, bu, bw);
    const end = s > 0 ? Math.min(e1, bq * 16 + 15) : Math.max(e0, bq * 16);
    const rd = ov.rd;
    const rt = ov.rt;
    if (!rt && (!rd || (ov.rc && rowUniform(ov.rc, a, lu, lw)))) {
      ov.reads++;
      const m = rd ? rd[lidx(a, q & 15, lu, lw)] : ov.ru;
      if (m !== pm || pt !== 0) {
        cpPush(cp, q, m, 0);
        pm = m;
        pt = 0;
      }
      if (isEmpty(m)) air = end;
      else if (F) F[m] = 1;
      q = end + s;
      continue;
    }
    let i = lidx(a, q & 15, lu, lw);
    for (; s > 0 ? q <= end : q >= end; q += s, i += st) {
      ov.reads++;
      const t = rt ? rt[i] : 0;
      if (rt && t === id) {
        out.air = air;
        out.cp0 = cp0;
        out.n = (cp.n - cp0) / 3;
        return q;
      }
      const m = rd ? rd[i] : ov.ru;
      if (m !== pm || t !== pt) {
        cpPush(cp, q, m, t);
        pm = m;
        pt = t;
      }
      if (isEmpty(m)) air = q;
      else if (F) F[m] = 1;
    }
  }
  out.air = air;
  out.cp0 = cp0;
  out.n = (cp.n - cp0) / 3;
  return q;
}

/**
 * 照變化點寫入（plan v25 工作包 4.2）。out＝外推：c < p ≤ to 的變化點 p 寫入前一段的材質／標記（和 scripts/ref 的 shiftSeg(out = true) 寫的格子與值相同）；
 * 否則內縮：p − s 寫入 p 這一段的材質／標記（和 shiftSeg(out = false) 相同）。
 */
export function writeShift(ov: Overlay, cp: CpArena, a: number, u: number, w: number, cp0: number, n: number, to: number, s: number, out: boolean) {
  const CP = cp.a;
  let k = cp0 + 3;
  for (let j = 1; j < n; j++, k += 3) {
    const p = CP[k];
    if (s > 0 ? p > to : p < to) break;
    const pm = CP[k - 2];
    const pt = CP[k - 1];
    const m = CP[k + 1];
    const t = CP[k + 2];
    if (out) {
      if (m !== pm) setA(ov, a, p, u, w, pm);
      if (t !== pt) setTagA(ov, a, p, u, w, pt);
    } else {
      if (m !== pm) setA(ov, a, p - s, u, w, m);
      if (t !== pt) setTagA(ov, a, p - s, u, w, t);
    }
  }
}
