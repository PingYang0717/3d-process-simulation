// 測試掛鉤集中在這裡（plan v27 R2 4.4）。正常執行時都是停用的值；環境變數 VOXEL_FAIL_STRUCTS_AT 只在這裡讀。
const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};

export const testHooks = {
  /** 名牌更新跑到第幾個階段時丟例外（只丟一次；-1＝不丟）。預設 -1；VOXEL_FAIL_STRUCTS_AT 設定；check threads 用。 */
  failStructsAt: Number(env.VOXEL_FAIL_STRUCTS_AT ?? -1),
  /** 每次投票之後收到投票結果（成對與逐格路徑對照用）。預設 null；check struct 用。 */
  onVotes: null as ((votes: [number, number, number][]) => void) | null,
};
