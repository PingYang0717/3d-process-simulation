# Voxel 核心品質與維護性計畫 v27（給 agent）

2026 年 12 月 13 日

修訂紀錄：
- 第一版：審查後修訂，並寫入決定事項。
- 第二次審查（同日）：對照 01d73d9 實際試跑後更正 4 處、補強 6 處。更正的是第 3.1、4.6、7.2、7.4、9.2 節；補強的是守則 2 與第 1.2、2.2–2.4、3.2、4.1、5.3、7.2、8.4 節。

## 0. 摘要與守則

這一輪不加功能。目標有兩個：
- 讓核心好維護、好擴充。
- 修掉審查時找到的效能問題。

基準是 `simple-version` 的 01d73d9。運算結果與畫面行為都不能變。

審查的結論是：編輯與效能的架構已經完整，結果正確，分層清楚。問題集中在五個地方：
- 名牌更新是一個 602 行的函式，執行時間忽快忽慢。
- 沒有自動把關的流程。
- 有死碼，開關散在各處。
- 主工人、3D 畫面元件、規則檔都太大。
- 新增一種編輯操作沒有固定的接口。

| 編號 | 做什麼 | 主要檔案 | 目的 |
|---|---|---|---|
| R0 | 自動把關：一個指令跑完全部檢查、風格檢查、測試腳本納入型別檢查（自動測試流程尚未決定，見第 12 節） | `package.json`、設定檔 | 之後每一項重構都有保護 |
| R1 | 拆名牌更新的大函式 | `core/struct/update.ts` | 執行時間穩定在快的那一檔，之後也改得動 |
| R2 | 清理死碼、開關集中、去掉全域暫存區 | `core/edit/rows.ts`、`core/types.ts` 等 | 減少要維護的程式與隱性規則 |
| R3 | 規則檔拆檔、去重複、記錄格式具名 | `core/edit/` | 規則讀得懂、改得動 |
| R4 | 拆主工人 | `core/worker/owner.ts` | 一個類別只管一件事 |
| R5 | 編輯操作的統一接口、訊息的型別對應 | `core/edit/`、`core/worker/protocol.ts`、`core/client.ts` | 新增操作只加一個檔案；訊息寫錯時編譯器會擋 |
| R6 | 前端拆檔與測試 | `pages/Section3D/` | 3D 畫面與編輯邏輯可以分開理解與測試 |
| R7 | 兩個小的效能修正 | `core/doc.ts`、`core/worker/owner.ts`、`core/worker/pool.ts` | 換材質可以讓出；低核心數電腦的回應變快 |
| R8 | 一份描述現況的架構文件 | `docs/ARCHITECTURE.md` | 不必翻二十多份歷代計畫 |

### 守則

1. **結果不變。**
   - 每一項做完，`npm run verify` 都要通過（第 2.1 節），包括 `scripts/golden/` 的指紋。通過了才能進下一項。
   - 指紋不准重新產生。
2. **重構不能讓熱路徑變慢。**
   - 每一項做完都跑 `npm run bench -- step 3 --reps 5` 與 `npm run bench -- step 3 --demo 2 --reps 5`。每個操作的**規則時間**取 5 次的中位數，不得比改前慢超過 5%。
     - `bench step` 預設每個操作只跑 3 次，所以要加 `--reps 5`。
     - 用 `--tag` 給每一項不同的名稱，結果檔才不會互相蓋掉。
   - **名牌時間**在 R1 之前會在 45 和 430 ms 之間跳（第 1.2 節），5% 的門檻沒有意義。所以名牌時間從 R1 完成之後才比，而且改用 `bench stable` 的中位數比，門檻一樣是 5%。
   - 超過門檻時先重跑一次。兩次都超過，就要找出原因，不能放著。
3. **畫面行為不變。** R6 只搬程式，不改任何互動。唯一的例外寫在第 8.1 節。
4. **傳輸的訊息內容不變**，包括 id、type、version、payload 的實際內容，以及回覆的內容。
   - R5 只加型別。
   - 唯一允許的差異是第 7.2 節：換材質會開始送出進度訊息。
5. **一項一個 commit。**
   - R1、R3、R4、R6 可以各拆成幾個小 commit，但每個 commit 都要能通過檢查。
   - commit 訊息要附上檢查結果，以及量測的改前改後。
6. **只做這份計畫寫的事。** 搬程式時不順手改邏輯；發現問題就記下來回報。
7. **以程式為準。** 本文件對現有程式的描述若和 01d73d9 不一致，以程式為準，並在回報裡指出。

## 1. 現況依據

以下數字來自對 01d73d9 的審查。機器是 2 核雲端、Node 22，秒數只看比例。

### 1.1 結果與速度

- **結果相同：** 182 步獨立的隨機操作，在 7fd1b81（最早的磚塊核心）與 01d73d9 各跑一次。每一步的格子、結構清單、抽樣的結構 key 都相同。
- **檢查：** `npm run check` 只有一項不過：「進行中的查詢最慢 100 ms 以內」。在這台 2 核機器上是 130–158 ms，plan v25 時是 60 ms。其餘全部通過。
- **速度：** ×3 簡單範例，同步路徑，7fd1b81 → 01d73d9：
  - fin 平移 8：3,696 → 1,004 ms
  - fin 側面外推 3：1,136 → 628 ms
  - fin 平移 1 的規則：455 → 287 ms
- **其他：**
  - 復原、重做、全部還原都在 30 ms 以內。
  - Poly 換材質要 200–410 ms，中途不讓出，也不送進度。

### 1.2 名牌更新忽快忽慢

同一個操作（fin 外推 1）連做 14 次、每次做完復原，名牌階段 1 的時間（ms）：

| 版本 | 14 次的階段 1 時間 |
|---|---|
| 7fd1b81 | 79、97、329、258、93、51、253、90、49、228、87、173、93、49 |
| 01d73d9 | 129、425、417、412、49、164、420、427、46、148、284、45、49、50 |

- 快的時候 45–50 ms，慢的時候 140–430 ms。
- 原因不是垃圾回收：每次完整回收只有 10–36 ms。
- 用 `node --trace-opt --trace-deopt` 把事件和每次的時間排在一起看：
  - `updateStructures` 在 28 次執行裡被退回未最佳化的版本 10 次以上，理由多半是 wrong map。
  - 沒有發生退回的那幾次，正好就是 44–46 ms 的那幾次。
- 階段 1 的逐格迴圈裡：
  - `oloc`、`nloc` 各自可能是 `Uint8Array`、`Uint16Array` 或 null。
  - `od`、`nd` 可能是 `Uint8Array` 或 null。
  - 每一格有四個三元判斷。
  - 這個迴圈又包在一個 602 行、有十幾個內部函式的產生器裡。
- 實際使用時各種操作交錯，比重複同一個操作更容易落在慢的那一檔。

#### 第二次審查時的複查

機器是 4 核雲端、Node 22.23。操作同樣是 fin 外推 1 連做 14 次，換掉的磚先分群（和 `bench step` 相同），所以階段 1 只剩逐格比對。

- **現象重現。** 階段 1 快的時候 22–25 ms，慢的時候 158–190 ms，另有幾次落在 56–78 ms。
- **主因是函式太大。** `--trace-opt` 顯示 `updateStructures` 每次重新最佳化要 150–180 ms（同樣在這個檔案裡的 `labelBrick`、`joinFace` 只要 5–9 ms）。
  - 推論：函式被退回之後，在重新最佳化完成之前，逐格迴圈只能用未最佳化的版本跑。慢的那幾次的階段 1 時間，正好和重新最佳化的時間相當。
- **退回的理由很雜，不是只有 wrong map。** 這次看到的有：
  - Insufficient type feedback（generic named access、call）
  - wrong call target
  - wrong map
  - code dependencies
  - 其中同一個位置（bytecode offset 4487）在第 2–6 次連續被退回。
- **試驗：** 在暫存的複本裡，只把逐格迴圈原樣搬成一個獨立的小函式（三元判斷都留著，沒有依型別分版本）。
  - 兩輪各 14 次，階段 1 全部落在 30–38 ms，不再跳動，連第 1 次也是。
  - 但比改前最快的 22 ms 慢。
- **結論：** 熱迴圈一定要放在小函式裡，這是讓時間穩定的關鍵；依陣列型別分版本是第二步，用來把時間再壓回 22 ms 附近。第 3.2 節的做法順序依此調整。

### 1.3 程式的大小與結構

| 單元 | 現況 |
|---|---|
| `struct/update.ts` 的 `updateStructures` | 單一函式 602 行（整個檔案 653 行）。八個階段共用閉包變數；階段 1 沒有 `phase('1')` 標記，從函式開頭算到 `phase('2')` |
| `worker/owner.ts` 的 `Owner` | 941 行，約 40 個欄位。負責排程、載入、套用、預覽、網格排程、發布、名牌驗證、查詢、匯出 |
| `edit/rows.ts` | 989 行：座標工具、走排、已停用的排快取（約 169 行）、逐格規則、分段規則 |
| `pages/Section3D/views.tsx` 的 `View3D` | 整個檔案 1,428 行。元件約 1,180 行，其中一個 `useEffect` 約 530 行 |
| `pages/Section3D/editor.ts` 的 `useEditor` | 整個檔案 609 行，單一 hook 554 行 |
| `pages/Section3D/index.tsx` 的 `usePreviewDrag` | 手寫的狀態機，靠 ref 裡的可變欄位運作；卸載時沒有清掉計時器 |

#### 相依與型別檢查

- 目錄之間的相依是單向的。跨層的型別引用只有三處：
  - struct 從 `edit/engine` 引用 `Progress`。另外 `doc.ts` 也從那裡引用。
  - mesh（`faces.ts`、`slice.ts`）從 `edit/overlay` 引用 `Overlay`。
  - `edit/engine` 從 `struct/graph` 引用 `Structures`。
- `tsconfig.json` 開了 strict，include 是 `src`、`bench`、`vite.config.ts`，沒有 `scripts/`。`src/core/worker/node-*.ts` 被排除。
  - 所以測試腳本與 Node 入口都沒有型別檢查。
  - `scripts/run.mjs` 用 esbuild 打包，打包時不檢查型別。
- `npm run build` 是 `tsc -b && vite build`，裡面已經包含型別檢查。

#### 風格檢查與自動流程

- 程式裡有 11 處 `eslint-disable` 註解，但專案沒有安裝 ESLint，也沒有設定檔。
- 沒有 `.github/`。

#### 訊息協定

- 型別是 `Request { type: string; payload: unknown }`。
- `owner.ts` 用字串 switch 分派請求，再用 `as unknown as` 轉型，共有 4 處。
- 寫入類的集合 `WRITES` 是在 `protocol.ts:141` 手寫的。

#### 開關與測試掛鉤

模組層級的開關有六個：

| 開關 | 位置 |
|---|---|
| `ROW_CACHE` | `edit/rows.ts` |
| `BATCH` | `edit/rows.ts` |
| `EARLY_MAIN` | `worker/owner.ts` |
| `HELPER_DEPTH` | `worker/pool.ts` |
| `STRUCT_VERIFY`（含 `idleMs`） | `struct/verify.ts` |
| `voteConfig` | `struct/update.ts` |

另外還有：
- 測試掛鉤 `testHooks`，在 `owner.ts`。
- 五個環境變數，分在三個檔案裡讀：
  - `VOXEL_EARLY_MAIN`、`VOXEL_FAIL_STRUCTS_AT`：在 `owner.ts`
  - `VOXEL_HELPER_DEPTH`：在 `pool.ts`
  - `VOXEL_STRUCT_VERIFY`、`VOXEL_STRUCT_VERIFY_IDLE_MS`：在 `verify.ts`
- `STRUCT_VERIFY` 在瀏覽器預設開、在 Node 預設關。

#### rows.ts 的細節

- 變化點緩衝是模組全域的。產生器每次 yield 之前要 `keepBuf`，之後要 `useBuf`。
- `pushK` 把 `planRows` 與 `writeRows` 的迴圈各重寫了一次。
- 擴散的判斷記錄 `rec` 是每 4 個數字一筆的 `number[]`，寫入計畫 `plan` 是每 3 個一筆。讀取的地方用 `rec[j + 1]` 這類位移。

#### 沒人用或只剩測試在用的程式

- `core/types.ts` 有 8 個沒有任何地方使用的匯出：`boxOf`、`emptyBox`、`isEmptyBox`、`growBox`、`unionBox`、`intersects`、`expandBox`、`boxVolume`。
- 另外還有 7 個也沒有人用：`greedy.meshBytes`、`graph.fragBrick`、`graph.fragLocal`、`graph.structStats`、`table.uniformMat`、`table.emptyTable`、`table.brickData`。
- 2D 功能拿掉之後：
  - `client.changes`、`client.structAt` 在全專案都沒有呼叫，連檢查腳本也沒有。
  - `client.slice` 只剩 `check threads` 在用。
  - `mesh/slice.ts` 另外被 `check golden`（指紋）直接呼叫。

#### 量測腳本與文件

- `scripts/bench.ts` 的輸出檔名寫死了 `v26-` 開頭（第 376 行）。
- `docs/` 有 20 多份歷代計畫，程式註解用「plan v24 §3.6」這類編號指向它們；沒有一份描述現況的架構文件。

## 2. R0 自動把關

先做這一項。後面每一項都是搬動大量程式的重構，沒有自動檢查，就只能靠人記得去跑。

### 2.1 一個指令跑完全部

- `package.json` 加 `"verify": "npm run typecheck && npm run lint && vite build && npm run check"`。
  - 這裡直接用 `vite build`，因為 `npm run build` 會再跑一次 `tsc -b`，等於型別檢查跑兩次。
  - `build` 指令本身維持原樣，給人手動用。
- 之後每一項的驗收，都以 `npm run verify` 通過為準。

### 2.2 測試腳本納入型別檢查

- 新增 `tsconfig.scripts.json`：
  - include 是 `scripts/` 與 `src/core/worker/node-*.ts`。
  - types 加 `node`。
- `devDependencies` 加 `@types/node`。
- `typecheck` 改成兩份設定都跑：`tsc -b && tsc -p tsconfig.scripts.json`。
- `tsconfig.scripts.json` 要保留 DOM 的 lib 與 `vite/client` 的型別，因為測試腳本會帶進 `src/core/` 的檔案。試跑時 DOM 與 Node 的型別並存沒有衝突。
- 第一次跑出來的型別錯誤要修掉，不准用 `any` 或 `@ts-ignore` 蓋過。真的需要時用 `@ts-expect-error`，並寫原因。
  - 第二次審查時試跑，只有 4 個錯誤，都在 `scripts/checks/`：
    - `struct.ts:12`：引入了沒用到的 `matName`。
    - `threads.ts:115`：`CFGS.map(start)` 把陣列索引當成第二個參數 `env` 傳進去。
    - `threads.ts:403`、`404`：沒有先排除換材質，就讀 `PushOp` 的 `dir` 與 `n`。
- `tsconfig.json` 裡「專案沒有裝 @types/node」的註解跟著更新。

### 2.3 風格檢查

- 加 ESLint（flat config），用 typescript-eslint 的 recommended 與 eslint-plugin-react-hooks。
  - react-hooks 的規則只套用在 `src/pages/` 與 `src/ui/`。套用到 `src/core/` 會誤判：`rows.ts` 的 `useBuf` 名稱以 use 開頭，會被當成 React hook，報 24 個錯誤。
- `package.json` 加 `"lint": "eslint src scripts bench --max-warnings 0"`。警告也算失敗，才不會累積。
- **第一次跑的錯誤怎麼處理。** 第二次審查時試跑（兩組 recommended 規則套用到全部檔案），共 52 個錯誤、3 個警告：

  | 規則 | 數量 | 位置 | 處理 |
  |---|---|---|---|
  | `react-hooks/rules-of-hooks` | 24 | `core/edit/rows.ts` | 誤判。照上一條把規則限定在 `src/pages/` 與 `src/ui/` |
  | `@typescript-eslint/no-unused-expressions` | 15 | `core/demo.ts` 6、`core/struct/local.ts` 6、`core/history/diff.ts` 2、`scripts/checks/store.ts` 1 | 在設定裡關掉這條規則，並寫原因。它報的是逗號運算式這類寫法，其中包括 `labelBrick` 的熱迴圈；不為了過檢查改核心的寫法 |
  | 沒有作用的 `eslint-disable` 註解 | 5 | `views.tsx` 3、`editor.ts` 1、`index.tsx` 1 | 刪掉（就是下一條要逐一確認的那 11 處的一部分） |
  | `@typescript-eslint/no-unused-vars` | 4 | `scripts/checks/` | 刪掉沒用到的變數 |
  | `prefer-const` | 3 | `core/struct/update.ts` 2、`scripts/ref/unitFaces.ts` 1 | 把 `let` 改成 `const`，不改行為 |
  | `@typescript-eslint/no-this-alias` | 1 | `core/doc.ts` | 產生器裡需要 `const doc = this`。加單行的 `eslint-disable` 並寫原因 |
  | `react-hooks/exhaustive-deps`（警告） | 3 | `index.tsx` 2、`editor.ts` 1 | 不改依賴陣列（改了會改變行為，違反守則 3）。加單行的 `eslint-disable` 並寫原因 |

  - 實際設定和試跑不同時，數量會有出入。原則不變：在 `src/core/` 只做不改行為的修正；其餘用設定或單行註解處理，並寫原因。
- 現有的 11 處 `eslint-disable` 註解逐一確認：
  - 規則確實會報、也有理由的，就留著並補上原因。
  - 不會報的就刪掉。
- 這一輪不引入自動排版工具，避免整個專案的差異把重構淹沒。
- 再加兩條專案規則（用 `no-restricted-imports`）：
  - `src/core/` 不得 import `src/pages/` 或 `src/ui/`。
  - `src/core/store/` 不得 import struct、edit、mesh、worker。
- 第 1.3 節列的三處跨層型別引用，這一項先不擋；R2 修掉之後，在第 4.6 節補上規則。

### 2.4 計時類的檢查

- `check threads` 裡用牆上時間當門檻的斷言共有三處：
  - 第 306 行：驗證中的 pick 要在 100 ms 內回覆。
  - 第 468 行：進行中的查詢最慢 100 ms 以內（第 471 行的通過訊息用了同一個條件）。
  - 第 511 行：預覽取消要在 400 ms 內回覆。
- 第 306 與 511 行把時間和正確性寫在同一個判斷裡，要先拆成兩個判斷，時間的那一個才能單獨放寬。
- 時間的斷言改成兩種模式：
  - 預設只印出數字，並標記超過門檻的項目，不算失敗。
  - 環境變數 `CHECK_TIMING=strict` 時才算失敗。
- 內容正確性的斷言（讀到的是上一個版本、寫入不插隊）維持一定要過。
- 理由：這類門檻和機器核心數有關。在 2 核機器上不過，不代表程式錯，但會讓人習慣忽略紅字。

### 2.5 自動測試流程

> 尚未決定要不要做（第 12 節）。決定之前跳過這一節，第 2.6 節的驗收也不含它。

- 新增 `.github/workflows/verify.yml`：push 與 pull request 時，在 Node 22 上跑 `npm ci` 與 `npm run verify`。
- `npm run check` 全部跑完約 7 分鐘，可以接受。不要為了縮短時間刪檢查。
- `scripts/run.mjs` 用 `--max-old-space-size=8000` 執行，GitHub 私有 repo 的免費機器可能只有約 7 GB 記憶體。
  - 第一次跑如果記憶體不足，把錯誤訊息和是哪一個檢查回報給人。
  - 不要為了能跑而刪檢查或調低案例規模。
- 如果之後不用 GitHub Actions，這個檔案留著不影響，以 `npm run verify` 為準。

### 2.6 驗收

- `npm run verify` 通過。這一項對 `src/core/` 的修改只有第 2.3 節表格列的那幾處，演算法與熱迴圈的寫法都沒有動。
- 故意在 `scripts/checks/edit.ts` 寫一個型別錯誤，`npm run typecheck` 會失敗。確認後改回。
- 故意讓 `src/core/store/pool.ts` import `../edit/rows`，`npm run lint` 會失敗。確認後改回。

## 3. R1 拆名牌更新的大函式

把 `updateStructures` 拆成「一個短的主流程，加上每個階段一個函式」，並把逐格的熱迴圈抽成只收固定型別陣列的獨立函式。

目的有兩個：
- 執行時間穩定在快的那一檔（第 1.2 節）。
- 之後有人要改某一個階段時，不必讀完 602 行。

演算法、階段順序、每個階段的輸出都不變。

### 3.1 拆法

- 新資料夾 `src/core/struct/update/`。
  - 原本的 `update.ts` 只留主流程，並重新匯出對外的名稱（`updateStructures`、`updateStats`、`voteConfig`），外部的 import 不必改。
  - `voteConfig` 在 R2 會移進 `flags.ts`；這一項先原樣保留。
- `context.ts`：定義 `UpdateCtx`，把現在靠閉包共用的變數變成明確的欄位，例如 `st`、`before`、`after`、`changes`、`move`、`changed`、`brickInfo`、`lost`、`R`、`prevOrder`、`prevIndex`。
  - 每個階段函式只收 ctx。
  - 要新增的中間結果，寫回 ctx 的具名欄位。
- 每個階段一個檔案、一個產生器函式，檔名用內容命名：

  | 檔案 | 階段 |
  |---|---|
  | `pairs.ts` | 階段 1：函式開頭到 `phase('2')` |
  | `affected.ts` | 階段 2、3 |
  | `connect.ts` | 階段 4 |
  | `classes.ts` | 階段 5 |
  | `votes.ts` | 階段 6 |
  | `numbering.ts` | 階段 7 |
  | `patch.ts` | 階段 8 |

  實際分界以程式裡的 `phase('n')` 為準。
- 主流程不超過約 80 行：
  - 建立 ctx。
  - 依序 `yield*` 各階段。
  - 維持現在的讓出點與 `updateStats.phases` 計時。
  - 測試掛鉤 `failStructsAt` 數的是名牌更新**讓出了幾次**（`owner.ts` 的 `finishCommit`），不是階段名稱。`check threads` 把它設成 3：第 3 次讓出時丟例外。
    - R1 之後名牌更新變快，讓出的次數可能變少。做完要確認「中途出錯」那個案例仍然會丟出例外。
    - 讓出不到 3 次時，改測試用的操作或次數；不要為了湊次數去改核心的讓出點。
- 任何一個函式超過 120 行就再拆。

### 3.2 熱迴圈

這一節先做，而且在第 3.1 節的拆檔之前做，分成兩步、各自一個 commit。這樣每一步的效果都量得出來。

**第一步：原樣搬出去。**
- 階段 1 的逐格迴圈抽成獨立的一般函式：不是產生器，也不是閉包，參數只有數字與陣列。
- 迴圈的內容原樣搬，三元判斷先留著。
- 搬完就跑 `bench stable`。依第 1.2 節的試驗，預期階段 1 不再跳動，但比改前最快的那一檔慢一些。

**第二步：依量測決定要不要分版本。**
- 第一步的結果已經符合第 3.4 節的門檻，就不必再分。
- 不符合時，依輸入的種類分成各自的函式，迴圈裡不再出現「陣列可能是 null」的三元判斷：
  - **主要路徑，要最快：** 新舊都是一般磚，磚內名牌都是 `Uint8Array`。
  - **一邊是整塊同材質**（沒有資料陣列、也沒有磚內名牌）：每一邊各一個函式。
  - **兩邊都是整塊同材質：** 現在已經是直接填值，維持不變。
  - **任一邊的磚內名牌是 `Uint16Array`：** 一個通用函式，可以慢。
- 判斷種類時，「有沒有資料陣列」和「有沒有磚內名牌」要各自判斷，不要假設兩者一定同時成立。

**其他階段。**
- 階段 4 的貼面比對（`graph.ts` 的 `joinFace`，已經是獨立函式）與階段 6 的成對計數，照同樣的原則檢查一次：熱迴圈要在小函式裡，陣列型別盡量固定。
- `SlotLabels`、`Frag`、階段 1 的每磚資訊這幾種物件，各自只由一個建立函式產生，欄位順序固定。
  - 目前 `labelBrick`、`uniformLabels`、幫手回傳後的 `unpackLabels` 是各自用物件字面值建立的。
- 模組層級可換大小的緩衝（`pairCnt`、`pairFirst`、`tgtCnt`、`tgtFirst`）有兩種做法，任選一種：
  - 放進 ctx。
  - 改成固定上限、一次配置。

  不論哪一種，都不要在熱迴圈所在的函式裡重新指派。

### 3.3 量測工具

- `scripts/bench.ts` 輸出檔名的版本前綴改成參數，預設 `v27`，不再寫死 `v26-`。
- `scripts/bench.ts` 加子命令 `stable`：
  - **重複同一個操作：** 連做 14 次，每次做完復原。印出名牌各階段每一次的時間，以及去掉前 3 次之後的最小、中位數、最大。操作至少包含 fin 外推 1、fin 平移 1、Poly 外推 1。
  - **交錯序列：** Poly 外推 1、fin 外推 1、fin 平移 1、Poly 換材質，輪流各做 5 輪，同樣印出各階段每一次的時間。
- `run.mjs` 開頭的用法註解，以及 README 的量測一節，都加上 `stable`。
- README 再寫上怎麼看退回事件：用 `node --trace-deopt` 跑同一支腳本，過濾名牌相關的函式名稱。
- 改動之前，先在 01d73d9 上跑一次 `bench stable`，存成改前的基準。

### 3.4 驗收

- `npm run verify` 通過。`check struct` 的以下項目全部相同：
  - 「增量＝從頭建」。
  - 新舊投票路徑的對照。
  - 指紋的 structs 與 keys。
- `bench stable`（去掉前 3 次）：
  - fin 外推 1 與 fin 平移 1 的階段 1，最大值不超過最小值的 1.5 倍。
  - 中位數不高於改前量到的最小值的 1.3 倍。
    - 參考：第 1.2 節的試驗裡，改前最小值是 22 ms，門檻約 29 ms；只做第 3.2 節第一步是 30–38 ms，差一點。
  - 交錯序列裡，同一種操作的階段 1 也要符合 1.5 倍。
- `node --trace-deopt`：第 4 次重複之後，第 3.2 節主要路徑的熱迴圈函式不再出現退回事件。
  - 其他名牌相關函式的退回事件，列出來回報即可。
- 做不到時，不要用奇怪的寫法硬壓。回報 `--trace-deopt` 印出的理由與位置。

## 4. R2 清理：死碼、開關、全域暫存區

這一項只刪除與搬移，不改任何演算法。

### 4.1 移除排快取

- 刪掉 `rows.ts` 裡排快取的全部程式：
  - `ROW_CACHE`、`rowCacheStats`、`RowMap`、`RowCacheState`、`cacheState`
  - `newRowMap`、`logWrite`、`remember`、`commitRowMap`、`predict`
  - `walkRow`、`grow1Rows`、`shrink1Rows` 裡為它留的分支
  - `Overlay.rowCache` 欄位
- `walkRow` 刪完分支後如果只剩直接呼叫 `walk`，就一併拿掉。
- `grow1Rows` 的寫入計畫是每 5 個數字一筆（排、最外面的空格、變化點起點、筆數、走到的位置），最後一個只給排快取用。
  - 刪掉之後變成每 4 個一筆。
  - 讓出檢查原本是 `(p % 1280) === 1275`，要跟著改成 `(p % 1024) === 1020`。兩者都是每 256 排檢查一次，讓出點不變。
- `engine.ts:80` 的 `BATCH.on && !ROW_CACHE.on` 改成只看 `BATCH.on`，上面那行註解也刪掉。
- `check edit` 裡排快取的雙跑與斷言案例刪掉；`BATCH` 的雙跑保留。
- 理由：plan v25 做完後實測沒有變快，預設一直是關的；plan v26 的分段已經取代它的用途。要找回來時，git 歷史裡有。

### 4.2 只給測試用的對照實作搬出 src/

- `rows.ts` 的 `shiftSeg`（舊的逐格搬移，核心不呼叫）搬到 `scripts/ref/`，檢查腳本改從那裡 import。
- 其他只有測試在用的匯出（例如 `lastWalk`、`resetChangePoints`、`rowStats`、`batchStats`、`ownerStats`）留在原處，但在宣告上方加一行註解，標明「測試與量測用」。

### 4.3 沒有人用的程式

- 刪掉第 1.3 節列出的 15 個沒有任何地方使用的匯出。
- 刪掉 `client.changes`、`client.structAt`，以及 `owner.ts` 裡對應的 `changes`、`structAt` 請求處理，還有只被它們用到的函式與型別。
- 刪之前用全專案搜尋再確認一次，範圍包括 `scripts/` 與 `bench/`。
- `mesh/slice.ts` 與 `client.slice` 這一輪保留，在宣告上方標明「畫面未使用；check threads 與指紋在用」（見第 12 節）。

### 4.4 開關集中

- 新檔 `src/core/flags.ts`，匯出一個物件，欄位對應現有的開關：

  | 欄位 | 原本的開關 |
  |---|---|
  | `batch`、`batchAssert` | `BATCH` |
  | `earlyMain` | `EARLY_MAIN` |
  | `helperDepth` | `HELPER_DEPTH` |
  | `structVerify`、`structVerifyIdleMs` | `STRUCT_VERIFY` |
  | `votePairs` | `voteConfig.pairs` |

- 每個欄位上方一行註解：做什麼、預設值、哪個檢查會切換它。
- 環境變數只在 `flags.ts` 讀一次：`VOXEL_EARLY_MAIN`、`VOXEL_HELPER_DEPTH`、`VOXEL_STRUCT_VERIFY`、`VOXEL_STRUCT_VERIFY_IDLE_MS`。
  - `structVerify` 在瀏覽器預設開、在 Node 預設關，這個差別要照原樣保留。
  - 讀法照 `verify.ts` 現在的寫法：先判斷有沒有 `process`，瀏覽器裡不能出錯。
- 測試掛鉤集中到 `src/core/testHooks.ts`：
  - 包括 `testHooks.failStructsAt` 與 `voteConfig.onVotes`。
  - 環境變數 `VOXEL_FAIL_STRUCTS_AT` 只在這裡讀。
- 原本的 `BATCH`、`EARLY_MAIN`、`HELPER_DEPTH`、`STRUCT_VERIFY`、`voteConfig` 匯出刪掉。使用處改讀 flags，檢查腳本也跟著改。

### 4.5 變化點緩衝不再是全域的

- **現況：** `rows.ts` 有一個模組層級的「目前的緩衝」，`walk` 把變化點寫進去。產生器每次 yield 之前要 `keepBuf`，之後要 `useBuf`；漏一次就會把別人的變化點寫壞。
- **改成：**
  - 緩衝是一個明確的物件，例如 `CpArena`，裡面有 `Int32Array` 與筆數。它由 `pushCuts` 建立，放在 `Rows` 上。
  - `walk` 與寫入函式用參數收它。
  - 拿掉 `useBuf`、`keepBuf`，以及 `walkAir`、`walkCp0`、`walkCpN` 這三個模組層級的回傳用變數。
  - `walk` 改成把結果寫進呼叫端傳入的小物件，或直接回傳。
- 緩衝池（重複使用已配置的陣列）可以保留，但取用與歸還只發生在 `pushCuts` 與 `releaseRows`。
- 這一段在熱路徑上，守則 2 的 5% 上限特別要量。

### 4.6 跨層的型別引用

- `Progress` 型別從 `edit/engine.ts` 搬到 `core/types.ts`。`struct/update` 與 `doc.ts` 改從那裡引用。
- `Overlay` 給 mesh 用的只是一個讀格子的介面：
  - 在 `core/types.ts`（或 `store/`）定義一個小介面，只放 mesh 實際用到的成員。目前只有三個：`pool`、`base`、`data`（`faces.ts` 的 `overlayBox` 與 `candidateTiles`）。
  - `mesh/faces.ts`、`mesh/slice.ts` 改引用這個介面，不再 import `edit/overlay`。
- 修完後，在 ESLint 補上兩條規則：
  - `src/core/struct/` 不得 import `edit/`。
  - `src/core/mesh/` 不得 import `edit/`。

### 4.7 驗收

- `npm run verify` 通過。
- `rows.ts` 少掉約 170 行以上。
- 全專案搜尋 `ROW_CACHE`、`useBuf`、`keepBuf`、`walkAir`、`structAt`，都沒有結果。
- `src/core/` 裡讀環境變數的地方只剩 `flags.ts` 與 `testHooks.ts`。
- 守則 2 的量測通過。

## 5. R3 規則檔整理

R2 之後，`rows.ts` 約剩 800 行，仍然混著四種東西。這一項把它拆成幾個各管一件事的檔案、去掉重複，並讓記錄格式看得懂。

規則本身一個字都不改。

### 5.1 拆檔

| 新檔（`src/core/edit/`） | 內容 |
|---|---|
| `axis.ts` | 沿軸讀寫的小工具：`rowKey`、`rowU`、`rowW`、`getA`、`setA`、`tagA`、`setTagA`、`posA`、`lidx`、`lstride`、`brickRef` |
| `walk.ts` | `walk` 與變化點緩衝（R2 的 `CpArena`）、`writeShift` |
| `cuts.ts` | `structCuts`、`edges`、`pushCuts`（含擴散與判斷記錄）、`Rows`、`releaseRows` |
| `unit.ts` | 逐格規則：`grow1`、`shrink1` 與它們的 `…Rows`、`GONE` |
| `batch.ts` | 分段規則：`segmentLen`、`writeRowK`、`planRows`、`writeRows`、`pushK`、`translateK` |

- `rows.ts` 刪掉。過渡期間可以只留一行行的重新匯出給檢查腳本用，但這些重新匯出要在這一項結束前移除。
- 相依方向：`axis` ← `walk` ← `cuts` ← `unit`、`batch`。`unit` 與 `batch` 互不引用。

### 5.2 去重複

- `pushK` 裡有兩段迴圈和別的函式重複：
  - 「走旁邊的排、確認每一排都走到邊緣」，和 `planRows` 相同。
  - 「照計畫寫入」，和 `writeRows` 相同。

  `pushK` 改成呼叫 `planRows`、`segmentLen`、`writeRows`。
- `unitStep` 與 `runOp` 裡各算一次的 a、s（軸與方向），抽成一個小函式。

### 5.3 記錄格式具名

- 擴散的判斷記錄（現在的 `rec: number[]`，每 4 個一筆）改成一個小類別，例如 `VisitLog`：
  - 底層用 `Int32Array`，不夠時加倍。
  - 提供 `push(r, nr, L, ok)`、`count`，以及 `r(i)`、`nr(i)`、`L(i)`、`ok(i)`。
  - 讀取的地方不再出現 `rec[j + 1]` 這種位移。
- 分段規則的寫入計畫（`planRows`、`writeRows` 的 `plan: number[]`，每 3 個一筆）同樣處理，例如 `RowPlan`：提供 `push(row, cp0, n)`、`row(i)`、`cp0(i)`、`n(i)`。
- 逐格規則 `grow1Rows` 的寫入計畫（R2 之後每 4 個一筆，見第 4.1 節）也同樣處理：多一個欄位 `air`（最外面的空格），可以和 `RowPlan` 共用同一個類別，或另外一個。
- 讓出檢查原本是 `(p % 768) === 765` 這類寫法，改成以筆數為單位的 `(i & 255) === 255`。
- 存取函式要夠簡單，讓引擎能內嵌；守則 2 的量測要過。

### 5.4 驗收

- `npm run verify` 通過，特別是 `check edit` 的 BATCH 雙跑、斷言模式，以及指紋。
- `bench segments`：預測的段長和實際相比，切早 0、切晚 0，和 `bench/results/v26-final.md` 相同。
- `src/core/edit/` 裡沒有超過 350 行的檔案。
- 守則 2 的量測通過。

## 6. R4 拆主工人

`Owner` 現在同時管七件事。拆完之後，`Owner` 只負責把請求交給對的部分，每個部分自己擁有自己的狀態。

對外行為、訊息順序、讓出點都不變。

### 6.1 拆法

| 新檔（`src/core/worker/`） | 負責什麼 | 帶走的狀態（現在 `Owner` 的欄位） |
|---|---|---|
| `queue.ts` | 收訊息、寫入排隊、唯讀查詢插隊、取消、讓出點 | `writes`、`busy`、`current`、`cancelled`、`deferred` |
| `meshes.ts` | 網格的排程與送出：哪些網格塊要做、準備輸入、送出與移除、提早畫主圖層 | `planner`、`want`、`present`、`outbox`、`needFinal`、`meshSeq`、`flushQueued`、`early`、`lingering`、`selChunkKeys`、`selChunkVer` |
| `publish.ts` | state、structs、summary 事件與顯示視窗 | `published`、`viewBox`、`voxelsReady`、`structsReady`、`summarySeq` |
| `verifier.ts` | 閒置時名牌對答案與修正 | `idleTimer`、`verifiedVersion`、`verifying`、`lastOp` |
| `preview.ts` | 預覽工作階段的開始、算到第 n 格、結束 | `session`、`previewSeq`、`pvOp` |
| `owner.ts` | 建立上面各部分；把請求對應到處理函式；載入、套用、復原等寫入流程 | `doc`、`pool`、`names`、`dims`、`view`、`selIds`、`file` |

- 各部分之間靠建構時傳入的小介面溝通，不互相拿對方的私有欄位。
  - 例如 `meshes.ts` 需要「目前要讀哪一張磚表」和「目前的顯示設定」，就在建構時收兩個取值函式。
- `write` 與 `query` 裡的字串 switch，在 R5 才改成處理函式對照表；這一項先原樣搬。
- 載入（現在的 `load`，89 行）抽成 `load.ts` 裡的一個函式。
- R7 第 9.2 節的時間上限加在 `pool.ts` 的 `WorkerPool.pump()`，不在 `owner.ts`，所以這一項不會搬到它。

### 6.2 做法上的限制

- 一次抽一個部分。每抽完一個，就跑 `check threads` 與指紋，各自一個 commit。
  - 建議順序：verifier、publish、preview、meshes、queue。
- 搬的時候，方法內容原樣貼過去，只改 `this.` 的對象；不順手改名，也不調整順序。
- 以下不變量維持成立，對應的註解也跟著程式搬到新檔：
  - plan v25 工作包 5 的六條讓出不變量。
  - plan v26 第 4.3 節的四條不變量。

### 6.3 驗收

- `npm run verify` 通過。`check threads` 的以下案例全部相同：四種工人組合、取消、插隊查詢、提早畫主圖層、名牌對答案。
- `owner.ts` 在 350 行以下，`Owner` 的欄位在 12 個以下；新檔各自在 300 行以下。
- `bench drag` 與 `bench commit` 的數字，不比改前慢超過 5%。

## 7. R5 編輯操作的統一接口與訊息型別

現在要加一種編輯操作，得到很多地方各改一點：`engine.ts` 的兩處分支、`session.ts`、`owner.ts`、`protocol.ts`、`client.ts`、`editor.ts`。而且訊息的內容型別是兩端各自假設的。

這一項把兩件事都改成「在一個地方宣告，其他地方由型別帶出來」。執行結果與傳輸內容不變；唯一的例外是第 7.2 節換材質的進度訊息。

### 7.1 訊息的型別對應

- `protocol.ts` 加一個型別對照表，每種請求一行：`名稱 → { req, res, kind: 'write' | 'read' }`。
  - 現有的請求全部列入，以程式為準。R2 之後大約是：
    - 寫入類：`load`、`apply`、`undo`、`redo`、`reset`、`material`、`rename`、`previewStart`、`previewTo`、`previewCancel`
    - 讀取類：`setView`、`pick`、`slice`、`handles`、`probe`、`inspect`、`export`、`metrics`、`dump`、`idle`
- `Request` 改成以名稱為參數的泛型。
- `VoxelClient.call` 的簽章改成 `call<K>(type: K, payload: Api[K]['req']): Promise<Api[K]['res']>`。
- 擁有者端用一個處理函式對照表，取代 `write` 與 `query` 的 switch。它的型別是「每個名稱都要有一個收 req、回 res 的函式」，少寫一個或型別不符，編譯就不過。
- `WRITES` 集合改成從對照表的 `kind` 產生，不再手寫。
- `owner.ts` 裡 `as unknown as LoadRequest` 這類轉型全部消失。
- 傳輸的物件形狀不變（`{ id, type, version, payload }`），所以舊的錄製資料與量測頁不受影響。

### 7.2 編輯操作的接口

- 新檔 `src/core/edit/ops.ts`，定義一種操作要提供的東西：

  | 成員 | 必要嗎 | 說明 |
  |---|---|---|
  | `steps(op)` | 必要 | 這個操作要做幾格 |
  | `unit(ov, tag, op)` | 必要 | 做一格（產生器），回傳被擋住的原因或 null |
  | `segment?(ov, tag, op, kMax)` | 可選 | 一次做好幾格，回傳做了幾格；0 代表這一格要逐格做 |
  | `moveHint?(op, done)` | 可選 | 給名牌更新的位移提示（現在只有平移有） |
  | `signed?` | 可選 | 格數的正負有沒有意義。外推與內縮有（負的是內縮）；平移沒有。`session.ts` 第 65 行現在用 `kind === 'push'` 判斷這件事 |
  | `checkSegment?(…)` | 可選 | 斷言模式下，逐格重做時每一格要另外比對什麼。外推與內縮要比「排與 F 和第一格相同」；平移不比，只比最後的結果 |

- `MoveOp` 型別從 `engine.ts` 搬到 `ops.ts`。
  - `kind` 改成登記時用的名稱（字串），不再是寫死的 `'push' | 'translate'`。否則第 7.3 節的練習操作沒辦法只加一個檔案。
  - `engine.ts` 重新匯出 `MoveOp`，外部的 import 不必改。
- `engine.ts` 的 `assertSegment` 現在也依 `op.kind` 分支。改成呼叫上表的 `checkSegment`；沒有提供時只比最後的結果。
- 現有的兩種移動操作，各寫成一個實作並登記：
  - `push`：外推與內縮。
  - `translate`：平移。

  內容就是現在 `unitStep` 與 `runOp` 裡按 `op.kind` 分支的那幾行，呼叫的仍是 `grow1`、`shrink1`、`pushK`、`translateK`。
- `runOp` 與 `unitStep` 改成只認接口：先取得操作的實作，其餘流程不變，包括：
  - 每段之前建檢查點。
  - 多選時逐格做。
  - 被擋住就退回。
  - 讓出。

  `engine.ts` 裡不再出現 `op.kind === 'translate'`。
- **換材質也納入接口。**
  - 現況：`Doc.material` 是一段獨立的同步程式，直接寫進交易，不經過暫存層。
  - 換材質現在有兩個入口，兩個都要改成走同一條路：
    - `material` 請求（`client.material` 用的）。
    - `apply` 請求裡 `op.kind === 'material'` 的分支。
  - 實測（第二次審查，4 核，×3 的 Poly 換材質，換 1,176 塊磚）：合計 200–360 ms，其中名牌 90–220 ms，找格子、寫入與交易 114–143 ms。
    - 名牌那一段本來就能讓出：`owner.ts` 的 `finishCommit` 收的就是進行中的提交。
    - 所以只處理名牌不夠，寫入那一段也要能讓出，才到得了 50 ms 的門檻。
  - 改成：一種只有一格的操作，走和推拉相同的「規則 → 提交 → 名牌」流程，所以自然可以讓出（R7 第 9.1 節就在這裡完成）。
  - 寫入的格子、歷史裡的紀錄、回覆內容，都要和現在相同。
    - 風險：改走暫存層之後，「換掉的磚」的先後順序可能和現在不同，進而影響名牌更新處理的順序與新結構的編號。指紋會抓到這種差異。
    - **退路：** 指紋對不上、又無法在不改核心其他部分的前提下修正時，換材質不納入接口。改成保留現在的寫入方式，只把「逐磚找格子並寫入」的迴圈做成可以讓出的產生器，再接上 `finishCommit`。這種做法也要通過第 7.4 節換材質的驗收。採用退路時要回報。
  - 換材質因此會開始送出進度訊息，這是守則 4 唯一允許的傳輸差異。
  - `client.material` 要能收 `onProgress`（可以不傳）；畫面要能正確顯示換材質時的進度或忙碌狀態，不能出錯。
- 預覽工作階段（`session.ts`）與擁有者不再關心操作種類，只把 op 交給引擎。

### 7.3 用一個練習驗證接口夠不夠用

- 在 `scripts/checks/` 裡（不進 `src/`）寫一個只給測試用的操作，例如「把選到的結構沿某個軸削掉最外面一層，不動其他材質」。
- 登記之後，它要能經由 `Doc.apply` 執行、復原、重做，而且名牌和從頭重建一致。
- 做這個練習時只能新增那一個檔案。如果發現還得改 `engine.ts`、`doc.ts` 或 `owner.ts`，代表接口不夠，要回頭補接口。

### 7.4 驗收

- `npm run verify` 通過；指紋、BATCH 雙跑、預覽案例全部相同。
- `src/core/worker/owner.ts` 裡搜尋 `as unknown as`，沒有結果。
- `engine.ts`、`session.ts`、`owner.ts` 裡搜尋 `'translate'` 與 `kind ===`，沒有結果。
  - 現在這三個檔案裡的型別宣告（`MoveOp`、預覽的參數型別）也有 `'translate'`，要改成引用 `ops.ts` 的型別。
  - 換材質採用第 7.2 節的退路時，`owner.ts` 裡判斷換材質的那一處可以留著，並在回報裡指出。
- 故意把 `client.ts` 裡某個呼叫的 payload 欄位名寫錯，`npm run typecheck` 會失敗。確認後改回。
- 第 7.3 節的練習操作，只新增一個檔案就能跑。
- 換材質：
  - `bench yield` 加上 Poly 換材質，相鄰兩次讓出的最長間隔在 50 ms 以下。
  - 結果的指紋相同。

## 8. R6 前端：拆檔與測試

前端的三段邏輯，3D 畫面、編輯流程、拖曳預覽，各自擠在一個很大的函式裡，而且完全沒有測試。這一項只搬程式並補測試，畫面行為不變。

### 8.1 拖曳預覽的狀態機（先做，最有價值）

- `index.tsx` 的 `usePreviewDrag` 是一個手寫的狀態機，靠一個 ref 裡的可變欄位運作，例如 `sig`、`kind`、`dir`、`n`、`inflight`、`flyN`、`pending`、`exactN`、`timer`。
- 把它抽成不依賴 React 的類別 `PreviewDrag`，放在新檔 `pages/Section3D/previewDrag.ts`。
  - 建構時傳入它需要的外部能力：`preview.start`、`preview.to`、`preview.abortTo`、`preview.cancel`、提交、設定示意、計時器。
  - `usePreviewDrag` 只剩兩件事：建立它，以及在卸載時清掉計時器。
- 現在元件卸載時，沒有清掉 `PREVIEW_PAUSE_MS` 的計時器，這次補上。這是這一項唯一允許的行為修正。
- 新增 `scripts/checks/ui.ts`，納入 `npm run check`。用假的 client 與假的時鐘測 `PreviewDrag`，至少涵蓋：
  1. 連續改變格數時不送 `to`；停 250 ms 才送一次。
  2. 正在算的時候格數又變：呼叫 `abortTo`，之後只送最新的格數。
  3. 拖回剛算過的格數：不重送。
  4. 放開時，最後的格數還沒算：先 `to` 再提交；已經算過：直接提交。
  5. 換方向或換結構：重開工作階段。
  6. 被擋住：示意縮回做得到的格數。
  7. Esc 與卸載：計時器清掉，並呼叫 `cancel`。

### 8.2 3D 畫面元件

`views.tsx` 的 `View3D` 約 1,180 行。程式裡已經用註解分好段落，照段落抽成檔案，放在 `pages/Section3D/view3d/`：

| 新檔 | 內容（對應現在的段落註解） |
|---|---|
| `scene.ts` | 場景、繪圖器、鏡頭、控制器、燈光、自動降畫質、繪製迴圈 |
| `chunkLayers.ts` | 三個圖層與邊線：收 meshes 事件、建立與移除網格、預覽蓋住主圖層的規則 |
| `picking.ts` | 同步拾取：滾輪、旋轉中心、雙擊、遮擋判斷 |
| `ghost.ts` | 拖曳示意：平移、外推的複本、內縮的裁切平面 |
| `arrows.ts` | 六支箭頭的建立、定位、命中判斷 |
| `selectionBox.ts` | 選取外框與滑過外框 |
| `View3D.tsx` | 組合上面各塊，處理指標事件 |

- 每一塊是一般的類別或函式，不是 hook。
  - 建立時收場景與需要的參數。
  - 提供 `update(...)` 與 `dispose()`。
  - `View3D` 用少數幾個 `useEffect` 呼叫它們。
- 抽的時候程式原樣搬，不改材質參數、繪製順序、事件處理的先後。
- 選取描邊在 R4 之前已經由「描邊修正」改好（第 11 節）；R6 照當時的程式原樣搬到 `chunkLayers.ts`，不再修改。
- `window.__renderer`、`__ghost`、`__handles` 這些除錯用的全域掛鉤，集中到一個 `debug.ts`，只在開發模式掛上。
  - 開始搬之前先確認：量測頁或檢查腳本有沒有在正式版裡用到它們。有用到的，維持正式版也掛上，並回報。

### 8.3 編輯邏輯

`editor.ts` 的 `useEditor` 有 554 行，同樣照現有段落拆成幾個 hook，`useEditor` 只負責組合：

| hook | 負責什麼 |
|---|---|
| `useCommitQueue` | 一步的排隊、取消、預覽提交、復原、重做、全部還原 |
| `useSelection` | 選取、同材質全選、隱藏 |
| `useHandleAnchors` | 查詢箭頭位置 |
| `useModelIO` | 載入、範例、匯出、材質改名與顏色 |
| `useVanishAsk` | 試算內縮會不會讓結構消失，並詢問使用者 |

- 鍵盤快速鍵留在 `useEditor`，或另外抽成一個小 hook。
- `useEditor` 回傳的物件（`Editor` 型別）欄位與語意不變，`index.tsx` 與各元件不必改。

### 8.4 驗收

- `npm run verify` 通過，包括新的 `check ui`。
- `views.tsx` 刪除，或只剩重新匯出。
- `pages/Section3D/` 裡沒有超過 400 行的檔案，也沒有超過 150 行的函式。
  - 例外有兩個，這一輪不拆，維持原樣：`index.tsx` 的頁面元件 `Section3DPage`（331 行）與 `UploadPanel.tsx` 的 `UploadPanel`（216 行）。它們大部分是畫面的排版，拆它們會擴大這一項的範圍。
  - `index.tsx` 抽走 `usePreviewDrag` 之後約 420 行，可以略超過 400 行，照實回報。
  - `View3D.tsx` 的指標事件處理如果超過 150 行，就另外抽成 `view3d/pointer.ts`。
- 交給人的手動確認清單（寫進 commit 訊息）：
  - 載入範例與上傳檔案
  - 點選、多選、連點選到後面的結構
  - 拖箭頭外推、內縮、平移：示意、停下來的精確結果、放開
  - Esc 取消
  - 右鍵換材質
  - 復原、重做、全部還原
  - 隱藏材質、看原始
  - 匯出
  - 視窗縮放與旋轉
- 量測頁 `/bench/` 跑一次，數字和改前同一個等級。

## 9. R7 兩個小的效能修正

### 9.1 換材質可以讓出

已經併入 R5 的第 7.2 節：換材質改成一種操作，走同一條可讓出的流程。

這裡只列現況：×3 的 Poly 換材質要 200–410 ms，這段時間擁有者不回應查詢。時間的組成見第 7.2 節的實測。

### 9.2 計算途中的查詢延遲

#### 原因

- plan v26 為了讓主圖層提早送達，讓每個幫手一次最多先領 8 個工作（`HELPER_DEPTH`，在 `pool.ts:86`；派工時在 `pool.ts:122` 檢查）。
- 副作用是擁有者會一口氣準備很多個網格塊的輸入，這段時間查詢進不來。
  - 連續準備輸入的迴圈是 `pool.ts` 的 `WorkerPool.pump()`：只要還有幫手沒領滿，就一直呼叫下一個工作的 `prep()`。
  - `owner.ts` 的 `scheduleChunks` 只是把每個網格塊各排一個工作，準備輸入的函式是它傳進去的。

在 2 核機器上，量 `check threads` 的「fin 平移 1 進行中每 20 ms 送一次 pick 與 slice」：

| 設定 | 查詢最慢的回覆時間 |
|---|---|
| 預設（每個幫手先領 8 個） | 130–158 ms |
| `VOXEL_HELPER_DEPTH=2` | 43 ms |
| `VOXEL_HELPER_DEPTH=1` | 28 ms |
| `VOXEL_EARLY_MAIN=0`（不提早畫） | 33 ms |

#### 做法

1. **先治本：** 在 `pool.ts` 的 `WorkerPool.pump()` 加時間上限。
   - 同一輪事件迴圈裡，`prep()` 累計超過 8 ms 就停，剩下的工作排到下一輪再派。
   - `pump()` 會從兩個地方被呼叫（排入新工作時、幫手回覆時），累計時間要跨這些呼叫一起算，到下一輪才歸零。
   - 先領的數量上限維持不變。
   - 這個上限對所有種類的工作都有效，不只網格。
   - 同一條執行緒的 `InlinePool` 本來就是一次做一個、每個之間讓出，不必改。
2. **再量：** 在幫手數 1、2、4，先領數量 1、2、4、8 的各種組合下，跑 `bench commit` 與 `check threads`，記錄「主圖層送齊的時間」與「查詢最慢的回覆時間」。
3. **定預設：**
   - 選同時符合兩個條件的最小先領數量：查詢最慢 50 ms 以下，而且主圖層送齊的時間不比最快的組合慢超過 10%。
   - 先領數量可以依幫手數決定。
   - 兩個條件無法同時滿足時，把表格交給人決定，預設先取查詢延遲較低的那個。

### 9.3 驗收

- 在 2 核的機器上（或把幫手數設成 1），`CHECK_TIMING=strict npm run check -- threads` 通過，查詢最慢的回覆時間在 50 ms 以下。
- `bench commit`：fin 平移 1 與複雜範例外推 8 的「主圖層送齊」時間，不比改前慢超過 10%。
- 指紋全部通過。

## 10. R8 一份描述現況的架構文件

新增 `docs/ARCHITECTURE.md`，描述「現在的程式怎麼運作」，讓接手的人不必從二十多份歷代計畫拼湊。

這一項最後做，因為前面幾項會改檔案位置。

### 10.1 內容

1. **一張圖：**
   - 畫面、`VoxelClient`、擁有者、幫手之間的訊息方向。
   - 擁有者內部的分層（store、history、struct、edit、mesh、worker），以及允許的相依方向。這部分要和 ESLint 規則一致。
2. **一步編輯的完整流程**，每一步指出對應的檔案：
   拖曳示意 → 手停預覽 → 放開提交 → 規則（逐格與分段）→ 交易 → 提早畫主圖層 → 名牌 → 歷史 → 發布 → 閒置時對答案。
3. **不變量清單**，以及各自由哪個檢查保護：
   - 讓出期間讀到的是上一版。
   - 寫入不插隊。
   - 提早畫的網格等於事後重建。
   - 分段結果等於逐格。
   - 增量名牌等於從頭重建。
4. **編輯規則的白話說明：**
   - 外推、內縮、平移各做什麼。
   - 跟著動的排怎麼決定。
   - 一段怎麼預測。
5. **怎麼擴充：**
   - 怎麼加一種編輯操作：指向 R5 的接口與練習操作。
   - 怎麼加一種請求：指向 R5 的訊息對照表。
6. **開關與測試掛鉤：** `flags.ts` 的開關表，以及 `testHooks.ts`。
7. **怎麼驗證與量測：**
   - `npm run verify`。
   - 各個 check 與 bench 子命令分別保護什麼。
   - `CHECK_TIMING` 的意思。
   - 指紋的規則：只能新增，不能重產。
8. **已知的限制：**
   - 規則會把整排推到內容的邊緣。
   - 一格只能有一種材質。
   - 目標筆電尚未量測。

### 10.2 註解與舊文件

- 程式註解裡的「plan vNN §x.y」保留，當作來源。
  - 但只靠編號才看得懂的註解，要補成一句自己讀得懂的話。
  - 只處理這一輪搬動過的檔案。
- （尚未決定，見第 12 節；決定之前跳過這一條）`docs/` 裡的舊文件搬到 `docs/archive/`，包括 plan v7–v18、v23 的計畫，`proto-*.html`，以及 `review-v11`、`review-v16`。
  - 程式註解會引用的 plan v24、v25、v26，以及 `review-v26`，留在 `docs/`。
  - 搬之前先搜尋程式與 README 有沒有用路徑引用這些檔案，有的話一起更新。
- README 的文件連結指向 `ARCHITECTURE.md`。

### 10.3 驗收

- `ARCHITECTURE.md` 與 README 提到的每個檔案路徑都存在。寫一個小檢查放進 `npm run check`。
- 一個沒看過歷代計畫的 agent，只讀 `ARCHITECTURE.md` 就能回答這三個問題：
  - 一步編輯經過哪些檔案？
  - 加一種操作要改哪裡？
  - 改了規則之後要跑哪些檢查？

## 11. 實作順序與驗收

順序是 R0 → R1 → R7（查詢延遲）→ R2 → R3 → 描邊修正 → R4 → R5 → R6 → R8。

描邊修正不屬於這份計畫的重構，是在 R4 之前插入的一個獨立小改動（第 12 節）。它會改變畫面（描邊不再沿網格塊接縫斷開），所以不受守則 3 限制，但要另外寫一份短計畫，並經人確認後才動手。

前一項的 `npm run verify` 沒有通過，就不開始下一項。

| 順序 | 項目 | 前置 | 必過的檢查 | 另外要量的 |
|---|---|---|---|---|
| 1 | R0 自動把關 | 無 | `npm run verify`；故意的型別錯誤與跨層 import 會被擋 | 無 |
| 2 | R1 拆名牌更新 | R0 | 指紋；增量＝從頭建；投票對照 | `bench stable`：階段 1 最大值不超過最小值的 1.5 倍 |
| 3 | R7 查詢延遲 | R0 | 指紋；`CHECK_TIMING=strict` 的 `check threads` | 查詢最慢 50 ms 以下；主圖層送齊不慢超過 10% |
| 4 | R2 清理 | R1 | 指紋；BATCH 雙跑 | 守則 2 的 5% |
| 5 | R3 規則檔整理 | R2 | 指紋；BATCH 雙跑與斷言；`bench segments` | 守則 2 的 5% |
| 5.5 | 描邊修正（獨立小改動） | R3 | `npm run verify`；指紋 | 選取、放開後的回應時間改前改後；量測頁 |
| 6 | R4 拆主工人 | 描邊修正 | `check threads` 全部案例；指紋 | `bench drag`、`bench commit` 的 5% |
| 7 | R5 接口與訊息型別 | R3、R4 | 指紋；練習操作只新增一個檔案；寫錯 payload 會被擋 | 換材質的最長讓出間隔 50 ms 以下 |
| 8 | R6 前端拆檔與測試 | R0 | `check ui`；`npm run verify` | 人工確認清單；量測頁 |
| 9 | R8 架構文件 | 全部 | 文件裡的路徑都存在 | 無 |

### 每一項完成後的回報

- 改了哪些檔案，各用一句話說明；檔案行數與最長函式行數的改前改後。
- `npm run verify` 輸出的最後一行。
- 守則 2 的量測對照表。
- 搬程式時發現、但沒有動的問題清單。

### 全部完成後

- 寫 `bench/results/v27-final.md`：第 1 節各項數字的改前改後對照，包括：
  - 結果不變的證據
  - `bench stable`
  - 查詢延遲
  - 各檔案行數

## 12. 決定事項

### 已決定（2026-12-13）

| 事項 | 決定 | 影響 |
|---|---|---|
| 2D 拿掉後只剩測試在用的切面（`mesh/slice.ts`、`client.slice`） | 這一輪保留，只在宣告上標明「畫面未使用」 | 之後要加回 2D 不必重寫；切面的指紋檢查照常跑 |
| 完全沒人用的 `client.changes`、`client.structAt` | R2 刪掉 | 要用時可以從 git 歷史拿回來 |
| 選取描邊沿網格塊接縫斷開的修正（改由 Worker 算整個結構的外框線） | 在 R4 之前單獨做（第 11 節的「描邊修正」） | 它會動到 R4 要拆的網格排程與 R6 要拆的圖層程式，先修好可以避免改完又搬一次 |
| 「主圖層更早送達」與「計算途中查詢更快回覆」無法兼顧時取哪一個 | 取查詢回覆較快的設定 | 低核心數的筆電上，計算時畫面比較不卡；代價是結果晚一點出現 |

### 尚未決定（agent 先不做，等人決定）

| 事項 | 沒決定之前怎麼做 | 影響 |
|---|---|---|
| 自動測試流程要不要用 GitHub Actions | 不新增 `.github/`，第 2.5 節跳過；以人工執行 `npm run verify` 為準 | 沒有自動流程時，每次推上去前要記得自己跑 |
| 舊計畫搬到 `docs/archive/` | 不搬，第 10.2 節的搬移跳過；README 仍加上 `ARCHITECTURE.md` 的連結 | `docs/` 裡維持現在的檔案數 |
| 要不要引入自動排版工具 | 不引入 | 引入會產生一次全專案的大差異，建議等這一輪重構完成後單獨做 |

### 不由 agent 處理

| 事項 | 說明 |
|---|---|
| 目標筆電的量測 | 仍未提供。R7 的預設值與所有秒數，都要以目標筆電的量測為準 |

## 不在這份計畫內

- 改編輯規則（例如只動發生變化的地方）。R5 的接口做完之後，新規則可以用「新增一種操作」的方式加入，和現有規則並存。
- 名牌更新的演算法、分段的判斷方式、網格的產生方式。
- 選取描邊的修正本身的做法（另寫短計畫；排在 R4 之前，見第 11、12 節）。
- 任何新的畫面功能。
