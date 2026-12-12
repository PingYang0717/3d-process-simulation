# W8 量測（雲端容器，4 核，headless Chromium＋SwiftShader 軟體繪圖；不是目標筆電）

`npm run dev`（開發模式），主畫面，簡單範例 ×3（480×288×384），幫手預設個數，複製模式。
「含網格」＝從按下到網格全部送到畫面。

| 項目 | 一步 | 含網格 |
|---|---|---|
| 載入 ×3（到結構清單＋網格） | — | 1,940 ms |
| Poly 外推 1 | 505 ms | 1,499 ms |
| fin 外推 1 | 573 ms | 1,044 ms |
| fin 平移 1 | 1,508 ms | 1,959 ms |
| 復原 | — | 916 ms |

| 記憶體（JS heap） | |
|---|---|
| ×1 載入後 | 27 MB |
| ×3 載入後 | 29 MB |
| ×3 跑完上面全部 | 32 MB（目標 < 400 MB） |
| 畫面上的 geometry | 294 |

長任務（Long Task）：

- 拖拉預覽時最長約 115 ms；只轉視角（App 沒有工作）最長 87 ms，自動降畫質降到像素比 0.75。
- CPU profile：主執行緒時間大多是 `(program)`，也就是 SwiftShader 的原生 GL 呼叫；App 的 JS 很少（tick 9 ms、applyShadow 7 ms、ChangeList 6 ms）。
- 箭頭改成常駐（只更新位置與方向，不每次重建）之後，`(program)` 由 2,250 ms 降到 874 ms，`getParameters` 由 82 ms 降到 21 ms。
- 剩下的長任務是軟體繪圖的畫格；在有 GPU 的目標筆電上要重量才算數。

沒辦法在這裡量的：目標筆電上的畫格時間、正式打包（`vite build`）後的數字、共用模式（這次的開發伺服器沒開 `VITE_ISOLATE=1`，所以是複製模式；共用模式的步驟時間見 W5）。
