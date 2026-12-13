# 架構說明（現況）

這份文件描述「現在的程式怎麼運作」，以 `simple-version` 分支的程式為準。接手的人不必再從歷代計畫（`docs/plan-v*.md`）拼湊。
程式註解裡的 `plan vNN §x.y` 是「這段設計的來源」，要追原因時再去翻；平常只讀這份文件就夠。

文件裡的檔案路徑都由 `npm run check -- docs` 檢查（跑 `npm run verify` 時會一起跑），搬檔案忘了改文件會被抓到。只改文件或註解時，也要跑 `npm run check -- docs`。

## 目錄

1. 全貌：誰跟誰說話
2. 核心內部的分層
3. 一步編輯的完整流程
4. 不變量與保護它們的檢查
5. 編輯規則的白話說明
6. 怎麼擴充
7. 開關與測試掛鉤
8. 怎麼驗證與量測
9. 已知的限制
10. 三個常見問題的快速答案

## 名詞表

- **磚**：把整個模型切成 16×16×16 格的小方塊，是資料存放與修改的最小單位。
- **磚表**：記錄「每個磚的位置對到哪一份內容」的表。不可變：改了就產生新的磚表，舊的留給復原用。
- **資料片、槽位**：資料池裡一大塊記憶體叫資料片（4 MB），切成很多槽位，一個槽位放一塊磚的內容。沒改到的磚，新舊磚表共用同一個槽位。
- **名牌**：每一格屬於哪一個「結構」（例如「Si fin 2」）的標記。
- **片段**：名牌的第一層：同一塊磚裡，同材質、上下左右前後相連的格子。跨磚相連的片段再合成結構。
- **暫存層**：規則算的時候用的草稿。在磚表上面蓋一層「寫到才複製」的磚，算完才一次寫成新磚表。
- **讓出**：算到一半先停一下，讓別的訊息（取消、查詢）有機會被處理，再接著算。
- **交易**：把暫存層的改動寫成新磚表的那一下；只有改到的磚才會複製。
- **網格塊**：畫 3D 時，把一片區域（例如 32³ 格）的表面合併成一小塊網格。
- **顯示碼**：每一格「要不要畫、畫成哪種材質」的編號，0＝不畫。網格與選取描邊都由它算。
- **補丁**：一步之後，名牌「哪些結構換掉了」的紀錄；復原與重做就是把補丁退回或再套上。

## 1. 全貌：誰跟誰說話

這是一個在瀏覽器裡直接改 3D 材質體素（`.vti`、`.npy`）的編輯器。資料很大（預設範例約 5,300 萬格），所以：

- **主執行緒不碰任何格數等級的迴圈**，只畫畫面、收事件、送請求。
- **整份資料只有一個擁有者**（owner Worker）。它是唯一會寫資料的地方。
- 算網格、解碼檔案這類可以平行的工作交給**幫手**（helper Worker，個數依 CPU 核數，最多 4 個）。

```
 畫面（React、three.js）                                  src/pages/Section3D/
   │  呼叫 client.apply(...)、client.preview.to(...)、client.pick(...) ...
   ▼
 VoxelClient（主執行緒）                                  src/core/client.ts
   │  訊息：{ id, type, version, payload }（只含可序列化的資料）
   │  ▲  事件：state／structs／meshes／summary／structCheck；進度；回覆
   ▼  │
 擁有者 Owner（owner Worker）                            src/core/worker/owner.ts
   │  持有 Doc（資料池、原始／目前的磚表、歷史、名牌）     src/core/doc.ts
   │  ▲
   │  │  工作：meshChunk、labelBricks、buildBricks、decode、inspect；結果：網格、分群
   ▼  │
 幫手池 HelperPool → 幫手 ×n（helper Worker）            src/core/worker/pool.ts、helper.ts、jobs.ts
```

### 訊息方向

- **畫面 → VoxelClient**：只呼叫它的方法。座標換算（核心座標 ↔ 畫面座標，顯示視窗的起點）只發生在 `src/core/client.ts`。
- **VoxelClient → 擁有者**：請求。每種請求的內容與回覆型別宣告在 `src/core/worker/protocol.ts` 的 `Api`；寫錯 payload 或少寫處理函式，編譯不過。
- **擁有者 → VoxelClient**：每個請求有一個回覆（可能先有進度訊息），另外主動推送事件：
  - `state`：版本號、顯示視窗、共用／複製模式。
  - `structs`：結構清單（名牌）的更動。
  - `meshes`：網格塊（`main`、`selection`、`preview` 三個圖層）。
  - `summary`：每種材質的格數、和原始的差異、可復原／重做的步數。
  - `structCheck`：名牌對答案的結果（前端不處理，量測頁記進 JSON）。
- **擁有者 ↔ 幫手**：擁有者把工作排進幫手池（有優先順序）；幫手無狀態，只收工作、回結果。
  - 共用模式（頁面有跨來源隔離，`crossOriginIsolated`；意思是伺服器送了兩個標頭，瀏覽器才肯讓多個 Worker 共用同一塊記憶體，見 README 的「部署」）：幫手直接讀共用的資料片，工作只帶槽位編號。
  - 複製模式：擁有者先把格子讀好、複製給幫手。
  - 兩種模式的結果必須相同（`check threads` 逐步比對）。
- 同一份擁有者與幫手的程式也能跑在 Node（`src/core/worker/node-owner.ts`、`src/core/worker/node-helper.ts`）或同一條執行緒（`InlinePool`），給檢查與量測腳本用；傳輸層在 `src/core/worker/transport.ts`。
- 瀏覽器的 Worker 入口是 `src/core/worker/owner.worker.ts`、`src/core/worker/helper.worker.ts`；畫面這邊用 `src/pages/Section3D/voxel.ts` 建立唯一的 `VoxelClient`，並讀網址參數 `?shared`、`?helpers`。

### 請求的種類

寫入類（嚴格依到達順序，一次一個）：`load`、`apply`、`undo`、`redo`、`reset`、`material`、`rename`、`previewStart`、`previewTo`、`previewCancel`。
唯讀類（可以在寫入「讓出」的空檔插隊）：`setView`、`pick`、`slice`、`handles`、`probe`、`inspect`、`export`、`metrics`、`dump`、`idle`。
哪一種是寫入、哪一種唯讀，寫在 `src/core/worker/protocol.ts` 的 `KIND` 表，少一種編譯不過。

## 2. 核心內部的分層

`src/core/` 下面的資料夾與責任（由下到上）：

| 資料夾或檔案 | 責任 |
|---|---|
| `src/core/types.ts`、`src/core/flags.ts`、`src/core/testHooks.ts` | 共用型別與常數；開關；測試掛鉤 |
| `src/core/store/` | **store**：16³ 的磚。`pool`（資料片＋引用計數）、`table`（不可變的磚表）、`txn`（寫入時複製的交易）、`build`（由密集陣列建磚）、`overlayView`（暫存層給網格用的唯讀介面） |
| `src/core/history/` | **history**：情境（原始、目前、復原、重做、版本號），最多 50 步或 256 MB；`diff` 算和原始的差異 |
| `src/core/struct/` | **struct**：名牌（結構標記）。兩層：磚內片段（`local`）→ 跨磚相連成結構（`graph`）；一步之後的增量更新（`src/core/struct/update.ts` 與 `update/` 八個階段）、名字延續（`names`）、對答案（`verify`）、自動修正（`repair`） |
| `src/core/edit/` | **edit**：編輯規則與引擎。暫存層 `overlay`、走排 `walk`／`cuts`、逐格規則 `unit`、分段規則 `batch`、引擎 `engine`、操作接口 `ops`、內建操作（`push`、`translate`、`material`）、預覽 `session`、試算 `probe` |
| `src/core/mesh/` | **mesh**：顯示碼與網格塊的合併（`faces`、`greedy`）、規劃器 `planner`、選取描邊 `outline`、點選 `pick`、箭頭位置 `handles`、切面 `slice`（畫面不用，檢查腳本與指紋還在用） |
| `src/core/io/` | 檔案：`vti`（讀）、`export`（逐 16 層讀磚寫出 `.vti`／`.npy`） |
| `src/core/worker/` | **worker**：擁有者與它的幫手（見下）；幫手池；訊息型別 |
| `src/core/doc.ts` | `Doc`：一份正在編輯的模型（資料池＋情境＋名牌）。不是全域單例 |
| `src/core/client.ts` | 主執行緒的 `VoxelClient` |
| `src/core/demo.ts` | 兩個範例模型與材質表 |

擁有者拆成幾個各管一件事的類別，都在 `src/core/worker/`：

| 檔案 | 管什麼 |
|---|---|
| `src/core/worker/owner.ts` | 處理函式表（每種請求一個）、一步的流程（`apply`、`finishCommit`、`afterStep`）、顯示設定 |
| `src/core/worker/queue.ts` | 收訊息、寫入排隊、讓出點（取消、唯讀查詢進來）、進度與事件送出 |
| `src/core/worker/preview.ts` | 拖拉預覽的工作階段 |
| `src/core/worker/publish.ts` | 發布 state／structs／summary 事件與顯示視窗 |
| `src/core/worker/meshes.ts` | 網格的排程與送出（含「提早畫主圖層」） |
| `src/core/worker/verifier.ts` | 閒置時名牌對答案與自動修正 |
| `src/core/worker/load.ts` | 載入（解碼、建磚、建名牌）；每一步也用它做磚內分群 |

### 允許的相依方向

由 ESLint 規則強制（`eslint.config.mjs`，`npm run lint`；違反會失敗）：

- `src/core/` 不得 import `src/pages/` 或 `src/ui/`（核心不依賴畫面）。
- `src/core/store/` 不得 import `struct`、`edit`、`mesh`、`worker`（store 是最底層）。
- `src/core/struct/`、`src/core/mesh/` 不得 import `edit/`；兩邊都要用的型別放 `src/core/types.ts` 或 `src/core/store/`（例如 `overlayView` 讓 mesh 讀暫存層而不必認識 edit）。

規則沒寫、但目前程式實際的樣子（只是現況，沒有檢查）：

- `worker/` 在最上面，會用 `src/core/doc.ts` 和其他所有資料夾，把它們接起來。
- `src/core/doc.ts` 會用 `edit`、`struct`、`history`、`store`。
- `store` 不用任何其他核心資料夾。
- `edit` 與 `mesh` 都會用 `struct/graph.ts`（查結構），也都會用 `store`。
- 有四個檔案只用 `import type` 借 `Doc` 的型別：`src/core/history/diff.ts`、`src/core/struct/verify.ts`、`src/core/edit/session.ts`、`src/core/edit/probe.ts`。
- `src/core/io/vti.ts` 會用 `src/core/demo.ts` 的型別。

擁有者內部的分層與允許的方向（箭頭＝「可以用」）：

```
 worker/（owner、queue、preview、publish、meshes、verifier、load、pool）
    │
    ├──▶ doc.ts ──▶ edit/ ──▶ struct/ ──▶ store/
    │         ├────▶ history/ ───────────▶ store/
    ├──▶ mesh/ ───▶ struct/、store/        （mesh 不能用 edit）
    └──▶ io/ ─────▶ store/
 struct/ 不能用 edit/、mesh/；store/ 不能用上面任何一層；
 以上全部都不能用 src/pages/、src/ui/。
```

畫面層（`src/pages/Section3D/`）只從核心拿 `client`、型別、範例表與少數純函式，不碰 `worker/` 內部。`src/ui/` 是不含業務邏輯的小工具（持久化、進度、尺寸拖曳等）。

## 3. 一步編輯的完整流程

以「拖著箭頭把一個 fin 外推 3 格」為例。括號裡是負責的檔案。

1. **拖曳示意。** 按下箭頭、拖動（`src/pages/Section3D/view3d/pointer.ts`、`src/pages/Section3D/view3d/arrows.ts`）。拖的時候**不送任何計算**，主執行緒用選取的形狀畫一個半透明示意（`src/pages/Section3D/view3d/ghost.ts`）。狀態機是 `src/pages/Section3D/previewDrag.ts` 的 `PreviewDrag`（不依賴 React，可單獨測試）。
2. **手停預覽。** 格數停在同一個值 250 ms（`PREVIEW_PAUSE_MS`），才送 `previewStart`（第一次）與 `previewTo`（`src/core/client.ts` 的 `client.preview`）。擁有者在 `src/core/worker/preview.ts` 開一個預覽工作階段（`src/core/edit/session.ts` 的 `PreviewSession`；建立時先用 `opOf(kind)` 查操作，名稱沒登記就當場丟例外）：一個暫存層，多拖幾格只多算差的幾格，往回拖就退回那一格。格數又變了，還沒算完的那次被取消（`abortTo`），工作階段退回上一個做完的格數。預覽碰到的網格塊先排進 `preview` 圖層，超過 64 塊只回外框（畫面顯示「範圍太大」）。
3. **放開提交。** `PreviewDrag.release`：
   - 內縮時先問會不會讓結構整個消失（`probe`，`src/core/edit/probe.ts`；`src/pages/Section3D/useVanishAsk.ts`）。
   - 一般情況送 `apply({ fromPreview: true })`，擁有者直接提交預覽的暫存層（不重算；`src/pages/Section3D/useCommitQueue.ts` 的 `commitPreview`）。
   - 沒有預覽（鍵盤、右鍵換材質、預覽過期）就送 `apply(op)`，擁有者自己跑一次規則。換材質走同一條路。
4. **規則（逐格與分段）。** `src/core/worker/owner.ts` 的 `apply` 取一個暫存層（`Doc.overlay`），交給 `src/core/edit/engine.ts` 的 `runOp`：
   - 每一格對每個選到的結構依序做；做不到整格退回並停下（`Block` 記原因）。
   - 單選時，一段可以是好幾格（`src/core/edit/batch.ts` 的 `pushK`、`translateK`）；結果等於逐格。
   - 逐格規則在 `src/core/edit/unit.ts`（`grow1`、`shrink1`），要動哪些排由 `src/core/edit/cuts.ts` 的 `pushCuts` 決定。
   - 每 8 ms 讓出一次（`due()`）：這時取消與唯讀查詢可以進來。
5. **交易。** `Doc.beginCommit`（`src/core/doc.ts`）把暫存層寫進新的磚表（`src/core/store/txn.ts`：寫到的磚才複製、相同的磚不列入變更）。新磚表還不是「目前」，回傳 `PendingCommit`。
6. **提早畫主圖層。** 交易一提交，`src/core/worker/meshes.ts` 的 `beginEarly` 就用新磚表排 `main` 圖層的網格（`flags.earlyMain`），不等名牌。這段期間選取圖層碰到的網格塊先拿掉、改顯示設定的請求延後。換材質這類「不改形狀」的操作（`OpImpl.keepsShape`）不走這一步，所以選取圖層不會先被拿掉。
7. **名牌。** `finishCommit` 分段跑 `PendingCommit.structs()`（`src/core/struct/update.ts`，八個階段：換掉的磚逐格看 → 被碰到的結構 → 節點 → 相連 → 分類 → 投票命名 → 編號 → 補丁）。每個階段之間讓出，**不檢查取消**。換掉的磚太多（512 塊以上）時，磚內分群先交給幫手（`src/core/worker/load.ts` 的 `labelChanged`）。
8. **歷史。** `PendingCommit.finish` 同步套用名牌補丁，並把這一步推進歷史（`src/core/history/history.ts` 的 `pushStep`）。這一段**不讓出、不可分割**。
9. **發布。** `afterStep`（`src/core/worker/owner.ts`）：重算選取圖層、`src/core/worker/publish.ts` 發 `structs`、`state`、`summary`；其餘網格交給幫手池，結果以 `meshes` 事件推回。然後回覆 `StepReply`（版本、做了幾格、被擋的原因、改到的範圍、各階段時間），畫面寫出這一步的說明（`src/pages/Section3D/stepWords.ts`）。
10. **閒置時對答案。** 最後一個寫入完成後連續閒置 2 秒，`src/core/worker/verifier.ts` 用從頭重建的分組比對增量的名牌（`src/core/struct/verify.ts`）；不一致就自動修正（`src/core/struct/repair.ts`）並重新發布。每個版本最多驗一次，有寫入或預覽進來就放棄。

復原、重做、還原：各是一個寫入請求，走歷史（`Doc.undo`、`Doc.redo`、`Doc.reset`），名牌補丁一起退回；補丁過期時從頭重建名牌，名字沿用。

## 4. 不變量與保護它們的檢查

不變量就是「不管怎麼優化，這些一定要成立」。每一項都有檢查在保護；改到相關的程式，先跑對應的檢查（全部：`npm run verify`）。

| 不變量 | 意思 | 由什麼保護 |
|---|---|---|
| 讓出期間讀到的是上一版 | 規則、名牌更新做到一半讓出時，進來的 `pick`、`slice`、`probe` 讀的一定是上一個已提交的版本 | `npm run check -- threads`：「取消、規劃期間的唯讀查詢」與「讓出期間」；設計在 `src/core/worker/queue.ts`（`Doc` 的目前磚表、版本號、名牌，在 `PendingCommit.finish` 之前都不變） |
| 寫入不插隊 | 寫入類請求嚴格依到達順序，一次一個；只有新的 `previewTo` 會取消排著的舊預覽 | `check threads`：四種組合逐步相同、提交中途出錯；`src/core/worker/protocol.ts` 的 `WRITES` |
| 提早畫的網格等於事後重建 | 交易提交就先排的主圖層網格，和等名牌算完再排的結果每個網格塊都一樣 | `check threads`：「主圖層先畫、名牌後補」（`VOXEL_EARLY_MAIN` 開／關對照） |
| 分段結果等於逐格 | 一段做好幾格的結果，和一格一格做完全相同（內容、標記、外框） | `check edit`：「分段 開＝關」雙跑與「預覽拖到 8、拖回 3、再到 6」；斷言模式 `flags.batchAssert` 每一段都用逐格重做比對 |
| 增量名牌等於從頭重建 | 每一步之後，增量更新的結構分組（片段、mat、count、bbox）和用同一張磚表從頭建的相同 | `check struct`：「增量＝從頭建」；執行時的閒置對答案（`src/core/worker/verifier.ts`）；「弄壞名牌，對答案要抓得到」 |
| 預覽等於直接套用 | 預覽拖來拖去再提交，結果和直接 `apply` 相同 | `check edit`：「預覽＝直接套用」 |
| 結果不變（指紋） | 固定案例與隨機操作的體素、結構、key、每步結果的指紋不變 | `check golden`，指紋檔在 `scripts/golden/`（只能新增，不能重產） |
| 磚表與歷史一致 | 引用計數、正規化（整塊同材質）、復原重做回到原樣 | `check store`；`src/core/history/history.ts` 的 `checkInvariants` |
| 網格增量等於全量 | 增量重建的網格塊與全量重建相同；選取描邊和網格塊大小無關 | `check mesh` |
| 新增操作不必改引擎 | 一個新操作只要一個檔案並登記 | `check practice` |
| 前端拖拉狀態機的行為 | 手停才送、取消、放開時的各種分支 | `check ui` |

## 5. 編輯規則的白話說明

基本原則：**沒碰到的格子一個都不變；一步只改變緊貼那一層的厚度。**

名詞：一「排」是沿著推拉方向的一條線（推 x 方向，就是固定 y、z 的一整條）。「切口」是選到的結構在這一排上最靠近推拉方向的那一格。程式裡的排編號與讀寫換算在 `src/core/edit/axis.ts`。

### 外推、內縮、平移各做什麼

- **外推一格**（對結構的每一排）：
  - 從切口外一格往外走，走到「再碰到結構自己」或「內容外框外一格」就停。這一段是「跟著動的」，中間的空氣、空洞也算。
  - 整段往外移一格，位移由這一段**最外面那一格空的**吸收；切口外一格補上結構自己的材質。
  - 只有「碰到結構自己、而且中間一格空的都沒有」才會被擋住（內容外框外一定是空氣，所以不會被邊界擋）。
  - 小例子：一排由內到外是 `A A A 空 B B 空`（A 是要推的結構，最後一個 A 就是切口），外推一格後變成 `A A A A 空 B B`：多出的 A 補在切口外，B 整段往外移一格，吸收位移的是 B 後面那個空。
- **內縮一格**：反過來。切口那一格拿掉，外面跟著動的那一段往內移一格，最外面那一格空的多一格；碰到結構自己而中間沒有空的，空出來的那一格變空氣。可以一路縮到結構消失（畫面會先問）。
- **平移一格**：前面那一面外推一格，加後面那一面內縮一格。
- 多格就是重複做一格；多選時每一格對每個結構依序做，大家停在同一個格數。一格有任何一排被擋，**整面不做**，整個動作停在已經做完的格數。

### 跟著動的排怎麼決定

`pushCuts`（`src/core/edit/cuts.ts`）：

1. 先找出結構自己的每一排與切口，沿路走一遍，記下走過的**非空材質集合 F**（外面包著的是哪些材質）。
2. 再從每一排的切口所在的那一層，看旁邊四個相鄰的排：那一層的格子如果不是空的、材質在 F 裡、而且不是結構自己，這一排也在**同一層**切開、跟著動；再從它繼續往旁邊找。整圈包在外面的材質會一起動，轉角保持包覆。
3. 一排可以從好幾層走到時，取最先走到（最外側）的那一層。
4. 只看材質，不分是哪一個結構：旁邊相連的同材質結構也會在那一層被帶動。

### 一段怎麼預測

結論：推 k 格時，只要「要動的排」每一格都是同一組，就不必每格重新找，一次算好、一次寫完。分段（`src/core/edit/batch.ts`）怎麼知道「還是同一組」：

1. 第一格照常做 `pushCuts`，並把擴散時每一個「判斷」記下來（`VisitLog`）。一個「判斷」＝「看某一排旁邊的那一格，決定這一排要不要跟著動」，記下看了哪一格、結果是要還是不要。
2. 推算這組排還能連續用幾格：每推一格，所有的切口都移一格，所以第 t 格時同一個判斷看的格子，就是原位置往移動方向偏 t 格，那格的內容可以從現在的內容直接讀出來。哪一格的判斷結果會和第一格不同，那一格就是這一段的終點（`segmentLen`）。結構自己的排，內縮時還要確認切口往內第 t 格還是自己。
3. 整段一次寫完。外推等於「切口外插入 k 格切口的內容」，內縮等於「拿掉切口往內的 k 格」。
4. 平移是前面外推加後面內縮：兩邊各自推算段長，另外要每一條線上兩邊讀寫的範圍不重疊（`translateK`），段長取三者最小。
5. 結果和逐格完全相同；只剩一格時照逐格路徑。

## 6. 怎麼擴充

### 加一種編輯操作

接口在 `src/core/edit/ops.ts`：一個操作就是一個 `OpImpl`（`steps`、`unit` 必填；`segment`、`moveHint`、`signed`、`checkSegment`、`doneIfUnchanged`、`keepsShape` 選填；`keepsShape` 表示這個操作不改形狀，換材質就是，擁有者不會為它先拿掉選取圖層的網格），再用 `registerOp('名稱', impl)` 登記。引擎、預覽、擁有者、歷史、名牌更新都不必知道它是什麼。

1. 新增 `src/core/edit/<名稱>.ts`，寫 `OpImpl`。`unit` 是產生器，每次迴圈用 `due()` 判斷要不要 `yield`（讓出）。可參考最簡單的 `src/core/edit/material.ts`（換材質；它第一次被呼叫時先建好「標記 → 磚清單」，多選時不必每個標記都掃全部的磚），或練習用的削皮 `scripts/checks/practice.ts`（整個操作只在這個檔案裡）。
2. 在 `src/core/edit/builtin.ts` 加一行 `registerOp(...)`（練習用的操作則在檢查裡自己登記）。
3. 要讓畫面能送出它：`src/core/types.ts` 的 `PushOp` 加一種形狀（`kind` 與它要的欄位；畫面端的 `Op` 就是 `PushOp`）。推拉類的名稱放在 `MoveKind`（`'push' | 'translate'`），`PushOp`、試算（`ProbeQuery`）、預覽（`PreviewQuery`）都用它，傳輸的型別寫錯字編譯會擋；核心內部的 `MoveOp.kind` 仍是字串，用 `registerOp` 的名稱對應。`src/pages/Section3D/useEditOps.ts` 產生對應的操作；說明文字在 `src/pages/Section3D/stepWords.ts`。
4. 補檢查：至少在 `scripts/checks/` 加「預覽＝直接套用」與「增量名牌＝從頭重建」的案例（可仿 `scripts/checks/practice.ts`）。新增指紋要放進 `scripts/golden/` 新檔，**不能改舊的**。

### 加一種請求

1. 在 `src/core/worker/protocol.ts` 的 `Api` 加一行 `名稱: { req: ..., res: ... }`（沒有內容的請求 `req` 寫 `null`）。
2. 在同一個檔案的 `KIND` 表標明它是 `'write'` 還是 `'read'`。
3. 在 `src/core/worker/owner.ts` 的 `handlers` 加處理函式。少一個或型別不符，編譯不過（`npm run typecheck`）。
4. 在 `src/core/client.ts` 加一個方法，用 `this.call('名稱', payload)` 送出，並處理座標換算。
5. 收到沒登記的請求名稱，`owner.ts` 的 `run` 會用 `Object.hasOwn` 判斷後丟「未知的請求」。
6. 寫入類請求會依序排隊、可被取消；唯讀類在讓出點插隊。若請求要算很久，要在處理函式裡用 `queue.yieldPoint(id)` 讓出，並回報進度。

## 7. 開關與測試掛鉤

`src/` 裡的環境變數**只在** `src/core/flags.ts`、`src/core/testHooks.ts` 讀一次；其他地方一律讀這兩個物件。腳本（`scripts/`、`bench/`）自己另有環境變數，例如 `CHECK_TIMING`、`THREADS_ONLY`（只跑 `check threads` 的 `early` 或 `verify` 幾項）、`THREADS_REPEAT`（重複幾次找時序問題）、`VOXEL_CHECK_HELPERS`。

`src/core/flags.ts` 的 `flags`：

| 欄位 | 預設 | 意思 |
|---|---|---|
| `batch` | 開 | 單選的外推、內縮、平移，一段可以是好幾格。`check edit` 會開／關雙跑 |
| `batchAssert` | 關 | 斷言模式：每一段做完用逐格路徑重做比對（很慢）。`check edit` 的分段案例會打開 |
| `earlyMain` | 開 | 交易提交後主圖層先排網格。`VOXEL_EARLY_MAIN=0` 關掉 |
| `helperDepth` | 8 | 每個幫手同時最多交幾個工作。`VOXEL_HELPER_DEPTH` 改 |
| `pumpMs` | 8 | 同一輪事件迴圈裡準備幫手輸入的時間上限（0＝不限）。`VOXEL_PUMP_MS` 改 |
| `structVerify` | 瀏覽器開、Node 關 | 名牌閒置時對答案。`VOXEL_STRUCT_VERIFY=1` 在 Node 打開；`check struct` 會打開 |
| `structVerifyIdleMs` | 2000 | 閒置多久才開始對答案。`VOXEL_STRUCT_VERIFY_IDLE_MS` 改 |
| `votePairs` | 開 | 投票用成對的路徑；`check struct` 的投票對照會關掉它走逐格路徑 |

`src/core/testHooks.ts` 的 `testHooks`（正常執行都是停用的值）：

| 欄位 | 意思 |
|---|---|
| `failStructsAt` | 名牌更新跑到第幾個階段時丟例外（只丟一次，-1＝不丟）。`VOXEL_FAIL_STRUCTS_AT` 設定；`check threads` 用來驗「提交中途出錯」 |
| `onVotes` | 每次投票之後收到投票結果，給成對與逐格路徑對照用；`check struct` 用 |

其他只給檢查與量測用的環境變數：`VOXEL_CHECK_HELPERS`（`check threads` 的幫手數）。

## 8. 怎麼驗證與量測

### `npm run verify`

一個指令跑完所有把關（`package.json`）：`typecheck`（`tsc -b` 加上 `tsconfig.scripts.json`，連 `scripts/` 也檢查）→ `lint`（ESLint，含上面的分層規則，`--max-warnings 0`）→ `vite build` → `npm run check`（全部檢查，約 5 分鐘）。**任何一步失敗都不要提交。** 只改文件或註解時，跑 `npm run typecheck`、`npm run lint` 與 `npm run check -- docs` 就夠。

### `npm run check -- <名稱>`（`scripts/check.ts`）

不加名稱＝全部。每個檢查保護什麼：

| 名稱 | 保護什麼 |
|---|---|
| `store` | 建磚與讀回、交易、引用計數與不變量、復原重做、兩種資料池 |
| `edit` | 固定案例指紋、預覽＝直接套用、整排同材質摘要、照變化點寫入＝參考實作、分段開＝關 |
| `struct` | 增量名牌＝從頭重建、自動修正、對答案抓得到壞掉的名牌、成對投票＝逐格投票 |
| `mesh` | 單位面、增量重建網格＝全量、切面、射線、選取描邊 |
| `threads` | 真的擁有者與幫手（Node worker_threads）：複製／共用 × 幫手 1／4 個逐步相同、取消與讓出期間的查詢、提早畫主圖層、閒置對答案、提交中途出錯 |
| `golden` | 固定案例的指紋（`scripts/golden/`）。`--write` 只寫還不存在的檔案，已存在的不覆寫 |
| `ui` | 前端不依賴 React 的邏輯（拖拉預覽狀態機） |
| `practice` | 新增一種操作（削皮）只需要一個檔案 |
| `docs` | 這份文件與 README 提到的檔案路徑都存在 |

### `CHECK_TIMING`

少數檢查有時間的門檻（例如讓出期間最慢的查詢回覆要在幾毫秒以內，量的是實際花的秒數）。時間和機器核心數有關，所以預設只印出 `⚠` 標記、不算失敗；設 `CHECK_TIMING=strict`（例如 `CHECK_TIMING=strict npm run check -- threads`）才會算失敗。改到讓出或查詢延遲的程式時，用 `CHECK_TIMING=strict` 跑一次 `check threads`（在 2 核機器或幫手數設成 1 時尤其要跑）。

### 指紋的規則

`scripts/golden/` 的指紋是「結果不變」的證據。**只能新增，不能重新產生。** 新的案例或新的操作寫進新檔案；舊檔案不要動。重構時指紋對不上，就是改壞了，不是指紋該更新。

### `npm run bench -- <子命令>`（`scripts/bench.ts`、`scripts/bench-drag.ts`）

在 Node 裡量測，結果寫到 `bench/results/`。常用參數：`--reps n`（重複次數，取中位數）、`--demo 2`（複雜範例）、`--tag 名稱`（結果檔名）。

| 子命令 | 量什麼 |
|---|---|
| `step` | 每個操作的規則時間、提交、名牌、歷史各花多少 |
| `yield` | 一步的相鄰兩次讓出的最長間隔（讓出越短，查詢與取消越快回覆） |
| `mesh` | 網格重建（全量與一步之後的增量） |
| `segments` | 分段切得準不準（預測的段數和實際換排的位置） |
| `stable` | 名牌更新的穩定度：同一個操作連做 14 次、各階段每次的時間 |
| `drag` | 真的擁有者與幫手：模擬一次拖曳（手停才送 vs 每格都送） |
| `commit` | 真的擁有者與幫手：直接 `apply` 一步，量回覆與主圖層網格送齊的時間 |

筆電上的量測用量測頁：`npm run build && npm run preview`，打開 `/bench/`（`bench/index.html`、`bench/main.ts`）。目標筆電目前沒有量測資料，容器的數字（`bench/results/`）只看比例。

## 9. 已知的限制

- **規則會把整排推到內容的邊緣。** 外推時跟著動的那一段一路走到內容邊緣（不會中途停下），所以大模型上一步改到的體素很多、會比較慢；而且跟著動的結構如果只有一部分對到被推的面，只有那一部分會動，結構會出現高低不平的階梯。
- **一格只能有一種材質。** 沒有混合比例；`.vti` 若是每種材質一個比例陣列，載入時每格取比例最大的那一種。
- **目標筆電尚未量測。** 所有秒數都來自容器（2 核或 4 核的雲端機器、Node），只有比例有意義；`flags` 裡的預設值（幫手先領的個數、準備輸入的時間上限）還沒有用目標機器驗證。
- **切面 `src/core/mesh/slice.ts` 與 `client.slice` 畫面沒有用**（2D 編輯已拿掉），只有檢查腳本與指紋在用，保留是為了之後要加回 2D 不必重寫。
- **沒有自動測試流程**（沒有 `.github/`）：推上去前要自己跑 `npm run verify`。

## 10. 三個常見問題的快速答案

**一步編輯經過哪些檔案？** 見第 3 節。簡述：`src/pages/Section3D/previewDrag.ts` → `src/pages/Section3D/useCommitQueue.ts`（放開時的提交）→ `src/core/client.ts` → `src/core/worker/owner.ts`（`apply`、`finishCommit`、`afterStep` 串起整條流程）→ `src/core/worker/preview.ts` → `src/core/edit/session.ts` → `src/core/edit/engine.ts`（規則在 `src/core/edit/unit.ts`、`src/core/edit/cuts.ts`、`src/core/edit/batch.ts`）→ `src/core/doc.ts`（交易）→ `src/core/store/txn.ts` → `src/core/worker/meshes.ts`（提早畫）→ `src/core/struct/update.ts`（名牌）→ `src/core/history/history.ts`（歷史）→ `src/core/worker/publish.ts`（發布）→ `src/core/worker/verifier.ts`（閒置對答案）。

**加一種操作要改哪裡？** 見第 6 節。核心只要新增一個 `src/core/edit/<名稱>.ts`，並在 `src/core/edit/builtin.ts` 登記；要讓畫面能用，再加 `src/core/types.ts`、`src/pages/Section3D/useEditOps.ts`、`src/pages/Section3D/stepWords.ts`；最後補檢查。

**改了規則之後要跑哪些檢查？** 先跑 `npm run check -- edit`（分段開＝關、預覽＝直接套用、固定案例）、`npm run check -- golden`（指紋，不准重產）、`npm run check -- struct`（名牌＝從頭重建）；規則會影響讓出與回覆時間時加跑 `npm run check -- threads`；然後 `npm run verify` 跑完整把關。熱路徑的改動還要用 `npm run bench -- step --reps 5` 比對改前改後，規則時間不要慢超過 5%。
