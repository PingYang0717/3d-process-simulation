// 發布：state、structs、summary 事件與顯示視窗。
import type { Doc } from '../doc';
import { diffSummarySteps } from '../history/diff';
import { type Box, type Comp, type Vec3, sameBox } from '../types';
import type { OwnerEvent } from './protocol';
import { tick } from './transport';

/** 發布需要從擁有者拿到的東西（建構時傳入）。 */
export interface PublishDeps {
  doc: Doc;
  pool: { shared: boolean; size: number };
  emit(e: OwnerEvent): void;
  dims(): Vec3;
  chunkSize(): number;
}

export class Publish {
  private voxels = false;
  private structs = false;
  viewBox: Box = { x0: 0, y0: 0, z0: 0, x1: 0, y1: 0, z1: 0 };
  /** 已經用 structs 事件送出去的結構（key → Comp）：下一次只送差異。 */
  private published = new Map<string, Comp>();
  private summarySeq = 0;

  constructor(private d: PublishDeps) {}

  get voxelsReady() {
    return this.voxels;
  }
  get structsReady() {
    return this.structs;
  }

  /** 磚表已經載入、名牌還沒建好。 */
  loaded() {
    this.voxels = true;
    this.structs = false;
  }

  /** 名牌建好了。 */
  structsBuilt() {
    this.structs = true;
  }

  /** 載入新檔案時：下一次 structs 事件整份重送。 */
  clearPublished() {
    this.published.clear();
  }

  emitState() {
    const d = this.d;
    d.emit({
      event: 'state',
      version: d.doc.version,
      voxelsReady: this.voxelsReady,
      structsReady: this.structsReady,
      view: this.viewBox,
      dims: d.dims(),
      chunkSize: d.chunkSize(),
      shared: d.pool.shared,
      helpers: d.pool.size,
    });
  }

  publishStructs(full: boolean) {
    const doc = this.d.doc;
    const list = doc.st.list();
    const now = new Map(list.map((c) => [c.key, c]));
    const removed: string[] = [];
    const upserted: Comp[] = [];
    for (const k of this.published.keys()) if (!now.has(k)) removed.push(k);
    for (const [k, c] of now) if (full || this.published.get(k) !== c) upserted.push(c);
    this.published = now;
    this.d.emit({ event: 'structs', version: doc.version, full, removed, upserted, order: list.map((c) => c.key) });
  }

  /**
   * 摘要（各材質格數、和原始不同的格數與外框、可否復原重做）。和原始逐格比要幾十 ms：分段算、中途讓出，
   * 算完才送（plan v25 工作包 5：讓出期間的查詢在 100 ms 內回覆）。算的途中又有新的一步／復原，舊的放棄、由新的送。
   */
  emitSummary() {
    void this.summaryLater(++this.summarySeq);
  }

  private async summaryLater(seq: number) {
    const doc = this.d.doc;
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
    this.d.emit({ event: 'summary', version, counts, diffCount: r.value.count, diffBox: r.value.box, undoable, redoable });
  }

  /** 顯示視窗＝原始模型四周各加 24 格，聯集目前內容的外框各加 8 格。 */
  updateViewBox(force: boolean) {
    const [X, Y, Z] = this.d.dims();
    const v: Box = { x0: -24, y0: -24, z0: -24, x1: X - 1 + 24, y1: Y - 1 + 24, z1: Z - 1 + 24 };
    const c = this.d.doc.content();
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
}
