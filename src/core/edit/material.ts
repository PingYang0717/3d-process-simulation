// 換材質（kind＝material）：選到的結構的每一格寫成 op.m。只有一格；一格裡逐磚做、定時讓出，所以走同一條「規則 → 提交 → 名牌」的路。
import type { OpImpl } from './ops';
import { due } from './cuts';
import { bkeyVec } from '../types';

export const material: OpImpl = {
  steps: () => 1,
  *unit(ov, tag, op) {
    const m = op.m!;
    for (const k of [...ov.tags.keys()]) {
      const t = ov.tags.get(k)!;
      const [x, y, z] = bkeyVec(k);
      for (let i = 0; i < t.length; i++) if (t[i] === tag) ov.set(x * 16 + (i & 15), y * 16 + ((i >> 4) & 15), z * 16 + (i >> 8), m);
      if (due()) yield;
    }
    return null;
  },
  // 沒有改到任何格子時，回報的格數是 0（不是引擎算的 1）
  doneIfUnchanged: 0,
};
