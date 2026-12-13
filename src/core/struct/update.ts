// 一步之後的名牌更新（plan v24 §3.4、〈指導〉6.5）：只重看換掉的磚與受影響的結構，以片段為單位，
// 結果（格子分組、key、名稱、清單順序）和舊核心的 relabelInPlace 相同。
//
// 舊核心的做法（volume.ts relabelInPlace）換成片段的說法：
//   R＝改到的格子的外框；lost＝有格子被改到的結構；touched＝R 外擴一格裡有格子的結構；intact＝touched 但不是 lost。
//   「新片段」＝改到的格子＋lost 結構的格子（不是空氣）相連的一團；新片段碰到同材質的 intact 結構就接上。
//   一類＝一個結果結構。順序：含 intact 的類依其中最小的舊編號，之後只有新片段的類依掃描順序最前面那一格。
//   投票：intact 把全部格數投給自己那一類；lost 的每一格（平移的照位移）落在哪一類就投哪一類，依第一次碰到的掃描順序插入。
//   編號：含 intact 的類用其中最小的舊編號；其他 intact 與 lost 空出來的編號由小到大給只有新片段的類；最後把尾巴搬進空位。
import type { BrickChange } from '../store/txn';
import { type BrickTable, brickAt } from '../store/table';
import { type Box, AIR, B, BS, bkey, bkeyVec, scanKey } from '../types';
import { type MoveHint, type SInfo, type StructPatch, type Structures, UnionFind, firstKey, fragId, globalBox } from './graph';
import type { SlotLabels } from './local';
import { nameByVotes } from './names';
import type { Progress } from '../edit/engine';

interface FragRec {
  id: number;
  mat: number;
  count: number;
  box: Box;
  first: number;
}

let pairCnt = new Int32Array(4096);
let pairFirst = new Int32Array(4096);

export const updateStats = { changedCells: 0, frags: 0, voteCells: 0, votePairs: 0, ms: 0, phases: {} as Record<string, number> };

/**
 * 平移的投票（plan v25 工作包 6.1）：pairs＝每塊來源磚和它位移後落到的（最多 2 塊）目標磚成對計數；
 * false＝原本的逐格路徑（測試對照用）。onVotes：測試用，拿到傳給 nameByVotes 的 votes 陣列。
 */
export const voteConfig: { pairs: boolean; onVotes: ((votes: [number, number, number][]) => void) | null } = { pairs: true, onVotes: null };

const tgtCnt = [new Int32Array(1024), new Int32Array(1024)];
const tgtFirst = [new Int32Array(1024), new Int32Array(1024)];

/** scanPairs 回傳的磚內外框：x0 y0 z0 x1 y1 z1。 */
const scanBox = new Int32Array(6);

/**
 * 階段 1 的逐格迴圈（plan v27 第 3.2 節）：獨立的一般函式，參數只有數字與陣列，讓引擎能穩定地最佳化它
 * （放在大產生器裡時會一再被退回未最佳化的版本，時間在 22 與 190 ms 之間跳）。
 * 逐格累加（舊片段, 新片段）這一對的格數與第一格（cnt、fst），回傳舊新資料不同的格數，改到的格子的磚內外框寫進 out。
 * 依輸入的種類分四個版本，迴圈裡不再有「陣列可能是 null」的判斷；四個版本的結果完全相同：
 * scan8（主要路徑：兩邊都是一般磚、磚內名牌都是 Uint8Array）、scanOldUniform／scanNewUniform（一邊是整塊同材質，值是 om／nm）、
 * scanAny（其他：磚內名牌是 Uint16Array 等；可以慢）。
 */
function scanPairs(oloc: Uint8Array | Uint16Array | null, nloc: Uint8Array | Uint16Array | null, od: Uint8Array | null, nd: Uint8Array | null, oU: number, nU: number, om: number, nm: number, nN: number, cnt: Int32Array, fst: Int32Array, out: Int32Array): number {
  const o8 = oloc instanceof Uint8Array;
  const n8 = nloc instanceof Uint8Array;
  if (o8 && n8 && od && nd) return scan8(oloc, nloc, od, nd, nN, cnt, fst, out);
  if (!oloc && !od && n8 && nd) return scanOldUniform(nloc, nd, oU, om, nN, cnt, fst, out);
  if (!nloc && !nd && o8 && od) return scanNewUniform(oloc, od, nU, nm, nN, cnt, fst, out);
  return scanAny(oloc, nloc, od, nd, oU, nU, om, nm, nN, cnt, fst, out);
}

function scan8(oloc: Uint8Array, nloc: Uint8Array, od: Uint8Array, nd: Uint8Array, nN: number, cnt: Int32Array, fst: Int32Array, out: Int32Array): number {
  let lx0 = 16;
  let ly0 = 16;
  let lz0 = 16;
  let lx1 = -1;
  let ly1 = -1;
  let lz1 = -1;
  let changedCells = 0;
  for (let i = 0; i < BS; i++) {
    const k = oloc[i] * nN + nloc[i];
    if (cnt[k]++ === 0) fst[k] = i;
    if (od[i] !== nd[i]) {
      changedCells++;
      const x = i & 15;
      const y = (i >> 4) & 15;
      const z = i >> 8;
      if (x < lx0) lx0 = x;
      if (x > lx1) lx1 = x;
      if (y < ly0) ly0 = y;
      if (y > ly1) ly1 = y;
      if (z < lz0) lz0 = z;
      if (z > lz1) lz1 = z;
    }
  }
  return setBox(out, changedCells, lx0, ly0, lz0, lx1, ly1, lz1);
}

function scanOldUniform(nloc: Uint8Array, nd: Uint8Array, oU: number, om: number, nN: number, cnt: Int32Array, fst: Int32Array, out: Int32Array): number {
  let lx0 = 16;
  let ly0 = 16;
  let lz0 = 16;
  let lx1 = -1;
  let ly1 = -1;
  let lz1 = -1;
  let changedCells = 0;
  const base = (oU + 1) * nN;
  for (let i = 0; i < BS; i++) {
    const k = base + nloc[i];
    if (cnt[k]++ === 0) fst[k] = i;
    if (om !== nd[i]) {
      changedCells++;
      const x = i & 15;
      const y = (i >> 4) & 15;
      const z = i >> 8;
      if (x < lx0) lx0 = x;
      if (x > lx1) lx1 = x;
      if (y < ly0) ly0 = y;
      if (y > ly1) ly1 = y;
      if (z < lz0) lz0 = z;
      if (z > lz1) lz1 = z;
    }
  }
  return setBox(out, changedCells, lx0, ly0, lz0, lx1, ly1, lz1);
}

function scanNewUniform(oloc: Uint8Array, od: Uint8Array, nU: number, nm: number, nN: number, cnt: Int32Array, fst: Int32Array, out: Int32Array): number {
  let lx0 = 16;
  let ly0 = 16;
  let lz0 = 16;
  let lx1 = -1;
  let ly1 = -1;
  let lz1 = -1;
  let changedCells = 0;
  const add = nU + 1;
  for (let i = 0; i < BS; i++) {
    const k = oloc[i] * nN + add;
    if (cnt[k]++ === 0) fst[k] = i;
    if (od[i] !== nm) {
      changedCells++;
      const x = i & 15;
      const y = (i >> 4) & 15;
      const z = i >> 8;
      if (x < lx0) lx0 = x;
      if (x > lx1) lx1 = x;
      if (y < ly0) ly0 = y;
      if (y > ly1) ly1 = y;
      if (z < lz0) lz0 = z;
      if (z > lz1) lz1 = z;
    }
  }
  return setBox(out, changedCells, lx0, ly0, lz0, lx1, ly1, lz1);
}

function scanAny(oloc: Uint8Array | Uint16Array | null, nloc: Uint8Array | Uint16Array | null, od: Uint8Array | null, nd: Uint8Array | null, oU: number, nU: number, om: number, nm: number, nN: number, cnt: Int32Array, fst: Int32Array, out: Int32Array): number {
  let lx0 = 16;
  let ly0 = 16;
  let lz0 = 16;
  let lx1 = -1;
  let ly1 = -1;
  let lz1 = -1;
  let changedCells = 0;
  for (let i = 0; i < BS; i++) {
    const k = (oloc ? oloc[i] : oU + 1) * nN + (nloc ? nloc[i] : nU + 1);
    if (cnt[k]++ === 0) fst[k] = i;
    if ((od ? od[i] : om) !== (nd ? nd[i] : nm)) {
      changedCells++;
      const x = i & 15;
      const y = (i >> 4) & 15;
      const z = i >> 8;
      if (x < lx0) lx0 = x;
      if (x > lx1) lx1 = x;
      if (y < ly0) ly0 = y;
      if (y > ly1) ly1 = y;
      if (z < lz0) lz0 = z;
      if (z > lz1) lz1 = z;
    }
  }
  return setBox(out, changedCells, lx0, ly0, lz0, lx1, ly1, lz1);
}

function setBox(out: Int32Array, changedCells: number, lx0: number, ly0: number, lz0: number, lx1: number, ly1: number, lz1: number): number {
  out[0] = lx0;
  out[1] = ly0;
  out[2] = lz0;
  out[3] = lx1;
  out[4] = ly1;
  out[5] = lz1;
  return changedCells;
}

/** 讓出的間隔（plan v25 工作包 5.2）：各階段之間，以及階段 1、4、6 的磚迴圈每 64 塊磚檢查一次。 */
const YIELD_MS = 8;
const TICK: Progress = { phase: 'structs', done: 0, total: 0, cancellable: false };

/**
 * 一步之後的名牌更新（產生器：中途讓出，cancellable: false）。回傳 patch，還沒套用（由 PendingCommit.finish 套用）。
 * 套用之前不改 st.byId、st.owner、st.order（會動到的只有 st.keySeq、st.nextId 與磚內名牌快取）。
 */
export function* updateStructures(st: Structures, before: BrickTable, after: BrickTable, changes: BrickChange[], move: MoveHint | null): Generator<Progress, StructPatch> {
  const t0 = performance.now();
  let ty = t0;
  const due = () => performance.now() - ty > YIELD_MS;
  let tp = t0;
  let last = '1';
  const phase = (n: string) => {
    const now = performance.now();
    updateStats.phases[last] = (updateStats.phases[last] ?? 0) + now - tp;
    tp = now;
    last = n;
  };
  const prevOrder = st.order.slice();
  const prevIndex = new Map<number, number>();
  prevOrder.forEach((id, i) => prevIndex.set(id, i));
  const changed = new Map<number, BrickChange>();
  for (const c of changes) changed.set(bkey(c.brick[0], c.brick[1], c.brick[2]), c);
  const oldOwner = (bk: number, fi: number) => st.owner.get(fragId(bk, fi)) ?? -1;

  // 1. 換掉的磚逐格看一次：改到的格子的外框 R；（舊片段, 新片段）這一對有幾格、第一格（之後的相連與投票都用這一對）
  const lost = new Set<number>();
  let R: Box | null = null;
  interface BInfo {
    ol: SlotLabels;
    nl: SlotLabels;
    own: Int32Array;
    /** 每一對：key＝(舊片段+1)×65536＋(新片段+1) → [格數, 第一格]。 */
    pairs: Map<number, [number, number]>;
  }
  const brickInfo = new Map<number, BInfo>();
  let changedCells = 0;
  let nb = 0;
  for (const [bk, c] of changed) {
    if ((++nb & 63) === 0 && due()) {
      yield TICK;
      ty = performance.now();
    }
    const ol = st.labelsOf(c.before);
    const nl = st.labelsOf(c.after);
    const od = c.before >= 0 ? st.pool.data(c.before) : null;
    const nd = c.after >= 0 ? st.pool.data(c.after) : null;
    const om = -c.before - 1;
    const nm = -c.after - 1;
    const own = new Int32Array(ol.frags.length);
    for (let f = 0; f < own.length; f++) own[f] = oldOwner(bk, f);
    const pairs = new Map<number, [number, number]>();
    brickInfo.set(bk, { ol, nl, own, pairs });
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
      const [bx, by, bz] = c.brick;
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
      if (ol.frags[of].mat !== newMat && own[of] >= 0) lost.add(own[of]);
    }
  }
  updateStats.changedCells = changedCells;
  if (!R) return emptyPatch(st);
  if (due()) {
    yield TICK;
    ty = performance.now();
  }

  phase('2');
  // 2. touched：R 外擴一格裡有格子的結構（舊的表）
  const ex: Box = { x0: R.x0 - 1, y0: R.y0 - 1, z0: R.z0 - 1, x1: R.x1 + 1, y1: R.y1 + 1, z1: R.z1 + 1 };
  const touched = new Set<number>();
  for (let bz = ex.z0 >> 4; bz <= ex.z1 >> 4; bz++)
    for (let by = ex.y0 >> 4; by <= ex.y1 >> 4; by++)
      for (let bx = ex.x0 >> 4; bx <= ex.x1 >> 4; bx++) {
        const code = brickAt(before, bx, by, bz);
        if (code === -1) continue;
        const l = st.labelsOf(code);
        const bk = bkey(bx, by, bz);
        l.frags.forEach((f, fi) => {
          const o = oldOwner(bk, fi);
          if (o < 0 || touched.has(o)) return;
          const g = globalBox(bx, by, bz, f.box);
          const x0 = Math.max(g.x0, ex.x0);
          const x1 = Math.min(g.x1, ex.x1);
          const y0 = Math.max(g.y0, ex.y0);
          const y1 = Math.min(g.y1, ex.y1);
          const z0 = Math.max(g.z0, ex.z0);
          const z1 = Math.min(g.z1, ex.z1);
          if (x0 > x1 || y0 > y1 || z0 > z1) return;
          if (!l.local) return void touched.add(o);
          for (let z = z0; z <= z1; z++)
            for (let y = y0; y <= y1; y++)
              for (let x = x0; x <= x1; x++)
                if (l.local[(((z & 15) << 4) + (y & 15)) * B + (x & 15)] === fi + 1) {
                  touched.add(o);
                  return;
                }
        });
      }

  phase('3');
  if (due()) {
    yield TICK;
    ty = performance.now();
  }
  // 3. 節點：換掉的磚的新片段（各自一個）、lost 結構在沒換的磚裡的片段（各自一個）、其他結構（整個一個）
  const nodeIdx = new Map<number, number>();
  const nodeKeys: number[] = [];
  const node = (key: number) => {
    let n = nodeIdx.get(key);
    if (n === undefined) {
      n = nodeKeys.length;
      nodeIdx.set(key, n);
      nodeKeys.push(key);
    }
    return n;
  };
  const structNode = (id: number) => node(-id);
  const freshFrag = new Set<number>(); // 有「新」的格子的新片段
  const unions: [number, number][] = [];
  // 新片段 → 節點；材質沒變的一對：舊的屬於 lost＝新的，其他結構的＝接回那個結構；材質變了＝新的
  for (const [bk, info] of brickInfo) {
    const { ol, nl, own, pairs } = info;
    nl.frags.forEach((_, fi) => node(fragId(bk, fi)));
    for (const key of pairs.keys()) {
      const of = Math.floor(key / 65536) - 1;
      const nf = (key % 65536) - 1;
      if (nf < 0) continue;
      const nid = fragId(bk, nf);
      if (of < 0 || ol.frags[of].mat !== nl.frags[nf].mat) {
        freshFrag.add(nid);
        continue;
      }
      const o = own[of];
      if (o < 0 || lost.has(o)) freshFrag.add(nid);
      else unions.push([node(nid), structNode(o)]);
    }
  }
  // lost 結構在沒換的磚裡的片段
  const active = new Set<number>(changed.keys());
  for (const o of lost) {
    const s = st.byId.get(o)!;
    for (const [bk, fis] of s.bricks) {
      if (changed.has(bk)) continue;
      active.add(bk);
      for (const fi of fis) {
        node(fragId(bk, fi));
        freshFrag.add(fragId(bk, fi));
      }
    }
  }
  for (const k of touched) if (!lost.has(k)) structNode(k);

  // 節點的查法（新的表）：換掉的磚＝片段；沒換的磚＝ lost 的片段或那個結構
  const nodeOfNew = (bk: number, fi: number, create: boolean): number => {
    if (fi < 0) return -1;
    if (changed.has(bk)) return nodeIdx.get(fragId(bk, fi)) ?? -1;
    const o = oldOwner(bk, fi);
    if (o < 0) return -1;
    if (lost.has(o)) return nodeIdx.get(fragId(bk, fi)) ?? -1;
    return create ? structNode(o) : (nodeIdx.get(-o) ?? -1);
  };

  phase('4');
  if (due()) {
    yield TICK;
    ty = performance.now();
  }
  // 4. 相連：active 的磚和六個鄰居貼著的面
  const faceJoins: [number, number][] = [];
  nb = 0;
  for (const bk of active) {
    if ((++nb & 63) === 0 && due()) {
      yield TICK;
      ty = performance.now();
    }
    const [bx, by, bz] = bkeyVec(bk);
    const ca = brickAt(after, bx, by, bz);
    for (let a = 0; a < 3; a++)
      for (const d of [-1, 1]) {
        const nx = bx + (a === 0 ? d : 0);
        const ny = by + (a === 1 ? d : 0);
        const nz = bz + (a === 2 ? d : 0);
        const nk = bkey(nx, ny, nz);
        if (active.has(nk) && nk < bk) continue;
        const cn = brickAt(after, nx, ny, nz);
        if (ca === -1 || cn === -1) continue;
        const join = (fa: number, fb: number) => {
          const p = nodeOfNew(Math.floor(fa / 4096), fa % 4096, true);
          const q = nodeOfNew(Math.floor(fb / 4096), fb % 4096, true);
          if (p >= 0 && q >= 0) faceJoins.push([p, q]);
        };
        if (d > 0) st.joinFace(ca, bk, cn, nk, a, join);
        else st.joinFace(cn, nk, ca, bk, a, join);
      }
  }
  const uf = new UnionFind(nodeKeys.length);
  for (const [p, q] of unions) uf.union(p, q);
  for (const [p, q] of faceJoins) uf.union(p, q);

  phase('5');
  if (due()) {
    yield TICK;
    ty = performance.now();
  }
  // 5. 每一團：有沒有新的格子、含哪些舊結構
  interface Group {
    nodes: number[];
    gs: number[];
    fresh: boolean;
  }
  const groups = new Map<number, Group>();
  for (let n = 0; n < nodeKeys.length; n++) {
    const r = uf.find(n);
    let g = groups.get(r);
    if (!g) groups.set(r, (g = { nodes: [], gs: [], fresh: false }));
    g.nodes.push(n);
    const k = nodeKeys[n];
    if (k < 0) g.gs.push(-k);
    else if (freshFrag.has(k)) g.fresh = true;
  }
  // 一團的所有新片段（新的表）
  const fragRec = (bk: number, fi: number): FragRec => {
    const [bx, by, bz] = bkeyVec(bk);
    const l = st.labelsOf(brickAt(after, bx, by, bz));
    const f = l.frags[fi];
    return { id: fragId(bk, fi), mat: f.mat, count: f.count, box: globalBox(bx, by, bz, f.box), first: firstKey(bx, by, bz, f.first) };
  };
  const fragsOf = (g: Group): FragRec[] => {
    const out: FragRec[] = [];
    for (const n of g.nodes) {
      const k = nodeKeys[n];
      if (k >= 0) out.push(fragRec(Math.floor(k / 4096), k % 4096));
      else {
        const s = st.byId.get(-k)!;
        for (const [bk, fis] of s.bricks) if (!changed.has(bk)) for (const fi of fis) out.push(fragRec(bk, fi));
      }
    }
    return out;
  };

  interface Cls {
    g: Group;
    gs: number[];
    info: SInfo;
    minIdx: number;
  }
  const classes: Cls[] = [];
  const kept: { old: SInfo; info: SInfo }[] = [];
  const groupClass = new Map<number, number>(); // 團的根 → 類別（只有 class）
  for (const [root, g] of groups) {
    const gs = g.gs.filter((k) => !lost.has(k)).sort((p, q) => prevIndex.get(p)! - prevIndex.get(q)!);
    const isClass = g.fresh || !gs.length || gs.some((k) => touched.has(k));
    if (!isClass) {
      // 沒有新的格子、也沒被碰到：照舊，只是換掉的磚裡的片段換了編號
      const old = st.byId.get(gs[0])!;
      const fs = fragsOf(g);
      const info = st.newInfo(fs);
      info.comp = old.comp;
      kept.push({ old, info });
      continue;
    }
    const fs = fragsOf(g);
    const info = st.newInfo(fs);
    if (gs.length) info.comp.seed = st.byId.get(gs[0])!.comp.seed;
    groupClass.set(root, -1);
    classes.push({ g, gs, info, minIdx: gs.length ? prevIndex.get(gs[0])! : Infinity });
  }
  // 順序：含 intact 的依最小的舊編號；只有新片段的依第一格
  classes.sort((p, q) => (p.minIdx === q.minIdx ? 0 : p.minIdx < q.minIdx ? -1 : 1) || p.info.first - q.info.first);
  classes.forEach((c, i) => groupClass.set(uf.find(c.g.nodes[0]), i));
  const classOfNode = (n: number) => (n < 0 ? -1 : (groupClass.get(uf.find(n)) ?? -1));

  phase('6');
  if (due()) {
    yield TICK;
    ty = performance.now();
  }
  // 6. 投票
  const votes: [number, number, number][] = [];
  classes.forEach((c, ci) => {
    for (const k of c.gs) votes.push([ci, prevIndex.get(k)!, st.byId.get(k)!.comp.count]);
  });
  const lv = new Map<number, { c: number; o: number; n: number; first: number }>();
  const nOld = prevOrder.length;
  const vote = (ci: number, o: number, n: number, first: number) => {
    if (ci < 0) return;
    const key = ci * nOld + o;
    const e = lv.get(key);
    if (e) {
      e.n += n;
      if (first < e.first) e.first = first;
    } else lv.set(key, { c: ci, o, n, first });
  };
  let voteCells = 0;
  const shift = move?.shift ?? [0, 0, 0];
  // 沒換的磚：整個片段原地不動，一次投；換掉的磚：照（舊片段, 新片段）這一對投
  for (const o of lost) {
    if (move?.ids.has(o)) continue;
    const s = st.byId.get(o)!;
    const oi = prevIndex.get(o)!;
    for (const [bk, fis] of s.bricks) {
      if (changed.has(bk)) continue;
      if ((++nb & 63) === 0 && due()) {
        yield TICK;
        ty = performance.now();
      }
      const [bx, by, bz] = bkeyVec(bk);
      const ol = st.labelsOf(brickAt(before, bx, by, bz));
      for (const fi of fis) {
        const f = ol.frags[fi];
        vote(classOfNode(nodeIdx.get(fragId(bk, fi)) ?? -1), oi, f.count, firstKey(bx, by, bz, f.first));
      }
    }
  }
  for (const [bk, info] of brickInfo) {
    if ((++nb & 63) === 0 && due()) {
      yield TICK;
      ty = performance.now();
    }
    const [bx, by, bz] = bkeyVec(bk);
    for (const [key, [n, first]] of info.pairs) {
      const of = Math.floor(key / 65536) - 1;
      const nf = (key % 65536) - 1;
      if (of < 0 || nf < 0) continue;
      const o = info.own[of];
      if (o < 0 || !lost.has(o) || move?.ids.has(o)) continue;
      vote(classOfNode(nodeIdx.get(fragId(bk, nf)) ?? -1), prevIndex.get(o)!, n, firstKey(bx, by, bz, first));
    }
  }
  // 平移的結構：每一格照位移找新的位置（目標磚的「片段 → 類別」查表留著重複用）
  const clsCache = new Map<number, { loc: Uint8Array | Uint16Array | null; cls: Int32Array }>();
  const clsOfBrick = (tbx: number, tby: number, tbz: number) => {
    const tk = bkey(tbx, tby, tbz);
    let e = clsCache.get(tk);
    if (!e) {
      const code = brickAt(after, tbx, tby, tbz);
      const l = st.labelsOf(code);
      const cls = new Int32Array(Math.max(1, l.frags.length)).fill(-1);
      l.frags.forEach((_, fi) => (cls[fi] = classOfNode(nodeOfNew(tk, fi, false))));
      e = { loc: l.local, cls: l.frags.length ? cls : new Int32Array([-1]) };
      clsCache.set(tk, e);
    }
    return e;
  };
  // 位移只沿一個軸：每塊來源磚位移後最多落在 2 塊目標磚，對每塊目標磚的每個片段統計（格數, 來源磚內最小的格子索引），
  // 一對投一次（和逐格投的總數、最小的 first 相同：磚內索引的大小順序和 scanKey 一致）。
  const nz = (shift[0] ? 1 : 0) + (shift[1] ? 1 : 0) + (shift[2] ? 1 : 0);
  const ax = shift[0] ? 0 : shift[1] ? 1 : 2;
  const pairs = voteConfig.pairs && nz === 1;
  let votePairs = 0;
  for (const o of lost) {
    if (!move?.ids.has(o)) continue;
    const s = st.byId.get(o)!;
    const oi = prevIndex.get(o)!;
    for (const [bk, fis] of s.bricks) {
      if ((++nb & 63) === 0 && due()) {
        yield TICK;
        ty = performance.now();
      }
      const [bx, by, bz] = bkeyVec(bk);
      const ol = st.labelsOf(brickAt(before, bx, by, bz));
      const want = new Uint8Array(ol.frags.length + 1);
      for (const fi of fis) want[fi + 1] = 1;
      if (pairs) {
        const d = shift[ax];
        const b0 = [bx, by, bz][ax] * B;
        const lsh = ax === 0 ? 0 : ax === 1 ? 4 : 8;
        const stride = 1 << lsh;
        // 兩塊目標磚（沿 ax）：第一格位移後所在的磚、最後一格位移後所在的磚
        const t0 = (b0 + d) >> 4;
        const sides: { loc: Uint8Array | Uint16Array | null; cls: Int32Array; n: number }[] = [];
        for (let k = 0; k < 2; k++) {
          const tbv = [bx, by, bz];
          tbv[ax] = t0 + k;
          const e = clsOfBrick(tbv[0], tbv[1], tbv[2]);
          const n = e.loc ? e.cls.length + 1 : 2;
          if (tgtCnt[k].length < n) {
            tgtCnt[k] = new Int32Array(n * 2);
            tgtFirst[k] = new Int32Array(n * 2);
          }
          tgtCnt[k].fill(0, 0, n);
          sides.push({ loc: e.loc, cls: e.cls, n });
        }
        const uni = !ol.local;
        for (let i = 0; i < BS; i++) {
          if (uni ? !want[1] : !want[ol.local![i]]) continue;
          voteCells++;
          const l = (i >> lsh) & 15;
          const g = l + d + b0;
          const k = (g >> 4) - t0;
          const ti = i + ((g & 15) - l) * stride;
          const sd = sides[k];
          const tf = sd.loc ? sd.loc[ti] : 1;
          if (tgtCnt[k][tf]++ === 0) tgtFirst[k][tf] = i;
        }
        for (let k = 0; k < 2; k++) {
          const sd = sides[k];
          const cnt = tgtCnt[k];
          for (let tf = 1; tf < sd.n; tf++) {
            if (!cnt[tf]) continue;
            votePairs++;
            vote(sd.cls[tf - 1], oi, cnt[tf], firstKey(bx, by, bz, tgtFirst[k][tf]));
          }
        }
        continue;
      }
      let lastTb = NaN;
      let tl: Uint8Array | Uint16Array | null = null;
      let tc = new Int32Array(1);
      let pc = -2;
      let pn = 0;
      let pf = 0;
      const flush = () => {
        if (pc >= 0) vote(pc, oi, pn, pf);
      };
      for (let i = 0; i < BS; i++) {
        if (ol.local ? !want[ol.local[i]] : !want[1]) continue;
        voteCells++;
        const tx = bx * B + (i & 15) + shift[0];
        const ty = by * B + ((i >> 4) & 15) + shift[1];
        const tz = bz * B + (i >> 8) + shift[2];
        const tb = bkey(tx >> 4, ty >> 4, tz >> 4);
        if (tb !== lastTb) {
          lastTb = tb;
          const e = clsOfBrick(tx >> 4, ty >> 4, tz >> 4);
          tl = e.loc;
          tc = e.cls;
        }
        const ti = (((tz & 15) << 4) + (ty & 15)) * B + (tx & 15);
        const c = tl ? (tl[ti] ? tc[tl[ti] - 1] : -1) : tc[0];
        if (c === pc) pn++;
        else {
          flush();
          pc = c;
          pn = 1;
          pf = scanKey(bx * B + (i & 15), by * B + ((i >> 4) & 15), bz * B + (i >> 8));
        }
      }
      flush();
    }
  }
  updateStats.votePairs = votePairs;
  updateStats.voteCells = voteCells;
  const lostVotes = [...lv.values()].sort((p, q) => p.first - q.first);
  for (const e of lostVotes) votes.push([e.c, e.o, e.n]);
  voteConfig.onVotes?.(votes);
  const prevComps = prevOrder.map((id) => st.byId.get(id)!.comp);
  const keySeqBefore = st.keySeq;
  const named = nameByVotes(
    prevComps,
    classes.map((c) => c.info.comp),
    votes,
    st.matName,
    () => `c${st.keySeq++}`,
  );
  classes.forEach((c, i) => {
    c.info.comp.key = named[i].key;
    c.info.comp.label = named[i].label;
  });

  phase('7');
  if (due()) {
    yield TICK;
    ty = performance.now();
  }
  // 7. 編號（清單順序）：搬自 relabelInPlace
  const keptId = new Map(kept.map((k) => [k.old.id, k.info.id]));
  const comps: number[] = prevOrder.map((id) => keptId.get(id) ?? id);
  const target = new Int32Array(classes.length).fill(-1);
  const freed: number[] = [];
  classes.forEach((c, ci) => {
    if (!c.gs.length) return;
    const t = prevIndex.get(c.gs[0])!;
    target[ci] = t;
    comps[t] = c.info.id;
    for (const g of c.gs) if (g !== c.gs[0]) freed.push(prevIndex.get(g)!);
  });
  for (const k of lost) freed.push(prevIndex.get(k)!);
  freed.sort((p, q) => p - q);
  let fi = 0;
  classes.forEach((c, ci) => {
    if (target[ci] >= 0) return;
    if (fi < freed.length) target[ci] = freed[fi++];
    else {
      target[ci] = comps.length;
      comps.push(c.info.id);
    }
    comps[target[ci]] = c.info.id;
  });
  const holes = new Set(freed.slice(fi));
  let n = comps.length;
  for (const h of freed.slice(fi)) {
    while (n > 0 && holes.has(n - 1)) n--;
    if (h >= n) continue;
    comps[h] = comps[n - 1];
    holes.delete(h);
    n--;
  }
  while (n > 0 && holes.has(n - 1)) n--;
  comps.length = n;

  phase('8');
  if (due()) {
    yield TICK;
    ty = performance.now();
  }
  // 8. 補丁：換掉的結構、片段歸屬
  const removed: SInfo[] = [];
  const removedIds = new Set<number>();
  const rm = (id: number) => {
    if (removedIds.has(id)) return;
    removedIds.add(id);
    removed.push(st.byId.get(id)!);
  };
  for (const k of lost) rm(k);
  for (const c of classes) for (const g of c.gs) rm(g);
  for (const k of kept) rm(k.old.id);
  const added = [...classes.map((c) => c.info), ...kept.map((k) => k.info)];
  const own = new Map<number, [number, number]>();
  for (const [bk, info] of brickInfo) {
    const m = Math.max(info.ol.frags.length, info.nl.frags.length);
    for (let f = 0; f < m; f++) own.set(fragId(bk, f), [f < info.ol.frags.length ? oldOwner(bk, f) : -1, -1]);
  }
  for (const s of added)
    for (const [bk, fis] of s.bricks)
      for (const f of fis) {
        const id = fragId(bk, f);
        const e = own.get(id);
        if (e) e[1] = s.id;
        else own.set(id, [st.owner.get(id) ?? -1, s.id]);
      }
  const patch: StructPatch = {
    before: removed,
    after: added,
    orderBefore: prevOrder,
    orderAfter: comps,
    keySeqBefore,
    keySeqAfter: st.keySeq,
    own: [...own].map(([f, [b, a]]) => [f, b, a]),
    bytes: 0,
  };
  patch.bytes = patch.own.length * 24 + (patch.before.length + patch.after.length) * 200 + (comps.length + prevOrder.length) * 8;
  phase('end');
  updateStats.ms = performance.now() - t0;
  updateStats.frags = nodeKeys.length;
  return patch;
}

function emptyPatch(st: Structures): StructPatch {
  return { before: [], after: [], orderBefore: st.order.slice(), orderAfter: st.order.slice(), keySeqBefore: st.keySeq, keySeqAfter: st.keySeq, own: [], bytes: 0 };
}
