// 一份正在編輯的模型（plan v24 §3.3、§3.9）：資料池、情境（原始／目前／歷史）、名牌。擁有者 Worker 裡一份；對照腳本直接用。
// 不是全域單例：之後多個情境並排就是多一個 Doc。
import { buildTable } from './store/build';
import { Pool } from './store/pool';
import { type BrickTable, contentBox } from './store/table';
import { type BrickChange, Txn } from './store/txn';
import { type Scenario, type Step, disposeScenario, newScenario, pushStep, redo, resetChanges, stepBytes, undo } from './history/history';
import { type SInfo, type StructPatch, Structures } from './struct/graph';
import { rebuildPatch } from './struct/repair';
import { updateStats, updateStructures } from './struct/update';
import { type MoveOp, type Progress, blockKey, runOp, runSync, tagSelection } from './edit/engine';
import { Overlay } from './edit/overlay';
import { RowMasks } from './edit/rowmask';
import { type Block, type Box, type Vec3, BS, bkeyVec } from './types';

export interface StepResult {
  done: number;
  stop: Block | null;
  changed: boolean;
  version: number;
  /** 換掉的磚。 */
  changes: BrickChange[];
}

export interface StepNote {
  op: MoveOp | { kind: 'material'; keys: string[]; m: number } | { kind: 'reset' };
  done: number;
  stop: Block | null;
}

/**
 * 進行中的提交（plan v25 工作包 5.2）：交易已經提交（新的磚表還沒變成目前），名牌更新可以分段做（中途讓出），
 * 最後 finish 一次套用名牌、推進歷史（不可分割）。中途出錯呼叫 abort 放掉新磚表的槽位。
 * 讓出期間 doc.scen.cur、doc.version、st.byId、st.owner、st.order 都還是上一個已提交的版本。
 */
export interface PendingCommit {
  /** 新的磚表（還沒變成目前）。 */
  table: BrickTable;
  changes: BrickChange[];
  /** 名牌更新（可讓出）。回傳 patch，還沒套用。 */
  structs(): Generator<Progress, StructPatch>;
  /** 套用名牌、推進歷史（同步、不可分割）。 */
  finish(patch: StructPatch): StepResult;
  /** 中途出錯：放掉新磚表的槽位。 */
  abort(): void;
}

export const isPending = (r: PendingCommit | StepResult): r is PendingCommit => 'structs' in r;

/** 名牌的整份快照（全部還原用）。 */
export interface StructSnap {
  infos: SInfo[];
  order: number[];
  owner: Map<number, number>;
}

/** 最近一步的量測（bench 用；plan v24 W3 的 StepMetrics）。 */
export interface StepMetrics {
  rulesMs: number;
  commitMs: number;
  structMs: number;
  historyMs: number;
  /** 讀了幾格（暫存層的 get）。 */
  reads: number;
  changedCells: number;
  bricks: number;
  /** 名牌更新重看的片段數。 */
  frags: number;
  undoBytes: number;
}

export class Doc {
  readonly pool: Pool;
  metrics: StepMetrics = { rulesMs: 0, commitMs: 0, structMs: 0, historyMs: 0, reads: 0, changedCells: 0, bricks: 0, frags: 0, undoBytes: 0 };
  scen: Scenario<StructPatch>;
  readonly st: Structures;
  /** 池裡槽位的整排同材質摘要（plan v25 工作包 3；跟著資料池走）。 */
  readonly rowMasks: RowMasks;
  baseSnap: StructSnap | null = null;

  constructor(
    matName: (id: number) => string,
    shared = false,
  ) {
    this.pool = new Pool(shared);
    this.st = new Structures(this.pool, matName);
    this.rowMasks = new RowMasks(this.pool);
    this.scen = newScenario<StructPatch>(this.pool, { origin: [0, 0, 0], size: [0, 0, 0], cells: new Int32Array(0) });
  }

  /** 從稠密陣列載入（座標 0..dims-1）。 */
  load(data: Uint8Array, dims: Vec3) {
    disposeScenario(this.pool, this.scen);
    const t = buildTable(this.pool, data, dims);
    this.scen = newScenario<StructPatch>(this.pool, t);
    this.st.build(t);
    this.baseSnap = this.snap();
  }

  /** 已經建好的磚表（幫手分批建的）直接用；名牌由呼叫端 build。 */
  loadTable(t: BrickTable) {
    disposeScenario(this.pool, this.scen);
    this.scen = newScenario<StructPatch>(this.pool, t);
  }

  markBase() {
    this.baseSnap = this.snap();
  }

  get cur() {
    return this.scen.cur;
  }
  get base() {
    return this.scen.base;
  }
  get version() {
    return this.scen.version;
  }

  private snap(): StructSnap {
    return { infos: [...this.st.byId.values()], order: this.st.order.slice(), owner: new Map(this.st.owner) };
  }

  /** 準備一個暫存層（選取標記已經放好）。 */
  overlay(keys: string[]) {
    const ov = new Overlay(this.pool, this.scen.cur, this.rowMasks);
    const sel = tagSelection(ov, this.st, keys);
    return { ov, ...sel };
  }

  /** 一次做完（對照腳本、沒有預覽的請求）。 */
  apply(op: MoveOp): StepResult {
    const { ov, tags, ids } = this.overlay(op.keys);
    const alive = tags.map(() => true);
    const t0 = performance.now();
    const rep = runSync(runOp(ov, op, tags, alive));
    this.metrics.rulesMs = performance.now() - t0;
    return this.commit(ov, op, rep.done, blockKey(this.st, ov, rep.stop), ids);
  }

  /** 交易提交（同步）：暫存層寫進新的磚表。沒有改到任何格子時回傳 StepResult。 */
  beginCommit(ov: Overlay, op: MoveOp, done: number, stop: Block | null, ids: number[]): PendingCommit | StepResult {
    ov.release(0);
    const t0 = performance.now();
    this.metrics.reads = ov.reads;
    const txn = new Txn(this.pool, this.scen.cur);
    let table: BrickTable;
    let changes: BrickChange[];
    try {
      ov.flushTo(txn);
      ({ table, changes } = txn.commit());
    } catch (e) {
      txn.abort();
      throw e;
    }
    this.metrics.commitMs = performance.now() - t0;
    if (!changes.length) return { done, stop, changed: false, version: this.scen.version, changes };
    const move = op.kind === 'translate' ? { ids: new Set(ids), shift: op.dir.map((v) => v * done) as Vec3 } : null;
    return this.pending(table, changes, move, { op, done, stop });
  }

  /** 提交暫存層（同步版）：beginCommit → 名牌（不讓出）→ finish。對照腳本與不需要讓出的地方用。 */
  commit(ov: Overlay, op: MoveOp, done: number, stop: Block | null, ids: number[]): StepResult {
    const pc = this.beginCommit(ov, op, done, stop, ids);
    return isPending(pc) ? this.runPending(pc) : pc;
  }

  private runPending(pc: PendingCommit): StepResult {
    let patch: StructPatch;
    try {
      patch = runSync(pc.structs());
    } catch (e) {
      pc.abort();
      throw e;
    }
    return pc.finish(patch);
  }

  private pending(table: BrickTable, changes: BrickChange[], move: { ids: Set<number>; shift: Vec3 } | null, note: StepNote): PendingCommit {
    const before = this.scen.cur;
    const version = this.scen.version;
    let structMs = 0;
    let ended = false;
    const abort = () => {
      if (ended) return;
      ended = true;
      for (const c of changes) this.pool.release(c.after);
    };
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- 產生器內的 getter 物件需要外層的 this
    const doc = this;
    return {
      table,
      changes,
      *structs() {
        const g = updateStructures(doc.st, before, table, changes, move);
        let t = performance.now();
        let r = g.next();
        structMs += performance.now() - t;
        while (!r.done) {
          yield r.value;
          t = performance.now();
          r = g.next();
          structMs += performance.now() - t;
        }
        return r.value;
      },
      finish: (patch: StructPatch): StepResult => {
        if (ended) throw new Error('提交已經結束');
        if (this.scen.cur !== before || this.scen.version !== version) throw new Error('提交期間版本變了');
        try {
          let t0 = performance.now();
          this.st.reapply(patch);
          const m = this.metrics;
          m.structMs = structMs + performance.now() - t0;
          m.changedCells = updateStats.changedCells;
          m.frags = updateStats.frags;
          m.bricks = changes.length;
          t0 = performance.now();
          const bytes = stepBytes(changes, patch.bytes);
          pushStep(this.scen, this.pool, table, { changes, structPatch: patch, bytes, note });
          m.historyMs = performance.now() - t0;
          m.undoBytes = bytes;
        } catch (e) {
          abort();
          throw e;
        }
        ended = true;
        return { done: note.done, stop: note.stop, changed: true, version: this.scen.version, changes };
      },
      abort,
    };
  }

  /** 換材質：選到的結構的每一格寫成 m（plan v24 W9）。 */
  material(keys: string[], m: number): StepResult {
    const txn = new Txn(this.pool, this.scen.cur);
    const mask = new Uint8Array(BS);
    for (const key of keys) {
      const id = this.st.idOfKey(key);
      if (id < 0) continue;
      for (const bk of this.st.byId.get(id)!.bricks.keys()) {
        this.st.maskIn(this.scen.cur, id, bk, mask);
        const [x, y, z] = bkeyVec(bk);
        for (let i = 0; i < BS; i++) if (mask[i]) txn.set(x * 16 + (i & 15), y * 16 + ((i >> 4) & 15), z * 16 + (i >> 8), m);
      }
    }
    const { table, changes } = txn.commit();
    const note: StepNote = { op: { kind: 'material', keys, m }, done: changes.length ? 1 : 0, stop: null };
    if (!changes.length) return { done: 0, stop: null, changed: false, version: this.scen.version, changes };
    return this.runPending(this.pending(table, changes, null, note));
  }

  undo(): Step<StructPatch> | null {
    const s = undo(this.scen, this.pool);
    if (s?.structPatch) this.st.revert(s.structPatch);
    else if (s) this.rebuildStale(s.changes.map((c) => ({ brick: c.brick, pre: c.after, post: c.before })));
    return s;
  }

  redo(): Step<StructPatch> | null {
    const s = redo(this.scen, this.pool);
    if (s?.structPatch) this.st.reapply(s.structPatch);
    else if (s) this.rebuildStale(s.changes.map((c) => ({ brick: c.brick, pre: c.before, post: c.after })));
    return s;
  }

  /**
   * 名牌自動修正（plan v26 W3，原計畫 5.4）：換成從頭重建的分組，名字沿用。
   * 歷史裡每一步的名牌補丁是相對於舊名牌的，全部標成過期（復原／重做到那一步時從頭重建）。
   */
  repairStructs(): StructPatch {
    const p = rebuildPatch(this.st, this.scen.cur, null);
    this.st.reapply(p);
    this.staleHistory();
    return p;
  }

  /** 名牌補丁過期的一步：表已經換了，名牌從頭重建、名字從換之前的沿用。之後其他步的補丁也跟著過期（結構 id 換了）。 */
  private rebuildStale(changed: { brick: Vec3; pre: number; post: number }[]) {
    this.st.reapply(rebuildPatch(this.st, this.scen.cur, changed));
    this.staleHistory();
  }

  private staleHistory() {
    for (const s of this.scen.undo) s.structPatch = null;
    for (const s of this.scen.redo) s.structPatch = null;
  }

  /** 全部還原（也是一步，可以復原）：資料換回原始，名牌換回載入時的樣子。 */
  reset(): StepResult {
    const { table, changes } = resetChanges(this.scen, this.pool);
    if (!changes.length) return { done: 0, stop: null, changed: false, version: this.scen.version, changes };
    const b = this.baseSnap!;
    const cur = this.snap();
    const own: [number, number, number][] = [];
    for (const [f, o] of cur.owner) {
      const n = b.owner.get(f) ?? -1;
      if (n !== o) own.push([f, o, n]);
    }
    for (const [f, n] of b.owner) if (!cur.owner.has(f)) own.push([f, -1, n]);
    const keep = new Set(b.infos.map((s) => s.id));
    const now = new Set(cur.infos.map((s) => s.id));
    const patch: StructPatch = {
      before: cur.infos.filter((s) => !keep.has(s.id)),
      after: b.infos.filter((s) => !now.has(s.id)),
      orderBefore: cur.order,
      orderAfter: b.order.slice(),
      keySeqBefore: this.st.keySeq,
      keySeqAfter: this.st.keySeq,
      own,
      bytes: own.length * 24,
    };
    return this.pending(table, changes, null, { op: { kind: 'reset' }, done: 1, stop: null }).finish(patch);
  }

  /** 目前內容的外框。 */
  content(): Box | null {
    return contentBox(this.scen.cur);
  }

  dispose() {
    disposeScenario(this.pool, this.scen);
  }
}
