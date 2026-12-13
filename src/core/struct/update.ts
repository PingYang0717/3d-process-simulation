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
import type { BrickTable } from '../store/table';
import type { Progress } from '../edit/engine';
import type { MoveHint, StructPatch, Structures } from './graph';
import { buildNodes, findTouched } from './update/affected';
import { buildClasses } from './update/classes';
import { connectNodes } from './update/connect';
import { createCtx, phase, updateStats, yieldIfDue } from './update/context';
import { numberClasses } from './update/numbering';
import { buildPatch } from './update/patch';
import { scanChanged } from './update/pairs';
import { castVotes, nameClasses } from './update/votes';


export { updateStats, voteConfig } from './update/context';

/**
 * 一步之後的名牌更新（產生器：中途讓出，cancellable: false）。回傳 patch，還沒套用（由 PendingCommit.finish 套用）。
 * 套用之前不改 st.byId、st.owner、st.order（會動到的只有 st.keySeq、st.nextId 與磚內名牌快取）。
 * 八個階段各在 update/ 的一個檔案裡；這裡只負責順序、讓出點與 updateStats.phases 的計時。
 */
export function* updateStructures(st: Structures, before: BrickTable, after: BrickTable, changes: BrickChange[], move: MoveHint | null): Generator<Progress, StructPatch> {
  const c = createCtx(st, before, after, changes, move);
  yield* scanChanged(c); // 1. 換掉的磚逐格看一次
  if (!c.R) return emptyPatch(st);
  yield* yieldIfDue(c);

  phase(c, '2');
  findTouched(c); // 2. touched：被碰到的結構
  phase(c, '3');
  yield* yieldIfDue(c);
  buildNodes(c); // 3. 節點
  phase(c, '4');
  yield* yieldIfDue(c);
  yield* connectNodes(c); // 4. 相連
  phase(c, '5');
  yield* yieldIfDue(c);
  buildClasses(c); // 5. 每一團：有沒有新的格子、含哪些舊結構
  phase(c, '6');
  yield* yieldIfDue(c);
  yield* castVotes(c); // 6. 投票
  nameClasses(c);
  phase(c, '7');
  yield* yieldIfDue(c);
  numberClasses(c); // 7. 編號（清單順序）
  phase(c, '8');
  yield* yieldIfDue(c);
  const patch = buildPatch(c); // 8. 補丁
  phase(c, 'end');
  updateStats.ms = performance.now() - c.t0;
  updateStats.frags = c.nodeKeys.length;
  return patch;
}

function emptyPatch(st: Structures): StructPatch {
  return { before: [], after: [], orderBefore: st.order.slice(), orderAfter: st.order.slice(), keySeqBefore: st.keySeq, keySeqAfter: st.keySeq, own: [], bytes: 0 };
}
