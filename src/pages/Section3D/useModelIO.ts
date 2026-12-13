// 載入、範例、匯出、材質改名與顏色（原本在 useEditor 的「載入與材質」段落）。
import { type Dispatch, type MutableRefObject, type SetStateAction, useCallback, useState } from 'react';
import type { MessageInstance } from 'antd/es/message/interface';
import type { ProbeResult, VoxelClient } from '../../core/client';
import { setProgress } from '../../ui/progress';
import { useEvent } from '../../ui/useEvent';
import { MATERIALS, type Material } from './model';
import { DEMO_SCALE, type Meta, type ViewMode } from './editor';
import type { Notes, LastLine } from './useCommitQueue';

export interface ModelIOArgs {
  client: VoxelClient;
  message: MessageInstance;
  running: MutableRefObject<boolean>;
  probeRef: MutableRefObject<{ sig: string; p: ProbeResult } | null>;
  /** 載入時指定的材質表（範例、FieldData）；結構清單到了再和檔案裡出現的材質合併。 */
  givenMats: MutableRefObject<Material[] | null>;
  setBusy: (b: string | null) => void;
  setMaterials: Dispatch<SetStateAction<Material[]>>;
  setNotes: Dispatch<SetStateAction<Notes>>;
  setSel: (s: Set<string>) => void;
  setHidden: (s: Set<number>) => void;
  setAsk: (a: null) => void;
  setMode: (m: ViewMode) => void;
  setNmPerVoxel: (v: number) => void;
  setLast: Dispatch<SetStateAction<LastLine | null>>;
}

export function useModelIO(a: ModelIOArgs) {
  const { client, message, running, probeRef, givenMats, setBusy, setMaterials, setNotes, setSel, setHidden, setAsk, setMode, setNmPerVoxel, setLast } = a;
  const [meta, setMeta] = useState<Meta>({ format: 'demo' });

  /** 載入：範例或檔案（檔案的位元組直接交給擁有者，解碼在幫手上）。 */
  const load = useCallback(
    async (src: Parameters<typeof client.load>[0], m: Meta | ((info: unknown) => Meta), mats?: Material[]) => {
      if (running.current) return;
      running.current = true;
      setBusy('分析結構中…');
      givenMats.current = mats ?? null;
      // 範例：材質表先放上（網格到的時候就有顏色）
      if (mats) setMaterials(mats);
      try {
        const info = await client.load(src, (mats ?? []).map((x) => ({ id: x.id, name: x.name })), (p) => setProgress('load', { phase: p.phase, done: p.done, total: p.total }));
        const mm = typeof m === 'function' ? m(info.info) : m;
        setMeta(mm);
        setNotes({ hist: [], future: [] });
        setSel(new Set());
        setHidden(new Set());
        probeRef.current = null;
        setAsk(null);
        setMode('now');
        if (mm.spacing) setNmPerVoxel(mm.unit === 'um' ? mm.spacing[0] * 1000 : mm.spacing[0]);
        setLast({ text: '已載入。推拉時外面包著的材質會全部跟著移動；換材質在右鍵', canUndo: false, at: Date.now() });
        return info;
      } finally {
        setProgress('load', null);
        setBusy(null);
        running.current = false;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 其餘值都經由 ref 讀取，只有換 client 才重建
    [client],
  );
  /**
   * 內建範例：簡單（3 根 fin × 3 根閘極）、複雜（比較像真實製程）。
   * 預設放大 DEMO_SCALE 倍：開頁面就是實際規模（×3＝480×288×384，約 5,300 萬格）。
   */
  const demo = useCallback(
    async (kind: 'basic' | 'complex' = 'basic', scale = DEMO_SCALE) => {
      await load({ demo: kind === 'complex' ? 2 : 1, scale }, { format: 'demo', name: kind === 'complex' ? '複雜範例' : '簡單範例' }, MATERIALS);
    },
    [load],
  );
  /** 改名：結構名字前綴跟著換（擁有者那邊換，structs 事件送回來）。 */
  const renameMaterial = useEvent((id: number, name: string) => {
    if (!name) return;
    setMaterials((ms) => ms.map((m) => (m.id === id ? { ...m, name } : m)));
    void client.rename(id, name);
  });
  /** 匯出（plan v24 W9）：擁有者逐層讀磚，這裡只把片段接成 Blob 下載。.vti 沿用原檔的 Spacing／Origin／陣列名。 */
  const exportFile = useEvent(async (format: 'vti' | 'npy') => {
    const base = (meta.name ?? 'section').replace(/\.(vti|npy)$/i, '');
    const key = 'export';
    message.loading({ key, content: '匯出中…', duration: 0 });
    try {
      const r = await client.export({ format, spacing: meta.spacing, origin: meta.origin, arrayName: meta.arrayName });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(r.blob);
      a.download = `${base}_edited.${format}`;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      message.success({ key, content: `已匯出 ${a.download}：${r.dims.join('×')}（${(r.bytes / 1048576).toFixed(1)} MB）` });
    } catch (e) {
      message.error({ key, content: `匯出失敗：${(e as Error)?.message ?? e}` });
    }
  });
  const setMaterialColor = useEvent((id: number, color: string) => setMaterials((ms) => ms.map((m) => (m.id === id ? { ...m, color } : m))));
  return { meta, load, demo, renameMaterial, exportFile, setMaterialColor };
}
