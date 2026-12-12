// 資料池（plan v24 §3.3、〈指導〉第 4 節）：一般磚的內容放在 4 MB 一片的資料片裡（一片 1,024 個槽位）。
// 可用時配成 SharedArrayBuffer（共用模式：幫手直接讀槽位），否則 ArrayBuffer（複製模式）。
// 引用計數降到 0 才回收；共用模式下有工作在讀時，釋放的槽位先進等待區，等比它早開始的工作都結束才回收。
import { BS } from '../types';

export const SLAB_SLOTS = 1024;
export const SLAB_BYTES = SLAB_SLOTS * BS;

export class Pool {
  readonly shared: boolean;
  private bufs: ArrayBufferLike[] = [];
  private views: Uint8Array[] = [];
  private refs = new Int32Array(0);
  private free: number[] = [];
  private inUse = 0;
  private listeners: ((i: number, buf: ArrayBufferLike) => void)[] = [];
  /** 共用模式：正在跑的工作（編號）、到目前為止開始過的最大編號、等待區（槽位與釋放時的編號）。 */
  private active = new Set<number>();
  private lastHeld = 0;
  private pending: { slot: number; stamp: number }[] = [];

  constructor(shared = false) {
    this.shared = shared && typeof SharedArrayBuffer !== 'undefined';
  }

  private addSlab() {
    const i = this.bufs.length;
    const buf = this.shared ? new SharedArrayBuffer(SLAB_BYTES) : new ArrayBuffer(SLAB_BYTES);
    this.bufs.push(buf);
    this.views.push(new Uint8Array(buf));
    const refs = new Int32Array((i + 1) * SLAB_SLOTS);
    refs.set(this.refs);
    this.refs = refs;
    // 後面的先 push，pop 出來的是小號
    for (let s = (i + 1) * SLAB_SLOTS - 1; s >= i * SLAB_SLOTS; s--) this.free.push(s);
    for (const fn of this.listeners) fn(i, buf);
  }

  /** 配一個槽位（引用計數＝1，內容未定）。 */
  alloc(): number {
    if (!this.free.length) this.addSlab();
    const s = this.free.pop()!;
    this.refs[s] = 1;
    this.inUse++;
    return s;
  }

  data(slot: number): Uint8Array {
    const v = this.views[slot >> 10];
    const o = (slot & 1023) * BS;
    return v.subarray(o, o + BS);
  }

  /** 槽位所在的資料片與位移（共用模式的工作只帶這兩個數）。 */
  where(slot: number): [slab: number, offset: number] {
    return [slot >> 10, (slot & 1023) * BS];
  }

  retain(slot: number) {
    if (slot < 0) return;
    if (this.refs[slot] <= 0) throw new Error(`retain 已回收的槽位 ${slot}`);
    this.refs[slot]++;
  }

  release(slot: number) {
    if (slot < 0) return;
    const r = --this.refs[slot];
    if (r > 0) return;
    if (r < 0) throw new Error(`release 過頭的槽位 ${slot}`);
    this.inUse--;
    if (this.active.size) this.pending.push({ slot, stamp: this.lastHeld });
    else this.free.push(slot);
    this.onFree?.(slot);
  }

  /** 槽位回收時通知（磚內名牌跟著釋放）。 */
  onFree: ((slot: number) => void) | null = null;

  refCount(slot: number) {
    return this.refs[slot];
  }

  /** 共用模式：派工時登記（工作會讀槽位）。 */
  hold(jobId: number) {
    this.active.add(jobId);
    if (jobId > this.lastHeld) this.lastHeld = jobId;
  }

  /** 工作結束：比所有還在跑的工作都早釋放的槽位真正回收。 */
  unhold(jobId: number) {
    this.active.delete(jobId);
    let min = Infinity;
    for (const j of this.active) if (j < min) min = j;
    if (!this.pending.length) return;
    const keep: { slot: number; stamp: number }[] = [];
    for (const p of this.pending) {
      if (p.stamp < min) this.free.push(p.slot);
      else keep.push(p);
    }
    this.pending = keep;
  }

  /** 等待區裡的槽位數（對照腳本用）。 */
  pendingCount() {
    return this.pending.length;
  }

  slabs(): ArrayBufferLike[] {
    return this.bufs.slice();
  }

  onNewSlab(fn: (i: number, buf: ArrayBufferLike) => void) {
    this.listeners.push(fn);
  }

  /** 使用中的槽位數。 */
  used() {
    return this.inUse;
  }

  /** 配出去的位元組（資料片的總大小）。 */
  bytes() {
    return this.bufs.length * SLAB_BYTES;
  }

  /** 所有引用計數（檢查不變量用）。 */
  refTable(): Int32Array {
    return this.refs;
  }

  isFree(slot: number) {
    return this.refs[slot] === 0;
  }
}
