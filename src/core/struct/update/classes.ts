// 階段 5：每一團有沒有新的格子、含哪些舊結構；一團（有新格子或被碰到）＝一類＝一個結果結構。
import { brickAt } from '../../store/table';
import { bkeyVec } from '../../types';
import { firstKey, fragId, globalBox } from '../graph';
import type { FragRec, Group, UpdateCtx } from './context';

/** 一個新片段（新的表）的記錄。 */
function fragRec(c: UpdateCtx, bk: number, fi: number): FragRec {
  const [bx, by, bz] = bkeyVec(bk);
  const l = c.st.labelsOf(brickAt(c.after, bx, by, bz));
  const f = l.frags[fi];
  return { id: fragId(bk, fi), mat: f.mat, count: f.count, box: globalBox(bx, by, bz, f.box), first: firstKey(bx, by, bz, f.first) };
}

/** 一團的所有新片段（新的表）。 */
function fragsOf(c: UpdateCtx, g: Group): FragRec[] {
  const out: FragRec[] = [];
  for (const n of g.nodes) {
    const k = c.nodeKeys[n];
    if (k >= 0) out.push(fragRec(c, Math.floor(k / 4096), k % 4096));
    else {
      const s = c.st.byId.get(-k)!;
      for (const [bk, fis] of s.bricks) if (!c.changed.has(bk)) for (const fi of fis) out.push(fragRec(c, bk, fi));
    }
  }
  return out;
}

/** 節點屬於第幾類（-1＝不屬於任何一類）。 */
export function classOfNode(c: UpdateCtx, n: number) {
  return n < 0 ? -1 : (c.groupClass.get(c.uf.find(n)) ?? -1);
}

export function buildClasses(c: UpdateCtx) {
  const { st, uf, nodeKeys, lost, prevIndex, touched, classes, kept, groupClass } = c;
  const groups = new Map<number, Group>();
  for (let n = 0; n < nodeKeys.length; n++) {
    const r = uf.find(n);
    let g = groups.get(r);
    if (!g) groups.set(r, (g = { nodes: [], gs: [], fresh: false }));
    g.nodes.push(n);
    const k = nodeKeys[n];
    if (k < 0) g.gs.push(-k);
    else if (c.freshFrag.has(k)) g.fresh = true;
  }
  for (const [root, g] of groups) {
    const gs = g.gs.filter((k) => !lost.has(k)).sort((p, q) => prevIndex.get(p)! - prevIndex.get(q)!);
    const isClass = g.fresh || !gs.length || gs.some((k) => touched.has(k));
    if (!isClass) {
      // 沒有新的格子、也沒被碰到：照舊，只是換掉的磚裡的片段換了編號
      const old = st.byId.get(gs[0])!;
      const fs = fragsOf(c, g);
      const info = st.newInfo(fs);
      info.comp = old.comp;
      kept.push({ old, info });
      continue;
    }
    const fs = fragsOf(c, g);
    const info = st.newInfo(fs);
    if (gs.length) info.comp.seed = st.byId.get(gs[0])!.comp.seed;
    groupClass.set(root, -1);
    classes.push({ g, gs, info, minIdx: gs.length ? prevIndex.get(gs[0])! : Infinity });
  }
  // 順序：含 intact 的依最小的舊編號；只有新片段的依第一格
  classes.sort((p, q) => (p.minIdx === q.minIdx ? 0 : p.minIdx < q.minIdx ? -1 : 1) || p.info.first - q.info.first);
  classes.forEach((cl, i) => groupClass.set(uf.find(cl.g.nodes[0]), i));
}
