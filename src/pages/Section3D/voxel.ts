// 整個頁面共用一個 VoxelClient（擁有者 Worker 只起一個）。網址可以強制模式：?shared=0｜1、?helpers=n。
import { VoxelClient } from '../../core/client';

let c: VoxelClient | null = null;
export function voxelClient(): VoxelClient {
  if (!c) {
    const q = new URLSearchParams(location.search);
    const shared = q.get('shared');
    c = VoxelClient.browser({
      shared: shared === null ? undefined : shared === '1',
      helpers: q.has('helpers') ? Number(q.get('helpers')) : undefined,
    });
    if (import.meta.env.DEV) (window as unknown as { __client?: VoxelClient }).__client = c;
  }
  return c;
}
