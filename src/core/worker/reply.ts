// 一步編輯的回覆：版本、有沒有改到、做了幾格、被擋住的原因、改到的範圍、各階段的時間。
import type { Doc, StepResult } from '../doc';
import { type Box, B } from '../types';
import type { StepReply } from './protocol';

export function stepReply(doc: Doc, res: StepResult | null, t0: number): StepReply {
  const m = doc.metrics;
  let box: Box | null = null;
  for (const c of res?.changes ?? []) {
    const [bx, by, bz] = c.brick;
    const b = { x0: bx * B, y0: by * B, z0: bz * B, x1: bx * B + 15, y1: by * B + 15, z1: bz * B + 15 };
    box = box ? { x0: Math.min(box.x0, b.x0), y0: Math.min(box.y0, b.y0), z0: Math.min(box.z0, b.z0), x1: Math.max(box.x1, b.x1), y1: Math.max(box.y1, b.y1), z1: Math.max(box.z1, b.z1) } : b;
  }
  return {
    version: doc.version,
    changed: !!res?.changed,
    done: res?.done ?? 0,
    stop: res?.stop ?? null,
    box,
    ms: { total: performance.now() - t0, rules: m.rulesMs, commit: m.commitMs, struct: m.structMs, history: m.historyMs },
  };
}
