// 編輯器狀態（plan v24 W6、W7）：體素、名牌、歷史都在擁有者 Worker 裡；這裡只訂閱 state／structs／summary 事件、
// 送請求、記每一步的文字說明。主執行緒不做任何格數等級的迴圈。座標都是前端座標（顯示視窗，見 src/core/client.ts）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App } from 'antd';
import type { ClientState, FaceHandle, ProbeResult, StepReply, SummaryEvent } from '../../core/client';
import type { PushOp } from '../../core/types';
import type { FractionArray } from '../../core/io/vti';
import { overlayOpen, typingIn, usePersisted } from '../../ui/persist';
import { useEvent } from '../../ui/useEvent';
import { setProgress } from '../../ui/progress';
import { type BBox, type Comp, type Dims, type Material, type Vec3, MATERIALS, materialsFor, unionBBox } from './model';
import { type ChangeRow, changeRows } from './changes';
import { type FaceName, FACES, OPPOSITE, blockedText, faceName, faceOf, materialParts, namesOf, stepParts } from './stepWords';
import { voxelClient } from './voxel';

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

/** 面板上的兩個動作；換材質在右鍵選單。 */
export type Tool = 'push' | 'move';
export type ViewMode = 'now' | 'orig';
export type Op = PushOp;

/** 畫面上記幾步的說明（擁有者自己依 50 步／256 MB 修剪，這裡跟著它的 undoable 數）。 */
const HISTORY_LIMIT = 50;
/** 排隊的步驟上限。 */
export const QUEUE_MAX = 3;
/** 「每次 n 格」的上限。 */
export const STEP_MAX = 20;

const NO_SUMMARY: Omit<SummaryEvent, 'event'> = { version: 0, counts: new Float64Array(256), diffCount: 0, diffBox: null, undoable: 0, redoable: 0 };

export function useEditor() {
  const { message } = App.useApp();
  const client = voxelClient();
  const [materials, setMaterials] = useState<Material[]>([]);
  const [meta, setMeta] = useState<Meta>({ format: 'demo' });
  const [state, setState] = useState<ClientState | null>(null);
  const [comps, setComps] = useState<Comp[]>([]);
  const [summary, setSummary] = useState(NO_SUMMARY);
  /** 每一步的說明（復原／重做堆疊；資料本身在擁有者）。 */
  const [notes, setNotes] = useState<{ hist: StepNote[]; future: StepNote[] }>({ hist: [], future: [] });
  const [sel, setSel] = useState<Set<string>>(new Set());
  /** 最後選的那個結構（箭頭畫在它上面）。 */
  const [lastKey, setLastKey] = useState<string | null>(null);
  const [hidden, setHidden] = useState<Set<number>>(new Set());
  const [cursor, setCursor] = useState<Vec3>([0, 0, 0]);
  const [mode, setMode] = useState<ViewMode>('now');
  const [tool, setTool] = usePersisted<Tool>('v17tool', 'push', (v): v is Tool => v === 'push' || v === 'move');
  const [face, setFace] = usePersisted<FaceName>('v17face', '上', (v): v is FaceName => FACES.some((f) => f.name === v));
  const [stepN, setStepNRaw] = usePersisted('v17n', 1, (v): v is number => typeof v === 'number' && v >= 1 && v <= STEP_MAX);
  const setStepN = (n: number) => setStepNRaw(Math.max(1, Math.min(STEP_MAX, Math.round(n) || 1)));
  /** 會讓選到的結構整個消失的一步：先問（safe＝縮到還保留它的那一步；null＝沒有）。 */
  const [ask, setAsk] = useState<{ op: Op; safe: Op | null; who: string } | null>(null);
  const [nmPerVoxel, setNmPerVoxel] = usePersisted('nmPerVoxel', 0.5, (v): v is number => typeof v === 'number' && v > 0);
  /** 底下一行：上一步的一句話（canUndo＝後面放「復原」）。 */
  const [last, setLast] = useState<{ text: string; canUndo: boolean; at: number; box?: BBox } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [queued, setQueued] = useState(0);
  const queue = useRef<Op[]>([]);
  const running = useRef(false);
  /** 載入時指定的材質表（範例、FieldData）；結構清單到了再和檔案裡出現的材質合併。 */
  const givenMats = useRef<Material[] | null>(null);

  const ready = !!state?.voxelsReady;
  const structsReady = !!state?.structsReady;
  const version = state?.version ?? 0;
  const vol: Dims = state?.size ?? { X: 1, Y: 1, Z: 1 };

  // ---- 事件 ----
  useEffect(() => {
    const offs = [
      client.on('state', (s) => {
        setState(s);
        // 視窗起點移動：十字跟著平移，畫面不跳
        if (s.shift[0] || s.shift[1] || s.shift[2]) setCursor((c) => [c[0] + s.shift[0], c[1] + s.shift[1], c[2] + s.shift[2]]);
      }),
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
  }, [client]);

  const matName = useCallback((id: number) => materials.find((m) => m.id === id)?.name ?? `材質 ${id}`, [materials]);
  const compByKey = useMemo(() => new Map(comps.map((c) => [c.key, c])), [comps]);
  const editKeys = useMemo(() => [...sel], [sel]);
  const selComps = useMemo(() => comps.filter((c) => sel.has(c.key)), [comps, sel]);
  const selBox: BBox | null = useMemo(() => unionBBox(selComps), [selComps]);
  const selMat = selComps[0]?.mat ?? null;
  const handleComp = (lastKey && sel.has(lastKey) ? compByKey.get(lastKey) : undefined) ?? selComps[0] ?? null;
  const selName = namesOf(selComps, matName);
  const diffCount = summary.diffCount;
  const hist = notes.hist;
  const future = notes.future;

  // ---- 顯示設定：選取、隱藏、看原始 → 擁有者（它決定哪些網格塊要重建） ----
  useEffect(() => {
    if (!ready) return;
    client.setView({ book: mode === 'orig' ? 'base' : 'cur', hidden, selection: mode === 'orig' ? [] : [...sel] });
  }, [client, ready, mode, hidden, sel]);

  // ---- 「改了哪些」：每次版本變了問一次 ----
  const [changeList, setChangeList] = useState<Awaited<ReturnType<typeof client.changes>>>([]);
  useEffect(() => {
    if (!structsReady) return;
    let alive = true;
    client.changes().then(
      (cs) => alive && setChangeList(cs),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [client, structsReady, version, comps]);
  const changes: ChangeRow[] = useMemo(() => changeRows(changeList, matName, nmPerVoxel), [changeList, matName, nmPerVoxel]);

  // ---- 箭頭的位置：貼在結構表面上、離外框中心最近的那一格 ----
  const [handles, setHandles] = useState<FaceHandle[] | null>(null);
  const hKey = handleComp?.key ?? null;
  const hBox = handleComp?.bbox;
  useEffect(() => {
    if (!hKey || !hBox || !structsReady) {
      setHandles(null);
      return;
    }
    let alive = true;
    const anchor: Vec3 = [(hBox.x0 + hBox.x1) / 2, (hBox.y0 + hBox.y1) / 2, (hBox.z0 + hBox.z1) / 2];
    client.handles(hKey, anchor).then(
      (h) => alive && setHandles(h.length ? h : null),
      () => {},
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, hKey, version, structsReady, hBox?.x0, hBox?.x1, hBox?.y0, hBox?.y1, hBox?.z0, hBox?.z1]);

  /** 一步的說明；一格都沒做回傳 null 與「擋下來了」的原因。 */
  const describe = (op: Op, r: StepReply, before: Map<string, Comp>, after: Map<string, Comp>, follow: string[] | null): { parts: string[] | null; text: string } => {
    const selBefore = op.keys.map((k) => before.get(k)).filter((c): c is Comp => !!c);
    const who = namesOf(selBefore, matName);
    const stopWho = r.stop?.key ? before.get(r.stop.key)?.label : undefined;
    if (op.kind === 'material') {
      const now = namesOf(op.keys.map((k) => after.get(k)).filter((c): c is Comp => !!c), matName);
      const parts = materialParts(who, matName(op.m), now || undefined);
      return { parts, text: parts.join(' · ') };
    }
    const done = r.done ?? 0;
    if (!done) return { parts: null, text: blockedText(r.stop, matName, stopWho) };
    const gone = selBefore.filter((c) => !after.has(c.key));
    const fm = follow ? [...new Set(follow.map((k) => before.get(k)?.mat).filter((m): m is number => m !== undefined))] : [];
    const parts = stepParts(
      {
        kind: op.kind,
        who,
        face: faceName(op.dir),
        n: op.kind === 'push' ? op.n : Math.abs(op.n),
        done,
        nmPerVoxel,
        effects: fm.length ? { follow: fm, lost: [], gained: [], both: [] } : undefined,
        stop: r.stop,
        stopWho,
        gone: gone.length ? namesOf(gone, matName) : undefined,
      },
      matName,
    );
    return { parts, text: parts.join(' · ') };
  };

  /** 一步做完之後：記說明、更新底下一行。 */
  const after = (op: Op, r: StepReply, before: Map<string, Comp>, follow: string[] | null) => {
    const now = new Map(client.structs().map((c) => [c.key, c]));
    const d = describe(op, r, before, now, follow);
    if (!r.changed) {
      setLast({ text: op.kind === 'material' ? '已經是這個材質' : d.text, canUndo: false, at: Date.now() });
      return;
    }
    const note: StepNote = { parts: d.parts ?? [d.text], keys: [...op.keys] };
    setNotes((n) => ({ hist: [...n.hist, note].slice(-HISTORY_LIMIT), future: [] }));
    setLast({ text: d.text, canUndo: true, at: Date.now(), box: r.box ?? undefined });
  };

  // ---- 一步：送擁有者（它依序做）；這裡排隊是為了說明對得上那一步之前的結構 ----
  const probeRef = useRef<{ sig: string; p: ProbeResult } | null>(null);
  const commitOne = async (op: Op) => {
    const before = new Map(client.structs().map((c) => [c.key, c]));
    const follow = op.kind === 'push' && probeRef.current?.sig === sigOf(op) ? probeRef.current.p.follow : null;
    let r: StepReply;
    try {
      r = await client.apply(op, (p) => setProgress('apply', { phase: p.phase, done: p.done, total: p.total }));
    } catch (e) {
      if ((e as Error)?.message === 'cancelled') message.info({ key: 'queue', content: '已取消，這一步沒有套用' });
      else message.error(`計算失敗，這一步沒有套用：${(e as Error)?.message ?? e}`);
      return;
    } finally {
      setProgress('apply', null);
    }
    after(op, r, before, follow);
  };
  const drain = async () => {
    running.current = true;
    setBusy('計算中…');
    try {
      while (queue.current.length) {
        await latest.current.commitOne(queue.current[0]);
        queue.current.shift();
        setQueued(Math.max(0, queue.current.length - 1));
      }
    } finally {
      running.current = false;
      setBusy(null);
      setQueued(0);
    }
  };
  const enqueue = (op: Op) => {
    if (queue.current.length > QUEUE_MAX) {
      message.warning({ key: 'queue', content: '還在算前面的步驟，請稍等' });
      return;
    }
    queue.current.push(op);
    setQueued(Math.max(0, queue.current.length - 1));
    if (!running.current) void latest.current.drain();
  };
  const latest = useRef({ enqueue, drain, commitOne });
  latest.current = { enqueue, drain, commitOne };
  const commit = useCallback((op: Op) => latest.current.enqueue(op), []);
  /** 取消：清掉還沒開始的步驟；正在算的那一步請擁有者在讓出時停。 */
  const cancel = useCallback(() => {
    if (!running.current) return;
    queue.current.length = Math.min(queue.current.length, 1);
    setQueued(0);
    client.cancelApply();
  }, [client]);

  /** 拖拉預覽放開：提交預覽的暫存層（不重算）。 */
  const commitPreview = useEvent(async (op: Op) => {
    if (running.current) return;
    running.current = true;
    setBusy('計算中…');
    const before = new Map(client.structs().map((c) => [c.key, c]));
    const follow = op.kind === 'push' && probeRef.current?.sig === sigOf(op) ? probeRef.current.p.follow : null;
    try {
      const r = await client.apply({ fromPreview: true });
      after(op, r, before, follow);
    } catch (e) {
      // 預覽過期（中間有別的步驟）：照一般的方式做一次
      if ((e as Error)?.message === 'stale') {
        running.current = false;
        setBusy(null);
        commit(op);
        return;
      }
      message.error(`計算失敗，這一步沒有套用：${(e as Error)?.message ?? e}`);
    } finally {
      if (running.current) {
        running.current = false;
        setBusy(null);
      }
    }
  });

  // ---- 復原／重做／全部還原：各是一個請求 ----
  const undo = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    try {
      const r = await client.undo();
      if (!r.changed) return;
      setNotes((n) => {
        const h = n.hist[n.hist.length - 1];
        setLast({ text: `已復原${h ? `：${h.parts.join(' · ')}` : ''}`, canUndo: false, at: Date.now() });
        return h ? { hist: n.hist.slice(0, -1), future: [h, ...n.future] } : n;
      });
    } finally {
      running.current = false;
    }
  }, [client]);
  const redo = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    try {
      const r = await client.redo();
      if (!r.changed) return;
      setNotes((n) => {
        const f = n.future[0];
        setLast({ text: `已重做${f ? `：${f.parts.join(' · ')}` : ''}`, canUndo: true, at: Date.now() });
        return f ? { hist: [...n.hist, f], future: n.future.slice(1) } : n;
      });
    } finally {
      running.current = false;
    }
  }, [client]);
  /** 全部還原（plan v17 §5.8）：回到原始；它本身是一步，可以復原。 */
  const resetAll = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    try {
      const r = await client.reset();
      if (!r.changed) return;
      setNotes((n) => ({ hist: [...n.hist, { parts: ['全部還原（回到原始）'], keys: [] }].slice(-HISTORY_LIMIT), future: [] }));
      setLast({ text: '已全部還原，輸出與原始相同', canUndo: true, at: Date.now() });
    } finally {
      running.current = false;
    }
  }, [client]);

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
  /** 點清單：選取並把十字移到它的中心。 */
  const selectFromList = useCallback(
    (key: string, mode: SelectMode) => {
      selectKeys([key], mode);
      const c = compsRef.current.find((x) => x.key === key);
      if (c) setCursor([(c.bbox.x0 + c.bbox.x1) >> 1, (c.bbox.y0 + c.bbox.y1) >> 1, (c.bbox.z0 + c.bbox.z1) >> 1]);
    },
    [selectKeys],
  );
  /** 點到結構（3D 或切面）：key＝null 是點到空的地方。 */
  const pickKey = useCallback(
    (key: string | null, cell: Vec3 | null, mode: SelectMode = 'set') => {
      if (!key) {
        if (mode === 'set') clearSel();
        return;
      }
      selectKeys([key], mode);
      if (cell) setCursor(cell);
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

  // ---- 動作（plan v17 §5.3）：都作用在整個結構 ----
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
  const push = useEvent((f: FaceName, n: number) => {
    const op = pushOp(f, n);
    if (op) commitAsk(op);
  });
  const move = useEvent((f: FaceName, n: number) => {
    const op = moveOp(f, n);
    if (op) commitAsk(op);
  });
  /** 換材質。keys 省略＝目前選到的。 */
  const setMaterial = useEvent((m: number, keys?: string[]) => {
    const ks = keys ? keys.filter((k) => compByKey.has(k)) : editKeys;
    if (!ks.length) return;
    commit({ kind: 'material', keys: ks, m });
  });

  // ---- 試算（plan v24 §3.6）：只回「會帶動誰」與「縮幾格會消失」；同時最多一個在飛、永遠送最新的 ----
  const [probe, setProbe] = useState<{ sig: string; p: ProbeResult } | null>(null);
  const sigOf = (op: { kind: string; keys: string[]; dir?: Vec3 }) => `${version}|${[...op.keys].sort().join(',')}|${op.kind}|${op.kind === 'push' ? op.dir?.join() : ''}`;
  const probeOp = { kind: tool === 'move' ? 'translate' : 'push', keys: editKeys, dir: faceOf(face).d };
  const probeSig = structsReady && editKeys.length ? sigOf(probeOp) : '';
  const probeFly = useRef<{ inflight: boolean; pending: (() => void) | null }>({ inflight: false, pending: null });
  useEffect(() => {
    if (!probeSig) return;
    const q = { ...probeOp, kind: probeOp.kind as 'push' | 'translate' };
    const send = () => {
      probeFly.current.inflight = true;
      const sig = probeSig;
      client
        .probe(q)
        .then((p) => {
          const v = { sig, p };
          probeRef.current = v;
          setProbe(v);
        })
        .catch(() => {})
        .finally(() => {
          probeFly.current.inflight = false;
          const next = probeFly.current.pending;
          probeFly.current.pending = null;
          next?.();
        });
    };
    if (probeFly.current.inflight) probeFly.current.pending = send;
    else send();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [probeSig]);
  const probeNow = probe && probe.sig === probeSig ? probe.p : null;
  /** 這一步要不要先問（內縮到選到的結構會整個消失）。 */
  const needsAsk = useEvent((op: Op) => {
    const v = probeNow?.vanishAt;
    return op.kind === 'push' && op.n < 0 && !!v && faceName(op.dir) === face && -op.n >= v;
  });
  /** 送出一步；內縮到選到的結構會整個消失時先問。 */
  const commitAsk = useEvent((op: Op) => {
    const v = probeNow?.vanishAt;
    if (op.kind === 'push' && v && needsAsk(op)) {
      const keys = new Set(op.keys);
      setAsk({ op, safe: v > 1 ? { ...op, n: -(v - 1) } : null, who: namesOf(comps.filter((c) => keys.has(c.key)), matName) });
      return;
    }
    commit(op);
  });
  const answerAsk = useEvent((a: 'safe' | 'force' | 'cancel') => {
    const q = ask;
    setAsk(null);
    if (!q) return;
    if (a === 'safe' && q.safe) commit(q.safe);
    else if (a === 'force') commit(q.op);
    else setLast({ text: '已取消，沒有改動', canUndo: false, at: Date.now() });
  });

  // ---- 載入與材質 ----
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
        setProbe(null);
        probeRef.current = null;
        setAsk(null);
        setMode('now');
        const [X, Y, Z] = info.dims;
        // 視窗起點＝原始模型的外框各加 24 格：模型中心在前端座標
        const o = client.origin;
        setCursor([(X >> 1) - o[0], (Y >> 1) - o[1], (Z >> 1) - o[2]]);
        if (mm.spacing) setNmPerVoxel(mm.unit === 'um' ? mm.spacing[0] * 1000 : mm.spacing[0]);
        setLast({ text: '已載入。推拉時外面包著的材質會全部跟著移動；換材質在右鍵', canUndo: false, at: Date.now() });
        return info;
      } finally {
        setProgress('load', null);
        setBusy(null);
        running.current = false;
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    },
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

  // ---- 十字 ----
  const stepCursor = useEvent((axis: 'x' | 'y' | 'z', delta: number) =>
    setCursor((c) => {
      const a = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
      const max = axis === 'x' ? vol.X : axis === 'y' ? vol.Y : vol.Z;
      const next: Vec3 = [...c];
      next[a] = Math.max(0, Math.min(max - 1, c[a] + delta));
      return next;
    }),
  );

  // ---- 鍵盤（plan v17 §5.6）：方向鍵對應模型的上下左右前後 ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (typingIn(e.target) || overlayOpen()) return;
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && k === 'z') {
        e.preventDefault();
        if (e.shiftKey) void redo();
        else void undo();
        return;
      }
      if (mod && k === 'y') {
        e.preventDefault();
        void redo();
        return;
      }
      if (mod && k === 'a') {
        e.preventDefault();
        selectSame();
        return;
      }
      if (mod || e.altKey) return;
      if (e.key === 'Escape') {
        clearSel();
        return;
      }
      const ae = document.activeElement as HTMLElement | null;
      if (ae && ae.closest('[role=slider],.ant-select,.ant-input-number,input,textarea')) return;
      const f = FACES.find((x) => x.key === e.key);
      if (f && sel.size) {
        e.preventDefault();
        if (tool === 'move') move(f.name, stepN);
        else setFace(f.name);
        return;
      }
      if ((e.key === '+' || e.key === '=' || e.key === '-') && sel.size && tool === 'push') {
        e.preventDefault();
        push(face, e.key === '-' ? -stepN : stepN);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo, redo, selectSame, clearSel, sel.size, tool, face, stepN, move, push, setFace]);

  const out = {
    client,
    ready,
    structsReady,
    state,
    materials,
    matName,
    editKeys,
    ask,
    answerAsk,
    commitAsk,
    needsAsk,
    meta,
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
    changes,
    undo,
    redo,
    resetAll,
    busy,
    queued,
    cancel,
    last,
    setLast,
    sel,
    selComps,
    selBox,
    selMat,
    selName,
    handleComp,
    handles,
    selectKeys,
    selectFromList,
    clearSel,
    pickKey,
    selectSame,
    hidden,
    toggleHidden,
    cursor,
    setCursor,
    stepCursor,
    mode,
    setMode,
    tool,
    setTool,
    face,
    setFace,
    stepN,
    setStepN,
    nmPerVoxel,
    setNmPerVoxel,
    commit,
    commitPreview,
    push,
    move,
    pushOp,
    moveOp,
    faceOp,
    setMaterial,
    probe: probeNow,
    load,
    demo,
    renameMaterial,
    setMaterialColor,
    exportFile,
    version,
  };
  if (import.meta.env.DEV) {
    const w = window as unknown as { __ed?: unknown; __loadDemo?: (scale: number) => Promise<void> };
    w.__ed = out;
    w.__loadDemo = (scale) => demo('basic', scale);
  }
  return out;
}

export type Editor = ReturnType<typeof useEditor>;
