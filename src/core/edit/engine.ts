// 推拉引擎（plan v24 §3.5）：一格一格做；每一格對每個選到的結構依序做，任何一個做不到就整格 rollback 並停下。
// 平移一格＝前面那一面外推一格＋後面那一面內縮一格。規則見 unit.ts、batch.ts。
import type { Structures } from '../struct/graph';
import { type Block, type Progress, BS, bkeyVec } from '../types';
import { brickAt } from '../store/table';
import { flags } from '../flags';
import { rowClock } from './cuts';
import { GONE } from './unit';
import { type MoveOp, opOf, runSync } from './ops';
import './builtin';
import type { Overlay } from './overlay';

export type { MoveOp };
export { runSync };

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

/** 一格（所有選到的結構依序）。做不到回傳原因（呼叫端 rollback）。alive 原地改（縮到消失的結構之後跳過）。產生器：中途讓出。 */
export function* unitStep(ov: Overlay, op: MoveOp, tags: number[], alive: boolean[]): Generator<void, Block | null> {
  const impl = opOf(op.kind);
  let any = false;
  for (let k = 0; k < tags.length; k++) {
    if (!alive[k]) continue;
    const r = yield* impl.unit(ov, tags[k], op);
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
 * 從第 from 格做到第 |n| 格。每一段之前 checkpoint（逐格時一段＝一格）；onLevel(cp, done)：第 cp 層＝做完 done 格的樣子。
 * 單選的外推／內縮／平移而且 flags.batch：一段可以是好幾格（plan v26 W4，batch.ts 的 pushK、translateK）。
 * 每 8 毫秒讓出一次（取消與唯讀查詢可以進來）：每一段之間，以及規則做到一半（plan v25 工作包 5.1）。
 * 做到一半被取消：預覽由 PreviewSession.abort 回到這一段之前；非預覽整個暫存層丟掉。
 */
export function* runOp(ov: Overlay, op: MoveOp, tags: number[], alive: boolean[], from = 0, onLevel?: (cp: number, done: number) => void): Generator<Progress, EngineReport> {
  const impl = opOf(op.kind);
  const steps = impl.steps(op);
  let done = from;
  let stop: Block | null = null;
  rowClock.t = performance.now();
  const batch = flags.batch && tags.length === 1;
  while (done < steps && tags.length) {
    const cp = ov.checkpoint();
    onLevel?.(cp, done);
    let k = 0;
    // 只剩一格：照逐格路徑（不必記擴散的判斷）
    const seg = batch && alive[0] && steps - done > 1 ? impl.segment?.(ov, tags[0], op, steps - done) : undefined;
    if (seg) {
      let r = seg.next();
      while (!r.done) {
        yield { phase: 'rules', done, total: steps, cancellable: true };
        rowClock.t = performance.now();
        r = seg.next();
      }
      k = r.value;
      if (k && flags.batchAssert) assertSegment(ov, op, tags, alive, k);
    }
    if (!k) {
      const aliveBefore = alive.slice();
      const g = unitStep(ov, op, tags, alive);
      let r = g.next();
      while (!r.done) {
        yield { phase: 'rules', done, total: steps, cancellable: true };
        rowClock.t = performance.now();
        r = g.next();
      }
      const blk = r.value;
      if (blk) {
        ov.rollback(cp);
        alive.splice(0, alive.length, ...aliveBefore);
        stop = blk;
        break;
      }
      k = 1;
    }
    done += k;
    if (performance.now() - rowClock.t > 8) {
      yield { phase: 'rules', done, total: steps, cancellable: true };
      rowClock.t = performance.now();
    }
  }
  return { done, stop };
}

/**
 * 斷言模式（flags.batchAssert）：剛做完的一段（k 格）和逐格路徑比。暫存層先記下這一段的結果，回到段起點，
 * 逐格做 k 格（每一格之前另外跑一次 pushCuts：排要和段的第一格移過的相同、F 相同），逐磚比內容、標記、外框。
 * 比完留著逐格的結果（相同）。不同就丟例外。
 */
function assertSegment(ov: Overlay, op: MoveOp, tags: number[], alive: boolean[], k: number) {
  const snap = { data: new Map([...ov.data].map(([key, d]) => [key, d.slice()])), tags: new Map([...ov.tags].map(([key, t]) => [key, t.slice()])), bounds: { ...ov.bounds } };
  // 段起點：這一段的 checkpoint 是最上面那一層
  ov.rollback(ov.depth - 1);
  ov.checkpoint();
  // 沒有 checkSegment 的操作（平移）：兩邊的排各自在逐格時會變，只比結果
  const check = opOf(op.kind).checkSegment?.(ov, tags[0], op);
  const one = { ...op, n: op.n > 0 ? 1 : -1 };
  for (let t = 0; t < k; t++) {
    check?.(t);
    const blk = runSync(unitStep(ov, one, tags, alive));
    if (blk) throw new Error(`分段斷言失敗：推算段長 ${k}，逐格第 ${t} 格被擋住`);
  }
  const keys = new Set([...snap.data.keys(), ...ov.data.keys()]);
  for (const key of keys) {
    const x = snap.data.get(key);
    const y = ov.data.get(key);
    if (x && y) {
      for (let i = 0; i < BS; i++) if (x[i] !== y[i]) throw new Error(`分段斷言失敗：磚 ${key} 第 ${i} 格 ${x[i]} ≠ 逐格 ${y[i]}`);
    } else {
      // 只有一邊寫過：寫過的那份要和底下的相同
      const z = (x ?? y)!;
      if (!sameAsBase(ov, key, z)) throw new Error(`分段斷言失敗：磚 ${key} 只有${x ? '分段' : '逐格'}寫過而且和原本不同`);
    }
  }
  const tk = new Set([...snap.tags.keys(), ...ov.tags.keys()]);
  for (const key of tk) {
    const x = snap.tags.get(key);
    const y = ov.tags.get(key);
    for (let i = 0; i < BS; i++) if ((x ? x[i] : 0) !== (y ? y[i] : 0)) throw new Error(`分段斷言失敗：磚 ${key} 第 ${i} 格的標記不同`);
  }
  if (JSON.stringify(snap.bounds) !== JSON.stringify(ov.bounds)) throw new Error(`分段斷言失敗：外框 ${JSON.stringify(snap.bounds)} ≠ 逐格 ${JSON.stringify(ov.bounds)}`);
}

/** 擋住的那一格屬於哪個結構（給畫面說明用）。 */
export function blockKey(st: Structures, ov: Overlay, b: Block | null): Block | null {
  if (!b?.at) return b;
  const key = st.keyAt(ov.base, b.at[0], b.at[1], b.at[2]);
  return key ? { ...b, key } : b;
}

/** 一份磚的內容是否和暫存層底下的磚表相同。 */
function sameAsBase(ov: Overlay, key: number, d: Uint8Array): boolean {
  const [bx, by, bz] = bkeyVec(key);
  const c = brickAt(ov.base, bx, by, bz);
  const o = c >= 0 ? ov.pool.data(c) : null;
  for (let i = 0; i < BS; i++) if ((o ? o[i] : -c - 1) !== d[i]) return false;
  return true;
}
