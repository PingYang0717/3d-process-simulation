// 對照：凍結的舊核心（src/legacy/volume）。外圍空氣加到 REF_PAD 格，推拉與平移在這個範圍裡和「沒有邊界」的新核心相同。
// 只給 scripts/ 用，不進打包。
import { type Comp, type Labeled, type Volume, MATERIALS, initialLabeled, padVolume } from '../src/legacy/volume/volume';
import { applyOpInPlace } from '../src/legacy/volume/apply';
import { type Op, matNameOf } from '../src/legacy/volume/ops';
import { fullScope } from '../src/legacy/volume/scope';
import type { Block } from '../src/legacy/volume/kernel';

export const REF_PAD = 64;
const matName = matNameOf(MATERIALS);

export type Vec3 = [number, number, number];
/** 簡化版的操作（和新核心的 PushOp 相同）：push 的 n 可以是負的（內縮）；translate 的 dir 是單位向量、n 是格數。 */
export interface SimpleOp {
  kind: 'push' | 'translate' | 'material';
  keys: string[];
  dir?: Vec3;
  n?: number;
  m?: number;
}

export interface RefState {
  vol: Volume;
  L: Labeled;
  orig: Volume;
  pad: number;
  keySeq: number;
}

/** 載入：外圍加 pad 格空氣、標記結構（初次命名）。 */
export function refLoad(vol: Volume, pad = REF_PAD): RefState {
  const v = padVolume(vol, pad);
  return { vol: v, L: initialLabeled(v, matName), orig: { ...v, data: v.data.slice() }, pad, keySeq: 1000 };
}

export function toLegacyOp(st: RefState, op: SimpleOp): Op {
  const scope = fullScope(st.vol);
  if (op.kind === 'material') return { kind: 'material', keys: op.keys, scope, m: op.m! };
  if (op.kind === 'push') return { kind: 'push', keys: op.keys, scope, dir: op.dir!, n: op.n!, follow: true, backfill: 'outer', policy: 'adjacent' };
  return { kind: 'translate', keys: op.keys, scope, d: op.dir!.map((v) => v * op.n!) as Vec3, backfill: 'outer', follow: true, policy: 'adjacent' };
}

/** 套一步（原地）；回傳做了幾格與被誰擋。 */
export function refApply(st: RefState, op: SimpleOp): { done: number; stop: Block | null; changed: boolean } {
  const ctx = { orig: st.orig, matName, newKey: () => `c${st.keySeq++}` };
  const r = applyOpInPlace({ vol: st.vol, L: st.L }, toLegacyOp(st, op), ctx);
  st.L = { labels: st.L.labels, comps: r.comps };
  return { done: r.report.done ?? 0, stop: r.report.stop ?? null, changed: !!r.step.data };
}

export interface RefDump {
  /** 陣列 (0,0,0) 在新核心的座標。 */
  origin: Vec3;
  dims: Vec3;
  data: Uint8Array;
  /** 每格屬於 comps 的哪一個（-1＝空氣）。 */
  labels: Int32Array;
  comps: Comp[];
}

export function refDump(st: RefState): RefDump {
  return { origin: [-st.pad, -st.pad, -st.pad], dims: [st.vol.X, st.vol.Y, st.vol.Z], data: st.vol.data, labels: st.L.labels, comps: st.L.comps };
}

/** 舊核心的座標 → 新核心的座標（外框、seed 用）。 */
export const refToCore = (st: RefState, p: Vec3): Vec3 => [p[0] - st.pad, p[1] - st.pad, p[2] - st.pad];
