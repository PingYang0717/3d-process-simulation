// 階段 2、3：哪些結構被碰到（touched），以及相連要用的節點。
import { brickAt } from '../../store/table';
import { type Box, B, bkey } from '../../types';
import { fragId, globalBox } from '../graph';
import { type UpdateCtx, oldOwner } from './context';

/** 階段 2：touched＝R 外擴一格裡有格子的結構（舊的表）。 */
export function findTouched(c: UpdateCtx) {
  const { st, before, touched } = c;
  const R = c.R!;
  const ex: Box = { x0: R.x0 - 1, y0: R.y0 - 1, z0: R.z0 - 1, x1: R.x1 + 1, y1: R.y1 + 1, z1: R.z1 + 1 };
  for (let bz = ex.z0 >> 4; bz <= ex.z1 >> 4; bz++)
    for (let by = ex.y0 >> 4; by <= ex.y1 >> 4; by++)
      for (let bx = ex.x0 >> 4; bx <= ex.x1 >> 4; bx++) {
        const code = brickAt(before, bx, by, bz);
        if (code === -1) continue;
        const l = st.labelsOf(code);
        const bk = bkey(bx, by, bz);
        l.frags.forEach((f, fi) => {
          const o = oldOwner(c, bk, fi);
          if (o < 0 || touched.has(o)) return;
          const g = globalBox(bx, by, bz, f.box);
          const x0 = Math.max(g.x0, ex.x0);
          const x1 = Math.min(g.x1, ex.x1);
          const y0 = Math.max(g.y0, ex.y0);
          const y1 = Math.min(g.y1, ex.y1);
          const z0 = Math.max(g.z0, ex.z0);
          const z1 = Math.min(g.z1, ex.z1);
          if (x0 > x1 || y0 > y1 || z0 > z1) return;
          if (!l.local) return void touched.add(o);
          for (let z = z0; z <= z1; z++)
            for (let y = y0; y <= y1; y++)
              for (let x = x0; x <= x1; x++)
                if (l.local[(((z & 15) << 4) + (y & 15)) * B + (x & 15)] === fi + 1) {
                  touched.add(o);
                  return;
                }
        });
      }
}

/** 節點的編號（沒有就新增）：key＝新片段的 fragId，或 -結構編號。 */
function node(c: UpdateCtx, key: number) {
  let n = c.nodeIdx.get(key);
  if (n === undefined) {
    n = c.nodeKeys.length;
    c.nodeIdx.set(key, n);
    c.nodeKeys.push(key);
  }
  return n;
}
const structNode = (c: UpdateCtx, id: number) => node(c, -id);

/** 節點的查法（新的表）：換掉的磚＝片段；沒換的磚＝ lost 的片段或那個結構。 */
export function nodeOfNew(c: UpdateCtx, bk: number, fi: number, create: boolean): number {
  if (fi < 0) return -1;
  if (c.changed.has(bk)) return c.nodeIdx.get(fragId(bk, fi)) ?? -1;
  const o = oldOwner(c, bk, fi);
  if (o < 0) return -1;
  if (c.lost.has(o)) return c.nodeIdx.get(fragId(bk, fi)) ?? -1;
  return create ? structNode(c, o) : (c.nodeIdx.get(-o) ?? -1);
}

/** 階段 3：節點＝換掉的磚的新片段（各自一個）、lost 結構在沒換的磚裡的片段（各自一個）、其他結構（整個一個）。 */
export function buildNodes(c: UpdateCtx) {
  const { st, lost, freshFrag, unions } = c;
  // 新片段 → 節點；材質沒變的一對：舊的屬於 lost＝新的，其他結構的＝接回那個結構；材質變了＝新的
  for (const [bk, info] of c.brickInfo) {
    const { ol, nl, own, pairs } = info;
    nl.frags.forEach((_, fi) => node(c, fragId(bk, fi)));
    for (const key of pairs.keys()) {
      const of = Math.floor(key / 65536) - 1;
      const nf = (key % 65536) - 1;
      if (nf < 0) continue;
      const nid = fragId(bk, nf);
      if (of < 0 || ol.frags[of].mat !== nl.frags[nf].mat) {
        freshFrag.add(nid);
        continue;
      }
      const o = own[of];
      if (o < 0 || lost.has(o)) freshFrag.add(nid);
      else unions.push([node(c, nid), structNode(c, o)]);
    }
  }
  // lost 結構在沒換的磚裡的片段
  for (const k of c.changed.keys()) c.active.add(k);
  for (const o of lost) {
    const s = st.byId.get(o)!;
    for (const [bk, fis] of s.bricks) {
      if (c.changed.has(bk)) continue;
      c.active.add(bk);
      for (const fi of fis) {
        node(c, fragId(bk, fi));
        freshFrag.add(fragId(bk, fi));
      }
    }
  }
  for (const k of c.touched) if (!lost.has(k)) structNode(c, k);
}
