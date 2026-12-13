// check practice（plan v27 第 7.3 節）：只在這一個檔案裡寫一種新的編輯操作「削皮」（peel：把選到的結構沿某個軸
// 削掉最外面一層，不動其他材質），登記之後經由 Doc.apply 執行、復原、重做，名牌和從頭重建一致。
// 引擎、Doc、擁有者一行都沒改：接口夠用。
import { type OpImpl, axisSign, registerOp, runSync } from '../../src/core/edit/ops';

import { getA, posA, rowKey, rowU, rowW } from '../../src/core/edit/axis';
import { AIR, bkeyVec } from '../../src/core/types';
import { readBox } from '../../src/core/store/table';
import { verifySteps } from '../../src/core/struct/verify';
import { loadDoc } from './cases';
import { eqBytes, ok, pass, section } from './util';

const peel: OpImpl = {
  steps: () => 1,
  *unit(ov, tag, op) {
    const { a, s } = axisSign(op.dir);
    // 每一排（沿軸 a 的一條線）裡，選到的結構最外面（s 方向）的那一格
    const last = new Map<number, number>();
    for (const [k, t] of ov.tags) {
      const [bx, by, bz] = bkeyVec(k);
      for (let i = 0; i < t.length; i++) {
        if (t[i] !== tag) continue;
        const p = [bx * 16 + (i & 15), by * 16 + ((i >> 4) & 15), bz * 16 + (i >> 8)];
        const q = p[a];
        const [u, w] = a === 0 ? [p[1], p[2]] : a === 1 ? [p[0], p[2]] : [p[0], p[1]];
        const r = rowKey(u, w);
        const c = last.get(r);
        if (c === undefined || (q - c) * s > 0) last.set(r, q);
      }
    }
    for (const [r, q] of last) {
      const u = rowU(r);
      const w = rowW(r);
      if (getA(ov, a, q, u, w) === AIR) continue;
      const [x, y, z] = posA(a, q, u, w);
      ov.set(x, y, z, AIR);
    }
    return null;
  },
};

export function run() {
  section('practice：新增一種操作只需要一個檔案（削皮）');
  registerOp('peel', peel);
  const doc = loadDoc({ demo: 1, scale: 1 });
  const dump = () => {
    const box = doc.content()!;
    return { box, data: readBox(doc.pool, doc.cur, box) };
  };
  const c = doc.st.list().sort((x, y) => y.count - x.count)[0];
  const before = dump();
  const res = doc.apply({ kind: 'peel', keys: [c.key], dir: [0, 1, 0], n: 1 });
  ok(res.changed && res.done === 1, `削皮有改到格子（done ${res.done}）`);
  const after = dump();
  ok(after.data.length > 0 && !eqBytes(before.data, after.data), '內容有變');
  // 只有選到的材質變成空氣：每格改變的位置，原本都是這個結構的材質
  if (after.box.x0 === before.box.x0 && after.box.y0 === before.box.y0 && after.box.z0 === before.box.z0 && after.box.x1 === before.box.x1 && after.box.y1 === before.box.y1 && after.box.z1 === before.box.z1) {
    let other = 0;
    for (let i = 0; i < before.data.length; i++) if (before.data[i] !== after.data[i] && (before.data[i] !== c.mat || after.data[i] !== AIR)) other++;
    ok(other === 0, `只有選到的材質變成空氣（其他 ${other} 格被動到）`);
  }
  const v1 = runSync(verifySteps(doc));
  ok(v1.ok, `削皮後名牌和從頭重建一致 ${v1.detail}`);
  doc.undo();
  const un = dump();
  ok(eqBytes(un.data, before.data), '復原回到原樣');
  doc.redo();
  const re = dump();
  ok(eqBytes(re.data, after.data), '重做和第一次相同');
  const v2 = runSync(verifySteps(doc));
  ok(v2.ok, `重做後名牌和從頭重建一致 ${v2.detail}`);
  pass('peel 經由 Doc.apply 執行、復原、重做');
}
