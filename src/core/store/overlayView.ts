// 暫存層給網格與切面用的唯讀介面（plan v27 R2 4.6）：只放 mesh 實際用到的成員，
// 這樣 mesh/ 不必 import edit/。edit/overlay 的 Overlay 實作這個介面。
import type { Pool } from './pool';
import type { BrickTable } from './table';

export interface OverlayView {
  readonly pool: Pool;
  /** 暫存層底下的磚表。 */
  readonly base: BrickTable;
  /** 寫過的磚（私有的複本），key＝磚的 bkey。 */
  readonly data: ReadonlyMap<number, Uint8Array>;
}
