// 幫手（plan v24 §3.9）：無狀態，只收工作、回結果。共用模式時另外記著資料片（啟動時收到全部，之後每新增一片收一次）。
import { transferables } from './protocol';
import type { Port } from './transport';
import { type JobKind, SlabReader, runJob } from './jobs';

export interface HelperJobMsg {
  job: number;
  kind: JobKind;
  input: unknown;
}
export interface HelperSlabMsg {
  slabs: [number, ArrayBufferLike][];
}
export type HelperReply = { job: number; ok: true; output: unknown; ms: number } | { job: number; ok: false; error: string };

export function serveHelper(port: Port) {
  const slabs = new SlabReader();
  port.onMessage(async (m) => {
    const msg = m as HelperJobMsg | HelperSlabMsg;
    if ('slabs' in msg) {
      for (const [i, b] of msg.slabs) slabs.setSlab(i, b);
      return;
    }
    const t0 = performance.now();
    try {
      const output = await runJob(msg.kind, msg.input as never, slabs.views.length ? slabs : null);
      port.post({ job: msg.job, ok: true, output, ms: performance.now() - t0 } satisfies HelperReply, transferables(output));
    } catch (e) {
      port.post({ job: msg.job, ok: false, error: String((e as Error)?.message ?? e) } satisfies HelperReply);
    }
  });
}
