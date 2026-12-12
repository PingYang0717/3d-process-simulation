// check edit（plan v25 工作包 1.3）：固定案例的指紋；預覽拖來拖去再提交＝直接 apply；每一步不變量；重播相同。
import { checkInvariants } from '../../src/core/history/history';
import { computeRowMask, rowUniform } from '../../src/core/edit/rowmask';
import { lastWalk, posA, resetChangePoints, shiftSeg, walk, writeShift } from '../../src/core/edit/rows';
import type { Overlay } from '../../src/core/edit/overlay';
import { type Action, type Model, act, loadDoc, randomAction } from './cases';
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
