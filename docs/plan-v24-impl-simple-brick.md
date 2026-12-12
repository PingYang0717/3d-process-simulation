# Plan v24：簡化版的實作計畫（磚塊倉庫＋只做拖拉）

這份文件把 `plan-v23-brick-core.md` 變成可以直接照著寫程式的工作包：每一包動哪些檔案、函式長什麼樣、做完怎麼確認。v23 講「為什麼」與目標數字，這份只講「怎麼做」。

## 0. 做完的樣子

- 畫面上只剩拖拉：推拉一面、整塊平移（含多選、即時預覽、復原重做、全部還原、改了哪些）。固定相關的介面全部拿掉。
- Worker 裡的資料換成磚塊倉庫；主執行緒不再保存任何整個模型大小的陣列。
- 模型沒有邊界，不再補外圍空氣。
- 換材質與匯出留在最後一包。

### 和 v23 相比，實作上再簡化的四件事

| v23 的寫法 | 這份的做法 | 理由 |
|---|---|---|
| 設計一套全新的前端介面 | 保留現在的 Worker 請求形狀，只換掉後面的實作 | 前端的網格本來就是用 `chunks`、`layer` 向 Worker 要的，`views.tsx` 的網格部分幾乎不用改 |
| 精簡頂點格式 | 先輸出現有的 `MeshData` 格式 | 範例合併後只有約 8 千個矩形，頂點格式不是瓶頸 |
| 新舊核心用網址參數切換 | 不做執行期開關；舊核心只留給對照腳本用 | `editor.ts` 的新舊邏輯差太多，並存的分支比重寫還費工；要退回就用 git |
| 一開始就有幫手 Worker | 先用單一 Worker 做對，平行放在 W7 | 平行只是加速，不影響正確性 |

## 1. 檔案的去留

```
src/core/                       新增（純邏輯，可在 Node 執行）
  types.ts                      Vec3、Box、常數
  store/table.ts  pool.ts  txn.ts  build.ts
  history/history.ts  diff.ts
  struct/local.ts  graph.ts  names.ts
  edit/overlay.ts  rows.ts  engine.ts  probe.ts
  mesh/greedy.ts  chunks.ts  slice.ts  pick.ts  handles.ts
  worker/core.ts  worker.ts     取代 volume/workerCore.ts、worker.ts
  client.ts                     取代 volume/client.ts
scripts/
  run.mjs                       用 esbuild 打包後以 Node 執行
  ref.ts                        把舊核心包成對照
  check.ts                      對照腳本（store｜struct｜edit｜mesh）
  bench.ts                      重寫
```

| 現有檔案 | 處置 |
|---|---|
| `src/volume/volume.ts`、`kernel.ts`、`ops.ts`、`scope.ts` | 保留到 W8，只給 `scripts/ref.ts` 與範例資料用；W8 時把還在用的（材質表、範例、`Comp` 型別）搬到 `src/core/` |
| `src/volume/vti.ts`、`zip.ts`、`report.ts` | 保留，Worker 繼續用 |
| `src/volume/apply.ts`、`patch.ts`、`preview.ts`、`previewMesh.ts`、`probe.ts`、`chunks.ts`、`meshBuilder.ts`、`progress.ts`、`workerCore.ts`、`worker.ts`、`client.ts` | W5 起前端不再引用，W8 刪除 |
| `src/pages/Section3D/pick.ts` | W5 刪除，連同 `three-mesh-bvh` |
| `src/pages/Section3D/LockUi.tsx` | W0 刪除 |
| `src/pages/Section3D/handles3d.ts` | 掃描的部分搬到 `core/mesh/handles.ts`，畫箭頭的部分留著 |
| `src/pages/Section3D/changes.ts` | 比對的部分搬到 `core/history/diff.ts`，文字的部分留著 |

## 2. 關鍵設計

### 2.1 座標與顯示視窗

核心的座標是整數，可以是負的。前端現在到處假設座標是 `0..X-1`，全部改掉太多，所以加一個**顯示視窗**：

- 視窗＝原始模型的外框四周各加 24 格，再和目前內容的外框（各加 8 格）取聯集。
- 前端看到的座標＝核心座標減掉視窗的起點。前端仍然看到一個 `{X, Y, Z}` 的範圍，座標不會是負的。
- 內容長出視窗時，Worker 在這一步的結果裡回報新的視窗。視窗的起點有變時，轉接層把游標位置與相機目標平移同樣的量，畫面不會跳。
- 3D 網格的頂點用核心座標，整組掛在一個以「負的視窗起點」為位置的群組下面。
- 轉換只發生在 `src/core/client.ts` 一個地方。

### 2.2 Worker 協定

沿用現在的訊息形式（`{id, type, req}`、進度、取消）。請求種類的變化：

| 請求 | 變化 |
|---|---|
| `load` | 送進稠密陣列，Worker 建磚。回 `{version, view, counts}`，不再回名牌陣列 |
| `vtiDecode`、`npyDecode` | 解碼結果留在 Worker 直接建磚，只回尺寸與資訊 |
| `structs`（新） | 結構可用時回清單；之後每一步的結果會帶清單的變化 |
| `chunks` | 請求不變，多一個 `book: 'base'｜'cur'`；`k` 改成網格塊座標的編碼 |
| `layer` | 過濾條件從結構的編號改成結構的 key |
| `slice`（新） | `{book, axis, at, keys, preview}` → `{w, h, mats, sel, diff}`，各是一張切面大小的陣列 |
| `pick`（新） | `{origin, dir, hidden, max}` → 沿射線最多 8 個命中，各帶體素、法線、材質、結構 key |
| `handles`（新） | `{key, anchor}` → 六個面的箭頭位置 |
| `probe` | 回 `{follow, vanishAt}`；不再算「最多幾格」 |
| `apply` | 只送 `op`。回 `StepResult`（下面），不再回補丁陣列 |
| `undo`、`redo`、`reset`（新） | 回 `StepResult` |
| `preview` | `{keys, kind, dir, n, seq, cap}` → `{seq, done, stop, box, mesh}`；Worker 保留這次拖拉的暫存層 |
| `changes`（新） | 回「改了哪些」的清單 |
| `export`、`exportMeta`、`vtiInspect`、`vtiDrop` | 不變 |
| `fork`、`put`、`comps`、`drop`、`derive`、`diff`、`diffBox`、`count`、`mesh` | 刪除（都是為了同步兩邊的陣列） |

```ts
interface StepResult {
  version: number;
  view: Box;                       // 顯示視窗（核心座標）
  done: number;                    // 實際做了幾格
  stop: { why: 'self' | 'min'; key?: string } | null;
  filled: number; pushed: number; removed: number;
  structs: { removed: string[]; upserted: Comp[] };
  counts: Float64Array;            // 各材質格數
  diffCount: number;
  diffBox: Box | null;
  undoable: number; redoable: number;
}
```

排程：`apply`、`chunks`、`layer` 維持 generator，每 8 毫秒讓出一次。`worker.ts` 現在在 generator 跑的時候把後到的請求全部排隊；改成 `pick`、`slice`、`handles`、`structs` 這四種唯讀請求可以在讓出時插隊，讀的是上一個已提交的磚表。

### 2.3 倉庫與歷史

```ts
// store/table.ts
interface BrickTable { origin: Vec3; size: Vec3; cells: Int32Array }   // >=0 槽位；<0 整塊同材質 = -v-1
function brickAt(t: BrickTable, bx: number, by: number, bz: number): number;   // 表外回 -1（空氣）
function get(p: Pool, t: BrickTable, x: number, y: number, z: number): number;
function readRow(p: Pool, t: BrickTable, axis: 0|1|2, u: number, w: number, from: number, to: number, out: Uint8Array): void;
function readBox(p: Pool, t: BrickTable, box: Box, out?: Uint8Array): Uint8Array;
function contentBox(t: BrickTable): Box | null;

// store/pool.ts：4 MB 一片，1,024 個槽位；free list；每個槽位一個引用計數
class Pool { alloc(): number; data(slot: number): Uint8Array; retain(slot: number): void; release(slot: number): void; used(): number }

// store/txn.ts
class Txn {
  constructor(pool: Pool, base: BrickTable);
  set(x: number, y: number, z: number, m: number): void;
  writeRow(axis: 0|1|2, u: number, w: number, from: number, data: Uint8Array): void;
  commit(): { table: BrickTable; changes: BrickChange[] };
  abort(): void;
}
interface BrickChange { brick: Vec3; before: number; after: number }

// store/build.ts
function buildTable(pool: Pool, dims: Vec3, data: Uint8Array): BrickTable;

// history/history.ts
interface Scenario { base: BrickTable; cur: BrickTable; undo: Step[]; redo: Step[]; version: number }
interface Step { changes: BrickChange[]; structPatch: StructPatch; bytes: number; note: unknown }
function pushStep(s: Scenario, pool: Pool, table: BrickTable, step: Step): void;
function undo(s: Scenario, pool: Pool): Step | null;
function redo(s: Scenario, pool: Pool): Step | null;
function resetStep(s: Scenario, pool: Pool): Step;      // 目前與原始所有不同的磚，本身可以復原
```

規則照〈指導〉第 4、5 節，實作時特別留意三點：

- `commit()` 要做正規化：新內容 4,096 格全部相同就改記成整塊同材質；和舊內容完全相同就不列入 `changes`。
- 表要擴大時配新表、搬舊內容；磚表一律當成不可變的值。
- 復原的記憶體上限 256 MB，至少保留最近一步。

### 2.4 兩層名牌

```ts
// struct/local.ts
function labelBrick(data: Uint8Array): { local: Uint8Array; frags: { mat: number; count: number; box: Box }[] };

// struct/graph.ts
class Structures {
  build(pool: Pool, t: BrickTable): void;                                  // 載入時全量
  update(pool: Pool, before: BrickTable, after: BrickTable, changes: BrickChange[], moved: MoveHint | null): StructPatch;
  revert(patch: StructPatch): void;  reapply(patch: StructPatch): void;    // 復原、重做
  structAt(pool: Pool, t: BrickTable, x: number, y: number, z: number): number;   // -1＝空氣
  bricksOf(structId: number): Iterable<Vec3>;
  list(): Comp[];
}
```

- 磚內名牌掛在槽位上，第一次用到才算。同一個槽位被多張表共用時名牌也共用。
- `update` 照〈指導〉6.5 的九個步驟。
- 名稱延續搬自 `volume.ts` 的 `nameByVotes`：先讀懂它的票數與認領規則，再改成以片段為單位。這裡的結果要和舊核心相同，對照腳本會比名稱。
- 初次命名照 `nameComponents`：`key` 是 `c` 加上建立序號，序號的順序要和 `labelComponents` 相同，也就是依每個結構「掃描順序（z、y、x）最前面的那一格」排序；顯示名稱的序號依（材質、外框的 x0、z0）排序。
- `seed` 現在是陣列的索引，改成核心座標的一格。
- 結構清單沿用現有的 `Comp` 型別（`key`、`label`、`mat`、`count`、`bbox`、`seed`），前端的清單與面板不用改。

### 2.5 推拉引擎

```ts
// edit/overlay.ts：這一步碰過的磚的可寫複本，外加選取遮罩
class Overlay {
  constructor(pool: Pool, base: BrickTable);
  get(x, y, z): number;  set(x, y, z, m): void;
  readRow(axis, u, w, from, to, out): void;  writeRow(axis, u, w, from, data): void;
  sel(id: number): SelMask;                 // 只蓋住該結構所佔的磚，每格 1 B，跟著資料移動
  checkpoint(): number;  rollback(cp: number): void;
  changedBox(): Box | null;
  flushTo(txn: Txn): void;
}

// edit/engine.ts
interface PushOp { kind: 'push' | 'translate'; keys: string[]; dir: Vec3; n: number }   // push 的 n 可以是負的（內縮）
function* runOp(ov: Overlay, st: Structures, op: PushOp, from = 0): Generator<Progress, EngineReport>;
```

一格的做法（`edit/rows.ts`，規則見 v23 第 3 節，來源是 `volume.ts` 的 `pushCuts`、`grow1`、`shrink1`）：

```
unit(結構 S, 軸 a, 方向 s, 外推或內縮):
  1. 找切口：只掃 S 所佔的磚裡、有選取遮罩的排，取沿 s 最外側那一格
     順便沿每一排往外走到「再碰到 S」或內容外框為止，記下出現過的非空材質 F
  2. 找旁邊的排：從最外側的切口開始，在切口那一層往四個方向找
     條件：材質在 F 裡、不是 S、這一排還沒有切口
  3. 外推：對每一排，從切口外一格往外走到「再碰到 S」或內容外框外一格
       記下最外面那一格空的 W
       沒有空的而且碰到 S → 整面不做，回報 self
     全部的排都可以，才逐排寫入：切口外一格到 W 整段往外移一格，切口外一格補上切口的材質
     選取遮罩在結構的排上跟著長一格
  4. 內縮：對每一排，切口外到最外面那格空的之間整段往內移一格；
       碰到 S 而中間沒有空的 → 空出來的那格變空氣
     選取遮罩在結構的排上少一格；結構一格都不剩 → 回報 min
平移一格 = 外推(s)；成功才做 內縮(-s)
多格 = 每格先 checkpoint，做不到就 rollback 並停下
多選 = 每格依序對每個結構做，任何一個做不到就整格 rollback
```

實作要點：

- 「內容外框外一格」取代現在的「模型邊界」。外框外永遠是空氣，所以每一排一定找得到 W，除非先碰到 S。
- 讀排用一條重複使用的緩衝。寫回時只寫有變的那一段。
- 排的掃描順序要和 `pushCuts` 相同（結構的排在前，旁邊的排依找到的順序），因為「一排取最先走到的那一層」和順序有關。
- 第 3 步一定要先全部檢查再寫入，不能邊檢查邊寫。
- 空洞（254）和空氣一樣算空的。

### 2.6 網格、切面、點選、箭頭

- `mesh/greedy.ts`：輸入一個網格塊加外面一圈的顯示碼（34³），輸出現有的 `MeshData`。只在「這一格要畫、鄰居不畫」時產生面。合併的做法搬自 `chunks.ts` 的 `greedyMeshChunk`，把「兩種材質相鄰兩面都畫」那個分支拿掉。
- `mesh/chunks.ts`：決定哪些網格塊要重建（換掉的磚所在的網格塊，貼著邊界時加上隔壁）；整塊同材質而且六個鄰居也一樣的網格塊直接跳過。
- 圖層：選取層的顯示碼＝這一格屬於選到的結構才算要畫；其餘做法相同。
- `mesh/slice.ts`：一張切面的材質、是否選到、是否與原始不同，三個陣列。`preview` 為真時讀暫存層。
- `mesh/pick.ts`：射線先在磚的層級前進，整塊空氣或整塊被隱藏的磚一次跨過；進到一般的磚再逐格前進。碰到之後繼續往前，每換一個結構記一個命中，最多 8 個。
- `mesh/handles.ts`：搬自 `handles3d.ts` 的 `surfaceHandles`，把「讀名牌陣列」換成「讀該結構所佔的磚的選取遮罩」。

## 3. 工作包

每一包一個以上的提交；每一包結束時 `npm run typecheck` 與 `npm run build` 要過，畫面要能用。

### W0 減法與基準

1. 拿掉固定：刪除 `LockUi.tsx`；`editor.ts` 的 `lockMap`、`locks`、`setLock`、`lastKeep`、`editKeys` 的過濾；`ActionPanel.tsx` 的固定提示與「會帶動誰」旁邊的鎖；`StructureList.tsx` 的鎖；`views.tsx` 的 `lockBoxes`；右鍵選單只留換材質。`Op` 不再帶 `locks`。
2. 新增 `scripts/run.mjs`（esbuild 打包到暫存檔後用 Node 執行）與 `package.json` 的 `check`、`bench` 兩個指令。
3. 新增 `scripts/ref.ts`：`refLoad(vol)`、`refApply(state, op)`、`refDump(state)`（回整個材質陣列、每格的結構 key、結構清單）。內部直接呼叫 `applyOpInPlace`，外圍空氣加到 64 格。
4. 重寫 `scripts/bench.ts`：`load`、`step`、`memory` 三個子命令，先只量舊核心，結果寫到 `bench/baseline.json`。基準操作：Poly 外推 1 格、fin 外推 1 格、fin 平移 1 格、fin 側面外推 3 格。

**完成的判斷**：畫面上沒有任何固定相關的東西，推拉與平移照常；`npm run bench -- step 3` 印出和 v23 第 2.2 節同量級的數字。

### W1 倉庫與歷史

1. `core/types.ts`、`store/pool.ts`、`store/table.ts`、`store/build.ts`、`store/txn.ts`。
2. `history/history.ts`（先不含結構，`structPatch` 留空）。
3. `scripts/check.ts store`：
   - 兩個範例（原尺寸與放大 3 倍）建磚後 `readBox` 取回，和原陣列相同。
   - 固定種子隨機寫 2,000 次（含負座標、寫到表外），每 100 次提交一次；每次提交後檢查五條不變量，並和一份同步維護的稠密陣列比對。
   - 復原到底等於原始；全部重做等於復原前；最後丟掉所有步驟，資料池的用量回到只剩原始。

**完成的判斷**：`npm run check -- store` 全過；`npm run bench -- memory 3` 顯示材質資料約 20 MB。

### W2 兩層名牌

1. `struct/local.ts`、`struct/graph.ts` 的 `build` 與查詢、`struct/names.ts` 的初次命名。
2. `scripts/check.ts struct`：兩個範例的格子分組與 `labelComponents` 相同；結構的名稱、格數、外框與 `initialLabeled` 相同。

**完成的判斷**：`npm run check -- struct` 全過；放大 3 倍的範例全量建立在 2 秒內（單核）。

### W3 推拉引擎

風險最高的一包。順序是：先單一結構的一格，再多格，再平移，再多選，最後名牌的增量更新。

1. `edit/overlay.ts`、`edit/rows.ts`、`edit/engine.ts`。
2. `struct/graph.ts` 的 `update`、`revert`、`reapply`；`struct/names.ts` 的名稱延續；`history` 接上 `structPatch`。
3. `history/diff.ts`：與原始不同的磚的集合、差異格數、差異外框、「改了哪些」。
4. `scripts/check.ts edit`：
   - 先跑 v23 第 2.4 節的八個固定案例。
   - 再跑隨機操作：推拉、內縮、平移、多選，固定種子，兩個範例各 200 步。每一步之後比對材質陣列、格子分組、結構名稱、`done`、`stop.why`。
   - 每 20 步做一次「復原 5 步再重做 5 步」，再比一次。
   - 隨機要刻意包含：縮到消失、切成兩半、兩個結構合併、被自己擋住（挑有凹口的結構往凹口推）。
   - 失敗時印出種子與第幾步，並把那一步前後的差異外框印出來。
5. `scripts/bench.ts step` 加上新核心，輸出 v23 第 7 節要的欄位（讀了幾格、改了幾格、換了幾塊磚、重走的片段數、各階段毫秒、復原紀錄大小）。

**完成的判斷**：`npm run check -- edit` 全過；`npm run bench -- step 3` 的三個基準操作達到 v23 第 7 節的預算，沒達到的逐項寫出原因。

### W4 網格、切面、點選、箭頭

1. `mesh/greedy.ts`、`mesh/chunks.ts`、`mesh/slice.ts`、`mesh/pick.ts`、`mesh/handles.ts`。
2. `scripts/check.ts mesh`：
   - 每個網格塊的網格展開成單位面，和逐格暴力列舉相同（主模型、隱藏兩種材質、選取層各一次）。
   - 切面與 `readBox` 取出的同一層相同。
   - 隨機 1,000 條射線，命中的體素序列和在稠密陣列上逐格前進的結果相同。
   - 箭頭位置和 `surfaceHandles` 相同。

**完成的判斷**：`npm run check -- mesh` 全過；放大 3 倍的範例全量網格在 1.5 秒內（單核）。

### W5 接上畫面

分兩個提交。第一個做完時畫面可以檢視與選取但不能編輯，所以兩個提交要一起推。

**W5a 檢視與選取**

1. `core/worker/core.ts`、`worker.ts`：`load`、解碼、`structs`、`chunks`、`layer`、`slice`、`pick`、`handles`。唯讀請求可以插隊（2.2）。
2. `core/client.ts`：`call`、取消、版本號、顯示視窗的座標轉換（2.1）。
3. `editor.ts`：
   - 刪掉 `Buffers`、`book.buf`、`spare`、`own()`、閒置複製、`selMask`、`stepInPlace`。
   - 狀態改成 `version`、`view`、`comps`、`counts`、`diffCount`、`diffBox`。對外的 `vol` 只剩 `{X, Y, Z}`。
   - `loadVolume` 不再呼叫 `padVolume`，不再自己命名結構；結構可用之前 `comps` 是空的，選取相關的操作先停用。
   - `pickVoxel` 改成吃結構 key。
4. `views.tsx`：
   - `chunks`、`layer` 的呼叫換到新的 `client`，`layer` 的過濾條件改送 key。網格掛到帶位移的群組下。
   - 點選與滑過改成 `await pick(...)`，每個畫格最多送一次，只採用最新的回覆。`hitsAlong` 直接用回傳的命中清單。刪掉 `pick.ts` 與加速結構的建立。
   - 相機距離改用 `view`，拿掉 `PAD`。
5. `drawSlice.ts`、`SliceView`、`SliceZoom.tsx`：改吃 `slice` 的結果。切面位置或版本號改變時重新要一張；回覆到達前先留著上一張。
6. `index.tsx`：箭頭位置改成 `await handles(key, anchor)`。
7. `UploadPanel.tsx`：解碼後不再把陣列拿回主執行緒。

**W5b 編輯**

1. Worker 的 `apply`、`undo`、`redo`、`reset`、`changes`、`probe`。
2. `editor.ts`：`commitOne` 只送 `op`，收到 `StepResult` 後更新狀態；`hist` 只留每一步的文字說明；`undo`、`redo`、`resetAll` 各是一個請求；`describe` 用 `stop.key` 找名稱。
3. `ActionPanel.tsx`：試算只顯示「會帶動誰」與「縮幾格會消失」；沒被擋時不顯示上限。
4. `ChangeList.tsx`：改吃 `changes` 的結果。
5. 拖拉先用最簡單的做法：放開才送 `apply`，拖的時候只移動箭頭與外框線。即時預覽在 W6。
6. 右鍵的換材質先隱藏，W8 接回。

**完成的判斷**：

- 手動走一遍：載入兩個範例與一個上傳檔、旋轉、三張切面、隱藏材質、選取、連點選到後面的結構、推拉、平移、多選、復原、重做、全部還原、改了哪些、看原始。
- 把一個面連續外推超過 30 格，確認不會被擋，切面與 3D 都跟著長大。
- 瀏覽器的記憶體：放大 3 倍的範例，分頁的 JS 記憶體在 400 MB 以內（現在約 1.6 GB）。
- 主執行緒沒有超過 50 毫秒的長工作（載入時的網格上傳除外，W7 處理）。

### W6 即時預覽

1. Worker 的 `preview`：同一次拖拉沿用暫存層，從第 n 格到第 n+1 格只多做一格，往回拖就 `rollback`。`apply` 帶 `fromPreview` 時直接提交這個暫存層。
2. 預覽網格：改動外框在 40 萬格以內時，用「倉庫加暫存層」對外框建網格回傳；超過就只回外框。沿用 `views.tsx` 現有的挖洞畫法。
3. `SlicePreviewLayer.tsx`：拖拉時用 `slice` 的 `preview` 選項重新要切面。
4. `index.tsx` 的 `live2` 流程保留，請求的內容換成新的。

**完成的判斷**：拖 Poly 的面時每一格都有即時網格；拖 fin 時外框線跟得上手，放開後的結果和預覽最後一格相同；`bench` 新增的「拖到第 10 格」每多一格在預算內。

### W7 平行與內顯

1. 幫手 Worker：`chunks` 的全量建立、載入時的磚內標記與建磚分批派出去。資料用複製後轉移的方式傳遞。幫手數＝核心數減 2，最少 1、最多 4。
2. 載入順序：建磚完成就先出網格，結構在背景完成後送 `structs`。
3. `views.tsx`：收到大量網格塊時分批建立繪圖緩衝，每個畫格最多 4 毫秒。
4. 畫質：連續 5 個畫格超過 33 毫秒就降一級（解析度倍率 1.5 → 1.25 → 1；再關掉抗鋸齒），閒置 1 秒後回復。

**完成的判斷**：幫手 1 個與 4 個時，`check mesh` 與 `check struct` 的結果相同；在目標筆電上拖拉時不低於每秒 30 格；載入到看得到 3D 在 2 秒內。

### W8 收尾

1. 換材質：對結構所佔的格子寫入新材質，走同一套交易、名牌更新、歷史。右鍵選單接上。
2. 匯出：逐層從磚組出資料交給現有的編碼；範圍用目前內容的外框。
3. 刪除不再使用的舊檔（第 1 節的表），把還在用的搬到 `src/core/`。`scripts/ref.ts` 需要的舊邏輯搬到 `scripts/ref/` 下，不進打包。
4. 更新 README 的「大陣列」一節與操作說明。

**完成的判斷**：換材質與匯出的結果和對照相同；`npm run build` 的輸出裡沒有舊核心；`check` 四個子命令全過。

## 4. 每一包交付時要附的東西

1. 這一包的 `check` 結果與 `bench` 結果檔（放在 `bench/` 下，檔名帶工作包編號）。
2. 改了哪些檔案；畫面的檔案逐一說明改了什麼。
3. 和這份計畫不同的地方與原因。
4. 還沒解決的問題。

## 5. 遇到問題時的處理

| 情形 | 處理 |
|---|---|
| 對照腳本某一步不同 | 先用種子重現，縮小到最少的步數；不可為了通過而改對照 |
| 舊核心的行為看起來是錯的 | 照舊核心做，另外記成問題回報 |
| 名稱延續和舊核心不同，但格子分組相同 | 先確認是不是票數相同時的先後順序；是的話回報，由人決定以誰為準 |
| 某個基準操作達不到預算 | 先看「讀了幾格／改了幾格」；比值超過 20 就是讀太多，從讀排時跳過整塊同材質的磚下手 |
| 查詢改成非同步後畫面有延遲感 | 確認每個畫格只送一次、只採用最新回覆；仍然不夠再考慮在主執行緒快取目前那三張切面 |

## 6. 不做

- 固定、被固定的結構擋住或壓薄。
- 預先計算「最多幾格」。
- 精簡頂點格式、共用記憶體模式、執行期的新舊切換。
- 多個情境並排、伺服器運算。
