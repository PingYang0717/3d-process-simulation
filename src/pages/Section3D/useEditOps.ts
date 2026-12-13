// 動作（plan v17 §5.3）：都作用在整個結構。把箭頭拖的格數、換材質換成要送的一步。
import { useCallback } from 'react';
import { useEvent } from '../../ui/useEvent';
import type { Comp, Vec3 } from './model';
import { type FaceName, OPPOSITE, faceName, faceOf } from './stepWords';
import type { Op, Tool } from './editor';

export function useEditOps({ editKeys, compByKey, tool, commit }: { editKeys: string[]; compByKey: Map<string, Comp>; tool: Tool; commit: (op: Op) => void }) {
  const pushOp = useCallback((f: FaceName, n: number): Op | null => (!editKeys.length || !n ? null : { kind: 'push', keys: editKeys, dir: faceOf(f).d, n }), [editKeys]);
  const moveOp = useCallback(
    (f: FaceName, n: number): Op | null => {
      if (!editKeys.length || !n) return null;
      return { kind: 'translate', keys: editKeys, dir: faceOf(n > 0 ? f : OPPOSITE[f]).d, n: Math.abs(n) };
    },
    [editKeys],
  );
  /** 3D 箭頭拖 n 格 → Op（推拉＝外推／內縮那一面；平移＝往箭頭方向搬）。 */
  const faceOp = useCallback((dir: Vec3, n: number): Op | null => (tool === 'move' ? moveOp(faceName(dir), n) : pushOp(faceName(dir), n)), [tool, moveOp, pushOp]);
  /** 換材質。keys 省略＝目前選到的。 */
  const setMaterial = useEvent((m: number, keys?: string[]) => {
    const ks = keys ? keys.filter((k) => compByKey.has(k)) : editKeys;
    if (!ks.length) return;
    commit({ kind: 'material', keys: ks, m });
  });
  return { pushOp, moveOp, faceOp, setMaterial };
}
