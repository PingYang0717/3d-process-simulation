// 平移（kind＝translate）：一格＝前面那一面外推一格＋後面那一面內縮一格；n 只看大小。
import { type OpImpl, axisSign } from './ops';
import { translateK } from './batch';
import { grow1, shrink1 } from './unit';

export const translate: OpImpl = {
  steps: (op) => Math.abs(op.n),
  *unit(ov, tag, op) {
    const { a, s } = axisSign(op.dir);
    const r = yield* grow1(ov, tag, a, s);
    if (!r) yield* shrink1(ov, tag, a, -s);
    return r;
  },
  segment(ov, tag, op, kMax) {
    const { a, s } = axisSign(op.dir);
    return translateK(ov, tag, a, s, kMax);
  },
  moveHint: (op, done) => op.dir.map((v) => v * done) as [number, number, number],
};
