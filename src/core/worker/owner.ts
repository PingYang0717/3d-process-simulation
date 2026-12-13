// 擁有者（plan v24 §3.2、§3.9）：唯一的寫入者。寫入類請求嚴格依到達順序一次一個；規則每 8 毫秒讓出（一格做到一半也會，
// plan v25 工作包 5），讓出時處理取消與唯讀查詢（訊息處理函式只會在讓出時被叫到，所以唯讀查詢讀的一定是上一個已提交的版本）。
// 交易提交之後的名牌更新也分段讓出，但不可取消；「套用名牌 → 歷史 → 發布」不讓出。網格由規劃器決定、交給幫手池、用 meshes 事件推送。
import { demoComplexVolume, demoVolume } from '../demo';
import { testHooks } from '../testHooks';
import { Doc, type PendingCommit, type StepResult, isPending } from '../doc';
import { type MoveOp, blockKey, runOp } from '../edit/engine';
import { probe } from '../edit/probe';
import { surfaceHandles } from '../mesh/handles';
import { pick } from '../mesh/pick';
import { MeshPlanner, PRIORITY, chunkSizeFor } from '../mesh/planner';
import { slice } from '../mesh/slice';
import { type ExportRequest, exportTable } from '../io/export';
import { assemble, type BuildBatch } from '../store/build';
import type { BrickChange } from '../store/txn';
import { unpackLabels } from '../struct/local';
import { type Box, type PushOp, type Vec3, B, BS, unionInto } from '../types';
import type { HelperPool } from './pool';
import {
  type Cancel,
  type LoadInfo,
  type LoadRequest,
  type MaterialName,
  type OwnerEvent,
  type Request,
  type Response,
  type StepReply,
  type ViewRequest,
  WRITES,
  isCancel,
  transferables,
} from './protocol';
import { type Port, tick } from './transport';
import { ownerStats } from './stats';
import { Meshes } from './meshes';
import { Preview } from './preview';
import { Publish } from './publish';
import { Verifier } from './verifier';

class Cancelled extends Error {
  constructor() {
    super('cancelled');
  }
}

/** 一個 labelBricks 工作幾塊磚。 */
const LABEL_BATCH = 128;
/** 一步換掉的磚有這麼多塊還沒有磚內分群時，交給幫手（plan v25 工作包 6.2）。 */
const LABEL_HELPERS_MIN = 512;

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

  // 排程
  private writes: Request[] = [];
  private busy = false;
  private current: Request | null = null;
  private cancelled = new Set<number>();
  private deferred: Request[] = [];
  readonly verifier: Verifier;
  private readonly meshes: Meshes;
  private readonly publish: Publish;
  private readonly preview: Preview;

  constructor(
    private port: Port,
    opts: OwnerOptions,
  ) {
    this.doc = new Doc((id) => this.names.get(id) ?? `材質 ${id}`, opts.shared);
    this.pool = opts.makePool(this.doc.pool.shared ? this.doc.pool : null);
    this.meshes = new Meshes({
      doc: this.doc,
      pool: this.pool,
      emit: (e) => this.emit(e),
      view: () => this.view,
      selIds: () => this.selIds,
      structsReady: () => this.publish.structsReady,
      hasSession: () => !!this.preview.session,
    });
    this.publish = new Publish({ doc: this.doc, pool: this.pool, emit: (e) => this.emit(e), dims: () => this.dims, chunkSize: () => this.meshes.planner.n });
    this.preview = new Preview({
      doc: this.doc,
      yieldPoint: (id) => this.yieldPoint(id),
      meshes: this.meshes,
    });
    this.verifier = new Verifier({
      doc: this.doc,
      pool: this.pool,
      emit: (e) => this.emit(e),
      structsReady: () => this.publish.structsReady,
      interrupted: () => this.busy || this.writes.length > 0 || !!this.preview.session,
      repaired: () => {
        this.resolveSelection();
        this.meshes.rebuildAll('selection', null);
        this.publish.publishStructs(true);
        this.publish.emitState();
      },
    });
    port.onMessage((m) => this.onMessage(m));
  }

  // ---------------------------------------------------------------- 訊息與排程

  private onMessage(m: unknown) {
    if (isCancel(m)) return this.cancel((m as Cancel).cancel);
    const r = m as Request;
    if (typeof r?.id !== 'number' || typeof r.type !== 'string') return;
    if (WRITES.has(r.type)) {
      if (r.type === 'previewTo') {
        // 新的 previewTo 到了：排著的舊請求取消，正在算的也取消
        this.writes = this.writes.filter((w) => {
          if (w.type !== 'previewTo') return true;
          this.reply({ id: w.id, ok: false, error: 'cancelled' });
          return false;
        });
        if (this.current?.type === 'previewTo') this.cancelled.add(this.current.id);
      }
      this.writes.push(r);
      void this.pump();
    } else if (this.current?.type === 'previewTo' && r.type === 'slice' && (r.payload as { preview?: boolean })?.preview) this.deferred.push(r);
    // 主圖層提早排的期間改顯示設定：等名牌更新完再做（避免主圖層一半新表、一半舊表）
    else if (this.meshes.earlyPending && r.type === 'setView') this.deferred.push(r);
    else void this.read(r);
  }

  private cancel(id: number) {
    const i = this.writes.findIndex((w) => w.id === id);
    if (i >= 0) {
      this.writes.splice(i, 1);
      this.reply({ id, ok: false, error: 'cancelled' });
    } else if (this.current?.id === id) this.cancelled.add(id);
  }

  private async pump() {
    if (this.busy) return;
    this.busy = true;
    while (this.writes.length) {
      const r = this.writes.shift()!;
      this.current = r;
      try {
        if (r.version !== undefined && r.version !== this.doc.version) throw new Error('stale');
        const result = await this.write(r);
        this.reply({ id: r.id, ok: true, result });
      } catch (e) {
        this.reply({ id: r.id, ok: false, error: e instanceof Cancelled ? 'cancelled' : String((e as Error)?.message ?? e) });
        if (!(e instanceof Cancelled) && !(String(e).includes('stale'))) console.error(e);
      }
      this.current = null;
      this.cancelled.delete(r.id);
      this.verifier.noteOp(r.type, r.payload, this.preview.pvOp);
      const d = this.deferred;
      this.deferred = [];
      for (const q of d) void this.read(q);
    }
    this.busy = false;
    this.verifier.arm();
  }

  /** 讓出一次；被取消就丟出 Cancelled。 */
  private async yieldPoint(id: number) {
    await tick();
    if (this.cancelled.has(id)) throw new Cancelled();
  }

  private reply(r: Response) {
    this.port.post(r, r.ok ? transferables(r.result) : []);
  }

  private emit(e: OwnerEvent) {
    this.port.post(e, e.event === 'meshes' ? transferables(e.chunks) : []);
  }

  private progress(id: number, phase: string, done: number, total: number, cancellable: boolean) {
    this.port.post({ id, progress: { phase, done, total, cancellable } });
  }

  // ---------------------------------------------------------------- 寫入

  private async write(r: Request): Promise<unknown> {
    const p = r.payload as Record<string, unknown>;
    switch (r.type) {
      case 'load':
        return this.load(r.id, p as unknown as LoadRequest);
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

  private async load(id: number, q: LoadRequest): Promise<LoadInfo> {
    this.preview.end();
    const ms: Record<string, number> = {};
    let t0 = performance.now();
    this.names = new Map((q.materials as MaterialName[]).map((m) => [m.id, m.name]));
    let data: Uint8Array;
    let dims: Vec3;
    let info: unknown;
    const src = q.src;
    this.file = null;
    this.progress(id, 'decode', 0, 1, false);
    if ('demo' in src) {
      const v = src.demo === 2 ? demoComplexVolume(src.scale ?? 1) : demoVolume(src.scale ?? 1);
      data = v.data;
      dims = [v.X, v.Y, v.Z];
    } else if ('file' in src) {
      this.file = src.file.slice(0);
      const file = src.file;
      const out = await this.pool.run('decode', () => ({ input: { file, name: src.name, options: src.options }, transfer: [file] }), 100);
      if (!out) throw new Error('解碼被取消');
      data = out.data;
      dims = out.dims;
      info = { info: out.info, valueMap: out.valueMap };
    } else {
      data = src.data;
      dims = src.dims;
    }
    ms.decode = performance.now() - t0;
    t0 = performance.now();
    // 分批建磚（每批幾層磚，讓每個幫手至少分到兩批）
    const [X, Y, Z] = dims;
    const sz = Math.ceil(Z / B);
    const per = Math.max(1, Math.ceil(sz / (this.pool.size * 2)));
    const jobs: Promise<BuildBatch | null>[] = [];
    let doneBatches = 0;
    const total = Math.ceil(sz / per);
    for (let bz = 0; bz < sz; bz += per) {
      const nbz = Math.min(per, sz - bz);
      const z0 = bz * B;
      const z1 = Math.min(Z, (bz + nbz) * B);
      jobs.push(
        this.pool
          .run(
            'buildBricks',
            () => {
              const part = data.slice(z0 * X * Y, z1 * X * Y);
              return { input: { data: part, dims: [X, Y, z1 - z0] as Vec3, bz0: bz, nbz }, transfer: [part.buffer] };
            },
            100,
          )
          .then((b) => {
            this.progress(id, 'build', ++doneBatches, total, false);
            return b;
          }),
      );
    }
    const batches = (await Promise.all(jobs)) as BuildBatch[];
    const t = assemble(this.doc.pool, dims, batches);
    this.doc.loadTable(t);
    ms.build = performance.now() - t0;
    this.dims = dims;
    this.publish.voxelsReady = true;
    this.publish.structsReady = false;
    this.verifier.verifiedVersion = -1;
    this.publish.clearPublished();
    this.view.selection = [];
    this.selIds.clear();
    this.meshes.reset(new MeshPlanner(chunkSizeFor(X * Y * Z)));
    this.publish.updateViewBox(true);
    this.publish.emitState();
    // 網格：全量（離 target 近的先）
    this.meshes.rebuildAll('main', q.target ?? null);
    this.meshes.rebuildAll('selection', null);
    // 磚內名牌：分批交給幫手
    t0 = performance.now();
    const slots = [...new Set(Array.from(t.cells).filter((c) => c >= 0))];
    await this.labelSlots(slots, PRIORITY.full - 1, (done) => this.progress(id, 'labels', done, slots.length, false));
    ms.labels = performance.now() - t0;
    t0 = performance.now();
    this.doc.st.build(t);
    this.doc.markBase();
    ms.structs = performance.now() - t0;
    this.publish.structsReady = true;
    this.publish.publishStructs(true);
    this.publish.emitState();
    this.publish.emitSummary();
    return { version: this.doc.version, dims, info, ms };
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
        this.progress(id, r.value.phase, r.value.done, r.value.total, true);
        await this.yieldPoint(id);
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
   * 磚內分群分批交給幫手（每批 LABEL_BATCH 塊；複製模式傳 bytes，共用模式傳槽位），結果放回名牌快取。
   * 載入與每一步共用（plan v25 工作包 6.2）。
   */
  private async labelSlots(slots: number[], priority: number, onBatch?: (done: number) => void) {
    const jobs: Promise<void>[] = [];
    let labeled = 0;
    for (let k = 0; k < slots.length; k += LABEL_BATCH) {
      const part = slots.slice(k, k + LABEL_BATCH);
      jobs.push(
        this.pool
          .run(
            'labelBricks',
            () => {
              if (this.pool.shared) return { input: { slots: Int32Array.from(part) } };
              const bytes = new Uint8Array(part.length * BS);
              part.forEach((s, i) => bytes.set(this.doc.pool.data(s), i * BS));
              return { input: { bytes }, transfer: [bytes.buffer] };
            },
            priority,
          )
          .then((out) => {
            out!.forEach((pl, i) => this.doc.st.putLabels(part[i], unpackLabels(pl)));
            labeled += part.length;
            onBatch?.(labeled);
          }),
      );
    }
    await Promise.all(jobs);
  }

  /** 一步換掉的磚還沒有磚內分群的：512 塊以上交給幫手（等待期間是讓出），少於 512 塊留給名牌更新階段 1 同步做。 */
  private async labelChanged(changes: BrickChange[]) {
    const st = this.doc.st;
    const slots = [...new Set(changes.map((c) => c.after).filter((a) => a >= 0 && !st.hasLabels(a)))];
    if (slots.length < LABEL_HELPERS_MIN) return;
    await this.labelSlots(slots, PRIORITY.preview + 10);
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
      await this.labelChanged(pc.changes);
      const g = pc.structs();
      let r = g.next();
      let phases = 0;
      while (!r.done) {
        this.progress(id, r.value.phase, r.value.done, r.value.total, false);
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

  private async read(r: Request) {
    try {
      if (r.version !== undefined && r.version !== this.doc.version) throw new Error('stale');
      const result = await this.query(r.type, r.payload as Record<string, unknown>);
      this.reply({ id: r.id, ok: true, result });
    } catch (e) {
      this.reply({ id: r.id, ok: false, error: String((e as Error)?.message ?? e) });
    }
  }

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
        while (this.pool.pending() || this.busy || this.meshes.flushQueued) await new Promise((r) => setTimeout(r, 1));
        return { version: doc.version };
    }
    throw new Error(`未知的查詢 ${type}`);
  }
}
