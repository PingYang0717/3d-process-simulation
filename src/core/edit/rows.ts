// 推拉一格的規則（plan v24 §3.5；搬自舊核心 volume.ts 的 pushCuts、grow1、shrink1，拿掉固定與模型邊界）。
// 一排＝沿軸 a 的一條線；u、w＝另外兩軸（x 軸＝(y, z)、y 軸＝(x, z)、z 軸＝(x, y)）。
// 排的編號 rowKey 依 (w, u) 由小到大，和舊核心的 r = pw × Du + pu 同順序（「一排取最先走到的那一層」和順序有關）。
import { type Block, type Vec3, AIR, B, bkeyVec, hi, isEmpty, lo } from '../types';
import type { Overlay } from './overlay';
import { rowUniform } from './rowmask';

const OFF = 32768;
const DIM = 65536;
export const rowKey = (pu: number, pw: number) => (pw + OFF) * DIM + (pu + OFF);
const rowU = (r: number) => (r % DIM) - OFF;
const rowW = (r: number) => Math.floor(r / DIM) - OFF;

const getA = (ov: Overlay, a: number, t: number, u: number, w: number) => (a === 0 ? ov.get(t, u, w) : a === 1 ? ov.get(u, t, w) : ov.get(u, w, t));
const setA = (ov: Overlay, a: number, t: number, u: number, w: number, m: number) => (a === 0 ? ov.set(t, u, w, m) : a === 1 ? ov.set(u, t, w, m) : ov.set(u, w, t, m));
const tagA = (ov: Overlay, a: number, t: number, u: number, w: number) => (a === 0 ? ov.tag(t, u, w) : a === 1 ? ov.tag(u, t, w) : ov.tag(u, w, t));
const setTagA = (ov: Overlay, a: number, t: number, u: number, w: number, v: number) => (a === 0 ? ov.setTag(t, u, w, v) : a === 1 ? ov.setTag(u, t, w, v) : ov.setTag(u, w, t, v));
export const posA = (a: number, t: number, u: number, w: number): Vec3 => (a === 0 ? [t, u, w] : a === 1 ? [u, t, w] : [u, w, t]);

export interface Rows {
  /** 每一排這一步的切口（沿 a 的座標）。 */
  all: Map<number, number>;
  /** 結構的排（order 的前 nStruct 個）往外走的結果：停在哪一格、最外面那一格空的。 */
  wq: number[];
  wa: number[];
  /** 結構的排的變化點：每排兩個數（緩衝起點、筆數）。 */
  wc: number[];
  /** 這一次的變化點緩衝。 */
  cb: CpBuf;
  /** 要動的排：結構的排在前（依 rowKey），旁邊跟著動的排在後（依找到的順序）。 */
  order: number[];
  nStruct: number;
}

export interface RowStats {
  rows: number;
  cells: number;
}
export const rowStats: RowStats = { rows: 0, cells: 0 };

/**
 * 讓出（plan v25 工作包 5.1）：排的外層迴圈每 256 排看一次離上次讓出多久，超過 8 毫秒就 yield。
 * 「上次讓出時間」是模組層級的，由 runOp 在每次讓出後更新（巢狀的產生器不必互相傳時間）。
 * 產生器只在外層迴圈；walk 與寫入的內層迴圈是一般函式。
 */
export const rowClock = { t: 0 };
const YIELD_MS = 8;
const due = () => performance.now() - rowClock.t > YIELD_MS;


/** 磚內 index：沿軸 a 的第 lq 格，另外兩軸 lu、lw（都是 0..15）。 */
const lidx = (a: number, lq: number, lu: number, lw: number) => (a === 0 ? (lw * 16 + lu) * 16 + lq : a === 1 ? (lw * 16 + lq) * 16 + lu : (lq * 16 + lw) * 16 + lu);
const lstride = (a: number) => (a === 0 ? 1 : a === 1 ? 16 : 256);
const brickRef = (ov: Overlay, a: number, bq: number, bu: number, bw: number) => (a === 0 ? ov.ref(bq, bu, bw) : a === 1 ? ov.ref(bu, bq, bw) : ov.ref(bu, bw, bq));

/**
 * 變化點（plan v25 工作包 4.1）：走排時記下這一排（材質, 標記）和前一格不同的位置，每個 3 個 int（位置、材質、標記）。
 * 第一個是切口那一格（起點）。可重用的緩衝，不夠時加倍；每一次 pushCuts 從頭用。
 */
let CP = new Int32Array(3 * 8192);
let cpN = 0;

/**
 * 每一次 pushCuts 有自己的變化點緩衝（工作包 5）：規則做到一半讓出時，唯讀查詢（probe）也會跑 pushCuts，
 * 不能蓋掉暫停中那一步的變化點。CP／cpN 是「目前使用中」的緩衝；讓出前存回、繼續後再取出。
 */
interface CpBuf {
  a: Int32Array;
  n: number;
}
const freeBufs: CpBuf[] = [];
const takeBuf = (): CpBuf => freeBufs.pop() ?? { a: new Int32Array(3 * 8192), n: 0 };
const useBuf = (b: CpBuf) => {
  CP = b.a;
  cpN = b.n;
};
const keepBuf = (b: CpBuf) => {
  b.a = CP;
  b.n = cpN;
};
/** 用完的 pushCuts 結果：變化點緩衝放回（給下一次 pushCuts 用）。 */
export function releaseRows(r: Rows) {
  freeBufs.push(r.cb);
}

function cpPush(p: number, m: number, t: number) {
  if (cpN + 3 > CP.length) {
    const n = new Int32Array(CP.length * 2);
    n.set(CP);
    CP = n;
  }
  CP[cpN++] = p;
  CP[cpN++] = m;
  CP[cpN++] = t;
}

/**
 * 從切口 c 的外一格沿 s 走，直到碰到選取標記 id（回傳那一格）或走出 [e0, e1]（回傳出界的那一格）。
 * air＝走過的最外面那一格空的（NaN＝沒有）；F 有給就記下走過的非空材質。
 * 整塊同材質、沒有標記的磚，或這一排在磚裡整排同材質、沒有標記（工作包 3）：整段跳過，只和前一格比第一格。
 * 邊走邊記變化點（walkCp0 起 walkCpN 個）。
 */
let walkAir = NaN;
let walkCp0 = 0;
let walkCpN = 0;
export function walk(ov: Overlay, a: number, u: number, w: number, c: number, s: number, id: number, e0: number, e1: number, F: Uint8Array | null): number {
  let air = NaN;
  const bu = u >> 4;
  const bw = w >> 4;
  const lu = u & 15;
  const lw = w & 15;
  const st = s * lstride(a);
  const cp0 = cpN;
  // 起點：切口那一格
  let pm = getA(ov, a, c, u, w);
  let pt = tagA(ov, a, c, u, w);
  cpPush(c, pm, pt);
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
        cpPush(q, m, 0);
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
        walkAir = air;
        walkCp0 = cp0;
        walkCpN = (cpN - cp0) / 3;
        return q;
      }
      const m = rd ? rd[i] : ov.ru;
      if (m !== pm || t !== pt) {
        cpPush(q, m, t);
        pm = m;
        pt = t;
      }
      if (isEmpty(m)) air = q;
      else if (F) F[m] = 1;
    }
  }
  walkAir = air;
  walkCp0 = cp0;
  walkCpN = (cpN - cp0) / 3;
  return q;
}

/**
 * 照變化點寫入（工作包 4.2）。out＝外推：c < p ≤ to 的變化點 p 寫入前一段的材質／標記（和 shiftSeg(out = true) 寫的格子與值相同）；
 * 否則內縮：p − s 寫入 p 這一段的材質／標記（和 shiftSeg(out = false) 相同）。
 */
export function writeShift(ov: Overlay, a: number, u: number, w: number, cp0: number, n: number, to: number, s: number, out: boolean) {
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

/** 測試用：目前緩衝的起點與筆數（上一次 walk）。 */
export const lastWalk = () => ({ air: walkAir, cp0: walkCp0, n: walkCpN });
export const resetChangePoints = () => {
  cpN = 0;
};

/**
 * 一段排（q0 起沿 s 共 len 格）整段移一格，只寫有變的格子（相鄰兩格不同的地方）。
 * out＝往外（新的第 k 格＝舊的第 k-1 格，k ≥ 1）；否則往內（新的第 k 格＝舊的第 k+1 格，k < len-1）。
 * 整塊同材質、沒有標記的磚只比第一格。工作包 4 之後核心不再呼叫，留給測試當對照。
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

/** 結構 id（選取標記）每一排在 s 方向最外側那一格。 */
function* structCuts(ov: Overlay, id: number, a: number, s: number): Generator<void, Map<number, number>> {
  const cut = new Map<number, number>();
  let nb = 0;
  for (const [k, t] of ov.tags) {
    if ((++nb & 63) === 0 && due()) yield;
    const [bx, by, bz] = bkeyVec(k);
    for (let i = 0; i < t.length; i++) {
      if (t[i] !== id) continue;
      const x = bx * B + (i & 15);
      const y = by * B + ((i >> 4) & 15);
      const z = bz * B + (i >> 8);
      const p = a === 0 ? x : a === 1 ? y : z;
      const r = a === 0 ? rowKey(y, z) : a === 1 ? rowKey(x, z) : rowKey(x, y);
      const c = cut.get(r);
      if (c === undefined || (s > 0 ? p > c : p < c)) cut.set(r, p);
    }
  }
  return cut;
}

/** 沿 a 的內容範圍外一格（含）：走到這裡一定是空氣。 */
const edges = (ov: Overlay, a: number) => [lo(ov.bounds, a) - 1, hi(ov.bounds, a) + 1];

/** 這一步要動的每一排（舊核心的 pushCuts）。產生器：中途讓出。 */
export function* pushCuts(ov: Overlay, id: number, a: number, s: number): Generator<void, Rows> {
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
  const cb = takeBuf();
  cb.n = 0;
  useBuf(cb);
  let nr = 0;
  for (const r of keys) {
    if ((++nr & 255) === 0 && due()) {
      keepBuf(cb);
      yield;
      useBuf(cb);
    }
    const c = cut.get(r)!;
    all.set(r, c);
    if (Number.isNaN(first)) first = c;
    else if (c !== first) uniform = false;
    order.push(r);
    const u = rowU(r);
    const w = rowW(r);
    wq.push(walk(ov, a, u, w, c, s, id, e0, e1, F));
    wa.push(walkAir);
    wc.push(walkCp0, walkCpN);
  }
  for (let m = 0; m < 256; m++) if (F[m] && !isEmpty(m)) anyF = true;
  const nStruct = order.length;
  if (anyF && nStruct) {
    const seeds = order.slice(0, nStruct);
    if (!uniform) seeds.sort((p, q) => s * (cut.get(q)! - cut.get(p)!) || p - q);
    const stack: number[] = [];
    const visit = (u: number, w: number, L: number) => {
      const nr = rowKey(u, w);
      if (all.has(nr)) return;
      const m = getA(ov, a, L, u, w);
      if (isEmpty(m) || !F[m] || tagA(ov, a, L, u, w) === id) return;
      all.set(nr, L);
      order.push(nr);
      stack.push(nr);
    };
    for (const sd of seeds) {
      stack.push(sd);
      while (stack.length) {
        if ((++nr & 255) === 0 && due()) {
          keepBuf(cb);
          yield;
          useBuf(cb);
        }
        const r = stack.pop()!;
        const L = all.get(r)!;
        const u = rowU(r);
        const w = rowW(r);
        visit(u - 1, w, L);
        visit(u + 1, w, L);
        visit(u, w - 1, L);
        visit(u, w + 1, L);
      }
    }
  }
  rowStats.rows += order.length;
  keepBuf(cb);
  return { all, order, nStruct, wq, wa, wc, cb };
}

/**
 * 外推一格：每一排從切口外一格往外走到「再碰到自己」或內容外框外一格，記下最外面那一格空的 W；
 * 全部的排都找得到 W 才寫入（切口外一格到 W 整段往外移一格，切口外一格補上切口的材質）。
 */
export function* grow1(ov: Overlay, id: number, a: number, s: number): Generator<void, Block | null> {
  const rows = yield* pushCuts(ov, id, a, s);
  try {
    const r = yield* grow1Rows(ov, id, a, s, rows);
    keepBuf(rows.cb);
    return r;
  } finally {
    releaseRows(rows);
  }
}

function* grow1Rows(ov: Overlay, id: number, a: number, s: number, rows: Rows): Generator<void, Block | null> {
  const { all, order, nStruct, wq, wa, wc, cb } = rows;
  useBuf(cb);
  const [e0, e1] = edges(ov, a);
  const plan: number[] = [];
  for (let k = 0; k < order.length; k++) {
    if ((k & 255) === 255 && due()) {
      keepBuf(cb);
      yield;
      useBuf(cb);
    }
    const r = order[k];
    const u = rowU(r);
    const w = rowW(r);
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
      q = walk(ov, a, u, w, c, s, id, e0, e1, null);
      air = walkAir;
      cp0 = walkCp0;
      cn = walkCpN;
    }
    rowStats.cells += Math.abs(q - c);
    if (Number.isNaN(air)) return { why: 'self', mat: getA(ov, a, q, u, w), at: posA(a, q, u, w) };
    plan.push(r, air, cp0, cn);
  }
  // 寫入：c..W 整段往外移一格；照變化點只寫有變的格子（計畫階段記的變化點到這裡仍然有效：各排不重疊）
  for (let p = 0; p < plan.length; p += 4) {
    if ((p & 1023) === 1020 && due()) {
      keepBuf(cb);
      yield;
      useBuf(cb);
    }
    const r = plan[p];
    writeShift(ov, a, rowU(r), rowW(r), plan[p + 2], plan[p + 3], plan[p + 1], s, true);
  }
  return null;
}

/** 這個結構已經一格都不剩。 */
export const GONE: Block = { why: 'min' };

/**
 * 內縮一格：每一排拿掉切口那一格，外面跟著動的那一串往內移一格。串裡有空的＝只移到最外面那一格空的為止（它多一格）；
 * 碰到自己而中間沒有空的＝空出來的那一格變空氣。結構已經一格都不剩＝GONE。
 */
export function* shrink1(ov: Overlay, id: number, a: number, s: number): Generator<void, Block | null> {
  const rows = yield* pushCuts(ov, id, a, s);
  try {
    const r = yield* shrink1Rows(ov, id, a, s, rows);
    keepBuf(rows.cb);
    return r;
  } finally {
    releaseRows(rows);
  }
}

function* shrink1Rows(ov: Overlay, id: number, a: number, s: number, rows: Rows): Generator<void, Block | null> {
  const { all, order, nStruct, wq, wa, wc, cb } = rows;
  if (!nStruct) return GONE;
  useBuf(cb);
  const [e0, e1] = edges(ov, a);
  for (let k = 0; k < order.length; k++) {
    if ((k & 255) === 255 && due()) {
      keepBuf(cb);
      yield;
      useBuf(cb);
    }
    const r = order[k];
    const u = rowU(r);
    const w = rowW(r);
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
      q = walk(ov, a, u, w, c, s, id, e0, e1, null);
      air = walkAir;
      cp0 = walkCp0;
      cn = walkCpN;
    }
    rowStats.cells += Math.abs(q - c);
    // c..to 往內移一格（to＝最外面那一格空的，或碰到自己之前那一格）；照變化點寫
    const end = Number.isNaN(air) ? q : air + s;
    const K = Math.abs(end - c) - 1;
    const to = c + K * s;
    writeShift(ov, a, u, w, cp0, cn, to, s, false);
    if (Number.isNaN(air)) setA(ov, a, to, u, w, AIR);
    setTagA(ov, a, to, u, w, 0);
  }
  return null;
}
