// 名牌對答案（plan v26 W3）：從頭重建一份分組，和目前增量維護的名牌比。
// 比的內容：片段數、分組一對一、每個結構的 mat、count、bbox（名字與清單順序不比：從頭重建的命名本來就不同）。
// 可讓出（每 8 ms 一次）；重建用的 Structures 唯讀共用 doc.st 的磚內名牌快取，不掛 pool.onFree。
import type { Doc } from '../doc';
import { Structures } from './graph';

export interface VerifyResult {
  ok: boolean;
  /** 不一致時：第一個不同的地方（結構的 key 等）；一致時空字串。 */
  detail: string;
}

/** 模組開關：瀏覽器（Worker）裡預設開；Node 的 check 與 bench 預設關（環境變數 VOXEL_STRUCT_VERIFY=1 打開）。 */
const env = (globalThis as { process?: { env?: Record<string, string | undefined>; versions?: { node?: string } } }).process;
export const STRUCT_VERIFY = {
  on: env?.versions?.node ? env.env?.VOXEL_STRUCT_VERIFY === '1' : true,
  /** 不一致時自動修正（原計畫 5.4）。 */
  repair: true,
  idleMs: Number(env?.env?.VOXEL_STRUCT_VERIFY_IDLE_MS ?? 2000),
};

export function* verifySteps(doc: Doc, yieldMs = 8): Generator<void, VerifyResult> {
  const fresh = Structures.view(doc.st);
  yield* fresh.buildSteps(doc.cur, yieldMs);
  const inc = doc.st;
  const bad = (detail: string): VerifyResult => ({ ok: false, detail });
  if (inc.owner.size !== fresh.owner.size) return bad(`片段數 增量 ${inc.owner.size} 重建 ${fresh.owner.size}`);
  let ty = performance.now();
  let n = 0;
  const map = new Map<number, number>();
  for (const [f, id] of inc.owner) {
    if ((++n & 4095) === 0 && performance.now() - ty > yieldMs) {
      yield;
      ty = performance.now();
    }
    const fid = fresh.owner.get(f);
    if (fid === undefined) return bad(`片段 ${f} 在重建裡沒有`);
    const m = map.get(id);
    if (m === undefined) map.set(id, fid);
    else if (m !== fid) return bad(`增量的結構 ${inc.byId.get(id)?.comp.key} 在重建裡分成兩個`);
  }
  if (new Set(map.values()).size !== map.size) {
    // 找出是哪兩個增量的結構在重建裡是同一個
    const back = new Map<number, number>();
    for (const [id, fid] of map) {
      const o = back.get(fid);
      if (o !== undefined) return bad(`增量的結構 ${inc.byId.get(o)?.comp.key} 和 ${inc.byId.get(id)?.comp.key} 在重建裡是同一個`);
      back.set(fid, id);
    }
  }
  if (map.size !== fresh.byId.size || map.size !== inc.byId.size || inc.order.length !== inc.byId.size) return bad(`結構數 增量 ${inc.byId.size}（清單 ${inc.order.length}）重建 ${fresh.byId.size}`);
  for (const [id, fid] of map) {
    const a = inc.byId.get(id)!.comp;
    const b = fresh.byId.get(fid)!.comp;
    if (a.mat !== b.mat || a.count !== b.count || JSON.stringify(a.bbox) !== JSON.stringify(b.bbox)) return bad(`${a.key}：增量 ${a.mat}/${a.count}/${JSON.stringify(a.bbox)} 重建 ${b.mat}/${b.count}/${JSON.stringify(b.bbox)}`);
  }
  return { ok: true, detail: '' };
}
