// 幫手池（plan v24 §3.9）：WorkerPool（瀏覽器 Worker 或 Node 的 worker_threads）、InlinePool（同一條執行緒直接呼叫，對照用）。
// 工作排在一個依優先順序的佇列裡；輸入在「輪到它、有幫手空著」的時候才準備（prep），所以拿到的永遠是最新提交的資料，
// 而且被取代的工作（同一個網格塊又排了新的）不必做。共用模式派工時 hold、結束時 unhold（資料池的等待區）。
import type { Pool } from '../store/pool';
import { type HelperReply } from './helper';
import { type JobInput, type JobKind, type JobOutput, runJob } from './jobs';
import { transferables } from './protocol';
import type { Port } from './transport';

export interface Prepared<K extends JobKind> {
  input: JobInput[K];
  transfer?: Transferable[];
}

export interface HelperPool {
  readonly size: number;
  /** 共用模式：幫手直接讀資料片。 */
  readonly shared: boolean;
  /** prep 回 null＝不用做了（resolve null）。 */
  run<K extends JobKind>(kind: K, prep: () => Prepared<K> | null, priority: number, tag?: unknown): Promise<JobOutput[K] | null>;
  /** 拿掉還沒開始、符合條件的工作（resolve null）。 */
  cancel(pred: (tag: unknown, priority: number) => boolean): void;
  /** 還沒做完的工作數。 */
  pending(): number;
  stats: { jobs: number; ms: Record<string, number> };
  dispose(): void;
}

interface Queued {
  seq: number;
  kind: JobKind;
  prep: () => Prepared<JobKind> | null;
  priority: number;
  tag: unknown;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}

abstract class BasePool implements HelperPool {
  abstract readonly size: number;
  abstract readonly shared: boolean;
  protected queue: Queued[] = [];
  protected seq = 0;
  protected running = 0;
  stats = { jobs: 0, ms: {} as Record<string, number> };

  run<K extends JobKind>(kind: K, prep: () => Prepared<K> | null, priority: number, tag?: unknown): Promise<JobOutput[K] | null> {
    return new Promise((resolve, reject) => {
      const q: Queued = { seq: ++this.seq, kind, prep: prep as Queued['prep'], priority, tag, resolve: resolve as Queued['resolve'], reject };
      // 依優先順序插入（同優先順序先來先做）
      let i = this.queue.length;
      while (i > 0 && this.queue[i - 1].priority < priority) i--;
      this.queue.splice(i, 0, q);
      this.pump();
    });
  }

  cancel(pred: (tag: unknown, priority: number) => boolean) {
    const keep: Queued[] = [];
    for (const q of this.queue) {
      if (pred(q.tag, q.priority)) q.resolve(null);
      else keep.push(q);
    }
    this.queue = keep;
  }

  pending() {
    return this.queue.length + this.running;
  }

  protected abstract pump(): void;
  abstract dispose(): void;

  protected note(kind: string, ms: number) {
    this.stats.jobs++;
    this.stats.ms[kind] = (this.stats.ms[kind] ?? 0) + ms;
  }
}

/**
 * 每個幫手同時最多交幾個工作（plan v26 W2）：擁有者忙著做名牌更新時十幾 ms 才讓出一次，
 * 幫手做完一個要等擁有者派下一個；先多交幾個，幫手做完直接接著做。輸入照舊在派工時才準備（結果不變）；
 * 代價是後來的高優先工作最多排在幾個已交出的工作後面。Node 量測可用環境變數 VOXEL_HELPER_DEPTH 改。
 */
const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
export const HELPER_DEPTH = { n: Number(env.VOXEL_HELPER_DEPTH ?? 8) };

/**
 * 同一輪事件迴圈裡準備輸入（prep）的時間上限（ms）：先領數量大的時候 pump 會一口氣準備很多個工作，
 * 這段時間擁有者收不到查詢。累計超過上限就停，剩下的下一輪再派（ms 設 0＝不限，對照用；環境變數 VOXEL_PUMP_MS）。
 */
export const PUMP_BUDGET = { ms: Number(env.VOXEL_PUMP_MS ?? 8) };

/** 真的幫手（Worker）。 */
export class WorkerPool extends BasePool {
  readonly size: number;
  readonly shared: boolean;
  /** 每個幫手手上的工作數。 */
  private load: number[] = [];
  private inflight = new Map<number, { q: Queued; helper: number; t0: number }>();
  /** 這一輪事件迴圈已花在 prep 的時間；到下一輪（延後的 pump）才歸零。 */
  private spent = 0;
  private later: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private ports: Port[],
    private slots: Pool | null,
  ) {
    super();
    this.size = ports.length;
    this.shared = !!slots?.shared;
    ports.forEach((p, i) => {
      this.load.push(0);
      p.onMessage((m) => this.reply(i, m as HelperReply));
    });
    if (this.shared && slots) {
      const all = slots.slabs().map((b, i) => [i, b] as [number, ArrayBufferLike]);
      for (const p of ports) p.post({ slabs: all });
      slots.onNewSlab((i, b) => {
        for (const p of ports) p.post({ slabs: [[i, b]] });
      });
    }
  }

  protected pump() {
    for (;;) {
      if (!this.queue.length) return;
      // 這一輪的 prep 時間用完了：計時器已經排好，到下一輪歸零並續派
      if (PUMP_BUDGET.ms > 0 && this.spent >= PUMP_BUDGET.ms) return;
      // 手上工作最少的幫手；都滿了就等
      let h = 0;
      for (let i = 1; i < this.load.length; i++) if (this.load[i] < this.load[h]) h = i;
      if (this.load[h] >= HELPER_DEPTH.n) return;
      // 一輪的開頭（這一輪第一次要 prep 之前）排一個計時器，負責歸零與續派
      if (PUMP_BUDGET.ms > 0 && !this.later) {
        this.later = setTimeout(() => {
          this.later = null;
          this.spent = 0;
          if (this.queue.length) this.pump();
        }, 0);
      }
      const q = this.queue.shift()!;
      let prep: Prepared<JobKind> | null;
      const p0 = performance.now();
      try {
        prep = q.prep();
      } catch (e) {
        q.reject(e);
        continue;
      } finally {
        this.spent += performance.now() - p0;
      }
      if (!prep) {
        q.resolve(null);
        continue;
      }
      this.load[h]++;
      if (this.shared) this.slots!.hold(q.seq);
      this.inflight.set(q.seq, { q, helper: h, t0: performance.now() });
      this.running++;
      this.ports[h].post({ job: q.seq, kind: q.kind, input: prep.input }, prep.transfer ?? []);
    }
  }

  private reply(h: number, r: HelperReply) {
    const f = this.inflight.get(r.job);
    if (!f) return;
    this.inflight.delete(r.job);
    this.running--;
    this.load[h]--;
    if (this.shared) this.slots!.unhold(r.job);
    this.note(f.q.kind, performance.now() - f.t0);
    if (r.ok) f.q.resolve(r.output);
    else f.q.reject(new Error(r.error));
    this.pump();
  }

  dispose() {
    for (const p of this.ports) p.close?.();
    if (this.later) clearTimeout(this.later);
    this.later = null;
    this.cancel(() => true);
  }
}

/**
 * 同一條執行緒：一次做一個，每個工作之間讓出（和真的幫手一樣是非同步的）。
 * copy＝true 時照複製模式準備輸入（對照腳本比兩種模式）；否則直接讀資料池。
 */
export class InlinePool extends BasePool {
  readonly size = 1;
  readonly shared: boolean;
  private busy = false;

  constructor(private slots: Pool | null) {
    super();
    this.shared = !!slots;
  }

  protected pump() {
    if (this.busy) return;
    const q = this.queue.shift();
    if (!q) return;
    this.busy = true;
    this.running++;
    setTimeout(async () => {
      try {
        const prep = q.prep();
        if (!prep) q.resolve(null);
        else {
          const t0 = performance.now();
          // 複製模式要複製一份（和真的轉移一樣，擁有者之後不能再碰到同一份）
          const input = this.shared ? prep.input : structuredClone(prep.input, { transfer: transferables(prep.input) as Transferable[] });
          const out = await runJob(q.kind, input as never, this.shared ? this.slots : null);
          this.note(q.kind, performance.now() - t0);
          q.resolve(out);
        }
      } catch (e) {
        q.reject(e);
      }
      this.running--;
      this.busy = false;
      this.pump();
    }, 0);
  }

  dispose() {
    this.cancel(() => true);
  }
}

/** 幫手的數量：核心數減 2，最少 1、最多 4。 */
export const helperCount = (cores: number) => Math.max(1, Math.min(4, cores - 2));
