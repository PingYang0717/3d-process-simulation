// 推拉一格的規則（plan v24 §3.5；搬自舊核心 volume.ts 的 pushCuts、grow1、shrink1，拿掉固定與模型邊界）。
// 一排＝沿軸 a 的一條線；u、w＝另外兩軸（x 軸＝(y, z)、y 軸＝(x, z)、z 軸＝(x, y)）。
// 排的編號 rowKey 依 (w, u) 由小到大，和舊核心的 r = pw × Du + pu 同順序（「一排取最先走到的那一層」和順序有關）。
import { type Block, type Vec3, AIR, B, bkeyVec, hi, isEmpty, lo } from '../types';
import type { Overlay } from './overlay';
import { rowUniform } from './rowmask';

const OFF = 32768;
const DIM = 65536;
export const rowKey = (pu: number, pw: number) => (pw + OFF) * DIM + (pu + OFF);
export const rowU = (r: number) => (r % DIM) - OFF;
export const rowW = (r: number) => Math.floor(r / DIM) - OFF;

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
  /** 結構的排走過的非空材質（旁邊的排要跟著動的條件）。 */
  F: Uint8Array;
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
  /** 排快取還在用（工作包 8）：不放回緩衝池。 */
  pinned?: boolean;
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
  if (!r.cb.pinned) freeBufs.push(r.cb);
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
 * 排快取（plan v25 工作包 8）：拖多格時，上一格寫完之後這一排的內容可以從上一格的變化點推出來，不必再讀格子。
 * - 外推一格之後：切口到終點整段往外移一格（終點＝內容外框外一格，一定是空氣）→ 下一格的變化點＝上一格的 + s，
 *   終點以外原本是空氣；外框被撐大時補一個「空氣」的變化點。
 * - 內縮一格之後：切口外一格到終點整段往內移一格 → 新切口（舊切口 − s）真的讀一格當起點，舊切口那一格和舊的 c + s 比一次，
 *   其餘變化點 − s。
 * 命中條件：這一格的切口正好是推算的切口；這條線在記錄之後沒有別的寫入碰到這次走的範圍（每次寫入都記 (seq, 最小, 最大)）。
 * 上一格是碰到自己而停下、或最外面的空格不是終點的排不記（照舊真的走）。rollback 一律清掉（overlay.rowCache = null）。
 */
/*
 * 預設關閉（plan v25 工作包 8 的量測結果）：fin 平移 8 每格規則時間開／關都約 400–600 ms，開了總時間 4.2 s、關掉 3.8 s。
 * 省下的 walk（約 2.8 s → 0.3 s）全被推算、記錄、寫入日誌和多出的 GC 吃掉，剩下的 pushCuts／visit／writeShift
 * 依計畫本來就不在快取範圍。正確性仍由 `npm run check -- edit` 開著斷言模式逐格比對，日後要再試只要改成 true。
 */
export const ROW_CACHE = { on: false, assert: false };
export const rowCacheStats = { hits: 0, misses: 0 };

/**
 * 一格裡一個（選取標記, 方向）的所有排的紀錄：變化點直接指向那一格的變化點緩衝（arena，不複製），其餘欄位存成陣列。
 */
interface RowMap {
  idx: Map<number, number>;
  arena: Int32Array;
  grow: boolean;
  c: Int32Array;
  E: Int32Array;
  cp0: Int32Array;
  cn: Int32Array;
  seq: Int32Array;
  n: number;
}
interface RowCacheState {
  a: number;
  seq: number;
  /** 每條線的寫入紀錄：(seq, 最小, 最大) 三個一組。 */
  log: Map<number, number[]>;
  /** (選取標記, 方向) → 上一格的紀錄。 */
  maps: Map<number, RowMap>;
}

function cacheState(ov: Overlay, a: number): RowCacheState {
  let st = ov.rowCache as RowCacheState | null;
  if (!st || st.a !== a) ov.rowCache = st = { a, seq: 0, log: new Map(), maps: new Map() };
  return st;
}
const cacheKey = (id: number, s: number) => id * 2 + (s > 0 ? 1 : 0);

function newRowMap(grow: boolean, rows: number): RowMap {
  return { idx: new Map(), arena: CP, grow, c: new Int32Array(rows), E: new Int32Array(rows), cp0: new Int32Array(rows), cn: new Int32Array(rows), seq: new Int32Array(rows), n: 0 };
}

/** 記一筆寫入（線 r 上 [p0, p1] 這一段）。 */
function logWrite(st: RowCacheState, r: number, p0: number, p1: number): number {
  const seq = ++st.seq;
  let l = st.log.get(r);
  if (!l) st.log.set(r, (l = []));
  l.push(seq, Math.min(p0, p1), Math.max(p0, p1));
  return seq;
}

/** 寫完之後記下這一排（下一格用；變化點留在這一格的緩衝裡）。 */
function remember(m: RowMap, s: number, r: number, c: number, E: number, cp0: number, cn: number, q: number, air: number, seq: number) {
  const k = cp0 + 3 * (cn - 1);
  // 走到終點外（沒有碰到自己）、最外面的空格就是終點、終點是空氣而且沒有標記：才推得出下一格
  if (q !== E + s || air !== E || CP[k + 1] !== AIR || CP[k + 2] !== 0) return;
  const j = m.n++;
  m.idx.set(r, j);
  m.c[j] = c;
  m.E[j] = E;
  m.cp0[j] = cp0;
  m.cn[j] = cn;
  m.seq[j] = seq;
}

/** 這一格的紀錄換成目前的（arena＝這一格的變化點緩衝；之後不放回緩衝池）。 */
function commitRowMap(st: RowCacheState, id: number, s: number, m: RowMap, cb: CpBuf) {
  keepBuf(cb);
  m.arena = cb.a;
  cb.pinned = true;
  st.maps.set(cacheKey(id, s), m);
}

/**
 * 用紀錄推出這一排這一格的走排結果（變化點推進 CP；回傳 q，推不出來回傳 NaN、CP 不變）。
 * 同時設 walkAir、walkCp0、walkCpN，F 有給就記下走過的非空材質。
 */
function predict(ov: Overlay, rm: RowMap | undefined, st: RowCacheState, a: number, u: number, w: number, c: number, s: number, id: number, E: number, F: Uint8Array | null, r: number): number {
  if (!rm) return NaN;
  const j = rm.idx.get(r);
  if (j === undefined) return NaN;
  const ec = rm.c[j];
  const eE = rm.E[j];
  if (c !== (rm.grow ? ec + s : ec - s)) return NaN;
  if (s * (E - eE) < 0) return NaN;
  const lo = Math.min(c, E);
  const hi = Math.max(c, E);
  const lg = st.log.get(r);
  const eseq = rm.seq[j];
  if (lg) for (let i = 0; i < lg.length; i += 3) if (lg[i] > eseq && lg[i + 2] >= lo && lg[i + 1] <= hi) return NaN;
  const L = rm.arena;
  const b = rm.cp0[j];
  const n = rm.cn[j];
  const cp0 = cpN;
  if (rm.grow) {
    cpPush(c, L[b + 1], L[b + 2]);
    for (let k = 1; k < n; k++) {
      const p = L[b + 3 * k];
      if (s * (p - eE) >= 0) break;
      cpPush(p + s, L[b + 3 * k + 1], L[b + 3 * k + 2]);
    }
  } else {
    cpPush(c, getA(ov, a, c, u, w), tagA(ov, a, c, u, w));
    // 舊切口那一格＝舊的 c + s
    let k = 0;
    while (k + 1 < n && s * (L[b + 3 * (k + 1)] - (ec + s)) <= 0) k++;
    if (L[b + 3 * k + 1] !== CP[cp0 + 1] || L[b + 3 * k + 2] !== CP[cp0 + 2]) cpPush(ec, L[b + 3 * k + 1], L[b + 3 * k + 2]);
    for (k++; k < n; k++) cpPush(L[b + 3 * k] - s, L[b + 3 * k + 1], L[b + 3 * k + 2]);
  }
  // 終點以外是空氣
  if (s * (E - eE) > 0 && (CP[cpN - 2] !== AIR || CP[cpN - 1] !== 0)) cpPush(eE + s, AIR, 0);
  // 走的範圍 [c + s, E]：碰到自己就推不出來（照舊真的走）；最外面的空格、走過的材質
  const cn = (cpN - cp0) / 3;
  let air = NaN;
  for (let k = cn - 1; k >= 0; k--) {
    const x = k === cn - 1 ? E : CP[cp0 + 3 * (k + 1)] - s;
    if (s * (x - (c + s)) < 0) break;
    const m = CP[cp0 + 3 * k + 1];
    if (CP[cp0 + 3 * k + 2] === id) {
      cpN = cp0;
      return NaN;
    }
    if (isEmpty(m)) {
      if (Number.isNaN(air)) air = x;
    } else if (F) F[m] = 1;
  }
  walkAir = air;
  walkCp0 = cp0;
  walkCpN = cn;
  return E + s;
}

/** 走一排：排快取命中就用推出來的，否則真的走（斷言模式下命中時也真的走一次比對）。 */
function walkRow(ov: Overlay, a: number, u: number, w: number, c: number, s: number, id: number, e0: number, e1: number, F: Uint8Array | null, r: number): number {
  if (!ROW_CACHE.on) return walk(ov, a, u, w, c, s, id, e0, e1, F);
  const st = cacheState(ov, a);
  const E = s > 0 ? e1 : e0;
  const Fp = ROW_CACHE.assert && F ? new Uint8Array(256) : F;
  const q = predict(ov, st.maps.get(cacheKey(id, s)), st, a, u, w, c, s, id, E, Fp, r);
  if (Number.isNaN(q)) {
    rowCacheStats.misses++;
    return walk(ov, a, u, w, c, s, id, e0, e1, F);
  }
  rowCacheStats.hits++;
  if (ROW_CACHE.assert) {
    const pAir = walkAir;
    const p0 = walkCp0;
    const pn = walkCpN;
    const Fw = F ? new Uint8Array(256) : null;
    const reads = ov.reads;
    const qw = walk(ov, a, u, w, c, s, id, e0, e1, Fw);
    ov.reads = reads;
    const w0 = walkCp0;
    const wn = walkCpN;
    let bad = '';
    if (qw !== q) bad = `終點 ${qw} ≠ ${q}`;
    else if (!(walkAir === pAir || (Number.isNaN(walkAir) && Number.isNaN(pAir)))) bad = `空格 ${walkAir} ≠ ${pAir}`;
    else if (wn !== pn) bad = `變化點 ${wn} 個 ≠ ${pn} 個`;
    else for (let k = 0; k < 3 * wn && !bad; k++) if (CP[w0 + k] !== CP[p0 + k]) bad = `第 ${Math.floor(k / 3)} 個變化點不同`;
    if (!bad && F) for (let m = 0; m < 256 && !bad; m++) if (Fw![m] !== Fp![m]) bad = `走過的材質 ${m} 不同`;
    if (bad) throw new Error(`排快取斷言失敗（軸 ${a}、排 (${u}, ${w})、切口 ${c}、方向 ${s}、id ${id}）：${bad}；推算 ${Array.from(CP.subarray(p0, p0 + 3 * pn)).join(',')}；實際 ${Array.from(CP.subarray(w0, w0 + 3 * wn)).join(',')}`);
    cpN = w0;
    walkAir = pAir;
    walkCp0 = p0;
    walkCpN = pn;
    if (F) for (let m = 0; m < 256; m++) if (Fp![m]) F[m] = 1;
  }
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

/** 沿 a 的內容範圍外一格（含）：走到這裡一定是空氣。 */
const edges = (ov: Overlay, a: number) => [lo(ov.bounds, a) - 1, hi(ov.bounds, a) + 1];

/**
 * 這一步要動的每一排（舊核心的 pushCuts）。產生器：中途讓出。
 * rec（plan v26 W4）：擴散每做一次「真的讀了格子的判斷」記 4 個數（從哪一排 r、檢查的排 nr、層 L、成功 1／失敗 0）；
 * 因為 all 已經有 nr 而跳過的不記。null＝不記（路徑和之前相同）。
 */
export function* pushCuts(ov: Overlay, id: number, a: number, s: number, rec: number[] | null = null): Generator<void, Rows> {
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
    wq.push(walkRow(ov, a, u, w, c, s, id, e0, e1, F, r));
    wa.push(walkAir);
    wc.push(walkCp0, walkCpN);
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
        if (rec) rec.push(from, nr, L, 0);
        return;
      }
      if (rec) rec.push(from, nr, L, 1);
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
        from = r;
        visit(u - 1, w, L);
        visit(u + 1, w, L);
        visit(u, w - 1, L);
        visit(u, w + 1, L);
      }
    }
  }
  rowStats.rows += order.length;
  keepBuf(cb);
  return { all, order, nStruct, wq, wa, wc, cb, F };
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
      q = walkRow(ov, a, u, w, c, s, id, e0, e1, null, r);
      air = walkAir;
      cp0 = walkCp0;
      cn = walkCpN;
    }
    rowStats.cells += Math.abs(q - c);
    if (Number.isNaN(air)) return { why: 'self', mat: getA(ov, a, q, u, w), at: posA(a, q, u, w) };
    plan.push(r, air, cp0, cn, q);
  }
  // 寫入：c..W 整段往外移一格；照變化點只寫有變的格子（計畫階段記的變化點到這裡仍然有效：各排不重疊）
  const rc = ROW_CACHE.on ? cacheState(ov, a) : null;
  const rm = rc ? newRowMap(true, order.length) : null;
  const E = s > 0 ? e1 : e0;
  for (let p = 0; p < plan.length; p += 5) {
    if ((p % 1280) === 1275 && due()) {
      keepBuf(cb);
      yield;
      useBuf(cb);
    }
    const r = plan[p];
    writeShift(ov, a, rowU(r), rowW(r), plan[p + 2], plan[p + 3], plan[p + 1], s, true);
    if (rc) {
      const c = all.get(r)!;
      remember(rm!, s, r, c, E, plan[p + 2], plan[p + 3], plan[p + 4], plan[p + 1], logWrite(rc, r, c + s, plan[p + 1]));
    }
  }
  if (rc) commitRowMap(rc, id, s, rm!, cb);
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
  const rc = ROW_CACHE.on ? cacheState(ov, a) : null;
  const rm = rc ? newRowMap(false, order.length) : null;
  const E = s > 0 ? e1 : e0;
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
      q = walkRow(ov, a, u, w, c, s, id, e0, e1, null, r);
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
    if (rc) remember(rm!, s, r, c, E, cp0, cn, q, air, logWrite(rc, r, c, to));
  }
  if (rc) commitRowMap(rc, id, s, rm!, cb);
  return null;
}

// ---------------------------------------------------------------- plan v26 W4：推多格時分段一次算

/**
 * 模組開關（寫法同 ROW_CACHE）。on：單選的外推／內縮每一段一次算完；assert：每一段做完後用逐格路徑從段的起點
 * 重做同樣格數，逐磚比對內容、標記、外框，並確認每一格的排都和段的第一格（移過）相同、F 相同（測試用，很慢）。
 */
export const BATCH = { on: true, assert: false };
/** 統計（bench 用）：分段做了幾段、幾格；推算段長時多讀了幾格。 */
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
 * （CP 的 cp0 起 n 筆，最後一段延伸到無限遠，一定是空氣），內縮另外讀切口往內 k−1 格。只寫和舊內容不同的格子。
 * k＝1 時寫的格子與值和 writeShift 相同。
 */
function writeRowK(ov: Overlay, a: number, u: number, w: number, c: number, cp0: number, n: number, s: number, k: number, grow: boolean) {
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
    const { all, order, nStruct, wq, wa, wc, cb } = rows;
    useBuf(cb);
    if (!nStruct) return 0;
    const [e0, e1] = edges(ov, a);
    const E = s > 0 ? e1 : e0;
    const plan: number[] = [];
    for (let k = 0; k < order.length; k++) {
      if ((k & 255) === 255 && due()) {
        keepBuf(cb);
        yield;
        useBuf(cb);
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
        q = walk(ov, a, rowU(r), rowW(r), c, s, id, e0, e1, null);
        air = walkAir;
        cp0 = walkCp0;
        cn = walkCpN;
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
        keepBuf(cb);
        yield;
        useBuf(cb);
      }
      const r = plan[p];
      writeRowK(ov, a, rowU(r), rowW(r), all.get(r)!, plan[p + 1], plan[p + 2], s, k, grow);
    }
    keepBuf(cb);
    batchStats.segs++;
    batchStats.steps += k;
    return k;
  } finally {
    releaseRows(rows);
  }
}

/** pushK 的前半：走旁邊的排、確認每一排都是「一條無限長的線」。回傳每排 [排, 變化點起點, 筆數]；null＝要照逐格做。 */
function* planRows(ov: Overlay, id: number, a: number, s: number, rows: Rows): Generator<void, number[] | null> {
  const { all, order, nStruct, wq, wa, wc, cb } = rows;
  useBuf(cb);
  const [e0, e1] = edges(ov, a);
  const E = s > 0 ? e1 : e0;
  const plan: number[] = [];
  for (let k = 0; k < order.length; k++) {
    if ((k & 255) === 255 && due()) {
      keepBuf(cb);
      yield;
      useBuf(cb);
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
      q = walk(ov, a, rowU(r), rowW(r), c, s, id, e0, e1, null);
      air = walkAir;
      cp0 = walkCp0;
      cn = walkCpN;
    }
    rowStats.cells += Math.abs(q - c);
    if (air !== E || q !== E + s) {
      keepBuf(cb);
      batchStats.fallback++;
      return null;
    }
    plan.push(r, cp0, cn);
  }
  keepBuf(cb);
  return plan;
}

function* writeRows(ov: Overlay, a: number, s: number, k: number, grow: boolean, rows: Rows, plan: number[]): Generator<void, void> {
  useBuf(rows.cb);
  for (let p = 0; p < plan.length; p += 3) {
    if ((p % 768) === 765 && due()) {
      keepBuf(rows.cb);
      yield;
      useBuf(rows.cb);
    }
    const r = plan[p];
    writeRowK(ov, a, rowU(r), rowW(r), rows.all.get(r)!, plan[p + 1], plan[p + 2], s, k, grow);
  }
  keepBuf(rows.cb);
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
