// check struct（plan v24 W2）：格子分組、key、名稱、格數、外框和舊核心的 initialLabeled 相同。
import { MATERIALS, type Volume, demoVolume, initialLabeled } from '../../src/legacy/volume/volume';
import { demoComplexVolume } from '../../src/legacy/volume/demoComplex';
import { matNameOf } from '../../src/legacy/volume/ops';
import { Pool } from '../../src/core/store/pool';
import { buildTable } from '../../src/core/store/build';
import { Structures, fragId } from '../../src/core/struct/graph';
import { fragAt } from '../../src/core/struct/local';
import { brickAt } from '../../src/core/store/table';
import { type Vec3, B, bkey } from '../../src/core/types';
import { ok, pass, section, time } from './util';

const matName = matNameOf(MATERIALS);

/** 新核心每一格的結構 key 的編號（照 keys 陣列）；和舊核心的 labels 逐格比。 */
export function compareCells(vol: Volume, legacyLabels: Int32Array, legacyKeys: string[], st: Structures, t: import('../../src/core/store/table').BrickTable, off: Vec3 = [0, 0, 0]) {
  const keyIdx = new Map(legacyKeys.map((k, i) => [k, i]));
  const idToLeg = new Map<number, number>();
  for (const s of st.byId.values()) idToLeg.set(s.id, keyIdx.get(s.comp.key) ?? -2);
  const { X, Y, Z } = vol;
  let bad = 0;
  let firstBad = '';
  for (let z = 0; z < Z; z++)
    for (let y = 0; y < Y; y++)
      for (let x = 0; x < X; x++) {
        const gx = x + off[0];
        const gy = y + off[1];
        const gz = z + off[2];
        const c = brickAt(t, gx >> 4, gy >> 4, gz >> 4);
        let want = -1;
        if (c !== -1) {
          const fi = fragAt(st.labelsOf(c), (((gz & 15) << 4) + (gy & 15)) * B + (gx & 15));
          if (fi >= 0) want = idToLeg.get(st.owner.get(fragId(bkey(gx >> 4, gy >> 4, gz >> 4), fi)) ?? -1) ?? -3;
        }
        const got = legacyLabels[(z * Y + y) * X + x];
        if (want !== got) {
          if (!bad) firstBad = `(${gx},${gy},${gz}) 新 ${want} 舊 ${got}`;
          bad++;
        }
      }
  return { bad, firstBad };
}

function one(name: string, vol: Volume) {
  const L = initialLabeled(vol, matName);
  const pool = new Pool();
  const t = buildTable(pool, vol.data, [vol.X, vol.Y, vol.Z]);
  const st = new Structures(pool, matName);
  const [, ms] = time(() => st.build(t));
  const comps = st.list();
  ok(comps.length === L.comps.length, `${name}：結構數 ${comps.length} / 舊 ${L.comps.length}`);
  let same = 0;
  for (const c of L.comps) {
    const n = comps.find((x) => x.key === c.key);
    const s = [(c.seed % vol.X), Math.floor(c.seed / vol.X) % vol.Y, Math.floor(c.seed / (vol.X * vol.Y))];
    if (n && n.label === c.label && n.mat === c.mat && n.count === c.count && n.bbox.x0 === c.bbox.x0 && n.bbox.x1 === c.bbox.x1 && n.bbox.y0 === c.bbox.y0 && n.bbox.y1 === c.bbox.y1 && n.bbox.z0 === c.bbox.z0 && n.bbox.z1 === c.bbox.z1 && n.seed.join() === s.join()) same++;
    else ok(false, `${name}：${c.key} ${c.label} 不同（新：${n ? `${n.label} ${n.count}` : '沒有'}）`);
  }
  const { bad, firstBad } = compareCells(vol, L.labels, L.comps.map((c) => c.key), st, t);
  ok(!bad, `${name}：逐格分組不同 ${bad} 格 ${firstBad}`);
  if (same === L.comps.length && !bad) pass(`${name}：${same} 個結構的 key、名稱、格數、外框、第一格與逐格分組都相同；建立 ${ms.toFixed(0)} ms（單核）`);
  return ms;
}

export function run() {
  section('struct：初次標記與命名');
  one('簡單範例 ×1', demoVolume(1));
  one('複雜範例 ×1', demoComplexVolume(1));
  const ms = one('簡單範例 ×3', demoVolume(3));
  ok(ms < 2000, `×3 全量建立 ${ms.toFixed(0)} ms（預算 2 秒）`);
}
