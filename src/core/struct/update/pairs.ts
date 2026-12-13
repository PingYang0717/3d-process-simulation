// 階段 1：換掉的磚逐格看一次。改到的格子的外框 R；（舊片段, 新片段）這一對有幾格、第一格（之後的相連與投票都用這一對）。
import { type Progress } from '../../edit/engine';
import { AIR, B, BS } from '../../types';
import { scanPairs } from './scan';
import { type UpdateCtx, TICK, due, oldOwner, updateStats } from './context';

/** scanPairs 回傳的磚內外框：x0 y0 z0 x1 y1 z1。 */
const scanBox = new Int32Array(6);

export function* scanChanged(c: UpdateCtx): Generator<Progress, void> {
  const { st } = c;
  let nb = 0;
  let changedCells = 0;
  let R = c.R;
  let pairCnt = c.pairCnt;
  let pairFirst = c.pairFirst;
  for (const [bk, ch] of c.changed) {
    if ((++nb & 63) === 0 && due(c)) {
      yield TICK;
      c.ty = performance.now();
    }
    const ol = st.labelsOf(ch.before);
    const nl = st.labelsOf(ch.after);
    const od = ch.before >= 0 ? st.pool.data(ch.before) : null;
    const nd = ch.after >= 0 ? st.pool.data(ch.after) : null;
    const om = -ch.before - 1;
    const nm = -ch.after - 1;
    const own = new Int32Array(ol.frags.length);
    for (let f = 0; f < own.length; f++) own[f] = oldOwner(c, bk, f);
    const pairs = new Map<number, [number, number]>();
    c.brickInfo.set(bk, { ol, nl, own, pairs });
    const oloc = ol.local;
    const nloc = nl.local;
    const oU = ol.frags.length ? 0 : -1;
    const nU = nl.frags.length ? 0 : -1;
    let lx0 = 16;
    let ly0 = 16;
    let lz0 = 16;
    let lx1 = -1;
    let ly1 = -1;
    let lz1 = -1;
    const oN = ol.frags.length + 1;
    const nN = nl.frags.length + 1;
    const size = oN * nN;
    if (pairCnt.length < size) {
      pairCnt = new Int32Array(size * 2);
      pairFirst = new Int32Array(size * 2);
    }
    const cnt = pairCnt;
    const fst = pairFirst;
    cnt.fill(0, 0, size);
    if (!od && !nd) {
      // 整塊換成另一種整塊
      cnt[(oU + 1) * nN + nU + 1] = BS;
      fst[(oU + 1) * nN + nU + 1] = 0;
      changedCells += BS;
      lx0 = ly0 = lz0 = 0;
      lx1 = ly1 = lz1 = 15;
    } else {
      changedCells += scanPairs(oloc, nloc, od, nd, oU, nU, om, nm, nN, cnt, fst, scanBox);
      lx0 = scanBox[0];
      ly0 = scanBox[1];
      lz0 = scanBox[2];
      lx1 = scanBox[3];
      ly1 = scanBox[4];
      lz1 = scanBox[5];
    }
    for (let k = 0; k < size; k++) if (cnt[k]) pairs.set(Math.floor(k / nN) * 65536 + (k % nN), [cnt[k], fst[k]]);
    if (lx1 >= 0) {
      const [bx, by, bz] = ch.brick;
      const g = { x0: bx * B + lx0, y0: by * B + ly0, z0: bz * B + lz0, x1: bx * B + lx1, y1: by * B + ly1, z1: bz * B + lz1 };
      if (!R) R = g;
      else {
        R.x0 = Math.min(R.x0, g.x0);
        R.y0 = Math.min(R.y0, g.y0);
        R.z0 = Math.min(R.z0, g.z0);
        R.x1 = Math.max(R.x1, g.x1);
        R.y1 = Math.max(R.y1, g.y1);
        R.z1 = Math.max(R.z1, g.z1);
      }
    }
    // 舊材質和新材質不同的一對＝改到的格子；舊的不是空氣 → 那個結構掉了格子
    for (const key of pairs.keys()) {
      const of = Math.floor(key / 65536) - 1;
      const nf = (key % 65536) - 1;
      if (of < 0) continue;
      const newMat = nf < 0 ? AIR : nl.frags[nf].mat;
      if (ol.frags[of].mat !== newMat && own[of] >= 0) c.lost.add(own[of]);
    }
  }
  c.nb = nb;
  c.R = R;
  c.pairCnt = pairCnt;
  c.pairFirst = pairFirst;
  c.changedCells = changedCells;
  updateStats.changedCells = changedCells;
}
