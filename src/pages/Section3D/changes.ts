// 「改了哪些」：目前和原始比，哪些結構不一樣、差在哪裡（狀態，不是一步一步的歷程；復原之後自然就少一行）。
import type { StructureChange } from '../../core/client';
import type { BBox, Comp } from './model';
import { type FaceName, nmText } from './stepWords';

export interface ChangeRow {
  mat: number;
  /** 這一行的結構（同材質、同一種改動的合成一行）；已消失的是原始的結構。 */
  comps: Comp[];
  /** 怎麼不一樣（「上面外推 2 格（1.0 nm）」「往右移 3 格」「由 SiN 換成 SiGe」…）。 */
  text: string;
  /** 和原始不同的體素數（現在屬於它的＋原本屬於它的）。 */
  voxels: number;
  gone: boolean;
}

/** 每一面往外多了幾格（負＝內縮）；上＝y 變小、前＝z 變大（和 stepWords 的 FACES 一致）。 */
const faceDeltas = (o: BBox, c: BBox): [FaceName, number][] => [
  ['上', o.y0 - c.y0],
  ['下', c.y1 - o.y1],
  ['左', o.x0 - c.x0],
  ['右', c.x1 - o.x1],
  ['前', c.z1 - o.z1],
  ['後', o.z0 - c.z0],
];

function describe(o: Comp | undefined, c: Comp, matName: (id: number) => string, nm: number): string {
  if (!o) return '新出現的結構';
  const parts: string[] = [];
  if (o.mat !== c.mat) parts.push(`由 ${matName(o.mat)} 換成 ${matName(c.mat)}`);
  const d = faceDeltas(o.bbox, c.bbox);
  const moved = o.count === c.count && d[0][1] === -d[1][1] && d[2][1] === -d[3][1] && d[4][1] === -d[5][1];
  for (const [f, n] of d) {
    if (!n) continue;
    if (moved) {
      if (n > 0) parts.push(`往${f}移 ${n} 格（${nmText(n, nm)}）`);
    } else parts.push(`${f}面${n > 0 ? '外推' : '內縮'} ${Math.abs(n)} 格（${nmText(n, nm)}）`);
  }
  if (!parts.length) {
    const dv = c.count - o.count;
    parts.push(dv ? `體積${dv > 0 ? '多' : '少'}了 ${Math.abs(dv).toLocaleString()} 體素` : '形狀有改動');
  }
  return parts.join('、');
}

/** 擁有者回來的「改了哪些」（每個結構：目前的、原始的、差幾格）組成一行一行的文字；同材質、同一種改動的合成一行。 */
export function changeRows(list: StructureChange[], matName: (id: number) => string, nmPerVoxel: number): ChangeRow[] {
  const rows = new Map<string, ChangeRow>();
  const add = (c: Comp, text: string, voxels: number, gone: boolean) => {
    const k = `${c.mat}|${gone ? 1 : 0}|${text}`;
    const r = rows.get(k);
    if (r) {
      r.comps.push(c);
      r.voxels += voxels;
    } else rows.set(k, { mat: c.mat, comps: [c], text, voxels, gone });
  };
  for (const ch of list) {
    if (ch.cur) add(ch.cur, describe(ch.orig ?? undefined, ch.cur, matName, nmPerVoxel), ch.voxels, false);
    else if (ch.orig) add(ch.orig, '已經消失', ch.voxels, true);
  }
  return [...rows.values()].sort((p, q) => p.mat - q.mat || Number(p.gone) - Number(q.gone));
}
