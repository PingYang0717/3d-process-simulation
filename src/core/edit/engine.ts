// 推拉引擎（plan v24 §3.5）：一格一格做；每一格對每個選到的結構依序做，任何一個做不到就整格 rollback 並停下。
// 平移一格＝前面那一面外推一格＋後面那一面內縮一格。規則見 rows.ts。
import type { Structures } from '../struct/graph';
import { type Block, type Vec3, BS, axisOf, bkeyVec } from '../types';
import { brickAt } from '../store/table';
import { BATCH, GONE, ROW_CACHE, grow1, pushCuts, pushK, releaseRows, rowClock, shrink1, translateK } from './rows';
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

/** 一格（所有選到的結構依序）。做不到回傳原因（呼叫端 rollback）。alive 原地改（縮到消失的結構之後跳過）。產生器：中途讓出。 */
export function* unitStep(ov: Overlay, op: MoveOp, tags: number[], alive: boolean[]): Generator<void, Block | null> {
  const a = axisOf(op.dir);
  const s = Math.sign(op.dir[0] + op.dir[1] + op.dir[2]) || 1;
  let any = false;
  for (let k = 0; k < tags.length; k++) {
    if (!alive[k]) continue;
    const id = tags[k];
    let r: Block | null;
    if (op.kind === 'translate') {
      r = yield* grow1(ov, id, a, s);
      if (!r) yield* shrink1(ov, id, a, -s);
    } else r = op.n > 0 ? yield* grow1(ov, id, a, s) : yield* shrink1(ov, id, a, s);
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
 * 單選的外推／內縮／平移而且 BATCH.on：一段可以是好幾格（plan v26 W4，rows.ts 的 pushK、translateK）。
 * 每 8 毫秒讓出一次（取消與唯讀查詢可以進來）：每一段之間，以及規則做到一半（plan v25 工作包 5.1）。
 * 做到一半被取消：預覽由 PreviewSession.abort 回到這一段之前；非預覽整個暫存層丟掉。
 */
export function* runOp(ov: Overlay, op: MoveOp, tags: number[], alive: boolean[], from = 0, onLevel?: (cp: number, done: number) => void): Generator<Progress, EngineReport> {
  const steps = Math.abs(op.n);
  let done = from;
  let stop: Block | null = null;
  rowClock.t = performance.now();
  const a = axisOf(op.dir);
  const s = Math.sign(op.dir[0] + op.dir[1] + op.dir[2]) || 1;
  // 排快取（ROW_CACHE）開著時不分段：分段的寫入不記排快取的寫入日誌
  const batch = BATCH.on && !ROW_CACHE.on && tags.length === 1;
  while (done < steps && tags.length) {
    const cp = ov.checkpoint();
    onLevel?.(cp, done);
    let k = 0;
    // 只剩一格：照逐格路徑（不必記擴散的判斷）
    if (batch && alive[0] && steps - done > 1) {
      const g = op.kind === 'translate' ? translateK(ov, tags[0], a, s, steps - done) : pushK(ov, tags[0], a, s, op.n > 0, steps - done);
      let r = g.next();
      while (!r.done) {
        yield { phase: 'rules', done, total: steps, cancellable: true };
        rowClock.t = performance.now();
        r = g.next();
      }
      k = r.value;
      if (k && BATCH.assert) assertSegment(ov, op, tags, alive, a, s, k);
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
 * 斷言模式（BATCH.assert）：剛做完的一段（k 格）和逐格路徑比。暫存層先記下這一段的結果，回到段起點，
 * 逐格做 k 格（每一格之前另外跑一次 pushCuts：排要和段的第一格移過的相同、F 相同），逐磚比內容、標記、外框。
 * 比完留著逐格的結果（相同）。不同就丟例外。
 */
function assertSegment(ov: Overlay, op: MoveOp, tags: number[], alive: boolean[], a: number, s: number, k: number) {
  const snap = { data: new Map([...ov.data].map(([key, d]) => [key, d.slice()])), tags: new Map([...ov.tags].map(([key, t]) => [key, t.slice()])), bounds: { ...ov.bounds } };
  // 段起點：這一段的 checkpoint 是最上面那一層
  ov.rollback(ov.depth - 1);
  ov.checkpoint();
  const id = tags[0];
  const grow = op.n > 0;
  const d = grow ? s : -s;
  let first: Map<number, number> | null = null;
  let F0 = '';
  for (let t = 0; t < k; t++) {
    // 平移：兩邊的排各自在逐格時會變（另一邊的寫入），只比結果
    if (op.kind === 'translate') {
      const blk = runSync(unitStep(ov, op, tags, alive));
      if (blk) throw new Error(`分段斷言失敗：推算段長 ${k}，逐格第 ${t} 格被擋住`);
      continue;
    }
    const rows = runSync(pushCuts(ov, id, a, s));
    const F = Array.from(rows.F).join('');
    if (!first) {
      first = rows.all;
      F0 = F;
    } else {
      let same = rows.all.size === first.size && F === F0;
      for (const [r, c] of first) if (rows.all.get(r) !== c + t * d) same = false;
      releaseRows(rows);
      if (!same) throw new Error(`分段斷言失敗：推算段長 ${k}，第 ${t} 格的排或 F 和第一格不同`);
    }
    if (t === 0) releaseRows(rows);
    const blk = runSync(unitStep(ov, { ...op, n: grow ? 1 : -1 }, tags, alive));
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

/** 同步跑完（對照腳本與不需要讓出的地方）。 */
export function runSync<T>(g: Generator<unknown, T>): T {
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

/** 一份磚的內容是否和暫存層底下的磚表相同。 */
function sameAsBase(ov: Overlay, key: number, d: Uint8Array): boolean {
  const [bx, by, bz] = bkeyVec(key);
  const c = brickAt(ov.base, bx, by, bz);
  const o = c >= 0 ? ov.pool.data(c) : null;
  for (let i = 0; i < BS; i++) if ((o ? o[i] : -c - 1) !== d[i]) return false;
  return true;
}
