# Voxel 編輯效能計畫 v26：實作計畫

基準：`simple-version` 的 f63004c。
來源：使用者提供的「Voxel 編輯效能計畫 v26（給 agent）」。本文件在它的基礎上做了兩件事：

1. 逐項對照 f63004c 的程式，寫出每個工作包要改哪個檔案、哪個函式、怎麼驗收。
2. 加入使用者的新要求：這個版本拿掉 2D 相關功能和整個右側欄，獨立成工作包 U。

`docs/review-v26-drag-batch-labels-gpu.md` 的建議順序由本文件取代。

---

## 0. 這份計畫能不能解決我們討論的問題

| 討論過的問題 | 這份計畫怎麼處理 | 能解決嗎 |
|---|---|---|
| 筆電拖 Fin 時 CPU 滿載、風扇變大聲、出現進度條 | W1：拖曳中只在畫面上畫示意，不送計算；手停 0.25 秒才算一次 | **能**。拖曳期間擁有者的計算次數從每格一次降到 0 |
| 大結構拖曳時 3D 畫面完全不動（超過 64 個網格塊就不送預覽） | W1 的示意直接用選取圖層的網格位移，不受 64 塊限制 | **能** |
| 推 1 格後要等 1～2 秒才看到結果 | W2：交易一提交就先畫主圖層，名牌在背景補 | **畫面部分能**：提早約 0.5～0.8 秒看到結果。下一個操作仍要等名牌做完 |
| 推 n 格的時間和 n 成正比 | W4：要動的排沒換就合成一段一次算 | **部分**：簡單範例約快 4 倍；複雜範例平均仍有 4.2 段，約快 2 倍 |
| 名牌佔一半時間 | W5：先量，超過門檻才分給幫手 | **看量測結果** |
| 增量名牌出錯沒人知道 | W3：閒置時自動和從頭重建比對 | **能**（偵測一定有；自動修正看能否做乾淨） |
| 5,000 萬格以上「推 1 格」本身的成本 | 這一輪不處理，留在第 10 節讓人決定 | **不能**。整排要推到模型邊緣，模型越大這部分越慢。要根本解決只能改編輯規則，那會改變運算結果 |

結論：這份計畫能解決「拖曳時吃 CPU」和「看到結果太慢」，也能縮短推多格的時間。它不能讓 1 億格以上的「推 1 格」變快。這點和評估報告的結論一致，做完 W0～W5 之後要在筆電上量過再決定。

### 0.1 對照程式後要修正或補充的地方

計畫的描述大部分和 f63004c 相符。下面幾點和程式不同，或需要補上：

1. **右側欄裡有唯一的「推拉／平移」切換。** 切換在 `ActionPanel.tsx`。拿掉右側欄，平移就沒有入口了，但 W4c 和所有量測都需要平移。處理方式寫在 U.2：把切換搬到 3D 標題列。
2. **原計畫守則 2 說「其他工作包對 `src/pages/` 零改動」。** 工作包 U 一定要改 `src/pages/`，所以守則 2 改成：除了 U、W1、W2 第 4.2 節，其他工作包對 `src/pages/` 零改動。
3. **擁有者已經會自動取消舊的 previewTo。** `owner.ts` 的 `onMessage` 收到新的 previewTo 時，會把排著的舊請求回 cancelled，正在算的也標成取消。所以 W1 的 `abortTo()` 只是讓「手還在動、還沒送新的」的時候也能停掉計算，擁有者端確實不用改。
4. **主圖層的網格只讀格子，不讀名牌。** `prepChunk('main')` 走 `mainCodes(pool, table, hidden)`，共用模式走 `chunkTableCells`，都不碰 `doc.st`。所以 W2「先畫結果」可行。
5. **W2 提早送出的網格會帶舊版本號。** `flush` 用的是 `this.doc.version`，名牌做完之前還是上一版。前端的 `onMeshes` 和 `client.ts` 的重播快取都不看版本號，所以沒有影響。驗收時要確認這一點。
6. **W2 名牌中途出錯時的槽位問題。** 共用模式下，幫手可能正在讀新磚表的槽位，而 `pc.abort()` 會釋放這些槽位。重排時 `want` 的序號會讓舊結果作廢，所以畫面不會錯。但驗收時要用「名牌途中丟例外」那個檢查確認。
7. **忙碌期間 3D 點選確實被擋住。** `views.tsx` 的 pointer 處理會先看 `busyRef.current`。所以 W2 不變量 2 已經成立，不必另外處理。
8. **`samePartition` 在 `scripts/checks/struct.ts`**，`nameByVotes` 在 `src/core/struct/names.ts`，`pool.onFree` 已經被 `graph.ts` 和 `rowmask.ts` 串接。這些都和計畫的描述相同。
9. **拿掉 2D 之後，W1 第 3.4 節的「切面照舊只在精確結果回來時更新」就不適用了。** 另外 `pvLive.tick` 原本只用來刷新切面，也可以一起簡化。

---

## 1. 守則（沿用原計畫，第 2 條改寫）

1. 運算結果不變。`npm run check` 全部通過（含 `scripts/golden/` 的指紋）才能進下一項。指紋不准重新產生，只能新增。
2. 只有三處可以改變畫面行為：工作包 U、W1，以及 W2 的第 4.2 節。其他工作包對 `src/pages/` 零改動。
3. `worker/protocol.ts` 只允許新增 `structCheck` 事件。U 不刪協定裡的 `slice` 請求，因為檢查腳本還在用。
4. 一個工作包一個 commit，W4 分三個。commit 訊息附改前、改後的實測數字，在同一台機器上量。
5. 目標數字是估計。達不到時保留已經通過檢查的版本，回報實測數字和原因。
6. 每個新的快路徑都要有模組開關和「開＝關」雙跑檢查。雙跑不過就預設關掉並回報。

---

## 2. 順序

| 順序 | 工作包 | 前置 | 主要檔案 |
|---|---|---|---|
| 1 | W0 基準量測 | 無 | `scripts/bench.ts`、`bench/` |
| 2 | **U 拿掉 2D 與右側欄**（新增） | W0 | `src/pages/Section3D/*`、`src/styles` |
| 3 | W1 拖曳只畫示意 | U | `index.tsx`、`views.tsx`、`core/client.ts` |
| 4 | W2 先畫結果、名牌在背景補 | W0 | `core/worker/owner.ts` |
| 5 | W3 名牌自動對答案 | W2 | `core/struct/verify.ts`（新增）、`owner.ts`、`protocol.ts` |
| 6 | W4a 外推分段 | W0 | `core/edit/rows.ts`、`engine.ts`、`session.ts` |
| 7 | W4b 內縮分段 | W4a | 同上 |
| 8 | W4c 平移分段 | W4b | 同上 |
| 9 | W5 名牌分給幫手（先量再決定） | W2 | `core/struct/update.ts`、`core/worker/` |

U 排在 W1 前面的理由：W1 要改 `index.tsx` 和 `views.tsx`，先把切面和右側欄拿掉，W1 要處理的地方比較少，也不用再顧切面的預覽更新。W0 只量核心，不受介面影響，所以排在 U 之前，量到的是乾淨的改前基準。

---

## 3. W0 基準量測

照原計畫第 2 節。實作細節：

### 3.1 `scripts/bench.ts`
- `step` 子命令：
  - 加上複雜範例（`demoComplexVolume`）的四個操作：最大的結構外推 8 格、平移 8 格、內縮 4 格，以及一個「每一格都換排」的操作（由 `segments` 挑出）。
  - 簡單範例加上「fin 側面外推 8 格」。
  - 每個操作多記一個欄位 `meshFinalMs`：從開始到主圖層最後一批網格（final）送達的時間。
- `segments`（新子命令）：
  - 對每個結構、六個方向，逐格呼叫 `pushCuts`，比較這一格的 `all` 是否等於上一格每個切口加一格，記下「換排發生在第幾格」。
  - 輸出 JSON：每個操作一筆 `{ key, dir, n, breaks: number[] }`，再加上總表（8 格都同一批的比例、平均段數）。
  - 這份輸出存成 `bench/results/v26-segments-*.json`，是 W4 的標準答案。
- `drag`（新子命令）：
  - 用 `node-owner.ts` 加 `node-helper.ts` 組出真的擁有者和幫手。
  - 模擬拖曳：`previewStart`，每 60 ms 送一次 `previewTo(n)`，n 從 1 到 8；停 1 秒，再送 `apply({ fromPreview: true })`。
  - 記錄：擁有者實際開始算的 previewTo 次數、拖曳期間擁有者忙碌的總時間、放開到回覆的時間、放開到主圖層 final 的時間。
  - 擁有者端用一個只在 bench 開的計數器（`ownerStats`，模組層級物件）記錄 previewTo 開始次數和忙碌時間，不進協定。
  - 拖曳節奏做成參數。W1 之後前端改成手停才送，bench 用 `--pause` 模擬新行為，`--legacy` 模擬舊行為，兩種都量。
- 結果寫到 `bench/results/v26-before-*.json`。

### 3.2 `bench/index.html`、`bench/main.ts`
- 加上 `drag` 情境和複雜範例操作。
- 每個操作同時顯示「回覆 ms」和「主圖層網格送達 ms」。

### 3.3 驗收
- 未改核心時 `npm run check` 全部通過。
- `bench segments` 的總表要和原計畫第 1.3 節一致：簡單 ×1 為 68%、1.6 段，複雜 ×1 為 18%、4.2 段。不一致就停下來回報。
- 另外量一次 `probe`（選取結構時擁有者算的「會帶動誰」）在 ×3 的時間，寫進基準。拿掉右側欄之後，probe 只剩「內縮會不會讓結構消失」的用途，這個數字決定 U.3 要不要調整它。

---

## 4. U 拿掉 2D 與右側欄（新增）

只改前端，核心零改動。

### 4.1 要拿掉的 2D 功能
| 拿掉的東西 | 位置 |
|---|---|
| 三張切面、切面展開列、放大的切面（`big`） | `index.tsx` 的 `slice`、`mainSlice`、`slicePos`、`slices-bar`、`SliceFeed` |
| 切面元件 | 刪除 `SliceZoom.tsx`、`SliceOverlay.tsx`、`drawSlice.ts`、`sliceXf.ts`；`views.tsx` 的 `SliceView`；`views.lazy.tsx` 的 `SliceView` |
| 3D 裡標示切面位置的十字線 | `views.tsx` 的 `cross`（建立、更新、`Ctx` 欄位） |
| 十字位置 | `editor.ts` 的 `cursor`、`setCursor`、`stepCursor`；`index.tsx` 頁尾的「十字 (x, y, z)」 |
| 切面相關的文字 | 視角按鈕「正視」的提示「和下方第一張切面同方向」改成「XY 正面」；操作說明裡提到切面的字句 |
| 切面相關的狀態 | `slicesOpen`、`zoomMemory`、`AXIS_NAME`（如果沒有其他地方用）；`PvLive.tick`（只剩 `active`） |

保留的部分：
- 核心的 `slice` 請求、`core/mesh/slice.ts`、`client.slice()`。檢查腳本（threads、mesh、golden、fingerprint）都還在用，刪掉會動到指紋。
- 擁有者「預覽期間延後切面請求」的邏輯不動。沒有人送切面請求，它就不會作用。

`editor.ts` 裡選取結構時會 `setCursor` 到結構中心，這行一起拿掉。`pickInSlice`、`ctxInSlice`、`stepFns` 也一起拿掉。

### 4.2 要拿掉的右側欄
整個 `<aside className="inspector">` 和收合後的 `rail right` 都拿掉，包括：
- `ActionPanel.tsx`：推拉或平移、哪一面、內縮和外推按鈕、平移方向鍵、每次幾格、會帶動誰。
- `ChangeList.tsx`、`changes.ts`：「改了哪些」和「全部還原」。
- 右欄底部的最近一步說明和「復原」連結。
- `rightW`、`rightOpen` 兩個儲存值和右側的 `Resizer`。

拿掉後需要補上的入口：
1. **推拉／平移切換（必要）。** 在 3D 標題列的 `tools` 前面加一個小的 `Segmented`，選項為「推拉」「平移」，綁 `ed.tool` 和 `ed.setTool`。沒有它就沒辦法平移。
2. **最近一步的說明。** 原本在右欄底部。改成 3D 頁尾左邊顯示 `ed.last?.text`（滑鼠移到箭頭上時照舊顯示提示）。這屬於畫面行為，在 U 裡處理。
3. **鍵盤操作保留。** 選取後按方向鍵（平移時搬一次、推拉時選面），按 ＋／－ 外推或內縮。每次幾格原本在面板上設定，面板拿掉後固定為 1 格：`stepN` 改成常數 1，拿掉 `usePersisted('v17n')`。
4. **「全部還原」不補。** 使用者要求整個右側欄拿掉，要回到原始狀態可以連按復原，或重新載入範例。這點寫進 README。

### 4.3 拿掉後可以省下的擁有者工作
- `editor.ts` 每個版本都會呼叫 `client.changes()`（「改了哪些」的資料來源），會在擁有者上比對整份結構清單。`ChangeList` 拿掉後這個呼叫一起拿掉。`diffCount` 來自 summary 事件，不受影響。
- `probe` 要保留：拖曳放開時 `needsAsk` 靠它的 `vanishAt` 判斷要不要先問「會整個消失」；`follow` 也用在每一步的說明文字。如果 W0 量到 probe 在 ×3 超過 100 ms，就改成只在「推拉」模式、而且選取改變後閒置 300 ms 才送。這也是畫面行為，在 U 裡處理並回報。

### 4.4 版面
- `.body` 剩左欄結構清單和中間的 3D。CSS 裡 `.inspector`、`.rail.right`、`.slices*`、`.slice-*`、`.canvas-area.enlarged` 相關規則一起刪掉。
- 左欄的結構清單保留（使用者只要求拿掉右側）。

### 4.5 驗收
- `npx tsc -b`、`npm run build`、`npm run check` 全部通過。核心沒有改，指紋一定相同。
- 用 Playwright 開頁面截圖（swiftshader）：看得到完整 3D 模型；沒有切面和右側欄；3D 標題列有「推拉／平移」切換。
- 切到平移，拖箭頭搬 2 格，結果和改版前相同（用 `client.apply` 對同一個操作比對 voxels 指紋）。
- 打包大小：`views` 分塊應該變小，在 commit 訊息附上改前改後的大小。
- README：「畫面」一節更新；拿掉切面與右側欄的說明，寫明怎麼切換推拉和平移、鍵盤操作、每次固定 1 格。

---

## 5. W1 拖曳時只畫示意

照原計畫第 3 節。補上實作細節：

### 5.1 `core/client.ts`
- `preview.to(n)` 回傳的 promise 帶 `id`（目前 `call` 已經有 `id`，只是 `to` 包了一層 `async` 把它吃掉）。改成：

  ```ts
  private pvFly: number | null = null;
  preview = {
    to: (n) => { const p = this.call<PreviewReply>('previewTo', { n, seq: ++this.previewSeq }); this.pvFly = p.id; return p.then((r) => ({ ...r, stop: this.blockOut(r.stop), box: this.boxOut(r.box) })).finally(() => { if (this.pvFly === p.id) this.pvFly = null; }); },
    abortTo: () => { if (this.pvFly !== null) this.cancelCall(this.pvFly); },
    ...
  };
  ```
- 原本 `to` 會把回覆的 `stop`、`box` 轉成前端座標（`blockOut`、`boxOut`）。這段要保留，只是改成在 `.then` 裡做。

### 5.2 `index.tsx` 的 `usePreviewDrag`
- 新常數 `PREVIEW_PAUSE_MS = 250`。
- `st` 多一個 `timer`、`exactN`（目前畫面上精確結果對應的 n，沒有就是 null）、`ghostN`（現在要畫示意的 n）。
- `move(op)`：
  - 換結構或方向：照舊 `preview.start`，清計時器，`exactN = null`。
  - n 改變：`ghostN = n`，通知 3D 畫示意（見 5.3）；如果有 previewTo 在飛就 `abortTo()`；重設計時器，時間到才 `send(n)`。
  - 原本的 `inflight` 和 `pending` 合併邏輯保留：計時器到時如果還有一個在飛（理論上已被取消，但回覆還沒回來），就記成 pending。
- `send` 的回覆：`exactN = r.done`。`r.done < n`（被擋住）時 `ghostN = r.done`，示意縮回。
- `release(op)`：清計時器，其餘照舊。
- `move(null)` 和 Esc：清計時器，照舊 `preview.cancel()`，通知 3D 收掉示意。
- 示意的狀態用一個 `LiveValue<Ghost | null>` 傳給 `View3D`，避免每格重繪整頁：

  ```ts
  interface Ghost { kind: 'push' | 'translate'; dir: Vec3; n: number; exact: boolean }
  ```

### 5.3 `views.tsx` 的示意
- 新函式 `syncGhost(c: Ctx, g: Ghost | null)`，`View3D` 訂閱 ghost 的 LiveValue，變了就呼叫。
- `Ctx` 加上 `ghost: Group`（放在 `core` 底下）和 `clip: Plane`。
- 材質：從選取圖層的材質複製一份，設 `transparent: true`、`opacity: 0.45`、`depthWrite: false`。只建一次。
- 幾何：每個 `layers.selection.parts` 的 mesh，建一個 `new Mesh(part.geometry, ghostMat)`，加在 ghost 群組。清掉時只從群組移除，**不** dispose 幾何。
- 平移：每份複本 `position` 加上方向 × n（core 群組底下有 y 翻轉，要用 core 的本地座標）。
- 外推（n > 0）：位移 1..n 各畫一份。總數 = 選取網格數 × n，超過 256 就只畫第 n 格，加上平均取樣的幾份。
- 內縮（n < 0）：不畫複本。對選取圖層和它的邊線材質設定 `clippingPlanes = [clip]`，平面法向量朝內，位置在切口往內 |n| 格。renderer 要 `localClippingEnabled = true`。拖曳結束時把 `clippingPlanes` 設回空陣列。
- 顯示規則：
  - `g && !g.exact`：顯示 ghost，隱藏 `layers.preview` 的所有 mesh。
  - `g && g.exact`：隱藏 ghost，顯示預覽圖層。
  - `applyShadow`（主圖層和選取圖層「被預覽蓋住就隱藏」的那段）在預覽圖層隱藏時要當作沒有預覽。
- 方向確認：寫一個 Playwright 檢查，平移 3 格的示意外框，要和提交後新的選取外框重合（誤差 0 格）。

### 5.4 文字
- `dragTip` 在 `!exact` 時加上「示意，停一下顯示精確結果」。
- `TooBigNote` 照舊。

### 5.5 驗收
- `check threads` 加一項：`previewTo(8)` 算到一半時 `cancelCall`，工作階段仍然有效，`done` 不變；接著 `to(5)` 再 `apply({ fromPreview: true })`，結果等於直接做 5 格。
- `bench drag --pause`：拖過 8 格的期間 previewTo 開始 0 次，停下後 1 次。
- `npm run build` 通過。
- 交給人手動確認的清單（寫進 commit 訊息）：
  - 大結構平移時，示意跟著走。
  - 停下來會出現精確結果。
  - 放開後結果正確。
  - 按 Esc 後示意消失，裁切平面還原。
  - 內縮時裁切的位置正確。
  - 多選時每個結構都有示意。

---

## 6. W2 先畫結果，名牌在背景補

照原計畫第 4 節。具體改法全部在 `core/worker/owner.ts`：

### 6.1 欄位與 `table()`
```ts
private early: { table: BrickTable; keys: Set<number> } | null = null;

private table(layer: LayerId): BrickTable {
  if (layer === 'main' && this.view.book === 'base') return this.doc.base;
  if (layer === 'main' && this.early) return this.early.table;
  return this.doc.cur;
}
```
注意：`rebuildAll` 和 `setView` 的 `hiddenChanged` 也會呼叫 `table('main')`。`setView`（`view` 請求）不在寫入佇列裡，名牌讓出期間可能被處理。所以在 `setView` 開頭加一個判斷：`early` 存在時，把這個請求放進 `deferred`，等 `early` 清掉之後再處理。這樣可以避免主圖層一半舊、一半新。

### 6.2 `finishCommit`
```ts
private async finishCommit(id, pc) {
  if (!isPending(pc)) return pc;
  const chunks = this.planner.afterStep(pc.changes);
  const keys = new Set(chunks.map(([x, y, z]) => chunkKey(x, y, z)));
  if (this.view.book === 'cur' && EARLY_MAIN.on) {
    this.early = { table: pc.table, keys };
    this.scheduleChunks('main', chunks, PRIORITY.step);
    for (const k of keys) this.dropChunk('selection', k);   // 第 4.2 節
  }
  try {
    ...（原本的名牌流程）
    const res = pc.finish(r.value);
    return res;
  } catch (e) {
    pc.abort();
    if (this.early) { const ks = [...this.early.keys]; this.early = null; this.scheduleChunks('main', ks.map(chunkVec), PRIORITY.step); this.scheduleChunks('selection', ks.map(chunkVec), PRIORITY.step); }
    throw e;
  } finally { /* 成功時在 afterStep 清 */ }
}
```

### 6.3 `afterStep`
- 多一個參數 `skipMain: Set<number> | null`。主圖層的網格塊在 `skipMain` 裡的就不再排。`apply` 呼叫時傳 `this.early?.keys`，然後清掉 `this.early`。
- 選取圖層照舊排，包含剛剛被 `dropChunk` 的那些。
- 復原、重做、還原、換材質不走 `finishCommit`，`skipMain` 傳 null，行為不變。

### 6.4 開關
`export const EARLY_MAIN = { on: true }`。關掉時行為和 f63004c 完全相同。

### 6.5 驗收
- `check threads` 加三項（原計畫第 4.4 節）：
  - ×3 fin 平移 1：主圖層 final 早於 apply 回覆。
  - 提早送出的每個網格塊，雜湊等於回覆之後全量重建的同一塊。
  - 名牌途中丟例外（用測試掛鉤讓 `structs()` 在第 3 個階段丟錯）：主圖層網格回到提交前，資料池用量回到提交前。
- 加一項：`EARLY_MAIN.on` 開關兩種，同一串操作之後主圖層所有網格塊的雜湊相同。
- 指紋全部通過。
- `bench step`：「主圖層網格送達」提早至少名牌時間的 70%；「回覆」不慢超過 5%。

---

## 7. W3 名牌自動對答案

照原計畫第 5 節。實作細節：

### 7.1 `src/core/struct/verify.ts`（新增）
- 把 `scripts/checks/struct.ts` 的 `samePartition` 搬過來，改成產生器：

  ```ts
  export function* verifySteps(doc: Doc): Generator<void, { ok: boolean; detail: string }>
  ```
  每 8 ms 讓出一次（用 `rowClock` 那種寫法）。
- 重建用的 `Structures` 讀 `doc.st` 的磚內名牌快取（唯讀），不掛 `pool.onFree`，不呼叫 `putLabels`。需要在 `Structures` 加一個唯讀建構方式，例如 `Structures.view(cacheFrom)`。
- `scripts/checks/struct.ts` 改成 `runSync(verifySteps(doc))`。

### 7.2 擁有者排程
- `owner.ts` 新增 `idleTimer`：每次寫入完成時重設為 2 秒。時間到時，如果沒有寫入在排、沒有預覽工作階段、幫手池沒有待辦，而且這個版本還沒驗過，就開始驗證。
- 驗證放在一個可以中斷的迴圈裡：每次讓出之後檢查 `this.writes.length` 和 `this.session`，有就放棄，下次閒置再來。唯讀查詢在讓出點自然會被處理。
- 開關 `STRUCT_VERIFY = { on: typeof window !== 'undefined' }`；Node 的 check 和 bench 預設關。

### 7.3 事件
- `protocol.ts` 的 `OwnerEvent` 加 `{ event: 'structCheck'; version: number; ok: boolean; detail: string }`。
- 不一致時 `console.error`，帶上版本號、第一個不同的地方，以及最近一步的操作（`doc` 已經記了 `lastOp`；如果沒有就在 `apply` 裡記）。
- `client.ts` 把它當一般事件轉發，前端不處理；`bench/main.ts` 記進 JSON。

### 7.4 自動修正（第二步）
照原計畫第 5.4 節。先只做偵測，commit 一次。自動修正另外一個 commit；如果歷史部分需要大改 `history/`，就不做並回報。

### 7.5 驗收
照原計畫第 5.5 節。弄壞 `doc.st` 的測試掛鉤放在 `scripts/checks/struct.ts`，不進 `src/`。

---

## 8. W4 推多格時分段一次算

照原計畫第 6 節。對照 f63004c 的實作要點：

### 8.1 `rows.ts`
- `pushCuts` 加一個選用參數 `rec: VisitLog | null`。擴散（`visit`）每做一次「真的讀了格子的判斷」就記一筆 `{ r, nr, L, ok }`；因為 `all.has(nr)` 跳過的不記。`rec` 為 null 時不記，路徑和現在相同。
- 新函式 `segmentLen(ov, rows, rec, a, s, grow, kMax): number`：照原計畫第 6.2 節的兩張表推算第 j 格的判斷結果，回傳段長 k（1..kMax）。外推和內縮各有自己的可省讀取規則。
- `writeShift` 加參數 `k`（預設 1），從最外面往內寫。
- 新產生器 `growK(ov, id, a, s, kMax)`、`shrinkK(...)`：做一次 `pushCuts(rec)`，算 `k = segmentLen(...)`，條件不成立（自碰排、被擋住、消失）就回傳 `k = 0`，交給呼叫端走 `grow1`／`shrink1`。成立就用 `writeShift(k)` 寫完，`ov.bounds` 一次擴 k。
- 開關 `export const BATCH = { on: true, assert: false }`。

### 8.2 `engine.ts` 的 `runOp`
- 單選（`tags.length === 1`）而且 `BATCH.on` 時，每一段之前 `checkpoint`，呼叫 `growK`／`shrinkK`；`k = 0` 就走原本的 `unitStep` 做一格。
- `done` 每段加 k；`Progress` 照舊。
- `BATCH.assert`：每段做完後另外開一個暫存層，用逐格路徑從段的起點做同樣格數，逐磚比對；F 也比對。

### 8.3 `session.ts`
- `PreviewSession` 多記一個 `segStart: number[]`（每一層 checkpoint 對應的格數）。
- 往回拖到某段中間的第 m 格：rollback 到那段的起點，再往前算到 m（這次限制 `kMax = m - 起點`）。

### 8.4 平移（W4c）
照原計畫第 6.5 節，先做「兩側互不干擾」的保守判斷。雙跑不過就讓平移維持逐格，另外回報。

### 8.5 驗收
照原計畫第 6.7 節。`check edit` 的雙跑序列需要涵蓋：每步 1～12 格、三個軸、外推、內縮、平移、單選、多選，兩個範例都要跑。

---

## 9. W5 名牌分給幫手

照原計畫第 7 節：先量，再按門檻決定。量測用 `doc.metrics` 加上各階段的時間（`update.ts` 的 8 個階段已經有進度階段名稱，在每個階段結束時記 `performance.now()` 即可）。

---

## 10. 全部完成後

- 寫 `bench/results/v26-final.md`：原計畫第 1.1 節的表、拖曳情境、段數統計，改前改後對照。
- 更新 README：
  - 拖曳的新行為。
  - 拿掉 2D 和右側欄之後的操作方式。
  - `BATCH`、`EARLY_MAIN`、`STRUCT_VERIFY` 三個開關。
  - `structCheck` 事件。
- 每個工作包完成後提醒：在目標筆電上打開量測頁重跑，把 JSON 存進 `bench/results/`，檔名要含筆電型號。

## 11. 需要人決定的事

| 決定 | 預設 |
|---|---|
| 拖曳時只看到示意，手停才出現周圍跟著動的材質 | 已同意 |
| 拿掉右側欄後，「推拉／平移」切換搬到 3D 標題列 | 照這樣做（沒有它就無法平移） |
| 每次幾格固定為 1 格（只影響鍵盤操作；拖曳不受影響） | 照這樣做 |
| 「全部還原」不另外補入口 | 照這樣做 |
| 左欄結構清單保留 | 保留 |
| 正式環境是否加跨來源隔離的兩個標頭 | 未決定 |
| 目標筆電型號、核心數、量測頁結果 | 未提供 |
| 名牌自動修正做不乾淨時，只交付偵測 | 接受 |
| 平移分段驗證不過時，平移維持逐格 | 接受 |
| 改編輯規則（只動發生變化的地方） | 這一輪不改 |
