// 快照與歷史（plan v24 §3.3、〈指導〉第 5 節）：Scenario 是一個值（原始、目前、復原、重做、版本號），不是全域單例。
// 引用計數＝原始的表、目前的表、每一步的 before／after 各算一次。
import type { Pool } from '../store/pool';
import { type BrickTable, brickAt, forEachBrick, withBricks } from '../store/table';
import type { BrickChange } from '../store/txn';
import { BS, type Vec3 } from '../types';

export interface Step<P = unknown> {
  changes: BrickChange[];
  structPatch: P | null;
  bytes: number;
  note: unknown;
}

export interface Scenario<P = unknown> {
  base: BrickTable;
  cur: BrickTable;
  undo: Step<P>[];
  redo: Step<P>[];
  version: number;
}

/** 復原紀錄的上限；至少保留最近一步。 */
export const HISTORY_BYTES = 256 * 2 ** 20;
export const HISTORY_STEPS = 50;

const retainTable = (pool: Pool, t: BrickTable) => {
  for (const c of t.cells) if (c >= 0) pool.retain(c);
};
const releaseTable = (pool: Pool, t: BrickTable) => {
  for (const c of t.cells) if (c >= 0) pool.release(c);
};

/** 剛建好的原始（表裡每個槽位帶一個引用＝原始的）；目前＝原始，再加一個引用。 */
export function newScenario<P>(pool: Pool, base: BrickTable, version = 1): Scenario<P> {
  retainTable(pool, base);
  return { base, cur: base, undo: [], redo: [], version };
}

/** 丟掉整個情境（釋放所有引用）。 */
export function disposeScenario(pool: Pool, s: Scenario) {
  for (const st of [...s.undo, ...s.redo]) dropStep(pool, st);
  s.undo = [];
  s.redo = [];
  releaseTable(pool, s.cur);
  releaseTable(pool, s.base);
}

export function stepBytes(changes: BrickChange[], extra = 0) {
  let n = 0;
  for (const c of changes) {
    if (c.before >= 0) n += BS;
    if (c.after >= 0) n += BS;
  }
  return n + extra;
}

function dropStep(pool: Pool, st: Step) {
  for (const c of st.changes) {
    pool.release(c.before);
    pool.release(c.after);
  }
}

/**
 * 一步：table＝交易的結果（changes 的 after 帶著交易配的引用）。目前換成 table，step 進復原，重做清掉。
 */
export function pushStep<P>(s: Scenario<P>, pool: Pool, table: BrickTable, step: Step<P>) {
  for (const c of step.changes) {
    // before：步驟 +1、目前 -1；after：步驟 +1、目前 +1、交易 -1
    pool.retain(c.after);
  }
  s.cur = table;
  s.undo.push(step);
  for (const st of s.redo) dropStep(pool, st);
  s.redo = [];
  s.version++;
  trimHistory(s, pool);
}

export function trimHistory(s: Scenario, pool: Pool, bytes = HISTORY_BYTES) {
  let total = 0;
  for (const st of s.undo) total += st.bytes;
  while (s.undo.length > 1 && (total > bytes || s.undo.length > HISTORY_STEPS)) {
    const st = s.undo.shift()!;
    total -= st.bytes;
    dropStep(pool, st);
  }
}

/** 把 changes 的 before（back）或 after（fwd）套到目前。 */
function applyChanges(s: Scenario, pool: Pool, changes: BrickChange[], dir: 'fwd' | 'back') {
  const set = changes.map((c) => ({ brick: c.brick, code: dir === 'fwd' ? c.after : c.before }));
  for (const c of changes) {
    pool.retain(dir === 'fwd' ? c.after : c.before);
    pool.release(dir === 'fwd' ? c.before : c.after);
  }
  s.cur = withBricks(s.cur, set);
}

export function undo<P>(s: Scenario<P>, pool: Pool): Step<P> | null {
  const st = s.undo.pop();
  if (!st) return null;
  applyChanges(s, pool, st.changes, 'back');
  s.redo.push(st);
  s.version++;
  return st;
}

export function redo<P>(s: Scenario<P>, pool: Pool): Step<P> | null {
  const st = s.redo.pop();
  if (!st) return null;
  applyChanges(s, pool, st.changes, 'fwd');
  s.undo.push(st);
  s.version++;
  return st;
}

/** 全部還原：目前和原始不同的磚換回原始。回傳 commit 一樣的結果（after 帶一個暫時的引用），呼叫端照一般的一步 pushStep。 */
export function resetChanges(s: Scenario, pool: Pool): { table: BrickTable; changes: BrickChange[] } {
  const changes: BrickChange[] = [];
  const seen = new Set<string>();
  const visit = (bx: number, by: number, bz: number) => {
    const k = `${bx},${by},${bz}`;
    if (seen.has(k)) return;
    seen.add(k);
    const before = brickAt(s.cur, bx, by, bz);
    const after = brickAt(s.base, bx, by, bz);
    if (before !== after) changes.push({ brick: [bx, by, bz] as Vec3, before, after });
  };
  forEachBrick(s.cur, (bx, by, bz) => visit(bx, by, bz));
  forEachBrick(s.base, (bx, by, bz) => visit(bx, by, bz));
  for (const c of changes) pool.retain(c.after);
  return { table: withBricks(s.cur, changes.map((c) => ({ brick: c.brick, code: c.after }))), changes };
}

/**
 * 五條不變量（plan v24 §3.3）：1. 表裡的槽位都還活著；2. 引用計數＝原始＋目前＋各步驟的 before／after；
 * 3. 表裡沒有內容全部相同的一般磚；4. 最近一步的 after＝目前那幾塊磚；5. 使用中的槽位數＝引用計數 > 0 的槽位數。
 * extra：其他地方合法持有的引用（例如還沒提交的交易）。不成立就丟出錯誤。
 */
export function checkInvariants(pool: Pool, s: Scenario, extra?: Map<number, number>) {
  const want = new Map<number, number>();
  const add = (c: number) => c >= 0 && want.set(c, (want.get(c) ?? 0) + 1);
  for (const c of s.base.cells) add(c);
  for (const c of s.cur.cells) add(c);
  for (const st of [...s.undo, ...s.redo])
    for (const c of st.changes) {
      add(c.before);
      add(c.after);
    }
  if (extra) for (const [k, v] of extra) want.set(k, (want.get(k) ?? 0) + v);
  const refs = pool.refTable();
  let live = 0;
  for (let k = 0; k < refs.length; k++) {
    const w = want.get(k) ?? 0;
    if (refs[k] !== w) throw new Error(`不變量 2：槽位 ${k} 的引用計數 ${refs[k]}，應該是 ${w}`);
    if (refs[k] > 0) live++;
  }
  if (live !== pool.used()) throw new Error(`不變量 5：使用中 ${pool.used()}，引用計數 > 0 的有 ${live}`);
  for (const t of [s.base, s.cur])
    for (const c of t.cells) {
      if (c < 0) continue;
      if (refs[c] <= 0) throw new Error(`不變量 1：表裡的槽位 ${c} 已回收`);
      const d = pool.data(c);
      let same = true;
      for (let i = 1; i < BS; i++)
        if (d[i] !== d[0]) {
          same = false;
          break;
        }
      if (same) throw new Error(`不變量 3：槽位 ${c} 的內容全部相同，應該記成整塊同材質`);
    }
  const last = s.undo[s.undo.length - 1];
  if (last)
    for (const c of last.changes) {
      const now = brickAt(s.cur, c.brick[0], c.brick[1], c.brick[2]);
      if (now !== c.after) throw new Error(`不變量 4：磚 ${c.brick} 目前是 ${now}，最近一步的 after 是 ${c.after}`);
    }
}
