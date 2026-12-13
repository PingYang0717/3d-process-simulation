// 階段 6：投票。每個結果結構（類）收到舊結構投來的票，之後依票數決定名字與 key（names.ts 的 nameByVotes）。
// intact 結構把全部格數投給自己那一類；lost 結構的每一格（平移的照位移）落在哪一類就投哪一類。
import type { Progress } from '../../types';
import { brickAt } from '../../store/table';
import { B, BS, bkey, bkeyVec, scanKey } from '../../types';
import { firstKey, fragId } from '../graph';
import { nameByVotes } from '../names';
import { classOfNode } from './classes';
import { nodeOfNew } from './affected';
import { flags } from '../../flags';
import { testHooks } from '../../testHooks';
import { type UpdateCtx, TICK, due, updateStats } from './context';

type Loc = Uint8Array | Uint16Array | null;

interface VoteState {
  /** lost 結構的票：（類, 舊編號）→ 票數與最前面的一格；最後依 first 排序加進 votes。 */
  lv: Map<number, { c: number; o: number; n: number; first: number }>;
  nOld: number;
  voteCells: number;
  votePairs: number;
  /** 平移：目標磚的「片段 → 類別」查表，重複用。 */
  clsCache: Map<number, { loc: Loc; cls: Int32Array }>;
  shift: [number, number, number];
  /** 位移只沿一個軸、而且用成對計數的路徑。 */
  pairs: boolean;
  ax: number;
}

function vote(vs: VoteState, ci: number, o: number, n: number, first: number) {
  if (ci < 0) return;
  const key = ci * vs.nOld + o;
  const e = vs.lv.get(key);
  if (e) {
    e.n += n;
    if (first < e.first) e.first = first;
  } else vs.lv.set(key, { c: ci, o, n, first });
}

export function* castVotes(c: UpdateCtx): Generator<Progress, void> {
  const { st, classes, prevIndex } = c;
  for (const [ci, cl] of classes.entries()) for (const k of cl.gs) c.votes.push([ci, prevIndex.get(k)!, st.byId.get(k)!.comp.count]);
  const shift = c.move?.shift ?? [0, 0, 0];
  const nz = (shift[0] ? 1 : 0) + (shift[1] ? 1 : 0) + (shift[2] ? 1 : 0);
  const vs: VoteState = { lv: new Map(), nOld: c.prevOrder.length, voteCells: 0, votePairs: 0, clsCache: new Map(), shift, pairs: flags.votePairs && nz === 1, ax: shift[0] ? 0 : shift[1] ? 1 : 2 };
  yield* voteUnchanged(c, vs);
  yield* voteChanged(c, vs);
  yield* voteMoved(c, vs);
  updateStats.votePairs = vs.votePairs;
  updateStats.voteCells = vs.voteCells;
  const lostVotes = [...vs.lv.values()].sort((p, q) => p.first - q.first);
  for (const e of lostVotes) c.votes.push([e.c, e.o, e.n]);
  testHooks.onVotes?.(c.votes);
}

/** 依票數給每一類名字與 key（key 的流水號 st.keySeq 會往前走）。 */
export function nameClasses(c: UpdateCtx) {
  const { st, classes } = c;
  const prevComps = c.prevOrder.map((id) => st.byId.get(id)!.comp);
  c.keySeqBefore = st.keySeq;
  const named = nameByVotes(
    prevComps,
    classes.map((cl) => cl.info.comp),
    c.votes,
    st.matName,
    () => `c${st.keySeq++}`,
  );
  classes.forEach((cl, i) => {
    cl.info.comp.key = named[i].key;
    cl.info.comp.label = named[i].label;
  });
}

/** 沒換的磚：lost 結構（沒被平移的）整個片段原地不動，一次投。 */
function* voteUnchanged(c: UpdateCtx, vs: VoteState): Generator<Progress, void> {
  const { st, lost, move } = c;
  for (const o of lost) {
    if (move?.ids.has(o)) continue;
    const s = st.byId.get(o)!;
    const oi = c.prevIndex.get(o)!;
    for (const [bk, fis] of s.bricks) {
      if (c.changed.has(bk)) continue;
      if ((++c.nb & 63) === 0 && due(c)) {
        yield TICK;
        c.ty = performance.now();
      }
      const [bx, by, bz] = bkeyVec(bk);
      const ol = st.labelsOf(brickAt(c.before, bx, by, bz));
      for (const fi of fis) {
        const f = ol.frags[fi];
        vote(vs, classOfNode(c, c.nodeIdx.get(fragId(bk, fi)) ?? -1), oi, f.count, firstKey(bx, by, bz, f.first));
      }
    }
  }
}

/** 換掉的磚：照（舊片段, 新片段）這一對投。 */
function* voteChanged(c: UpdateCtx, vs: VoteState): Generator<Progress, void> {
  const { lost, move } = c;
  for (const [bk, info] of c.brickInfo) {
    if ((++c.nb & 63) === 0 && due(c)) {
      yield TICK;
      c.ty = performance.now();
    }
    const [bx, by, bz] = bkeyVec(bk);
    for (const [key, [n, first]] of info.pairs) {
      const of = Math.floor(key / 65536) - 1;
      const nf = (key % 65536) - 1;
      if (of < 0 || nf < 0) continue;
      const o = info.own[of];
      if (o < 0 || !lost.has(o) || move?.ids.has(o)) continue;
      vote(vs, classOfNode(c, c.nodeIdx.get(fragId(bk, nf)) ?? -1), c.prevIndex.get(o)!, n, firstKey(bx, by, bz, first));
    }
  }
}

/** 目標磚的「片段 → 類別」查表（新的表）。 */
function clsOfBrick(c: UpdateCtx, vs: VoteState, tbx: number, tby: number, tbz: number) {
  const tk = bkey(tbx, tby, tbz);
  let e = vs.clsCache.get(tk);
  if (!e) {
    const l = c.st.labelsOf(brickAt(c.after, tbx, tby, tbz));
    const cls = new Int32Array(Math.max(1, l.frags.length)).fill(-1);
    l.frags.forEach((_, fi) => (cls[fi] = classOfNode(c, nodeOfNew(c, tk, fi, false))));
    e = { loc: l.local, cls: l.frags.length ? cls : new Int32Array([-1]) };
    vs.clsCache.set(tk, e);
  }
  return e;
}

/** 平移的結構：每一格照位移找新的位置。 */
function* voteMoved(c: UpdateCtx, vs: VoteState): Generator<Progress, void> {
  const { st, lost, move } = c;
  for (const o of lost) {
    if (!move?.ids.has(o)) continue;
    const s = st.byId.get(o)!;
    const oi = c.prevIndex.get(o)!;
    for (const [bk, fis] of s.bricks) {
      if ((++c.nb & 63) === 0 && due(c)) {
        yield TICK;
        c.ty = performance.now();
      }
      const [bx, by, bz] = bkeyVec(bk);
      const ol = st.labelsOf(brickAt(c.before, bx, by, bz));
      const want = new Uint8Array(ol.frags.length + 1);
      for (const fi of fis) want[fi + 1] = 1;
      if (vs.pairs) voteMovedPairs(c, vs, oi, bx, by, bz, ol.local, want);
      else voteMovedCells(c, vs, oi, bx, by, bz, ol.local, want);
    }
  }
}

/**
 * 位移只沿一個軸：每塊來源磚位移後最多落在 2 塊目標磚，對每塊目標磚的每個片段統計（格數, 來源磚內最小的格子索引），
 * 一對投一次（和逐格投的總數、最小的 first 相同：磚內索引的大小順序和 scanKey 一致）。
 */
function voteMovedPairs(c: UpdateCtx, vs: VoteState, oi: number, bx: number, by: number, bz: number, oloc: Loc, want: Uint8Array) {
  const { tgtCnt, tgtFirst } = c;
  const ax = vs.ax;
  const d = vs.shift[ax];
  const b0 = [bx, by, bz][ax] * B;
  const lsh = ax === 0 ? 0 : ax === 1 ? 4 : 8;
  // 兩塊目標磚（沿 ax）：第一格位移後所在的磚、最後一格位移後所在的磚
  const t0 = (b0 + d) >> 4;
  const locs: Loc[] = [];
  const clss: Int32Array[] = [];
  const ns: number[] = [];
  for (let k = 0; k < 2; k++) {
    const tbv = [bx, by, bz];
    tbv[ax] = t0 + k;
    const e = clsOfBrick(c, vs, tbv[0], tbv[1], tbv[2]);
    const n = e.loc ? e.cls.length + 1 : 2;
    if (tgtCnt[k].length < n) {
      tgtCnt[k] = new Int32Array(n * 2);
      tgtFirst[k] = new Int32Array(n * 2);
    }
    tgtCnt[k].fill(0, 0, n);
    locs.push(e.loc);
    clss.push(e.cls);
    ns.push(n);
  }
  vs.voteCells += countTargets(oloc, want, d, b0, lsh, t0, locs, tgtCnt, tgtFirst);
  for (let k = 0; k < 2; k++) {
    const cnt = tgtCnt[k];
    for (let tf = 1; tf < ns[k]; tf++) {
      if (!cnt[tf]) continue;
      vs.votePairs++;
      vote(vs, clss[k][tf - 1], oi, cnt[tf], firstKey(bx, by, bz, tgtFirst[k][tf]));
    }
  }
}

/** voteMovedPairs 的逐格計數（熱迴圈，只收數字與陣列）；回傳這塊來源磚被投票的格數。 */
function countTargets(oloc: Loc, want: Uint8Array, d: number, b0: number, lsh: number, t0: number, locs: Loc[], cnts: Int32Array[], fsts: Int32Array[]): number {
  const stride = 1 << lsh;
  let cells = 0;
  for (let i = 0; i < BS; i++) {
    if (oloc ? !want[oloc[i]] : !want[1]) continue;
    cells++;
    const l = (i >> lsh) & 15;
    const g = l + d + b0;
    const k = (g >> 4) - t0;
    const ti = i + ((g & 15) - l) * stride;
    const tloc = locs[k];
    const tf = tloc ? tloc[ti] : 1;
    if (cnts[k][tf]++ === 0) fsts[k][tf] = i;
  }
  return cells;
}

/** 逐格的路徑（位移不只沿一個軸，或測試用的 flags.votePairs＝false）。 */
function voteMovedCells(c: UpdateCtx, vs: VoteState, oi: number, bx: number, by: number, bz: number, oloc: Loc, want: Uint8Array) {
  const shift = vs.shift;
  let lastTb = NaN;
  let tl: Loc = null;
  let tc = new Int32Array(1);
  let pc = -2;
  let pn = 0;
  let pf = 0;
  const flush = () => {
    if (pc >= 0) vote(vs, pc, oi, pn, pf);
  };
  for (let i = 0; i < BS; i++) {
    if (oloc ? !want[oloc[i]] : !want[1]) continue;
    vs.voteCells++;
    const tx = bx * B + (i & 15) + shift[0];
    const ty = by * B + ((i >> 4) & 15) + shift[1];
    const tz = bz * B + (i >> 8) + shift[2];
    const tb = bkey(tx >> 4, ty >> 4, tz >> 4);
    if (tb !== lastTb) {
      lastTb = tb;
      const e = clsOfBrick(c, vs, tx >> 4, ty >> 4, tz >> 4);
      tl = e.loc;
      tc = e.cls;
    }
    const ti = (((tz & 15) << 4) + (ty & 15)) * B + (tx & 15);
    const cl = tl ? (tl[ti] ? tc[tl[ti] - 1] : -1) : tc[0];
    if (cl === pc) pn++;
    else {
      flush();
      pc = cl;
      pn = 1;
      pf = scanKey(bx * B + (i & 15), by * B + ((i >> 4) & 15), bz * B + (i >> 8));
    }
  }
  flush();
}
