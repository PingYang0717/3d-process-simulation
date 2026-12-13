// 名牌自動修正（plan v26 W3，原計畫 5.4）：把名牌換成從頭重建的分組，名字照 nameByVotes 沿用。
// 結果是一個「整份換掉」的 StructPatch（before＝目前全部、after＝重建的全部），st.reapply 套上。
// 也用在名牌補丁過期的那一步復原／重做：表換了之後從頭重建，換掉的磚逐格投票、其他磚的片段直接對應。
import { type BrickTable, forEachBrick } from '../store/table';
import { bkey } from '../types';
import { type StructPatch, Structures, fragId } from './graph';
import { type SlotLabels, fragAt, makeLabels } from './local';
import { nameByVotes } from './names';

/** 換掉的一塊磚：pre＝st 目前描述的那一版的槽位，post＝表 t 裡的槽位。 */
export interface RebuildChange {
  brick: [number, number, number];
  pre: number;
  post: number;
}

const NO_FRAGS: SlotLabels = makeLabels(null, []);

/**
 * 從頭重建 t 的分組，名字從 st 目前的名牌沿用。changed＝st 描述的表到 t 換掉的磚（null＝同一張表）。
 * 不改 st 的分組（只會動 st.nextId、st.keySeq 與磚內名牌快取）；回傳的補丁由呼叫端 reapply。
 */
export function rebuildPatch(st: Structures, t: BrickTable, changed: RebuildChange[] | null): StructPatch {
  const fresh = Structures.view(st);
  fresh.nextId = st.nextId;
  fresh.build(t);
  st.nextId = fresh.nextId;
  const labels = (code: number) => (code === -1 ? NO_FRAGS : st.labelsOf(code));
  const prevList = st.order.map((id) => st.byId.get(id)!);
  const freshList = fresh.order.map((id) => fresh.byId.get(id)!);
  const oIdx = new Map(prevList.map((s, i) => [s.id, i]));
  const nIdx = new Map(freshList.map((s, i) => [s.id, i]));
  // 票：[新, 舊, 格數]，同一對累加（依第一次出現的順序）
  const acc = new Map<number, [number, number, number]>();
  const vote = (n: number | undefined, o: number | undefined, c: number) => {
    if (n === undefined || o === undefined || !c) return;
    const k = n * 1048576 + o;
    const e = acc.get(k);
    if (e) e[2] += c;
    else acc.set(k, [n, o, c]);
  };
  const changedSet = new Set((changed ?? []).map((c) => bkey(...c.brick)));
  forEachBrick(t, (bx, by, bz, code) => {
    if (code === -1) return;
    const bk = bkey(bx, by, bz);
    if (changedSet.has(bk)) return;
    // 沒換的磚：片段編號在兩邊相同
    labels(code).frags.forEach((f, fi) => {
      const id = fragId(bk, fi);
      vote(nIdx.get(fresh.owner.get(id)!), oIdx.get(st.owner.get(id)!), f.count);
    });
  });
  for (const c of changed ?? []) {
    const bk = bkey(...c.brick);
    const lo = labels(c.pre);
    const ln = labels(c.post);
    if (!lo.frags.length || !ln.frags.length) continue;
    // 換掉的磚：逐格看「舊片段 → 新片段」，同一對先在磚裡加總
    const pair = new Map<number, number>();
    for (let i = 0; i < 4096; i++) {
      const of = fragAt(lo, i);
      if (of < 0) continue;
      const nf = fragAt(ln, i);
      if (nf < 0) continue;
      const k = of * 4096 + nf;
      pair.set(k, (pair.get(k) ?? 0) + 1);
    }
    for (const [k, n] of pair) vote(nIdx.get(fresh.owner.get(fragId(bk, k % 4096))!), oIdx.get(st.owner.get(fragId(bk, Math.floor(k / 4096)))!), n);
  }
  const keySeqBefore = st.keySeq;
  const named = nameByVotes(
    prevList.map((s) => s.comp),
    freshList.map((s) => s.comp),
    [...acc.values()],
    st.matName,
    () => `c${st.keySeq++}`,
  );
  freshList.forEach((s, i) => {
    s.comp.key = named[i].key;
    s.comp.label = named[i].label;
  });
  // 清單順序：沿用名字的放在舊的位置，新的接在後面
  const pos = new Map(prevList.map((s, i) => [s.comp.key, i]));
  const slots: number[] = new Array(prevList.length).fill(-1);
  const extra: number[] = [];
  for (const s of freshList) {
    const p = pos.get(s.comp.key);
    if (p !== undefined && slots[p] < 0) slots[p] = s.id;
    else extra.push(s.id);
  }
  const orderAfter = [...slots.filter((id) => id >= 0), ...extra];
  const own: [number, number, number][] = [];
  for (const [f, b] of st.owner) {
    const a = fresh.owner.get(f) ?? -1;
    if (a !== b) own.push([f, b, a]);
  }
  for (const [f, a] of fresh.owner) if (!st.owner.has(f)) own.push([f, -1, a]);
  return {
    before: prevList,
    after: freshList,
    orderBefore: st.order.slice(),
    orderAfter,
    keySeqBefore,
    keySeqAfter: st.keySeq,
    own,
    bytes: own.length * 24 + (prevList.length + freshList.length) * 200,
  };
}
