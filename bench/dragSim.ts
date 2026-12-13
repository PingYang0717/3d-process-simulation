// 拖曳模擬（plan v26 W0 第 2.1 節）：Node 的 bench drag 與筆電量測頁共用。
// 每 60 ms 把 n 加 1（1 → 8），停 1 秒，再放開提交。
// legacy：照改前的前端（每格都送 previewTo，同時最多一個在飛，送最新的）。
// 否則照 W1 的前端（n 改變時取消在飛的那一個、重設 250 ms 計時器，時間到才送）。
import type { VoxelClient } from '../src/core/client';
import type { Comp, Vec3 } from '../src/core/types';

export const DRAG_STEP_MS = 60;
export const DRAG_PAUSE_MS = 250;
export const DRAG_HOLD_MS = 1000;
export const DRAG_N = 8;

export interface DragOp {
  name: string;
  mat: number;
  kind: 'push' | 'translate';
  dir: Vec3;
}
export const DRAG_OPS: DragOp[] = [
  { name: 'fin 平移 拖到 8', mat: 3, kind: 'translate', dir: [1, 0, 0] },
  { name: 'fin 側面外推 拖到 8', mat: 3, kind: 'push', dir: [1, 0, 0] },
];

export interface DragRow {
  name: string;
  legacy: boolean;
  dragMs: number;
  previewRunsDuringDrag: number;
  ownerBusyDuringDragMs: number;
  previewRunsTotal: number;
  previewMsTotal: number;
  releaseToReplyMs: number;
  releaseToMainMeshMs: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const r1 = (v: number) => Math.round(v * 10) / 10;
type OwnerStats = { previewRuns: number; previewMs: number };
const ownerStats = async (c: VoxelClient) => (((await c.call('metrics')).owner as OwnerStats | undefined) ?? { previewRuns: NaN, previewMs: NaN });

/** 跑一次拖曳（做完會復原）。comps：目前的結構清單。 */
export async function simulateDrag(c: VoxelClient, comps: Comp[], op: DragOp, legacy: boolean): Promise<DragRow> {
  const key = comps.find((x) => x.mat === op.mat)!.key;
  let mainFinalAt = 0;
  const off = c.on('meshes', (e) => {
    if (e.layer === 'main' && e.final) mainFinalAt = performance.now();
  });
  const m0 = await ownerStats(c);
  await c.preview.start({ keys: [key], kind: op.kind, dir: op.dir });
  const S = { inflight: null as (Promise<unknown> & { id: number }) | null, pending: null as number | null, sent: null as number | null, timer: null as ReturnType<typeof setTimeout> | null };
  const send = (n: number) => {
    S.sent = n;
    const p = c.call('previewTo', { n, seq: n });
    S.inflight = p;
    p.catch(() => {}).finally(() => {
      if (S.inflight === p) S.inflight = null;
      if (S.pending !== null && S.pending !== S.sent) {
        const q = S.pending;
        S.pending = null;
        send(q);
      }
    });
  };
  const tDrag = performance.now();
  for (let n = 1; n <= DRAG_N; n++) {
    if (legacy) {
      if (S.inflight) S.pending = n;
      else send(n);
    } else {
      if (S.inflight) c.cancelCall(S.inflight.id);
      S.pending = null;
      if (S.timer) clearTimeout(S.timer);
      S.timer = setTimeout(() => {
        S.timer = null;
        if (S.inflight) S.pending = n;
        else send(n);
      }, DRAG_PAUSE_MS);
    }
    await sleep(DRAG_STEP_MS);
  }
  const tStop = performance.now();
  const mDrag = await ownerStats(c);
  await sleep(DRAG_HOLD_MS);
  // 放開：最後的 n 還沒算（或還在算）就先送，再提交
  if (S.timer) clearTimeout(S.timer);
  S.pending = null;
  if (S.sent !== DRAG_N) send(DRAG_N);
  mainFinalAt = 0;
  const tRel = performance.now();
  await c.apply({ fromPreview: true });
  const tReply = performance.now();
  while (!mainFinalAt || mainFinalAt < tRel) await sleep(2);
  const m1 = await ownerStats(c);
  off();
  await c.idle();
  await c.undo();
  await c.idle();
  return {
    name: op.name,
    legacy,
    dragMs: r1(tStop - tDrag),
    previewRunsDuringDrag: mDrag.previewRuns - m0.previewRuns,
    ownerBusyDuringDragMs: r1(mDrag.previewMs - m0.previewMs),
    previewRunsTotal: m1.previewRuns - m0.previewRuns,
    previewMsTotal: r1(m1.previewMs - m0.previewMs),
    releaseToReplyMs: r1(tReply - tRel),
    releaseToMainMeshMs: r1(mainFinalAt - tRel),
  };
}

export const dragText = (r: DragRow) =>
  `${r.name}（${r.legacy ? '改前：每格都送' : '手停才送'}）：拖曳 ${r.dragMs} ms 期間 previewTo 開始 ${r.previewRunsDuringDrag} 次、擁有者忙 ${r.ownerBusyDuringDragMs} ms；全程 ${r.previewRunsTotal} 次 ${r.previewMsTotal} ms；放開到回覆 ${r.releaseToReplyMs} ms、到主圖層網格送完 ${r.releaseToMainMeshMs} ms`;
