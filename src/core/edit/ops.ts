// 編輯操作的接口（plan v27 R5 第 7.2 節）：一種操作只要提供下面的成員並登記，引擎、預覽與擁有者就不必知道它是什麼。
// 引擎（engine.ts）的流程不變：每一段之前建檢查點、多選時逐格做、被擋住就退回、定時讓出。
import type { Block, Vec3 } from '../types';
import { axisOf } from '../types';
import type { Overlay } from './overlay';

/** 一個操作的內容。kind＝登記時用的名稱；m 只有換材質用。 */
export interface MoveOp {
  kind: string;
  keys: string[];
  dir: Vec3;
  n: number;
  m?: number;
}

export interface OpImpl {
  /** 這個操作要做幾格。 */
  steps(op: MoveOp): number;
  /** 做一格（產生器，中途讓出）；tag＝選到的結構在暫存層裡的標記。回傳被擋住的原因，或 null。 */
  unit(ov: Overlay, tag: number, op: MoveOp): Generator<void, Block | null>;
  /** 一次做好幾格，回傳做了幾格；0＝這一格要逐格做。 */
  segment?(ov: Overlay, tag: number, op: MoveOp, kMax: number): Generator<void, number>;
  /** 名牌更新的位移提示（核心座標）；沒有位移的操作不提供。 */
  moveHint?(op: MoveOp, done: number): Vec3;
  /** 格數的正負有沒有意義（外推與內縮：負的是內縮）。 */
  signed?: boolean;
  /**
   * 斷言模式（flags.batchAssert）：逐格重做一段時，每一格之前要另外比對什麼。
   * 回傳的函式在第 t 格之前被叫；不一致就丟例外。沒有提供時只比最後的結果。
   */
  checkSegment?(ov: Overlay, tag: number, op: MoveOp): (t: number) => void;
  /** 不改結構的形狀（只換材質）：名牌更新期間不必先拿掉選取圖層的網格塊、也不提早排主圖層。 */
  keepsShape?: boolean;
  /** 一格都沒改到時回報的 done（沒提供＝照引擎算的）。 */
  doneIfUnchanged?: number;
}

const registry = new Map<string, OpImpl>();

/** 登記一種操作。同名重複登記會丟例外。 */
export function registerOp(kind: string, impl: OpImpl) {
  if (registry.has(kind)) throw new Error(`操作 ${kind} 已經登記過`);
  registry.set(kind, impl);
}

/** 取得操作的實作；沒登記過就丟例外。 */
export function opOf(kind: string): OpImpl {
  const impl = registry.get(kind);
  if (!impl) throw new Error(`未知的操作 ${kind}`);
  return impl;
}

/** 移動方向的軸（0..2）與正負號（1 或 -1）。 */
export const axisSign = (dir: Vec3) => ({ a: axisOf(dir), s: Math.sign(dir[0] + dir[1] + dir[2]) || 1 });

/** 同步跑完（對照腳本與不需要讓出的地方）。 */
export function runSync<T>(g: Generator<unknown, T>): T {
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

/** 請求裡的操作（欄位可以少）補成完整的 MoveOp。 */
export function moveOpOf(op: { kind: string; keys: string[]; dir?: Vec3; n?: number; m?: number }): MoveOp {
  return { kind: op.kind, keys: op.keys, dir: op.dir ?? [0, 0, 0], n: op.n ?? 1, ...(op.m === undefined ? {} : { m: op.m }) };
}
