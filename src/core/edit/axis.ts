// 沿軸走排用的座標小工具（plan v24 §3.5）：一排＝沿軸 a 的一條線，rowKey 編號、各軸的讀寫與磚內位置換算。
// 推拉規則本身在 cuts.ts、unit.ts、batch.ts（原本搬自舊核心 volume.ts，拿掉固定與模型邊界）。
// 一排＝沿軸 a 的一條線；u、w＝另外兩軸（x 軸＝(y, z)、y 軸＝(x, z)、z 軸＝(x, y)）。
// 排的編號 rowKey 依 (w, u) 由小到大，和舊核心的 r = pw × Du + pu 同順序（「一排取最先走到的那一層」和順序有關）。
import { type Vec3 } from '../types';
import type { Overlay } from './overlay';

const OFF = 32768;
const DIM = 65536;
export const rowKey = (pu: number, pw: number) => (pw + OFF) * DIM + (pu + OFF);
export const rowU = (r: number) => (r % DIM) - OFF;
export const rowW = (r: number) => Math.floor(r / DIM) - OFF;

export const getA = (ov: Overlay, a: number, t: number, u: number, w: number) => (a === 0 ? ov.get(t, u, w) : a === 1 ? ov.get(u, t, w) : ov.get(u, w, t));
export const setA = (ov: Overlay, a: number, t: number, u: number, w: number, m: number) => (a === 0 ? ov.set(t, u, w, m) : a === 1 ? ov.set(u, t, w, m) : ov.set(u, w, t, m));
export const tagA = (ov: Overlay, a: number, t: number, u: number, w: number) => (a === 0 ? ov.tag(t, u, w) : a === 1 ? ov.tag(u, t, w) : ov.tag(u, w, t));
export const setTagA = (ov: Overlay, a: number, t: number, u: number, w: number, v: number) => (a === 0 ? ov.setTag(t, u, w, v) : a === 1 ? ov.setTag(u, t, w, v) : ov.setTag(u, w, t, v));
export const posA = (a: number, t: number, u: number, w: number): Vec3 => (a === 0 ? [t, u, w] : a === 1 ? [u, t, w] : [u, w, t]);

/** 磚內 index：沿軸 a 的第 lq 格，另外兩軸 lu、lw（都是 0..15）。 */
export const lidx = (a: number, lq: number, lu: number, lw: number) => (a === 0 ? (lw * 16 + lu) * 16 + lq : a === 1 ? (lw * 16 + lq) * 16 + lu : (lq * 16 + lw) * 16 + lu);
export const lstride = (a: number) => (a === 0 ? 1 : a === 1 ? 16 : 256);
export const brickRef = (ov: Overlay, a: number, bq: number, bu: number, bw: number) => (a === 0 ? ov.ref(bq, bu, bw) : a === 1 ? ov.ref(bu, bq, bw) : ov.ref(bu, bw, bq));
