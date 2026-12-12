// 推拉引擎（plan v24 §3.5）：一格一格做；每一格對每個選到的結構依序做，任何一個做不到就整格 rollback 並停下。
// 平移一格＝前面那一面外推一格＋後面那一面內縮一格。規則見 rows.ts。
import type { Structures } from '../struct/graph';
import { type Block, type Vec3, BS, axisOf } from '../types';
import { GONE, grow1, shrink1 } from './rows';
import type { Overlay } from './overlay';

export interface MoveOp {
  kind: 'push' | 'translate';
  keys: string[];
  dir: Vec3;
  n: number;
}

export interface Progress {
  phase: string;
  done: number;
  total: number;
  cancellable: boolean;
}

/** 選到的結構（keys 的順序）在暫存層裡的標記：第 k 個＝k+1。回傳有格子的標記與結構 id。 */
export function tagSelection(ov: Overlay, st: Structures, keys: string[]): { tags: number[]; ids: number[] } {
  const tags: number[] = [];
  const ids: number[] = [];
  const mask = new Uint8Array(BS);
  keys.forEach((key, k) => {
    const id = st.idOfKey(key);
    if (id < 0) return;
    const s = st.byId.get(id)!;
    for (const bk of s.bricks.keys()) {
      if (st.maskIn(ov.base, id, bk, mask)) ov.initTags(bk, mask, k + 1);
    }
    tags.push(k + 1);
    ids.push(id);
  });
  return { tags, ids };
}

/** 一格（所有選到的結構依序）。做不到回傳原因（呼叫端 rollback）。alive 原地改（縮到消失的結構之後跳過）。 */
export function unitStep(ov: Overlay, op: MoveOp, tags: number[], alive: boolean[]): Block | null {
  const a = axisOf(op.dir);
  const s = Math.sign(op.dir[0] + op.dir[1] + op.dir[2]) || 1;
  let any = false;
  for (let k = 0; k < tags.length; k++) {
    if (!alive[k]) continue;
    const id = tags[k];
    let r: Block | null;
    if (op.kind === 'translate') {
      r = grow1(ov, id, a, s);
      if (!r) shrink1(ov, id, a, -s);
    } else r = op.n > 0 ? grow1(ov, id, a, s) : shrink1(ov, id, a, s);
    if (r === GONE) alive[k] = false;
    else if (r) return r;
    else any = true;
  }
  return any ? null : { why: 'min' };
}

export interface EngineReport {
  done: number;
  stop: Block | null;
}

/**
 * 從第 from 格做到第 |n| 格（每一格之前 checkpoint，暫存層的第 i 層＝做完 i 格的樣子）。
 * 每 8 毫秒讓出一次（取消與唯讀查詢可以進來）。
 */
export function* runOp(ov: Overlay, op: MoveOp, tags: number[], alive: boolean[], from = 0): Generator<Progress, EngineReport> {
  const steps = Math.abs(op.n);
  let done = from;
  let stop: Block | null = null;
  let t0 = performance.now();
  for (; done < steps && tags.length; done++) {
    const cp = ov.checkpoint();
    const aliveBefore = alive.slice();
    const blk = unitStep(ov, op, tags, alive);
    if (blk) {
      ov.rollback(cp);
      alive.splice(0, alive.length, ...aliveBefore);
      stop = blk;
      break;
    }
    if (performance.now() - t0 > 8) {
      yield { phase: 'rules', done: done + 1, total: steps, cancellable: true };
      t0 = performance.now();
    }
  }
  return { done, stop };
}

/** 同步跑完（對照腳本與不需要讓出的地方）。 */
export function runSync<T>(g: Generator<Progress, T>): T {
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

/** 擋住的那一格屬於哪個結構（給畫面說明用）。 */
export function blockKey(st: Structures, ov: Overlay, b: Block | null): Block | null {
  if (!b?.at) return b;
  const key = st.keyAt(ov.base, b.at[0], b.at[1], b.at[2]);
  return key ? { ...b, key } : b;
}
