// 試算（plan v24 §3.6）：只回「這一步會帶動誰」與「內縮幾格會消失」，不預先算「最多幾格」。不寫回。
import type { Doc } from '../doc';
import { type Vec3, B, BS, axisOf, bkeyVec } from '../types';
import { Overlay } from './overlay';
import { posA, rowKey } from './axis';
import { pushCuts, releaseRows } from './cuts';
import { type MoveOp, runSync, tagSelection } from './engine';

export interface ProbeQuery {
  keys: string[];
  kind: MoveOp['kind'];
  dir?: Vec3;
}

export interface ProbeResult {
  /** push：第一格會跟著移動的結構（key）。 */
  follow: string[];
  /** push：內縮滿這麼多格，選到的結構（其中一個）會整個消失。 */
  vanishAt?: number;
}

export function probe(doc: Doc, q: ProbeQuery): ProbeResult {
  if (q.kind !== 'push' || !q.dir) return { follow: [] };
  const dir = q.dir;
  const a = axisOf(dir);
  const s = dir[a] > 0 ? 1 : -1;
  const st = doc.st;
  const t = doc.cur;
  const keys = [...new Set(q.keys)];
  const selfIds = new Set(keys.map((k) => st.idOfKey(k)));
  const follow = new Set<number>();
  for (const key of keys) {
    const ov = new Overlay(doc.pool, t);
    const { tags, ids } = tagSelection(ov, st, [key]);
    if (!tags.length) continue;
    const rows = runSync(pushCuts(ov, tags[0], a, s));
    // 每一排從切口（旁邊的排）或切口外一格（結構的排）走到停下的地方：走過的結構都會跟著動
    const end = edgeOf(ov, a, s);
    for (const r of rows.order) {
      const u = (r % 65536) - 32768;
      const w = Math.floor(r / 65536) - 32768;
      const c = rows.all.get(r)!;
      const [cx, cy, cz] = posA(a, c, u, w);
      const cid = st.structAt(t, cx, cy, cz);
      if (cid !== ids[0] && cid >= 0) follow.add(cid);
      for (let p = c + s; s > 0 ? p <= end : p >= end; p += s) {
        const [x, y, z] = posA(a, p, u, w);
        const id = st.structAt(t, x, y, z);
        if (id === ids[0]) break;
        if (id >= 0) follow.add(id);
      }
    }
    releaseRows(rows);
  }
  for (const id of selfIds) follow.delete(id);
  return { follow: [...follow].map((id) => st.byId.get(id)!.comp.key), ...vanish(doc, keys, a) };
}

const edgeOf = (ov: Overlay, a: number, s: number) => {
  const b = ov.bounds;
  const lo = a === 0 ? b.x0 : a === 1 ? b.y0 : b.z0;
  const hi = a === 0 ? b.x1 : a === 1 ? b.y1 : b.z1;
  return s > 0 ? hi : lo;
};

/** 選到的每個結構內縮幾格會整個消失（每一排一步拿掉一格：最厚的那一排有幾格）；取最小的。 */
function vanish(doc: Doc, keys: string[], a: number): { vanishAt?: number } {
  const st = doc.st;
  const mask = new Uint8Array(BS);
  let min = Infinity;
  for (const key of keys) {
    const id = st.idOfKey(key);
    if (id < 0) continue;
    const per = new Map<number, number>();
    for (const bk of st.byId.get(id)!.bricks.keys()) {
      st.maskIn(doc.cur, id, bk, mask);
      const [bx, by, bz] = bkeyVec(bk);
      for (let i = 0; i < BS; i++) {
        if (!mask[i]) continue;
        const x = bx * B + (i & 15);
        const y = by * B + ((i >> 4) & 15);
        const z = bz * B + (i >> 8);
        const r = a === 0 ? rowKey(y, z) : a === 1 ? rowKey(x, z) : rowKey(x, y);
        per.set(r, (per.get(r) ?? 0) + 1);
      }
    }
    let max = 0;
    for (const n of per.values()) if (n > max) max = n;
    if (max && max < min) min = max;
  }
  return min === Infinity ? {} : { vanishAt: min };
}

