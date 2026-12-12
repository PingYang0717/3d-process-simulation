// 四種指紋（plan v25 工作包 1.2）：voxels、structs、keys、step。golden、edit、struct 共用。
import { createHash } from 'node:crypto';
import type { Doc } from '../../src/core/doc';
import { readBox } from '../../src/core/store/table';
import type { Block } from '../../src/core/types';

const hex = (h: ReturnType<typeof createHash>) => h.digest('hex').slice(0, 24);
const sha = (parts: (string | Uint8Array)[]) => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return hex(h);
};

/** 內容外框＋外框內的稠密材質陣列。 */
export function fpVoxels(doc: Doc): string {
  const box = doc.content();
  if (!box) return sha(['null']);
  return sha([JSON.stringify(box), readBox(doc.pool, doc.cur, box)]);
}

/** 依清單順序的 key、label、mat、count、bbox。 */
export function fpStructs(doc: Doc): string {
  return sha([structLines(doc).join('\n')]);
}

export const structLines = (doc: Doc) => doc.st.list().map((c) => `${c.key}|${c.label}|${c.mat}|${c.count}|${c.bbox.x0},${c.bbox.y0},${c.bbox.z0},${c.bbox.x1},${c.bbox.y1},${c.bbox.z1}`);

/** 外框內每一格所屬結構的 key（空氣記 -1；key 是 c<數字>，記數字）。 */
export function fpKeys(doc: Doc): string {
  const box = doc.content();
  if (!box) return sha(['null']);
  const ids = doc.st.idsBox(doc.cur, box);
  const num = new Map<number, number>();
  for (const s of doc.st.byId.values()) num.set(s.id, Number(s.comp.key.slice(1)));
  const out = new Int32Array(ids.length);
  for (let i = 0; i < ids.length; i++) out[i] = ids[i] >= 0 ? (num.get(ids[i]) ?? -2) : -1;
  return sha([JSON.stringify(box), new Uint8Array(out.buffer)]);
}

/** done、stop.why、stop.at、stop.key。 */
export function fpStep(r: { done: number; stop: Block | null }): string {
  return sha([JSON.stringify([r.done, r.stop?.why ?? null, r.stop?.at ?? null, r.stop?.key ?? null])]);
}

export const fpBytes = (parts: Uint8Array[]) => sha(parts);
export const fpJson = (v: unknown) => sha([JSON.stringify(v)]);

export interface Prints {
  voxels: string;
  structs: string;
  keys?: string;
  step?: string;
}

export function prints(doc: Doc, r: { done: number; stop: Block | null } | null, withKeys = true): Prints {
  const p: Prints = { voxels: fpVoxels(doc), structs: fpStructs(doc) };
  if (withKeys) p.keys = fpKeys(doc);
  if (r) p.step = fpStep(r);
  return p;
}

/** 兩份指紋第一個不同的欄位（空字串＝相同；want 沒有的欄位不比）。 */
export function diffPrints(want: Prints, got: Prints): string {
  for (const k of ['voxels', 'structs', 'keys', 'step'] as const) if (want[k] !== undefined && want[k] !== got[k]) return k;
  return '';
}
