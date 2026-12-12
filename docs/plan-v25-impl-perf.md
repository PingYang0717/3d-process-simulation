# Plan v25：第二輪效能優化的實作計畫

這份文件是在 simple-version（commit `7fd1b81`）的磚塊核心上，做第二輪效能優化的施工圖。依據是審核過的優化提案（P0–P7）。提案裡講到程式的地方，都已經逐一和 `7fd1b81` 的程式碼核對過；可以量的數字也在 ×3 簡單範例上重跑過，全部對得上（見第 1 節）。

**目標不只是變快，而是把基底打好**：之後加功能、換演算法、換人接手，都要能一跑檢查就知道結果有沒有被改壞，讀寫之間的規則也要寫成測試。所以這一輪的第一包是安全網，而且做完整版。

## 0. 守則

1. **結果不變。** 每一包做完，`npm run check` 全部通過（含第一包的指紋）才能開始下一包。指紋不符代表這次改錯了：修程式，不准改指紋。
2. **不動畫面。** `src/pages/` 預期零改動。`worker/protocol.ts` 的訊息欄位不加不減，除非該包明寫。
3. **一項一個 commit。** commit 訊息附上該項驗收的實測數字（改前、改後，同一台機器）。
4. **目標數字是估計值。** 達不到時不要為了數字改變運算規則；保留已經通過指紋的版本，回報實測數字與原因。
5. **不做這份計畫沒寫的重構、改名、搬檔。** 新檔案只開這份計畫列出的。
6. **這份文件和程式不一致時，以程式為準**，並在回報裡指出。
7. 第 6 節的決定沒有答案時，照該節的預設做。

## 1. 現況

### 1.1 量測情境

×3 簡單範例：480×288×384，共 5,308 萬格，磚 30×18×24 = 12,960 塊，其中一般磚（不是整塊同材質）5,008 塊。網格塊邊長 64，全模型 324 個網格塊。

五個量測操作。選取的結構是 `st.list()` 裡第一個該材質的結構，每個操作做完後復原。

| 名稱 | 材質 | 方向 | 動作 |
|---|---|---|---|
| Poly 外推 1 | 6 | [0,-1,0] | push 1 |
| fin 外推 1 | 3 | [0,-1,0] | push 1 |
| fin 平移 1 | 3 | [1,0,0] | translate 1 |
| fin 側面外推 3 | 3 | [1,0,0] | push 3 |
| fin 平移 8 | 3 | [1,0,0] | translate 8 |

### 1.2 一步的計算

時間是 2 核雲端機器、Node 22、單執行緒的結果，只用來看比例。第一包的量測腳本會在施工的機器上重建這張表，之後的驗收都和那份基準比。

| 操作 | 規則 ms | 名牌 ms | 讀／改 | 換掉的磚 | 動的排 |
|---|---|---|---|---|---|
| Poly 外推 1 | 85 | 68 | 23.5 倍 | 336 | 31,104 |
| fin 外推 1 | 95 | 99 | 39.4 倍 | 702 | 48,582 |
| fin 平移 1 | 399 | 456 | 44.4 倍 | 2,488 | 107,676 |
| fin 側面外推 3 | 762 | 401 | 44.2 倍 | 2,180 | 161,514 |
| fin 平移 8 | 3,086 | 502 | 51.7 倍 | 3,052 | 861,408 |

fin 平移 1 的細節：
- 讀 27,120,556 格，改 611,064 格。
- 名牌（`struct/update.ts`）：階段 1 是 234 ms，其中 `labelBrick` 佔 78 ms；階段 4 是 72 ms；階段 6 是 116 ms，逐格投票 1,642,752 格。

### 1.3 一步之後的網格（fin 平移 1）

| 項目 | 數字 |
|---|---|
| 主圖層排入的網格塊 | 252 |
| 主圖層準備（主工人上的 `chunkCodes` + `candidateTiles`） | 168–222 ms，複製模式輸入共 138.9 MB |
| 主圖層合併（幫手上的 `greedyChunk` 合計） | 274–294 ms |
| 選取圖層排入的網格塊 | 252，其中真的含選取結構的只有 48 |
| 選取圖層合計 | 829–887 ms，大部分在主工人上 |

### 1.4 核對時補充的三件事

1. `bench/index.html` 和 `bench/main.ts` 從 W5 就有，已經會在瀏覽器裡跑前四個操作，也已經在打包設定裡（`vite.config.ts` 的 `input.bench`）。第 10 包是擴充它，不是重寫。
2. `7fd1b81` 對 `src/core` 的改動只有三件，都不影響運算，所以拿 `7fd1b81` 產生標準答案是可靠的：
   - 把讀 .vti 的程式搬到 `io/vti.ts`。
   - 刪掉 `mesh/legacy.ts`。
   - 改了 `demo.ts` 的註解。
3. `npm run bench` 指令在 `7fd1b81` 被拿掉了，但 `scripts/run.mjs` 開頭的註解還寫著它。第一包會把它加回來。

## 2. 目標

| 指標（fin 平移 1，×3，同一台機器） | 現在 | 目標 | 哪一包 |
|---|---|---|---|
| 一步之後選取圖層 | 829–887 ms | 150 ms 以下 | 包 2 |
| 讀／改 | 44.4 倍 | 15 倍以下 | 包 3、4 |
| 規則時間 | 399 ms | 基準的 50% 以下 | 包 4 |
| 相鄰兩次讓出的最長間隔 | 約 470 ms | 50 ms 以下 | 包 5 |
| 名牌時間 | 456 ms | 320 ms 以下 | 包 6 |
| 共用模式下主工人的主圖層準備 | 168–222 ms | 20 ms 以下 | 包 7 |
| 平移 8 格的規則時間 | 3,086 ms | 1,000 ms 以下 | 包 8 |

## 3. 工作包總覽

| 包 | 內容 | 對應提案 | 前置 |
|---|---|---|---|
| 1 | 安全網：指紋、自我一致檢查、量測腳本 | P0 | 無 |
| 2 | 選取圖層只重做需要的網格塊；網格塊邊長抽成常數 | P1、P6 | 1 |
| 3 | 規則：磚內整排同材質整段跳過 | P2 前半 | 1 |
| 4 | 規則：走排與搬移合成一趟 | P2 後半 | 3 |
| 5 | 規則與提交中途讓出 | P4 | 4 |
| 6 | 名牌：成對投票、磚內分群交給幫手 | P3 | 5 |
| 7 | 共用記憶體模式成為正式路徑 | P5 | 6 |
| 8 | 拖多格時沿用上一格的走排結果 | P7 | 4 |
| 9 | 收尾：README、最終對照表 | — | 全部 |
| 10 | 筆電量測頁 | — | 全部 |

順序：1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10。前一包的檢查沒有全部通過，不開始下一包。包 3、包 4 各自一個 commit。

---

## 工作包 1：安全網

**為什麼先做：** `7fd1b81` 刪掉舊核心時，也一起刪掉了 `check edit`、`check struct`、`check mesh`。現在只剩 `store` 與 `threads`，規則、名牌、網格都沒有回歸檢查。這一包要在動任何核心程式之前完成。

### 1.1 新增與取回的檔案

```
scripts/
  check.ts                加上 edit、struct、mesh、golden 四個子命令
  bench.ts                新增：step | mesh | yield
  checks/
    golden.ts             新增：產生與比對指紋
    fingerprint.ts        新增：四種指紋的計算（給 golden、edit、struct 共用）
    cases.ts              新增：固定案例與隨機操作產生器（從 c314ca2 的 edit.ts 取出）
    edit.ts               取回後改寫：自我一致檢查
    struct.ts             取回後改寫：自我一致檢查
    mesh.ts               取回後改寫：自我一致檢查
  ref/
    unitFaces.ts          從 c314ca2:src/core/mesh/legacy.ts 取回，只給檢查用，不進 src/
  golden/*.json           指紋，在未修改的 7fd1b81 上產生並 commit
package.json              加回 "bench": "node scripts/run.mjs scripts/bench.ts"
```

取回的起點：
- `git show c314ca2:scripts/checks/edit.ts`，`struct.ts`、`mesh.ts`、`../ref.ts`、`../benchNew.ts` 同。
- 這些檔案原本從 `src/legacy/` 載入舊核心，改成：
  - 範例改用 `src/core/demo.ts` 的 `demoVolume`、`demoComplexVolume`。
  - 「和舊核心比」改成「和指紋比」或「和自己的另一條路徑比」。

### 1.2 指紋

每一步記錄四個指紋，都用 `node:crypto` 的 SHA-256：

| 名稱 | 內容 |
|---|---|
| voxels | 內容外框，加上外框內的稠密材質陣列（`readBox`） |
| structs | 依清單順序的 key、label、mat、count、bbox |
| keys | 外框內每一格所屬結構的 key（空氣記空字串） |
| step | done、stop.why、stop.at、stop.key |

`scripts/golden/<案例>.json` 的格式：

```json
{ "case": "rand-simple", "seed": 12345, "steps": [ { "op": {...}, "voxels": "…", "structs": "…", "keys": "…", "step": "…" } ] }
```

把操作也存進去，失敗時才印得出「第幾步、做了什麼」。

案例：
1. 原 `check edit` 的 8 個固定案例。
2. 隨機序列：簡單範例與複雜範例各 60 步，×1，種子固定。操作種類同原腳本：外推、內縮、平移、換材質、多選、縮到消失、預覽後提交。
3. 每個隨機序列做完後，依序復原 50 步、重做 50 步、全部還原，各記一次 voxels 與 structs。
4. 補原腳本沒走到的分支（先確認案例真的走到該分支，再寫入指紋）：
   - `stop.why === 'self'` 至少 2 例。
   - `'min'` 至少 2 例。
   - 兩個互相貼著的結構，多選後同時平移 1 例。
5. ×3 簡單範例的五個量測操作（見「1. 現況」的量測情境），各記一次 voxels 與 structs。

指令：
- `npm run check -- golden`：比對。
- `npm run check -- golden --write`：只寫**還不存在**的檔案；檔案已經存在就停下來報錯。之後要補案例，只能新增檔案。

另外要記指紋的查詢：
- 1,000 條射線的命中序列。
- 140 組箭頭位置。
- 三個軸的切面，含預覽。
- 匯出的 .vti 與 .npy 位元組。

### 1.3 不需要指紋的自我一致檢查

| 子命令 | 檢查 |
|---|---|
| edit | `PreviewSession` 拖到 n、往回拖、再往前、提交，結果等於直接 `apply`；每一步之後 `checkInvariants`；重播同一串操作結果相同 |
| struct | 增量更新後的結構，和用同一張磚表從頭 `st.build` 的結構分組相同（每個結構的格子集合、mat、count、bbox 相同；名字不比，因為名字有延續規則） |
| mesh | 增量重建 50 步等於全量重建；單位面等於暴力法（`scripts/ref/unitFaces.ts`）；主、選取、預覽三個圖層與隱藏材質都要比 |

### 1.4 量測腳本 `npm run bench -- step|mesh|yield [scale]`

結果寫入 `bench/results/v25-<包>-<子命令>.json`。第一次跑存成 `v25-base-*.json`，當作改前基準。

- **step**：五個量測操作的
  - 規則、提交、名牌、歷史的毫秒；
  - 讀了幾格、改了幾格、讀／改；
  - 換掉的磚、動的排；
  - 名牌各階段、片段數、投票逐格數。

  每個操作跑 3 次取中位數。
- **mesh**：直接呼叫網格函式，不經 Worker。
  - 網格塊清單照 `owner.afterStep` 實際排入的算，選取圖層選的是被操作的那個結構。
  - 分開記：主圖層準備、主圖層合併、選取圖層準備、選取圖層合併、真的有讀格子的選取網格塊數。
  - 另外記「點選 Poly」時選取圖層的準備時間（96 個網格塊）。
- **yield**：用產生器跑一步，記錄相鄰兩次 `yield` 之間的最長時間（包 5 用）。

### 1.5 驗收

- 在未修改的核心上，`npm run check`（store、threads、edit、struct、mesh、golden）全部通過。
- 故意把 `rows.ts` 的 `shiftSeg` 寫錯一格，`check golden` 和 `check edit` 都要失敗；確認後改回。
- 基準檔已產生並 commit。

---

## 工作包 2：選取圖層只重做需要的網格塊

**問題：** `owner.afterStep` 把這一步換掉的所有網格塊都排進選取圖層（`scheduleChunks('selection', dedupe([...chunks, ...sel]), …)`）。`prepChunk` 對每一塊都先讀完 (n+2)³ 格的材質與結構編號（`chunkCodes('selection')` 裡的 `readBox` 與 `idsBox`），才發現裡面根本沒有選到的格子。

### 2.1 先檢查再做（`worker/owner.ts`）

選取圖層某個網格塊的網格，只取決於它外擴 1 格範圍內被選到的格子。`planner.selection(st, selIds)` 回傳的正是「選到的結構佔的磚所在的網格塊，加上貼邊的鄰居」（`chunksOfBricks` 已經含外擴 1 格）。

1. owner 加兩個欄位：

   ```ts
   private selChunkKeys: Set<number> | null = null;
   private selChunkVer = -1;   // 算的時候的 doc.version
   ```

2. 新增 `selKeys()`：當 `selChunkKeys` 為 null，或 `selChunkVer !== doc.version` 時，用 `planner.selection(this.doc.st, this.selIds)` 重算。
3. 凡是改到 `selIds` 的地方（`resolveSelection`、`setView`、載入），都把 `selChunkKeys` 設成 null。
4. `prepChunk`：當 `layer === 'selection'` 而且 `!this.selKeys().has(key)` 時，直接 `return null`。既有流程會把它當成空的網格塊：前端有舊網格就移除，沒有就送 final。
5. `afterStep`、`setView`、`rebuildAll` 的排程都不改。

### 2.2 選取顯示碼逐磚產生（`mesh/faces.ts`）

新函式：

```ts
export function selectionCodes(pool, table, st, selIds: Set<number>, hidden: Uint8Array, box: Box, out: Uint16Array): Uint16Array
```

`chunkCodes` 的 `'selection'` 分支改呼叫它，不再做 `readBox` 與 `idsBox`。

輸出先全部填 0，然後逐磚處理：
1. 表值是 −1（整塊空氣）或在表外：跳過。
2. `l = st.labelsOf(code)`。對每個片段 fi，看 `selIds.has(st.owner.get(fragId(bk, fi)))`。一個都沒選到：跳過，不讀格子。
3. 整塊同材質的磚，而且它唯一的片段被選到：這塊磚在盒內的範圍整段填該材質。
4. 其他：逐格處理。`l.local[i]` 對到的片段有被選到，就寫 `pool.data(code)[i]`。

材質是空氣或被隱藏的，一律寫 0。輸出必須和現在的寫法逐格相同。

### 2.3 網格塊邊長的常數（`mesh/planner.ts`）

把 `chunkSizeFor` 裡的門檻與兩個邊長抽成檔案開頭的具名常數，數值不變：

```ts
export const CHUNK_SMALL = 32;
export const CHUNK_LARGE = 64;
export const CHUNK_SMALL_MAX_VOXELS = 30_000_000;
```

**不改數值的理由：** 在 ×3 簡單範例上把邊長從 64 改成 32 量過。最吃力的平移幾乎沒變快（442 → 400 ms），畫面上的物件數卻變成 6.6 倍（324 → 2,144）。外推與平移會把整排一路推到內容邊緣，換掉的磚散在大半個模型，切得再細也要重做大部分。之後要調，以目標筆電上的實測為準。

### 2.4 驗收

- `check mesh` 加一項：隨機 200 個網格塊（含邊界、含隱藏材質、含多選），`selectionCodes` 的輸出等於舊寫法。舊寫法搬到 `scripts/checks/mesh.ts` 裡當對照。
- 指紋全部通過。
- `bench mesh`：
  - fin 平移 1 之後，選取圖層真的讀格子的網格塊是 48 個，合計 150 ms 以下。
  - 點選 Poly（96 個網格塊）時，選取圖層的準備時間降到基準的一半以下。

---

## 工作包 3：規則：磚內整排同材質整段跳過

**問題：** `rows.ts` 的 `walk` 與 `shiftSeg` 只有在「整塊同材質而且沒有選取標記」的磚才整段跳過，一般磚逐格讀。可是一般磚裡，磚內整排同材質的比例在 x、y、z 軸分別是 66%、53%、74%（已實測），這些排都可以一次跳過。

### 3.1 摘要的定義

一般磚、軸 a、磚內的排 (lu, lw)：沿 a 的 16 格材質都相同，該位元為 1。
- 每軸 256 位元，用 8 個 `Uint32`。
- 三軸共 24 個 `Uint32`（96 bytes），一塊磚一個 `Uint32Array(24)`。
- 位元編號：軸 a 的第 `lw*16+lu` 位。`lu`、`lw` 的定義同 `rows.ts` 的 `lidx`。

### 3.2 新檔案 `src/core/edit/rowmask.ts`

```ts
/** 算一塊磚的整排同材質摘要。 */
export function computeRowMask(d: Uint8Array, out?: Uint32Array): Uint32Array;
export const rowUniform = (mask: Uint32Array, a: number, lu: number, lw: number) => boolean;
/** 寫入一格之後：那一格在三個軸上所屬的排清成 0。 */
export function clearCell(mask: Uint32Array, i: number): void;

/** 池裡槽位的摘要快取：第一次用到才算；槽位被回收時清掉。 */
export class RowMasks {
  constructor(pool: Pool);   // 串接 pool.onFree：先存下原本的 callback，新的 callback 裡兩個都呼叫
  of(slot: number): Uint32Array;
}
```

`RowMasks` 掛在 `Doc` 上（`doc.rowMasks`），和 `Structures` 一樣跟著資料池走。

**池裡的槽位內容提交後不會再變**，所以以槽位為 key 快取是安全的：交易的私有槽位在提交前不會被暫存層讀到；提交後就是唯讀。

### 3.3 暫存層（`edit/overlay.ts`）

- `Overlay` 建構時多收一個 `RowMasks`。`Doc.overlay()` 傳 `this.rowMasks` 進去。
- `Overlay` 多一個 `masks = new Map<number, Uint32Array>()`：暫存層自己的複本的摘要。
- `own(k)` 第一次建立複本時：
  - 來源是一般磚：複製 `rowMasks.of(c)`。
  - 來源是整塊同材質：全部設 1。
- `set()` 真的寫入一格時（也就是 `own(k)[i] = m` 那一行），呼叫 `clearCell(masks.get(k), i)`。**只清不設**：保守，但一定正確。
- `checkpoint`／`rollback`：`Level` 多存 `masks: Map<number, Uint32Array | null>`，存法和 `data` 一樣（第一次碰到時存 `slice()`，新建的存 null）。`rollback` 時一起還原。
- `ref(bx, by, bz)` 多設一個欄位 `rc: Uint32Array | null`：
  - 暫存層複本：用 `masks`。
  - 池裡的一般磚：用 `rowMasks.of(c)`。
  - 整塊同材質：null（本來就整段跳過）。

### 3.4 `walk` 與 `shiftSeg` 使用摘要（`edit/rows.ts`）

條件：`rt === null`（這塊磚沒有選取標記），而且 `rc` 在軸 a、這一排的位元是 1。

條件成立時，這塊磚裡的這一段當成「整塊同材質，材質是 `rd[i]`」，走和現在 `!rd && !rt` 完全相同的分支：
- **walk**：材質是空的，就把 air 設成這一段的末端；否則記 `F[m]`。然後跳到下一塊磚。
- **shiftSeg**：只比第一格（`m = 1`）。

**為什麼不會改變任何寫入：** 同一排在同一塊磚裡 16 格材質相同、標記都是 0，逐格做本來就只有第一格可能和前一格不同。

`ov.reads` 照實際讀的格數累加：跳過的一段算 1。

### 3.5 驗收

- 指紋全部通過，包含 `'self'` 與 `'min'` 的案例。
- `check edit` 加一項：隨機 500 塊一般磚，摘要和逐格重算的結果相同；在暫存層上隨機寫 2,000 格之後，每個位元為 1 的排確實整排同材質。
- `bench step`：回報讀／改與規則時間（這一包沒有硬性目標）。

---

## 工作包 4：規則：走排與搬移合成一趟

**問題：** 每一排先 `walk`（從切口往外讀到停下），再 `shiftSeg`（同一段再讀一遍、搬一格），同一段讀了兩次。

### 4.1 變化點

`walk` 邊走邊記這一排的「變化點」：
1. 先讀切口那一格 c 的（材質, 標記）當起點。
2. 之後每遇到（材質, 標記）和前一格不同的位置 p，就記下 (p, 材質, 標記)。
3. 一直記到 walk 結束。

整段跳過的磚（包 3）只和前一格比第一格。

存放方式：可重用的 `Int32Array` 緩衝，每個變化點 3 個 int（位置、材質、標記），每排記起點與個數。不要每排配置陣列；緩衝不夠時加倍。

### 4.2 寫入

- **grow1**：保留「全部的排都找到 W 才寫入」的兩階段。寫入階段不再呼叫 `shiftSeg`，改成照變化點寫：對每個 c < p ≤ W 的變化點，材質不同就在 p 寫入前一段的材質；標記不同就在 p 寫入前一段的標記。這和 `shiftSeg(out = true)` 寫的格子與值相同。
- **shrink1**：一排走完就搬。對每個 c < p ≤ to 的變化點，材質不同就在 p − s 寫入 p 這一段的材質；標記同理。最後的 `setA(to, AIR)` 與 `setTagA(to, 0)` 照舊。這和 `shiftSeg(out = false)` 相同。

**計畫階段記下的變化點，到寫入階段仍然有效：** 同一次 `pushCuts` 的排用 `rowKey(u, w)` 去重，同一軸上的排彼此不重疊；每一排的寫入只落在自己那條線上。

`structCuts` 與 `pushCuts` 的側向擴散（`visit`）不改。`shiftSeg` 留在檔案裡、加上 `export`，給測試當對照，核心不再呼叫。

### 4.3 驗收

- 指紋全部通過。
- `check edit` 加一項：隨機 2,000 排（外推與內縮各半，含跨磚、含選取標記），照變化點寫入的結果等於 `shiftSeg`。
- `bench step`：
  - fin 平移 1 的讀／改在 15 倍以下，規則時間在基準的 50% 以下。
  - Poly 外推 1 的規則時間不比基準慢。

---

## 工作包 5：中途讓出

**問題：** `runOp` 只在每一格（`unitStep`）之間讓出；`doc.commit`（交易、名牌、歷史）整段不讓出。fin 平移 1 的一格規則是 399 ms、名牌是 456 ms，這段時間裡點選、切面、箭頭位置的查詢都在排隊。

### 5.1 規則內讓出（`edit/rows.ts`、`edit/engine.ts`）

- `pushCuts`、`grow1`、`shrink1`、`unitStep` 改成產生器（`function*`），用 `yield*` 串接。
- 排的迴圈每 256 排檢查一次 `performance.now() - t0 > 8`，超過就 `yield { phase: 'rules', done, total, cancellable: true }`。
- `t0` 用一個模組層級的「上次讓出時間」，由 `runOp` 在每次讓出後更新。這樣巢狀的產生器不必互相傳時間。
- `runOp` 的讓出點保留；`runSync` 照舊可用。`tagSelection` 不讓出。
- **產生器只出現在排的外層迴圈**，`walk` 與寫入的內層迴圈維持一般函式，避免拖慢。

取消時，`unitStep` 可能停在半格。`runOp` 在每一格之前已經 checkpoint：
- **預覽：** `PreviewSession.abort()` 會 `back(this.done)`，`rollback` 到這一格之前，`alive` 也從 `aliveAt` 還原。要加測試確認中斷時真的走到這條路徑。
- **非預覽（`owner.apply`）：** 被取消時整個暫存層丟掉，不必 rollback。

### 5.2 提交流程可以分段（`doc.ts`）

把 `Doc.commit` 與 `finish` 拆成一個「進行中的提交」物件：

```ts
interface PendingCommit {
  table: BrickTable;            // 新的磚表（還沒變成目前）
  changes: BrickChange[];
  /** 名牌更新（可讓出）。回傳 patch，還沒套用。 */
  structs(): Generator<Progress, StructPatch>;
  /** 套用名牌、推進歷史（同步、不可分割）。 */
  finish(patch: StructPatch): StepResult;
  /** 中途出錯：放掉新磚表的槽位（現在 finish 裡 catch 的 pool.release(c.after)）。 */
  abort(): void;
}

class Doc {
  /** 交易提交（同步）。沒有改到任何格子時回傳 StepResult。 */
  beginCommit(ov, op, done, stop, ids): PendingCommit | StepResult;
  /** 同步版：beginCommit → runSync(structs()) → finish。對照腳本與 material、undo、redo、reset 用。 */
  commit(ov, op, done, stop, ids): StepResult;
}
```

`finish(patch)` 的內容：`st.reapply(patch)` → `pushStep` → 記 metrics。三件事中間不讓出。

`updateStructures`（`struct/update.ts`）改成產生器：
- 在各階段之間讓出，`cancellable: false`。
- 階段 1、4、6 的磚迴圈裡，每 64 塊磚檢查一次時間。
- 最後的 `st.reapply(patch)` 從 `updateStructures` 裡移出來，改由 `PendingCommit.finish` 呼叫。
- 原本的同步呼叫點改成 `runSync(updateStructures(...))`。

這樣拆的另一個好處：包 6 要在「交易提交之後、名牌更新之前」等幫手算磚內分群，`PendingCommit` 剛好留了這個空檔。

### 5.3 owner 的呼叫端（`worker/owner.ts`）

`owner.apply` 的非預覽路徑，與預覽提交（`fromPreview`）都改成：

```ts
const pc = this.doc.beginCommit(...);
if ('changed' in pc) return ...;              // 沒有改到任何格子
try {
  const g = pc.structs();
  let r = g.next();
  while (!r.done) { this.progress(id, r.value.phase, ...); await tick(); r = g.next(); }
  res = pc.finish(r.value);
} catch (e) { pc.abort(); throw e; }
```

這段不檢查取消。material、undo、redo、reset 維持同步，不在這次範圍。

### 5.4 讓出期間一定要成立的六件事

這六條都要寫成 `check threads` 的測試。核對 `7fd1b81` 的程式後，前提都成立：`txn.commit()` 不會放掉舊磚表用到的槽位；`updateStructures` 在 reapply 之前不改 `byId`、`owner`、`order`。

1. 讓出期間，`doc.scen.cur`、`doc.version`、`st.byId`、`st.owner`、`st.order` 都還是上一個已提交的版本。名牌更新會動到的 `st.keySeq`、`st.nextId` 與磚內名牌快取不影響查詢。
2. `st.reapply(patch)` 到 `pushStep` 之間不讓出。
3. 讓出期間進來的唯讀查詢讀到上一個版本，回覆帶上一個版本號。
4. 讓出期間進來的寫入請求（`protocol.ts` 的 `WRITES`）照舊排在 `writes` 佇列，不插隊。
5. 讓出期間輪到的網格工作讀的是上一個版本的磚表；這一步提交後，`afterStep` 會重排。
6. 交易已提交但還沒 `pushStep` 時若丟出例外，新磚表的槽位要釋放（`PendingCommit.abort`）。

### 5.5 驗收

- `bench yield`：×3 五個量測操作，相鄰兩次讓出的最長間隔在 50 ms 以下。
- `check threads` 加一項：fin 平移 1 進行中每 20 ms 送一次 pick 與 slice，每個查詢在 100 ms 內回覆，內容等於上一個版本的答案。
- 規則做到一半取消（預覽與非預覽各一例），之後的狀態和沒做過這一步相同（比指紋）。
- 在 `structs()` 中途故意丟例外，資料池用量回到提交前（第 6 條）。
- 指紋全部通過；規則時間因為改成產生器而變慢不超過 5%。

---

## 工作包 6：名牌更新

`updateStructures` 在 fin 平移 1 要 456 ms，全在主工人上：階段 1 是 234 ms，階段 6 是 116 ms，階段 4 是 72 ms。

### 6.1 平移的投票改成成對計數（`struct/update.ts` 階段 6）

**現在：** 平移的結構每一格都算一次位移後的位置，再查目標磚的片段與類別，共 1,642,752 格。

**改成：** 位移只沿一個軸，所以每塊來源磚位移後最多落在 2 塊目標磚。
1. 對每一對（來源磚, 目標磚），用緊湊迴圈統計「（來源片段, 目標片段）→ [格數, 來源磚內最小的格子索引]」。做法同階段 1 的 `pairCnt` 與 `pairFirst`。
2. 每一對呼叫一次 `vote(類別, 舊編號, 格數, firstKey(來源磚, 最小索引))`。
3. 目標是空氣，或類別為 −1 的那些對不投票，同現在。
4. 位移不是單軸時（目前不會發生），走原本的逐格路徑。原本的逐格路徑保留，也給測試當對照（加一個模組層級開關 `VOTE_PAIRS`，預設開）。
5. `updateStats.voteCells` 維持原意，另加 `votePairs`。

**為什麼等價：**
- `vote` 對同一個（類別, 舊結構）累加格數、取最小的 first，總和與最小值和逐格做相同。
- 磚內索引 `i = z·256 + y·16 + x` 的大小順序，和 `scanKey` 在同一塊磚內一致（都是 z、y、x），所以「磚內最小索引」轉成 `firstKey` 就是最小的 scanKey。
- 每一格只屬於一個（類別, 舊結構），不同票的 first 不會相同，後面依 first 排序的結果也一樣。

### 6.2 換掉的磚的磚內分群交給幫手（`worker/owner.ts`）

階段 1 對每塊換掉的磚呼叫 `st.labelsOf(c.after)`，第一次用到時在主工人上做 `labelBrick`。fin 平移 1 是 2,462 塊、78 ms。

改成：在 `beginCommit` 之後、`pc.structs()` 之前：
1. 收集 `pc.changes` 裡 `after ≥ 0` 而且 `!st.hasLabels(after)` 的槽位。
2. 數量在 512 以上時，用載入時同一個工作 `labelBricks` 分給幫手：每批 `LABEL_BATCH`（128）塊，複製模式傳 bytes，共用模式傳 slots。結果用 `st.putLabels` 放回快取。
3. 少於 512 塊照舊，由階段 1 同步做。
4. 等待幫手的期間，適用工作包 5 第 5.4 小節的六條。
5. 這段搬到一個 owner 的私有函式 `labelChanged(changes)`，和載入時的分批程式共用。

`Doc.commit`（對照腳本用的同步路徑）不走幫手。

### 6.3 不做的事

階段 4（相連）與階段 1 的逐格比對不重寫；包 5 讓它們可以讓出就好。6.1、6.2 做完後名牌若仍超過 320 ms，回報各階段時間，不要自己改演算法。

### 6.4 驗收

- 指紋的 structs 與 keys 全部通過，特別是平移、多選平移、平移後合併或分裂的案例。
- `check struct` 加一項：同一步分別用新舊兩種投票路徑，傳給 `nameByVotes` 的 votes 陣列完全相同。
- `check threads`：四種工人組合（複製／共用 × 0 個／多個幫手）結果相同。
- `bench step`：fin 平移 1 的階段 6 在 40 ms 以下，名牌合計在 320 ms 以下。

---

## 工作包 7：共用記憶體模式成為正式路徑

**問題：** 跨來源隔離沒開時（現在的預設），資料池是一般的 ArrayBuffer，幫手讀不到。主圖層每個網格塊都要由主工人先把 (n+2)³ 格讀成顯示碼，再轉交出去（fin 平移 1 是 252 塊、168–222 ms、138.9 MB）。共用模式下，主工人只傳磚表的表值，讀格子在幫手上做。這段程式已經存在（`prepChunk` 的 `this.pool.shared` 分支），缺的是部署方式與預設。

### 7.1 部署

- 正式環境的 HTML、所有 JS 與 Worker 的回應，都加上兩個標頭：
  - `Cross-Origin-Opener-Policy: same-origin`
  - `Cross-Origin-Embedder-Policy: require-corp`
- `vite.config.ts`：
  - `preview` 一律送這兩個標頭。
  - `server` 維持用 `VITE_ISOLATE=1` 切換。
  - 註解改成「正式部署建議開啟；沒開時自動退回複製模式」。
- README 新增「部署」一節，寫清楚三件事：
  1. 要加的兩個標頭。
  2. 開啟後的限制：頁面載入的跨來源資源要帶 CORP 或 CORS 標頭；頁面若被別的系統用 iframe 嵌入，外層頁面也要隔離。
  3. 怎麼確認有開：`state` 事件的 `shared: true`，或主控台的 `crossOriginIsolated`。
- 複製模式保留，當作自動退路。兩種模式都要通過 `check threads`。

### 7.2 程式

- 不加任何畫面元素。`owner.worker.ts` 啟動時 `console.info` 一次目前是共用還是複製模式。
- 選取圖層在共用模式下仍由主工人準備。包 2 之後如果 `bench mesh` 顯示選取圖層的準備時間仍超過 50 ms，回報數字，不要先動手搬到幫手。
- 包 6 的 `labelBricks` 在共用模式下傳 slots（已支援）。

### 7.3 驗收

- `VITE_ISOLATE=1 npm run dev`，以及 `vite build` 後的 `vite preview`，都要 `state.shared === true`。
- `bench mesh` 加共用模式：fin 平移 1，主工人的主圖層準備時間在 20 ms 以下。
- `check threads` 四種工人組合通過。

---

## 工作包 8：拖多格時沿用上一格的走排結果

**問題：** 每一格都重新走一次所有的排，成本和格數成正比。fin 平移 8 的規則是 3,086 ms，每格約 386 ms；拖拉預覽大結構時，每多拖一格也是這個成本。包 3、4 讓每一格變便宜；這一包讓第 2 格起不必重走。

這是風險最高的一包，所以排在最後，前提是包 4 已完成（每一排都有變化點紀錄）。以下是設計方向；每條推導都要以 `grow1`、`shrink1` 實際寫入的格子為準，並用 8.2 的斷言模式逐條驗證過才能啟用。

### 8.1 做法

**排快取：** 每個（選取標記 id, 軸 a, 方向 s）一份，存在 `Overlay` 上：

```
rowKey → { cut, end, air, 變化點, 這一排貢獻的 F 材質, seq }
```

**外推一格之後**，這一排從切口到 W 的內容整段往外移一格，W 之外不變。下一格的走排結果可以從紀錄推出來，不必讀格子：
- **走到內容外框的排：** 新切口是 cut + s，變化點全部 + s。終點與最外面的空格，用這一格的 `edges(ov, a)` 重新決定，因為外框可能被別的排撐大。
- **碰到自己而停下的排：**
  - W 以內的變化點 + s。
  - W 與 W 外一格之間要重新比一次。
  - W 之外不變。
  - 這一排若已經沒有空格，air 是 NaN，下一格會回報 `'self'`。

**內縮一格之後**：
- 新切口正好是 cut − s 時：變化點全部 − s，最外面的空格位置不變。
- 新切口不是 cut − s（結構在這一排有缺口，或這一排已經沒有結構）：當作沒命中。

**命中條件**（兩條都成立才用快取，否則照包 4 的方式真的走一次，並更新快取）：
1. 這一格這一排的切口，等於上一格推算的切口。
2. 這條線在快取記錄之後，沒有被別的寫入碰到快取依賴的區間（切口到終點）。

**「別的寫入」的判斷：** 每次對某一排寫入，就在那條線記一筆 (seq, 最小位置, 最大位置)。查快取時，只要有一筆比快取新、區間重疊、又不是這份快取自己那次寫入，就作廢。平移時同一條線上，前面（外推）與後面（內縮）兩段不重疊，各自有效。

**其他規則：**
- `Overlay.rollback` 一律清空所有排快取（往回拖、被擋住的那一格都會走到）。`release` 不清。
- `structCuts`（掃選取標記找切口）與側向擴散 `visit`，每一格照舊真的做，不快取。

### 8.2 開關與驗證

- `rows.ts` 加模組層級的開關 `ROW_CACHE`，預設開。
- **雙跑：** `check edit` 把同一串操作在開、關兩種設定下各跑一次，每一格之後比對暫存層寫過的每塊磚與選取標記，必須完全相同。隨機序列改成每步 1–12 格，三個軸、外推、內縮、平移、單選、多選都要出現。
- **斷言模式**（只在 check 裡開）：命中快取時同時真的走一次，終點、空格、變化點、F 有任何不同就丟例外。

### 8.3 退場條件

雙跑、斷言或指紋有任何不符，修正三次仍然不符，就把 `ROW_CACHE` 預設關掉，程式留著，回報失敗的案例與當時的排內容。不准放寬命中條件以外的任何檢查來讓測試通過。

### 8.4 驗收

- 指紋、雙跑、斷言模式全部通過。
- 預覽：`PreviewSession` 逐格拖到 8、拖回 3、再拖到 6，結果等於直接做 6 格。
- `bench step`：fin 平移 8 的規則時間在 1,000 ms 以下；第 2 格起，每格的規則時間在第 1 格的 50% 以下。

---

## 工作包 9：收尾

- 更新 README：
  - 拿掉已移除的「固定」、「最多可外推 N 格」、`preview.ts` 的 `adjacentBox` 等描述，改成符合現在的程式。
  - 加入包 7 的「部署」一節。
  - 檢查指令一欄改成 `npm run check -- store|threads|edit|struct|mesh|golden`。
  - 加上 `npm run bench`。
- 更正 `scripts/run.mjs` 開頭的註解。
- `bench/results/v25-final.md`：每個目標指標的改前、改後與是否達標。

## 工作包 10：筆電量測頁

擴充既有的 `bench/index.html`／`bench/main.ts`，讓人在目標筆電上打開就能一次跑完：
- 載入。
- 五個量測操作，加上 fin 平移 8。
- 每個操作記：回覆時間，以及「最後一個 main 圖層網格送達」的時間。
- 同時記錄 long task 與記憶體。
- 結果以 JSON 顯示在頁面上，並提供下載按鈕。

在 README 寫怎麼用：`npm run build && npm run preview`，打開 `/bench/`。

## 4. 每一包交付時要附的東西

1. 改了哪些檔案，各一句說明。
2. `npm run check` 輸出的最後一行。
3. `bench` 的改前、改後對照表（同一台機器）。
4. 沒達標的指標、實測數字與原因。
5. 和這份計畫不一致的地方與原因。

## 5. 遇到問題時的處理

| 情形 | 處理 |
|---|---|
| 指紋不符 | 用案例名稱與步數重現，縮小到最少的步數，修程式。不准改指紋 |
| 指紋案例本身有錯（例如沒有走到該走的分支） | 新增一個正確的案例檔；舊檔不動，在回報裡說明 |
| 複製與共用模式的結果不同 | 先檢查共用模式是不是讀到被回收的槽位（`hold`／`unhold` 是否成對） |
| 改成產生器後規則變慢超過 5% | 把產生器往外層搬，讓內層迴圈維持一般函式 |
| 讓出期間查詢讀到半新半舊的資料 | 一定是違反工作包 5 第 5.4 小節的某一條；找出是哪個欄位在 `finish` 之前被改了 |
| 目標數字達不到 | 保留通過指紋的版本，回報數字與各段時間，不改運算規則 |

## 6. 需要人決定的事

| 決定 | 沒有答案時的預設 | 影響 |
|---|---|---|
| 正式環境能不能加跨來源隔離的兩個標頭 | 程式照包 7 做完，複製模式保留為退路；部署設定由人處理 | 不開的話，主圖層讀格子仍在主工人上（fin 平移 1 約 170–220 ms） |
| 頁面會不會被別的系統用 iframe 嵌入 | 假設不會 | 會的話外層頁面也要隔離，否則永遠是複製模式 |
| 包 8 驗證不過時，是否接受只做到包 4 | 接受：關掉開關並回報 | 拖多格的成本仍和格數成正比 |
| 目標筆電的型號與實測 | 施工時不處理，只準備好包 10 的量測頁 | 本文件的毫秒數只保證比例，秒數目標要在筆電上重新確認 |

## 7. 不在這份計畫內

- **內顯的繪圖負擔**（變淡時的半透明雙面繪製、抗鋸齒、畫面上的物件數）：要先有目標筆電的畫格量測才能決定怎麼改。包 10 的量測頁會先把數字收集起來。
- **運算規則本身**：外推與平移會把整排推到內容邊緣，這是最吃力情況的根源，但改它會改變運算結果，不屬於效能優化。
- **material、undo、redo、reset 的效能。**
