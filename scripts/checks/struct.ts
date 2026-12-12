// check struct（plan v25 工作包 1.3）：增量更新後的結構分組＝用同一張磚表從頭 st.build 的分組
// （每個結構的片段集合、mat、count、bbox 相同；名字不比，名字有延續規則）。
import type { Doc } from '../../src/core/doc';
import { Structures } from '../../src/core/struct/graph';
import { checkInvariants } from '../../src/core/history/history';
import { type Model, act, loadDoc, matName, randomAction } from './cases';
import { ok, pass, rng, section } from './util';

/** 增量的分組和從頭建的分組是否相同；回傳第一個不同的地方（空字串＝相同）。 */
export function samePartition(doc: Doc): string {
  const prev = doc.pool.onFree;
  const fresh = new Structures(doc.pool, matName);
  try {
    fresh.build(doc.cur);
  } finally {
    doc.pool.onFree = prev;
  }
  const inc = doc.st;
  if (inc.owner.size !== fresh.owner.size) return `片段數 增量 ${inc.owner.size} 重建 ${fresh.owner.size}`;
  const map = new Map<number, number>();
  for (const [f, id] of inc.owner) {
    const fid = fresh.owner.get(f);
    if (fid === undefined) return `片段 ${f} 在重建裡沒有`;
    const m = map.get(id);
    if (m === undefined) map.set(id, fid);
    else if (m !== fid) return `增量的結構 ${inc.byId.get(id)?.comp.key} 在重建裡分成兩個`;
  }
  if (new Set(map.values()).size !== map.size) return '重建的一個結構在增量裡分成兩個';
  if (map.size !== fresh.byId.size || map.size !== inc.byId.size || inc.order.length !== inc.byId.size) return `結構數 增量 ${inc.byId.size}（清單 ${inc.order.length}）重建 ${fresh.byId.size}`;
  for (const [id, fid] of map) {
    const a = inc.byId.get(id)!.comp;
    const b = fresh.byId.get(fid)!.comp;
    if (a.mat !== b.mat || a.count !== b.count || JSON.stringify(a.bbox) !== JSON.stringify(b.bbox)) return `${a.key}：增量 ${a.mat}/${a.count}/${JSON.stringify(a.bbox)} 重建 ${b.mat}/${b.count}/${JSON.stringify(b.bbox)}`;
  }
  return '';
}

function randomRun(name: string, model: Model, seed: number, steps: number) {
  section(`struct：增量＝從頭建（${name}，${steps} 步）`);
  const doc = loadDoc(model);
  const R = rng(seed);
  let bad = '';
  const t = performance.now();
  let n = 0;
  for (let s = 1; s <= steps && !bad; s++) {
    const a = randomAction(doc, R, s);
    const r = act(doc, a);
    if (!r.changed) continue;
    n++;
    const d = samePartition(doc);
    if (d) bad = `第 ${s} 步 ${JSON.stringify(a)}：${d}`;
    // 隔幾步也比一次復原後的
    if (!bad && s % 10 === 0) {
      act(doc, { t: 'undo' });
      const du = samePartition(doc);
      if (du) bad = `第 ${s} 步復原後：${du}`;
      act(doc, { t: 'redo' });
    }
    checkInvariants(doc.pool, doc.scen);
  }
  if (ok(!bad, `${name}：${bad}`)) pass(`${n} 個有改變的步驟，每一步的分組、mat、count、bbox 都和從頭建的相同（${((performance.now() - t) / 1000).toFixed(1)} s）`);
}

export function run(_args: string[]) {
  section('struct：載入時');
  for (const m of [
    { demo: 1, scale: 1 },
    { demo: 2, scale: 1 },
  ] as Model[]) {
    const doc = loadDoc(m);
    const d = samePartition(doc);
    if (ok(!d, `demo ${m.demo}：${d}`)) pass(`demo ${m.demo} ×1：${doc.st.order.length} 個結構`);
  }
  randomRun('簡單範例 ×1', { demo: 1, scale: 1 }, 303, 60);
  randomRun('複雜範例 ×1', { demo: 2, scale: 1 }, 404, 60);
}
