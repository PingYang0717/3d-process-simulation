# Section Editor 3D（簡化版）

在瀏覽器裡直接改 TCAD 輸出的 3D 材質體素（`.vti`，VTK ImageData；也接受 `.npy`）。頂端列「匯出」可以把改完的結果存成 `.vti`（UInt8 CellData）或 `.npy`（uint8，shape Z×Y×X）。這是 plan v17（`docs/plan-v17-simple-version.md`）的簡化版：只留**推拉一面、整塊平移、換材質**三個動作，沒有 split、沒有 2D 編輯；目前是給使用者看的 demo，測試先全部拿掉；完整版留在 `claude/upbeat-einstein-wod16i` 分支。v24 起只有效能優化後的新核心（16³ 磚＋Worker），舊版整個陣列放在主執行緒的程式已移除。

最大原則：沒碰到的體素一個都不變；一步只會改變緊貼那一層的厚度，畫面事先寫出這一步會帶動誰。

**接手先讀 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)**：程式現在怎麼運作（訊息方向、分層、一步編輯的完整流程、不變量與檢查、怎麼擴充、怎麼驗證與量測）。`docs/` 裡其他是歷代計畫，只在追設計來源時看。

## 開始

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # 型別檢查 + 打包
npm run verify     # 提交前的完整把關：型別檢查 + 風格檢查（含分層規則）+ 打包 + 全部檢查
npm run check      # 全部檢查（約 5 分鐘）；只跑一組：npm run check -- store|threads|edit|struct|mesh|golden|ui|practice|docs
npm run bench      # 量測（Node）：npm run bench -- step|yield|mesh|segments|drag|commit|stable；筆電上用量測頁（見「量測」）
```

打開就是主畫面，已經載入**簡單範例**（plan v18：沒有歡迎頁）。要用自己的檔案按頂端列的「上傳 .vti」（`.vti`／`.npy`），同一個對話框也可以換範例：**簡單範例**（預設放大 3 倍：480×288×384，約 5,300 萬格；基本形狀 160×96×128，3 根 fin × 3 根 poly 閘極，HfO₂／TiN 包著 fin、SiN 蓋在 poly 上）、**複雜範例**（同樣放大 3 倍；`src/core/demo.ts`：三根寬高不同的 fin、三根 CD 不同的閘極＋spacer、SiGe S/D epi、W 接觸窗、ILD 與幾種缺陷）。

## 怎麼用

（需要的話先上傳檔案）→ 點一個結構（3D 或左邊的清單；Shift／Ctrl＋點＝多選同材質）→ 在 3D 上拖箭頭。**這個版本編輯只用拖拉**（plan v26 工作包 U）：沒有 2D 切面、沒有右側欄、沒有鍵盤推拉。

- **畫面**：左欄依材質分組的結構清單（標題的「«」收成一條窄邊，點窄邊展開，記在 localStorage）；中間是可旋轉的 3D。3D 標題列由左到右：「推拉一面｜整塊平移」（拖箭頭要做哪一種）、「改後｜改前」、復原／重做。3D 最底下一行：滑鼠指著東西時是提示，否則是上一步的說明＋「復原」。
- **選取**：點 3D、點清單都一樣；點空白＝取消。多選只收相同材質（不同材質不加入，會提示）；Ctrl+A＝選同材質全部。選到之後其他結構半透明（0.15）、選到的照材質原色加藍色輪廓線，最後選的那個結構六個方向各一支橘色箭頭，旁邊標「上下左右前後」；箭頭貼在結構實際的表面上、每一面的中央。
- **材質開關**：清單的材質列整列點一下＝在 3D 顯示／隱藏；雙擊名字改名、點色塊改色。
- **推拉一面**：在 3D 上順著箭頭拖＝外推、反方向＝內縮，游標旁即時顯示「上面外推 3 格（1.5 nm）」，放開完成。拖的時候畫面先用選取的形狀畫一個半透明示意（外推＝沿方向疊幾份、內縮＝把選取從那一面切掉、平移＝整份搬過去），手停 250 ms 才真的算精確結果；放開時一定用精確結果。只動那個方向每一排最外側的表面；外面包著的結構全部跟著移動（見下面的規則）。內縮到選到的結構會整個消失時，放開後先問：「只縮到還保留它」、「照做」或「取消」（這個判斷在放開時才算，選取時不先算）。
- **整塊平移**：標題列切到「整塊平移」，拖箭頭；形狀與大小不變。
- **換材質**：在結構上按**右鍵**（3D、清單都可以；多選時整批一起）→ 選單上的材質點一下就換；結構名字跟著材質重新編號（「SiN 1 換成 SiGe（現在叫 SiGe 1）」）。
- **做完之後**：3D 最底下一行寫出這一步（「Si fin 2 上面外推 2 格（1.0 nm）」；內縮時另外寫哪些材質跟著移動）；沒做滿再加一句為什麼。
- **回到原始**：沒有「全部還原」按鈕；連按復原，或重新載入範例。
- **模型外圍**：資料沒有邊界（磚可以長到原本範圍外），推拉、平移可以超出原本的模型；畫面顯示的範圍是「原本模型四周 24 格 ∪ 目前內容四周 8 格」，內容長出去時視窗跟著擴大、鏡頭自動補償，不會跳。匯出的範圍是原本模型 ∪ 目前內容。
- **看改動**：3D 標題列「改後｜改前」。

### 鍵盤

Esc 取消選取（拖到一半＝取消這次拖拉）、Ctrl+Z 復原、Ctrl+Y 或 Ctrl+Shift+Z 重做、Ctrl+A 同材質全選、F 對準選取、H 全貌。游標在輸入框、或開著對話框時不作用。

3D 視角：左鍵拖＝轉視角（旋轉中心先放到游標下）、滾輪朝游標縮放、右鍵拖＝平移、雙擊模型＝對準那一點、雙擊空白＝全貌；右下角視角列（正視／上視／側視／等角／全貌／對準選取）。

## 相鄰材質規則（plan v17 §5.4；v24 起沒有固定、沒有模型邊界）

**外面包著的結構全部跟著移動。**

外推一格時，對結構在那個方向每一排最外側的格子（切口）：往外一路到「再碰到結構自己」或內容外框外一格為止，這一串都是「跟著動的」（中間的空氣、空洞也算，所以隔著空氣的結構一樣整個平移）。位移由這一串**最外面那一格空的**吸收；資料沒有邊界，內容外框外一定是空氣，所以一排只有在碰到結構自己而中間沒有空的時候才會擋。

**整面一起**：有一排被擋，這一格整面不做，整個動作停在已經做完的格數。**旁邊的排也跟著**：從每一排的切口往旁邊同一層，沿著「這幾排往外會帶動的材質」找相連的格子，那一排也在同一層切開、照同樣的方式長一格或退一格——包在外面的整圈一起動，轉角保持包覆；一排可以從好幾層走到時取最外側那一層。這裡只看材質，不分是哪一個結構：旁邊相連的同材質結構也會在那一層被帶動。

內縮一格是外推的反向：切口那一格拿掉，外面那一串往內移一格，最外面那一格空的多一格；碰到結構自己而中間沒有空的＝空出來的那一格變空氣。可以一路縮到消失（面板會先問）。平移一格＝前面那一面外推一格＋後面那一面內縮一格。多格就是重複做一格；多選時每一格對每個結構依序做，大家停在同一格數。

不裁切範圍：每一排直接走到內容外框外，跟著動的一路到內容邊緣，所以大模型上一步改到的體素多、會比較慢。計算時每隔約 8 ms 讓出一次，讀取（點選、試算）可以在中間插隊，計算中也可以取消。

代價：跟著動的結構如果只有一部分對到被推的面，只有那一部分會動，結構會出現段差。

## 部署

正式環境建議開啟**跨來源隔離**，才能用共用模式（幫手 Worker 直接讀資料池，主工人只傳磚表的表值）；沒開時自動退回複製模式（主工人先把格子讀好、複製給幫手），功能相同但一步之後的網格比較慢。

1. **要加的兩個標頭**（HTML、所有 JS 與 Worker 檔的回應都要有）：
   - `Cross-Origin-Opener-Policy: same-origin`
   - `Cross-Origin-Embedder-Policy: require-corp`

   `vite preview` 已經一律送這兩個標頭；開發時用 `VITE_ISOLATE=1 npm run dev`。
2. **開啟後的限制**：頁面載入的跨來源資源（字型、圖片、CDN 的 JS）要帶 `Cross-Origin-Resource-Policy` 或 CORS 標頭，否則會被擋；頁面若被別的系統用 iframe 嵌入，外層頁面也要開跨來源隔離。
3. **怎麼確認有開**：瀏覽器主控台輸入 `crossOriginIsolated` 是 `true`；owner Worker 啟動時主控台會印一行「共用模式」或「複製模式（原因）」；`state` 事件的 `shared` 是 `true`。

## 網址參數

| 參數 | 意思 |
| --- | --- |
| `?shared=1`／`?shared=0` | 幫手 Worker 用共用記憶體（SharedArrayBuffer）或複製；預設：頁面有 cross-origin isolation 就共用（本機用 `VITE_ISOLATE=1 npm run dev` 送出那兩個標頭） |
| `?helpers=n` | 幫手 Worker 個數（預設依 CPU 核數） |

## 檔案（新核心，plan v24）

更完整的分層與檔案責任見 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。

| 檔案 | 內容 |
| --- | --- |
| `src/core/store/` | 16³ 磚：`pool`（slab＋refcount）、`table`（BrickTable）、`txn`（copy-on-write 交易）、`build`（由密集陣列建磚） |
| `src/core/edit/` | 推拉／平移／換材質：引擎 `engine`、操作接口 `ops`（一種操作一個檔案，登記在 `builtin`）、規則 `cuts`／`unit`／`batch`、試算 `probe`、預覽 `session`、暫存層 `overlay` |
| `src/core/struct/` | 兩層結構標記：連通圖 `graph`、局部更新 `update`／`local`、名稱延續 `names` |
| `src/core/history/` | 情境歷史（最多 50 步或 256 MB）、`diff`（和原始比） |
| `src/core/mesh/` | chunk greedy mesh（`greedy`、`faces`）、排程 `planner`、選取描邊 `outline`、點選 `pick`、切面 `slice`（畫面已不用，檢查腳本與指紋還在用）、箭頭 `handles` |
| `src/core/io/vti.ts` | `.vti` 讀取（各種編碼、zlib、比例陣列＋FieldData） |
| `src/core/io/export.ts` | 逐 16 層讀磚寫 `.vti`／`.npy`（不需要整個密集陣列） |
| `src/core/worker/` | 唯一寫入者 owner Worker（`owner`，拆成 `queue`、`preview`、`publish`、`meshes`、`verifier`、`load`；寫入依序、讀取在讓出點插隊）、幫手池（mesh 工作，複製或共用模式）、訊息型別 `protocol` |
| `src/core/flags.ts`、`src/core/testHooks.ts` | 核心的開關與測試掛鉤（環境變數只在這兩個檔案讀） |
| `src/core/client.ts` | 主執行緒的 `VoxelClient`：顯示視窗（模型 ±24 ∪ 內容 ±8）座標換算只在這裡、事件 `state`／`structs`／`meshes`／`summary` |
| `src/pages/Section3D/voxel.ts` | `voxelClient()` 單例，讀 `?shared`、`?helpers` |
| `scripts/checks/` | `npm run check`（或只跑 store、threads、edit、struct、mesh、golden、ui、practice、docs 其中一組）：磚與歷史的不變量、四種 Worker 組合逐步相同、取消與插隊查詢、預覽＝直接套用、增量結構＝從頭建、網格、固定案例的指紋（`scripts/golden/`，不准改） |
| `scripts/bench.ts`、`bench-drag.ts` | `npm run bench`（step、yield、mesh、segments、drag、commit、stable；`--demo 2`＝複雜範例）：Node 裡的量測，結果在 `bench/results/` |
| `bench/` | `bench/index.html` 量測頁；結果在 `bench/results/` |

## 檔案（畫面，`src/pages/Section3D`）

| 檔案 | 內容 |
| --- | --- |
| `src/pages/Section3D/editor.ts` | `useEditor`：把下面幾個 hook 接在一起（`useSelection` 選取、`useCommitQueue` 一步的排隊與復原重做、`useEditOps` 動作、`useVanishAsk` 內縮會不會消失、`useModelIO` 載入與匯出、`useEditorKeys` 鍵盤、`useHandleAnchors` 箭頭位置） |
| `src/pages/Section3D/index.tsx`、`previewDrag.ts` | 版面（頂端列、左欄、中間 3D）；拖拉預覽的狀態機 `PreviewDrag`（不依賴 React，`npm run check -- ui` 測它） |
| `src/pages/Section3D/stepWords.ts`、`CtxMenu.tsx` | 一步的白話說明（純函式）、右鍵的換材質選單 |
| `src/pages/Section3D/view3d/`、`handles3d.ts` | `View3D`（收 client 的 chunk 網格：main／selection／preview 三層、輪廓線、箭頭、點選走 `client.pick`） |
| `src/pages/Section3D/StructureList.tsx`、`UploadPanel.tsx`、`BusyBar.tsx` | 左欄、上傳（.vti 偵測確認／.npy）、計算中的膠囊（進度與取消） |

## 大陣列

整份資料切成 16³ 的磚，沒改到的磚在原始與目前、各步歷史之間共用（refcount），所以改一步只抄碰到的磚。所有 O(N) 的事都在 Worker：唯一的寫入者 owner Worker 依序做解碼、結構分析、每一步、試算、點選、匯出；網格交給幫手 Worker 池（每個 chunk 一個工作，一步之後只重算碰到的 chunk）。主執行緒只收網格、結構清單和摘要，不持有整個陣列。復原／重做走情境歷史（最多 50 步或 256 MB）。推多格時分段一次算（`src/core/edit/batch.ts` 的 `pushK`，開關 `flags.batch`）：單選外推、內縮、平移時，第一格照常找出要動的排並記下擴散的每一個判斷，推算這組排還能連續用幾格（每個判斷在之後幾格讀到的格子可以從現在的內容推出來），整段一次寫完；平移＝前面外推加後面內縮，兩邊各自推算段長，另外要每一條線上兩邊讀寫的範圍不重疊（`translateK`），段長取三者最小；結果和逐格完全相同（`npm run check -- edit` 開、關雙跑並開斷言模式 `flags.batchAssert` 逐格比對）。閒置時名牌對答案（`src/core/struct/verify.ts`，開關 `flags.structVerify`：瀏覽器預設開、Node 預設關，`VOXEL_STRUCT_VERIFY=1` 打開）：最後一個寫入完成後連續閒置 2 秒，owner 用從頭重建的分組比對目前的名牌（片段、分組、每個結構的 mat／count／bbox），每個版本最多一次，有寫入或預覽進來就放棄；結果發 `structCheck` 事件（前端不處理，量測頁記進 JSON），不一致時 console.error 印出版本、第一個不同的地方和最近一步的操作。不一致時自動修正（`src/core/struct/repair.ts`，由 `src/core/worker/verifier.ts` 呼叫）：名牌換成從頭重建的分組，名字照投票沿用（格數最多的那一塊拿到原本的 key）；復原／重做堆疊裡的名牌補丁標成過期，退到那一步時從頭重建名牌、名字同樣沿用；修正後再發一次 `structCheck`。一步提交之後，主圖層的網格不等名牌：交易一提交就用新磚表排（`flags.earlyMain`，Node 用環境變數 `VOXEL_EARLY_MAIN=0` 關掉），名牌在背景算完才回覆；這段期間選取圖層碰到的網格塊先拿掉、改顯示設定的請求延後。幫手池每個幫手最多先交 8 個工作（`flags.helperDepth`），owner 忙著算名牌時幫手不用等派工。拖拉預覽在 owner 裡開一個 session：拖動中只在主執行緒畫示意（不送 previewTo），手停 250 ms 才送一次，格數一變就取消還沒算完的那次（`preview.abortTo`）；放開時直接提交預覽結果；預覽範圍超過 64 個 chunk 時只顯示「範圍太大」，放開才算。畫面卡的時候自動降低像素比（1.5 → 1.25 → 1 → 0.75），閒置 1 秒後恢復。

## 量測

- 名牌更新的穩定度：`npm run bench -- stable`（plan v27）。同一個操作（fin 外推 1、fin 平移 1、Poly 外推 1）連做 14 次、每次做完復原，以及幾種操作交錯各做 5 輪，印出名牌各階段每一次的時間，去掉前 3 次後的階段 1 最大值不該超過最小值的 1.5 倍。看退回事件：先跑一次 `npm run bench -- stable` 讓 `node_modules/.cache/run/bench.js` 打包好，再 `RUN_DIR=node_modules/.cache/run node --trace-deopt node_modules/.cache/run/bench.js stable | grep -E 'updateStructures|scan8|scanOldUniform|scanNewUniform|scanAny|scanChanged|countTargets|labelBrick|joinFace'`，過濾名牌相關的函式名稱。
- 容器（Node）：`npm run bench`；plan v25 的改前／改後在 `bench/results/v25-final.md`（不是目標筆電）。
- 筆電：`npm run build && npm run preview`，打開 `/bench/`，按「全部跑一次」：載入、五個量測操作加 fin 平移 8，每個操作記回覆時間、最後一個主圖層網格送達的時間、long task 與記憶體；結果以 JSON 顯示在頁面上，可以下載。
