// 固定案例與隨機操作產生器（plan v25 工作包 1.2；從 c314ca2 的 scripts/checks/edit.ts 取出，改成只用新核心）。
import { Doc } from '../../src/core/doc';
import { MATERIALS, demoComplexVolume, demoVolume, matNameOf } from '../../src/core/demo';
import { type MoveOp, runSync } from '../../src/core/edit/engine';
import { PreviewSession } from '../../src/core/edit/session';
import type { Block, Vec3 } from '../../src/core/types';
import { rng } from './util';

export const matName = matNameOf(MATERIALS);
export const DIRS: Vec3[] = [
  [0, -1, 0],
  [0, 1, 0],
  [-1, 0, 0],
  [1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
];

export interface Model {
  demo: 1 | 2;
  scale: number;
}

const volCache = new Map<string, ReturnType<typeof demoVolume>>();
export function volumeOf(m: Model) {
  const k = `${m.demo}x${m.scale}`;
  let v = volCache.get(k);
  if (!v) volCache.set(k, (v = m.demo === 2 ? demoComplexVolume(m.scale) : demoVolume(m.scale)));
  return v;
}

export function loadDoc(m: Model): Doc {
  const v = volumeOf(m);
  const doc = new Doc(matName);
  doc.load(v.data, [v.X, v.Y, v.Z]);
  return doc;
}

/** 一步操作（存進指紋檔；比對時照著重播）。 */
export type Action =
  | { t: 'apply'; op: MoveOp }
  | { t: 'preview'; op: MoveOp }
  | { t: 'material'; keys: string[]; m: number }
  | { t: 'undo' }
  | { t: 'redo' }
  | { t: 'reset' };

export interface ActResult {
  done: number;
  stop: Block | null;
  changed: boolean;
}

/** 做一步。preview：拖到 n+2、拉回 1、再拖到 n，做得到就提交。 */
export function act(doc: Doc, a: Action): ActResult {
  switch (a.t) {
    case 'apply': {
      const r = doc.apply(a.op);
      return { done: r.done, stop: r.stop, changed: r.changed };
    }
    case 'preview': {
      const ps = new PreviewSession(doc, { keys: a.op.keys, kind: a.op.kind, dir: a.op.dir });
      const n = a.op.n;
      const sg = Math.sign(n) || 1;
      runSync(ps.to(n + sg * 2));
      runSync(ps.to(sg));
      const st = runSync(ps.to(n));
      let changed = false;
      if (st.done) changed = ps.commit().changed;
      return { done: st.done, stop: st.stop, changed };
    }
    case 'material': {
      const r = doc.material(a.keys, a.m);
      return { done: r.done, stop: r.stop, changed: r.changed };
    }
    case 'undo':
      return { done: doc.undo() ? 1 : 0, stop: null, changed: false };
    case 'redo':
      return { done: doc.redo() ? 1 : 0, stop: null, changed: false };
    case 'reset': {
      const r = doc.reset();
      return { done: r.done, stop: r.stop, changed: r.changed };
    }
  }
}

/** 原 check edit 的 8 個固定案例（pick＝材質，選清單裡第一個該材質的結構）。 */
export const FIXED: { name: string; mat: number; op: Omit<MoveOp, 'keys'> }[] = [
  { name: 'fin 外推 1', mat: 3, op: { kind: 'push', dir: [0, -1, 0], n: 1 } },
  { name: 'fin 內縮 1', mat: 3, op: { kind: 'push', dir: [0, -1, 0], n: -1 } },
  { name: 'Poly 外推 1', mat: 6, op: { kind: 'push', dir: [0, -1, 0], n: 1 } },
  { name: 'fin 外推 5', mat: 3, op: { kind: 'push', dir: [0, -1, 0], n: 5 } },
  { name: 'fin 側面外推 3', mat: 3, op: { kind: 'push', dir: [1, 0, 0], n: 3 } },
  { name: 'Poly 內縮 4', mat: 6, op: { kind: 'push', dir: [0, -1, 0], n: -4 } },
  { name: 'fin 平移 1', mat: 3, op: { kind: 'translate', dir: [1, 0, 0], n: 1 } },
  { name: 'fin 沿長軸平移 3', mat: 3, op: { kind: 'translate', dir: [0, 0, 1], n: 3 } },
];

/** 五個量測操作（plan v25 第 1.1 節）＋平移 8（工作包 10 也用）。 */
export const BENCH_OPS: { name: string; mat: number; op: Omit<MoveOp, 'keys'> }[] = [
  { name: 'Poly 外推 1', mat: 6, op: { kind: 'push', dir: [0, -1, 0], n: 1 } },
  { name: 'fin 外推 1', mat: 3, op: { kind: 'push', dir: [0, -1, 0], n: 1 } },
  { name: 'fin 平移 1', mat: 3, op: { kind: 'translate', dir: [1, 0, 0], n: 1 } },
  { name: 'fin 側面外推 3', mat: 3, op: { kind: 'push', dir: [1, 0, 0], n: 3 } },
  { name: 'fin 平移 8', mat: 3, op: { kind: 'translate', dir: [1, 0, 0], n: 8 } },
];

export const firstOfMat = (doc: Doc, mat: number) => doc.st.list().find((c) => c.mat === mat)!.key;

/**
 * 隨機的一步（和原 check edit 相同的分布）：換材質 10%、外推 35%、內縮 30%、平移 25%；20% 多選；12% 挑大結構；
 * 每 7 步用預覽。onlyMoves＝不出換材質。
 */
export function randomAction(doc: Doc, R: ReturnType<typeof rng>, step: number, opts: { maxN?: number; onlyMoves?: boolean } = {}): Action {
  const comps = doc.st.list().filter((c) => c.mat !== 0);
  const small = comps.filter((c) => c.count < 20000);
  const pickOne = () => (R.next() < 0.7 && small.length ? R.pick(small) : R.pick(comps)).key;
  const nk = R.next() < 0.2 ? R.int(2, 3) : 1;
  let keys = [...new Set(Array.from({ length: nk }, pickOne))];
  if (R.next() < 0.12) keys = [[...comps].sort((p, q) => q.count - p.count)[R.int(0, 3)].key];
  const dir = R.pick(DIRS);
  const t = R.next();
  const cur = comps.find((c) => c.key === keys[0])!.mat;
  const mats = [...new Set(comps.map((c) => c.mat))].filter((m) => m !== cur);
  const mx = opts.maxN ?? 4;
  if (t < 0.1 && !opts.onlyMoves) return { t: 'material', keys, m: R.pick(mats) };
  let op: MoveOp;
  if (t < 0.45) op = { kind: 'push', keys, dir, n: R.int(1, mx) };
  else if (t < 0.75) op = { kind: 'push', keys, dir, n: -R.int(1, mx) };
  else op = { kind: 'translate', keys, dir, n: R.int(1, Math.max(1, mx - 1)) };
  return step % 7 === 0 ? { t: 'preview', op } : { t: 'apply', op };
}
