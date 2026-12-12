// 核心共用的型別與常數（plan v24 §2）。核心的座標是整數，可以是負的；模型載入時放在 (0,0,0) 起。
export type Vec3 = [number, number, number];

/** 外框（含端點）。 */
export interface Box {
  x0: number;
  y0: number;
  z0: number;
  x1: number;
  y1: number;
  z1: number;
}

export const AIR = 0;
export const VOID = 254;
/** 空氣與空洞：推拉規則當成空的。 */
export const isEmpty = (m: number) => m === AIR || m === VOID;

/** 磚的邊長、格數。 */
export const B = 16;
export const BS = B * B * B;
export const BSHIFT = 4;
export const BMASK = 15;
/** 磚內的位置。 */
export const local = (lx: number, ly: number, lz: number) => (lz * B + ly) * B + lx;

/** 磚座標的編碼（每軸 ±512 塊磚＝±8,192 格）：Map 的 key。 */
const KOFF = 512;
const KDIM = 1024;
export const bkey = (bx: number, by: number, bz: number) => ((bz + KOFF) * KDIM + (by + KOFF)) * KDIM + (bx + KOFF);
export const bkeyX = (k: number) => (k % KDIM) - KOFF;
export const bkeyY = (k: number) => (Math.floor(k / KDIM) % KDIM) - KOFF;
export const bkeyZ = (k: number) => Math.floor(k / (KDIM * KDIM)) - KOFF;
export const bkeyVec = (k: number): Vec3 => [bkeyX(k), bkeyY(k), bkeyZ(k)];

/** 掃描順序（z、y、x）可以比大小的一個數（每軸 ±32,768）。 */
export const scanKey = (x: number, y: number, z: number) => ((z + 32768) * 65536 + (y + 32768)) * 65536 + (x + 32768);
export const scanKeyVec = (k: number): Vec3 => [(k % 65536) - 32768, (Math.floor(k / 65536) % 65536) - 32768, Math.floor(k / 4294967296) - 32768];

export const boxOf = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): Box => ({ x0, y0, z0, x1, y1, z1 });
export const emptyBox = (): Box => ({ x0: Infinity, y0: Infinity, z0: Infinity, x1: -Infinity, y1: -Infinity, z1: -Infinity });
export const isEmptyBox = (b: Box) => b.x0 > b.x1;
export function growBox(b: Box, x: number, y: number, z: number) {
  if (x < b.x0) b.x0 = x;
  if (x > b.x1) b.x1 = x;
  if (y < b.y0) b.y0 = y;
  if (y > b.y1) b.y1 = y;
  if (z < b.z0) b.z0 = z;
  if (z > b.z1) b.z1 = z;
}
export function unionInto(b: Box, o: Box) {
  if (o.x0 < b.x0) b.x0 = o.x0;
  if (o.x1 > b.x1) b.x1 = o.x1;
  if (o.y0 < b.y0) b.y0 = o.y0;
  if (o.y1 > b.y1) b.y1 = o.y1;
  if (o.z0 < b.z0) b.z0 = o.z0;
  if (o.z1 > b.z1) b.z1 = o.z1;
}
export const unionBox = (a: Box | null, b: Box | null): Box | null => (!a ? (b ? { ...b } : null) : !b ? { ...a } : { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), z0: Math.min(a.z0, b.z0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1), z1: Math.max(a.z1, b.z1) });
export const intersects = (a: Box, b: Box) => a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 && b.y0 <= a.y1 && a.z0 <= b.z1 && b.z0 <= a.z1;
export const expandBox = (b: Box, n: number): Box => ({ x0: b.x0 - n, y0: b.y0 - n, z0: b.z0 - n, x1: b.x1 + n, y1: b.y1 + n, z1: b.z1 + n });
export const boxVolume = (b: Box | null) => (b ? (b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1) * (b.z1 - b.z0 + 1) : 0);
export const sameBox = (a: Box | null, b: Box | null) => a === b || (!!a && !!b && a.x0 === b.x0 && a.x1 === b.x1 && a.y0 === b.y0 && a.y1 === b.y1 && a.z0 === b.z0 && a.z1 === b.z1);
/** 外框在某一軸的下界、上界。 */
export const lo = (b: Box, a: number) => (a === 0 ? b.x0 : a === 1 ? b.y0 : b.z0);
export const hi = (b: Box, a: number) => (a === 0 ? b.x1 : a === 1 ? b.y1 : b.z1);

/** 結構（沿用舊核心的 Comp：key 跨編輯延續；seed 改成核心座標的一格）。 */
export interface Comp {
  key: string;
  label: string;
  mat: number;
  count: number;
  bbox: Box;
  seed: Vec3;
}

/** 推拉一面／整塊平移：push 的 n 可以是負的（內縮）；translate 的 dir 是單位向量、n 是格數。換材質（material）在 W9。 */
export type PushOp = { kind: 'push' | 'translate'; keys: string[]; dir: Vec3; n: number } | { kind: 'material'; keys: string[]; m: number };

/** 被擋下來的原因（沒有固定、沒有邊界之後只剩這兩種）：self＝碰到自己；min＝縮到消失。at＝擋住的那一格。 */
export interface Block {
  why: 'self' | 'min';
  mat?: number;
  at?: Vec3;
  key?: string;
}

export const axisOf = (d: Vec3) => (d[0] ? 0 : d[1] ? 1 : 2);
