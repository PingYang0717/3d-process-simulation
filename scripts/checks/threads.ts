// check threads（plan v24 W5）：在 Node 裡用 worker_threads 起真正的擁有者與幫手。
// 1. 同一串操作在「複製／共用 × 幫手 1／4 個」四種組合下，每一步的體素、結構、每個網格塊的網格都相同。
// 2. 規劃到一半取消：資料與版本號不變。
// 3. 規劃期間送 pick 與 slice：有回覆，而且內容是上一個版本的。
// 4. 共用模式下連續編輯並同時全量重建網格 20 輪：每個網格塊都和複製模式相同（驗證資料池的等待區）。
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { VoxelClient } from '../../src/core/client';
import { MATERIALS } from '../../src/core/demo';
import type { MeshesEvent } from '../../src/core/worker/protocol';
import { nodePort } from '../../src/core/worker/transport';
import type { ChunkMesh } from '../../src/core/mesh/greedy';
import type { Comp, PushOp, Vec3 } from '../../src/core/types';
import { eqBytes, ok, pass, rng, section } from './util';

const DIRS: Vec3[] = [
  [0, -1, 0],
  [0, 1, 0],
  [-1, 0, 0],
  [1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
];

interface Cfg {
  name: string;
  shared: boolean;
  helpers: number;
}

class Probe {
  meshes = new Map<string, string>();
  events = 0;
  constructor(
    readonly cfg: Cfg,
    readonly c: VoxelClient,
  ) {
    c.on('meshes', (e: MeshesEvent) => {
      this.events++;
      for (const k of e.removed) this.meshes.delete(`${e.layer}:${k}`);
      for (const m of e.chunks) this.meshes.set(`${e.layer}:${m.key}`, hashMesh(m));
    });
  }
}

function hashMesh(m: ChunkMesh) {
  let h = 2166136261;
  const mix = (a: ArrayLike<number>) => {
    for (let i = 0; i < a.length; i++) h = Math.imul(h ^ (a[i] & 0xffff), 16777619);
  };
  mix(m.positions);
  mix(m.attrs);
  mix(m.indices);
  return `${m.quads}:${m.origin.join(',')}:${h >>> 0}`;
}

function start(cfg: Cfg): Probe {
  const dir = process.env.RUN_DIR!;
  const w = new Worker(join(dir, 'node-owner.js'), { workerData: { shared: cfg.shared, helpers: cfg.helpers, dir } });
  return new Probe(cfg, new VoxelClient(nodePort(w)));
}

interface Dump {
  version: number;
  box: unknown;
  data: Uint8Array;
  comps: Comp[];
}
const dump = (p: Probe) => p.c.call<Dump>('dump');

function sameDump(a: Dump, b: Dump) {
  return JSON.stringify(a.box) === JSON.stringify(b.box) && eqBytes(a.data, b.data) && JSON.stringify(a.comps) === JSON.stringify(b.comps);
}

function sameMeshes(a: Probe, b: Probe): string | null {
  if (a.meshes.size !== b.meshes.size) return `網格塊數 ${a.meshes.size} ≠ ${b.meshes.size}`;
  for (const [k, h] of a.meshes) if (b.meshes.get(k) !== h) return `網格塊 ${k} 不同`;
  return null;
}

/** 隨機的一步（從結構清單挑；四種組合的清單相同，所以挑到的也相同）。 */
function randomOp(r: ReturnType<typeof rng>, comps: Comp[]): PushOp {
  const big = comps.filter((c) => c.count > 50);
  const pick = () => r.pick(big.length ? big : comps).key;
  const kind = r.next() < 0.25 ? 'translate' : 'push';
  const keys = r.next() < 0.15 ? [...new Set([pick(), pick()])] : [pick()];
  const dir = r.pick(DIRS);
  const n = kind === 'push' ? (r.next() < 0.6 ? 1 : -1) * r.int(1, 3) : r.int(1, 3);
  return { kind, keys, dir, n };
}

export async function run(args: string[]) {
  const steps = Number(args[0] ?? 100);
  const cfgs: Cfg[] = [
    { name: '複製×1', shared: false, helpers: 1 },
    { name: '複製×4', shared: false, helpers: 4 },
    { name: '共用×1', shared: true, helpers: 1 },
    { name: '共用×4', shared: true, helpers: 4 },
  ];

  section(`threads：四種組合 ${steps} 步逐步相同`);
  const ps = cfgs.map(start);
  const ready = await Promise.all(ps.map((p) => p.c.ready));
  ok(ready[2].shared && ready[3].shared, '共用模式有開起來（SharedArrayBuffer）');
  const t0 = performance.now();
  const infos = await Promise.all(ps.map((p) => p.c.load({ demo: 1 }, MATERIALS)));
  await Promise.all(ps.map((p) => p.c.idle()));
  console.log(`  載入：${ps.map((p, i) => `${p.cfg.name} ${Object.entries(infos[i].ms).map(([k, v]) => `${k} ${v.toFixed(0)}`).join('／')} ms`).join('；')}`);
  let d0 = await Promise.all(ps.map(dump));
  let bad = 0;
  const check = async (label: string) => {
    await Promise.all(ps.map((p) => p.c.idle()));
    const ds = await Promise.all(ps.map(dump));
    for (let i = 1; i < ps.length; i++) {
      if (!sameDump(ds[0], ds[i])) {
        bad++;
        ok(false, `${label}：${ps[i].cfg.name} 的體素或結構和 ${ps[0].cfg.name} 不同`);
      }
      const m = sameMeshes(ps[0], ps[i]);
      if (m) {
        bad++;
        ok(false, `${label}：${ps[i].cfg.name} ${m}`);
      }
    }
    return ds;
  };
  d0 = await check('載入');
  const r = rng(7);
  let selection: string[] = [];
  let hidden: number[] = [];
  let previews = 0;
  let undos = 0;
  for (let s = 1; s <= steps && bad < 5; s++) {
    const comps = d0[0].comps;
    const op = randomOp(r, comps);
    if (op.kind === 'material') continue;
    // 偶爾換選取、隱藏材質（選取層、main 層的部分重建）
    if (s % 9 === 0) {
      selection = [r.pick(comps).key];
      hidden = r.next() < 0.3 ? [r.pick([2, 6, 7])] : [];
      for (const p of ps) p.c.setView({ book: 'cur', hidden, selection });
    }
    if (s % 7 === 0) {
      // 預覽拖到 n+1、拖回 1、再到 n，然後提交
      previews++;
      await Promise.all(
        ps.map(async (p) => {
          await p.c.preview.start({ keys: op.keys, kind: op.kind as 'push' | 'translate', dir: op.dir });
          const n = op.kind === 'push' ? op.n : op.n;
          const sign = n < 0 ? -1 : 1;
          await p.c.preview.to(n + sign);
          await p.c.preview.to(sign);
          await p.c.preview.to(n);
          await p.c.apply({ fromPreview: true });
        }),
      );
    } else await Promise.all(ps.map((p) => p.c.apply(op)));
    if (s % 20 === 0) {
      undos++;
      await Promise.all(ps.map(async (p) => (await p.c.undo(), await p.c.undo(), await p.c.redo())));
    }
    d0 = await check(`第 ${s} 步`);
  }
  if (!bad) pass(`${steps} 步相同（預覽 ${previews} 次、復原 ${undos} 輪；${((performance.now() - t0) / 1000).toFixed(1)} s）`);

  section('threads：取消、規劃期間的唯讀查詢');
  {
    const p = ps[3];
    const before = await dump(p);
    const big = before.comps.reduce((a, c) => (c.count > a.count ? c : a));
    const sl0 = await p.c.slice({ book: 'cur', axis: 1, at: 40 });
    // 取消：大的平移，第一個進度回報之後取消
    let cancelled = false;
    let progressSeen = 0;
    const req = p.c.call('apply', { kind: 'translate', keys: [big.key], dir: [1, 0, 0], n: 60 }, { onProgress: () => (progressSeen++ === 0 ? p.c.cancelCall(req.id) : undefined) });
    // 規劃期間送 pick 與 slice
    const pickP = p.c.pick({ origin: [80, -50, 64], dir: [0, 1, 0] });
    const sliceP = p.c.slice({ book: 'cur', axis: 1, at: 40 });
    let applyDone = false;
    const reqDone = req.then(
      () => (applyDone = true),
      (e: Error) => {
        applyDone = true;
        cancelled = e.message === 'cancelled';
      },
    );
    const [hits, sl] = await Promise.all([pickP, sliceP]);
    const readBefore = !applyDone;
    await reqDone;
    const after = await dump(p);
    if (progressSeen) {
      ok(cancelled, '規劃到一半取消：回覆 cancelled');
      ok(after.version === before.version && sameDump(before, after), '取消之後資料與版本號不變');
      ok(readBefore, '規劃期間的 pick／slice 在套用結束之前就回覆了');
    } else console.log('  （這一步太快，沒有進度回報可以取消）');
    ok(hits.length > 0, 'pick 有命中');
    ok(eqBytes(sl.mats, sl0.mats), 'slice 的內容是上一個版本的');
    if (cancelled && readBefore) pass(`取消與插隊的唯讀查詢正常（進度回報 ${progressSeen} 次、pick 命中 ${hits.length} 個）`);
  }

  section('threads：共用模式連續編輯＋全量重建網格 20 輪');
  {
    const ref = ps[0];
    const sh = ps[3];
    let mism = 0;
    const r2 = rng(11);
    for (let round = 0; round < 20; round++) {
      const comps = (await dump(ref)).comps;
      const op = randomOp(r2, comps);
      // 不等網格：編輯、切換原始／目前（全量重建）、再編輯，網格工作和寫入交錯
      for (const p of [ref, sh]) {
        void p.c.apply(op);
        p.c.setView({ book: 'base', hidden, selection });
        p.c.setView({ book: 'cur', hidden, selection });
        void p.c.apply({ ...op, n: op.kind === 'push' ? -Math.sign(op.n || 1) : 1 } as PushOp);
      }
      await Promise.all([ref.c.idle(), sh.c.idle()]);
      const [a, b] = await Promise.all([dump(ref), dump(sh)]);
      const m = sameMeshes(ref, sh);
      if (!sameDump(a, b) || m) {
        mism++;
        ok(false, `第 ${round + 1} 輪：${m ?? '體素或結構不同'}`);
      }
    }
    const met = (await sh.c.metrics()) as { pool: { jobs: number } };
    if (!mism) pass(`20 輪相同（共用模式幫手做了 ${met.pool.jobs} 個工作）`);
  }

  for (const p of ps) p.c.dispose();
}
