// 換材質（kind＝material）：選到的結構的每一格寫成 op.m。只有一格；一格裡逐磚做、定時讓出，所以走同一條「規則 → 提交 → 名牌」的路。
import type { OpImpl } from './ops';
import type { Overlay } from './overlay';
import { due } from './cuts';
import { bkeyVec } from '../types';

/** 每個標記佔了哪些磚（第一次用時掃一遍有標記的磚；暫存層的標記在一個操作裡不會變）。 */
const bricksOf = new WeakMap<Overlay, Map<number, number[]>>();

function tagBricks(ov: Overlay): Map<number, number[]> {
  let m = bricksOf.get(ov);
  if (m) return m;
  m = new Map();
  for (const [k, t] of ov.tags) {
    const seen = new Set<number>();
    for (let i = 0; i < t.length; i++) if (t[i] && !seen.has(t[i])) seen.add(t[i]);
    for (const v of seen) {
      const l = m.get(v);
      if (l) l.push(k);
      else m.set(v, [k]);
    }
  }
  bricksOf.set(ov, m);
  return m;
}

export const material: OpImpl = {
  steps: () => 1,
  keepsShape: true,
  *unit(ov, tag, op) {
    const m = op.m!;
    for (const k of tagBricks(ov).get(tag) ?? []) {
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
