// check struct（plan v25 工作包 1.3）：增量更新後的結構分組＝用同一張磚表從頭 st.build 的分組
// （每個結構的片段集合、mat、count、bbox 相同；名字不比，名字有延續規則）。
import type { Doc } from '../../src/core/doc';
import { fragId } from '../../src/core/struct/graph';
import { flags } from '../../src/core/flags';
import { testHooks } from '../../src/core/testHooks';
import { verifySteps } from '../../src/core/struct/verify';
import { Owner } from '../../src/core/worker/owner';
import { InlinePool } from '../../src/core/worker/pool';
import { inlinePair } from '../../src/core/worker/transport';
import { VoxelClient } from '../../src/core/client';
import { MATERIALS } from '../../src/core/demo';
import { checkInvariants } from '../../src/core/history/history';
import { type Action, type Model, DIRS, act, loadDoc, randomAction } from './cases';
import { readBox } from '../../src/core/store/table';
import { isPending } from '../../src/core/doc';
import { type MoveOp, blockKey, runOp, runSync } from '../../src/core/edit/engine';
import { updateStats, updateStructures } from '../../src/core/struct/update';
import type { Vec3 } from '../../src/core/types';
import { eqBytes, ok, pass, rng, section } from './util';

/** 增量的分組和從頭建的分組是否相同；回傳第一個不同的地方（空字串＝相同）。plan v26 W3 起用 src/core/struct/verify.ts。 */
export function samePartition(doc: Doc): string {
  return runSync(verifySteps(doc)).detail;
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

export async function run() {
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
  voteCheck('簡單範例 ×1', { demo: 1, scale: 1 }, 505, 30);
  voteCheck('複雜範例 ×1', { demo: 2, scale: 1 }, 606, 30);
  voteCheck('簡單範例 ×3', { demo: 1, scale: 3 }, 707, 6);
  breakCheck();
  repairCheck();
  await ownerRepairCheck();
}

/** 擁有者接線（同一條執行緒、InlinePool）：弄壞 → 閒置對答案 → structCheck 不一致 → 自動修正 → structCheck ok；選取的 key 留著、結構清單整份重送。 */
async function ownerRepairCheck() {
  section('struct：擁有者自動修正（plan v26 W3）');
  const saved = { structVerify: flags.structVerify, structVerifyIdleMs: flags.structVerifyIdleMs };
  flags.structVerify = true;
  flags.structVerifyIdleMs = 50;
  const [cp, op] = inlinePair();
  const owner = new Owner(op, { shared: false, makePool: (slots) => new InlinePool(slots) });
  op.post({ ready: { shared: false, helpers: 0 } });
  const c = new VoxelClient(cp);
  try {
    await c.ready;
    const checks: { version: number; ok: boolean; detail: string }[] = [];
    let full = 0;
    c.on('structCheck', (e) => checks.push(e));
    c.on('structs', (e) => (e.full ? full++ : 0));
    await c.load({ demo: 1 }, MATERIALS);
    await c.idle();
    const doc = (owner as unknown as { doc: Doc }).doc;
    const key = c.structs().reduce((a, b) => (b.count > a.count ? b : a)).key;
    c.setView({ book: 'cur', hidden: [], selection: [key] });
    await c.apply({ kind: 'translate', keys: [key], dir: [1, 0, 0], n: 1 });
    await c.idle();
    // 等這個版本驗過（ok）
    const wait = async (pred: () => boolean) => {
      for (let t = 0; t < 400 && !pred(); t++) await new Promise((r) => setTimeout(r, 10));
      return pred();
    };
    const v = c.version;
    await wait(() => checks.some((x) => x.version === v));
    const okBefore = checks.find((x) => x.version === v)?.ok;
    // 弄壞，讓同一個版本再驗一次
    const broken = splitOne(doc);
    const n0 = checks.length;
    const f0 = full;
    (owner as unknown as { verifiedVersion: number }).verifiedVersion = -1;
    await (owner as unknown as { maybeVerify(): Promise<void> }).maybeVerify();
    await wait(() => checks.length >= n0 + 2 && full > f0);
    const [bad, fixed] = checks.slice(n0);
    const sel = (owner as unknown as { selIds: Set<number> }).selIds;
    const selKey = [...sel].map((id) => doc.st.byId.get(id)?.comp.key);
    const after = runSync(verifySteps(doc));
    if (
      ok(
        okBefore === true && bad && !bad.ok && fixed?.ok && after.ok && full > f0 && selKey.length === 1 && selKey[0] === key && c.structs().some((x) => x.key === broken) === (broken === key),
        `之前 ${okBefore}；弄壞後 ${bad ? `ok=${bad.ok} ${bad.detail}` : '沒收到'}；修正後 ${fixed ? `ok=${fixed.ok} ${fixed.detail}` : '沒收到'}；整份重送 ${full - f0} 次；選取 ${selKey.join(',')}（原本 ${key}）`,
      )
    )
      pass(`弄壞後閒置對答案：收到不一致（${bad.detail}）→ 自動修正 → 收到 ok；結構清單整份重送，選取的 ${key} 留著`);
  } finally {
    Object.assign(flags, saved);
    c.dispose();
  }
}

/** 測試專用：把 doc.st 的一個結構拆成兩個（片段最多的那個，一半的片段改歸新結構 broken）。回傳被拆的 key。 */
function splitOne(doc: Doc): string {
  const st = doc.st;
  const s = [...st.byId.values()].reduce((a, b) => (b.bricks.size > a.bricks.size ? b : a));
  const half = [...s.bricks.keys()].slice(0, Math.floor(s.bricks.size / 2));
  const nid = st.nextId++;
  const bricks = new Map(half.map((bk) => [bk, s.bricks.get(bk)!]));
  for (const bk of half) s.bricks.delete(bk);
  st.byId.set(nid, { id: nid, comp: { ...s.comp, key: 'broken', count: 1 }, bricks, first: s.first });
  st.order.push(nid);
  for (const [bk, fis] of bricks) for (const fi of fis) st.owner.set(fragId(bk, fi), nid);
  return s.comp.key;
}

/** 測試專用：同材質的兩個結構，第二個的片段全部改歸第一個。回傳 [留下的 key, 被併掉的 key]。 */
function mergeTwo(doc: Doc): [string, string] {
  const st = doc.st;
  const byMat = new Map<number, number[]>();
  for (const id of st.order) byMat.set(st.byId.get(id)!.comp.mat, [...(byMat.get(st.byId.get(id)!.comp.mat) ?? []), id]);
  const pair = [...byMat.values()].find((ids) => ids.length >= 2)!;
  // 留下大的那個（修正時 key 照投票給格數最多的那一塊：留下的 key 應該回到原本的位置）
  const [a, b] = pair
    .slice(0, 2)
    .map((id) => st.byId.get(id)!)
    .sort((p, q) => q.comp.count - p.comp.count);
  for (const [bk, fis] of b.bricks) {
    a.bricks.set(bk, [...(a.bricks.get(bk) ?? []), ...fis]);
    for (const fi of fis) st.owner.set(fragId(bk, fi), a.id);
  }
  st.byId.delete(b.id);
  st.order = st.order.filter((id) => id !== b.id);
  return [a.comp.key, b.comp.key];
}

const voxels = (doc: Doc) => {
  const box = doc.content();
  return { box: JSON.stringify(box), data: box ? readBox(doc.pool, doc.cur, box) : new Uint8Array(0) };
};
const compOf = (doc: Doc, key: string) => {
  const c = doc.st.list().find((x) => x.key === key);
  return c ? `${c.mat}/${c.count}/${JSON.stringify(c.bbox)}` : '沒有';
};

/** plan v26 W3（原計畫 5.4）：弄壞後自動修正 → 比對一致；選取的 key 不變；復原 3 步、重做 3 步仍一致，體素和沒弄壞的相同。 */
function repairCheck() {
  section('struct：弄壞後自動修正，復原重做仍一致（plan v26 W3）');
  for (const [m, kind] of [
    [{ demo: 1, scale: 1 }, 'split'],
    [{ demo: 1, scale: 1 }, 'merge'],
    [{ demo: 2, scale: 1 }, 'split'],
    [{ demo: 2, scale: 1 }, 'merge'],
  ] as [Model, 'split' | 'merge'][]) {
    const A = loadDoc(m);
    const B = loadDoc(m);
    const R = rng(900 + m.demo);
    // 先做 5 步（同一串），讓歷史裡有東西
    for (let s = 1; s <= 5; s++) {
      const a = randomAction(A, R, s, { onlyMoves: true });
      act(A, a);
      act(B, a);
    }
    const key = kind === 'split' ? splitOne(A) : mergeTwo(A)[0];
    const broke = runSync(verifySteps(A));
    A.repairStructs();
    const fixed = runSync(verifySteps(A));
    let bad = '';
    if (broke.ok) bad = '弄壞之後沒抓到';
    else if (!fixed.ok) bad = `修正後仍不一致：${fixed.detail}`;
    else if (compOf(A, key) !== compOf(B, key)) bad = `選取的 ${key} 修正後 ${compOf(A, key)}，沒弄壞的 ${compOf(B, key)}`;
    const seq: Action[] = [{ t: 'undo' }, { t: 'undo' }, { t: 'undo' }, { t: 'redo' }, { t: 'redo' }, { t: 'redo' }];
    for (const a of seq) {
      if (bad) break;
      act(A, a);
      act(B, a);
      const r = runSync(verifySteps(A));
      const va = voxels(A);
      const vb = voxels(B);
      if (!r.ok) bad = `${a.t} 之後不一致：${r.detail}`;
      else if (va.box !== vb.box || !eqBytes(va.data, vb.data)) bad = `${a.t} 之後體素和沒弄壞的不同`;
      checkInvariants(A.pool, A.scen);
    }
    // 之後照常做下一步
    if (!bad) {
      const a = randomAction(A, R, 6, { onlyMoves: true });
      act(A, a);
      act(B, a);
      const r = runSync(verifySteps(A));
      if (!r.ok) bad = `修正後再做一步：${r.detail}`;
      else if (!eqBytes(voxels(A).data, voxels(B).data)) bad = '修正後再做一步：體素不同';
    }
    if (ok(!bad, `demo ${m.demo} ${kind}：${bad}`)) pass(`demo ${m.demo} ${kind === 'split' ? '拆成兩個' : '兩個併成一個'}：抓到（${broke.detail}）→ 修正後一致，${key} 和沒弄壞的相同；復原 3、重做 3、再做一步，每一步都一致、體素相同`);
  }
}

/** plan v26 W3：測試專用的方式把 doc.st 弄壞（拆成兩個、兩個併成一個），verifySteps 要回報不一致並指出是哪個結構。 */
function breakCheck() {
  section('struct：弄壞名牌，對答案要抓得到（plan v26 W3）');
  for (const m of [
    { demo: 1, scale: 1 },
    { demo: 2, scale: 1 },
  ] as Model[]) {
    // 拆：片段最多的結構，一半的片段改歸一個新結構
    {
      const doc = loadDoc(m);
      const st = doc.st;
      const s = [...st.byId.values()].reduce((a, b) => (b.bricks.size > a.bricks.size ? b : a));
      const half = [...s.bricks.keys()].slice(0, Math.floor(s.bricks.size / 2));
      const nid = st.nextId++;
      const bricks = new Map(half.map((bk) => [bk, s.bricks.get(bk)!]));
      for (const bk of half) s.bricks.delete(bk);
      st.byId.set(nid, { id: nid, comp: { ...s.comp, key: 'broken' }, bricks, first: s.first });
      st.order.push(nid);
      for (const [bk, fis] of bricks) for (const fi of fis) st.owner.set(fragId(bk, fi), nid);
      const r = runSync(verifySteps(doc));
      if (ok(!r.ok && r.detail.includes(s.comp.key) && r.detail.includes('broken'), `demo ${m.demo} 拆成兩個：${r.ok ? '沒抓到' : r.detail}`)) pass(`demo ${m.demo} 把 ${s.comp.key} 拆成兩個：${r.detail}`);
    }
    // 併：同材質的兩個結構，第二個的片段全部改歸第一個
    {
      const doc = loadDoc(m);
      const st = doc.st;
      const byMat = new Map<number, number[]>();
      for (const s of st.byId.values()) byMat.set(s.comp.mat, [...(byMat.get(s.comp.mat) ?? []), s.id]);
      const pair = [...byMat.values()].find((ids) => ids.length >= 2)!;
      const [a, b] = pair.map((id) => st.byId.get(id)!);
      for (const [bk, fis] of b.bricks) {
        a.bricks.set(bk, [...(a.bricks.get(bk) ?? []), ...fis]);
        for (const fi of fis) st.owner.set(fragId(bk, fi), a.id);
      }
      st.byId.delete(b.id);
      st.order = st.order.filter((id) => id !== b.id);
      const r = runSync(verifySteps(doc));
      if (ok(!r.ok && r.detail.includes(a.comp.key), `demo ${m.demo} 兩個併成一個：${r.ok ? '沒抓到' : r.detail}`)) pass(`demo ${m.demo} 把 ${b.comp.key} 併進 ${a.comp.key}：${r.detail}`);
    }
  }
}

/** plan v25 工作包 6.4：同一步分別用成對計數與逐格兩種投票路徑，傳給 nameByVotes 的 votes 陣列完全相同。 */
function voteCheck(name: string, model: Model, seed: number, steps: number) {
  section(`struct：平移投票 成對＝逐格（${name}，${steps} 步平移）`);
  const doc = loadDoc(model);
  const R = rng(seed);
  let bad = '';
  let n = 0;
  let pairs = 0;
  let cells = 0;
  const t = performance.now();
  try {
    for (let s = 1; s <= steps && !bad; s++) {
      const comps = doc.st.list().filter((c) => c.count > 20);
      if (!comps.length) break;
      const keys = R.next() < 0.2 ? [...new Set([R.pick(comps).key, R.pick(comps).key])] : [R.pick(comps).key];
      const dir = R.pick(DIRS);
      const op: MoveOp = { kind: 'translate', keys, dir, n: R.int(1, 3) };
      const { ov, tags, ids } = doc.overlay(keys);
      const rep = runSync(runOp(ov, op, tags, tags.map(() => true)));
      const pc = doc.beginCommit(ov, op, rep.done, blockKey(doc.st, ov, rep.stop), ids);
      if (!isPending(pc)) continue;
      const move = { ids: new Set(ids), shift: dir.map((v) => v * rep.done) as Vec3 };
      const seq = doc.st.keySeq;
      const nid = doc.st.nextId;
      const got: string[] = [];
      for (const p of [true, false]) {
        flags.votePairs = p;
        testHooks.onVotes = (v) => got.push(JSON.stringify(v));
        doc.st.keySeq = seq;
        doc.st.nextId = nid;
        runSync(updateStructures(doc.st, doc.cur, pc.table, pc.changes, move));
        if (p) pairs += updateStats.votePairs;
        else cells += updateStats.voteCells;
      }
      flags.votePairs = true;
      testHooks.onVotes = null;
      doc.st.keySeq = seq;
      doc.st.nextId = nid;
      if (got.length !== 2 || got[0] !== got[1]) bad = `第 ${s} 步 ${JSON.stringify(op)}：votes 不同（${got.length} 次）`;
      pc.finish(runSync(pc.structs()));
      n++;
      const d = samePartition(doc);
      if (!bad && d) bad = `第 ${s} 步之後分組：${d}`;
    }
  } finally {
    flags.votePairs = true;
    testHooks.onVotes = null;
  }
  if (ok(!bad, `${name}：${bad}`)) pass(`${n} 步平移（含多選），votes 陣列完全相同（成對 ${pairs.toLocaleString()} 票、逐格 ${cells.toLocaleString()} 格；${((performance.now() - t) / 1000).toFixed(1)} s）`);
}

