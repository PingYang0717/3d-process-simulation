// 名牌對答案（plan v26 W3）：閒置時把名牌和從頭重建的對一次，不一致就自動修正。
import { flags } from '../flags';
import type { Doc } from '../doc';
import { runSync } from '../edit/engine';
import { verifySteps } from '../struct/verify';
import type { OwnerEvent } from './protocol';
import { ownerStats } from './stats';
import { tick } from './transport';

/** 驗證器需要從擁有者拿到的東西（建構時傳入）。 */
export interface VerifierDeps {
  doc: Doc;
  pool: { pending(): number };
  emit(e: OwnerEvent): void;
  structsReady(): boolean;
  /** 有寫入在做或排著、或有預覽工作階段。 */
  interrupted(): boolean;
  /** 名牌換成從頭重建的之後：重新解析選取、重建選取圖層、發布結構清單與狀態。 */
  repaired(): void;
}

export class Verifier {
  /** 名牌對答案（plan v26 W3）：閒置計時器、驗過的版本、是否正在驗、最近一步的操作（不一致時印出來）。 */
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private verifiedVersion = -1;
  private verifying = false;
  private lastOp = '';

  constructor(private d: VerifierDeps) {}

  /** 一個寫入做完了：記下它（不一致時印出來）。previewTo 不算。 */
  noteOp(type: string, payload: unknown, pvOp: unknown) {
    if (type === 'previewTo') return;
    this.lastOp = type === 'apply' ? this.opText(payload, pvOp) : type;
  }

  private opText(p: unknown, pvOp: unknown): string {
    if ((p as { fromPreview?: boolean })?.fromPreview) return `apply 拖拉 ${JSON.stringify(pvOp)}`;
    return `apply ${JSON.stringify(p)}`;
  }

  /** 最後一個寫入完成後重設：連續閒置 flags.structVerifyIdleMs 才開始。 */
  arm() {
    if (!flags.structVerify) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.maybeVerify();
    }, flags.structVerifyIdleMs);
  }

  /** 自動修正（plan v26 W3）：名牌換成從頭重建的、名字沿用；重新發布結構清單、重建選取圖層，再對一次答案。 */
  private repairStructs(v: number, detail: string) {
    const doc = this.d.doc;
    doc.repairStructs();
    const again = runSync(verifySteps(doc, Infinity));
    this.d.repaired();
    if (!again.ok) console.error(`名牌自動修正後仍不一致：版本 ${v}；${again.detail}`);
    this.d.emit({ event: 'structCheck', version: v, ok: again.ok, detail: again.ok ? `已自動修正（${detail}）` : `自動修正後仍不一致：${again.detail}` });
  }

  /** 載入新檔案：之前驗過的版本不算數。 */
  reset() {
    this.verifiedVersion = -1;
  }

  async maybeVerify() {
    const doc = this.d.doc;
    if (!this.d.structsReady() || this.verifying || this.verifiedVersion === doc.version) return;
    // 還沒閒下來（有寫入、預覽工作階段、幫手還有工作）：再等一輪
    if (this.d.interrupted() || this.d.pool.pending()) return this.arm();
    const v = doc.version;
    const t0 = performance.now();
    this.verifying = true;
    ownerStats.verifyRuns++;
    try {
      const g = verifySteps(doc);
      for (;;) {
        // 有寫入或 previewStart 進來：放棄，下次閒置再驗（寫入結束時會重設計時器）
        if (this.d.interrupted() || doc.version !== v) {
          ownerStats.verifyAborts++;
          return;
        }
        const r = g.next();
        if (r.done) {
          this.verifiedVersion = v;
          if (!r.value.ok) console.error(`名牌對答案不一致：版本 ${v}；${r.value.detail}；最近一步 ${this.lastOp || '（載入）'}`);
          this.d.emit({ event: 'structCheck', version: v, ok: r.value.ok, detail: r.value.detail });
          if (!r.value.ok) this.repairStructs(v, r.value.detail);
          return;
        }
        await tick();
      }
    } finally {
      this.verifying = false;
      ownerStats.verifyMs += performance.now() - t0;
    }
  }
}
