// 擁有者（plan v24 §3.2、§3.9）：唯一的寫入者。寫入類請求嚴格依到達順序一次一個；規則每 8 毫秒讓出（一格做到一半也會，
// plan v25 工作包 5），讓出時處理取消與唯讀查詢（訊息處理函式只會在讓出時被叫到，所以唯讀查詢讀的一定是上一個已提交的版本）。
// 交易提交之後的名牌更新也分段讓出，但不可取消；「套用名牌 → 歷史 → 發布」不讓出。網格由規劃器決定、交給幫手池、用 meshes 事件推送。
import { demoComplexVolume, demoVolume } from '../demo';
import { Doc, type PendingCommit, type StepResult, isPending } from '../doc';
import { type MoveOp, blockKey, runOp, runSync } from '../edit/engine';
import { PreviewSession } from '../edit/session';
import { probe } from '../edit/probe';
import { diffSummarySteps, structureChanges } from '../history/diff';
import { type LayerId, candidateTiles, chunkCodes, chunkSkippable, chunkTableCells } from '../mesh/faces';
import { type ChunkMesh, chunkKey, chunkVec } from '../mesh/greedy';
import { surfaceHandles } from '../mesh/handles';
import { pick } from '../mesh/pick';
import { MeshPlanner, PRIORITY, chunkSizeFor } from '../mesh/planner';
import { slice } from '../mesh/slice';
import { type ExportRequest, exportTable } from '../io/export';
import { assemble, type BuildBatch } from '../store/build';
import type { BrickTable } from '../store/table';
import type { BrickChange } from '../store/txn';
import { unpackLabels } from '../struct/local';
import { STRUCT_VERIFY, verifySteps } from '../struct/verify';
import { type Box, type Comp, type PushOp, type Vec3, B, BS, sameBox, unionInto } from '../types';
import type { HelperPool } from './pool';
import {
  type Cancel,
  type LoadInfo,
  type LoadRequest,
  type MaterialName,
  type OwnerEvent,
  type PreviewReply,
  type Request,
  type Response,
  type StepReply,
  type ViewRequest,
  WRITES,
  isCancel,
  transferables,
} from './protocol';
import { type Port, tick } from './transport';

class Cancelled extends Error {
  constructor() {
    super('cancelled');
  }
}

/** 碰到的網格塊超過這麼多塊時，預覽不送網格、只回外框。 */
const PREVIEW_MAX_CHUNKS = 64;
/** 量測用（plan v26 W0）：擁有者實際開始算的 previewTo 次數、花在預覽規則上的時間（不含讓出）。'metrics' 查詢回傳。 */
export const ownerStats = { previewRuns: 0, previewMs: 0, verifyRuns: 0, verifyAborts: 0, verifyMs: 0 };
/** 一次 meshes 事件最多幾個網格塊。 */
const EVENT_CHUNKS = 32;
/** 一個 labelBricks 工作幾塊磚。 */
const LABEL_BATCH = 128;
/** 一步換掉的磚有這麼多塊還沒有磚內分群時，交給幫手（plan v25 工作包 6.2）。 */
const LABEL_HELPERS_MIN = 512;

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
/**
 * plan v26 W2：交易提交後，主圖層先用新磚表排網格（名牌還在背景算）；名牌算完、apply 回覆時不再重排這些網格塊。
 * 關掉時行為和之前相同。Node 對照可用環境變數 VOXEL_EARLY_MAIN=0 關掉。
 */
export const EARLY_MAIN = { on: env.VOXEL_EARLY_MAIN !== '0' };
/** 對照用：名牌更新跑到第幾個階段時丟例外（只丟一次；-1＝不丟）。Node 對照用環境變數 VOXEL_FAIL_STRUCTS_AT 設定。 */
const testHooks = { failStructsAt: Number(env.VOXEL_FAIL_STRUCTS_AT ?? -1) };

export interface OwnerOptions {
  shared: boolean;
  makePool: (slots: Doc['pool'] | null) => HelperPool;
}

export class Owner {
  readonly doc: Doc;
  readonly pool: HelperPool;
  private names = new Map<number, string>();
  private dims: Vec3 = [0, 0, 0];
  private voxelsReady = false;
  private structsReady = false;
  private viewBox: Box = { x0: 0, y0: 0, z0: 0, x1: 0, y1: 0, z1: 0 };
  private planner = new MeshPlanner(32);
  /** 目前的顯示設定（selection＝key，每次用的時候換成 id）。 */
  private view = { book: 'cur' as 'base' | 'cur', hidden: new Uint8Array(256), selection: [] as string[] };
  private selIds = new Set<number>();
  /** 選取圖層可能有面的網格塊（plan v25 工作包 2.1）：null＝要重算；selChunkVer＝算的時候的 doc.version。 */
  private selChunkKeys: Set<number> | null = null;
  private selChunkVer = -1;
  /** 每個圖層：網格塊 → 最新一次排的工作編號；已經送到前端的網格塊。 */
  private want: Record<LayerId, Map<number, number>> = { main: new Map(), selection: new Map(), preview: new Map() };
  private present: Record<LayerId, Set<number>> = { main: new Set(), selection: new Set(), preview: new Set() };
  private outbox: Record<LayerId, { chunks: ChunkMesh[]; removed: number[] }> = { main: { chunks: [], removed: [] }, selection: { chunks: [], removed: [] }, preview: { chunks: [], removed: [] } };
  private flushQueued = false;
  private needFinal: Record<LayerId, boolean> = { main: false, selection: false, preview: false };
  private meshSeq = 0;
  /** 已經用 structs 事件送出去的結構（key → Comp）：下一次只送差異。 */
  private published = new Map<string, Comp>();
  private session: PreviewSession | null = null;
  private previewSeq = 0;
  /** 預覽提交了，預覽的網格等 main 重建完再拿掉。 */
  private lingering = false;
  /** 原始檔案（匯出用）。 */
  file: ArrayBuffer | null = null;

  // 排程
  private writes: Request[] = [];
  private busy = false;
  private current: Request | null = null;
  private cancelled = new Set<number>();
  private deferred: Request[] = [];
  /** 名牌更新期間主圖層讀的新磚表、已經提早排的網格塊（plan v26 W2）。 */
  private early: { table: BrickTable; keys: Set<number> } | null = null;
  /** 名牌對答案（plan v26 W3）：閒置計時器、驗過的版本、是否正在驗、最近一步的操作（不一致時印出來）。 */
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private verifiedVersion = -1;
  private verifying = false;
  private lastOp = '';
  private pvOp: { keys: string[]; kind: string; dir: Vec3; n: number } | null = null;

  constructor(
    private port: Port,
    opts: OwnerOptions,
  ) {
    this.doc = new Doc((id) => this.names.get(id) ?? `材質 ${id}`, opts.shared);
    this.pool = opts.makePool(this.doc.pool.shared ? this.doc.pool : null);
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
    else if (this.early && r.type === 'setView') this.deferred.push(r);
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
      if (r.type !== 'previewTo') this.lastOp = r.type === 'apply' ? this.opText(r.payload) : r.type;
      const d = this.deferred;
      this.deferred = [];
      for (const q of d) void this.read(q);
    }
    this.busy = false;
    this.armVerify();
  }

  private opText(p: unknown): string {
    if ((p as { fromPreview?: boolean })?.fromPreview) return `apply 拖拉 ${JSON.stringify(this.pvOp)}`;
    return `apply ${JSON.stringify(p)}`;
  }

  // ---------------------------------------------------------------- 名牌對答案（plan v26 W3）

  /** 最後一個寫入完成後重設：連續閒置 STRUCT_VERIFY.idleMs 才開始。 */
  private armVerify() {
    if (!STRUCT_VERIFY.on) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.maybeVerify();
    }, STRUCT_VERIFY.idleMs);
  }

  private interrupted() {
    return this.busy || this.writes.length > 0 || !!this.session;
  }

  /** 自動修正（原計畫 5.4）：名牌換成從頭重建的、名字沿用；重新發布結構清單、重建選取圖層，再對一次答案。 */
  private repairStructs(v: number, detail: string) {
    this.doc.repairStructs();
    const again = runSync(verifySteps(this.doc, Infinity));
    this.resolveSelection();
    this.rebuildAll('selection', null);
    this.publishStructs(true);
    this.emitState();
    if (!again.ok) console.error(`名牌自動修正後仍不一致：版本 ${v}；${again.detail}`);
    this.emit({ event: 'structCheck', version: v, ok: again.ok, detail: again.ok ? `已自動修正（${detail}）` : `自動修正後仍不一致：${again.detail}` });
  }

  private async maybeVerify() {
    if (!this.structsReady || this.verifying || this.verifiedVersion === this.doc.version) return;
    // 還沒閒下來（有寫入、預覽工作階段、幫手還有工作）：再等一輪
    if (this.interrupted() || this.pool.pending()) return this.armVerify();
    const v = this.doc.version;
    const t0 = performance.now();
    this.verifying = true;
    ownerStats.verifyRuns++;
    try {
      const g = verifySteps(this.doc);
      for (;;) {
        // 有寫入或 previewStart 進來：放棄，下次閒置再驗（寫入結束時會重設計時器）
        if (this.interrupted() || this.doc.version !== v) {
          ownerStats.verifyAborts++;
          return;
        }
        const r = g.next();
        if (r.done) {
          this.verifiedVersion = v;
          if (!r.value.ok) console.error(`名牌對答案不一致：版本 ${v}；${r.value.detail}；最近一步 ${this.lastOp || '（載入）'}`);
          this.emit({ event: 'structCheck', version: v, ok: r.value.ok, detail: r.value.detail });
          if (!r.value.ok && STRUCT_VERIFY.repair) this.repairStructs(v, r.value.detail);
          return;
        }
        await tick();
      }
    } finally {
      this.verifying = false;
      ownerStats.verifyMs += performance.now() - t0;
    }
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
        this.endPreview();
        const t0 = performance.now();
        const s = r.type === 'undo' ? this.doc.undo() : this.doc.redo();
        if (!s) return this.stepReply(null, t0);
        this.afterStep(s.changes.map((c) => c.brick));
        return this.stepReply({ done: 1, stop: null, changed: true, version: this.doc.version, changes: s.changes }, t0);
      }
      case 'reset': {
        this.endPreview();
        const t0 = performance.now();
        const res = this.doc.reset();
        if (res.changed) this.afterStep(res.changes.map((c) => c.brick));
        return this.stepReply(res, t0);
      }
      case 'material': {
        this.endPreview();
        const t0 = performance.now();
        const q = p as { keys: string[]; m: number };
        const res = this.doc.material(q.keys, q.m);
        if (res.changed) this.afterStep(res.changes.map((c) => c.brick));
        return this.stepReply(res, t0);
      }
      case 'previewStart': {
        this.endPreview();
        const q = p as { keys: string[]; kind: 'push' | 'translate'; dir: Vec3 };
        this.session = new PreviewSession(this.doc, q);
        this.pvOp = { keys: q.keys, kind: q.kind, dir: q.dir, n: 0 };
        return { version: this.doc.version };
      }
      case 'previewTo':
        return this.previewTo(r.id, p as { n: number; seq: number });
      case 'previewCancel':
        this.endPreview();
        return null;
      case 'rename': {
        const q = p as { id: number; name: string };
        const old = this.names.get(q.id) ?? `材質 ${q.id}`;
        this.names.set(q.id, q.name);
        this.doc.st.rename(q.id, old, q.name);
        // 原始的結構（「改了哪些」用）也跟著換
        for (const s of this.doc.baseSnap?.infos ?? []) if (s.comp.mat === q.id && s.comp.label.startsWith(old)) s.comp = { ...s.comp, label: q.name + s.comp.label.slice(old.length) };
        this.publishStructs(false);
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
    this.endPreview();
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
    this.voxelsReady = true;
    this.structsReady = false;
    this.verifiedVersion = -1;
    this.published.clear();
    this.planner = new MeshPlanner(chunkSizeFor(X * Y * Z));
    this.view.selection = [];
    this.selIds.clear();
    this.selChunkKeys = null;
    this.updateViewBox(true);
    this.emitState();
    // 網格：全量（離 target 近的先）
    this.rebuildAll('main', q.target ?? null);
    this.rebuildAll('selection', null);
    // 磚內名牌：分批交給幫手
    t0 = performance.now();
    const slots = [...new Set(Array.from(t.cells).filter((c) => c >= 0))];
    await this.labelSlots(slots, PRIORITY.full - 1, (done) => this.progress(id, 'labels', done, slots.length, false));
    ms.labels = performance.now() - t0;
    t0 = performance.now();
    this.doc.st.build(t);
    this.doc.markBase();
    ms.structs = performance.now() - t0;
    this.structsReady = true;
    this.publishStructs(true);
    this.emitState();
    this.emitSummary();
    return { version: this.doc.version, dims, info, ms };
  }

  private async apply(id: number, op: PushOp | { fromPreview: true }): Promise<StepReply> {
    const t0 = performance.now();
    let res: StepResult;
    if ('fromPreview' in op) {
      const s = this.session;
      if (!s || !s.valid) throw new Error('stale');
      res = await this.finishCommit(id, s.beginCommit());
      // 預覽的網格留到 main 圖層重建完才拿掉（不會先閃回舊的）
      this.session = null;
      this.lingering = true;
      if (!res.changed) this.endPreview();
    } else if (op.kind === 'material') {
      this.endPreview();
      res = this.doc.material(op.keys, op.m);
    } else {
      this.endPreview();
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
    const early = this.early;
    this.early = null;
    if (res.changed) this.afterStep(res.changes.map((c) => c.brick), early?.keys ?? null);
    // 主圖層已經提早送齊：留著的預覽網格現在就拿掉（不用等下一個 main final）
    if (this.lingering && !this.session && !this.want.main.size) {
      this.lingering = false;
      for (const k of [...this.present.preview, ...this.want.preview.keys()]) this.dropChunk('preview', k);
    }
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
    if (this.view.book === 'cur' && EARLY_MAIN.on && pc.changes.length) {
      // 主圖層的網格不看名牌：現在就用新磚表排；選取圖層會看名牌，碰到的網格塊先拿掉，回覆時再排
      const chunks = this.planner.afterStep(pc.changes.map((c) => ({ brick: c.brick, before: 0, after: 0 })));
      const keys = new Set(chunks.map(([x, y, z]) => chunkKey(x, y, z)));
      this.early = { table: pc.table, keys };
      this.scheduleChunks('main', chunks, PRIORITY.step);
      for (const k of keys) this.dropChunk('selection', k);
    }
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
      if (this.early) {
        // 主圖層回到提交前：提早排的網格塊用舊磚表重排；選取圖層也重排
        const ks = [...this.early.keys].map(chunkVec);
        this.early = null;
        this.scheduleChunks('main', ks, PRIORITY.step);
        this.scheduleChunks('selection', ks, PRIORITY.step);
      }
      throw e;
    }
  }

  private async previewTo(id: number, q: { n: number; seq: number }): Promise<PreviewReply> {
    const s = this.session;
    if (!s || !s.valid) throw new Error('stale');
    ownerStats.previewRuns++;
    if (this.pvOp) this.pvOp.n = q.n;
    const g = s.to(q.n);
    let t = performance.now();
    let r = g.next();
    ownerStats.previewMs += performance.now() - t;
    try {
      while (!r.done) {
        await this.yieldPoint(id);
        t = performance.now();
        r = g.next();
        ownerStats.previewMs += performance.now() - t;
      }
    } catch (e) {
      s.abort();
      throw e;
    }
    const box = s.overlay.changedBox();
    const bricks = s.overlay.touchedBricks();
    const chunks = this.planner.afterStep(bricks.map((b) => ({ brick: b, before: 0, after: 0 })));
    const meshed = chunks.length <= PREVIEW_MAX_CHUNKS;
    this.previewSeq++;
    const keep = new Set<number>();
    if (meshed) {
      // 預覽的暫存層會繼續變：顯示碼現在就讀好（之後的工作只做合併）
      const n = this.planner.n;
      for (const [cx, cy, cz] of chunks) {
        const key = chunkKey(cx, cy, cz);
        keep.add(key);
        const codes = chunkCodes('preview', { pool: this.doc.pool, table: this.doc.cur, st: this.doc.st, ov: s.overlay }, this.viewSpec(), n, cx, cy, cz);
        const tiles = candidateTiles(this.doc.cur, n, cx, cy, cz, s.overlay);
        this.schedule('preview', key, PRIORITY.preview, () => ({ input: { n, key, origin: [cx * n, cy * n, cz * n] as Vec3, tiles, codes }, transfer: [codes.buffer, tiles.buffer] }));
      }
    }
    for (const k of [...this.present.preview, ...this.want.preview.keys()]) if (!keep.has(k)) this.dropChunk('preview', k);
    return { seq: q.seq, done: r.value.done, stop: r.value.stop, box, meshed };
  }

  private endPreview() {
    this.lingering = false;
    if (!this.session && !this.present.preview.size && !this.want.preview.size) return;
    this.session = null;
    for (const k of [...this.present.preview, ...this.want.preview.keys()]) this.dropChunk('preview', k);
  }

  /** 一步之後（套用、復原、重做、還原）：名牌已經更新；發布 state／structs／summary，排重建網格。 */
  private afterStep(bricks: Vec3[], skipMain: Set<number> | null = null) {
    const changes = bricks.map((b) => ({ brick: b, before: 0, after: 0 }));
    const chunks = this.planner.afterStep(changes);
    if (this.view.book === 'cur') this.scheduleChunks('main', skipMain ? chunks.filter(([x, y, z]) => !skipMain.has(chunkKey(x, y, z))) : chunks, PRIORITY.step);
    // 選取：key 對應的 id 可能變了（合併、分裂）→ 新舊選取所佔的網格塊都重建
    const before = this.selIds;
    this.resolveSelection();
    const changedSel = before.size !== this.selIds.size || [...before].some((i) => !this.selIds.has(i));
    const sel = changedSel ? this.planner.selection(this.doc.st, [...before, ...this.selIds]) : [];
    // before 的結構可能已經不在 st 裡：用它們上一版占的網格塊（present）補上
    if (changedSel) for (const k of this.present.selection) sel.push(chunkVec(k));
    this.scheduleChunks('selection', dedupe([...chunks, ...sel]), PRIORITY.step);
    this.updateViewBox(false);
    this.publishStructs(false);
    this.emitState();
    this.emitSummary();
  }

  // ---------------------------------------------------------------- 發布

  private emitState() {
    this.emit({
      event: 'state',
      version: this.doc.version,
      voxelsReady: this.voxelsReady,
      structsReady: this.structsReady,
      view: this.viewBox,
      dims: this.dims,
      chunkSize: this.planner.n,
      shared: this.pool.shared,
      helpers: this.pool.size,
    });
  }

  private publishStructs(full: boolean) {
    const list = this.doc.st.list();
    const now = new Map(list.map((c) => [c.key, c]));
    const removed: string[] = [];
    const upserted: Comp[] = [];
    for (const k of this.published.keys()) if (!now.has(k)) removed.push(k);
    for (const [k, c] of now) if (full || this.published.get(k) !== c) upserted.push(c);
    this.published = now;
    this.emit({ event: 'structs', version: this.doc.version, full, removed, upserted, order: list.map((c) => c.key) });
  }

  /**
   * 摘要（各材質格數、和原始不同的格數與外框、可否復原重做）。和原始逐格比要幾十 ms：分段算、中途讓出，
   * 算完才送（plan v25 工作包 5：讓出期間的查詢在 100 ms 內回覆）。算的途中又有新的一步／復原，舊的放棄、由新的送。
   */
  private summarySeq = 0;
  private emitSummary() {
    void this.summaryLater(++this.summarySeq);
  }
  private async summaryLater(seq: number) {
    const doc = this.doc;
    const cur = doc.cur;
    const counts = new Float64Array(256);
    for (const c of this.published.values()) counts[c.mat] += c.count;
    const version = doc.version;
    const undoable = doc.scen.undo.length;
    const redoable = doc.scen.redo.length;
    const g = diffSummarySteps(doc);
    let t = performance.now();
    let r = g.next();
    while (!r.done) {
      if (performance.now() - t > 8) {
        await tick();
        if (seq !== this.summarySeq || doc.cur !== cur) return;
        t = performance.now();
      }
      r = g.next();
    }
    this.emit({ event: 'summary', version, counts, diffCount: r.value.count, diffBox: r.value.box, undoable, redoable });
  }

  /** 顯示視窗＝原始模型四周各加 24 格，聯集目前內容的外框各加 8 格。 */
  private updateViewBox(force: boolean) {
    const [X, Y, Z] = this.dims;
    const v: Box = { x0: -24, y0: -24, z0: -24, x1: X - 1 + 24, y1: Y - 1 + 24, z1: Z - 1 + 24 };
    const c = this.doc.content();
    if (c) {
      v.x0 = Math.min(v.x0, c.x0 - 8);
      v.y0 = Math.min(v.y0, c.y0 - 8);
      v.z0 = Math.min(v.z0, c.z0 - 8);
      v.x1 = Math.max(v.x1, c.x1 + 8);
      v.y1 = Math.max(v.y1, c.y1 + 8);
      v.z1 = Math.max(v.z1, c.z1 + 8);
    }
    if (force || !sameBox(v, this.viewBox)) this.viewBox = v;
  }

  // ---------------------------------------------------------------- 網格

  private viewSpec() {
    return { hidden: this.view.hidden, selection: this.selIds };
  }

  private table(layer: LayerId): BrickTable {
    if (layer === 'main' && this.view.book === 'base') return this.doc.base;
    if (layer === 'main' && this.early) return this.early.table;
    return this.doc.cur;
  }

  private resolveSelection() {
    this.selIds = new Set(this.view.selection.map((k) => this.doc.st.idOfKey(k)).filter((i) => i >= 0));
    this.selChunkKeys = null;
  }

  /** 選到的結構佔的磚所在的網格塊，加上貼邊的鄰居（版本號變了就重算）。 */
  private selKeys(): Set<number> {
    if (!this.selChunkKeys || this.selChunkVer !== this.doc.version) {
      this.selChunkKeys = this.planner.selectionKeys(this.doc.st, this.selIds);
      this.selChunkVer = this.doc.version;
    }
    return this.selChunkKeys;
  }

  /** 整個圖層重建：有內容的網格塊全部排；前端有、這次沒有的拿掉。 */
  private rebuildAll(layer: LayerId, target: Vec3 | null) {
    const t = this.table(layer);
    const list = layer === 'selection' ? (this.selIds.size ? this.planner.selection(this.doc.st, this.selIds) : []) : this.planner.full(t, target);
    const keep = new Set(list.map(([x, y, z]) => chunkKey(x, y, z)));
    for (const k of [...this.present[layer], ...this.want[layer].keys()]) if (!keep.has(k)) this.dropChunk(layer, k);
    this.scheduleChunks(layer, list, layer === 'main' ? PRIORITY.full : PRIORITY.selection);
  }

  private scheduleChunks(layer: LayerId, chunks: Vec3[], priority: number) {
    const n = this.planner.n;
    for (const [cx, cy, cz] of chunks) {
      const key = chunkKey(cx, cy, cz);
      this.schedule(layer, key, priority, () => this.prepChunk(layer, n, cx, cy, cz, key));
    }
  }

  /** 排一個網格塊（同一個網格塊之前排的工作作廢）。prep 回 null＝這個網格塊是空的。 */
  private schedule(layer: LayerId, key: number, priority: number, prep: () => { input: import('./jobs').MeshChunkInput; transfer?: Transferable[] } | null) {
    const seq = ++this.meshSeq;
    this.want[layer].set(key, seq);
    let empty = false;
    this.pool
      .run(
        'meshChunk',
        () => {
          if (this.want[layer].get(key) !== seq) return null;
          const p = prep();
          if (!p) empty = true;
          return p;
        },
        priority,
        { layer, key, seq },
      )
      .then(
        (m) => {
          if (this.want[layer].get(key) !== seq) return;
          if (!m && !empty) return;
          this.want[layer].delete(key);
          if (!m || m.quads === 0) this.dropChunk(layer, key);
          else {
            this.present[layer].add(key);
            this.outbox[layer].chunks.push(m);
            this.queueFlush(layer);
          }
        },
        (e) => console.error('meshChunk', e),
      );
  }

  private dropChunk(layer: LayerId, key: number) {
    this.want[layer].delete(key);
    // 已經算好、還在待送區的也拿掉：同一個事件裡同時有「新增 key」和「移除 key」時，前端先移除再新增，會留下這一塊
    const ob = this.outbox[layer];
    if (ob.chunks.length && ob.chunks.some((m) => m.key === key)) ob.chunks = ob.chunks.filter((m) => m.key !== key);
    if (this.present[layer].delete(key)) {
      this.outbox[layer].removed.push(key);
      this.queueFlush(layer);
    } else if (!this.want[layer].size) {
      // 最後一個是空的：也要送一個 final（前端知道這個圖層齊了）
      this.needFinal[layer] = true;
      this.queueFlush(layer);
    }
  }

  private queueFlush(layer: LayerId) {
    if (this.outbox[layer].chunks.length >= EVENT_CHUNKS) this.flush(layer);
    if (this.flushQueued) return;
    this.flushQueued = true;
    setTimeout(() => {
      this.flushQueued = false;
      for (const l of ['preview', 'main', 'selection'] as LayerId[]) this.flush(l);
    }, 0);
  }

  private flush(layer: LayerId) {
    const o = this.outbox[layer];
    const final = this.want[layer].size === 0;
    if (!o.chunks.length && !o.removed.length && !(final && this.needFinal[layer])) return;
    this.needFinal[layer] = false;
    this.outbox[layer] = { chunks: [], removed: [] };
    this.emit({ event: 'meshes', version: this.doc.version, layer, chunks: o.chunks, removed: o.removed, final });
    if (layer === 'main' && final && this.lingering && !this.session) {
      this.lingering = false;
      for (const k of [...this.present.preview, ...this.want.preview.keys()]) this.dropChunk('preview', k);
    }
  }

  /** 準備一個網格塊的輸入（輪到它時才做：讀的是最新提交的資料）。 */
  private prepChunk(layer: LayerId, n: number, cx: number, cy: number, cz: number, key: number) {
    const t = this.table(layer);
    if (layer === 'selection' && !this.selIds.size) return null;
    // 外擴 1 格裡沒有選到的格子：選取圖層一定是空的，不讀格子
    if (layer === 'selection' && !this.selKeys().has(key)) return null;
    if (layer !== 'preview' && chunkSkippable(t, n, cx, cy, cz)) {
      // 自己和鄰居都是同一種整塊：沒有面（selection 層也一樣）
      return null;
    }
    const origin: Vec3 = [cx * n, cy * n, cz * n];
    const tiles = candidateTiles(t, n, cx, cy, cz);
    if (layer === 'main' && this.pool.shared) {
      const table = chunkTableCells(t, n, cx, cy, cz);
      return { input: { n, key, origin, tiles, table, hidden: this.view.hidden.slice() }, transfer: [tiles.buffer, table.cells.buffer] };
    }
    const codes = chunkCodes(layer, { pool: this.doc.pool, table: t, st: this.doc.st }, this.viewSpec(), n, cx, cy, cz);
    return { input: { n, key, origin, tiles, codes }, transfer: [tiles.buffer, codes.buffer] };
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
    if (!this.voxelsReady) return;
    if (bookChanged) this.rebuildAll('main', null);
    else if (mats.length) {
      if (this.structsReady) this.scheduleChunks('main', this.planner.hiddenChanged(this.table('main'), this.doc.st, mats), PRIORITY.step);
      else this.rebuildAll('main', null);
    }
    const selChanged = before.size !== this.selIds.size || [...before].some((i) => !this.selIds.has(i));
    if (selChanged) {
      const chunks = this.planner.selection(this.doc.st, [...before, ...this.selIds]);
      const keep = new Set(this.selIds.size ? this.planner.selection(this.doc.st, this.selIds).map(([x, y, z]) => chunkKey(x, y, z)) : []);
      for (const k of [...this.present.selection]) if (!keep.has(k)) this.dropChunk('selection', k);
      this.scheduleChunks('selection', chunks.filter(([x, y, z]) => keep.has(chunkKey(x, y, z))), PRIORITY.selection);
    } else if (mats.length && this.selIds.size) this.rebuildAll('selection', null);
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
        if (!this.structsReady) return [];
        return pick(doc.pool, t, st, this.view.hidden, { origin: p.origin as Vec3, dir: p.dir as Vec3 }, (p.max as number) ?? 8);
      }
      case 'slice': {
        const q = p as { axis: 0 | 1 | 2; at: number; book?: 'base' | 'cur'; preview?: boolean };
        const table = q.book === 'base' ? doc.base : doc.cur;
        const ov = q.preview && this.session?.valid ? this.session.overlay : null;
        return slice({ pool: doc.pool, table, base: doc.base, st: doc.st, ov }, q.axis, q.at, this.viewBox, this.structsReady && q.book !== 'base' ? this.selIds : new Set());
      }
      case 'handles': {
        const id = doc.st.idOfKey(p.key as string);
        return id < 0 ? [] : surfaceHandles(doc.st, doc.cur, id, p.anchor as Vec3);
      }
      case 'structAt': {
        const [x, y, z] = p.p as Vec3;
        return this.structsReady ? doc.st.keyAt(doc.cur, x, y, z) : null;
      }
      case 'changes':
        return structureChanges(doc);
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
        while (this.pool.pending() || this.busy || this.flushQueued) await new Promise((r) => setTimeout(r, 1));
        return { version: doc.version };
    }
    throw new Error(`未知的查詢 ${type}`);
  }
}

const dedupe = (cs: Vec3[]) => {
  const seen = new Set<number>();
  return cs.filter(([x, y, z]) => {
    const k = chunkKey(x, y, z);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};
