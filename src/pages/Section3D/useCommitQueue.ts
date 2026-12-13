// 一步的排隊、取消、預覽提交、復原、重做（原本在 useEditor 的「一步」「復原／重做」段落）。
// 一步送擁有者（它依序做）；這裡排隊是為了說明對得上那一步之前的結構。
import { type Dispatch, type SetStateAction, useCallback, useRef, useState } from 'react';
import type { MessageInstance } from 'antd/es/message/interface';
import type { ProbeResult, StepReply, VoxelClient } from '../../core/client';
import { setProgress } from '../../ui/progress';
import { useEvent } from '../../ui/useEvent';
import type { BBox, Comp, Vec3 } from './model';
import { blockedText, faceName, materialParts, namesOf, stepParts } from './stepWords';
import { type Op, QUEUE_MAX, type StepNote } from './editor';

/** 畫面上記幾步的說明（擁有者自己依 50 步／256 MB 修剪，這裡跟著它的 undoable 數）。 */
const HISTORY_LIMIT = 50;

export interface Notes {
  hist: StepNote[];
  future: StepNote[];
}
export interface LastLine {
  text: string;
  canUndo: boolean;
  at: number;
  box?: BBox;
}

/** 試算的簽名：同一版、同一組結構、同一個方向才算同一步。 */
export const sigOf = (version: number, op: { kind: string; keys: string[]; dir?: Vec3 }) =>
  `${version}|${[...op.keys].sort().join(',')}|${op.kind}|${op.kind === 'push' ? op.dir?.join() : ''}`;

/** 一步的說明；一格都沒做回傳 null 與「擋下來了」的原因。 */
function describe(op: Op, r: StepReply, before: Map<string, Comp>, after: Map<string, Comp>, follow: string[] | null, matName: (id: number) => string, nmPerVoxel: number): { parts: string[] | null; text: string } {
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
}

export interface CommitQueueArgs {
  client: VoxelClient;
  message: MessageInstance;
  matName: (id: number) => string;
  nmPerVoxel: number;
  version: number;
  setLast: Dispatch<SetStateAction<LastLine | null>>;
  setNotes: Dispatch<SetStateAction<Notes>>;
  setBusy: (b: string | null) => void;
}

export function useCommitQueue({ client, message, matName, nmPerVoxel, version, setLast, setNotes, setBusy }: CommitQueueArgs) {
  const [queued, setQueued] = useState(0);
  const queue = useRef<Op[]>([]);
  /** 有一步（或載入、復原重做）正在做。 */
  const running = useRef(false);
  /** 目前的試算結果（內縮會不會讓結構整個消失；useVanishAsk 填、這裡讀 follow）。 */
  const probeRef = useRef<{ sig: string; p: ProbeResult } | null>(null);

  /** 一步做完之後：記說明、更新底下一行。 */
  const after = (op: Op, r: StepReply, before: Map<string, Comp>, follow: string[] | null) => {
    const now = new Map(client.structs().map((c) => [c.key, c]));
    const d = describe(op, r, before, now, follow, matName, nmPerVoxel);
    if (!r.changed) {
      setLast({ text: op.kind === 'material' ? '已經是這個材質' : d.text, canUndo: false, at: Date.now() });
      return;
    }
    const note: StepNote = { parts: d.parts ?? [d.text], keys: [...op.keys] };
    setNotes((n) => ({ hist: [...n.hist, note].slice(-HISTORY_LIMIT), future: [] }));
    setLast({ text: d.text, canUndo: true, at: Date.now(), box: r.box ?? undefined });
  };

  // ---- 一步：送擁有者（它依序做）；這裡排隊是為了說明對得上那一步之前的結構 ----
  const commitOne = async (op: Op) => {
    const before = new Map(client.structs().map((c) => [c.key, c]));
    const follow = op.kind === 'push' && probeRef.current?.sig === sigOf(version, op) ? probeRef.current.p.follow : null;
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
    const follow = op.kind === 'push' && probeRef.current?.sig === sigOf(version, op) ? probeRef.current.p.follow : null;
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
  }, [client, setLast, setNotes]);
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
  }, [client, setLast, setNotes]);

  return { queued, commit, cancel, commitPreview, undo, redo, running, probeRef };
}
