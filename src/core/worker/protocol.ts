// 擁有者與前端之間的訊息（plan v24 §3.2）：只用可序列化的純資料，之後可以換成遠端服務。
import type { ChunkMesh } from '../mesh/greedy';
import type { LayerId } from '../mesh/faces';
import type { Block, Box, Comp, PushOp, Vec3 } from '../types';
import type { PickHit } from '../mesh/pick';
import type { SliceData } from '../mesh/slice';
import type { FaceHandle } from '../mesh/handles';
import type { ProbeQuery, ProbeResult } from '../edit/probe';
import type { PreviewQuery } from '../edit/session';
import type { ExportRequest, ExportResult } from '../io/export';

export type { LayerId, ChunkMesh };

/**
 * 每種請求的內容與回覆（plan v27 R5 第 7.1 節）：在這裡宣告一次，客戶端的 call 與擁有者的處理函式表都由它帶出型別。
 * 沒有內容的請求 req 是 null。傳輸的物件形狀不變（{ id, type, version, payload }）。
 */
export interface Api {
  load: { req: LoadRequest; res: LoadInfo };
  apply: { req: PushOp | { fromPreview: true }; res: StepReply };
  undo: { req: null; res: StepReply };
  redo: { req: null; res: StepReply };
  reset: { req: null; res: StepReply };
  material: { req: { keys: string[]; m: number }; res: StepReply };
  rename: { req: { id: number; name: string }; res: null };
  previewStart: { req: PreviewQuery; res: { version: number } };
  previewTo: { req: { n: number; seq: number }; res: PreviewReply };
  previewCancel: { req: null; res: null };
  setView: { req: ViewRequest; res: null };
  pick: { req: { origin: Vec3; dir: Vec3; max?: number }; res: PickHit[] };
  slice: { req: { axis: 0 | 1 | 2; at: number; book?: 'base' | 'cur'; preview?: boolean }; res: SliceData };
  handles: { req: { key: string; anchor: Vec3 }; res: FaceHandle[] };
  probe: { req: ProbeQuery; res: ProbeResult };
  inspect: { req: { file: ArrayBuffer }; res: unknown };
  export: { req: ExportRequest & { book?: 'base' | 'cur' }; res: ExportResult };
  metrics: { req: null; res: Record<string, unknown> };
  dump: { req: null; res: Dump };
  idle: { req: null; res: { version: number } };
}

export type ApiName = keyof Api;

/** 對照用：目前內容的外框與格子、結構清單。 */
export interface Dump {
  version: number;
  box: Box | null;
  data: Uint8Array;
  comps: Comp[];
}

/** 每種請求是寫入還是唯讀。少寫一種編譯不過。 */
const KIND: { [K in ApiName]: 'write' | 'read' } = {
  load: 'write',
  apply: 'write',
  undo: 'write',
  redo: 'write',
  reset: 'write',
  material: 'write',
  rename: 'write',
  previewStart: 'write',
  previewTo: 'write',
  previewCancel: 'write',
  setView: 'read',
  pick: 'read',
  slice: 'read',
  handles: 'read',
  probe: 'read',
  inspect: 'read',
  export: 'read',
  metrics: 'read',
  dump: 'read',
  idle: 'read',
};

export type Request = { [K in ApiName]: { id: number; type: K; version?: number; payload: Api[K]['req'] } }[ApiName];

/** 擁有者端的處理函式表：每種請求一個收 req、回 res 的函式（id＝請求編號，讓出與進度用）。 */
export type Handlers = { [K in ApiName]: (payload: Api[K]['req'], id: number) => Api[K]['res'] | Promise<Api[K]['res']> };
export type Response = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };
export interface ProgressInfo {
  phase: string;
  done: number;
  total: number;
  cancellable: boolean;
}
export interface ProgressMsg {
  id: number;
  progress: ProgressInfo;
}
export interface Cancel {
  cancel: number;
}

export interface StateEvent {
  event: 'state';
  version: number;
  voxelsReady: boolean;
  structsReady: boolean;
  /** 顯示視窗（核心座標）。 */
  view: Box;
  /** 原始模型的大小。 */
  dims: Vec3;
  /** 網格塊邊長。 */
  chunkSize: number;
  /** 共用模式（幫手直接讀槽位）。 */
  shared: boolean;
  helpers: number;
}
export interface StructsEvent {
  event: 'structs';
  version: number;
  /** true＝整份換掉（載入）；false＝只有 removed／upserted。 */
  full: boolean;
  removed: string[];
  upserted: Comp[];
  /** 清單順序（key）。 */
  order: string[];
}
export interface MeshesEvent {
  event: 'meshes';
  version: number;
  layer: LayerId;
  chunks: ChunkMesh[];
  /** 拿掉的網格塊（key）。 */
  removed: number[];
  /** 這個圖層目前沒有還在算的網格塊。 */
  final: boolean;
}
export interface SummaryEvent {
  event: 'summary';
  version: number;
  /** 每種材質的格數（256）。 */
  counts: Float64Array;
  diffCount: number;
  diffBox: Box | null;
  undoable: number;
  redoable: number;
}
/** 名牌對答案的結果（plan v26 W3）：擁有者閒置時從頭重建分組，和增量的名牌比。一致時也發。 */
export interface StructCheckEvent {
  event: 'structCheck';
  version: number;
  ok: boolean;
  detail: string;
}
export type OwnerEvent = StateEvent | StructsEvent | MeshesEvent | SummaryEvent | StructCheckEvent;

export interface MaterialName {
  id: number;
  name: string;
}

export interface DecodeOptions {
  [k: string]: unknown;
}

export type LoadSource = { demo: 1 | 2; scale?: number } | { file: ArrayBuffer; name: string; options?: DecodeOptions } | { data: Uint8Array; dims: Vec3 };

export interface LoadRequest {
  src: LoadSource;
  materials: MaterialName[];
  /** 全量網格先做離這裡近的（核心座標）。 */
  target?: Vec3;
}

export interface LoadInfo {
  version: number;
  dims: Vec3;
  /** 檔案解碼的資訊（vti）。 */
  info?: unknown;
  ms: Record<string, number>;
}

export interface ViewRequest {
  book: 'base' | 'cur';
  hidden: number[];
  selection: string[];
}

export interface StepReply {
  version: number;
  changed: boolean;
  done: number;
  stop: Block | null;
  /** 這一步改到的範圍（核心座標）。 */
  box: Box | null;
  ms: Record<string, number>;
}

export interface PreviewReply {
  seq: number;
  done: number;
  stop: Block | null;
  /** 暫存層碰到的範圍。 */
  box: Box | null;
  /** 碰到的網格塊超過 64 塊：不送網格。 */
  meshed: boolean;
}

export const isEvent = (m: unknown): m is OwnerEvent => typeof m === 'object' && m !== null && 'event' in m;
export const isProgress = (m: unknown): m is ProgressMsg => typeof m === 'object' && m !== null && 'progress' in m;
export const isCancel = (m: unknown): m is Cancel => typeof m === 'object' && m !== null && 'cancel' in m;

/** 寫入類（嚴格依序）。預覽也排在這裡（新的 previewTo 會取消舊的）。 */
export const WRITES: ReadonlySet<string> = new Set(Object.entries(KIND).filter(([, k]) => k === 'write').map(([n]) => n));

/** 訊息裡可以轉移的緩衝（ChunkMesh 的陣列等）。 */
export function transferables(v: unknown, out: Transferable[] = [], seen = new Set<unknown>(), depth = 0): Transferable[] {
  if (!v || typeof v !== 'object' || seen.has(v) || depth > 4) return out;
  seen.add(v);
  if (ArrayBuffer.isView(v)) {
    const b = v.buffer;
    if (b instanceof ArrayBuffer && !seen.has(b) && b.byteLength === v.byteLength) {
      seen.add(b);
      out.push(b);
    }
    return out;
  }
  if (v instanceof ArrayBuffer) {
    out.push(v);
    return out;
  }
  if (Array.isArray(v)) for (const x of v) transferables(x, out, seen, depth + 1);
  else for (const x of Object.values(v)) transferables(x, out, seen, depth + 1);
  return out;
}
