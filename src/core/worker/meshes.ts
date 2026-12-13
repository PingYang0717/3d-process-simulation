// 網格的排程與送出：哪些網格塊要做、準備輸入、送出與移除、提早畫主圖層。
// 網格由規劃器決定、交給幫手池、用 meshes 事件推送。
import { flags } from '../flags';
import type { Doc, PendingCommit } from '../doc';
import { type LayerId, candidateTiles, chunkCodes, chunkSkippable, chunkTableCells } from '../mesh/faces';
import { type ChunkMesh, chunkKey, chunkVec } from '../mesh/greedy';
import { MeshPlanner, PRIORITY } from '../mesh/planner';
import type { BrickTable } from '../store/table';
import type { Vec3 } from '../types';
import type { MeshChunkInput } from './jobs';
import type { HelperPool } from './pool';
import type { OwnerEvent } from './protocol';

/** 一次 meshes 事件最多幾個網格塊。 */
const EVENT_CHUNKS = 32;

/** 網格排程需要從擁有者拿到的東西（建構時傳入）。 */
export interface MeshesDeps {
  doc: Doc;
  pool: HelperPool;
  emit(e: OwnerEvent): void;
  /** 目前的顯示設定。 */
  view(): { book: 'base' | 'cur'; hidden: Uint8Array };
  selIds(): Set<number>;
  structsReady(): boolean;
  /** 有預覽工作階段。 */
  hasSession(): boolean;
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

export class Meshes {
  planner = new MeshPlanner(32);
  /** 選取圖層可能有面的網格塊（plan v25 工作包 2.1）：null＝要重算；selChunkVer＝算的時候的 doc.version。 */
  private selChunkKeys: Set<number> | null = null;
  private selChunkVer = -1;
  /** 每個圖層：網格塊 → 最新一次排的工作編號；已經送到前端的網格塊。 */
  private want: Record<LayerId, Map<number, number>> = { main: new Map(), selection: new Map(), preview: new Map() };
  private present: Record<LayerId, Set<number>> = { main: new Set(), selection: new Set(), preview: new Set() };
  private outbox: Record<LayerId, { chunks: ChunkMesh[]; removed: number[] }> = { main: { chunks: [], removed: [] }, selection: { chunks: [], removed: [] }, preview: { chunks: [], removed: [] } };
  flushQueued = false;
  private needFinal: Record<LayerId, boolean> = { main: false, selection: false, preview: false };
  private meshSeq = 0;
  /** 預覽提交了，預覽的網格等 main 重建完再拿掉。 */
  private lingering = false;
  /** 名牌更新期間主圖層讀的新磚表、已經提早排的網格塊（plan v26 W2）。 */
  private early: { table: BrickTable; keys: Set<number> } | null = null;

  constructor(private d: MeshesDeps) {}

  /** 載入新檔案：換一個規劃器，選取圖層的網格塊要重算。 */
  reset(planner: MeshPlanner) {
    this.planner = planner;
    this.selChunkKeys = null;
  }

  /** 選取變了：選取圖層的網格塊要重算。 */
  invalidateSelection() {
    this.selChunkKeys = null;
  }

  // ---------------------------------------------------------------- 預覽圖層與提早畫主圖層

  /** 拿掉預覽圖層的網格塊（keep 裡的留著；不給＝全拿掉）。 */
  dropPreview(keep?: Set<number>) {
    for (const k of [...this.present.preview, ...this.want.preview.keys()]) if (!keep?.has(k)) this.dropChunk('preview', k);
  }

  hasPreview() {
    return !!this.present.preview.size || !!this.want.preview.size;
  }

  clearLingering() {
    this.lingering = false;
  }

  /** 預覽提交了：預覽的網格留到 main 圖層重建完才拿掉（不會先閃回舊的）。 */
  lingerPreview() {
    this.lingering = true;
  }

  /** 主圖層已經提早送齊：留著的預覽網格現在就拿掉（不用等下一個 main final）。 */
  settleLingering() {
    if (this.lingering && !this.d.hasSession() && !this.want.main.size) {
      this.lingering = false;
      this.dropPreview();
    }
  }

  /** 前端正在等主圖層提早畫：這時改顯示設定要等名牌更新完。 */
  get earlyPending() {
    return this.early !== null;
  }

  /** 交易已提交、名牌還沒更新：主圖層的網格不看名牌，現在就用新磚表排；選取圖層會看名牌，碰到的網格塊先拿掉，回覆時再排。 */
  beginEarly(pc: PendingCommit) {
    if (this.d.view().book === 'cur' && flags.earlyMain && pc.changes.length) {
      const chunks = this.planner.afterStep(pc.changes.map((c) => ({ brick: c.brick, before: 0, after: 0 })));
      const keys = new Set(chunks.map(([x, y, z]) => chunkKey(x, y, z)));
      this.early = { table: pc.table, keys };
      this.scheduleChunks('main', chunks, PRIORITY.step);
      for (const k of keys) this.dropChunk('selection', k);
    }
  }

  /** 名牌更新出錯：主圖層回到提交前，提早排的網格塊用舊磚表重排；選取圖層也重排。 */
  abortEarly() {
    if (this.early) {
      const ks = [...this.early.keys].map(chunkVec);
      this.early = null;
      this.scheduleChunks('main', ks, PRIORITY.step);
      this.scheduleChunks('selection', ks, PRIORITY.step);
    }
  }

  /** 名牌更新完：拿走提早排的網格塊（之後這些不必再排主圖層）。 */
  takeEarly(): Set<number> | null {
    const early = this.early;
    this.early = null;
    return early?.keys ?? null;
  }

  // ---------------------------------------------------------------- 一步之後、換顯示設定

  /** 一步之後：主圖層排重建，回傳碰到的網格塊。 */
  stepMain(bricks: Vec3[], skipMain: Set<number> | null): Vec3[] {
    const changes = bricks.map((b) => ({ brick: b, before: 0, after: 0 }));
    const chunks = this.planner.afterStep(changes);
    if (this.d.view().book === 'cur') this.scheduleChunks('main', skipMain ? chunks.filter(([x, y, z]) => !skipMain.has(chunkKey(x, y, z))) : chunks, PRIORITY.step);
    return chunks;
  }

  /** 一步之後：選取圖層重建。selTouched＝選取有變時新舊選取的結構 id（key 對應的 id 可能變了：合併、分裂）；沒變給 null。 */
  stepSelection(chunks: Vec3[], selTouched: number[] | null) {
    const sel = selTouched ? this.planner.selection(this.d.doc.st, selTouched) : [];
    // before 的結構可能已經不在 st 裡：用它們上一版占的網格塊（present）補上
    if (selTouched) for (const k of this.present.selection) sel.push(chunkVec(k));
    this.scheduleChunks('selection', dedupe([...chunks, ...sel]), PRIORITY.step);
  }

  /** 顯示設定變了（書本、隱藏的材質、選取）之後的網格重建。before＝變之前的選取。 */
  viewChanged(bookChanged: boolean, mats: number[], before: Set<number>) {
    const selIds = this.d.selIds();
    if (bookChanged) this.rebuildAll('main', null);
    else if (mats.length) {
      if (this.d.structsReady()) this.scheduleChunks('main', this.planner.hiddenChanged(this.table('main'), this.d.doc.st, mats), PRIORITY.step);
      else this.rebuildAll('main', null);
    }
    const selChanged = before.size !== selIds.size || [...before].some((i) => !selIds.has(i));
    if (selChanged) {
      const chunks = this.planner.selection(this.d.doc.st, [...before, ...selIds]);
      const keep = new Set(selIds.size ? this.planner.selection(this.d.doc.st, selIds).map(([x, y, z]) => chunkKey(x, y, z)) : []);
      for (const k of [...this.present.selection]) if (!keep.has(k)) this.dropChunk('selection', k);
      this.scheduleChunks('selection', chunks.filter(([x, y, z]) => keep.has(chunkKey(x, y, z))), PRIORITY.selection);
    } else if (mats.length && selIds.size) this.rebuildAll('selection', null);
  }

  // ---------------------------------------------------------------- 排程與送出

  viewSpec() {
    return { hidden: this.d.view().hidden, selection: this.d.selIds() };
  }

  private table(layer: LayerId): BrickTable {
    if (layer === 'main' && this.d.view().book === 'base') return this.d.doc.base;
    if (layer === 'main' && this.early) return this.early.table;
    return this.d.doc.cur;
  }

  /** 選到的結構佔的磚所在的網格塊，加上貼邊的鄰居（版本號變了就重算）。 */
  private selKeys(): Set<number> {
    if (!this.selChunkKeys || this.selChunkVer !== this.d.doc.version) {
      this.selChunkKeys = this.planner.selectionKeys(this.d.doc.st, this.d.selIds());
      this.selChunkVer = this.d.doc.version;
    }
    return this.selChunkKeys;
  }

  /** 整個圖層重建：有內容的網格塊全部排；前端有、這次沒有的拿掉。 */
  rebuildAll(layer: LayerId, target: Vec3 | null) {
    const t = this.table(layer);
    const list = layer === 'selection' ? (this.d.selIds().size ? this.planner.selection(this.d.doc.st, this.d.selIds()) : []) : this.planner.full(t, target);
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
  schedule(layer: LayerId, key: number, priority: number, prep: () => { input: MeshChunkInput; transfer?: Transferable[] } | null) {
    const seq = ++this.meshSeq;
    this.want[layer].set(key, seq);
    let empty = false;
    this.d.pool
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
    this.d.emit({ event: 'meshes', version: this.d.doc.version, layer, chunks: o.chunks, removed: o.removed, final });
    if (layer === 'main' && final && this.lingering && !this.d.hasSession()) {
      this.lingering = false;
      this.dropPreview();
    }
  }

  /** 準備一個網格塊的輸入（輪到它時才做：讀的是最新提交的資料）。 */
  private prepChunk(layer: LayerId, n: number, cx: number, cy: number, cz: number, key: number) {
    const t = this.table(layer);
    if (layer === 'selection' && !this.d.selIds().size) return null;
    // 外擴 1 格裡沒有選到的格子：選取圖層一定是空的，不讀格子
    if (layer === 'selection' && !this.selKeys().has(key)) return null;
    if (layer !== 'preview' && chunkSkippable(t, n, cx, cy, cz)) {
      // 自己和鄰居都是同一種整塊：沒有面（selection 層也一樣）
      return null;
    }
    const origin: Vec3 = [cx * n, cy * n, cz * n];
    const tiles = candidateTiles(t, n, cx, cy, cz);
    if (layer === 'main' && this.d.pool.shared) {
      const table = chunkTableCells(t, n, cx, cy, cz);
      return { input: { n, key, origin, tiles, table, hidden: this.d.view().hidden.slice() }, transfer: [tiles.buffer, table.cells.buffer] };
    }
    const codes = chunkCodes(layer, { pool: this.d.doc.pool, table: t, st: this.d.doc.st }, this.viewSpec(), n, cx, cy, cz);
    return { input: { n, key, origin, tiles, codes, lines: layer === 'selection' }, transfer: [tiles.buffer, codes.buffer] };
  }
}
