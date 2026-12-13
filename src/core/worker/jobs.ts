// 幫手的工作（plan v24 §3.9）：全部是純函式，同樣的輸入一定得到同樣的輸出。
// 複製模式：輸入帶著格子（擁有者複製出來、轉移過來）；共用模式：輸入只帶槽位編號，幫手直接讀共用的資料片。
import { decodeVti, inspectVti } from '../io/vti';
import { decodeNpy } from '../demo';
import { mainCodes } from '../mesh/faces';
import { type ChunkMesh, greedyChunk } from '../mesh/greedy';
import { outlineChunk } from '../mesh/outline';
import { SLAB_SLOTS } from '../store/pool';
import { type BuildBatch, buildBatch } from '../store/build';
import type { BrickTable } from '../store/table';
import { type PackedLabels, labelBrick, packLabels } from '../struct/local';
import { type Box, type Vec3, BS } from '../types';

/** 讀槽位（共用模式：幫手收到的資料片；同一條執行緒：直接是資料池）。 */
export interface SlotReader {
  data(slot: number): Uint8Array;
}

export class SlabReader implements SlotReader {
  views: Uint8Array[] = [];
  setSlab(i: number, buf: ArrayBufferLike) {
    this.views[i] = new Uint8Array(buf);
  }
  data(slot: number) {
    const s = slot % SLAB_SLOTS;
    return this.views[(slot - s) / SLAB_SLOTS].subarray(s * BS, (s + 1) * BS);
  }
}

export interface MeshChunkInput {
  n: number;
  key: number;
  origin: Vec3;
  /** candidateTiles 的結果（擁有者算，很小）。 */
  tiles: Uint8Array;
  /** 複製模式：(n+2)³ 的顯示碼。 */
  codes?: Uint16Array;
  /** 共用模式（只限 main 圖層）：外擴 1 格碰到的磚的表值，與隱藏的材質。 */
  table?: { origin: Vec3; size: Vec3; cells: Int32Array };
  hidden?: Uint8Array;
  /** 選取圖層：多算外框線（ChunkMesh.lines）。 */
  lines?: boolean;
}

export interface LabelInput {
  /** 複製模式：k 塊磚接在一起（每塊 4,096 B）。 */
  bytes?: Uint8Array;
  /** 共用模式：槽位編號。 */
  slots?: Int32Array;
}

export interface BuildInput {
  /** 這一段 z 的稠密陣列（x 最快），dims[2]＝這一段的層數。 */
  data: Uint8Array;
  dims: Vec3;
  bz0: number;
  nbz: number;
}

export interface DecodeInput {
  file: ArrayBuffer;
  name: string;
  options?: Record<string, unknown>;
}
export interface DecodeOutput {
  data: Uint8Array;
  dims: Vec3;
  info?: unknown;
  valueMap?: [number, number][];
}

export interface JobInput {
  meshChunk: MeshChunkInput;
  labelBricks: LabelInput;
  buildBricks: BuildInput;
  decode: DecodeInput;
  inspect: { file: ArrayBuffer };
}
export interface JobOutput {
  meshChunk: ChunkMesh;
  labelBricks: PackedLabels[];
  buildBricks: BuildBatch;
  decode: DecodeOutput;
  inspect: unknown;
}
export type JobKind = keyof JobInput;

let codeBuf = new Uint16Array(0);

export async function runJob<K extends JobKind>(kind: K, input: JobInput[K], slots: SlotReader | null): Promise<JobOutput[K]> {
  return (await JOBS[kind](input as never, slots)) as JobOutput[K];
}

const JOBS: { [K in JobKind]: (i: JobInput[K], slots: SlotReader | null) => JobOutput[K] | Promise<JobOutput[K]> } = {
  meshChunk(i, slots) {
    let codes = i.codes;
    if (!codes) {
      if (!i.table || !slots || !i.hidden) throw new Error('meshChunk：共用模式缺少輸入');
      const N = (i.n + 2) ** 3;
      if (codeBuf.length < N) codeBuf = new Uint16Array(N);
      const box: Box = { x0: i.origin[0] - 1, y0: i.origin[1] - 1, z0: i.origin[2] - 1, x1: i.origin[0] + i.n, y1: i.origin[1] + i.n, z1: i.origin[2] + i.n };
      const t: BrickTable = { origin: i.table.origin, size: i.table.size, cells: i.table.cells };
      codes = mainCodes(slots, t, i.hidden, box, codeBuf.subarray(0, N));
    }
    const m = greedyChunk(codes, i.n, i.key, i.origin, i.tiles);
    if (i.lines && m.quads) m.lines = outlineChunk(codes, i.n);
    return m;
  },
  labelBricks(i, slots) {
    const out: PackedLabels[] = [];
    if (i.slots) {
      if (!slots) throw new Error('labelBricks：共用模式缺少資料片');
      for (const s of i.slots) out.push(packLabels(labelBrick(slots.data(s))));
    } else if (i.bytes) for (let k = 0; k < i.bytes.length; k += BS) out.push(packLabels(labelBrick(i.bytes.subarray(k, k + BS))));
    return out;
  },
  buildBricks(i) {
    const b = buildBatch(i.data, i.dims, 0, i.nbz);
    return { ...b, bz0: i.bz0, bz1: i.bz0 + i.nbz };
  },
  async decode(i) {
    if (/\.npy$/i.test(i.name)) {
      const v = decodeNpy(i.file);
      return { data: v.data, dims: [v.X, v.Y, v.Z] };
    }
    const r = await decodeVti(i.file, i.options ?? {});
    return { data: r.vol.data, dims: [r.vol.X, r.vol.Y, r.vol.Z], info: r.info, valueMap: [...r.valueMap] };
  },
  inspect(i) {
    return inspectVti(i.file);
  },
};
