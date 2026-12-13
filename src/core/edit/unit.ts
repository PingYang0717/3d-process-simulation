// 逐格規則（plan v24 §3.5 的 grow1、shrink1）：外推、內縮一格。
import { AIR, type Block } from '../types';
import type { Overlay } from './overlay';
import { getA, posA, rowU, rowW, setA, setTagA } from './axis';
import { type Rows, RowPlan, due, edges, pushCuts, releaseRows, rowStats } from './cuts';
import { newWalkOut, walk, writeShift } from './walk';

/**
 * 外推一格：每一排從切口外一格往外走到「再碰到自己」或內容外框外一格，記下最外面那一格空的 W；
 * 全部的排都找得到 W 才寫入（切口外一格到 W 整段往外移一格，切口外一格補上切口的材質）。
 */
export function* grow1(ov: Overlay, id: number, a: number, s: number): Generator<void, Block | null> {
  const rows = yield* pushCuts(ov, id, a, s);
  try {
    const r = yield* grow1Rows(ov, id, a, s, rows);
    return r;
  } finally {
    releaseRows(rows);
  }
}

function* grow1Rows(ov: Overlay, id: number, a: number, s: number, rows: Rows): Generator<void, Block | null> {
  const { all, order, nStruct, wq, wa, wc, cp } = rows;
  const wr = newWalkOut();
  const [e0, e1] = edges(ov, a);
  const plan = new RowPlan();
  for (let k = 0; k < order.length; k++) {
    if ((k & 255) === 255 && due()) {
      yield;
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
      q = walk(ov, a, u, w, c, s, id, e0, e1, null, cp, wr);
      air = wr.air;
      cp0 = wr.cp0;
      cn = wr.n;
    }
    rowStats.cells += Math.abs(q - c);
    if (Number.isNaN(air)) return { why: 'self', mat: getA(ov, a, q, u, w), at: posA(a, q, u, w) };
    plan.push(r, air, cp0, cn);
  }
  // 寫入：c..W 整段往外移一格；照變化點只寫有變的格子（計畫階段記的變化點到這裡仍然有效：各排不重疊）
  for (let i = 0; i < plan.count; i++) {
    if ((i & 255) === 255 && due()) {
      yield;
    }
    const r = plan.row(i);
    writeShift(ov, cp, a, rowU(r), rowW(r), plan.cp0(i), plan.n(i), plan.air(i), s, true);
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
    return r;
  } finally {
    releaseRows(rows);
  }
}

function* shrink1Rows(ov: Overlay, id: number, a: number, s: number, rows: Rows): Generator<void, Block | null> {
  const { all, order, nStruct, wq, wa, wc, cp } = rows;
  const wr = newWalkOut();
  if (!nStruct) return GONE;
  const [e0, e1] = edges(ov, a);
  for (let k = 0; k < order.length; k++) {
    if ((k & 255) === 255 && due()) {
      yield;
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
      q = walk(ov, a, u, w, c, s, id, e0, e1, null, cp, wr);
      air = wr.air;
      cp0 = wr.cp0;
      cn = wr.n;
    }
    rowStats.cells += Math.abs(q - c);
    // c..to 往內移一格（to＝最外面那一格空的，或碰到自己之前那一格）；照變化點寫
    const end = Number.isNaN(air) ? q : air + s;
    const K = Math.abs(end - c) - 1;
    const to = c + K * s;
    writeShift(ov, cp, a, u, w, cp0, cn, to, s, false);
    if (Number.isNaN(air)) setA(ov, a, to, u, w, AIR);
    setTagA(ov, a, to, u, w, 0);
  }
  return null;
}
