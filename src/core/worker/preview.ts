// 預覽工作階段：開始、算到第 n 格、結束。預覽的網格交給網格排程。
import type { Doc } from '../doc';
import { type PreviewQuery, PreviewSession } from '../edit/session';
import { candidateTiles, chunkCodes, type LayerId } from '../mesh/faces';
import { chunkKey } from '../mesh/greedy';
import type { MeshPlanner } from '../mesh/planner';
import { PRIORITY } from '../mesh/planner';
import type { Vec3 } from '../types';
import type { MeshChunkInput } from './jobs';
import type { PreviewReply } from './protocol';
import { ownerStats } from './stats';

/** 碰到的網格塊超過這麼多塊時，預覽不送網格、只回外框。 */
const PREVIEW_MAX_CHUNKS = 64;

/** 預覽需要從網格排程拿到的東西（建構時傳入）。 */
export interface PreviewMeshes {
  /** 目前的網格規劃器（載入新檔案時會換一個，所以每次用的時候再讀）。 */
  readonly planner: MeshPlanner;
  viewSpec(): { hidden: Uint8Array; selection: Set<number> };
  schedule(layer: LayerId, key: number, priority: number, prep: () => { input: MeshChunkInput; transfer?: Transferable[] } | null): void;
  /** 拿掉預覽圖層的網格塊（keep 裡的留著；不給＝全拿掉）。 */
  dropPreview(keep?: Set<number>): void;
  hasPreview(): boolean;
  clearLingering(): void;
}

export interface PreviewDeps {
  doc: Doc;
  meshes: PreviewMeshes;
  /** 讓出一次；被取消就丟出例外。 */
  yieldPoint(id: number): Promise<void>;
}

export class Preview {
  private s: PreviewSession | null = null;
  private previewSeq = 0;
  pvOp: { keys: string[]; kind: string; dir: Vec3; n: number } | null = null;

  constructor(private d: PreviewDeps) {}

  get session() {
    return this.s;
  }

  /** 預覽已經提交：工作階段交出去（預覽的網格由呼叫端另外處理）。 */
  committed() {
    this.s = null;
  }

  start(q: PreviewQuery) {
    this.end();
    this.s = new PreviewSession(this.d.doc, q);
    this.pvOp = { keys: q.keys, kind: q.kind, dir: q.dir, n: 0 };
    return { version: this.d.doc.version };
  }

  async to(id: number, q: { n: number; seq: number }): Promise<PreviewReply> {
    const { doc, meshes } = this.d;
    const s = this.s;
    if (!s || !s.valid) throw new Error('stale');
    ownerStats.previewRuns++;
    if (this.pvOp) this.pvOp.n = q.n;
    const g = s.to(q.n);
    let t = performance.now();
    let r = g.next();
    ownerStats.previewMs += performance.now() - t;
    try {
      while (!r.done) {
        await this.d.yieldPoint(id);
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
    const chunks = meshes.planner.afterStep(bricks.map((b) => ({ brick: b, before: 0, after: 0 })));
    const meshed = chunks.length <= PREVIEW_MAX_CHUNKS;
    this.previewSeq++;
    const keep = new Set<number>();
    if (meshed) {
      // 預覽的暫存層會繼續變：顯示碼現在就讀好（之後的工作只做合併）
      const n = meshes.planner.n;
      for (const [cx, cy, cz] of chunks) {
        const key = chunkKey(cx, cy, cz);
        keep.add(key);
        const codes = chunkCodes('preview', { pool: doc.pool, table: doc.cur, st: doc.st, ov: s.overlay }, meshes.viewSpec(), n, cx, cy, cz);
        const tiles = candidateTiles(doc.cur, n, cx, cy, cz, s.overlay);
        meshes.schedule('preview', key, PRIORITY.preview, () => ({ input: { n, key, origin: [cx * n, cy * n, cz * n] as Vec3, tiles, codes }, transfer: [codes.buffer, tiles.buffer] }));
      }
    }
    meshes.dropPreview(keep);
    return { seq: q.seq, done: r.value.done, stop: r.value.stop, box, meshed };
  }

  end() {
    const meshes = this.d.meshes;
    meshes.clearLingering();
    if (!this.s && !meshes.hasPreview()) return;
    this.s = null;
    meshes.dropPreview();
  }
}
