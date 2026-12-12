# Plan v24：實作計畫（操作簡化、架構完整）

這份文件把 `plan-v23-brick-core.md` 變成可以直接照著寫程式的工作包：每一包動哪些檔案、函式長什麼樣、做完怎麼確認。v23 講「為什麼」與目標數字，這份只講「怎麼做」。

## 0. 原則

**簡化的只有操作，架構照〈指導〉做完整。**

| | 範圍 |
|---|---|
| 操作（簡化） | 只做拖拉：推拉一面、整塊平移，含多選、即時預覽、復原重做、全部還原、改了哪些。不做固定。換材質與匯出排在最後一包 |
| 架構（完整） | 磚塊倉庫與寫入時複製、快照與歷史、兩層名牌、暫存層、只畫外表面的網格與精簡頂點格式、擁有者 Worker 加幫手 Worker、複製與共用兩種模式、主執行緒不存體素、版本號與事件、驗證與量測 |

〈指導〉的六個地基決定全部實作，沒有一項延後成「之後再說」。和〈指導〉不同的只有三處，都列在第 7 節。

## 1. 架構總覽

```
主執行緒
  src/core/client.ts        非同步查詢、事件、版本號、顯示視窗的座標轉換
  畫面（既有）               只收網格、切面、清單；不持有體素與名牌
        |  訊息：請求、結果、進度、取消、事件
擁有者 Worker（唯一的寫入者）
  worker/owner.ts           排程：寫入依序；唯讀查詢可在讓出時插隊
  edit/                     暫存層、推拉引擎、試算、預覽工作階段
  struct/                   兩層名牌、結構清單、名稱延續
  history/                  原始、目前、復原、重做、與原始的差異
  store/                    磚表、資料池、交易
  mesh/planner.ts           哪些網格塊要重建、排優先順序、派工、推送結果
        |  工作：磚的複本（複製模式）或槽位編號（共用模式）
幫手 Worker × N（無狀態）
  worker/helper.ts          meshChunk、labelBricks、buildBricks、decode
```

每一層只透過下一層的公開介面取資料。`store`、`history`、`struct`、`edit`、`mesh` 是純邏輯，不碰 DOM 與 Worker，可以在 Node 裡直接執行。

## 2. 檔案的去留

```
src/core/
  types.ts                         Vec3、Box、常數
  store/     pool.ts  table.ts  txn.ts  build.ts
  history/   history.ts  diff.ts
  struct/    local.ts  graph.ts  names.ts
  edit/      overlay.ts  rows.ts  engine.ts  probe.ts  session.ts
  mesh/      faces.ts  greedy.ts  planner.ts  pick.ts  slice.ts  handles.ts  legacy.ts
  worker/    protocol.ts  transport.ts  owner.ts  helper.ts  pool.ts  jobs.ts
  client.ts
src/legacy/                        現有的 src/volume 與 src/pages/Section3D 原樣複製，?core=old 時載入
scripts/
  run.mjs  ref.ts  check.ts  bench.ts
bench/
  index.html                       在目標筆電的瀏覽器裡跑同一組基準操作
```

| 現有檔案 | 處置 |
|---|---|
| `src/volume/*`、`src/pages/Section3D/*` | W0 複製一份到 `src/legacy/` 凍結，當作對照與可切回的舊版；主線上的那一份逐包改寫 |
| `src/volume/vti.ts`、`zip.ts`、`report.ts` | 保留，改由幫手 Worker 的 `decode` 與擁有者的匯出使用 |
| `src/volume/` 其餘檔案 | W6 起主線不再引用，W9 刪除 |
| `src/pages/Section3D/pick.ts` 與 `three-mesh-bvh` | W6 刪除 |
| `src/pages/Section3D/LockUi.tsx` | W0 刪除 |
| `src/pages/Section3D/handles3d.ts`、`changes.ts` | 掃描與比對的部分搬進核心，畫箭頭與組文字的部分留著 |

## 3. 關鍵設計

### 3.1 座標與顯示視窗

核心的座標是整數，可以是負的。前端到處假設座標是 `0..X-1`，所以在轉接層加一個**顯示視窗**：

- 視窗＝原始模型的外框四周各加 24 格，再和目前內容的外框（各加 8 格）取聯集。
- 前端看到的座標＝核心座標減掉視窗的起點。前端仍然看到一個 `{X, Y, Z}` 的範圍。
- 內容長出視窗時，擁有者在這一步的結果裡回報新的視窗。起點有變時，轉接層把游標位置與相機目標平移同樣的量，畫面不會跳。
- 3D 網格的頂點用核心座標，整組掛在一個以「負的視窗起點」為位置的群組下面。
- 轉換只發生在 `src/core/client.ts`。

### 3.2 協定與事件

```ts
// worker/protocol.ts：只用可序列化的純資料，不依賴只有 Worker 才有的物件（之後可以換成遠端服務）
type Request  = { id: number; type: string; version?: number; payload: unknown };
type Response = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };
type Progress = { id: number; progress: { phase: string; done: number; total: number; cancellable: boolean } };
type Cancel   = { cancel: number };
type Event    =
  | { event: 'state';   version: number; voxelsReady: boolean; structsReady: boolean; view: Box }
  | { event: 'structs'; version: number; removed: string[]; upserted: Comp[] }
  | { event: 'meshes';  version: number; layer: LayerId; chunks: ChunkMesh[]; removed: number[]; final: boolean }
  | { event: 'summary'; version: number; counts: Float64Array; diffCount: number; diffBox: Box | null; undoable: number; redoable: number };

// worker/transport.ts：同一份擁有者與幫手的程式，可以跑在瀏覽器 Worker 或 Node 的 worker_threads
interface Port { post(msg: unknown, transfer?: Transferable[]): void; onMessage(fn: (msg: unknown) => void): void }
```

請求種類：

| 類別 | 請求 | 說明 |
|---|---|---|
| 寫入（嚴格依序） | `load`、`apply`、`undo`、`redo`、`reset` | 完成後發 `state`、`structs`、`summary`，網格由 `meshes` 陸續送達 |
| 顯示設定 | `setView` | `{book: 'base'｜'cur', hidden, selection: string[], chunkSize}`；改了之後由規劃器決定哪些網格塊要重建並推送 |
| 唯讀查詢 | `pick`、`slice`、`handles`、`structAt`、`changes`、`probe` | 可在寫入的規劃階段讓出時插隊，讀上一個已提交的版本 |
| 預覽 | `previewStart`、`previewTo`、`previewCancel` | 見 3.6；`apply` 帶 `fromPreview` 時直接提交預覽的暫存層 |
| 檔案 | `inspect`、`decode`、`export` | 解碼在幫手上做，結果留在 Worker 直接建磚 |

- 網格是**推送**的，不是前端來要的。前端只說「我現在要看什麼」（`setView`），之後收 `meshes` 事件。
- 每個事件與結果都帶版本號。前端收到比目前舊的就丟掉。
- 帶 `version` 的請求如果不是擁有者目前的版本，回錯誤 `stale`。

### 3.3 倉庫與歷史

```ts
// store/pool.ts：4 MB 一片（1,024 個槽位）。可用時配成 SharedArrayBuffer，否則 ArrayBuffer
class Pool {
  readonly shared: boolean;
  alloc(): number;  data(slot: number): Uint8Array;
  retain(slot: number): void;  release(slot: number): void;      // 引用計數；降到 0 才回收
  hold(jobId: number): void;  unhold(jobId: number): void;        // 共用模式：有工作在讀時，釋放的槽位先進等待區
  slabs(): ArrayBufferLike[];  onNewSlab(fn: (i: number, buf: ArrayBufferLike) => void): void;
  used(): number;
}

// store/table.ts
interface BrickTable { origin: Vec3; size: Vec3; cells: Int32Array }   // >=0 槽位；<0 整塊同材質 = -v-1
function brickAt(t: BrickTable, bx: number, by: number, bz: number): number;   // 表外回 -1（空氣）
function get(p: Pool, t: BrickTable, x: number, y: number, z: number): number;
function readRow(p: Pool, t: BrickTable, axis: 0|1|2, u: number, w: number, from: number, to: number, out: Uint8Array): void;
function readBox(p: Pool, t: BrickTable, box: Box, out?: Uint8Array): Uint8Array;
function contentBox(t: BrickTable): Box | null;

// store/txn.ts
class Txn {
  constructor(pool: Pool, base: BrickTable);
  set(x: number, y: number, z: number, m: number): void;
  writeRow(axis: 0|1|2, u: number, w: number, from: number, data: Uint8Array): void;
  writeBox(box: Box, data: Uint8Array): void;
  commit(): { table: BrickTable; changes: BrickChange[] };
  abort(): void;
}
interface BrickChange { brick: Vec3; before: number; after: number }

// store/build.ts：可以按 z 每 16 層切成一批，交給幫手平行做
function buildBatch(data: Uint8Array, dims: Vec3, z0: number, z1: number): { codes: Int32Array; dense: Uint8Array };
function assemble(pool: Pool, dims: Vec3, batches: ReturnType<typeof buildBatch>[]): BrickTable;

// history/history.ts：Scenario 是一個值，不是全域單例（之後多個情境並排時就是多一個 Scenario）
interface Scenario { base: BrickTable; cur: BrickTable; undo: Step[]; redo: Step[]; version: number }
interface Step { changes: BrickChange[]; structPatch: StructPatch; bytes: number; note: unknown }
function pushStep(s: Scenario, pool: Pool, table: BrickTable, step: Step): void;
function undo(s: Scenario, pool: Pool): Step | null;
function redo(s: Scenario, pool: Pool): Step | null;
function resetStep(s: Scenario, pool: Pool): Step;
```

規則照〈指導〉第 4、5 節。實作時特別留意：

- `commit()` 要正規化：新內容 4,096 格全部相同就改記成整塊同材質；和舊內容完全相同就不列入 `changes`。
- 磚表一律當成不可變的值；表要擴大時配新表、搬舊內容。
- 復原的記憶體上限 256 MB，至少保留最近一步。
- 五條不變量寫成一個 `checkInvariants(pool, scenario)`，對照腳本每次提交後都呼叫。

### 3.4 兩層名牌

```ts
// struct/local.ts：純函式，可以丟給幫手
function labelBrick(data: Uint8Array): { local: Uint8Array | Uint16Array; frags: { mat: number; count: number; box: Box }[] };

// struct/graph.ts：Structures 是一個物件，跟著 Scenario 走，不是全域單例
class Structures {
  build(pool: Pool, t: BrickTable, labels: Map<number, SlotLabels>): void;
  update(pool: Pool, before: BrickTable, after: BrickTable, changes: BrickChange[], moved: MoveHint | null): StructPatch;
  revert(patch: StructPatch): void;  reapply(patch: StructPatch): void;
  structAt(pool: Pool, t: BrickTable, x: number, y: number, z: number): number;
  bricksOf(structId: number): Iterable<Vec3>;
  list(): Comp[];
}
```

- 磚內名牌掛在槽位上，第一次用到才算，槽位回收時一起釋放。同一個槽位被多張表共用時名牌也共用。
- `update` 照〈指導〉6.5 的九個步驟。
- 名稱延續搬自 `volume.ts` 的 `nameByVotes`：先讀懂它的票數與認領規則，再改成以片段為單位。結果要和舊核心相同。
- 初次命名照 `nameComponents`：`key` 是 `c` 加上建立序號，序號的順序要和 `labelComponents` 相同，也就是依每個結構「掃描順序（z、y、x）最前面的那一格」排序；顯示名稱的序號依（材質、外框的 x0、z0）排序。
- 結構清單沿用現有的 `Comp` 型別（`key`、`label`、`mat`、`count`、`bbox`、`seed`）。`seed` 現在是陣列的索引，改成核心座標的一格。

### 3.5 推拉引擎

```ts
// edit/overlay.ts
class Overlay {
  constructor(pool: Pool, base: BrickTable);
  get(x, y, z): number;  set(x, y, z, m): void;
  readRow(axis, u, w, from, to, out): void;  writeRow(axis, u, w, from, data): void;
  sel(id: number): SelMask;                 // 只蓋住該結構所佔的磚，每格 1 B，跟著資料移動
  checkpoint(): number;  rollback(cp: number): void;
  changedBox(): Box | null;  touchedBricks(): Iterable<Vec3>;
  flushTo(txn: Txn): void;
}

// edit/engine.ts
interface PushOp { kind: 'push' | 'translate'; keys: string[]; dir: Vec3; n: number }   // push 的 n 可以是負的（內縮）
function* runOp(ov: Overlay, st: Structures, op: PushOp, from = 0): Generator<Progress, EngineReport>;
```

一格的做法（`edit/rows.ts`；規則見 v23 第 3 節，來源是 `volume.ts` 的 `pushCuts`、`grow1`、`shrink1`）：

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
- 讀排用一條重複使用的緩衝，整塊同材質的磚整段填值。寫回時只寫有變的那一段。
- 排的掃描順序要和 `pushCuts` 相同，因為「一排取最先走到的那一層」和順序有關。
- 第 3 步一定要先全部檢查再寫入。
- 空洞（254）和空氣一樣算空的。
- 每處理約 8 毫秒 `yield` 一次，讓取消與唯讀查詢進得來。

### 3.6 預覽工作階段與試算

- `previewStart {keys, kind, dir}` 建立一個暫存層並留著。
- `previewTo {n, seq}`：從目前的格數做到第 n 格。往前只多做差的那幾格；往回就 `rollback` 到那一格的 checkpoint。新的 `previewTo` 到達時，還在算的舊請求取消。
- 回覆 `{seq, done, stop, box}`，預覽的網格由 `meshes` 事件（圖層 `preview`）送達。碰到的網格塊超過 64 塊時不送網格，只回外框。
- `apply {fromPreview: true}`：把這個暫存層直接提交，不重算。`previewCancel` 丟掉。
- 版本號改變時，工作階段自動作廢。
- 試算（`probe`）只回「會帶動誰」與「縮幾格會消失」，不預先算「最多幾格」。

### 3.7 網格管線

**顯示碼**：這一格是空氣或材質被隱藏＝0，否則＝材質編號。只有「這一格不是 0、鄰居是 0」時產生面。

**圖層**（`LayerId`）：

| 圖層 | 要畫的條件 | 什麼時候重建 |
|---|---|---|
| `main` | 顯示碼不是 0 | 一步之後：換掉的磚所在的網格塊與貼邊的鄰居；隱藏材質改變：含有該材質的網格塊與鄰居 |
| `selection` | 屬於選到的結構 | 選取改變：新舊選取所佔的網格塊；一步之後：同 `main` |
| `preview` | 倉庫加暫存層的顯示碼不是 0，只限暫存層碰到的網格塊 | 每次 `previewTo` |

**頂點格式**（〈指導〉8.3）：

```ts
interface ChunkMesh {
  key: number;                 // 網格塊座標的編碼
  origin: Vec3;                // 世界座標的原點 = 網格塊座標 × 邊長
  quads: number;
  positions: Int16Array;       // 每頂點 3 個，相對於原點，0..邊長
  attrs: Uint8Array;           // 每頂點 4 個：[材質編號, 法線編號 0..5, 0, 0]
  indices: Uint16Array | Uint32Array;
}
```

- 每個矩形 4 個頂點、6 個索引，約 52 B（現在是 216 B）。
- 顏色不進頂點。前端用一張 256×1 的調色盤貼圖，在著色器裡用材質編號查顏色；法線由法線編號查表。改顏色只更新貼圖，不重建網格。
- 前端的做法：`MeshLambertMaterial` 用 `onBeforeCompile` 改兩段著色器（`views.tsx` 的挖洞畫法已經用同樣的手法）。包圍球由網格塊的外框直接給。
- `mesh/legacy.ts` 提供 `toLegacyGeometry(mesh, palette)`，展開成現有的三個浮點陣列，除錯與對照用。

**規劃器**（`mesh/planner.ts`，在擁有者裡）：

- 每個圖層記著每個網格塊目前的版本，以及它含有哪些材質（256 個位元）。
- 可以直接跳過的網格塊：它和六個鄰居的所有磚都是同一種材質的整塊磚。
- 派工的優先順序：預覽 > 一步之後的重建 > 選取層 > 載入時的全量建立。全量建立時離相機目標近的先做。
- 工作交給幫手池；結果回來後檢查版本號，過期就丟掉，否則用 `meshes` 事件送出，一次事件最多 32 個網格塊。
- 網格塊邊長 32；模型超過 3,000 萬格時用 64。

**合併**：搬自 `chunks.ts` 的 `greedyMeshChunk`，輸入改成 34³ 的顯示碼陣列，拿掉「兩種材質相鄰兩面都畫」的分支，輸出改成上面的格式。結果必須是決定性的。

### 3.8 點選、切面、箭頭

- `mesh/pick.ts`：射線先在磚的層級前進，整塊空氣或整塊被隱藏的磚一次跨過；進到一般的磚再逐格前進。碰到之後繼續往前，每換一個結構記一個命中，最多 8 個。
- `mesh/slice.ts`：一張切面的材質、是否選到、是否與原始不同，三個陣列。可以要求讀「倉庫加預覽的暫存層」。
- `mesh/handles.ts`：搬自 `handles3d.ts` 的 `surfaceHandles`，把讀名牌陣列換成讀該結構所佔的磚的選取遮罩。

### 3.9 執行緒

**擁有者的排程**（`worker/owner.ts`）：

- 寫入類請求嚴格依到達順序，一次一個。
- 規劃階段是 generator，每 8 毫秒讓出一次；讓出時先處理取消，再處理排著的唯讀查詢。
- 「提交 → 名牌 → 歷史 → 發布」這一段不讓出、不可取消。這一段丟出例外時交易 `abort()`，資料停在上一個版本。
- 唯讀查詢讀的永遠是上一個已提交的磚表與名牌。

**幫手池**（`worker/pool.ts`）：

```ts
interface HelperPool {
  readonly size: number;                               // 核心數減 2，最少 1、最多 4
  run<K extends JobKind>(kind: K, input: JobInput[K], priority: number, transfer?: Transferable[]): Promise<JobOutput[K]>;
  cancelBelow(priority: number, pred: (job: unknown) => boolean): void;
}
// 兩個實作：WorkerPool（瀏覽器 Worker 或 Node 的 worker_threads）、InlinePool（同一條執行緒直接呼叫，對照腳本用）
```

**工作種類**（`worker/jobs.ts`，全部是純函式，同樣的輸入一定得到同樣的輸出）：

| 工作 | 複製模式的輸入 | 共用模式的輸入 | 輸出 |
|---|---|---|---|
| `meshChunk` | 34³ 的顯示碼陣列（約 39 KB） | 3×3×3 塊磚的表值＋顯示碼的查表 | `ChunkMesh` |
| `labelBricks` | 多塊磚打包，每塊 4,096 B | 槽位編號的陣列 | 每塊的磚內名牌與片段 |
| `buildBricks` | 稠密陣列的一段 z 範圍 | 同左 | `buildBatch` 的結果 |
| `decode` | 檔案的位元組 | 同左 | 稠密的材質陣列與資訊 |

**兩種模式**（〈指導〉9.2）：

- 啟動時偵測 `crossOriginIsolated` 而且 `SharedArrayBuffer` 存在：是就用共用模式，否則用複製模式。也可以用設定強制指定。
- 複製模式：擁有者把工作需要的格子複製到新的緩衝，用轉移的方式交給幫手。
- 共用模式：幫手啟動時收到所有的資料片，之後每新增一片廣播一次；工作只帶槽位編號。
- 共用模式唯一要防的是槽位被回收後又被拿去裝別的內容：擁有者在派工時 `hold`，工作結束時 `unhold`；釋放的槽位先進等待區，等所有比它更早開始的工作都結束才真正回收。
- 兩種模式的結果必須完全相同，對照腳本會比。
- 開發伺服器加一個選項（`VITE_ISOLATE=1`）送出跨來源隔離的兩個標頭，用來在本機測共用模式。正式部署不需要改。

### 3.10 前端轉接

```ts
// src/core/client.ts
interface VoxelClient {
  load(src: { demo: number } | { file: ArrayBuffer; options: DecodeOptions }): Promise<LoadInfo>;
  on(event: 'state' | 'structs' | 'meshes' | 'summary', fn: (e: unknown) => void): () => void;
  setView(v: { book: 'base' | 'cur'; hidden: Set<number>; selection: string[] }): void;
  pick(ray: { origin: Vec3; dir: Vec3 }, max?: number): Promise<PickHit[]>;
  slice(q: { book: 'base' | 'cur'; axis: 0|1|2; at: number; preview?: boolean }): Promise<SliceData>;
  handles(key: string, anchor: Vec3): Promise<FaceHandle[]>;
  structAt(p: Vec3): Promise<string | null>;
  probe(q: { keys: string[]; kind: 'push' | 'translate'; dir?: Vec3 }): Promise<ProbeResult>;
  preview: { start(q): Promise<void>; to(n: number): Promise<PreviewResult>; cancel(): void };
  apply(op: PushOp | { fromPreview: true }): Promise<StepResult>;
  undo(): Promise<StepResult>;  redo(): Promise<StepResult>;  reset(): Promise<StepResult>;
  cancel(): void;
  changes(): Promise<StructureChange[]>;
  export(req: ExportRequest): Promise<Uint8Array>;
  dispose(): void;
}
```

- 所有座標在這裡做顯示視窗的轉換（3.1）。
- 網格事件直接交給渲染器，不經過 React 的狀態。
- `pick` 與 `slice` 每個畫格最多送一次，只採用最新的回覆。
- 主執行緒不做任何格數等級的迴圈。

## 4. 工作包

每一包一個以上的提交；每一包結束時 `npm run typecheck` 與 `npm run build` 要過，畫面要能用。W1～W5 不動畫面。

### W0 減法、凍結、基準

1. 拿掉固定：刪除 `LockUi.tsx`；`editor.ts` 的 `lockMap`、`locks`、`setLock`、`lastKeep`、`editKeys` 的過濾；`ActionPanel.tsx` 的固定提示與鎖；`StructureList.tsx` 的鎖；`views.tsx` 的 `lockBoxes`；右鍵選單只留換材質。`Op` 不再帶 `locks`。
2. 把這時的 `src/volume/` 與 `src/pages/Section3D/` 複製到 `src/legacy/`，`?core=old` 時延遲載入它。之後主線怎麼改，舊版都能切回來比較。
3. `scripts/run.mjs`（esbuild 打包後用 Node 執行）與 `package.json` 的 `check`、`bench` 兩個指令。
4. `scripts/ref.ts`：`refLoad(vol)`、`refApply(state, op)`、`refDump(state)`（回整個材質陣列、每格的結構 key、結構清單）。內部呼叫 `src/legacy/` 的 `applyOpInPlace`，外圍空氣加到 64 格。
5. 重寫 `scripts/bench.ts`：`load`、`step`、`memory` 三個子命令，先只量舊核心，結果寫到 `bench/baseline.json`。基準操作：Poly 外推 1 格、fin 外推 1 格、fin 平移 1 格、fin 側面外推 3 格。

**完成的判斷**：畫面上沒有固定相關的東西；`?core=old` 開得起來；`npm run bench -- step 3` 印出和 v23 第 2.2 節同量級的數字。

### W1 倉庫與歷史

1. `core/types.ts`、`store/pool.ts`（含共用緩衝與等待區）、`store/table.ts`、`store/build.ts`、`store/txn.ts`。
2. `history/history.ts`（`structPatch` 先留空）。
3. `scripts/check.ts store`：
   - 兩個範例（原尺寸與放大 3 倍）建磚後 `readBox` 取回，和原陣列相同；分批建立與一次建立的結果相同。
   - 固定種子隨機寫 2,000 次（含負座標、寫到表外），每 100 次提交一次；每次提交後 `checkInvariants`，並和一份同步維護的稠密陣列比對。
   - 復原到底等於原始；全部重做等於復原前；丟掉所有步驟後資料池的用量回到只剩原始。
   - 資料池用一般緩衝與共用緩衝各跑一次。

**完成的判斷**：`npm run check -- store` 全過；`npm run bench -- memory 3` 顯示材質資料約 20 MB。

### W2 兩層名牌

1. `struct/local.ts`、`struct/graph.ts` 的 `build` 與查詢、`struct/names.ts` 的初次命名。
2. `scripts/check.ts struct`：兩個範例的格子分組與 `labelComponents` 相同；結構的 `key`、名稱、格數、外框與 `initialLabeled` 相同。

**完成的判斷**：`npm run check -- struct` 全過；放大 3 倍的範例全量建立在 2 秒內（單核）。

### W3 推拉引擎

風險最高的一包。順序：單一結構的一格 → 多格 → 平移 → 多選 → 名牌的增量更新 → 預覽工作階段。

1. `edit/overlay.ts`、`edit/rows.ts`、`edit/engine.ts`、`edit/probe.ts`、`edit/session.ts`。
2. `struct/graph.ts` 的 `update`、`revert`、`reapply`；`struct/names.ts` 的名稱延續；`history` 接上 `structPatch`。
3. `history/diff.ts`：與原始不同的磚的集合、差異格數、差異外框、「改了哪些」。
4. `scripts/check.ts edit`：
   - 先跑 v23 第 2.4 節的八個固定案例。
   - 隨機操作：推拉、內縮、平移、多選，固定種子，兩個範例各 200 步。每一步之後比對材質陣列、格子分組、結構的 `key` 與名稱、`done`、`stop.why`。
   - 每 20 步做一次「復原 5 步再重做 5 步」再比一次；最後復原到底、全部重做。
   - 隨機要刻意包含：縮到消失、切成兩半、兩個結構合併、被自己擋住（挑有凹口的結構往凹口推）、跨越磚與網格塊的邊界、推到負座標。
   - 預覽：隨機拖到第 n 格、往回拖、再往前，最後提交；結果與一次做完相同。
   - 重播：從原始重播同一串操作，結果與第一次相同。
   - 失敗時印出種子與第幾步，以及那一步前後的差異外框。
5. `scripts/bench.ts step` 加上新核心，輸出 `StepMetrics`（讀了幾格、改了幾格、換了幾塊磚、重走的片段數、各階段毫秒、復原紀錄大小）。

**完成的判斷**：`npm run check -- edit` 全過；三個基準操作的「算規則、提交、名牌」達到 v23 第 7 節的預算，沒達到的逐項寫出原因。

### W4 網格、點選、切面、箭頭

1. `mesh/faces.ts`（顯示碼與圖層的條件）、`mesh/greedy.ts`、`mesh/legacy.ts`、`mesh/pick.ts`、`mesh/slice.ts`、`mesh/handles.ts`。
2. `mesh/planner.ts`：髒的網格塊的計算、材質位元、可跳過的判斷、優先順序。先接 `InlinePool`。
3. `scripts/check.ts mesh`：
   - 每個網格塊的網格展開成單位面，和逐格暴力列舉相同，沒有重複、沒有遺漏（主模型、隱藏兩種材質、選取層、預覽層各一次）。
   - 連續 50 步編輯，每一步只重建規劃器說要重建的網格塊；重建後所有網格塊和全量重建相同。
   - 切面與 `readBox` 取出的同一層相同。
   - 隨機 1,000 條射線，命中的體素序列和在稠密陣列上逐格前進相同。
   - 箭頭位置和 `surfaceHandles` 相同。

**完成的判斷**：`npm run check -- mesh` 全過；放大 3 倍的範例全量網格在 1.5 秒內（單核）。

### W5 執行緒

1. `worker/protocol.ts`、`worker/transport.ts`（瀏覽器 Worker 與 Node 的 worker_threads 兩種）。
2. `worker/jobs.ts`、`worker/helper.ts`、`worker/pool.ts`（`WorkerPool` 與 `InlinePool`）；複製與共用兩種模式。
3. `worker/owner.ts`：排程（3.9）、所有請求與事件（3.2）、載入流程（解碼 → 分批建磚 → 發 `state` → 網格 → 分批磚內標記 → 建相連表 → 發 `structs`）。
4. `src/core/client.ts`。
5. `vite.config.ts`：Worker 的打包設定與 `VITE_ISOLATE` 選項。
6. `scripts/check.ts threads`（在 Node 裡用 worker_threads 起真正的擁有者與幫手）：
   - 同一串 100 步操作，以下四種組合的每一步結果都相同：複製模式 × 幫手 1 個與 4 個、共用模式 × 幫手 1 個與 4 個。比對體素、結構、每個網格塊的網格。
   - 規劃到一半取消：資料與版本號不變。
   - 規劃期間送 `pick` 與 `slice`：有回覆，而且內容是上一個版本的。
   - 共用模式下連續編輯並同時全量重建網格 20 輪：沒有任何網格塊的結果和單執行緒不同（驗證等待區）。
7. `bench/index.html`：在瀏覽器裡跑同一組基準操作，顯示各階段毫秒與記憶體。

**完成的判斷**：`npm run check -- threads` 全過；`bench/index.html` 在複製與共用兩種模式下都跑得完；放大 3 倍的範例用 4 個幫手全量網格在 0.6 秒內。

### W6 接上畫面：檢視與選取

1. `editor.ts`：
   - 刪掉 `Buffers`、`book.buf`、`spare`、`own()`、閒置複製、`selMask`、`stepInPlace`。
   - 狀態改成訂閱 `state`、`structs`、`summary` 事件。對外的 `vol` 只剩 `{X, Y, Z}`。
   - `loadVolume` 不再呼叫 `padVolume`，不再自己命名結構；`structsReady` 之前選取相關的操作停用，結構清單顯示「分析中」。
   - 選取、隱藏材質改變時呼叫 `setView`。
2. `views.tsx`：
   - 刪掉 `chunks`、`layer` 的請求與三個版本的網格快取，改成訂閱 `meshes` 事件：每個圖層一個「網格塊 → Mesh」的表，事件來了就增刪改。
   - 新的幾何與著色器（3.7）：調色盤貼圖、法線查表、包圍球。改顏色只更新貼圖。
   - 建立繪圖緩衝分批，每個畫格最多 4 毫秒。
   - 點選與滑過改成 `client.pick`；`hitsAlong` 直接用回傳的命中清單。刪掉 `pick.ts` 與 `three-mesh-bvh`。
   - 相機距離改用顯示視窗，拿掉 `PAD`。
3. `drawSlice.ts`、`SliceView`、`SliceZoom.tsx`：改吃 `client.slice` 的結果；切面位置或版本號改變時重新要一張，回覆到達前留著上一張。
4. `index.tsx`：箭頭位置改成 `client.handles`。
5. `UploadPanel.tsx`：檔案直接交給 `client.load`。

這一包做完時主線可以檢視與選取、不能編輯，所以要和 W7 一起推。

### W7 接上畫面：編輯與預覽

1. `editor.ts`：`commitOne` 只送 `op`；`hist` 只留每一步的文字說明；`undo`、`redo`、`resetAll` 各是一個請求；`describe` 用 `stop.key` 找名稱。
2. `index.tsx`：`live2` 的流程改成預覽工作階段（按下箭頭 `start`、拖動 `to(n)`、放開 `apply({fromPreview: true})`、取消 `cancel`）。預覽的網格來自 `preview` 圖層，沿用現有的挖洞畫法遮掉主網格。
3. `SlicePreviewLayer.tsx`：拖拉時用 `slice` 的 `preview` 選項重新要切面。
4. `ActionPanel.tsx`：試算只顯示「會帶動誰」與「縮幾格會消失」；沒被擋時不顯示上限。
5. `ChangeList.tsx`：改吃 `client.changes`。
6. 右鍵的換材質先隱藏，W9 接回。

**W6＋W7 完成的判斷**：

- 手動走一遍：載入兩個範例與一個上傳檔、旋轉、三張切面、隱藏材質、改材質顏色、選取、連點選到後面的結構、推拉、平移、多選、拖拉預覽、復原、重做、全部還原、改了哪些、看原始。每一項和 `?core=old` 並排比較。
- 把一個面連續外推超過 30 格：不會被擋，切面與 3D 都跟著長大。
- 背景在算大的一步時，滑鼠仍然可以點選與看切面。
- 放大 3 倍的範例，分頁的 JS 記憶體在 400 MB 以內（現在約 1.6 GB）。
- 主執行緒沒有超過 50 毫秒的長工作。

### W8 效能驗收與內顯

1. 在目標筆電上用 `bench/index.html` 量一次，回填 v23 第 7 節的預算；沒達到的逐項處理或說明。
2. 「讀了幾格／改了幾格」超過 20 的操作：從讀排時跳過整塊同材質的磚下手；仍然不夠再把內容相同的相鄰排合併處理。每次調整後 `check edit` 都要再過。
3. 共用模式：用 `VITE_ISOLATE=1` 在筆電上跑同一組基準，記錄和複製模式的差距。
4. 畫質：連續 5 個畫格超過 33 毫秒就降一級（解析度倍率 1.5 → 1.25 → 1，再關掉抗鋸齒），閒置 1 秒後回復。
5. 載入：確認「建磚 0.5 秒／第一批網格 1.5 秒／結構可用 5 秒」。

**完成的判斷**：預算表每一項都有筆電上的實測數字；拖拉時不低於每秒 30 格。

### W9 收尾

1. 換材質：對結構所佔的格子寫入新材質，走同一套交易、名牌更新、歷史。右鍵選單接回。對照腳本加上換材質。
2. 匯出：逐層從磚組出資料交給現有的編碼，不建立整個稠密陣列；範圍用目前內容的外框。
3. 確認後移除 `?core=old` 與 `src/legacy/` 的畫面部分；對照腳本需要的舊邏輯留在 `scripts/ref/` 下，不進打包。
4. 更新 README 的「大陣列」一節與操作說明。

**完成的判斷**：換材質與匯出的結果和對照相同；`npm run build` 的輸出裡沒有舊核心；`check` 五個子命令全過。

## 5. 每一包交付時要附的東西

1. 這一包的 `check` 結果與 `bench` 結果檔（放在 `bench/` 下，檔名帶工作包編號）。任一項比上一包慢 20% 以上要說明原因。
2. 改了哪些檔案，分成核心、轉接層、畫面三類；畫面的檔案逐一說明改了什麼。
3. 和這份計畫或〈指導〉不同的地方與原因。
4. 還沒解決的問題。

## 6. 遇到問題時的處理

| 情形 | 處理 |
|---|---|
| 對照腳本某一步不同 | 先用種子重現，縮小到最少的步數；不可為了通過而改對照 |
| 舊核心的行為看起來是錯的 | 照舊核心做，另外記成問題回報 |
| 名稱延續和舊核心不同，但格子分組相同 | 先確認是不是票數相同時的先後順序；是的話回報，由人決定以誰為準 |
| 複製與共用模式的結果不同 | 一定是共用模式讀到被回收的槽位；先檢查 `hold`／`unhold` 是否成對 |
| 某個基準操作達不到預算 | 先看「讀了幾格／改了幾格」，再看各階段毫秒，找出是哪一段 |
| 查詢改成非同步後畫面有延遲感 | 確認每個畫格只送一次、只採用最新回覆；仍然不夠再考慮在主執行緒快取目前那三張切面 |

## 7. 和〈指導〉不同的地方

只有這三處，都是因為操作簡化或已經先驗證過：

| 〈指導〉 | 這份計畫 | 理由 |
|---|---|---|
| 既有的編輯算法原樣搬到暫存層，縮小範圍之後才做（7.4、7.5） | 直接用「只處理會動的排」重寫 | 拿掉固定之後規則簡單很多；v23 第 2.4 節已經逐格驗證過這個寫法和舊核心相同 |
| 既有的每一種操作都要搬 | 只搬推拉、平移；換材質排最後；固定不搬 | 這次的範圍 |
| 預先計算可以做幾格 | 不預先算，拖到被擋才知道 | 沒有固定時外推只會被自己擋住，預先算的成本不值得 |

## 8. 不做的操作

- 固定位置、完全鎖定，以及被固定的結構擋住或壓薄。
- 預先計算「最多幾格」。

架構上已經留好位置、但這次沒有畫面的：多個情境並排（`Scenario` 與 `Structures` 不是全域單例）、運算移到伺服器（協定不依賴 Worker 專有的物件）。
