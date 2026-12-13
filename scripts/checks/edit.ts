// check edit（plan v25 工作包 1.3）：固定案例的指紋；預覽拖來拖去再提交＝直接 apply；每一步不變量；重播相同。
import { checkInvariants } from '../../src/core/history/history';
import { computeRowMask, rowUniform } from '../../src/core/edit/rowmask';
import { BATCH, ROW_CACHE, batchStats, lastWalk, posA, resetChangePoints, rowCacheStats, shiftSeg, walk, writeShift } from '../../src/core/edit/rows';
import { type MoveOp, blockKey, runOp, runSync } from '../../src/core/edit/engine';
import { PreviewSession } from '../../src/core/edit/session';
import { type Block, type Vec3, axisOf, bkeyVec } from '../../src/core/types';
import { brickAt } from '../../src/core/store/table';
import type { Overlay } from '../../src/core/edit/overlay';
import { type Action, type Model, DIRS, act, loadDoc, randomAction } from './cases';
import { diffPrints, prints } from './fingerprint';
import { compareFile } from './golden';
import { eqBytes, ok, pass, rng, section } from './util';

/** 同一串移動：A 直接 apply，B 用預覽（拖到 n+2、拉回 1、再到 n、提交）；每一步指紋相同、不變量成立。 */
function previewVsApply(name: string, model: Model, seed: number, steps: number) {
  section(`edit：預覽＝直接套用（${name}，${steps} 步）`);
  const A = loadDoc(model);
  const Bd = loadDoc(model);
  const R = rng(seed);
  const actions: Action[] = [];
  let bad = '';
  const t = performance.now();
  const stops = { self: 0, min: 0 };
  for (let s = 1; s <= steps && !bad; s++) {
    const a = randomAction(A, R, 1, { onlyMoves: true });
    if (a.t !== 'apply') continue;
    actions.push(a);
    const ra = act(A, a);
    const rb = act(Bd, { t: 'preview', op: a.op });
    if (ra.stop?.why) stops[ra.stop.why]++;
    const d = diffPrints(prints(A, ra), prints(Bd, rb));
    if (d) bad = `第 ${s} 步 ${JSON.stringify(a.op)}：${d} 不同（直接 ${ra.done}/${ra.stop?.why}，預覽 ${rb.done}/${rb.stop?.why}）`;
    try {
      checkInvariants(A.pool, A.scen);
      checkInvariants(Bd.pool, Bd.scen);
    } catch (e) {
      bad = `第 ${s} 步不變量：${(e as Error).message}`;
    }
  }
  if (!ok(!bad, `${name}：${bad}`)) return;
  pass(`${actions.length} 步相同、不變量成立（被自己擋 ${stops.self}、縮到消失 ${stops.min}；${((performance.now() - t) / 1000).toFixed(1)} s）`);
  // 重播
  const C = loadDoc(model);
  for (const a of actions) act(C, a);
  const d = diffPrints(prints(A, null), prints(C, null));
  if (ok(!d, `${name} 重播：${d} 不同`)) pass('從原始重播同一串操作：相同');
}

export function run(_args: string[]) {
  section('edit：固定案例（指紋 fixed）');
  compareFile('fixed');
  previewVsApply('簡單範例 ×1', { demo: 1, scale: 1 }, 101, 40);
  previewVsApply('複雜範例 ×1', { demo: 2, scale: 1 }, 202, 40);
  rowMaskCheck();
  changePointCheck();
  rowCacheDouble('簡單範例 ×1', { demo: 1, scale: 1 }, 808, 40);
  rowCacheDouble('複雜範例 ×1', { demo: 2, scale: 1 }, 909, 40);
  rowCachePreview();
  batchDouble('簡單範例 ×1', { demo: 1, scale: 1 }, 1201, 60);
  batchDouble('複雜範例 ×1', { demo: 2, scale: 1 }, 1302, 60);
  batchPreview();
}

// ---------------------------------------------------------------- 工作包 3：整排同材質摘要

/** 逐格重算：軸 a 的排 (lu, lw) 是否 16 格材質都相同。 */
function rowSameBrute(d: Uint8Array, a: number, lu: number, lw: number) {
  const at = (q: number) => (a === 0 ? (lw * 16 + lu) * 16 + q : a === 1 ? (lw * 16 + q) * 16 + lu : (q * 16 + lw) * 16 + lu);
  for (let q = 1; q < 16; q++) if (d[at(q)] !== d[at(0)]) return false;
  return true;
}

function rowMaskCheck() {
  section('edit：整排同材質摘要（plan v25 工作包 3.5）');
  let bad = 0;
  let ones = 0;
  let n = 0;
  for (const model of [
    { demo: 1, scale: 1 },
    { demo: 2, scale: 1 },
  ] as Model[]) {
    const doc = loadDoc(model);
    const slots = [...new Set(Array.from(doc.cur.cells).filter((c) => c >= 0))];
    const R = rng(31);
    for (let k = 0; k < 250; k++) {
      const c = R.pick(slots);
      const d = doc.pool.data(c);
      const m = doc.rowMasks.of(c);
      const fresh = computeRowMask(d);
      for (let a = 0; a < 3; a++)
        for (let lw = 0; lw < 16; lw++)
          for (let lu = 0; lu < 16; lu++) {
            const want = rowSameBrute(d, a, lu, lw);
            if (rowUniform(m, a, lu, lw) !== want || rowUniform(fresh, a, lu, lw) !== want) bad++;
            if (want) ones++;
          }
      n++;
    }
  }
  if (ok(!bad, `摘要和逐格重算不同 ${bad} 排`)) pass(`${n} 塊一般磚（簡單、複雜各 250）的摘要和逐格重算相同（整排同材質 ${ones.toLocaleString()} 排）`);
  // 暫存層上隨機寫 2,000 格（中間 checkpoint／rollback）：每個位元為 1 的排確實整排同材質
  const doc = loadDoc({ demo: 1, scale: 1 });
  const ov = doc.overlay([]).ov;
  const R = rng(37);
  const b = ov.bounds;
  let wrong = 0;
  let checked = 0;
  const verify = () => {
    for (const [k, mk] of ov.masks) {
      const d = ov.data.get(k)!;
      for (let a = 0; a < 3; a++)
        for (let lw = 0; lw < 16; lw++)
          for (let lu = 0; lu < 16; lu++) {
            if (!rowUniform(mk, a, lu, lw)) continue;
            checked++;
            if (!rowSameBrute(d, a, lu, lw)) wrong++;
          }
    }
    if (ov.masks.size !== ov.data.size) wrong++;
  };
  const mats = [0, 1, 2, 3, 6];
  for (let i = 0; i < 2000; i++) {
    if (i % 400 === 100) ov.checkpoint();
    if (i % 400 === 300) {
      verify();
      ov.rollback(ov.depth - 1);
    }
    // 集中在一小塊範圍，才會有整排被寫成同材質又被清掉的情形
    const x = R.int(b.x0, Math.min(b.x1, b.x0 + 40));
    const y = R.int(b.y0, b.y1);
    const z = R.int(b.z0, Math.min(b.z1, b.z0 + 40));
    ov.set(x, y, z, R.pick(mats));
  }
  verify();
  if (ok(!wrong, `暫存層寫入之後，摘要為 1 卻不是整排同材質 ${wrong} 排`)) pass(`暫存層隨機寫 2,000 格（含 checkpoint／rollback）：${ov.masks.size} 塊複本、${checked.toLocaleString()} 個為 1 的位元都確實整排同材質`);
}

// ---------------------------------------------------------------- 工作包 4：照變化點寫入＝shiftSeg

function changePointCheck() {
  section('edit：照變化點寫入＝shiftSeg（plan v25 工作包 4.3）');
  const doc = loadDoc({ demo: 1, scale: 1 });
  const R = rng(41);
  const comps = doc.st.list();
  let bad = 0;
  let rows = 0;
  let tagged = 0;
  let cross = 0;
  const same = (A: Overlay, B: Overlay) => {
    if (A.data.size !== B.data.size || A.tags.size !== B.tags.size) return false;
    for (const [k, d] of A.data) if (!eqBytes(d, B.data.get(k) ?? new Uint8Array(0))) return false;
    for (const [k, t] of A.tags) {
      const u = B.tags.get(k);
      if (!u || !eqBytes(new Uint8Array(t.buffer), new Uint8Array(u.buffer))) return false;
    }
    return true;
  };
  for (let g = 0; g < 400 && rows < 2000 && !bad; g++) {
    const c0 = R.pick(comps.filter((c) => c.count < 60000));
    const A = doc.overlay([c0.key]).ov;
    const B = doc.overlay([c0.key]).ov;
    for (let i = 0; i < 20 && rows < 2000; i++) {
      const a = R.int(0, 2);
      const s = R.next() < 0.5 ? 1 : -1;
      const out = i % 2 === 0;
      // 排穿過選到的結構（含選取標記）；切口在結構裡或旁邊
      const bb = c0.bbox;
      const x = R.int(bb.x0, bb.x1);
      const y = R.int(bb.y0, bb.y1);
      const z = R.int(bb.z0, bb.z1);
      const p = [x, y, z];
      const u = a === 0 ? y : x;
      const w = a === 2 ? y : z;
      const c = p[a] + R.int(-3, 3);
      const lo = a === 0 ? A.bounds.x0 : a === 1 ? A.bounds.y0 : A.bounds.z0;
      const hi = a === 0 ? A.bounds.x1 : a === 1 ? A.bounds.y1 : A.bounds.z1;
      resetChangePoints();
      const q = walk(A, a, u, w, c, s, 1, lo - 1, hi + 1, null);
      const { air, cp0, n } = lastWalk();
      let to: number;
      if (out) {
        if (Number.isNaN(air)) continue;
        to = air;
        writeShift(A, a, u, w, cp0, n, to, s, true);
        shiftSeg(B, a, u, w, c, s, Math.abs(to - c) + 1, true);
      } else {
        const end = Number.isNaN(air) ? q : air + s;
        const K = Math.abs(end - c) - 1;
        to = c + K * s;
        writeShift(A, a, u, w, cp0, n, to, s, false);
        shiftSeg(B, a, u, w, c, s, K + 1, false);
      }
      rows++;
      if (A.tag(...posA(a, c, u, w))) tagged++;
      if (c >> 4 !== to >> 4) cross++;
      if (!same(A, B)) {
        bad++;
        ok(false, `第 ${rows} 排（軸 ${a}、方向 ${s}、${out ? '外推' : '內縮'}、u ${u} w ${w} c ${c} to ${to}）：照變化點寫入和 shiftSeg 不同`);
        break;
      }
    }
  }
  if (!bad) pass(`${rows} 排（外推、內縮各半；跨磚 ${cross} 排；有選取標記的暫存層 ${tagged} 排）照變化點寫入的結果和 shiftSeg 相同`);
}

// ---------------------------------------------------------------- 工作包 8：排快取

/** 兩個暫存層寫過的磚與選取標記完全相同（空字串＝相同）。 */
function sameOverlay(x: Overlay, y: Overlay): string {
  if (x.data.size !== y.data.size) return `寫過的磚 ${x.data.size} ≠ ${y.data.size}`;
  for (const [k, d] of x.data) {
    const e = y.data.get(k);
    if (!e || !eqBytes(d, e)) return `磚 ${k} 的材質不同`;
  }
  const tx = [...x.tags].filter(([, t]) => t.some((v) => v));
  const ty = new Map([...y.tags].filter(([, t]) => t.some((v) => v)));
  if (tx.length !== ty.size) return `有標記的磚 ${tx.length} ≠ ${ty.size}`;
  for (const [k, t] of tx) {
    const u = ty.get(k);
    if (!u || !t.every((v, i) => v === u[i])) return `磚 ${k} 的選取標記不同`;
  }
  return '';
}

/**
 * plan v25 工作包 8.2：同一串操作在排快取開、關兩種設定下各跑一次，每一格之後比對暫存層（開的那次同時開斷言模式）。
 * 每步 1–12 格；三個軸、外推、內縮、平移、單選、多選都要出現。
 */
function rowCacheDouble(name: string, model: Model, seed: number, steps: number) {
  section(`edit：排快取 開＝關（${name}，${steps} 步，每步 1–12 格；plan v25 工作包 8.2）`);
  const doc = loadDoc(model);
  const R = rng(seed);
  const seen = new Set<string>();
  let units = 0;
  let bad = '';
  const s0 = { ...rowCacheStats };
  const on0 = ROW_CACHE.on;
  const t0 = performance.now();
  try {
    for (let s = 1; s <= steps && !bad; s++) {
      const comps = doc.st.list().filter((c) => c.count > 30);
      if (!comps.length) break;
      const multi = R.next() < 0.25;
      const keys = multi ? [...new Set([R.pick(comps).key, R.pick(comps).key, R.pick(comps).key])] : [R.pick(comps).key];
      const dir = R.pick(DIRS);
      const r = R.next();
      const kind = r < 0.35 ? 'translate' : 'push';
      const n = R.int(1, 12) * (kind === 'push' && r > 0.7 ? -1 : 1);
      const op: MoveOp = { kind, keys, dir, n };
      seen.add(`${axisOf(dir)}:${kind}${kind === 'push' ? (n > 0 ? '+' : '-') : ''}:${keys.length > 1 ? 'm' : '1'}`);
      const A = doc.overlay(keys);
      const B = doc.overlay(keys);
      const aliveA = A.tags.map(() => true);
      const aliveB = B.tags.map(() => true);
      let repB = { done: 0, stop: null as Block | null };
      for (let k = 1; k <= Math.abs(n) && !bad; k++) {
        const opk = { ...op, n: Math.sign(n) * k };
        ROW_CACHE.on = false;
        const ra = runSync(runOp(A.ov, opk, A.tags, aliveA, k - 1));
        ROW_CACHE.on = true;
        ROW_CACHE.assert = true;
        try {
          repB = runSync(runOp(B.ov, opk, B.tags, aliveB, k - 1));
        } catch (e) {
          bad = `第 ${s} 步 ${JSON.stringify(op)} 第 ${k} 格：${(e as Error).message}`;
          break;
        } finally {
          ROW_CACHE.assert = false;
        }
        units++;
        const d = ra.done !== repB.done || JSON.stringify(ra.stop) !== JSON.stringify(repB.stop) ? `做到 ${ra.done}／${repB.done} 格` : sameOverlay(A.ov, B.ov);
        if (d) bad = `第 ${s} 步 ${JSON.stringify(op)} 第 ${k} 格：${d}`;
        if (repB.done < k) break;
      }
      if (!bad && repB.done) doc.commit(B.ov, op, repB.done, blockKey(doc.st, B.ov, repB.stop), B.ids);
    }
  } finally {
    ROW_CACHE.on = on0;
    ROW_CACHE.assert = false;
  }
  const hits = rowCacheStats.hits - s0.hits;
  const misses = rowCacheStats.misses - s0.misses;
  ok(seen.size >= 12, `操作種類太少：${[...seen].join(' ')}`);
  ok(hits > 0, '排快取一次都沒命中');
  if (ok(!bad, `${name}：${bad}`)) pass(`${units} 格相同、斷言都成立（命中 ${hits.toLocaleString()} 排、沒命中 ${misses.toLocaleString()} 排；${seen.size} 種操作；${((performance.now() - t0) / 1000).toFixed(1)} s）`);
}

/** 兩個暫存層的內容相同（寫過的磚可以不同：只有一邊寫過的那塊要和底下的相同）、選取標記相同、外框相同。 */
function sameContent(x: Overlay, y: Overlay): string {
  const keys = new Set([...x.data.keys(), ...y.data.keys()]);
  for (const k of keys) {
    const a = x.data.get(k);
    const b = y.data.get(k);
    if (a && b) {
      if (!eqBytes(a, b)) return `磚 ${k} 的材質不同`;
      continue;
    }
    const d = (a ?? b)!;
    const [bx, by, bz] = bkeyVec(k);
    const c = brickAt(x.base, bx, by, bz);
    const o = c >= 0 ? x.pool.data(c) : null;
    for (let i = 0; i < d.length; i++) if ((o ? o[i] : -c - 1) !== d[i]) return `磚 ${k} 只有一邊寫過而且和原本不同`;
  }
  const tk = new Set([...x.tags.keys(), ...y.tags.keys()]);
  for (const k of tk) {
    const a = x.tags.get(k);
    const b = y.tags.get(k);
    for (let i = 0; i < 4096; i++) if ((a ? a[i] : 0) !== (b ? b[i] : 0)) return `磚 ${k} 的選取標記不同`;
  }
  if (JSON.stringify(x.bounds) !== JSON.stringify(y.bounds)) return `外框 ${JSON.stringify(x.bounds)} ≠ ${JSON.stringify(y.bounds)}`;
  return '';
}

/**
 * plan v26 W4：同一串操作在 BATCH 開（同時斷言模式）、關兩種設定下各跑一次，每個操作之後比對暫存層的內容、
 * 選取標記、外框、done、stop。每步 1–12 格；三個軸、外推、內縮、平移、單選、多選都要出現。
 */
function batchDouble(name: string, model: Model, seed: number, steps: number) {
  section(`edit：分段 開＝關（${name}，${steps} 步，每步 1–12 格；plan v26 W4）`);
  const doc = loadDoc(model);
  const R = rng(seed);
  const seen = new Set<string>();
  let bad = '';
  let cells = 0;
  const b0 = { ...batchStats };
  const on0 = BATCH.on;
  const t0 = performance.now();
  try {
    for (let s = 1; s <= steps && !bad; s++) {
      const comps = doc.st.list().filter((c) => c.count > 30);
      if (!comps.length) break;
      const multi = R.next() < 0.2;
      const keys = multi ? [...new Set([R.pick(comps).key, R.pick(comps).key, R.pick(comps).key])] : [R.pick(comps).key];
      const dir = R.pick(DIRS);
      const r = R.next();
      const kind = r < 0.25 ? 'translate' : 'push';
      const n = R.int(1, 12) * (kind === 'push' && r > 0.65 ? -1 : 1);
      const op: MoveOp = { kind, keys, dir, n };
      seen.add(`${axisOf(dir)}:${kind}${kind === 'push' ? (n > 0 ? '+' : '-') : ''}:${keys.length > 1 ? 'm' : '1'}`);
      const A = doc.overlay(keys);
      const B = doc.overlay(keys);
      BATCH.on = false;
      const ra = runSync(runOp(A.ov, op, A.tags, A.tags.map(() => true)));
      BATCH.on = true;
      BATCH.assert = true;
      let rb = { done: 0, stop: null as Block | null };
      try {
        rb = runSync(runOp(B.ov, op, B.tags, B.tags.map(() => true)));
      } catch (e) {
        bad = `第 ${s} 步 ${JSON.stringify(op)}：${(e as Error).message}`;
        break;
      } finally {
        BATCH.assert = false;
      }
      cells += rb.done;
      const d = ra.done !== rb.done || JSON.stringify(ra.stop) !== JSON.stringify(rb.stop) ? `做到 ${ra.done}／${rb.done} 格、stop ${JSON.stringify(ra.stop)}／${JSON.stringify(rb.stop)}` : sameContent(A.ov, B.ov);
      if (d) bad = `第 ${s} 步 ${JSON.stringify(op)}：${d}`;
      if (!bad && rb.done) doc.commit(B.ov, op, rb.done, blockKey(doc.st, B.ov, rb.stop), B.ids);
    }
  } finally {
    BATCH.on = on0;
    BATCH.assert = false;
  }
  const segs = batchStats.segs - b0.segs;
  const bsteps = batchStats.steps - b0.steps;
  ok(seen.size >= 14, `操作種類太少：${[...seen].join(' ')}`);
  ok(segs > 0 && bsteps > segs, `分段一次都沒有多於一格（${segs} 段 ${bsteps} 格）`);
  if (ok(!bad, `${name}：${bad}`)) pass(`${cells} 格相同、斷言都成立（分段做了 ${segs} 段共 ${bsteps} 格、退回逐格 ${batchStats.fallback - b0.fallback} 次；${seen.size} 種操作；${((performance.now() - t0) / 1000).toFixed(1)} s）`);
}

/** plan v26 W4：BATCH 開（斷言模式）時預覽拖到 8、拖回 3、再到 6＝直接 6 格；外推、內縮與平移。 */
function batchPreview() {
  section('edit：分段 預覽拖到 8、拖回 3、再到 6＝直接 6 格（plan v26 W4）');
  let bad = '';
  const cases = [
    ['Poly 外推', 6, 8, [0, -1, 0], 'push'],
    ['fin 側面外推', 3, 8, [1, 0, 0], 'push'],
    ['fin 上面內縮', 3, -8, [0, -1, 0], 'push'],
    ['fin 平移', 3, 8, [1, 0, 0], 'translate'],
  ] as const;
  for (const [name, mat, far, dir, kind] of cases) {
    const a = loadDoc({ demo: 1, scale: 1 });
    const b = loadDoc({ demo: 1, scale: 1 });
    const key = a.st.list().find((c) => c.mat === mat)!.key;
    const sg = Math.sign(far);
    BATCH.assert = true;
    try {
      const ps = new PreviewSession(a, { keys: [key], kind, dir: [...dir] as Vec3 });
      runSync(ps.to(far));
      runSync(ps.to(3 * sg));
      runSync(ps.to(6 * sg));
      ps.commit();
    } catch (e) {
      bad = `${name}：${(e as Error).message}`;
    } finally {
      BATCH.assert = false;
    }
    b.apply({ kind, keys: [key], dir: [...dir] as Vec3, n: 6 * sg });
    const d = diffPrints(prints(a, null, true), prints(b, null, true));
    if (!bad && d) bad = `${name}：${d}`;
  }
  if (ok(!bad, bad)) pass(`${cases.map((c) => c[0]).join('、')}：預覽拖到 8、拖回 3、再到 6，提交的指紋＝直接做 6 格`);
}

/** plan v25 工作包 8.4：PreviewSession 逐格拖到 8、拖回 3、再拖到 6＝直接做 6 格（排快取開、斷言模式）。 */
function rowCachePreview() {
  section('edit：排快取 預覽拖到 8、拖回 3、再到 6＝直接 6 格');
  let bad = '';
  for (const [name, mat, kind, dir] of [
    ['fin 平移', 3, 'translate', [1, 0, 0]],
    ['Poly 外推', 6, 'push', [0, -1, 0]],
  ] as const) {
    const a = loadDoc({ demo: 1, scale: 1 });
    const b = loadDoc({ demo: 1, scale: 1 });
    const key = a.st.list().find((c) => c.mat === mat)!.key;
    const on0 = ROW_CACHE.on;
    ROW_CACHE.on = true;
    ROW_CACHE.assert = true;
    try {
      const ps = new PreviewSession(a, { keys: [key], kind, dir: [...dir] as Vec3 });
      for (let k = 1; k <= 8; k++) runSync(ps.to(k));
      for (let k = 7; k >= 3; k--) runSync(ps.to(k));
      for (let k = 4; k <= 6; k++) runSync(ps.to(k));
      ps.commit();
    } catch (e) {
      bad = `${name}：${(e as Error).message}`;
    } finally {
      ROW_CACHE.on = on0;
      ROW_CACHE.assert = false;
    }
    b.apply({ kind, keys: [key], dir: [...dir] as Vec3, n: 6 });
    const d = diffPrints(prints(a, null, true), prints(b, null, true));
    if (!bad && d) bad = `${name}：${d}`;
  }
  if (ok(!bad, bad)) pass('fin 平移、Poly 外推：預覽拖到 8、拖回 3、再到 6，提交的指紋＝直接做 6 格');
}
