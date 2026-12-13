// 逐格搬移的對照實作（plan v27 R2 4.2）：核心不呼叫，只有 check edit 拿來和「照變化點寫入」比對。
import type { Overlay } from '../../src/core/edit/overlay';
import { rowUniform } from '../../src/core/edit/rowmask';

const setA = (ov: Overlay, a: number, t: number, u: number, w: number, m: number) => (a === 0 ? ov.set(t, u, w, m) : a === 1 ? ov.set(u, t, w, m) : ov.set(u, w, t, m));
const setTagA = (ov: Overlay, a: number, t: number, u: number, w: number, v: number) => (a === 0 ? ov.setTag(t, u, w, v) : a === 1 ? ov.setTag(u, t, w, v) : ov.setTag(u, w, t, v));
const lidx = (a: number, lq: number, lu: number, lw: number) => (a === 0 ? (lw * 16 + lu) * 16 + lq : a === 1 ? (lw * 16 + lq) * 16 + lu : (lq * 16 + lw) * 16 + lu);
const lstride = (a: number) => (a === 0 ? 1 : a === 1 ? 16 : 256);
const brickRef = (ov: Overlay, a: number, bq: number, bu: number, bw: number) => (a === 0 ? ov.ref(bq, bu, bw) : a === 1 ? ov.ref(bu, bq, bw) : ov.ref(bu, bw, bq));

/**
 * 一段排（q0 起沿 s 共 len 格）整段移一格，只寫有變的格子（相鄰兩格不同的地方）。
 * out＝往外（新的第 k 格＝舊的第 k-1 格，k ≥ 1）；否則往內（新的第 k 格＝舊的第 k+1 格，k < len-1）。
 * 整塊同材質、沒有標記的磚只比第一格。核心不呼叫，留給測試當對照。
 */
export function shiftSeg(ov: Overlay, a: number, u: number, w: number, q0: number, s: number, len: number, out: boolean) {
  const bu = u >> 4;
  const bw = w >> 4;
  const lu = u & 15;
  const lw = w & 15;
  const st = s * lstride(a);
  let k = 0;
  let q = q0;
  let pd = -1;
  let pt = -1;
  while (k < len) {
    const bq = q >> 4;
    brickRef(ov, a, bq, bu, bw);
    const n = Math.min(len - k, s > 0 ? bq * 16 + 15 - q + 1 : q - bq * 16 + 1);
    const rd = ov.rd;
    const rt = ov.rt;
    const ru = ov.ru;
    const m = rt || (rd && !(ov.rc && rowUniform(ov.rc, a, lu, lw))) ? n : 1;
    let i = lidx(a, q & 15, lu, lw);
    ov.reads += m;
    for (let j = 0; j < m; j++, i += st) {
      const d = rd ? rd[i] : ru;
      const t = rt ? rt[i] : 0;
      const kk = k + j;
      if (kk > 0) {
        const qq = q + j * s;
        if (out) {
          if (d !== pd) setA(ov, a, qq, u, w, pd);
          if (t !== pt) setTagA(ov, a, qq, u, w, pt);
        } else {
          if (d !== pd) setA(ov, a, qq - s, u, w, d);
          if (t !== pt) setTagA(ov, a, qq - s, u, w, t);
        }
      }
      pd = d;
      pt = t;
    }
    k += n;
    q += n * s;
  }
}

