// 試算內縮會不會讓結構消失，並詢問使用者（原本在 useEditor 的「試算」段落）。
// 試算在 5,000 萬格要 0.2～1.4 秒（plan v26 U.3）：不在選取時先算，只在內縮放開時當場要（會不會讓結構整個消失）。
import { type Dispatch, type MutableRefObject, type SetStateAction, useState } from 'react';
import type { ProbeResult, VoxelClient } from '../../core/client';
import { useEvent } from '../../ui/useEvent';
import type { Comp } from './model';
import { namesOf } from './stepWords';
import type { Op } from './editor';
import { type LastLine, sigOf } from './useCommitQueue';

export interface VanishArgs {
  client: VoxelClient;
  version: number;
  probeRef: MutableRefObject<{ sig: string; p: ProbeResult } | null>;
  comps: Comp[];
  matName: (id: number) => string;
  commit: (op: Op) => void;
  setLast: Dispatch<SetStateAction<LastLine | null>>;
}

export function useVanishAsk({ client, version, probeRef, comps, matName, commit, setLast }: VanishArgs) {
  /** 會讓選到的結構整個消失的一步：先問（safe＝縮到還保留它的那一步；null＝沒有）。 */
  const [ask, setAsk] = useState<{ op: Op; safe: Op | null; who: string } | null>(null);
  /** 這一步的試算：已經有就直接用，沒有就跟擁有者要（只有內縮需要：會不會整個消失）。 */
  const probeFor = async (op: Op): Promise<ProbeResult | null> => {
    if (op.kind !== 'push') return null;
    const sig = sigOf(version, op);
    if (probeRef.current?.sig === sig) return probeRef.current.p;
    try {
      const p = await client.probe({ kind: 'push', keys: op.keys, dir: op.dir });
      probeRef.current = { sig, p };
      return p;
    } catch {
      return null;
    }
  };
  /** 這一步要不要先問（內縮到選到的結構會整個消失）。回傳 vanishAt，不用問就是 0。 */
  const vanishCheck = useEvent(async (op: Op): Promise<number> => {
    if (op.kind !== 'push' || op.n >= 0) return 0;
    const v = (await probeFor(op))?.vanishAt ?? 0;
    return v && -op.n >= v ? v : 0;
  });
  const askVanish = (op: Op, v: number) => {
    if (op.kind === 'material') return;
    const keys = new Set(op.keys);
    setAsk({ op, safe: v > 1 ? { ...op, n: -(v - 1) } : null, who: namesOf(comps.filter((c) => keys.has(c.key)), matName) });
  };
  /** 送出一步；內縮到選到的結構會整個消失時先問。 */
  const commitAsk = useEvent(async (op: Op) => {
    const v = await vanishCheck(op);
    if (v) askVanish(op, v);
    else commit(op);
  });
  const answerAsk = useEvent((a: 'safe' | 'force' | 'cancel') => {
    const q = ask;
    setAsk(null);
    if (!q) return;
    if (a === 'safe' && q.safe) commit(q.safe);
    else if (a === 'force') commit(q.op);
    else setLast({ text: '已取消，沒有改動', canUndo: false, at: Date.now() });
  });
  return { ask, setAsk, vanishCheck, askVanish, commitAsk, answerAsk };
}
