// check edit（plan v25 工作包 1.3）：固定案例的指紋；預覽拖來拖去再提交＝直接 apply；每一步不變量；重播相同。
import { checkInvariants } from '../../src/core/history/history';
import { type Action, type Model, act, loadDoc, randomAction } from './cases';
import { diffPrints, prints } from './fingerprint';
import { compareFile } from './golden';
import { ok, pass, rng, section } from './util';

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
}
