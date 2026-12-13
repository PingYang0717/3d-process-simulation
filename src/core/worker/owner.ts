// 擁有者（plan v24 §3.2、§3.9）：唯一的寫入者。寫入類請求嚴格依到達順序一次一個；規則每 8 毫秒讓出（一格做到一半也會，
// plan v25 工作包 5），讓出時處理取消與唯讀查詢（訊息處理函式只會在讓出時被叫到，所以唯讀查詢讀的一定是上一個已提交的版本）。
// 交易提交之後的名牌更新也分段讓出，但不可取消；「套用名牌 → 歷史 → 發布」不讓出。網格由規劃器決定、交給幫手池、用 meshes 事件推送。
import { testHooks } from '../testHooks';
import { Doc, type PendingCommit, type StepResult, isPending } from '../doc';
import { type MoveOp, blockKey, runOp } from '../edit/engine';
import { probe } from '../edit/probe';
import { surfaceHandles } from '../mesh/handles';
import { pick } from '../mesh/pick';
import { slice } from '../mesh/slice';
import { type ExportRequest, exportTable } from '../io/export';
import { type Box, type PushOp, type Vec3, B, unionInto } from '../types';
import type { HelperPool } from './pool';
import {
  type LoadRequest,
  type Request,
  type StepReply,
  type ViewRequest,
} from './protocol';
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
      write: (r) => this.write(r),
      query: (type, p) => this.query(type, p),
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

  // ---------------------------------------------------------------- 寫入

  private async write(r: Request): Promise<unknown> {
    const p = r.payload as Record<string, unknown>;
    switch (r.type) {
      case 'load':
        return loadVolume(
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
          r.id,
          p as unknown as LoadRequest,
        );
      case 'apply':
        return this.apply(r.id, p as unknown as PushOp | { fromPreview: true });
      case 'undo':
      case 'redo': {
        this.preview.end();
        const t0 = performance.now();
        const s = r.type === 'undo' ? this.doc.undo() : this.doc.redo();
        if (!s) return this.stepReply(null, t0);
        this.afterStep(s.changes.map((c) => c.brick));
        return this.stepReply({ done: 1, stop: null, changed: true, version: this.doc.version, changes: s.changes }, t0);
      }
      case 'reset': {
        this.preview.end();
        const t0 = performance.now();
        const res = this.doc.reset();
        if (res.changed) this.afterStep(res.changes.map((c) => c.brick));
        return this.stepReply(res, t0);
      }
      case 'material': {
        this.preview.end();
        const t0 = performance.now();
        const q = p as { keys: string[]; m: number };
        const res = this.doc.material(q.keys, q.m);
        if (res.changed) this.afterStep(res.changes.map((c) => c.brick));
        return this.stepReply(res, t0);
      }
      case 'previewStart':
        return this.preview.start(p as { keys: string[]; kind: 'push' | 'translate'; dir: Vec3 });
      case 'previewTo':
        return this.preview.to(r.id, p as { n: number; seq: number });
      case 'previewCancel':
        this.preview.end();
        return null;
      case 'rename': {
        const q = p as { id: number; name: string };
        const old = this.names.get(q.id) ?? `材質 ${q.id}`;
        this.names.set(q.id, q.name);
        this.doc.st.rename(q.id, old, q.name);
        // 原始的結構（「改了哪些」用）也跟著換
        for (const s of this.doc.baseSnap?.infos ?? []) if (s.comp.mat === q.id && s.comp.label.startsWith(old)) s.comp = { ...s.comp, label: q.name + s.comp.label.slice(old.length) };
        this.publish.publishStructs(false);
        return null;
      }
    }
    throw new Error(`未知的請求 ${r.type}`);
  }

  private stepReply(res: StepResult | null, t0: number): StepReply {
    const m = this.doc.metrics;
    let box: Box | null = null;
    for (const c of res?.changes ?? []) {
      const [bx, by, bz] = c.brick;
      const b = { x0: bx * B, y0: by * B, z0: bz * B, x1: bx * B + 15, y1: by * B + 15, z1: bz * B + 15 };
      box = box ? { x0: Math.min(box.x0, b.x0), y0: Math.min(box.y0, b.y0), z0: Math.min(box.z0, b.z0), x1: Math.max(box.x1, b.x1), y1: Math.max(box.y1, b.y1), z1: Math.max(box.z1, b.z1) } : b;
    }
    return {
      version: this.doc.version,
      changed: !!res?.changed,
      done: res?.done ?? 0,
      stop: res?.stop ?? null,
      box,
      ms: { total: performance.now() - t0, rules: m.rulesMs, commit: m.commitMs, struct: m.structMs, history: m.historyMs },
    };
  }

  private async apply(id: number, op: PushOp | { fromPreview: true }): Promise<StepReply> {
    const t0 = performance.now();
    let res: StepResult;
    if ('fromPreview' in op) {
      const s = this.preview.session;
      if (!s || !s.valid) throw new Error('stale');
      res = await this.finishCommit(id, s.beginCommit());
      // 預覽的網格留到 main 圖層重建完才拿掉（不會先閃回舊的）
      this.preview.session = null;
      this.meshes.lingerPreview();
      if (!res.changed) this.preview.end();
    } else if (op.kind === 'material') {
      this.preview.end();
      res = this.doc.material(op.keys, op.m);
    } else {
      this.preview.end();
      const mop: MoveOp = { kind: op.kind, keys: op.keys, dir: op.dir, n: op.n };
      const { ov, tags, ids } = this.doc.overlay(op.keys);
      const alive = tags.map(() => true);
      const g = runOp(ov, mop, tags, alive);
      let r = g.next();
      while (!r.done) {
        this.queue.progress(id, r.value.phase, r.value.done, r.value.total, true);
        await this.queue.yieldPoint(id);
        r = g.next();
      }
      this.doc.metrics.rulesMs = performance.now() - t0;
      res = await this.finishCommit(id, this.doc.beginCommit(ov, mop, r.value.done, blockKey(this.doc.st, ov, r.value.stop), ids));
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
  private async finishCommit(id: number, pc: PendingCommit | StepResult): Promise<StepResult> {
    if (!isPending(pc)) return pc;
    this.meshes.beginEarly(pc);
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

  // ---------------------------------------------------------------- 唯讀查詢

  private async query(type: string, p: Record<string, unknown>): Promise<unknown> {
    const doc = this.doc;
    switch (type) {
      case 'setView':
        this.setView(p as unknown as ViewRequest);
        return null;
      case 'pick': {
        const book = this.view.book;
        const t = book === 'base' ? doc.base : doc.cur;
        let st: Parameters<typeof pick>[2] = doc.st;
        if (book === 'base' && doc.baseSnap) {
          const snap = doc.baseSnap;
          const byId = new Map(snap.infos.map((s) => [s.id, s]));
          st = { byId, structAt: (tt, x, y, z) => doc.st.structAt(tt, x, y, z, snap.owner) };
        }
        if (!this.publish.structsReady) return [];
        return pick(doc.pool, t, st, this.view.hidden, { origin: p.origin as Vec3, dir: p.dir as Vec3 }, (p.max as number) ?? 8);
      }
      case 'slice': {
        const q = p as { axis: 0 | 1 | 2; at: number; book?: 'base' | 'cur'; preview?: boolean };
        const table = q.book === 'base' ? doc.base : doc.cur;
        const ov = q.preview && this.preview.session?.valid ? this.preview.session.overlay : null;
        return slice({ pool: doc.pool, table, base: doc.base, st: doc.st, ov }, q.axis, q.at, this.publish.viewBox, this.publish.structsReady && q.book !== 'base' ? this.selIds : new Set());
      }
      case 'handles': {
        const id = doc.st.idOfKey(p.key as string);
        return id < 0 ? [] : surfaceHandles(doc.st, doc.cur, id, p.anchor as Vec3);
      }
      case 'probe':
        return probe(doc, p as never);
      case 'inspect': {
        const file = p.file as ArrayBuffer;
        return this.pool.run('inspect', () => ({ input: { file }, transfer: [file] }), 100);
      }
      case 'export': {
        // 唯讀：讀目前的磚表（或原始）；片段 transfer 回去
        const q = p as unknown as ExportRequest & { book?: 'base' | 'cur' };
        const [X, Y, Z] = this.dims;
        const box: Box = { x0: 0, y0: 0, z0: 0, x1: X - 1, y1: Y - 1, z1: Z - 1 };
        const c = q.book === 'base' ? null : doc.content();
        if (c) unionInto(box, c);
        return exportTable(doc.pool, q.book === 'base' ? doc.base : doc.cur, box, q);
      }
      case 'metrics':
        return { step: doc.metrics, owner: { ...ownerStats }, pool: this.pool.stats, used: doc.pool.used(), bytes: doc.pool.bytes(), pending: this.pool.pending() };
      case 'dump': {
        // 對照用：目前內容的外框與格子、結構清單
        const box = doc.content();
        const data = box ? (await import('../store/table')).readBox(doc.pool, doc.cur, box) : new Uint8Array(0);
        return { version: doc.version, box, data, comps: doc.st.list() };
      }
      case 'idle':
        // 對照用：等網格都送完
        while (this.pool.pending() || this.queue.working || this.meshes.flushQueued) await new Promise((r) => setTimeout(r, 1));
        return { version: doc.version };
    }
    throw new Error(`未知的查詢 ${type}`);
  }
}
