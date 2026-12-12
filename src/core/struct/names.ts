// 結構的名稱（plan v24 §3.4）：初次命名照舊核心的 nameComponents；名稱延續搬自 volume.ts 的 nameByVotes（規則不變，以結構為單位）。
import type { Box, Comp } from '../types';

/** 初次命名：comps 已經照「掃描順序最前面的那一格」排好（key 由呼叫端給 c0、c1…）；名稱依（材質、x0、z0）編號。 */
export function initialNames(comps: Comp[], matName: (id: number) => string) {
  const order = comps.map((_, i) => i).sort((a, b) => comps[a].mat - comps[b].mat || comps[a].bbox.x0 - comps[b].bbox.x0 || comps[a].bbox.z0 - comps[b].bbox.z0);
  const perMat = new Map<number, number>();
  for (const i of order) {
    const c = comps[i];
    const n = (perMat.get(c.mat) ?? 0) + 1;
    perMat.set(c.mat, n);
    c.label = `${matName(c.mat)} ${n}`;
  }
}

const labelNumber = (label: string) => parseInt(label.split(' ').pop() ?? '0', 10) || 0;

export interface FreshComp {
  mat: number;
  count: number;
  bbox: Box;
}

/**
 * 舊結構 → 新結構的認領（舊核心 nameByVotes 的規則）：votes 依插入順序是 [新, 舊, 票數]。
 * 大的舊結構先認領；同材質或重疊過半才繼承 key 與名字；沒人認領的取新名（同材質最大編號 ＋1）。
 * 回傳每個新結構的 key 與 label。
 */
export function nameByVotes(prev: Comp[], fresh: FreshComp[], votes: [n: number, o: number, c: number][], matName: (id: number) => string, newKey: () => string): { key: string; label: string }[] {
  const owner = new Int32Array(fresh.length).fill(-1);
  const byOld = new Map<number, { n: number; c: number }[]>();
  for (const [n, o, c] of votes) {
    if (!byOld.has(o)) byOld.set(o, []);
    byOld.get(o)!.push({ n, c });
  }
  const taken = new Set<number>();
  const olds = [...byOld.entries()].sort((a, b) => prev[b[0]].count - prev[a[0]].count);
  for (const [o, list] of olds) {
    list.sort((a, b) => b.c - a.c);
    for (const { n, c } of list) {
      if (taken.has(n)) continue;
      if (fresh[n].mat === prev[o].mat || c * 2 > fresh[n].count) {
        owner[n] = o;
        taken.add(n);
        break;
      }
    }
  }
  const maxNum = new Map<number, number>();
  prev.forEach((c) => {
    const n = labelNumber(c.label);
    if (n > (maxNum.get(c.mat) ?? 0)) maxNum.set(c.mat, n);
  });
  return fresh.map((r, i) => {
    if (owner[i] >= 0) {
      const p = prev[owner[i]];
      return { key: p.key, label: p.mat === r.mat ? p.label : `${matName(r.mat)}${p.label.slice(matName(p.mat).length)}` };
    }
    const n = (maxNum.get(r.mat) ?? 0) + 1;
    maxNum.set(r.mat, n);
    return { key: newKey(), label: `${matName(r.mat)} ${n}` };
  });
}
