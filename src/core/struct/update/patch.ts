// 階段 8：補丁。換掉的結構、片段歸屬。
import { type SInfo, type StructPatch, fragId } from '../graph';
import { type UpdateCtx, oldOwner } from './context';

export function buildPatch(c: UpdateCtx): StructPatch {
  const { st, classes, kept, lost, comps } = c;
  const removed: SInfo[] = [];
  const removedIds = new Set<number>();
  const rm = (id: number) => {
    if (removedIds.has(id)) return;
    removedIds.add(id);
    removed.push(st.byId.get(id)!);
  };
  for (const k of lost) rm(k);
  for (const cl of classes) for (const g of cl.gs) rm(g);
  for (const k of kept) rm(k.old.id);
  const added = [...classes.map((cl) => cl.info), ...kept.map((k) => k.info)];
  const own = new Map<number, [number, number]>();
  for (const [bk, info] of c.brickInfo) {
    const m = Math.max(info.ol.frags.length, info.nl.frags.length);
    for (let f = 0; f < m; f++) own.set(fragId(bk, f), [f < info.ol.frags.length ? oldOwner(c, bk, f) : -1, -1]);
  }
  for (const s of added)
    for (const [bk, fis] of s.bricks)
      for (const f of fis) {
        const id = fragId(bk, f);
        const e = own.get(id);
        if (e) e[1] = s.id;
        else own.set(id, [st.owner.get(id) ?? -1, s.id]);
      }
  const patch: StructPatch = {
    before: removed,
    after: added,
    orderBefore: c.prevOrder,
    orderAfter: comps,
    keySeqBefore: c.keySeqBefore,
    keySeqAfter: st.keySeq,
    own: [...own].map(([f, [b, a]]) => [f, b, a]),
    bytes: 0,
  };
  patch.bytes = patch.own.length * 24 + (patch.before.length + patch.after.length) * 200 + (comps.length + c.prevOrder.length) * 8;
  return patch;
}
