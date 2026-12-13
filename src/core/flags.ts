// 核心的開關集中在這裡（plan v27 R2 4.4）。環境變數只在這個檔案讀一次；測試掛鉤在 testHooks.ts。
// 瀏覽器裡沒有 process，所以先判斷有沒有，不能出錯。
const proc = (globalThis as { process?: { env?: Record<string, string | undefined>; versions?: { node?: string } } }).process;
const env = proc?.env ?? {};
const inNode = !!proc?.versions?.node;

export const flags = {
  /** 單選的外推／內縮／平移，一段可以是好幾格（plan v26 W4）。預設開；check edit 的「分段 開＝關」雙跑會切換。 */
  batch: true,
  /** 分段的斷言模式：每一段做完用逐格路徑重做比對（很慢）。預設關；check edit 的分段案例會打開。 */
  batchAssert: false,
  /**
   * 交易提交後，主圖層先用新磚表排網格（名牌還在背景算；plan v26 W2）。預設開；VOXEL_EARLY_MAIN=0 關掉；
   * check threads 的 EARLY_MAIN 開／關對照會切換。
   */
  earlyMain: env.VOXEL_EARLY_MAIN !== '0',
  /** 每個幫手同時最多交幾個工作（plan v26 W2）。預設 8；VOXEL_HELPER_DEPTH 改；Node 量測用。 */
  helperDepth: Number(env.VOXEL_HELPER_DEPTH ?? 8),
  /** 同一輪事件迴圈裡準備幫手輸入的時間上限（ms；0＝不限）。預設 8；VOXEL_PUMP_MS 改；R7 的量測對照用。 */
  pumpMs: Number(env.VOXEL_PUMP_MS ?? 8),
  /** 名牌自動對答案（plan v26 W3）：瀏覽器預設開、Node 預設關；VOXEL_STRUCT_VERIFY=1 在 Node 打開；check struct 會打開。 */
  structVerify: inNode ? env.VOXEL_STRUCT_VERIFY === '1' : true,
  /** 最後一個寫入完成後，連續閒置多久（ms）才開始對答案。預設 2000；VOXEL_STRUCT_VERIFY_IDLE_MS 改；check struct 設 50。 */
  structVerifyIdleMs: Number(env.VOXEL_STRUCT_VERIFY_IDLE_MS ?? 2000),
  /** 投票用成對的路徑（plan v26 W6）。預設開；check struct 的投票對照會關掉它走逐格的路徑。 */
  votePairs: true,
};
