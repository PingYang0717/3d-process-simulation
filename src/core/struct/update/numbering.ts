// 階段 7：編號（清單順序）。搬自舊核心的 relabelInPlace。
import type { UpdateCtx } from './context';

export function numberClasses(c: UpdateCtx) {
  const { classes, kept, lost, prevIndex } = c;
  const keptId = new Map(kept.map((k) => [k.old.id, k.info.id]));
  const comps: number[] = c.prevOrder.map((id) => keptId.get(id) ?? id);
  const target = new Int32Array(classes.length).fill(-1);
  const freed: number[] = [];
  classes.forEach((cl, ci) => {
    if (!cl.gs.length) return;
    const t = prevIndex.get(cl.gs[0])!;
    target[ci] = t;
    comps[t] = cl.info.id;
    for (const g of cl.gs) if (g !== cl.gs[0]) freed.push(prevIndex.get(g)!);
  });
  for (const k of lost) freed.push(prevIndex.get(k)!);
  freed.sort((p, q) => p - q);
  let fi = 0;
  classes.forEach((cl, ci) => {
    if (target[ci] >= 0) return;
    if (fi < freed.length) target[ci] = freed[fi++];
    else {
      target[ci] = comps.length;
      comps.push(cl.info.id);
    }
    comps[target[ci]] = cl.info.id;
  });
  const holes = new Set(freed.slice(fi));
  let n = comps.length;
  for (const h of freed.slice(fi)) {
    while (n > 0 && holes.has(n - 1)) n--;
    if (h >= n) continue;
    comps[h] = comps[n - 1];
    holes.delete(h);
    n--;
  }
  while (n > 0 && holes.has(n - 1)) n--;
  comps.length = n;
  c.comps = comps;
}
