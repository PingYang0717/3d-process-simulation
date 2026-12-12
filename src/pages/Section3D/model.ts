// 畫面用的型別與小工具（plan v24 W6）：從 src/volume/volume.ts 搬過來，畫面不再依賴舊核心。
// 座標都是前端座標（顯示視窗裡的 0..X-1，見 src/core/client.ts）。
import type { Box, Comp, Vec3 } from '../../core/types';
import { AIR, VOID } from '../../core/types';
export { MATERIALS, type Material } from '../../core/demo';
export type { Box, Comp, Vec3 };
export { AIR, VOID };

export type BBox = Box;
export type Axis = 'x' | 'y' | 'z';
export const axisIndex = (a: Axis): 0 | 1 | 2 => (a === 'x' ? 0 : a === 'y' ? 1 : 2);
/** 切面上的兩軸（u 往右、v 往下）：z 切面＝(x, y)、y 切面＝(x, z)、x 切面＝(z, y)。 */
export const planeAxes = (a: Axis): [0 | 1 | 2, 0 | 1 | 2] => (a === 'z' ? [0, 1] : a === 'y' ? [0, 2] : [2, 1]);

export interface Dims {
  X: number;
  Y: number;
  Z: number;
}

export const isVoid = (id: number) => id === VOID;

export const hexToRgb = (hex: string): Vec3 => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];

/** 16 色可分辨調色盤：載入檔案後依編號順序輪流取。 */
export const PALETTE = ['#e8604c', '#5b8def', '#52b788', '#f4a261', '#9d7bd8', '#4cc9f0', '#f06595', '#b5b35c', '#8e9aaf', '#f3b9a1', '#7fc8a9', '#c9b6e8', '#ddd8cb', '#9fd3e8', '#ffb703', '#2a9d8f'];

/** 檔案裡出現的材質：「材質 n」＋調色盤輪流（0＝空、254＝空洞）。 */
export function materialsFor(ids: Iterable<number>): import('../../core/demo').Material[] {
  let k = 0;
  return [...new Set([...ids, AIR, VOID])]
    .sort((a, b) => a - b)
    .map((id) => (id === AIR ? { id, name: '0（空／Air）', color: '#ffffff' } : id === VOID ? { id, name: 'VOID（空洞）', color: '#1f1f1f' } : { id, name: `材質 ${id}`, color: PALETTE[k++ % PALETTE.length] }));
}

export const sameBBox = (a: BBox | null, b: BBox | null) => a === b || (!!a && !!b && a.x0 === b.x0 && a.x1 === b.x1 && a.y0 === b.y0 && a.y1 === b.y1 && a.z0 === b.z0 && a.z1 === b.z1);

export const unionBBox = (comps: { bbox: BBox }[]): BBox | null =>
  comps.length
    ? comps.reduce((a, c) => ({ x0: Math.min(a.x0, c.bbox.x0), x1: Math.max(a.x1, c.bbox.x1), y0: Math.min(a.y0, c.bbox.y0), y1: Math.max(a.y1, c.bbox.y1), z0: Math.min(a.z0, c.bbox.z0), z1: Math.max(a.z1, c.bbox.z1) }), { ...comps[0].bbox })
    : null;
