// 量測（plan v25 工作包 1.4、plan v26 W0、plan v27 第 3.3 節）：npm run bench -- step|mesh|yield|segments|drag|commit|stable [scale] [--demo 1|2] [--tag 名稱] [--prefix 版本]
// 結果寫入 bench/results/<prefix>-<tag>-<子命令>[-d2]-x<scale>.json（prefix 預設 v27、tag 預設 cur；改前基準用 --tag before）。
// stable：名牌更新時間穩不穩（plan v27 第 3.3 節）：同一個操作連做 14 次（每次做完復原），以及幾種操作交錯，印出名牌各階段每一次的時間。
// segments：每個結構往六個方向逐格外推（或 --shrink 內縮）8 格，記下「要動的排」在第幾格換了（W4 的標準答案）。
// drag：真的擁有者與幫手（worker_threads），模擬一次拖曳；--legacy＝每格都送（改前的前端），否則手停才送（W1）。
import { mkdirSync, writeFileSync } from 'node:fs';
import { type Doc, isPending } from '../src/core/doc';
import { type MoveOp, runOp, runSync, blockKey } from '../src/core/edit/engine';
import { labelBrick } from '../src/core/struct/local';
import { posA, rowU, rowW } from '../src/core/edit/axis';
import { type Rows, pushCuts, releaseRows, rowStats } from '../src/core/edit/cuts';
import type { Overlay } from '../src/core/edit/overlay';
import { unitStep } from '../src/core/edit/engine';
import { axisOf } from '../src/core/types';
import { candidateTiles, chunkCodes, chunkSkippable, chunkTableCells } from '../src/core/mesh/faces';
import { chunkKey, chunkVec, greedyChunk } from '../src/core/mesh/greedy';
import { MeshPlanner, chunkSizeFor } from '../src/core/mesh/planner';
import { updateStats } from '../src/core/struct/update';
import type { MoveKind, Vec3 } from '../src/core/types';
import { BENCH_OPS, DIRS, firstOfMat, loadDoc, volumeOf } from './checks/cases';
import { commit, drag } from './bench-drag';
import { probe } from '../src/core/edit/probe';

const args = process.argv.slice(2);
const flag = (name: string, def: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const pos = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
const sub = pos[0] ?? 'step';
const scale = Number(pos[1] ?? 3);
const demo = Number(flag('demo', '1')) as 1 | 2;
const tag = flag('tag', 'cur');
const prefix = flag('prefix', 'v27');
const reps = Number(flag('reps', '3'));
const median = (a: number[]) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
const r1 = (v: number) => Math.round(v * 10) / 10;

type BenchOp = { name: string; mat: number; rank?: number; op: Omit<MoveOp, 'keys'> };
/** 複雜範例的操作（plan v26 W0）：rank＝同材質裡依格數排第幾大（0＝最大）；mat 0＝所有結構裡最大的。 */
export const COMPLEX_OPS: BenchOp[] = [
  { name: '最大結構 外推 8', mat: 0, op: { kind: 'push', dir: [0, -1, 0], n: 8 } },
  { name: '最大結構 平移 8', mat: 0, op: { kind: 'translate', dir: [1, 0, 0], n: 8 } },
  { name: '最大結構 內縮 4', mat: 0, op: { kind: 'push', dir: [0, -1, 0], n: -4 } },
];
const SIMPLE_EXTRA: BenchOp[] = [{ name: 'fin 側面外推 8', mat: 3, op: { kind: 'push', dir: [1, 0, 0], n: 8 } }];
const OPS: BenchOp[] = demo === 2 ? [...COMPLEX_OPS, ...extraComplex()] : [...BENCH_OPS, ...SIMPLE_EXTRA];
function extraComplex(): BenchOp[] {
  // 「每一格都換排」的操作：由 segments 挑出（材質、第幾大、方向），用 --churn mat,rank,dx,dy,dz 指定
  const c = flag('churn', '');
  if (!c) return [];
  const [mat, rank, dx, dy, dz] = c.split(',').map(Number);
  return [{ name: `每格換排 外推 8（材質 ${mat} 第 ${rank} 大）`, mat, rank, op: { kind: 'push', dir: [dx, dy, dz], n: 8 } }];
}
function keyOf(doc: Doc, mat: number, rank = 0) {
  const cs = doc.st.list().filter((c) => (mat ? c.mat === mat : c.mat !== 0));
  if (mat && rank === 0 && !flag('churn', '')) return firstOfMat(doc, mat);
  return [...cs].sort((p, q) => q.count - p.count)[rank].key;
}
function opOf(doc: Doc, b: BenchOp) {
  return { ...b.op, keys: [b.mat === 0 || b.rank !== undefined ? keyOf(doc, b.mat, b.rank ?? 0) : firstOfMat(doc, b.mat)] };
}

/**
 * 照 owner 的順序做一步（plan v25 工作包 6.2）：規則 → beginCommit → 換掉的磚有 512 塊以上還沒分群時先分群（owner 交給幫手，
 * 不在主工人上；這裡在同一條執行緒做、時間另外記，不算進合計與名牌）→ 名牌 → finish。
 */
function applyLikeOwner(doc: Doc, op: MoveOp) {
  const { ov, tags, ids } = doc.overlay(op.keys);
  const alive = tags.map(() => true);
  let t = performance.now();
  const rep = runSync(runOp(ov, op, tags, alive));
  doc.metrics.rulesMs = performance.now() - t;
  const pc = doc.beginCommit(ov, op, rep.done, blockKey(doc.st, ov, rep.stop), ids);
  let labels = 0;
  if (!isPending(pc)) return { r: pc, labels };
  t = performance.now();
  const slots = [...new Set(pc.changes.map((c) => c.after).filter((a) => a >= 0 && !doc.st.hasLabels(a)))];
  if (slots.length >= 512) for (const sl of slots) doc.st.putLabels(sl, labelBrick(doc.pool.data(sl)));
  labels = performance.now() - t;
  return { r: pc.finish(runSync(pc.structs())), labels };
}

function step(doc: Doc) {
  const out: Record<string, unknown>[] = [];
  for (const b of OPS) {
    const runs: Record<string, number>[] = [];
    let phases: Record<string, number> = {};
    const phaseRuns: Record<string, number>[] = [];
    for (let i = 0; i < reps; i++) {
      rowStats.rows = 0;
      rowStats.cells = 0;
      updateStats.phases = {};
      const t = performance.now();
      const { r, labels } = applyLikeOwner(doc, opOf(doc, b));
      const total = performance.now() - t - labels;
      const m = doc.metrics;
      runs.push({ total, labels, rules: m.rulesMs, commit: m.commitMs, struct: m.structMs, history: m.historyMs, reads: m.reads, changed: m.changedCells, bricks: m.bricks, rows: rowStats.rows, frags: m.frags, voteCells: updateStats.voteCells, votePairs: (updateStats as { votePairs?: number }).votePairs ?? 0, done: r.done });
      if (i === Math.floor(reps / 2)) phases = { ...updateStats.phases };
      phaseRuns.push({ ...updateStats.phases });
      doc.undo();
    }
    // 選取時擁有者算的試算（probe）：拿掉右側欄後只剩「內縮會不會讓結構消失」與步驟說明在用（plan v26 U.3）
    const pq = opOf(doc, b);
    const probeRuns = Array.from({ length: reps }, () => {
      const t = performance.now();
      probe(doc, { keys: pq.keys, kind: pq.kind as MoveKind, dir: pq.dir });
      return performance.now() - t;
    });
    const med = (k: string) => median(runs.map((x) => x[k]));
    // 這台機器的雜訊很大（同一段純計算迴圈會差到 1.6 倍）：另記最佳一次，比較改動前後時用
    const best = (k: string) => Math.min(...runs.map((x) => x[k]));
    const row = {
      name: b.name,
      totalMs: r1(med('total')),
      probeMs: r1(median(probeRuns)),
      rulesMs: r1(med('rules')),
      commitMs: r1(med('commit')),
      structMs: r1(med('struct')),
      historyMs: r1(med('history')),
      helperLabelsMs: r1(med('labels')),
      best: { rulesMs: r1(best('rules')), structMs: r1(best('struct')), phases: Object.fromEntries(Object.keys(phases).map((k) => [k, r1(Math.min(...phaseRuns.map((p) => p[k] ?? Infinity)))])) },
      reads: runs[0].reads,
      changed: runs[0].changed,
      ratio: r1(runs[0].reads / Math.max(1, runs[0].changed)),
      bricks: runs[0].bricks,
      rows: runs[0].rows,
      frags: runs[0].frags,
      voteCells: runs[0].voteCells,
      votePairs: runs[0].votePairs,
      done: runs[0].done,
      phases: Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, r1(v / 1)])),
    };
    console.log(`${b.name}：試算 ${row.probeMs} ms；合計 ${row.totalMs}（規則 ${row.rulesMs}、提交 ${row.commitMs}、名牌 ${row.structMs}、歷史 ${row.historyMs}；幫手分群 ${row.helperLabelsMs}）ms；讀 ${row.reads.toLocaleString()}／改 ${row.changed.toLocaleString()}（${row.ratio} 倍）；換 ${row.bricks} 塊磚、動 ${row.rows.toLocaleString()} 排；名牌各階段 ${Object.entries(row.phases).map(([k, v]) => `${k}:${v}`).join(' ')}；投票逐格 ${row.voteCells.toLocaleString()}、成對 ${row.votePairs}；最佳一次：規則 ${row.best.rulesMs}、名牌 ${row.best.structMs}、階段 1:${row.best.phases['1']} 4:${row.best.phases['4']} 6:${row.best.phases['6']}`);
    out.push(row);
  }
  return out;
}

/** 照 owner 的 prepChunk：選取圖層的網格塊要不要讀格子（plan v25 工作包 2.1 起：只有選取網格塊集合裡的才讀）。 */
let selCache: { sel: Set<number>; ver: number; keys: Set<number> } | null = null;
export const selectionNeedsRead = (planner: MeshPlanner, doc: Doc, sel: Set<number>, key: number) => {
  if (!selCache || selCache.sel !== sel || selCache.ver !== doc.version) selCache = { sel, ver: doc.version, keys: planner.selectionKeys(doc.st, sel) };
  return selCache.keys.has(key);
};

function mesh(doc: Doc) {
  const v = volumeOf({ demo: 1, scale });
  const n = chunkSizeFor(v.X * v.Y * v.Z);
  const planner = new MeshPlanner(n);
  const view = { hidden: new Uint8Array(256), selection: new Set<number>() };
  const src = () => ({ pool: doc.pool, table: doc.cur, st: doc.st });
  const prepSel = (list: Vec3[], sel: Set<number>) => {
    let prepMs = 0;
    let mergeMs = 0;
    let read = 0;
    for (const [cx, cy, cz] of list) {
      let t = performance.now();
      if (!sel.size || chunkSkippable(doc.cur, n, cx, cy, cz) || !selectionNeedsRead(planner, doc, sel, chunkKey(cx, cy, cz))) {
        prepMs += performance.now() - t;
        continue;
      }
      read++;
      const tiles = candidateTiles(doc.cur, n, cx, cy, cz);
      const codes = chunkCodes('selection', src(), { hidden: view.hidden, selection: sel }, n, cx, cy, cz);
      prepMs += performance.now() - t;
      t = performance.now();
      greedyChunk(codes, n, chunkKey(cx, cy, cz), [cx * n, cy * n, cz * n], tiles);
      mergeMs += performance.now() - t;
    }
    return { prepMs, mergeMs, read };
  };
  const out: Record<string, unknown>[] = [];
  for (const b of OPS) {
    const runs: Record<string, number>[] = [];
    for (let i = 0; i < reps; i++) {
      const op = opOf(doc, b);
      const before = new Set(op.keys.map((k) => doc.st.idOfKey(k)));
      const present = planner.selection(doc.st, before).map(([x, y, z]) => chunkKey(x, y, z));
      const r = doc.apply(op);
      const chunks = planner.afterStep(r.changes);
      // 主圖層
      let mainPrep = 0;
      let mainPrepShared = 0;
      let mainMerge = 0;
      let mainCount = 0;
      for (const [cx, cy, cz] of chunks) {
        let t = performance.now();
        if (chunkSkippable(doc.cur, n, cx, cy, cz)) {
          mainPrep += performance.now() - t;
          continue;
        }
        mainCount++;
        const tiles = candidateTiles(doc.cur, n, cx, cy, cz);
        const codes = chunkCodes('main', src(), view, n, cx, cy, cz);
        mainPrep += performance.now() - t;
        // 共用模式（plan v25 工作包 7）：主工人只算候選面、收磚表的表值，讀格子在幫手上
        const ts = performance.now();
        candidateTiles(doc.cur, n, cx, cy, cz);
        chunkTableCells(doc.cur, n, cx, cy, cz);
        mainPrepShared += performance.now() - ts;
        t = performance.now();
        greedyChunk(codes, n, chunkKey(cx, cy, cz), [cx * n, cy * n, cz * n], tiles);
        mainMerge += performance.now() - t;
      }
      // 選取圖層：選的是被操作的那個結構（key 延續；id 會變 → 新舊選取都排）
      const after = new Set(op.keys.map((k) => doc.st.idOfKey(k)).filter((x) => x >= 0));
      const sel = [...planner.selection(doc.st, [...before, ...after]), ...present.map(chunkVec)];
      const seen = new Set<number>();
      const list = [...chunks, ...sel].filter(([x, y, z]) => {
        const k = chunkKey(x, y, z);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      const s = prepSel(list, after);
      runs.push({ chunks: chunks.length, mainCount, mainPrep, mainPrepShared, mainMerge, selChunks: list.length, selRead: s.read, selPrep: s.prepMs, selMerge: s.mergeMs });
      doc.undo();
    }
    const med = (k: string) => r1(median(runs.map((x) => x[k])));
    const row = { name: b.name, chunks: runs[0].chunks, mainChunks: runs[0].mainCount, mainPrepMs: med('mainPrep'), mainPrepSharedMs: med('mainPrepShared'), mainMergeMs: med('mainMerge'), selChunks: runs[0].selChunks, selRead: runs[0].selRead, selPrepMs: med('selPrep'), selMergeMs: med('selMerge'), selTotalMs: r1(med('selPrep') + med('selMerge')) };
    console.log(`${b.name}：主圖層 ${row.mainChunks}/${row.chunks} 塊，準備 ${row.mainPrepMs}（共用模式 ${row.mainPrepSharedMs}）、合併 ${row.mainMergeMs} ms；選取圖層排 ${row.selChunks} 塊、讀格子 ${row.selRead} 塊，準備 ${row.selPrepMs}、合併 ${row.selMergeMs}，合計 ${row.selTotalMs} ms`);
    out.push(row);
  }
  // 點選 Poly
  {
    const id = doc.st.idOfKey(firstOfMat(doc, 6));
    const sel = new Set([id]);
    const list = planner.selection(doc.st, sel);
    const runs = Array.from({ length: reps }, () => prepSel(list, sel));
    const row = { name: '點選 Poly', selChunks: list.length, selRead: runs[0].read, selPrepMs: r1(median(runs.map((x) => x.prepMs))), selMergeMs: r1(median(runs.map((x) => x.mergeMs))) };
    console.log(`點選 Poly：選取圖層 ${row.selChunks} 塊、讀格子 ${row.selRead} 塊，準備 ${row.selPrepMs}、合併 ${row.selMergeMs} ms`);
    out.push(row);
  }
  return { chunkSize: n, ops: out };
}

/**
 * 照 owner 的順序跑一步，量相鄰兩次讓出的最長間隔（plan v25 工作包 5.5）：
 * 規則（runOp 讓出）→ beginCommit → 讓出一次 → 名牌（structs 讓出）→ finish。
 */
function yields(doc: Doc) {
  const out: Record<string, unknown>[] = [];
  // 換材質（plan v27 第 7.2、7.4 節）：和其他操作走同一條路，所以也量相鄰兩次讓出的最長間隔
  const MATERIAL_OPS: BenchOp[] = demo === 2 ? [] : [{ name: 'Poly 換材質', mat: 6, op: { kind: 'material', dir: [0, 0, 0], n: 1, m: 9 } }];
  for (const b of [...OPS, ...MATERIAL_OPS]) {
    const gaps: number[] = [];
    for (let i = 0; i < reps; i++) {
      const op = opOf(doc, b);
      const { ov, tags, ids } = doc.overlay(op.keys);
      const alive = tags.map(() => true);
      let maxRules = 0;
      let maxCommit = 0;
      let n = 0;
      let t = performance.now();
      const g = runOp(ov, op, tags, alive);
      let r = g.next();
      while (!r.done) {
        maxRules = Math.max(maxRules, performance.now() - t);
        n++;
        t = performance.now();
        r = g.next();
      }
      const pc = doc.beginCommit(ov, op, r.value.done, blockKey(doc.st, ov, r.value.stop), ids);
      maxRules = Math.max(maxRules, performance.now() - t);
      t = performance.now();
      if (isPending(pc)) {
        const sg = pc.structs();
        let sr = sg.next();
        while (!sr.done) {
          maxCommit = Math.max(maxCommit, performance.now() - t);
          n++;
          t = performance.now();
          sr = sg.next();
        }
        pc.finish(sr.value);
      }
      maxCommit = Math.max(maxCommit, performance.now() - t);
      gaps.push(Math.max(maxRules, maxCommit));
      if (i === 0) out.push({ name: b.name, yields: n, maxRulesGapMs: r1(maxRules), commitGapMs: r1(maxCommit) });
      doc.undo();
    }
    const row = out[out.length - 1] as Record<string, number>;
    row.maxGapMs = r1(median(gaps));
    console.log(`${b.name}：讓出 ${row.yields} 次；規則最長間隔 ${row.maxRulesGapMs} ms、提交最長間隔 ${row.commitGapMs} ms；最長間隔（中位數）${row.maxGapMs} ms`);
  }
  return out;
}

/**
 * 段數（plan v26 第 1.3 節）：每個結構、六個方向逐格做 8 格；每一格之前 pushCuts，
 * 和上一格比：排相同、每個切口都移一格（外推往外、內縮往內）＝同一段，否則記下換排的格數。
 */
function segments(doc: Doc) {
  const N = Number(flag('n', '8'));
  const shrink = args.includes('--shrink');
  const ops: { key: string; mat: number; rank: number; count: number; dir: Vec3; done: number; breaks: number[]; selfRows: number; pred: number[] }[] = [];
  const comps = doc.st.list().filter((c) => c.mat !== 0);
  const rankOf = new Map<string, number>();
  for (const m of new Set(comps.map((c) => c.mat)))
    comps
      .filter((c) => c.mat === m)
      .sort((p, q) => q.count - p.count)
      .forEach((c, i) => rankOf.set(c.key, i));
  for (const c of comps)
    for (const dir of DIRS) {
      const { ov, tags } = doc.overlay([c.key]);
      const a = axisOf(dir);
      const s0 = Math.sign(dir[0] + dir[1] + dir[2]) || 1;
      const op: MoveOp = { kind: 'push', keys: [c.key], dir, n: shrink ? -N : N };
      const alive = tags.map(() => true);
      let prev: Map<number, number> | null = null;
      const breaks: number[] = [];
      let done = 0;
      let selfRows = 0;
      for (let t = 0; t < N && tags.length; t++) {
        const rows: Rows = runSync(pushCuts(ov, tags[0], a, s0));
        const all = rows.all;
        // 碰到自己才停的結構排（walk 停在自己的標記上）
        if (t === 0) for (let k = 0; k < rows.nStruct; k++) if (isSelf(ov, rows, k, a, tags[0])) selfRows++;
        releaseRows(rows);
        if (prev) {
          const step = shrink ? -s0 : s0;
          let same = prev.size === all.size;
          if (same) for (const [r, cut] of all) if (prev.get(r) !== cut - step) { same = false; break; }
          if (!same) breaks.push(t);
        }
        prev = all;
        const cp = ov.checkpoint();
        const blk = runSync(unitStep(ov, op, tags, alive));
        if (blk) {
          ov.rollback(cp);
          break;
        }
        done++;
      }
      ov.release(0);
      // plan v26 W4：分段（flags.batch）實際切成的段：每一段的起點格數
      const pred: number[] = [];
      if (done === N) {
        const o2 = doc.overlay([c.key]);
        runSync(runOp(o2.ov, op, o2.tags, o2.tags.map(() => true), 0, (_cp, d) => pred.push(d)));
      }
      ops.push({ key: c.key, mat: c.mat, rank: rankOf.get(c.key)!, count: c.count, dir, done, breaks, selfRows, pred });
    }
  const full = ops.filter((o) => o.done === N);
  const oneSeg = full.filter((o) => !o.breaks.length).length;
  const avg = full.reduce((t, o) => t + 1 + o.breaks.length, 0) / Math.max(1, full.length);
  const avgAll = ops.reduce((t, o) => t + (o.done ? 1 + o.breaks.length : 0), 0) / Math.max(1, ops.filter((o) => o.done).length);
  const churn = [...full].filter((o) => o.breaks.length === N - 1).sort((p, q) => q.count - p.count)[0];
  // 推算的段：平均段數；第一段比實際短（切得太早）的比例；比實際長（不該發生）的個數
  const predAvg = full.reduce((t, o) => t + o.pred.length, 0) / Math.max(1, full.length);
  const firstReal = (o: (typeof ops)[number]) => (o.breaks.length ? o.breaks[0] : N);
  const firstPred = (o: (typeof ops)[number]) => (o.pred.length > 1 ? o.pred[1] : N);
  const early = full.filter((o) => firstPred(o) < firstReal(o)).length;
  const late = full.filter((o) => firstPred(o) > firstReal(o)).length;
  const summary = { ops: ops.length, fullOps: full.length, oneSegPct: r1((oneSeg / Math.max(1, full.length)) * 100), avgSegs: Math.round(avg * 100) / 100, avgSegsAll: Math.round(avgAll * 100) / 100, selfRowOps: ops.filter((o) => o.selfRows > 0).length, predAvgSegs: Math.round(predAvg * 100) / 100, predFirstEarlyPct: r1((early / Math.max(1, full.length)) * 100), predFirstLate: late, churn: churn ? { mat: churn.mat, rank: churn.rank, dir: churn.dir, count: churn.count } : null };
  console.log(`段數（${shrink ? '內縮' : '外推'} ${N} 格）：${ops.length} 個操作，做滿 ${full.length} 個；${N} 格都同一批排 ${summary.oneSegPct}%；平均 ${summary.avgSegs} 段（含沒做滿的：${summary.avgSegsAll}）；第一格有「碰到自己才停」的排的操作 ${summary.selfRowOps} 個；每格都換排的最大結構：${JSON.stringify(summary.churn)}`);
  console.log(`分段（BATCH）：平均 ${summary.predAvgSegs} 段；第一段比實際短（切得太早）${summary.predFirstEarlyPct}%；比實際長 ${late} 個`);
  return { summary, ops };
}
/**
 * 名牌更新的穩定度（plan v27 第 3.3 節）。每一次記名牌各階段的時間（和 step 一樣：換掉的磚有 512 塊以上先分群，不算進名牌）。
 * 重複：同一個操作連做 14 次、每次做完復原；去掉前 3 次後印最小、中位數、最大。
 * 交錯：幾種操作輪流各做 5 輪；同一種操作的次數另外列出（去掉第 1 輪）。
 */
function stable(doc: Doc) {
  type Run = { phases: Record<string, number>; structMs: number };
  const one = (op: MoveOp | null, mat: { key: string; to: number } | null): Run => {
    updateStats.phases = {};
    if (op) applyLikeOwner(doc, op);
    else doc.material([mat!.key], mat!.to);
    const run = { phases: { ...updateStats.phases }, structMs: doc.metrics.structMs };
    doc.undo();
    return run;
  };
  const fmt = (r: Run) => Object.entries(r.phases).map(([k, v]) => `${k}:${v.toFixed(0)}`).join(' ');
  const stat = (a: number[]) => ({ min: r1(Math.min(...a)), med: r1(median(a)), max: r1(Math.max(...a)), ratio: r1(Math.max(...a) / Math.min(...a)) });
  const pick = (name: string) => BENCH_OPS.find((b) => b.name === name)!;
  const repeat: Record<string, unknown>[] = [];
  for (const name of ['fin 外推 1', 'fin 平移 1', 'Poly 外推 1']) {
    const b = pick(name);
    const runs: Run[] = [];
    for (let i = 0; i < 14; i++) {
      runs.push(one(opOf(doc, b) as MoveOp, null));
      console.log(`重複 ${name} #${i}：名牌 ${runs[i].structMs.toFixed(0)} ms；階段 ${fmt(runs[i])}`);
    }
    const kept = runs.slice(3);
    const p1 = stat(kept.map((r) => r.phases['1'] ?? 0));
    console.log(`  ${name}（去掉前 3 次）階段 1：最小 ${p1.min}、中位數 ${p1.med}、最大 ${p1.max}（最大／最小 ${p1.ratio}）；名牌合計：${JSON.stringify(stat(kept.map((r) => r.structMs)))}`);
    repeat.push({ name, runs, phase1: p1, struct: stat(kept.map((r) => r.structMs)) });
  }
  const seq: { name: string; mat?: boolean; b?: (typeof BENCH_OPS)[number] }[] = [
    { name: 'Poly 外推 1', b: pick('Poly 外推 1') },
    { name: 'fin 外推 1', b: pick('fin 外推 1') },
    { name: 'fin 平移 1', b: pick('fin 平移 1') },
    { name: 'Poly 換材質', mat: true },
  ];
  const inter: Record<string, Run[]> = Object.fromEntries(seq.map((s) => [s.name, []]));
  for (let round = 0; round < 5; round++)
    for (const s of seq) {
      const r = s.mat ? one(null, { key: firstOfMat(doc, 6), to: 9 }) : one(opOf(doc, s.b!) as MoveOp, null);
      inter[s.name].push(r);
      console.log(`交錯 第 ${round} 輪 ${s.name}：名牌 ${r.structMs.toFixed(0)} ms；階段 ${fmt(r)}`);
    }
  const interleaved = seq.map((s) => {
    const p1 = stat(inter[s.name].slice(1).map((r) => r.phases['1'] ?? 0));
    console.log(`  交錯 ${s.name}（去掉第 1 輪）階段 1：最小 ${p1.min}、中位數 ${p1.med}、最大 ${p1.max}（最大／最小 ${p1.ratio}）`);
    return { name: s.name, runs: inter[s.name], phase1: p1 };
  });
  return { repeat, interleaved };
}
/** 結構的第 k 排 walk 停在自己的標記上（不是走出內容外框）。 */
function isSelf(ov: Overlay, rows: Rows, k: number, a: number, id: number) {
  const r = rows.order[k];
  const [x, y, z] = posA(a, rows.wq[k], rowU(r), rowW(r));
  return ov.tag(x, y, z) === id;
}

const t0 = performance.now();
if (sub === 'commit') {
  await commit({ scale, tag });
  process.exit(0);
} else if (sub === 'drag') {
  await drag({ scale, demo, legacy: args.includes('--legacy'), tag });
  process.exit(0);
}
const doc = loadDoc({ demo, scale });
console.log(`載入 ×${scale}：${((performance.now() - t0) / 1000).toFixed(1)} s；${sub}，每個操作 ${reps} 次取中位數`);
const result = sub === 'mesh' ? mesh(doc) : sub === 'yield' ? yields(doc) : sub === 'segments' ? segments(doc) : sub === 'stable' ? stable(doc) : step(doc);
mkdirSync('bench/results', { recursive: true });
const file = `bench/results/${prefix}-${tag}-${sub}${sub === 'segments' && args.includes('--shrink') ? '-shrink' : ''}${demo === 2 ? '-d2' : ''}-x${scale}.json`;
writeFileSync(file, JSON.stringify({ sub, scale, demo, tag, at: new Date().toISOString(), node: process.version, result }, null, 1) + '\n');
console.log(`→ ${file}`);
