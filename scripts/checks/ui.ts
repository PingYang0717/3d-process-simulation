// check ui（plan v27 §8.1）：前端不依賴 React 的邏輯。目前涵蓋拖拉預覽的狀態機 PreviewDrag（假的 client、假的時鐘）。
import { PREVIEW_PAUSE_MS, PreviewDrag, type PreviewDeps } from '../../src/pages/Section3D/previewDrag';
import type { Op } from '../../src/pages/Section3D/editor';
import type { Ghost } from '../../src/pages/Section3D/view3d/types';
import { ok, pass, section } from './util';

/** 假的時鐘：advance 依時間順序執行到期的計時器。 */
class FakeClock {
  now = 0;
  private seq = 0;
  private jobs = new Map<number, { at: number; fn: () => void }>();
  set = (fn: () => void, ms: number) => {
    const id = ++this.seq;
    this.jobs.set(id, { at: this.now + ms, fn });
    return id;
  };
  clear = (h: unknown) => void this.jobs.delete(h as number);
  get pending() {
    return this.jobs.size;
  }
  advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      let best: [number, { at: number; fn: () => void }] | null = null;
      for (const j of this.jobs) if (j[1].at <= end && (!best || j[1].at < best[1].at)) best = j;
      if (!best) break;
      this.jobs.delete(best[0]);
      this.now = best[1].at;
      best[1].fn();
    }
    this.now = end;
  }
}

interface Reply {
  meshed: boolean;
  done: number;
}
/**
 * 假的擁有者：to 的回覆由測試手動給；abortTo 和真的 client 一樣只記錄，promise 要等測試手動 reject（擁有者回覆取消）才結束。
 * commitPreview、vanishCheck 可以先擋住，再手動放行。
 */
function rig() {
  const clock = new FakeClock();
  const log: string[] = [];
  interface Flight {
    n: number;
    res: (r: Reply) => void;
    rej: () => void;
    settled: boolean;
  }
  const flights: Flight[] = [];
  let ghost: Ghost | null = null;
  let tooBig = false;
  let vanish = 0;
  let holdVanish: (() => void) | null = null;
  let holdCommit: (() => void) | null = null;
  let vanishHeld = false;
  let commitHeld = false;
  const opN = (op: Op) => (op.kind === 'material' ? 0 : op.n);
  const deps: PreviewDeps = {
    preview: {
      start: (q) => (log.push(`start:${q.kind}:${q.keys.join(',')}:${q.dir.join()}`), Promise.resolve()),
      to: (n) => {
        log.push(`to:${n}`);
        return new Promise<Reply>((res, rej) => {
          const f: Flight = { n, settled: false, res: (r) => ((f.settled = true), res(r)), rej: () => ((f.settled = true), rej(new Error('cancelled'))) };
          flights.push(f);
        });
      },
      abortTo: () => void log.push('abortTo'),
      cancel: () => void log.push('cancel'),
    },
    setDragging: (on) => void log.push(`dragging:${on}`),
    setGhost: (g) => void (ghost = g),
    setTooBig: (on) => void (tooBig = on),
    getTooBig: () => tooBig,
    commitAsk: async (op) => void log.push(`commitAsk:${opN(op)}`),
    commitPreview: (op) => {
      log.push(`commitPreview:${opN(op)}`);
      return commitHeld ? new Promise<void>((res) => (holdCommit = res)) : Promise.resolve();
    },
    vanishCheck: () => (vanishHeld ? new Promise<number>((res) => (holdVanish = () => res(vanish))) : Promise.resolve(vanish)),
    askVanish: (_op, v) => void log.push(`askVanish:${v}`),
    timers: clock,
  };
  const drag = new PreviewDrag(deps);
  const unsettled = () => flights.filter((f) => !f.settled);
  return {
    drag,
    clock,
    log,
    /** 回覆最近一個還沒結束的 to（i 給了就回覆第 i 個送出的）。 */
    answer: async (r: Reply, i?: number) => {
      const f = i === undefined ? unsettled().pop() : flights[i];
      f?.res(r);
      await settle();
    },
    /** 擁有者回覆「取消了」。 */
    reject: async (i?: number) => {
      const f = i === undefined ? unsettled().pop() : flights[i];
      f?.rej();
      await settle();
    },
    ghost: () => ghost,
    tooBig: () => tooBig,
    setVanish: (v: number) => void (vanish = v),
    holdVanish: () => void (vanishHeld = true),
    releaseVanish: async () => {
      vanishHeld = false;
      holdVanish?.();
      await settle();
    },
    holdCommit: () => void (commitHeld = true),
    releaseCommit: async () => {
      commitHeld = false;
      holdCommit?.();
      await settle();
    },
    isFlying: () => unsettled().length > 0,
    toLog: () => log.filter((l) => l.startsWith('to:')).join(),
    count: (prefix: string) => log.filter((l) => l.startsWith(prefix)).length,
    clear: () => void (log.length = 0),
  };
}
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
const push = (n: number, keys = ['a'], dir: [number, number, number] = [1, 0, 0]): Op => ({ kind: 'push', keys, dir, n }) as Op;
const move = (n: number, dir: [number, number, number]): Op => ({ kind: 'translate', keys: ['a'], dir, n }) as Op;

async function t1() {
  const r = rig();
  r.drag.move(push(1));
  r.clock.advance(100);
  r.drag.move(push(2));
  r.clock.advance(100);
  r.drag.move(push(3));
  r.clock.advance(PREVIEW_PAUSE_MS - 1);
  ok(r.count('to:') === 0, '1 連續改變格數時不送 to');
  ok(r.ghost()?.n === 3 && r.ghost()?.exact === false, '1 拖的時候畫示意');
  r.clock.advance(1);
  ok(r.count('to:') === 1 && r.log.includes('to:3'), '1 停 250 ms 才送一次，且是最新的格數');
  await r.answer({ meshed: true, done: 3 });
  ok(r.ghost()?.exact === true, '1 精確結果回來後示意改成 exact');
  pass('1 停才送');
}
async function t2() {
  const r = rig();
  r.drag.move(push(2));
  r.clock.advance(PREVIEW_PAUSE_MS);
  ok(r.isFlying(), '2 正在算');
  r.drag.move(push(5));
  ok(r.count('abortTo') === 1, '2 格數又變：呼叫 abortTo');
  r.clock.advance(PREVIEW_PAUSE_MS);
  ok(r.toLog() === 'to:2', '2 擁有者還沒回覆取消：計時器到了也不送 to:5');
  await r.reject();
  ok(r.toLog() === 'to:2,to:5', '2 取消回覆之後只送最新的格數一次');
  await r.answer({ meshed: true, done: 5 });
  ok(r.toLog() === 'to:2,to:5' && r.ghost()?.n === 5 && r.ghost()?.exact === true, '2 最新的格數算完：示意改成 exact，不再送');
  pass('2 算的時候格數變');
}
/** 算的時候格數變過去又拖回來：不多 abort、不重送；變到別格時舊的 pending 要清掉、舊回覆不改示意。 */
async function t2b() {
  const r = rig();
  r.drag.move(push(2));
  r.clock.advance(PREVIEW_PAUSE_MS);
  r.drag.move(push(5));
  r.drag.move(push(2));
  ok(r.count('abortTo') === 1, '2b 拖回正在算的格數：不再 abort');
  r.clock.advance(PREVIEW_PAUSE_MS);
  await r.answer({ meshed: true, done: 2 });
  ok(r.toLog() === 'to:2', '2b 那個 to(2) 正常完成：不重送');
  ok(r.ghost()?.n === 2 && r.ghost()?.exact === true, '2b 示意是精確結果');

  const q = rig();
  q.drag.move(push(2));
  q.clock.advance(PREVIEW_PAUSE_MS);
  q.drag.move(push(5));
  q.clock.advance(PREVIEW_PAUSE_MS); // pending = 5
  q.drag.move(push(3)); // 清掉 pending
  await q.answer({ meshed: true, done: 2 }, 0);
  ok(q.ghost()?.n === 3 && q.ghost()?.exact === false, '2b 舊格數的回覆晚到：不改示意（現在拖的是 3）');
  ok(!q.toLog().includes('to:5'), '2b 換格數後舊的 pending 不送');
  q.clock.advance(PREVIEW_PAUSE_MS);
  ok(q.toLog() === 'to:2,to:3', '2b 只送最新的 3');

  // 回到剛算過的格數時，如果正好有別的 to 在算，不能直接當成精確結果
  const w = rig();
  w.drag.move(push(2));
  w.clock.advance(PREVIEW_PAUSE_MS);
  await w.answer({ meshed: true, done: 2 });
  w.drag.move(push(4));
  w.clock.advance(PREVIEW_PAUSE_MS);
  w.drag.move(push(2));
  ok(w.ghost()?.n === 2 && w.ghost()?.exact === false, '2b 正在算別的格數時拖回 2：示意不是 exact');
  pass('2b 取消與回覆的順序');
}
async function t3() {
  const r = rig();
  r.drag.move(push(3));
  r.clock.advance(PREVIEW_PAUSE_MS);
  await r.answer({ meshed: true, done: 3 });
  r.drag.move(push(4));
  r.drag.move(push(3));
  r.clock.advance(PREVIEW_PAUSE_MS * 2);
  ok(r.count('to:') === 1, '3 拖回剛算過的格數：不重送');
  ok(r.ghost()?.n === 3 && r.ghost()?.exact === true, '3 示意直接是精確結果');
  pass('3 拖回不重送');
}
async function t4() {
  // 放開時 to 只送一次、計時器已清
  const t = rig();
  t.drag.move(push(2));
  const rel = t.drag.release(push(2));
  await rel;
  t.clock.advance(PREVIEW_PAUSE_MS * 2);
  ok(t.count('to:') === 1 && t.clock.pending === 0, '4 放開：to 只送一次、計時器已清');
  // 等試算的時候計時器不能再送 to
  const h = rig();
  h.drag.move(push(-2));
  h.holdVanish();
  const hp = h.drag.release(push(-2));
  h.clock.advance(PREVIEW_PAUSE_MS * 2);
  ok(h.count('to:') === 0, '4 放開後等試算的時候計時器已清，不送 to');
  await h.releaseVanish();
  await hp;
  ok(h.count('commitPreview') === 1, '4 試算完（不會消失）：提交');
  // 等試算的時候開始新的拖拉：不提交
  const n = rig();
  n.drag.move(push(-2));
  n.holdVanish();
  const np = n.drag.release(push(-2));
  n.drag.move(push(3, ['b']));
  await n.releaseVanish();
  await np;
  ok(n.count('commitPreview') === 0 && n.count('askVanish') === 0 && n.count('cancel') === 0, '4 等試算時已開始新的拖拉：不提交、不詢問、不取消');
  // 有工作階段但放開的是另一個 op：取消、走一般提交
  const o = rig();
  o.drag.move(push(2));
  await o.drag.release(push(3, ['b']));
  ok(o.log.includes('cancel') && o.log.includes('commitAsk:3') && o.count('commitPreview') === 0, '4 放開的不是這個工作階段：cancel 並走一般提交');
  ok(o.log.includes('dragging:false') && o.clock.pending === 0, '4 舊工作階段收掉');
  // 示意留到提交完成才清
  const g = rig();
  g.drag.move(push(2));
  g.clock.advance(PREVIEW_PAUSE_MS);
  await g.answer({ meshed: true, done: 2 });
  g.holdCommit();
  const gp = g.drag.release(push(2));
  await settle();
  ok(g.ghost() !== null && g.log.includes('dragging:false'), '4 放開後提交還沒完成：示意留著');
  await g.releaseCommit();
  await gp;
  ok(g.ghost() === null, '4 提交完成：示意清掉');

  // 最後的格數還沒算：先 to 再提交
  const a = rig();
  a.drag.move(push(2));
  await a.drag.release(push(2));
  const iTo = a.log.indexOf('to:2');
  const iCommit = a.log.indexOf('commitPreview:2');
  ok(iTo >= 0 && iCommit > iTo, '4 最後的格數還沒算：先 to 再提交');
  // 已經算過：直接提交
  const b = rig();
  b.drag.move(push(2));
  b.clock.advance(PREVIEW_PAUSE_MS);
  await b.answer({ meshed: true, done: 2 });
  b.clear();
  await b.drag.release(push(2));
  ok(b.count('to:') === 0 && b.log.includes('commitPreview:2'), '4 已經算過：直接提交');
  // 正在算的就是最後的格數：不重送
  const c = rig();
  c.drag.move(push(2));
  c.clock.advance(PREVIEW_PAUSE_MS);
  await c.drag.release(push(2));
  ok(c.count('to:') === 1 && c.log.includes('commitPreview:2'), '4 正在算的就是最後的格數：不重送');
  // 內縮會讓結構消失：取消預覽並詢問
  const d = rig();
  d.drag.move(push(-2));
  d.setVanish(7);
  await d.drag.release(push(-2));
  ok(d.log.includes('cancel') && d.log.includes('askVanish:7') && d.count('commitPreview') === 0, '4 會消失：取消並詢問');
  // 沒有工作階段：照一般提交
  const e = rig();
  await e.drag.release(push(1));
  ok(e.log.includes('commitAsk:1'), '4 沒有工作階段：走一般提交');
  pass('4 放開');
}
async function t5() {
  const r = rig();
  r.drag.move(move(1, [1, 0, 0]));
  ok(r.log.includes('dragging:true'), '5 開工作階段：setDragging(true)');
  r.drag.move(move(2, [0, 1, 0]));
  ok(r.count('start:') === 2, '5 換方向：重開工作階段');
  r.drag.move(push(2, ['b']));
  ok(r.count('start:') === 3, '5 換結構：重開工作階段');
  r.drag.move(push(3, ['b']));
  ok(r.count('start:') === 3, '5 同一個工作階段不重開');

  // 算到一半換工作階段：abortTo；舊回覆晚到不改狀態；同一格數要重送
  const s2 = rig();
  s2.drag.move(push(2));
  s2.clock.advance(PREVIEW_PAUSE_MS);
  s2.drag.move(push(2, ['b']));
  ok(s2.count('abortTo') === 1, '5 算到一半換結構：abortTo');
  await s2.answer({ meshed: false, done: 1 }, 0);
  ok(s2.ghost()?.n === 2 && s2.ghost()?.exact === false && s2.ghost()?.big === false, '5 舊工作階段的回覆晚到：不改示意');
  ok(!s2.tooBig(), '5 舊工作階段的回覆晚到：不改 tooBig');
  s2.clock.advance(PREVIEW_PAUSE_MS);
  ok(s2.toLog() === 'to:2,to:2', '5 新工作階段同一格數要重新送 to（舊的 exactN 不能沿用）');
  await s2.answer({ meshed: true, done: 2 });
  // 新工作階段的 n 從 0 開始：第一個格數一定會畫示意
  const s3 = rig();
  s3.drag.move(push(3));
  s3.clock.advance(PREVIEW_PAUSE_MS);
  await s3.answer({ meshed: true, done: 3 });
  s3.drag.move(push(3, ['b']));
  ok(s3.ghost()?.n === 3 && s3.ghost()?.exact === false, '5 換結構後同一格數：示意重畫、不是 exact');
  pass('5 重開');
}
async function t6() {
  const r = rig();
  r.drag.move(push(5));
  r.clock.advance(PREVIEW_PAUSE_MS);
  await r.answer({ meshed: false, done: 2 });
  ok(r.ghost()?.n === 2 && r.ghost()?.big === true, '6 被擋住：示意縮回做得到的格數');
  ok(r.tooBig() === true, '6 標記範圍太大');
  const q = rig();
  q.drag.move(push(-5));
  q.clock.advance(PREVIEW_PAUSE_MS);
  await q.answer({ meshed: true, done: 3 });
  ok(q.ghost()?.n === -3, '6 內縮縮回時保留正負號');
  pass('6 被擋住');
}
async function t7() {
  const r = rig();
  r.drag.move(push(5));
  r.clock.advance(PREVIEW_PAUSE_MS);
  await r.answer({ meshed: false, done: 2 });
  ok(r.tooBig(), '7 範例：範圍太大');
  r.drag.move(push(6));
  ok(r.clock.pending === 1, '7 等待中有計時器');
  r.drag.move(null);
  ok(!r.tooBig(), '7 Esc：tooBig 清掉');
  ok(r.clock.pending === 0 && r.log.includes('cancel'), '7 Esc：計時器清掉並呼叫 cancel');
  ok(r.ghost() === null && r.log.includes('dragging:false'), '7 Esc：示意與拖拉狀態收掉');
  const u = rig();
  u.drag.move(push(2));
  u.drag.dispose();
  ok(u.clock.pending === 0, '7 卸載：計時器清掉');
  u.clock.advance(PREVIEW_PAUSE_MS * 2);
  ok(u.count('to:') === 0, '7 卸載之後不再送 to');
  pass('7 Esc 與卸載');
}

export async function run() {
  section('ui：PreviewDrag');
  await t1();
  await t2();
  await t2b();
  await t3();
  await t4();
  await t5();
  await t6();
  await t7();
}
