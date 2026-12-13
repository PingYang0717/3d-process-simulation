// 名牌更新的共用狀態（plan v27 第 3.1 節）：原本靠閉包共用的變數，改成 UpdateCtx 的具名欄位。
// 每個階段函式只收 ctx；階段的輸出寫回 ctx 的欄位。欄位在 createCtx 一次建齊（形狀固定）。
import type { BrickChange } from '../../store/txn';
import type { BrickTable } from '../../store/table';
import { type Box, bkey } from '../../types';
import { type MoveHint, type SInfo, type Structures, UnionFind, fragId } from '../graph';
import type { SlotLabels } from '../local';
import type { Progress } from '../../edit/engine';

export interface FragRec {
  id: number;
  mat: number;
  count: number;
  box: Box;
  first: number;
}

/** 階段 1 每塊換掉的磚的資訊。 */
export interface BInfo {
  ol: SlotLabels;
  nl: SlotLabels;
  own: Int32Array;
  /** 每一對：key＝(舊片段+1)×65536＋(新片段+1) → [格數, 第一格]。 */
  pairs: Map<number, [number, number]>;
}

/** 階段 5：相連的一團。 */
export interface Group {
  nodes: number[];
  gs: number[];
  fresh: boolean;
}

/** 階段 5：一類＝一個結果結構。 */
export interface Cls {
  g: Group;
  gs: number[];
  info: SInfo;
  minIdx: number;
}

export const updateStats = { changedCells: 0, frags: 0, voteCells: 0, votePairs: 0, ms: 0, phases: {} as Record<string, number> };

/**
 * 平移的投票（plan v25 工作包 6.1）：pairs＝每塊來源磚和它位移後落到的（最多 2 塊）目標磚成對計數；
 * false＝原本的逐格路徑（測試對照用）。onVotes：測試用，拿到傳給 nameByVotes 的 votes 陣列。
 */
export const voteConfig: { pairs: boolean; onVotes: ((votes: [number, number, number][]) => void) | null } = { pairs: true, onVotes: null };

/** 讓出的間隔（plan v25 工作包 5.2）：各階段之間，以及階段 1、4、6 的磚迴圈每 64 塊磚檢查一次。 */
export const YIELD_MS = 8;
export const TICK: Progress = { phase: 'structs', done: 0, total: 0, cancellable: false };

export interface UpdateCtx {
  st: Structures;
  before: BrickTable;
  after: BrickTable;
  changes: BrickChange[];
  move: MoveHint | null;
  // 計時與讓出
  t0: number;
  /** 上一次讓出（或開始）的時間。 */
  ty: number;
  /** 目前這個階段開始的時間與名稱（updateStats.phases 用）。 */
  tp: number;
  last: string;
  /** 磚的計數（每 64 塊檢查一次要不要讓出）；階段 4 開始時歸零，階段 6 接著用。 */
  nb: number;
  // 更新前的狀態
  prevOrder: number[];
  prevIndex: Map<number, number>;
  /** 換掉的磚：磚 key → 改變。 */
  changed: Map<number, BrickChange>;
  // 階段 1 的輸出
  brickInfo: Map<number, BInfo>;
  /** 有格子被改到的結構。 */
  lost: Set<number>;
  /** 改到的格子的外框。 */
  R: Box | null;
  changedCells: number;
  /** 階段 1 的（舊片段, 新片段）計數表；可換大小的緩衝，只在階段 1 的磚迴圈（不是熱迴圈）裡重新指派。 */
  pairCnt: Int32Array;
  pairFirst: Int32Array;
  // 階段 2
  touched: Set<number>;
  // 階段 3
  nodeIdx: Map<number, number>;
  nodeKeys: number[];
  /** 有「新」的格子的新片段。 */
  freshFrag: Set<number>;
  unions: [number, number][];
  /** 要看相連的磚：換掉的磚＋lost 結構的其他磚。 */
  active: Set<number>;
  // 階段 4
  uf: UnionFind;
  // 階段 5
  classes: Cls[];
  kept: { old: SInfo; info: SInfo }[];
  /** 團的根 → 類別（只有 class）。 */
  groupClass: Map<number, number>;
  // 階段 6
  votes: [number, number, number][];
  keySeqBefore: number;
  /** 平移投票用的「目標磚的片段」計數表（兩塊目標磚各一）。 */
  tgtCnt: Int32Array[];
  tgtFirst: Int32Array[];
  // 階段 7
  comps: number[];
}

export function createCtx(st: Structures, before: BrickTable, after: BrickTable, changes: BrickChange[], move: MoveHint | null): UpdateCtx {
  const t0 = performance.now();
  const prevOrder = st.order.slice();
  const prevIndex = new Map<number, number>();
  prevOrder.forEach((id, i) => prevIndex.set(id, i));
  const changed = new Map<number, BrickChange>();
  for (const c of changes) changed.set(bkey(c.brick[0], c.brick[1], c.brick[2]), c);
  return {
    st,
    before,
    after,
    changes,
    move,
    t0,
    ty: t0,
    tp: t0,
    last: '1',
    nb: 0,
    prevOrder,
    prevIndex,
    changed,
    brickInfo: new Map(),
    lost: new Set(),
    R: null,
    changedCells: 0,
    pairCnt: new Int32Array(4096),
    pairFirst: new Int32Array(4096),
    touched: new Set(),
    nodeIdx: new Map(),
    nodeKeys: [],
    freshFrag: new Set(),
    unions: [],
    active: new Set(),
    uf: new UnionFind(0),
    classes: [],
    kept: [],
    groupClass: new Map(),
    votes: [],
    keySeqBefore: 0,
    tgtCnt: [new Int32Array(1024), new Int32Array(1024)],
    tgtFirst: [new Int32Array(1024), new Int32Array(1024)],
    comps: [],
  };
}

export const due = (c: UpdateCtx) => performance.now() - c.ty > YIELD_MS;

/** 各階段之間的讓出點：到了時間就讓出一次。 */
export function* yieldIfDue(c: UpdateCtx): Generator<Progress, void> {
  if (due(c)) {
    yield TICK;
    c.ty = performance.now();
  }
}

/** 開始新的階段：把上一個階段的時間記進 updateStats.phases。 */
export function phase(c: UpdateCtx, n: string) {
  const now = performance.now();
  updateStats.phases[c.last] = (updateStats.phases[c.last] ?? 0) + now - c.tp;
  c.tp = now;
  c.last = n;
}

/** 這塊磚的這個片段原本屬於哪個結構（-1＝沒有）。 */
export const oldOwner = (c: UpdateCtx, bk: number, fi: number) => c.st.owner.get(fragId(bk, fi)) ?? -1;
