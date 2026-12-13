// 和原始比（plan v24 W3）：與原始不同的磚、差異格數與外框。
// 只看目前和原始的磚表不同的磚；格子逐一比只在這些磚裡做。
import type { Doc } from '../doc';
import { brickAt, forEachBrick } from '../store/table';
import { type Box, type Vec3, B, BS } from '../types';

export interface DiffSummary {
  /** 和原始不同的磚。 */
  bricks: Vec3[];
  count: number;
  box: Box | null;
}

/** 目前和原始不同的磚（表值不同；同一個槽位或同一種整塊＝相同）。 */
export function diffBricks(doc: Doc): Vec3[] {
  const out: Vec3[] = [];
  const seen = new Set<string>();
  const visit = (bx: number, by: number, bz: number) => {
    const k = `${bx},${by},${bz}`;
    if (seen.has(k)) return;
    seen.add(k);
    if (brickAt(doc.cur, bx, by, bz) !== brickAt(doc.base, bx, by, bz)) out.push([bx, by, bz]);
  };
  if (doc.cur !== doc.base) {
    forEachBrick(doc.cur, visit);
    forEachBrick(doc.base, visit);
  }
  return out;
}

const brickBytes = (doc: Doc, code: number, out: Uint8Array) => (code >= 0 ? doc.pool.data(code) : out.fill(-code - 1));

export function diffSummary(doc: Doc): DiffSummary {
  const g = diffSummarySteps(doc);
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

/** 同 diffSummary，每 64 塊磚讓出一次（owner 在一步之後分段算，plan v25 工作包 5）。 */
export function* diffSummarySteps(doc: Doc): Generator<void, DiffSummary> {
  const bricks = diffBricks(doc);
  let count = 0;
  let box: Box | null = null;
  const ta = new Uint8Array(BS);
  const tb = new Uint8Array(BS);
  let n = 0;
  for (const [bx, by, bz] of bricks) {
    if ((++n & 63) === 0) yield;
    const a = brickBytes(doc, brickAt(doc.cur, bx, by, bz), ta);
    const b = brickBytes(doc, brickAt(doc.base, bx, by, bz), tb);
    for (let i = 0; i < BS; i++) {
      if (a[i] === b[i]) continue;
      count++;
      const x = bx * B + (i & 15);
      const y = by * B + ((i >> 4) & 15);
      const z = bz * B + (i >> 8);
      if (!box) box = { x0: x, y0: y, z0: z, x1: x, y1: y, z1: z };
      else {
        if (x < box.x0) box.x0 = x;
        if (x > box.x1) box.x1 = x;
        if (y < box.y0) box.y0 = y;
        if (y > box.y1) box.y1 = y;
        if (z < box.z0) box.z0 = z;
        if (z > box.z1) box.z1 = z;
      }
    }
  }
  return { bricks, count, box };
}
