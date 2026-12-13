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
/** 假的擁有者：to 的回覆由測試手動給（resolve），abortTo 讓正在飛的那一個以失敗結束。 */
function rig() {
  const clock = new FakeClock();
  const log: string[] = [];
  let flying: { n: number; res: (r: Reply) => void; rej: () => void } | null = null;
  let ghost: Ghost | null = null;
  let tooBig = false;
  let vanish = 0;
  const deps: PreviewDeps = {
    preview: {
      start: (q) => (log.push(`start:${q.kind}:${q.keys.join(',')}:${q.dir.join()}`), Promise.resolve()),
      to: (n) => {
        log.push(`to:${n}`);
        return new Promise<Reply>((res, rej) => {
          flying = { n, res, rej: () => rej(new Error('cancelled')) };
        });
      },
      abortTo: () => {
        log.push('abortTo');
        flying?.rej();
        flying = null;
      },
      cancel: () => void log.push('cancel'),
    },
    setDragging: (on) => void log.push(`dragging:${on}`),
    setGhost: (g) => void (ghost = g),
    setTooBig: (on) => void (tooBig = on),
    getTooBig: () => tooBig,
    commitAsk: async (op) => void log.push(`commitAsk:${op.kind === 'material' ? 0 : op.n}`),
    commitPreview: async (op) => void log.push(`commitPreview:${op.kind === 'material' ? 0 : op.n}`),
    vanishCheck: async () => vanish,
    askVanish: (_op, v) => void log.push(`askVanish:${v}`),
    timers: clock,
  };
  const drag = new PreviewDrag(deps);
  const answer = async (r: Reply) => {
    const f = flying;
    flying = null;
    f?.res(r);
    await settle();
  };
  return {
    drag,
    clock,
    log,
    answer,
    ghost: () => ghost,
    tooBig: () => tooBig,
    setVanish: (v: number) => void (vanish = v),
    isFlying: () => flying !== null,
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
  await settle();
  r.clock.advance(PREVIEW_PAUSE_MS);
  ok(r.log.filter((l) => l.startsWith('to:')).join() === 'to:2,to:5', '2 之後只送最新的格數');
  // 正在算的時候格數又變、算的是別的格：abort 之後計時器到了才送
  pass('2 算的時候格數變');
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
  r.drag.move(move(2, [0, 1, 0]));
  ok(r.count('start:') === 2, '5 換方向：重開工作階段');
  r.drag.move(push(2, ['b']));
  ok(r.count('start:') === 3, '5 換結構：重開工作階段');
  r.drag.move(push(3, ['b']));
  ok(r.count('start:') === 3, '5 同一個工作階段不重開');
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
  r.drag.move(push(2));
  ok(r.clock.pending === 1, '7 等待中有計時器');
  r.drag.move(null);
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
  await t3();
  await t4();
  await t5();
  await t6();
  await t7();
}
