// 編輯器狀態（plan v24 W6、W7）：體素、名牌、歷史都在擁有者 Worker 裡；這裡只訂閱 state／structs／summary 事件、
// 送請求、記每一步的文字說明。主執行緒不做任何格數等級的迴圈。座標都是前端座標（顯示視窗，見 src/core/client.ts）。
import { useCallback, useEffect, useRef, useState } from 'react';
import { App } from 'antd';
import type { ClientState, SummaryEvent } from '../../core/client';
import type { PushOp } from '../../core/types';
import type { FractionArray } from '../../core/io/vti';
import { usePersisted } from '../../ui/persist';
import { type Comp, type Dims, type Material, materialsFor } from './model';
import { voxelClient } from './voxel';
import { type LastLine, type Notes, useCommitQueue } from './useCommitQueue';
import { useSelection } from './useSelection';
import { useEditOps } from './useEditOps';
import { useEditorKeys } from './useEditorKeys';
import { useHandleAnchors } from './useHandleAnchors';
import { useModelIO } from './useModelIO';
import { useVanishAsk } from './useVanishAsk';

/** 一步的說明（plan v17 §5.5）：第一句、每種鄰居各一句；點它＝選回這一組結構。 */
export interface StepNote {
  parts: string[];
  keys: string[];
}

/** 載入來源；.vti 的 Spacing／Origin／陣列名匯出時原封不動寫回。 */
export interface Meta {
  name?: string;
  format: 'demo' | 'npy' | 'vti';
  spacing?: number[];
  origin?: number[];
  arrayName?: string;
  arrays?: string[];
  unit?: 'nm' | 'um';
  hasRaw?: boolean;
  fractions?: FractionArray[];
  materialSource?: 'FieldData' | 'auto';
  input?: { source: 'PointData' | 'CellData'; fractionArrays?: string[]; fieldData: boolean; dtype: string; compressed: boolean };
}

export type SelectMode = 'set' | 'add' | 'toggle';
/** 內建範例預設的放大倍數（基本大小 160×96×128；×3 約 5,300 萬格，至少 5,000 萬格）。 */
export const DEMO_SCALE = 3;

export const selectModeOf = (e: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }): SelectMode => (e.shiftKey ? 'add' : e.ctrlKey || e.metaKey ? 'toggle' : 'set');

/** 拖箭頭的兩種動作（3D 標題列切換）；換材質在右鍵選單。 */
export type Tool = 'push' | 'move';
export type ViewMode = 'now' | 'orig';
export type Op = PushOp;

/** 排隊的步驟上限。 */
export const QUEUE_MAX = 3;

const NO_SUMMARY: Omit<SummaryEvent, 'event'> = { version: 0, counts: new Float64Array(256), diffCount: 0, diffBox: null, undoable: 0, redoable: 0 };

/** 編輯器：只負責組合各個 hook（提交佇列、選取、箭頭位置、載入與匯出、內縮詢問）和鍵盤快速鍵。 */
export function useEditor() {
  const { message } = App.useApp();
  const client = voxelClient();
  const [materials, setMaterials] = useState<Material[]>([]);
  const [state, setState] = useState<ClientState | null>(null);
  const [comps, setComps] = useState<Comp[]>([]);
  const [summary, setSummary] = useState(NO_SUMMARY);
  /** 每一步的說明（復原／重做堆疊；資料本身在擁有者）。 */
  const [notes, setNotes] = useState<Notes>({ hist: [], future: [] });
  const [mode, setMode] = useState<ViewMode>('now');
  const [tool, setTool] = usePersisted<Tool>('v17tool', 'push', (v): v is Tool => v === 'push' || v === 'move');
  const [nmPerVoxel, setNmPerVoxel] = usePersisted('nmPerVoxel', 0.5, (v): v is number => typeof v === 'number' && v > 0);
  /** 底下一行：上一步的一句話（canUndo＝後面放「復原」）。 */
  const [last, setLast] = useState<LastLine | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** 載入時指定的材質表（範例、FieldData）；結構清單到了再和檔案裡出現的材質合併。 */
  const givenMats = useRef<Material[] | null>(null);

  const ready = !!state?.voxelsReady;
  const structsReady = !!state?.structsReady;
  const version = state?.version ?? 0;
  const vol: Dims = state?.size ?? { X: 1, Y: 1, Z: 1 };

  const matName = useCallback((id: number) => materials.find((m) => m.id === id)?.name ?? `材質 ${id}`, [materials]);
  const diffCount = summary.diffCount;
  const hist = notes.hist;
  const future = notes.future;

  const selection = useSelection({ client, message, comps, matName, ready, mode });
  const { sel, setSel, editKeys, compByKey } = selection;
  // ---- 事件 ----
  useEffect(() => {
    const offs = [
      client.on('state', (s) => setState(s)),
      client.on('structs', (e) => {
        const list = client.structs();
        setComps(list);
        if (e.full) {
          // 材質表：檔案裡出現的＋載入時指定的
          let table = materialsFor(list.map((c) => c.mat));
          const g = givenMats.current;
          if (g) {
            table = table.map((t) => g.find((x) => x.id === t.id) ?? t);
            for (const x of g) if (!table.some((t) => t.id === x.id)) table.push(x);
            table.sort((a, b) => a.id - b.id);
          }
          setMaterials(table);
        }
        // 選取裡已經不存在的 key 拿掉
        setSel((prev) => {
          if (!prev.size) return prev;
          const keys = new Set(list.map((c) => c.key));
          const next = [...prev].filter((k) => keys.has(k));
          return next.length === prev.size ? prev : new Set(next);
        });
      }),
      client.on('summary', (e) => setSummary(e)),
    ];
    return () => offs.forEach((f) => f());
  }, [client, setSel]);

  const handles = useHandleAnchors(client, selection.handleComp, version, structsReady);
  const queue = useCommitQueue({ client, message, matName, nmPerVoxel, version, setLast, setNotes, setBusy });
  const { commit } = queue;
  const vanish = useVanishAsk({ client, version, probeRef: queue.probeRef, comps, matName, commit, setLast });
  const io = useModelIO({ client, message, running: queue.running, probeRef: queue.probeRef, givenMats, setBusy, setMaterials, setNotes, setSel, setHidden: selection.setHidden, setAsk: vanish.setAsk, setMode, setNmPerVoxel, setLast });

  const { pushOp, moveOp, faceOp, setMaterial } = useEditOps({ editKeys, compByKey, tool, commit });
  /** 拖拉中（index.tsx 的 usePreviewDrag 設定；目前沒有元件讀它，保留給之後用）。 */
  const [dragging, setDragging] = useState(false);

  const { undo, redo } = queue;
  const { selectSame, clearSel } = selection;
  useEditorKeys({ undo, redo, selectSame, clearSel });

  const out = {
    client,
    ready,
    structsReady,
    state,
    materials,
    matName,
    editKeys,
    ask: vanish.ask,
    answerAsk: vanish.answerAsk,
    commitAsk: vanish.commitAsk,
    vanishCheck: vanish.vanishCheck,
    askVanish: vanish.askVanish,
    setDragging,
    meta: io.meta,
    vol,
    comps,
    compByKey,
    hist,
    future,
    undoable: summary.undoable,
    redoable: summary.redoable,
    steps: hist.length,
    diffCount,
    diffBox: summary.diffBox,
    counts: summary.counts,
    undo,
    redo,
    busy,
    queued: queue.queued,
    cancel: queue.cancel,
    last,
    setLast,
    sel,
    selComps: selection.selComps,
    selBox: selection.selBox,
    selMat: selection.selMat,
    selName: selection.selName,
    handleComp: selection.handleComp,
    handles,
    selectKeys: selection.selectKeys,
    selectFromList: selection.selectFromList,
    clearSel,
    pickKey: selection.pickKey,
    selectSame,
    hidden: selection.hidden,
    toggleHidden: selection.toggleHidden,
    mode,
    setMode,
    tool,
    setTool,
    nmPerVoxel,
    setNmPerVoxel,
    commit,
    commitPreview: queue.commitPreview,
    pushOp,
    moveOp,
    faceOp,
    setMaterial,
    dragging,
    load: io.load,
    demo: io.demo,
    renameMaterial: io.renameMaterial,
    setMaterialColor: io.setMaterialColor,
    exportFile: io.exportFile,
    version,
  };
  if (import.meta.env.DEV) {
    const w = window as unknown as { __ed?: unknown; __loadDemo?: (scale: number) => Promise<void> };
    w.__ed = out;
    w.__loadDemo = (scale) => io.demo('basic', scale);
  }
  return out;
}

export type Editor = ReturnType<typeof useEditor>;
