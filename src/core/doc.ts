// 一份正在編輯的模型（plan v24 §3.3、§3.9）：資料池、情境（原始／目前／歷史）、名牌。擁有者 Worker 裡一份；對照腳本直接用。
// 不是全域單例：之後多個情境並排就是多一個 Doc。
import { buildTable } from './store/build';
import { Pool } from './store/pool';
import { type BrickTable, contentBox } from './store/table';
import { type BrickChange, Txn } from './store/txn';
import { type Scenario, type Step, disposeScenario, newScenario, pushStep, redo, resetChanges, stepBytes, undo } from './history/history';
import { type SInfo, type StructPatch, Structures } from './struct/graph';
import { updateStats, updateStructures } from './struct/update';
import { type MoveOp, blockKey, runOp, runSync, tagSelection } from './edit/engine';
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

  /** 提交暫存層：交易 → 名牌 → 歷史（這一段不讓出、不可取消；丟出例外時交易 abort）。 */
  commit(ov: Overlay, op: MoveOp, done: number, stop: Block | null, ids: number[]): StepResult {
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
    return this.finish(table, changes, move, { op, done, stop });
  }

  private finish(table: BrickTable, changes: BrickChange[], move: { ids: Set<number>; shift: Vec3 } | null, note: StepNote, patch?: StructPatch): StepResult {
    try {
      let t0 = performance.now();
      const p = patch ?? updateStructures(this.st, this.scen.cur, table, changes, move);
      if (patch) this.st.reapply(patch);
      const m = this.metrics;
      m.structMs = performance.now() - t0;
      m.changedCells = updateStats.changedCells;
      m.frags = updateStats.frags;
      m.bricks = changes.length;
      t0 = performance.now();
      const bytes = stepBytes(changes, p.bytes);
      pushStep(this.scen, this.pool, table, { changes, structPatch: p, bytes, note });
      m.historyMs = performance.now() - t0;
      m.undoBytes = bytes;
    } catch (e) {
      for (const c of changes) this.pool.release(c.after);
      throw e;
    }
    return { done: note.done, stop: note.stop, changed: true, version: this.scen.version, changes };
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
    return this.finish(table, changes, null, note);
  }

  undo(): Step<StructPatch> | null {
    const s = undo(this.scen, this.pool);
    if (s?.structPatch) this.st.revert(s.structPatch);
    return s;
  }

  redo(): Step<StructPatch> | null {
    const s = redo(this.scen, this.pool);
    if (s?.structPatch) this.st.reapply(s.structPatch);
    return s;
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
    return this.finish(table, changes, null, { op: { kind: 'reset' }, done: 1, stop: null }, patch);
  }

  /** 目前內容的外框。 */
  content(): Box | null {
    return contentBox(this.scen.cur);
  }

  dispose() {
    disposeScenario(this.pool, this.scen);
  }
}
