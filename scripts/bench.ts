// 量測（plan v25 工作包 1.4）：npm run bench -- step|mesh|yield [scale] [--tag 名稱]
// 結果寫入 bench/results/v25-<tag>-<子命令>.json（tag 預設 cur；第一次跑用 --tag base 當改前基準）。
import { mkdirSync, writeFileSync } from 'node:fs';
import { type Doc, isPending } from '../src/core/doc';
import { type MoveOp, runOp, runSync, blockKey } from '../src/core/edit/engine';
import { labelBrick } from '../src/core/struct/local';
import { rowStats } from '../src/core/edit/rows';
import { candidateTiles, chunkCodes, chunkSkippable, chunkTableCells } from '../src/core/mesh/faces';
import { chunkKey, chunkVec, greedyChunk } from '../src/core/mesh/greedy';
import { MeshPlanner, chunkSizeFor } from '../src/core/mesh/planner';
import { updateStats } from '../src/core/struct/update';
import type { Vec3 } from '../src/core/types';
import { BENCH_OPS, firstOfMat, loadDoc, volumeOf } from './checks/cases';

const args = process.argv.slice(2);
const flag = (name: string, def: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const pos = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
const sub = pos[0] ?? 'step';
const scale = Number(pos[1] ?? 3);
const tag = flag('tag', 'cur');
const reps = Number(flag('reps', '3'));
const median = (a: number[]) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
const r1 = (v: number) => Math.round(v * 10) / 10;

function opOf(doc: Doc, b: (typeof BENCH_OPS)[number]) {
  return { ...b.op, keys: [firstOfMat(doc, b.mat)] };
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
  for (const b of BENCH_OPS) {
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
    const med = (k: string) => median(runs.map((x) => x[k]));
    // 這台機器的雜訊很大（同一段純計算迴圈會差到 1.6 倍）：另記最佳一次，比較改動前後時用
    const best = (k: string) => Math.min(...runs.map((x) => x[k]));
    const row = {
      name: b.name,
      totalMs: r1(med('total')),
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
    console.log(`${b.name}：合計 ${row.totalMs}（規則 ${row.rulesMs}、提交 ${row.commitMs}、名牌 ${row.structMs}、歷史 ${row.historyMs}；幫手分群 ${row.helperLabelsMs}）ms；讀 ${row.reads.toLocaleString()}／改 ${row.changed.toLocaleString()}（${row.ratio} 倍）；換 ${row.bricks} 塊磚、動 ${row.rows.toLocaleString()} 排；名牌各階段 ${Object.entries(row.phases).map(([k, v]) => `${k}:${v}`).join(' ')}；投票逐格 ${row.voteCells.toLocaleString()}、成對 ${row.votePairs}；最佳一次：規則 ${row.best.rulesMs}、名牌 ${row.best.structMs}、階段 1:${row.best.phases['1']} 4:${row.best.phases['4']} 6:${row.best.phases['6']}`);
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
  for (const b of BENCH_OPS) {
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
  for (const b of BENCH_OPS) {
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

const t0 = performance.now();
const doc = loadDoc({ demo: 1, scale });
console.log(`載入 ×${scale}：${((performance.now() - t0) / 1000).toFixed(1)} s；${sub}，每個操作 ${reps} 次取中位數`);
const result = sub === 'mesh' ? mesh(doc) : sub === 'yield' ? yields(doc) : step(doc);
mkdirSync('bench/results', { recursive: true });
const file = `bench/results/v25-${tag}-${sub}.json`;
writeFileSync(file, JSON.stringify({ sub, scale, tag, at: new Date().toISOString(), node: process.version, result }, null, 1) + '\n');
console.log(`→ ${file}`);
