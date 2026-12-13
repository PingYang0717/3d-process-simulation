// 載入：解碼、分批建磚、排網格、磚內分群、建名牌。磚內分群的分批工作也給每一步的名牌更新用。
import { demoComplexVolume, demoVolume } from '../demo';
import type { Doc } from '../doc';
import { MeshPlanner, PRIORITY, chunkSizeFor } from '../mesh/planner';
import { assemble, type BuildBatch } from '../store/build';
import type { BrickChange } from '../store/txn';
import { unpackLabels } from '../struct/local';
import { type Vec3, B, BS } from '../types';
import type { Meshes } from './meshes';
import type { HelperPool } from './pool';
import type { LoadInfo, LoadRequest, MaterialName } from './protocol';
import type { Publish } from './publish';

/** 一個 labelBricks 工作幾塊磚。 */
const LABEL_BATCH = 128;
/** 一步換掉的磚有這麼多塊還沒有磚內分群時，交給幫手（plan v25 工作包 6.2）。 */
const LABEL_HELPERS_MIN = 512;

/** 載入需要從擁有者拿到的東西（每次載入時傳入）。 */
export interface LoadHost {
  doc: Doc;
  pool: HelperPool;
  publish: Publish;
  meshes: Meshes;
  verifier: { verifiedVersion: number };
  endPreview(): void;
  progress(id: number, phase: string, done: number, total: number, cancellable: boolean): void;
  setNames(names: Map<number, string>): void;
  setFile(file: ArrayBuffer | null): void;
  setDims(dims: Vec3): void;
  /** 清掉選取（顯示設定裡的 key 與解析出的 id）。 */
  clearSelection(): void;
}

export async function loadVolume(h: LoadHost, id: number, q: LoadRequest): Promise<LoadInfo> {
  h.endPreview();
  const ms: Record<string, number> = {};
  let t0 = performance.now();
  h.setNames(new Map((q.materials as MaterialName[]).map((m) => [m.id, m.name])));
  let data: Uint8Array;
  let dims: Vec3;
  let info: unknown;
  const src = q.src;
  h.setFile(null);
  h.progress(id, 'decode', 0, 1, false);
  if ('demo' in src) {
    const v = src.demo === 2 ? demoComplexVolume(src.scale ?? 1) : demoVolume(src.scale ?? 1);
    data = v.data;
    dims = [v.X, v.Y, v.Z];
  } else if ('file' in src) {
    h.setFile(src.file.slice(0));
    const file = src.file;
    const out = await h.pool.run('decode', () => ({ input: { file, name: src.name, options: src.options }, transfer: [file] }), 100);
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
  const per = Math.max(1, Math.ceil(sz / (h.pool.size * 2)));
  const jobs: Promise<BuildBatch | null>[] = [];
  let doneBatches = 0;
  const total = Math.ceil(sz / per);
  for (let bz = 0; bz < sz; bz += per) {
    const nbz = Math.min(per, sz - bz);
    const z0 = bz * B;
    const z1 = Math.min(Z, (bz + nbz) * B);
    jobs.push(
      h.pool
        .run(
          'buildBricks',
          () => {
            const part = data.slice(z0 * X * Y, z1 * X * Y);
            return { input: { data: part, dims: [X, Y, z1 - z0] as Vec3, bz0: bz, nbz }, transfer: [part.buffer] };
          },
          100,
        )
        .then((b) => {
          h.progress(id, 'build', ++doneBatches, total, false);
          return b;
        }),
    );
  }
  const batches = (await Promise.all(jobs)) as BuildBatch[];
  const t = assemble(h.doc.pool, dims, batches);
  h.doc.loadTable(t);
  ms.build = performance.now() - t0;
  h.setDims(dims);
  h.publish.voxelsReady = true;
  h.publish.structsReady = false;
  h.verifier.verifiedVersion = -1;
  h.publish.clearPublished();
  h.clearSelection();
  h.meshes.reset(new MeshPlanner(chunkSizeFor(X * Y * Z)));
  h.publish.updateViewBox(true);
  h.publish.emitState();
  // 網格：全量（離 target 近的先）
  h.meshes.rebuildAll('main', q.target ?? null);
  h.meshes.rebuildAll('selection', null);
  // 磚內名牌：分批交給幫手
  t0 = performance.now();
  const slots = [...new Set(Array.from(t.cells).filter((c) => c >= 0))];
  await labelSlots(h, slots, PRIORITY.full - 1, (done) => h.progress(id, 'labels', done, slots.length, false));
  ms.labels = performance.now() - t0;
  t0 = performance.now();
  h.doc.st.build(t);
  h.doc.markBase();
  ms.structs = performance.now() - t0;
  h.publish.structsReady = true;
  h.publish.publishStructs(true);
  h.publish.emitState();
  h.publish.emitSummary();
  return { version: h.doc.version, dims, info, ms };
}

/**
 * 磚內分群分批交給幫手（每批 LABEL_BATCH 塊；複製模式傳 bytes，共用模式傳槽位），結果放回名牌快取。
 * 載入與每一步共用（plan v25 工作包 6.2）。
 */
export async function labelSlots(h: Pick<LoadHost, 'doc' | 'pool'>, slots: number[], priority: number, onBatch?: (done: number) => void) {
  const jobs: Promise<void>[] = [];
  let labeled = 0;
  for (let k = 0; k < slots.length; k += LABEL_BATCH) {
    const part = slots.slice(k, k + LABEL_BATCH);
    jobs.push(
      h.pool
        .run(
          'labelBricks',
          () => {
            if (h.pool.shared) return { input: { slots: Int32Array.from(part) } };
            const bytes = new Uint8Array(part.length * BS);
            part.forEach((s, i) => bytes.set(h.doc.pool.data(s), i * BS));
            return { input: { bytes }, transfer: [bytes.buffer] };
          },
          priority,
        )
        .then((out) => {
          out!.forEach((pl, i) => h.doc.st.putLabels(part[i], unpackLabels(pl)));
          labeled += part.length;
          onBatch?.(labeled);
        }),
    );
  }
  await Promise.all(jobs);
}

/** 一步換掉的磚還沒有磚內分群的：512 塊以上交給幫手（等待期間是讓出），少於 512 塊留給名牌更新階段 1 同步做。 */
export async function labelChanged(h: Pick<LoadHost, 'doc' | 'pool'>, changes: BrickChange[]) {
  const st = h.doc.st;
  const slots = [...new Set(changes.map((c) => c.after).filter((a) => a >= 0 && !st.hasLabels(a)))];
  if (slots.length < LABEL_HELPERS_MIN) return;
  await labelSlots(h, slots, PRIORITY.preview + 10);
}
