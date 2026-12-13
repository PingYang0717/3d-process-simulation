// 前端轉接（plan v24 §3.10）：非同步查詢、事件、版本號、顯示視窗的座標轉換。主執行緒不做任何格數等級的迴圈。
// 前端看到的座標＝核心座標減掉顯示視窗的起點（§3.1）；網格的頂點是核心座標，畫面把整組掛在「負的視窗起點」。
// 轉換只發生在這裡。
import type { ChunkMesh } from './mesh/greedy';
import type { PickHit } from './mesh/pick';
import type { SliceData } from './mesh/slice';
import type { FaceHandle } from './mesh/handles';
import type { ProbeResult } from './edit/probe';
import type { StructureChange } from './history/diff';
import type { ExportRequest, ExportResult } from './io/export';
import type { Block, Box, Comp, PushOp, Vec3 } from './types';
import {
  type LoadInfo,
  type LoadSource,
  type MaterialName,
  type MeshesEvent,
  type OwnerEvent,
  type PreviewReply,
  type ProgressInfo,
  type StateEvent,
  type StepReply,
  type StructCheckEvent,
  type StructsEvent,
  type SummaryEvent,
  isEvent,
  isProgress,
  transferables,
} from './worker/protocol';
import { type Port, webPort } from './worker/transport';

export type { PickHit, SliceData, FaceHandle, ProbeResult, StructureChange, StepReply, PreviewReply, LoadInfo, MeshesEvent, StateEvent, SummaryEvent, StructsEvent };

/** state 事件（前端座標）：origin＝視窗起點（核心座標）；shift＝起點這次移動了多少（前端座標要加上它，畫面才不會跳）。 */
export interface ClientState extends StateEvent {
  origin: Vec3;
  size: { X: number; Y: number; Z: number };
  shift: Vec3;
}

type Listener<T> = (e: T) => void;
interface Events {
  state: ClientState;
  structs: StructsEvent;
  meshes: MeshesEvent;
  summary: SummaryEvent;
  structCheck: StructCheckEvent;
}

export interface CallOptions {
  version?: number;
  transfer?: Transferable[];
  onProgress?: (p: ProgressInfo) => void;
}

export class VoxelClient {
  private seq = 0;
  private waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void; onProgress?: (p: ProgressInfo) => void }>();
  private listeners: { [K in keyof Events]: Set<Listener<Events[K]>> } = { state: new Set(), structs: new Set(), meshes: new Set(), summary: new Set(), structCheck: new Set() };
  /** 視窗起點（核心座標）。 */
  origin: Vec3 = [0, 0, 0];
  state: ClientState | null = null;
  /** 結構（核心座標），清單順序。 */
  private comps = new Map<string, Comp>();
  private order: string[] = [];
  version = 0;
  ready: Promise<{ shared: boolean; helpers: number }>;
  private latest = new Map<string, { busy: boolean; next: { payload: unknown; resolve: (v: unknown) => void; reject: (e: unknown) => void }[] }>();
  private previewSeq = 0;
  /**
   * 每個圖層目前在畫面上的網格塊（和畫面共用同一份陣列，不多佔記憶體）。
   * 晚訂閱 meshes 的人（3D 畫布是延後載入的，常常在網格都送完之後才掛上；或畫布重新掛上）一訂閱就先拿到一份完整的現況，
   * 不必等下一次改動。
   */
  private meshNow: Record<MeshesEvent['layer'], { chunks: Map<number, ChunkMesh>; final: boolean; version: number }> = {
    main: { chunks: new Map(), final: false, version: 0 },
    selection: { chunks: new Map(), final: false, version: 0 },
    preview: { chunks: new Map(), final: false, version: 0 },
  };

  constructor(
    private port: Port,
    init?: { shared?: boolean; helpers?: number },
  ) {
    let ok: (v: { shared: boolean; helpers: number }) => void;
    this.ready = new Promise((r) => (ok = r));
    port.onMessage((m) => {
      const msg = m as { ready?: { shared: boolean; helpers: number } };
      if (msg?.ready) return ok(msg.ready);
      this.onMessage(m);
    });
    if (init) port.post({ init });
  }

  /** 瀏覽器：起一個擁有者 Worker（它再起幫手）。 */
  static browser(init: { shared?: boolean; helpers?: number } = {}) {
    const w = new Worker(new URL('./worker/owner.worker.ts', import.meta.url), { type: 'module', name: 'owner' });
    return new VoxelClient(webPort(w), init);
  }

  private onMessage(m: unknown) {
    if (isEvent(m)) return this.onEvent(m);
    if (isProgress(m)) return this.waiting.get(m.id)?.onProgress?.(m.progress);
    const r = m as { id: number; ok: boolean; result?: unknown; error?: string };
    const w = this.waiting.get(r.id);
    if (!w) return;
    this.waiting.delete(r.id);
    if (r.ok) w.resolve(r.result);
    else w.reject(new Error(r.error));
  }

  private onEvent(e: OwnerEvent) {
    if (e.event === 'state') {
      const old = this.origin;
      this.origin = [e.view.x0, e.view.y0, e.view.z0];
      this.version = e.version;
      const shift: Vec3 = [old[0] - this.origin[0], old[1] - this.origin[1], old[2] - this.origin[2]];
      const st: ClientState = { ...e, origin: this.origin, size: { X: e.view.x1 - e.view.x0 + 1, Y: e.view.y1 - e.view.y0 + 1, Z: e.view.z1 - e.view.z0 + 1 }, shift };
      this.state = st;
      this.fire('state', st);
      // 起點變了：結構的座標跟著換，整份重送
      if ((shift[0] || shift[1] || shift[2]) && this.comps.size) this.fire('structs', { event: 'structs', version: this.version, full: true, removed: [], upserted: this.structs(), order: this.order.slice() });
      return;
    }
    if (e.event === 'structs') {
      if (e.full) this.comps.clear();
      for (const k of e.removed) this.comps.delete(k);
      for (const c of e.upserted) this.comps.set(c.key, c);
      this.order = e.order;
      this.fire('structs', { ...e, upserted: e.upserted.map((c) => this.compOut(c)) });
      return;
    }
    if (e.event === 'structCheck') {
      this.fire('structCheck', e);
      return;
    }
    if (e.event === 'summary') {
      this.fire('summary', { ...e, diffBox: this.boxOut(e.diffBox) });
      return;
    }
    const now = this.meshNow[e.layer];
    for (const k of e.removed) now.chunks.delete(k);
    for (const ch of e.chunks) {
      if (ch.quads) now.chunks.set(ch.key, ch);
      else now.chunks.delete(ch.key);
    }
    now.final = e.final;
    now.version = e.version;
    this.fire('meshes', e);
  }

  private fire<K extends keyof Events>(k: K, e: Events[K]) {
    for (const f of this.listeners[k]) f(e);
  }

  on<K extends keyof Events>(k: K, fn: Listener<Events[K]>): () => void {
    this.listeners[k].add(fn);
    if (k === 'meshes') {
      // 補送現況：每個圖層一個事件（沒有東西、也還沒送過 final 的圖層不送）
      for (const layer of ['main', 'selection', 'preview'] as const) {
        const now = this.meshNow[layer];
        if (!now.chunks.size && !now.final) continue;
        (fn as Listener<MeshesEvent>)({ event: 'meshes', version: now.version, layer, chunks: [...now.chunks.values()], removed: [], final: now.final });
      }
    }
    return () => this.listeners[k].delete(fn);
  }

  /** 送一個請求。 */
  call<T = unknown>(type: string, payload: unknown = null, o: CallOptions = {}): Promise<T> & { id: number } {
    const id = ++this.seq;
    const p = new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject, onProgress: o.onProgress });
    }) as Promise<T> & { id: number };
    p.id = id;
    this.port.post({ id, type, version: o.version, payload }, o.transfer ?? []);
    return p;
  }

  cancelCall(id: number) {
    this.port.post({ cancel: id });
  }

  /** 同一種查詢同時只送一個；送出去還沒回來時再來的只保留最新的（等著的都拿最新的結果）。 */
  private latestCall<T>(slotKey: string, type: string, payload: unknown): Promise<T> {
    let l = this.latest.get(slotKey);
    if (!l) this.latest.set(slotKey, (l = { busy: false, next: [] }));
    const slot = l;
    return new Promise<T>((resolve, reject) => {
      slot.next.push({ payload, resolve: resolve as (v: unknown) => void, reject });
      const go = () => {
        if (slot.busy || !slot.next.length) return;
        const batch = slot.next;
        slot.next = [];
        slot.busy = true;
        this.call(type, batch[batch.length - 1].payload).then(
          (r) => {
            slot.busy = false;
            batch.forEach((b) => b.resolve(r));
            go();
          },
          (e) => {
            slot.busy = false;
            batch.forEach((b) => b.reject(e));
            go();
          },
        );
      };
      go();
    });
  }

  // ---------------------------------------------------------------- 座標

  toCore = (p: Vec3): Vec3 => [p[0] + this.origin[0], p[1] + this.origin[1], p[2] + this.origin[2]];
  toFront = (p: Vec3): Vec3 => [p[0] - this.origin[0], p[1] - this.origin[1], p[2] - this.origin[2]];
  boxOut = (b: Box | null): Box | null =>
    b && { x0: b.x0 - this.origin[0], y0: b.y0 - this.origin[1], z0: b.z0 - this.origin[2], x1: b.x1 - this.origin[0], y1: b.y1 - this.origin[1], z1: b.z1 - this.origin[2] };
  compOut = (c: Comp): Comp => ({ ...c, bbox: this.boxOut(c.bbox)!, seed: this.toFront(c.seed) });
  private blockOut = (b: Block | null): Block | null => (b?.at ? { ...b, at: this.toFront(b.at) } : b);

  /** 結構清單（前端座標）。 */
  structs(): Comp[] {
    return this.order.map((k) => this.compOut(this.comps.get(k)!)).filter(Boolean);
  }

  // ---------------------------------------------------------------- 請求

  load(src: LoadSource, materials: MaterialName[], onProgress?: (p: ProgressInfo) => void): Promise<LoadInfo> {
    const transfer = 'file' in src ? [src.file] : 'data' in src ? [src.data.buffer as ArrayBuffer] : [];
    return this.call<LoadInfo>('load', { src, materials }, { transfer, onProgress });
  }

  inspect(file: ArrayBuffer) {
    return this.call('inspect', { file }, { transfer: [file] });
  }

  setView(v: { book: 'base' | 'cur'; hidden: Iterable<number>; selection: string[] }) {
    void this.call('setView', { book: v.book, hidden: [...v.hidden], selection: v.selection });
  }

  async pick(ray: { origin: Vec3; dir: Vec3 }, max = 8): Promise<PickHit[]> {
    const hits = await this.latestCall<PickHit[]>('pick', 'pick', { origin: this.toCore(ray.origin), dir: ray.dir, max });
    return hits.map((h) => ({ ...h, cell: this.toFront(h.cell) }));
  }

  async slice(q: { book: 'base' | 'cur'; axis: 0 | 1 | 2; at: number; preview?: boolean }): Promise<SliceData> {
    const at = q.at + this.origin[q.axis];
    const s = await this.latestCall<SliceData>(`slice${q.axis}`, 'slice', { ...q, at });
    return { ...s, at: s.at - this.origin[s.axis], box: this.boxOut(s.box)! };
  }

  async handles(key: string, anchor: Vec3): Promise<FaceHandle[]> {
    const hs = await this.call<FaceHandle[]>('handles', { key, anchor: this.toCore(anchor) });
    return hs.map((h) => ({ ...h, pos: this.toFront(h.pos) }));
  }

  structAt(p: Vec3): Promise<string | null> {
    return this.call('structAt', { p: this.toCore(p) });
  }

  probe(q: { keys: string[]; kind: 'push' | 'translate'; dir?: Vec3 }): Promise<ProbeResult> {
    return this.call('probe', q);
  }

  /** 正在飛的 previewTo（abortTo 用）。 */
  private pvFly: number | null = null;
  preview = {
    start: (q: { keys: string[]; kind: 'push' | 'translate'; dir: Vec3 }) => this.call('previewStart', q),
    to: (n: number): Promise<PreviewReply> => {
      const p = this.call<PreviewReply>('previewTo', { n, seq: ++this.previewSeq });
      this.pvFly = p.id;
      return p
        .then((r) => ({ ...r, stop: this.blockOut(r.stop), box: this.boxOut(r.box) }))
        .finally(() => {
          if (this.pvFly === p.id) this.pvFly = null;
        });
    },
    /**
     * 取消正在算的 previewTo（plan v26 W1）：擁有者在讓出點停下，工作階段退回上一個做完的格數、仍然有效。
     * 被取消的那一個回 cancelled。
     */
    abortTo: () => {
      if (this.pvFly !== null) this.cancelCall(this.pvFly);
    },
    cancel: () => void this.call('previewCancel'),
  };

  private stepOut = (r: StepReply): StepReply => ({ ...r, stop: this.blockOut(r.stop), box: this.boxOut(r.box) });

  /** 正在算的那一步（取消用）。 */
  private applying = 0;
  async apply(op: PushOp | { fromPreview: true }, onProgress?: (p: ProgressInfo) => void): Promise<StepReply> {
    const p = this.call<StepReply>('apply', op, { onProgress });
    this.applying = p.id;
    try {
      return this.stepOut(await p);
    } finally {
      if (this.applying === p.id) this.applying = 0;
    }
  }
  /** 取消正在算的那一步（規劃階段；提交之後就不能取消了）。 */
  cancelApply() {
    if (this.applying) this.cancelCall(this.applying);
  }
  /** 材質改名（結構名稱的前綴跟著換）。 */
  rename(id: number, name: string) {
    return this.call('rename', { id, name });
  }
  async material(keys: string[], m: number): Promise<StepReply> {
    return this.stepOut(await this.call<StepReply>('material', { keys, m }));
  }
  async undo() {
    return this.stepOut(await this.call<StepReply>('undo'));
  }
  async redo() {
    return this.stepOut(await this.call<StepReply>('redo'));
  }
  async reset() {
    return this.stepOut(await this.call<StepReply>('reset'));
  }

  async changes(): Promise<StructureChange[]> {
    const cs = await this.call<StructureChange[]>('changes');
    return cs.map((c) => ({ ...c, cur: c.cur && this.compOut(c.cur), orig: c.orig && this.compOut(c.orig) }));
  }

  /** 匯出（擁有者逐層讀磚，回一串片段；這裡接成 Blob，不在主執行緒組大陣列）。 */
  async export(req: ExportRequest & { book?: 'base' | 'cur' }): Promise<{ blob: Blob; dims: Vec3; bytes: number }> {
    const r = await this.call<ExportResult>('export', req);
    return { blob: new Blob(r.parts as BlobPart[], { type: 'application/octet-stream' }), dims: r.dims, bytes: r.bytes };
  }

  metrics() {
    return this.call<Record<string, unknown>>('metrics');
  }

  /** 等網格都送完（對照與基準用）。 */
  idle() {
    return this.call('idle');
  }

  dispose() {
    for (const w of this.waiting.values()) w.reject(new Error('disposed'));
    this.waiting.clear();
    this.port.close?.();
  }
}

export { transferables };
