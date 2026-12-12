// 長請求的進度（plan v24 W6）：VoxelClient 的 onProgress 放進來，畫面用 useProgress 讀。純模組、不碰 React。
export interface ProgressState {
  type: string;
  phase: string;
  done: number;
  total: number;
  at: number;
}

const current = new Map<string, ProgressState>();
const listeners = new Set<() => void>();
let snapshot: Record<string, ProgressState> = {};

const emit = () => {
  snapshot = Object.fromEntries(current);
  for (const l of listeners) l();
};

/** 某一類請求（apply／load／mesh）的最新進度；null＝結束。 */
export function setProgress(type: string, p: Omit<ProgressState, 'type' | 'at'> | null) {
  if (p) current.set(type, { type, at: Date.now(), ...p });
  else if (!current.delete(type)) return;
  emit();
}

export function subscribeProgress(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export const progressSnapshot = () => snapshot;
