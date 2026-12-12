// 切面畫成像素（plan v24 W6）：資料是擁有者回來的 SliceData（前端座標、x 最快、少掉切的那一軸），
// 這裡只查色表、混選取色，一次 putImageData。小切面與放大的切面共用。
import { useEffect, useState } from 'react';
import type { SliceData } from '../../core/client';
import type { VoxelClient } from '../../core/client';
import { type Axis, type Dims, type Vec3, axisIndex, hexToRgb } from './model';

/** 選取混的藍。 */
export const SEL_RGB: Vec3 = [22, 119, 255];
const MISSING: Vec3 = [255, 0, 255];

/** 切面像素大小（u 往右、v 往下）。 */
export const sliceSize = (vol: Dims, axis: Axis): [number, number] => (axis === 'z' ? [vol.X, vol.Y] : axis === 'y' ? [vol.X, vol.Z] : [vol.Z, vol.Y]);

/** 切面上 (u, v) 那一格在 SliceData 裡的位置：z、y 切面＝v×寬＋u；x 切面的資料是 (y, z)，所以＝u×高＋v。 */
export const sliceIndex = (axis: Axis, W: number, H: number, u: number, v: number) => (axis === 'x' ? u * H + v : v * W + u);

/** 色表（材質 → RGBA，32 位元 little-endian）、混藍的色表。 */
function luts(materials: { id: number; color: string }[]) {
  const lut = new Uint32Array(256);
  const sel = new Uint32Array(256);
  const pack = (r: number, g: number, b: number) => ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
  const rgb = new Map(materials.map((m) => [m.id, hexToRgb(m.color)]));
  for (let i = 0; i < 256; i++) {
    const [r, g, b] = i === 0 ? [255, 255, 255] : (rgb.get(i) ?? MISSING);
    lut[i] = pack(r, g, b);
    // 選取：材質色和藍各半
    sel[i] = pack((r + SEL_RGB[0]) >> 1, (g + SEL_RGB[1]) >> 1, (b + SEL_RGB[2]) >> 1);
  }
  return { lut, sel };
}

/** 畫一張切面到 canvas（大小＝切面格數）。 */
export function drawSlice(canvas: HTMLCanvasElement, s: SliceData | null, axis: Axis, vol: Dims, materials: { id: number; color: string }[]) {
  const [W, H] = sliceSize(vol, axis);
  if (canvas.width !== W) canvas.width = W;
  if (canvas.height !== H) canvas.height = H;
  const g = canvas.getContext('2d');
  if (!g) return;
  if (!s || s.mats.length !== W * H) {
    g.clearRect(0, 0, W, H);
    return;
  }
  const { lut, sel } = luts(materials);
  const img = g.createImageData(W, H);
  const px = new Uint32Array(img.data.buffer);
  for (let v = 0; v < H; v++)
    for (let u = 0; u < W; u++) {
      const i = sliceIndex(axis, W, H, u, v);
      const m = s.mats[i];
      px[v * W + u] = s.sel[i] ? sel[m] : lut[m];
    }
  g.putImageData(img, 0, 0);
}

/**
 * 跟擁有者要一張切面：位置、版本、選取、預覽（tick）改變就重要；同一軸永遠只留最新的請求（client.slice 自己合併）。
 * preview＝拖拉中，切面含暫存層。
 */
export function useSlice(client: VoxelClient, o: { axis: Axis; at: number; book: 'base' | 'cur'; version: number; sel: unknown; preview: boolean; tick: number; ready: boolean }) {
  const [data, setData] = useState<SliceData | null>(null);
  useEffect(() => {
    if (!o.ready) return;
    let alive = true;
    // 等這一輪的 effect 都跑完（editor 的 setView 在父元件，比這裡晚跑）再要，選取才是新的
    queueMicrotask(() => {
      if (!alive) return;
      client.slice({ book: o.book, axis: axisIndex(o.axis), at: o.at, preview: o.preview }).then(
        (s) => alive && setData(s),
        () => {},
      );
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, o.axis, o.at, o.book, o.version, o.sel, o.preview, o.tick, o.ready]);
  return data;
}

/** 切面上這一格的材質（0＝空氣；資料還沒到＝0）。 */
export function sliceMatAt(s: SliceData | null, axis: Axis, vol: Dims, p: Vec3) {
  if (!s) return 0;
  const [W, H] = sliceSize(vol, axis);
  const [ua, va] = axis === 'z' ? [0, 1] : axis === 'y' ? [0, 2] : [2, 1];
  const u = p[ua];
  const v = p[va];
  if (u < 0 || v < 0 || u >= W || v >= H) return 0;
  return s.mats[sliceIndex(axis, W, H, u, v)];
}
