// 3D 畫面各塊共用的常數與小工具（原本在 views.tsx 開頭）。
import { BoxGeometry, EdgesGeometry } from 'three';
import type { BBox, Vec3 } from '../model';

/** 選取的藍色（原本放在切面的 drawSlice.ts）。 */
export const SEL_RGB: Vec3 = [22, 119, 255];
/** 選取層沿法線外推的量：固定值，相機再遠也不會和主網格共面閃爍。 */
export const INFLATE = 0.03;
/** 改到的外框、拖拉預覽共用的顏色。 */
export const BRUSH_COLOR = 0xfa541c;
export const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export const boxEdges = (b: BBox) => new EdgesGeometry(new BoxGeometry(b.x1 - b.x0 + 1, b.y1 - b.y0 + 1, b.z1 - b.z0 + 1));
export const axisOf = (d: Vec3) => (d[0] ? 0 : d[1] ? 1 : 2);

/** 要求重畫一幀。 */
export type Kick = () => void;
