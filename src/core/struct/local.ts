// 磚內名牌（plan v24 §3.4、〈指導〉第 6 節）：一塊磚裡同材質、六鄰接相連的格子是一個片段。純函式，可以丟給幫手。
import { AIR, B, BS } from '../types';

export interface Frag {
  mat: number;
  count: number;
  /** 磚內的外框 [x0, y0, z0, x1, y1, z1]。 */
  box: [number, number, number, number, number, number];
  /** 掃描順序（z、y、x）最前面的那一格（磚內 index）。 */
  first: number;
}

export interface SlotLabels {
  /** 每格屬於第幾個片段（1 起；0＝空氣）。整塊同材質的磚＝null（全部是片段 0）。 */
  local: Uint8Array | Uint16Array | null;
  frags: Frag[];
}

/** Frag、SlotLabels 只由這兩個函式建立，欄位順序固定（引擎才能共用同一種物件形狀）。 */
export const makeFrag = (mat: number, count: number, box: Frag['box'], first: number): Frag => ({ mat, count, box, first });
export const makeLabels = (local: SlotLabels['local'], frags: Frag[]): SlotLabels => ({ local, frags });

const FULL: Frag['box'] = [0, 0, 0, B - 1, B - 1, B - 1];
const uniformCache = new Map<number, SlotLabels>();
/** 整塊同材質的磚（空氣沒有片段）。 */
export function uniformLabels(m: number): SlotLabels {
  let l = uniformCache.get(m);
  if (!l) {
    l = makeLabels(null, m === AIR ? [] : [makeFrag(m, BS, FULL, 0)]);
    uniformCache.set(m, l);
  }
  return l;
}

/** 片段編號（0 起；-1＝空氣）。 */
export const fragAt = (l: SlotLabels, i: number) => (l.local ? l.local[i] - 1 : l.frags.length ? 0 : -1);

const stack = new Int16Array(BS);
const tmp = new Uint16Array(BS);

export function labelBrick(data: Uint8Array): SlotLabels {
  tmp.fill(0);
  const frags: Frag[] = [];
  for (let s = 0; s < BS; s++) {
    if (tmp[s] || data[s] === AIR) continue;
    const id = frags.length + 1;
    const mat = data[s];
    let top = 0;
    stack[top++] = s;
    tmp[s] = id;
    let count = 0;
    let x0 = B;
    let y0 = B;
    let z0 = B;
    let x1 = -1;
    let y1 = -1;
    let z1 = -1;
    while (top) {
      const i = stack[--top];
      count++;
      const x = i & 15;
      const y = (i >> 4) & 15;
      const z = i >> 8;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (z < z0) z0 = z;
      if (z > z1) z1 = z;
      let j = i - 1;
      if (x > 0 && !tmp[j] && data[j] === mat) (tmp[j] = id), (stack[top++] = j);
      j = i + 1;
      if (x < 15 && !tmp[j] && data[j] === mat) (tmp[j] = id), (stack[top++] = j);
      j = i - 16;
      if (y > 0 && !tmp[j] && data[j] === mat) (tmp[j] = id), (stack[top++] = j);
      j = i + 16;
      if (y < 15 && !tmp[j] && data[j] === mat) (tmp[j] = id), (stack[top++] = j);
      j = i - 256;
      if (z > 0 && !tmp[j] && data[j] === mat) (tmp[j] = id), (stack[top++] = j);
      j = i + 256;
      if (z < 15 && !tmp[j] && data[j] === mat) (tmp[j] = id), (stack[top++] = j);
    }
    frags.push(makeFrag(mat, count, [x0, y0, z0, x1, y1, z1], s));
  }
  const local = frags.length < 256 ? new Uint8Array(BS) : new Uint16Array(BS);
  local.set(tmp);
  return makeLabels(local, frags);
}

/** 打包傳給主執行緒或幫手（複製模式的結果）。 */
export interface PackedLabels {
  local: Uint8Array | Uint16Array;
  /** 每個片段 9 個數：mat、count、box×6、first。 */
  frags: Int32Array;
}
export function packLabels(l: SlotLabels): PackedLabels {
  const f = new Int32Array(l.frags.length * 9);
  l.frags.forEach((g, k) => f.set([g.mat, g.count, ...g.box, g.first], k * 9));
  return { local: l.local ?? new Uint8Array(0), frags: f };
}
export function unpackLabels(p: PackedLabels): SlotLabels {
  const frags: Frag[] = [];
  for (let k = 0; k < p.frags.length; k += 9) {
    const f = p.frags;
    frags.push(makeFrag(f[k], f[k + 1], [f[k + 2], f[k + 3], f[k + 4], f[k + 5], f[k + 6], f[k + 7]], f[k + 8]));
  }
  return makeLabels(p.local.length ? p.local : null, frags);
}
