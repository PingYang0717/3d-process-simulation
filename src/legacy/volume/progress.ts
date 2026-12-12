// 舊核心的進度：和新版共用同一個 store（src/ui/progress.ts），舊頁面的 BusyBar 也讀得到。
export { type ProgressState, progressSnapshot, setProgress, subscribeProgress } from '../../ui/progress';
