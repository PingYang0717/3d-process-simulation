// 網格的規劃器（plan v24 §3.7，在擁有者裡）：每個圖層記著每個網格塊目前的版本與它含有哪些材質；
// 決定一步之後、選取改變、隱藏材質改變、載入時要重建哪些網格塊，以及先後順序。實際的合併交給幫手池（jobs.meshChunk）。
import type { BrickChange } from '../store/txn';
import { type BrickTable, forEachBrick } from '../store/table';
import type { Structures } from '../struct/graph';
import { type Vec3, bkeyVec } from '../types';
import { type LayerId, chunkSkippable, chunksOf, chunksOfBricks } from './faces';
import { chunkKey } from './greedy';

/** 網格塊邊長：3,000 萬格以下 32，否則 64。 */
export const chunkSizeFor = (voxels: number) => (voxels <= 30_000_000 ? 32 : 64);

/** 派工的優先順序（大的先）。 */
export const PRIORITY: Record<string, number> = { preview: 40, step: 30, selection: 20, full: 10 };

interface ChunkState {
  ver: number;
  mats: Uint32Array | null;
  quads: number;
}

export class MeshPlanner {
  readonly layers: Record<LayerId, Map<number, ChunkState>> = { main: new Map(), selection: new Map(), preview: new Map() };
  constructor(public n: number) {}

  reset() {
    for (const l of Object.values(this.layers)) l.clear();
  }

  /** 建好了：記下版本與材質。回傳 false＝比已經有的舊（丟掉）。 */
  record(layer: LayerId, key: number, ver: number, mats: Uint32Array | null, quads: number): boolean {
    const m = this.layers[layer];
    const e = m.get(key);
    if (e && e.ver > ver) return false;
    m.set(key, { ver, mats, quads });
    return true;
  }

  /** 載入時的全量：有內容、不能跳過的網格塊，離 target 近的先。 */
  full(t: BrickTable, target: Vec3 | null): Vec3[] {
    const n = this.n;
    const list = chunksOf(t, n).filter(([x, y, z]) => !chunkSkippable(t, n, x, y, z));
    if (target) {
      const d = (c: Vec3) => ((c[0] + 0.5) * n - target[0]) ** 2 + ((c[1] + 0.5) * n - target[1]) ** 2 + ((c[2] + 0.5) * n - target[2]) ** 2;
      list.sort((p, q) => d(p) - d(q));
    }
    return list;
  }

  /** 一步之後：換掉的磚所在的網格塊與貼邊的鄰居。 */
  afterStep(changes: BrickChange[]): Vec3[] {
    return chunksOfBricks(
      changes.map((c) => c.brick),
      this.n,
    );
  }

  /** 選取改變：新舊選取所佔的網格塊。 */
  selection(st: Structures, ids: Iterable<number>): Vec3[] {
    const bricks: Vec3[] = [];
    for (const id of ids) {
      const s = st.byId.get(id);
      if (s) for (const bk of s.bricks.keys()) bricks.push(bkeyVec(bk));
    }
    return chunksOfBricks(bricks, this.n);
  }

  /** 隱藏的材質改變：外擴 1 格裡含有那些材質的網格塊（從磚的片段材質判斷，不讀格子）。 */
  hiddenChanged(t: BrickTable, st: Structures, mats: number[]): Vec3[] {
    const want = new Set(mats);
    const bricks: Vec3[] = [];
    forEachBrick(t, (bx, by, bz, code) => {
      if (code === -1) return;
      if (st.labelsOf(code).frags.some((f) => want.has(f.mat))) bricks.push([bx, by, bz]);
    });
    return chunksOfBricks(bricks, this.n);
  }

  /** 圖層裡目前有的網格塊（版本號換掉時全部要拿掉）。 */
  keys(layer: LayerId): number[] {
    return [...this.layers[layer].keys()];
  }

  drop(layer: LayerId, keys: number[]) {
    for (const k of keys) this.layers[layer].delete(k);
  }
}

export { chunkKey };
