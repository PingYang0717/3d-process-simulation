// 收訊息與排程（plan v24 §3.2、§3.9）：寫入類請求嚴格依到達順序一次一個；規則每 8 毫秒讓出（一格做到一半也會，
// plan v25 工作包 5），讓出時處理取消與唯讀查詢（訊息處理函式只會在讓出時被叫到，所以唯讀查詢讀的一定是上一個已提交的版本）。
// 交易提交之後的名牌更新也分段讓出，但不可取消；「套用名牌 → 歷史 → 發布」不讓出。
import { type Cancel, type OwnerEvent, type Request, type Response, WRITES, isCancel, transferables } from './protocol';
import { type Port, tick } from './transport';

export class Cancelled extends Error {
  constructor() {
    super('cancelled');
  }
}

/** 排程需要從擁有者拿到的東西（建構時傳入）。 */
export interface QueueDeps {
  /** 目前的版本號（請求帶的版本和它不同就回 stale）。 */
  version(): number;
  write(r: Request): Promise<unknown>;
  query(type: string, payload: Record<string, unknown>): Promise<unknown>;
  /** 主圖層提早排的期間改顯示設定：等名牌更新完再做（避免主圖層一半新表、一半舊表）。 */
  deferSetView(): boolean;
  /** 一個寫入做完了（不論成功、失敗或取消）。 */
  afterWrite(r: Request): void;
  /** 寫入佇列清空了。 */
  idle(): void;
}

export class Queue {
  private writes: Request[] = [];
  private busy = false;
  private current: Request | null = null;
  private cancelled = new Set<number>();
  private deferred: Request[] = [];

  constructor(
    private port: Port,
    private d: QueueDeps,
  ) {}

  /** 開始收訊息。 */
  listen() {
    this.port.onMessage((m) => this.onMessage(m));
  }

  /** 有寫入在做或排著。 */
  get active() {
    return this.busy || this.writes.length > 0;
  }

  /** 正在處理寫入。 */
  get working() {
    return this.busy;
  }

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
    else if (this.d.deferSetView() && r.type === 'setView') this.deferred.push(r);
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
        if (r.version !== undefined && r.version !== this.d.version()) throw new Error('stale');
        const result = await this.d.write(r);
        this.reply({ id: r.id, ok: true, result });
      } catch (e) {
        this.reply({ id: r.id, ok: false, error: e instanceof Cancelled ? 'cancelled' : String((e as Error)?.message ?? e) });
        if (!(e instanceof Cancelled) && !(String(e).includes('stale'))) console.error(e);
      }
      this.current = null;
      this.cancelled.delete(r.id);
      this.d.afterWrite(r);
      const d = this.deferred;
      this.deferred = [];
      for (const q of d) void this.read(q);
    }
    this.busy = false;
    this.d.idle();
  }

  private async read(r: Request) {
    try {
      if (r.version !== undefined && r.version !== this.d.version()) throw new Error('stale');
      const result = await this.d.query(r.type, r.payload as Record<string, unknown>);
      this.reply({ id: r.id, ok: true, result });
    } catch (e) {
      this.reply({ id: r.id, ok: false, error: String((e as Error)?.message ?? e) });
    }
  }

  /** 讓出一次；被取消就丟出 Cancelled。 */
  async yieldPoint(id: number) {
    await tick();
    if (this.cancelled.has(id)) throw new Cancelled();
  }

  reply(r: Response) {
    this.port.post(r, r.ok ? transferables(r.result) : []);
  }

  emit(e: OwnerEvent) {
    this.port.post(e, e.event === 'meshes' ? transferables(e.chunks) : []);
  }

  progress(id: number, phase: string, done: number, total: number, cancellable: boolean) {
    this.port.post({ id, progress: { phase, done, total, cancellable } });
  }
}
