// 預覽工作階段（plan v24 §3.6）：按下箭頭建立一個暫存層並留著；拖到第 n 格只多做差的那幾格，往回拖就 rollback 到那一格。
// 放開時把暫存層直接提交（不重算）。版本號改變時作廢。
import type { Doc, PendingCommit, StepResult } from '../doc';
import { type Block, type MoveKind, type Progress, type Vec3 } from '../types';
import { type MoveOp, blockKey, runOp } from './engine';
import { opOf } from './ops';
import type { Overlay } from './overlay';

export interface PreviewQuery {
  keys: string[];
  kind: MoveKind;
  dir: Vec3;
}

export interface PreviewState {
  done: number;
  stop: Block | null;
}

export class PreviewSession {
  readonly version: number;
  private ov: Overlay;
  private tags: number[];
  private ids: number[];
  /**
   * 暫存層的第 cp 層＝做完 levelSteps[cp] 格的樣子；levelAlive[cp]＝那時每個結構還在不在（往回拖時恢復）。
   * 逐格時一層一格；分段（plan v26 W4）時一層可以是好幾格，往回拖到一段的中間：回到那一段的起點再往前算。
   */
  private levelSteps: number[] = [];
  private levelAlive: boolean[][] = [];
  private alive: boolean[];
  /** 目前的方向（push 可以外推或內縮：+1／-1）。 */
  private sign = 1;
  done = 0;
  /** 往前做被擋住的原因（之後再往前拖也不必重試）。 */
  stop: Block | null = null;
  /** 最近一次回報的 stop。 */
  private shown: Block | null = null;

  constructor(
    private doc: Doc,
    readonly q: Omit<PreviewQuery, 'kind'> & { kind: string },
  ) {
    opOf(q.kind);
    this.version = doc.version;
    const o = doc.overlay(q.keys);
    this.ov = o.ov;
    this.tags = o.tags;
    this.ids = o.ids;
    this.alive = this.tags.map(() => true);
  }

  get valid() {
    return this.doc.version === this.version;
  }

  get overlay() {
    return this.ov;
  }

  private op(n: number): MoveOp {
    return { kind: this.q.kind, keys: this.q.keys, dir: this.q.dir, n };
  }

  /** 拖到第 n 格（操作的 signed 為真時 n 可以是負的＝內縮；否則只看大小）。 */
  *to(n: number): Generator<Progress, PreviewState> {
    const sign = opOf(this.q.kind).signed && n < 0 ? -1 : 1;
    const want = Math.abs(n);
    if (sign !== this.sign) {
      this.back(0);
      this.sign = sign;
    }
    if (want < this.done) this.back(want);
    if (want > this.done && !this.stop) {
      // 每一段開始時記下這一層＝做完幾格（做到一半被取消：abort 回到最後做完的那一段）
      const g = runOp(this.ov, this.op(sign * want), this.tags, this.alive, this.done, (cp, d) => {
        this.levelSteps.length = cp;
        this.levelAlive.length = cp;
        this.levelSteps.push(d);
        this.levelAlive.push(this.alive.slice());
        this.done = d;
      });
      let r = g.next();
      while (!r.done) {
        yield r.value;
        r = g.next();
      }
      this.done = r.value.done;
      if (r.value.stop) this.stop = blockKey(this.doc.st, this.ov, r.value.stop);
    }
    // 被擋的那一格在要求的範圍外（例如拖回比被擋更前面）：不算被擋
    this.shown = want > this.done ? this.stop : null;
    return { done: this.done, stop: this.shown };
  }

  /** 做到一半被取消（新的 previewTo 到了）：回到最後做完的那一段。 */
  abort() {
    this.back(this.done);
  }

  /**
   * 回到做完 m 格之前最近的一層：起點不超過 m 的最後一層（rollback 到那一層＝做完它的起點格數的樣子）。
   * 那一層的起點比 m 前面（m 在一段的中間）時，done 停在起點，呼叫端再往前算到 m。
   */
  private back(m: number) {
    let cp = this.levelSteps.length - 1;
    while (cp >= 0 && this.levelSteps[cp] > m) cp--;
    if (cp < 0) {
      this.ov.rollback(0);
      this.done = 0;
      this.alive = this.tags.map(() => true);
      cp = 0;
    } else {
      this.ov.rollback(cp);
      this.done = this.levelSteps[cp];
      this.alive = this.levelAlive[cp].slice();
    }
    this.levelSteps.length = cp;
    this.levelAlive.length = cp;
    this.stop = null;
  }

  /** 提交目前的預覽（不重算；同步）。 */
  commit(): StepResult {
    if (!this.valid) throw new Error('stale');
    return this.doc.commit(this.ov, this.op(this.sign * Math.max(this.done, 1)), this.done, this.shown, this.ids);
  }

  /** 提交目前的預覽，名牌更新可以分段做（plan v25 工作包 5.3）。 */
  beginCommit(): PendingCommit | StepResult {
    if (!this.valid) throw new Error('stale');
    return this.doc.beginCommit(this.ov, this.op(this.sign * Math.max(this.done, 1)), this.done, this.shown, this.ids);
  }
}
