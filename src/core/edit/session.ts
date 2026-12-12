// 預覽工作階段（plan v24 §3.6）：按下箭頭建立一個暫存層並留著；拖到第 n 格只多做差的那幾格，往回拖就 rollback 到那一格。
// 放開時把暫存層直接提交（不重算）。版本號改變時作廢。
import type { Doc, PendingCommit, StepResult } from '../doc';
import { type Block, type Vec3 } from '../types';
import { type MoveOp, type Progress, blockKey, runOp } from './engine';
import type { Overlay } from './overlay';

export interface PreviewQuery {
  keys: string[];
  kind: 'push' | 'translate';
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
  /** 做完第 i 格之前每個結構還在不在（往回拖時恢復）。 */
  private aliveAt: boolean[][];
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
    readonly q: PreviewQuery,
  ) {
    this.version = doc.version;
    const o = doc.overlay(q.keys);
    this.ov = o.ov;
    this.tags = o.tags;
    this.ids = o.ids;
    this.alive = this.tags.map(() => true);
    this.aliveAt = [this.alive.slice()];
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

  /** 拖到第 n 格（push 的 n 可以是負的＝內縮；translate 只看大小）。 */
  *to(n: number): Generator<Progress, PreviewState> {
    const sign = this.q.kind === 'push' && n < 0 ? -1 : 1;
    const want = Math.abs(n);
    if (sign !== this.sign) {
      this.back(0);
      this.sign = sign;
    }
    if (want < this.done) this.back(want);
    else
      while (want > this.done && !this.stop) {
        // 一格一格做：每一格之後記下哪些結構還在（往回拖時恢復）
        const i = this.done;
        const g = runOp(this.ov, this.op(sign * (i + 1)), this.tags, this.alive, i);
        let r = g.next();
        while (!r.done) {
          yield r.value;
          r = g.next();
        }
        if (r.value.done === i) {
          this.stop = blockKey(this.doc.st, this.ov, r.value.stop);
          break;
        }
        this.done = i + 1;
        this.aliveAt[this.done] = this.alive.slice();
      }
    // 被擋的那一格在要求的範圍外（例如拖回比被擋更前面）：不算被擋
    this.shown = want > this.done ? this.stop : null;
    return { done: this.done, stop: this.shown };
  }

  /** 做到一半被取消（新的 previewTo 到了）：回到最後做完的那一格。 */
  abort() {
    this.back(this.done);
  }

  private back(m: number) {
    this.ov.rollback(m);
    this.done = m;
    this.stop = null;
    this.alive = (this.aliveAt[m] ?? this.aliveAt[0]).slice();
    this.aliveAt.length = m + 1;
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
