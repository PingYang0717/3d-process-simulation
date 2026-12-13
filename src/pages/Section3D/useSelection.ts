// 選取、同材質全選、隱藏（原本在 useEditor 的「顯示設定」「選取」段落）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MessageInstance } from 'antd/es/message/interface';
import type { VoxelClient } from '../../core/client';
import { type BBox, type Comp, type Vec3, unionBBox } from './model';
import { namesOf } from './stepWords';
import type { SelectMode, ViewMode } from './editor';

export interface SelectionArgs {
  client: VoxelClient;
  message: MessageInstance;
  comps: Comp[];
  matName: (id: number) => string;
  ready: boolean;
  mode: ViewMode;
}

export function useSelection({ client, message, comps, matName, ready, mode }: SelectionArgs) {
  const [sel, setSel] = useState<Set<string>>(new Set());
  /** 最後選的那個結構（箭頭畫在它上面）。 */
  const [lastKey, setLastKey] = useState<string | null>(null);
  const [hidden, setHidden] = useState<Set<number>>(new Set());

  const compByKey = useMemo(() => new Map(comps.map((c) => [c.key, c])), [comps]);
  const editKeys = useMemo(() => [...sel], [sel]);
  const selComps = useMemo(() => comps.filter((c) => sel.has(c.key)), [comps, sel]);
  const selBox: BBox | null = useMemo(() => unionBBox(selComps), [selComps]);
  const selMat = selComps[0]?.mat ?? null;
  const handleComp = (lastKey && sel.has(lastKey) ? compByKey.get(lastKey) : undefined) ?? selComps[0] ?? null;
  const selName = namesOf(selComps, matName);

  // ---- 顯示設定：選取、隱藏、看原始 → 擁有者（它決定哪些網格塊要重建） ----
  useEffect(() => {
    if (!ready) return;
    client.setView({ book: mode === 'orig' ? 'base' : 'cur', hidden, selection: mode === 'orig' ? [] : [...sel] });
  }, [client, ready, mode, hidden, sel]);

  // ---- 選取 ----
  const compsRef = useRef(comps);
  compsRef.current = comps;
  const selectKeys = useCallback(
    (keys: string[], mode: SelectMode = 'set') => {
      const byKey = new Map(compsRef.current.map((c) => [c.key, c]));
      setSel((prev) => {
        if (mode === 'set') return new Set(keys);
        // 多選只收相同材質（plan v17 §5.2）
        const first = [...prev].map((k) => byKey.get(k)).find((c) => !!c);
        const ok = first ? keys.filter((k) => byKey.get(k)?.mat === first.mat) : keys;
        if (first && ok.length < keys.length) message.info({ key: 'multi', content: `只能多選相同材質：已選的是 ${matName(first.mat)}` });
        const next = new Set(prev);
        if (mode === 'add') ok.forEach((k) => next.add(k));
        else ok.forEach((k) => (next.has(k) ? next.delete(k) : next.add(k)));
        return next;
      });
      if (keys.length) setLastKey(keys[keys.length - 1]);
      // 選到隱藏材質裡的結構：打開
      const mats = keys.map((k) => byKey.get(k)?.mat).filter((m): m is number => m !== undefined);
      setHidden((h) => (mats.some((m) => h.has(m)) ? new Set([...h].filter((m) => !mats.includes(m))) : h));
    },
    [message, matName],
  );
  const clearSel = useCallback(() => setSel(new Set()), []);
  /** 點清單：選取。 */
  const selectFromList = useCallback((key: string, mode: SelectMode) => selectKeys([key], mode), [selectKeys]);
  /** 點到結構（3D）：key＝null 是點到空的地方。 */
  const pickKey = useCallback(
    (key: string | null, _cell: Vec3 | null, mode: SelectMode = 'set') => {
      if (!key) {
        if (mode === 'set') clearSel();
        return;
      }
      selectKeys([key], mode);
    },
    [selectKeys, clearSel],
  );
  /** 選全部同材質（「選全部 Poly-Si（2）」、Ctrl+A）。 */
  const selectSame = useCallback(() => {
    if (selMat === null) return;
    setSel(new Set(compsRef.current.filter((c) => c.mat === selMat).map((c) => c.key)));
  }, [selMat]);
  const toggleHidden = useCallback(
    (mat: number) => {
      setHidden((prev) => {
        const next = new Set(prev);
        if (next.has(mat)) next.delete(mat);
        else next.add(mat);
        return next;
      });
      if (selMat === mat && !hidden.has(mat)) setSel(new Set());
    },
    [selMat, hidden],
  );

  return { sel, setSel, hidden, setHidden, compByKey, editKeys, selComps, selBox, selMat, selName, handleComp, selectKeys, selectFromList, clearSel, pickKey, selectSame, toggleHidden };
}
