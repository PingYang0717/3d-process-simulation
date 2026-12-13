// 階段 4：相連。active 的磚和六個鄰居貼著的面，貼面比對（graph.ts 的 joinFace）接起來的節點併成一團。
import type { Progress } from '../../edit/engine';
import { brickAt } from '../../store/table';
import { bkey, bkeyVec } from '../../types';
import { UnionFind } from '../graph';
import { nodeOfNew } from './affected';
import { type UpdateCtx, TICK, due } from './context';

export function* connectNodes(c: UpdateCtx): Generator<Progress, void> {
  const { st, after } = c;
  const faceJoins: [number, number][] = [];
  c.nb = 0;
  for (const bk of c.active) {
    if ((++c.nb & 63) === 0 && due(c)) {
      yield TICK;
      c.ty = performance.now();
    }
    const [bx, by, bz] = bkeyVec(bk);
    const ca = brickAt(after, bx, by, bz);
    for (let a = 0; a < 3; a++)
      for (const d of [-1, 1]) {
        const nx = bx + (a === 0 ? d : 0);
        const ny = by + (a === 1 ? d : 0);
        const nz = bz + (a === 2 ? d : 0);
        const nk = bkey(nx, ny, nz);
        if (c.active.has(nk) && nk < bk) continue;
        const cn = brickAt(after, nx, ny, nz);
        if (ca === -1 || cn === -1) continue;
        const join = (fa: number, fb: number) => {
          const p = nodeOfNew(c, Math.floor(fa / 4096), fa % 4096, true);
          const q = nodeOfNew(c, Math.floor(fb / 4096), fb % 4096, true);
          if (p >= 0 && q >= 0) faceJoins.push([p, q]);
        };
        if (d > 0) st.joinFace(ca, bk, cn, nk, a, join);
        else st.joinFace(cn, nk, ca, bk, a, join);
      }
  }
  const uf = new UnionFind(c.nodeKeys.length);
  for (const [p, q] of c.unions) uf.union(p, q);
  for (const [p, q] of faceJoins) uf.union(p, q);
  c.uf = uf;
}
