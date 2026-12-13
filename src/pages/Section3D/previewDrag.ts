// 拖拉預覽的狀態機（plan v24 §3.6；plan v26 W1；plan v27 §8.1）。不依賴 React；外部能力從建構時傳入，方便用假的 client 與假的時鐘測試。
import type { Vec3 } from './model';
import type { Op } from './editor';
import type { Ghost } from './view3d/types';
import type { PreviewReply } from '../../core/client';

/** 手停多久才請擁有者算精確結果（plan v26 W1）。 */
export const PREVIEW_PAUSE_MS = 250;

/** PreviewDrag 需要的外部能力。 */
export interface PreviewDeps {
  preview: {
    start: (q: { keys: string[]; kind: 'push' | 'translate'; dir: Vec3 }) => Promise<unknown>;
    to: (n: number) => Promise<Pick<PreviewReply, 'meshed' | 'done'>>;
    abortTo: () => void;
    cancel: () => void;
  };
  setDragging: (on: boolean) => void;
  setGhost: (g: Ghost | null) => void;
  setTooBig: (on: boolean) => void;
  getTooBig: () => boolean;
  commitAsk: (op: Op) => Promise<unknown>;
  commitPreview: (op: Op) => Promise<unknown>;
  vanishCheck: (op: Op) => Promise<number>;
  askVanish: (op: Op, v: number) => void;
  timers: {
    set: (fn: () => void, ms: number) => unknown;
    clear: (h: unknown) => void;
  };
}

const sigOf = (op: Op) => (op.kind === 'material' ? '' : `${op.kind}|${op.keys.join(',')}|${op.dir.join()}`);
const nOf = (op: Op) => (op.kind === 'material' ? 0 : op.n);

/**
 * 按下箭頭開一個工作階段。拖的時候不送計算，3D 只畫示意（ghost）；格數停在同一個值 PREVIEW_PAUSE_MS 才送 to(n)。
 * 格數又變了：正在算的那一個取消（工作階段退回上一個做完的格數），重新計時。
 * 平移換了方向、換了結構就重開。放開：最後的 n 還沒算就先送，再「套用預覽」；示意留到這一步做完。
 */
export class PreviewDrag {
  private sig = '';
  private kind: 'push' | 'translate' = 'push';
  private dir: Vec3 = [0, 0, 0];
  /** 目前拖到的格數。 */
  private n = 0;
  private inflight = false;
  /** 正在算的那一個 to 的格數。 */
  private flyN: number | null = null;
  private pending: number | null = null;
  /** 擁有者那邊工作階段目前所在的格數（最後一個算完的 to）；null＝還沒有。 */
  private exactN: number | null = null;
  private timer: unknown = null;

  constructor(private readonly d: PreviewDeps) {}

  private clearTimer() {
    if (this.timer) this.d.timers.clear(this.timer);
    this.timer = null;
  }
  private showGhost(n: number, exact: boolean, big = false) {
    this.d.setGhost(n ? { kind: this.kind, dir: this.dir, n, exact, big } : null);
  }
  private send(n: number) {
    this.inflight = true;
    this.flyN = n;
    const sig = this.sig;
    this.d.preview.to(n).then(
      (r) => {
        if (this.sig !== sig) return;
        this.exactN = n;
        this.d.setTooBig(!r.meshed);
        // 現在拖到的就是這一格：精確結果回來了（被擋住時示意縮回做得到的格數）
        if (this.n === n) {
          const done = Math.sign(n) * r.done;
          this.showGhost(done, r.meshed, !r.meshed);
        }
      },
      () => {},
    ).finally(() => {
      this.inflight = false;
      this.flyN = null;
      if (this.sig === sig && this.pending !== null) {
        const p = this.pending;
        this.pending = null;
        if (p !== this.exactN) this.send(p);
      }
    });
  }
  private stop(keepGhost = false) {
    this.clearTimer();
    if (!this.sig) return;
    this.sig = '';
    this.pending = null;
    this.exactN = null;
    this.n = 0;
    this.d.setTooBig(false);
    if (!keepGhost) this.d.setGhost(null);
    this.d.setDragging(false);
  }

  /** 拖拉中：op＝null 收掉。 */
  move = (op: Op | null) => {
    if (!op || op.kind === 'material') {
      if (this.sig) this.d.preview.cancel();
      this.stop();
      return;
    }
    const sig = sigOf(op);
    if (sig !== this.sig) {
      // 新的工作階段（擁有者依序處理：start 一定在之後的 to 前面）
      if (this.inflight) this.d.preview.abortTo();
      this.clearTimer();
      this.sig = sig;
      this.kind = op.kind;
      this.dir = op.dir;
      this.exactN = null;
      this.pending = null;
      this.n = 0;
      this.d.setDragging(true);
      void this.d.preview.start({ keys: op.keys, kind: op.kind, dir: op.dir }).catch(() => {});
    }
    const n = nOf(op);
    if (n === this.n) return;
    this.n = n;
    this.clearTimer();
    this.pending = null;
    if (n === this.exactN && !this.inflight) {
      // 回到剛算過的格數：預覽圖層就是它
      this.showGhost(n, !this.d.getTooBig(), this.d.getTooBig());
      return;
    }
    this.showGhost(n, false);
    if (this.inflight && this.flyN !== n) this.d.preview.abortTo();
    this.timer = this.d.timers.set(() => {
      this.timer = null;
      if (this.n !== n) return;
      if (this.inflight) this.pending = n;
      else this.send(n);
    }, PREVIEW_PAUSE_MS);
  };

  /** 放開：同一個工作階段就提交它；要先問（會整個消失）或沒有工作階段就照一般的方式。 */
  release = async (op: Op) => {
    this.clearTimer();
    const same = this.sig && this.sig === sigOf(op);
    if (!same) {
      if (this.sig) this.d.preview.cancel();
      this.stop();
      void this.d.commitAsk(op);
      return;
    }
    // 內縮：先確認會不會讓結構整個消失（試算還沒有就當場要）
    const v = await this.d.vanishCheck(op);
    if (this.sig !== sigOf(op)) return; // 等試算的時候已經開始下一次拖拉
    if (v) {
      this.d.preview.cancel();
      this.stop();
      this.d.askVanish(op, v);
      return;
    }
    const n = nOf(op);
    // 最後的 n 還沒算（也不是正在算的那一個）就先送；擁有者依序處理，提交一定在它之後
    if (this.exactN !== n && this.flyN !== n) void this.d.preview.to(n).catch(() => {});
    this.pending = null;
    // 示意留到這一步做完（主圖層換成新結果）
    this.stop(true);
    void this.d.commitPreview(op).finally(() => {
      if (!this.sig) this.d.setGhost(null);
    });
  };

  /** 元件卸載：只清掉等待中的計時器（plan v27 §8.1 唯一的行為修正）。 */
  dispose() {
    this.clearTimer();
  }
}
