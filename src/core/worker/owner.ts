// 擁有者（plan v24 §3.2、§3.9）：唯一的寫入者。寫入類請求嚴格依到達順序一次一個；規則每 8 毫秒讓出（一格做到一半也會，
// plan v25 工作包 5），讓出時處理取消與唯讀查詢（訊息處理函式只會在讓出時被叫到，所以唯讀查詢讀的一定是上一個已提交的版本）。
// 交易提交之後的名牌更新也分段讓出，但不可取消；「套用名牌 → 歷史 → 發布」不讓出。網格由規劃器決定、交給幫手池、用 meshes 事件推送。
import { testHooks } from '../testHooks';
import { Doc, type PendingCommit, type StepResult, isPending } from '../doc';
import { blockKey, runOp } from '../edit/engine';
import { moveOpOf, opOf } from '../edit/ops';
import { probe } from '../edit/probe';
import { surfaceHandles } from '../mesh/handles';
import { pick } from '../mesh/pick';
import { slice } from '../mesh/slice';
import { exportTable } from '../io/export';
import { type Box, type PushOp, type Vec3, unionInto } from '../types';
import type { HelperPool } from './pool';
import { type Handlers, type Request, type StepReply, type ViewRequest } from './protocol';
import { stepReply } from './reply';
import { type Port, tick } from './transport';
import { ownerStats } from './stats';
import { labelChanged, loadVolume } from './load';
import { Meshes } from './meshes';
import { Preview } from './preview';
import { Queue } from './queue';
import { Publish } from './publish';
import { Verifier } from './verifier';

export interface OwnerOptions {
  shared: boolean;
  makePool: (slots: Doc['pool'] | null) => HelperPool;
}

export class Owner {
  readonly doc: Doc;
  readonly pool: HelperPool;
  private names = new Map<number, string>();
  private dims: Vec3 = [0, 0, 0];
  /** 目前的顯示設定（selection＝key，每次用的時候換成 id）。 */
  private view = { book: 'cur' as 'base' | 'cur', hidden: new Uint8Array(256), selection: [] as string[] };
  private selIds = new Set<number>();
  /** 原始檔案（匯出用）。 */
  file: ArrayBuffer | null = null;

  private readonly queue: Queue;
  readonly verifier: Verifier;
  private readonly meshes: Meshes;
  private readonly publish: Publish;
  private readonly preview: Preview;

  constructor(
    port: Port,
    opts: OwnerOptions,
  ) {
    this.doc = new Doc((id) => this.names.get(id) ?? `材質 ${id}`, opts.shared);
    this.pool = opts.makePool(this.doc.pool.shared ? this.doc.pool : null);
    this.queue = new Queue(port, {
      version: () => this.doc.version,
      write: (r) => this.run(r, '請求'),
      query: (r) => this.run(r, '查詢'),
      deferSetView: () => this.meshes.earlyPending,
      afterWrite: (r) => this.verifier.noteOp(r.type, r.payload, this.preview.pvOp),
      idle: () => this.verifier.arm(),
    });
    this.meshes = new Meshes({
      doc: this.doc,
      pool: this.pool,
      emit: (e) => this.queue.emit(e),
      view: () => this.view,
      selIds: () => this.selIds,
      structsReady: () => this.publish.structsReady,
      hasSession: () => !!this.preview.session,
    });
    this.publish = new Publish({ doc: this.doc, pool: this.pool, emit: (e) => this.queue.emit(e), dims: () => this.dims, chunkSize: () => this.meshes.planner.n });
    this.preview = new Preview({
      doc: this.doc,
      yieldPoint: (id) => this.queue.yieldPoint(id),
      meshes: this.meshes,
    });
    this.verifier = new Verifier({
      doc: this.doc,
      pool: this.pool,
      emit: (e) => this.queue.emit(e),
      structsReady: () => this.publish.structsReady,
      interrupted: () => this.queue.active || !!this.preview.session,
      repaired: () => {
        this.resolveSelection();
        this.meshes.rebuildAll('selection', null);
        this.publish.publishStructs(true);
        this.publish.emitState();
      },
    });
    this.queue.listen();
  }

  // ---------------------------------------------------------------- 請求處理

  /** 每種請求一個處理函式（型別見 protocol.ts 的 Api；少寫一個或型別不符，編譯不過）。 */
  private readonly handlers: Handlers = {
    load: (q, id) =>
      loadVolume(
        {
          doc: this.doc,
          pool: this.pool,
          publish: this.publish,
          meshes: this.meshes,
          verifier: this.verifier,
          endPreview: () => this.preview.end(),
          progress: (...a) => this.queue.progress(...a),
          setNames: (m) => (this.names = m),
          setFile: (f) => (this.file = f),
          setDims: (d) => (this.dims = d),
          clearSelection: () => {
            this.view.selection = [];
            this.selIds.clear();
          },
        },
        id,
        q,
      ),
    apply: (op, id) => this.apply(id, op),
    undo: () => this.history('undo'),
    redo: () => this.history('redo'),
    reset: () => {
      this.preview.end();
      const t0 = performance.now();
      const res = this.doc.reset();
      if (res.changed) this.afterStep(res.changes.map((c) => c.brick));
      return this.stepReply(res, t0);
    },
    material: (q, id) => this.apply(id, { kind: 'material', keys: q.keys, m: q.m }),
    previewStart: (q) => this.preview.start(q),
    previewTo: (q, id) => this.preview.to(id, q),
    previewCancel: () => {
      this.preview.end();
      return null;
    },
    rename: (q) => {
      const old = this.names.get(q.id) ?? `材質 ${q.id}`;
      this.names.set(q.id, q.name);
      this.doc.st.rename(q.id, old, q.name);
      // 原始的結構（「改了哪些」用）也跟著換
      for (const s of this.doc.baseSnap?.infos ?? []) if (s.comp.mat === q.id && s.comp.label.startsWith(old)) s.comp = { ...s.comp, label: q.name + s.comp.label.slice(old.length) };
      this.publish.publishStructs(false);
      return null;
    },
    setView: (v) => {
      this.setView(v);
      return null;
    },
    pick: (p) => {
      const doc = this.doc;
      const book = this.view.book;
      const t = book === 'base' ? doc.base : doc.cur;
      let st: Parameters<typeof pick>[2] = doc.st;
      if (book === 'base' && doc.baseSnap) {
        const snap = doc.baseSnap;
        const byId = new Map(snap.infos.map((s) => [s.id, s]));
        st = { byId, structAt: (tt, x, y, z) => doc.st.structAt(tt, x, y, z, snap.owner) };
      }
      if (!this.publish.structsReady) return [];
      return pick(doc.pool, t, st, this.view.hidden, { origin: p.origin, dir: p.dir }, p.max ?? 8);
    },
    slice: (q) => {
      const doc = this.doc;
      const table = q.book === 'base' ? doc.base : doc.cur;
      const ov = q.preview && this.preview.session?.valid ? this.preview.session.overlay : null;
      return slice({ pool: doc.pool, table, base: doc.base, st: doc.st, ov }, q.axis, q.at, this.publish.viewBox, this.publish.structsReady && q.book !== 'base' ? this.selIds : new Set());
    },
    handles: (p) => {
      const id = this.doc.st.idOfKey(p.key);
      return id < 0 ? [] : surfaceHandles(this.doc.st, this.doc.cur, id, p.anchor);
    },
    probe: (q) => probe(this.doc, q),
    inspect: (p) => this.pool.run('inspect', () => ({ input: { file: p.file }, transfer: [p.file] }), 100),
    export: (q) => {
      // 唯讀：讀目前的磚表（或原始）；片段 transfer 回去
      const doc = this.doc;
      const [X, Y, Z] = this.dims;
      const box: Box = { x0: 0, y0: 0, z0: 0, x1: X - 1, y1: Y - 1, z1: Z - 1 };
      const c = q.book === 'base' ? null : doc.content();
      if (c) unionInto(box, c);
      return exportTable(doc.pool, q.book === 'base' ? doc.base : doc.cur, box, q);
    },
    metrics: () => {
      const doc = this.doc;
      return { step: doc.metrics, owner: { ...ownerStats }, pool: this.pool.stats, used: doc.pool.used(), bytes: doc.pool.bytes(), pending: this.pool.pending() };
    },
    dump: async () => {
      // 對照用：目前內容的外框與格子、結構清單
      const doc = this.doc;
      const box = doc.content();
      const data = box ? (await import('../store/table')).readBox(doc.pool, doc.cur, box) : new Uint8Array(0);
      return { version: doc.version, box, data, comps: doc.st.list() };
    },
    idle: async () => {
      // 對照用：等網格都送完
      while (this.pool.pending() || this.queue.working || this.meshes.flushQueued) await new Promise((r) => setTimeout(r, 1));
      return { version: this.doc.version };
    },
  };

  /** 佇列呼叫的入口：依請求名稱找處理函式。 */
  private run(r: Request, what: string): unknown {
    if (!Object.hasOwn(this.handlers, r.type)) throw new Error(`未知的${what} ${r.type}`);
    return (this.handlers[r.type] as (payload: unknown, id: number) => unknown)(r.payload, r.id);
  }

  private history(which: 'undo' | 'redo'): StepReply {
    this.preview.end();
    const t0 = performance.now();
    const s = which === 'undo' ? this.doc.undo() : this.doc.redo();
    if (!s) return this.stepReply(null, t0);
    this.afterStep(s.changes.map((c) => c.brick));
    return this.stepReply({ done: 1, stop: null, changed: true, version: this.doc.version, changes: s.changes }, t0);
  }

  private stepReply(res: StepResult | null, t0: number): StepReply {
    return stepReply(this.doc, res, t0);
  }

  private async apply(id: number, op: PushOp | { fromPreview: true }): Promise<StepReply> {
    const t0 = performance.now();
    let res: StepResult;
    if ('fromPreview' in op) {
      const s = this.preview.session;
      if (!s || !s.valid) throw new Error('stale');
      res = await this.finishCommit(id, s.beginCommit());
      // 預覽的網格留到 main 圖層重建完才拿掉（不會先閃回舊的）
      this.preview.committed();
      this.meshes.lingerPreview();
      if (!res.changed) this.preview.end();
    } else {
      this.preview.end();
      const mop = moveOpOf(op);
      const { ov, tags, ids } = this.doc.overlay(mop.keys);
      const alive = tags.map(() => true);
      const g = runOp(ov, mop, tags, alive);
      let r = g.next();
      while (!r.done) {
        this.queue.progress(id, r.value.phase, r.value.done, r.value.total, true);
        await this.queue.yieldPoint(id);
        r = g.next();
      }
      this.doc.metrics.rulesMs = performance.now() - t0;
      res = await this.finishCommit(id, this.doc.beginCommit(ov, mop, r.value.done, blockKey(this.doc.st, ov, r.value.stop), ids), !opOf(mop.kind).keepsShape);
    }
    const early = this.meshes.takeEarly();
    if (res.changed) this.afterStep(res.changes.map((c) => c.brick), early);
    // 主圖層已經提早送齊：留著的預覽網格現在就拿掉（不用等下一個 main final）
    this.meshes.settleLingering();
    return this.stepReply(res, t0);
  }

  /**
   * 交易已提交：名牌更新分段做（中途讓出，不檢查取消），最後 finish 一次套用（plan v25 工作包 5.3）。
   * 讓出期間進來的唯讀查詢讀上一個版本；寫入照舊排隊；出錯時 abort 放掉新磚表的槽位。
   */
  private async finishCommit(id: number, pc: PendingCommit | StepResult, early = true): Promise<StepResult> {
    if (!isPending(pc)) return pc;
    if (early) this.meshes.beginEarly(pc);
    try {
      // 交易提交之後先讓出一次（交易本身要幾十 ms）
      await tick();
      await labelChanged(this, pc.changes);
      const g = pc.structs();
      let r = g.next();
      let phases = 0;
      while (!r.done) {
        this.queue.progress(id, r.value.phase, r.value.done, r.value.total, false);
        if (++phases === testHooks.failStructsAt) {
          testHooks.failStructsAt = -1;
          throw new Error('test: structs failed');
        }
        await tick();
        r = g.next();
      }
      return pc.finish(r.value);
    } catch (e) {
      pc.abort();
      this.meshes.abortEarly();
      throw e;
    }
  }

  /** 一步之後（套用、復原、重做、還原）：名牌已經更新；發布 state／structs／summary，排重建網格。 */
  private afterStep(bricks: Vec3[], skipMain: Set<number> | null = null) {
    const chunks = this.meshes.stepMain(bricks, skipMain);
    // 選取：key 對應的 id 可能變了（合併、分裂）→ 新舊選取所佔的網格塊都重建
    const before = this.selIds;
    this.resolveSelection();
    const changedSel = before.size !== this.selIds.size || [...before].some((i) => !this.selIds.has(i));
    this.meshes.stepSelection(chunks, changedSel ? [...before, ...this.selIds] : null);
    this.publish.updateViewBox(false);
    this.publish.publishStructs(false);
    this.publish.emitState();
    this.publish.emitSummary();
  }

  // ---------------------------------------------------------------- 顯示設定

  private resolveSelection() {
    this.selIds = new Set(this.view.selection.map((k) => this.doc.st.idOfKey(k)).filter((i) => i >= 0));
    this.meshes.invalidateSelection();
  }

  private setView(v: ViewRequest) {
    const hidden = new Uint8Array(256);
    for (const m of v.hidden) hidden[m] = 1;
    const bookChanged = v.book !== this.view.book;
    const mats: number[] = [];
    for (let m = 0; m < 256; m++) if (hidden[m] !== this.view.hidden[m]) mats.push(m);
    const before = this.selIds;
    this.view = { book: v.book, hidden, selection: v.selection.slice() };
    this.resolveSelection();
    if (!this.publish.voxelsReady) return;
    this.meshes.viewChanged(bookChanged, mats, before);
  }

}
