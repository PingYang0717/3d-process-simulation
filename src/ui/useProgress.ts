import { useSyncExternalStore } from 'react';
import { type ProgressState, progressSnapshot, subscribeProgress } from './progress';

/** 長請求的進度（apply／load／mesh）；沒有在跑的類型就沒有鍵。 */
export function useProgress(): Record<string, ProgressState> {
  return useSyncExternalStore(subscribeProgress, progressSnapshot, progressSnapshot);
}

const LOAD_PHASE: Record<string, string> = { decode: '解碼', build: '建磚', labels: '標記結構' };

/** 進度文字＋百分比（null＝沒有在跑）。 */
export function progressWords(p: Record<string, ProgressState>): { text: string; percent: number | null; phase: string } | null {
  const a = p.apply;
  const l = p.load;
  const m = p.mesh;
  if (a) return { text: a.total > 1 ? `計算這一步… 第 ${a.done}／${a.total} 格` : '計算這一步…', percent: a.total > 1 ? Math.round((a.done / a.total) * 100) : null, phase: 'compute' };
  if (l) return { text: `${LOAD_PHASE[l.phase] ?? l.phase} ${l.done}／${l.total}`, percent: l.total ? Math.round((l.done / l.total) * 100) : null, phase: 'load' };
  if (m) return { text: '更新 3D 網格…', percent: null, phase: 'chunks' };
  return null;
}
