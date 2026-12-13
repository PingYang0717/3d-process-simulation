// 外推與內縮（kind＝push；n 為負是內縮）。
import { type MoveOp, type OpImpl, axisSign, runSync } from './ops';
import { pushK } from './batch';
import { pushCuts, releaseRows } from './cuts';
import { grow1, shrink1 } from './unit';
import type { Overlay } from './overlay';

export const push: OpImpl = {
  signed: true,
  steps: (op) => Math.abs(op.n),
  unit(ov, tag, op) {
    const { a, s } = axisSign(op.dir);
    return op.n > 0 ? grow1(ov, tag, a, s) : shrink1(ov, tag, a, s);
  },
  segment(ov, tag, op, kMax) {
    const { a, s } = axisSign(op.dir);
    return pushK(ov, tag, a, s, op.n > 0, kMax);
  },
  // 逐格重做時，每一格的排與 F 要和第一格相同（排依格數位移）
  checkSegment(ov: Overlay, tag: number, op: MoveOp) {
    const { a, s } = axisSign(op.dir);
    const d = op.n > 0 ? s : -s;
    let first: Map<number, number> | null = null;
    let F0 = '';
    return (t) => {
      const rows = runSync(pushCuts(ov, tag, a, s));
      const F = Array.from(rows.F).join('');
      if (!first) {
        first = rows.all;
        F0 = F;
      } else {
        let same = rows.all.size === first.size && F === F0;
        for (const [r, c] of first) if (rows.all.get(r) !== c + t * d) same = false;
        releaseRows(rows);
        if (!same) throw new Error(`分段斷言失敗：第 ${t} 格的排或 F 和第一格不同`);
      }
      if (t === 0) releaseRows(rows);
    };
  },
};
