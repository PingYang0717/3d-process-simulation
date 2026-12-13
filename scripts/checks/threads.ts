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
import { eqBytes, ok, pass, rng, section, timing } from './util';
import { isPending } from '../../src/core/doc';
import { runOp, runSync } from '../../src/core/edit/engine';
import { checkInvariants } from '../../src/core/history/history';
import { loadDoc } from './cases';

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

function start(cfg: Cfg, env: Record<string, string> = {}): Probe {
  const dir = process.env.RUN_DIR!;
  const w = new Worker(join(dir, 'node-owner.js'), { workerData: { shared: cfg.shared, helpers: cfg.helpers, dir }, env: { ...process.env, ...env } });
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
  if (a.meshes.size !== b.meshes.size) {
    const only = (x: Probe, y: Probe) => [...x.meshes.keys()].filter((k) => !y.meshes.has(k));
    return `網格塊數 ${a.meshes.size} ≠ ${b.meshes.size}（只有前者 ${only(a, b).join(',')}；只有後者 ${only(b, a).join(',')}）`;
  }
  for (const [k, h] of a.meshes) if (b.meshes.get(k) !== h) return `網格塊 ${k} 不同`;
  return null;
}

/** 隨機的一步（從結構清單挑；四種組合的清單相同，所以挑到的也相同）。 */
function randomOp(r: ReturnType<typeof rng>, comps: Comp[]): Extract<PushOp, { dir: Vec3 }> {
  const big = comps.filter((c) => c.count > 50);
  const pick = () => r.pick(big.length ? big : comps).key;
  const kind = r.next() < 0.25 ? 'translate' : 'push';
  const keys = r.next() < 0.15 ? [...new Set([pick(), pick()])] : [pick()];
  const dir = r.pick(DIRS);
  const n = kind === 'push' ? (r.next() < 0.6 ? 1 : -1) * r.int(1, 3) : r.int(1, 3);
  return { kind, keys, dir, n };
}

export async function run(args: string[]) {
  // 只跑 plan v26 的幾項（可重複幾次找時序問題）：THREADS_ONLY=early|verify，THREADS_REPEAT=次數
  const only = process.env.THREADS_ONLY;
  if (only) {
    for (let i = 0; i < Number(process.env.THREADS_REPEAT ?? 1); i++) await (only === 'early' ? earlyChecks() : verifyChecks());
    return;
  }
  const steps = Number(args[0] ?? 100);
  const cfgs: Cfg[] = [
    { name: '複製×1', shared: false, helpers: 1 },
    { name: '複製×4', shared: false, helpers: 4 },
    { name: '共用×1', shared: true, helpers: 1 },
    { name: '共用×4', shared: true, helpers: 4 },
  ];

  section(`threads：四種組合 ${steps} 步逐步相同`);
  const ps = cfgs.map((c) => start(c));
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
          await p.c.preview.start({ keys: op.keys, kind: op.kind, dir: op.dir });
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

  await yieldingChecks();
  abortCheck();
  await earlyChecks();
  await verifyChecks();
}

/** plan v26 W3：閒置時名牌對答案。 */
async function verifyChecks() {
  section('threads：閒置時名牌對答案（plan v26 W3）');
  const env = { VOXEL_STRUCT_VERIFY: '1' };
  const p = start({ name: '共用×2', shared: true, helpers: 2 }, env);
  const ref = start({ name: '對照', shared: true, helpers: 2 });
  const checks: { version: number; ok: boolean; detail: string; at: number }[] = [];
  p.c.on('structCheck', (e) => checks.push({ ...e, at: performance.now() }));
  await Promise.all([p, ref].map((q) => q.c.ready));
  await Promise.all([p, ref].map((q) => q.c.load({ demo: 1, scale: 3 }, MATERIALS)));
  const fin = p.c.structs().find((c) => c.mat === 3)!.key;
  type M = { owner: { verifyRuns: number; verifyAborts: number; verifyMs: number } };
  const met = async () => ((await p.c.metrics()) as M).owner;
  const waitCheck = async (v: number, ms: number) => {
    const t = performance.now();
    while (performance.now() - t < ms) {
      const c = checks.find((x) => x.version === v);
      if (c) return c;
      await new Promise((r) => setTimeout(r, 20));
    }
    return null;
  };
  // 1. 一步之後閒置 2 秒：收到這個版本的 structCheck，ok 為真
  {
    const op: PushOp = { kind: 'translate', keys: [fin], dir: [1, 0, 0], n: 1 };
    await Promise.all([p, ref].map((q) => q.c.apply(op)));
    const t = performance.now();
    const c = await waitCheck(p.c.version, 15000);
    const after = c ? c.at - t : -1;
    if (ok(!!c && c.ok && after >= 1900, `版本 ${p.c.version}：${c ? `${after.toFixed(0)} ms 後收到 ok=${c.ok} ${c.detail}` : '沒收到 structCheck'}`))
      pass(`一步之後閒置：${after.toFixed(0)} ms 後收到 structCheck，ok（驗證 ${(await met()).verifyMs.toFixed(0)} ms，含載入後那一次）`);
  }
  // 2. 驗證進行中送 pick 與寫入：pick 100 ms 內回覆、驗證放棄、寫入結果正確；之後新版本驗證 ok
  {
    const op: PushOp = { kind: 'push', keys: [fin], dir: [0, -1, 0], n: 1 };
    await Promise.all([p, ref].map((q) => q.c.apply(op)));
    await Promise.all([p, ref].map((q) => q.c.idle()));
    const m0 = await met();
    // 等驗證開始
    const t = performance.now();
    let m = m0;
    while (m.verifyRuns === m0.verifyRuns && performance.now() - t < 10000) {
      await new Promise((r) => setTimeout(r, 5));
      m = await met();
    }
    const started = m.verifyRuns > m0.verifyRuns;
    const tp = performance.now();
    const hits = await p.c.pick({ origin: [200, -50, 150], dir: [0, 1, 0] });
    const pickMs = performance.now() - tp;
    const op2: PushOp = { kind: 'translate', keys: [fin], dir: [-1, 0, 0], n: 2 };
    await Promise.all([p, ref].map((q) => q.c.apply(op2)));
    const m1 = await met();
    await Promise.all([p, ref].map((q) => q.c.idle()));
    const [a, b] = await Promise.all([dump(p), dump(ref)]);
    const same = sameDump(a, b);
    const c = await waitCheck(p.c.version, 15000);
    const pickFast = timing(pickMs < 100, `驗證中的 pick ${pickMs.toFixed(0)} ms（要 100 ms 以內）`);
    if (ok(started && m1.verifyAborts > m0.verifyAborts && same && !!c?.ok, `驗證中：開始 ${started}、pick ${pickMs.toFixed(0)} ms（命中 ${hits.length}）、放棄 ${m1.verifyAborts - m0.verifyAborts} 次、寫入結果${same ? '相同' : '不同'}、新版本 ${c ? `ok=${c.ok}` : '沒收到'}`) && pickFast)
      pass(`驗證進行中：pick ${pickMs.toFixed(0)} ms 回覆；送寫入後驗證放棄，寫入結果和沒開驗證的相同；新版本閒置後驗證 ok`);
  }
  p.c.dispose();
  ref.c.dispose();
}

const layerOf = (p: Probe, layer: string) => new Map([...p.meshes].filter(([k]) => k.startsWith(layer + ':')));
const sameMap = (a: Map<string, string>, b: Map<string, string>) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

/** plan v26 W2：主圖層先畫、名牌後補。 */
async function earlyChecks() {
  section('threads：主圖層先畫、名牌後補（plan v26 W2）');
  // 1. ×3 fin 平移 1：主圖層 final 早於回覆；提早送的每個網格塊＝之後全量重建的同一塊
  {
    const p = start({ name: '共用×2', shared: true, helpers: 2 });
    await p.c.ready;
    await p.c.load({ demo: 1, scale: 3 }, MATERIALS);
    await p.c.idle();
    const fin = p.c.structs().find((c) => c.mat === 3)!.key;
    let replied = false;
    let finalAt = -1;
    const early = new Map<string, string>();
    let live = false;
    const off = p.c.on('meshes', (e: MeshesEvent) => {
      if (!live || e.layer !== 'main') return;
      if (e.final && finalAt < 0) finalAt = performance.now();
      if (replied) return;
      for (const m of e.chunks) early.set(`main:${m.key}`, hashMesh(m));
    });
    // 一訂閱就會先收到現況（晚訂閱的補送）：那些不算
    live = true;
    const t0 = performance.now();
    await p.c.apply({ kind: 'translate', keys: [fin], dir: [1, 0, 0], n: 1 });
    const replyAt = performance.now();
    replied = true;
    await p.c.idle();
    off();
    // 全量重建：切到原始再切回目前
    p.c.setView({ book: 'base', hidden: [], selection: [] });
    p.c.setView({ book: 'cur', hidden: [], selection: [] });
    await p.c.idle();
    const full = layerOf(p, 'main');
    const diff = [...early].filter(([k, h]) => full.get(k) !== h).length;
    const before = finalAt >= 0 && finalAt < replyAt;
    const early1 = timing(before, `主圖層 final 早於回覆（final ${finalAt < 0 ? '沒有' : (finalAt - t0).toFixed(0) + ' ms'}、回覆 ${(replyAt - t0).toFixed(0)} ms）`);
    if (ok(finalAt >= 0 && early.size > 0 && !diff, `主圖層 final ${finalAt < 0 ? '沒有' : (finalAt - t0).toFixed(0) + ' ms'}、回覆 ${(replyAt - t0).toFixed(0)} ms；提早送 ${early.size} 塊、和全量重建不同 ${diff} 塊`) && early1)
      pass(`×3 fin 平移 1：主圖層 ${(finalAt - t0).toFixed(0)} ms 送齊，早於回覆 ${(replyAt - t0).toFixed(0)} ms；提早送的 ${early.size} 個網格塊和全量重建相同`);
    p.c.dispose();
  }
  // 2. 名牌更新第 3 個階段丟例外：主圖層、選取圖層回到提交前，資料池用量回到提交前，之後照常可以做
  {
    const p = start({ name: '共用×2', shared: true, helpers: 2 }, { VOXEL_FAIL_STRUCTS_AT: '3' });
    await p.c.ready;
    await p.c.load({ demo: 1, scale: 3 }, MATERIALS);
    await p.c.idle();
    const fin = p.c.structs().find((c) => c.mat === 3)!.key;
    p.c.setView({ book: 'cur', hidden: [], selection: [fin] });
    await p.c.idle();
    const main0 = layerOf(p, 'main');
    const sel0 = layerOf(p, 'selection');
    const d0 = await dump(p);
    const used0 = ((await p.c.metrics()) as { used: number }).used;
    const err = await p.c.apply({ kind: 'translate', keys: [fin], dir: [1, 0, 0], n: 1 }).then(
      () => '',
      (e: Error) => e.message,
    );
    await p.c.idle();
    const used1 = ((await p.c.metrics()) as { used: number }).used;
    const d1 = await dump(p);
    const mainSame = sameMap(main0, layerOf(p, 'main'));
    const selSame = sameMap(sel0, layerOf(p, 'selection'));
    const r = await p.c.apply({ kind: 'translate', keys: [fin], dir: [1, 0, 0], n: 1 });
    if (ok(err.includes('test') && mainSame && selSame && used1 === used0 && d1.version === d0.version && sameDump(d0, d1) && r.changed, `中途出錯：回覆「${err}」、主圖層${mainSame ? '相同' : '不同'}、選取圖層${selSame ? '相同' : '不同'}、用量 ${used0} → ${used1}、之後${r.changed ? '可以' : '不能'}做`))
      pass(`名牌更新中途丟例外：主圖層 ${main0.size} 塊、選取圖層 ${sel0.size} 塊回到提交前，資料池用量 ${used0} 不變，之後照常可以做`);
    p.c.dispose();
  }
  // 3. 開關兩種：同一串操作（含預覽、復原、換顯示）之後體素、結構、每個圖層的每個網格塊都相同
  {
    const a = start({ name: '開', shared: true, helpers: 2 });
    const b = start({ name: '關', shared: true, helpers: 2 }, { VOXEL_EARLY_MAIN: '0' });
    const ps = [a, b];
    await Promise.all(ps.map((p) => p.c.ready));
    await Promise.all(ps.map((p) => p.c.load({ demo: 2 }, MATERIALS)));
    await Promise.all(ps.map((p) => p.c.idle()));
    const r = rng(23);
    let bad = 0;
    const N = 30;
    for (let s = 1; s <= N && !bad; s++) {
      const comps = (await dump(a)).comps;
      const op = randomOp(r, comps);
      if (s % 5 === 0) {
        const sel = [r.pick(comps).key];
        for (const p of ps) p.c.setView({ book: 'cur', hidden: [], selection: sel });
      }
      if (s % 4 === 0)
        await Promise.all(
          ps.map(async (p) => {
            await p.c.preview.start({ keys: op.keys, kind: op.kind, dir: op.dir });
            await p.c.preview.to(op.n);
            await p.c.apply({ fromPreview: true });
          }),
        );
      else await Promise.all(ps.map((p) => p.c.apply(op).catch(() => null)));
      if (s % 10 === 0) await Promise.all(ps.map((p) => p.c.undo()));
      await Promise.all(ps.map((p) => p.c.idle()));
      const [da, db] = await Promise.all(ps.map(dump));
      const m = sameMeshes(a, b);
      if (!sameDump(da, db) || m) {
        bad++;
        ok(false, `第 ${s} 步：開／關 ${m ?? '體素或結構不同'}`);
        console.log([...a.meshes.keys()].filter((k) => !b.meshes.has(k)), [...b.meshes.keys()].filter((k) => !a.meshes.has(k)), [...a.meshes].filter(([k, h]) => b.meshes.has(k) && b.meshes.get(k) !== h).map(([k]) => k));
      }
    }
    if (!bad) pass(`EARLY_MAIN 開／關：${N} 步（複雜範例，含預覽、復原、換選取）之後體素、結構、每個網格塊都相同`);
    for (const p of ps) p.c.dispose();
  }
}

/** plan v25 工作包 5.4／5.5：讓出期間的唯讀查詢、寫入排隊、做到一半取消（預覽與非預覽）。×3 簡單範例。 */
async function yieldingChecks() {
  section('threads：讓出期間（×3 fin 平移 1；plan v25 工作包 5.5）');
  // 幫手數預設 2；VOXEL_CHECK_HELPERS 只給量測（plan v27 R7 的網格）用
  const p = start({ name: '複製×2', shared: false, helpers: Number(process.env.VOXEL_CHECK_HELPERS ?? 2) });
  await p.c.ready;
  await p.c.load({ demo: 1, scale: 3 }, MATERIALS);
  await p.c.idle();
  const comps = p.c.structs();
  const fin = comps.find((c) => c.mat === 3)!.key;
  const poly = comps.find((c) => c.mat === 6)!.key;
  const ray = { origin: [200, -50, 150] as Vec3, dir: [0, 1, 0] as Vec3 };
  const sq = { book: 'cur' as const, axis: 1 as const, at: 150 };
  const pick0 = JSON.stringify(await p.c.pick(ray));
  const slice0 = await p.c.slice(sq);
  const v0 = p.c.version;
  // 1. 進行中每 20 ms 送一次 pick 與 slice：每個查詢 50 ms 內回覆、內容是上一個版本的
  {
    let applied = false;
    const lat: number[] = [];
    let wrong = 0;
    const qs: Promise<void>[] = [];
    const op: PushOp = { kind: 'translate', keys: [fin], dir: [1, 0, 0], n: 1 };
    const ap = p.c.apply(op).then((r) => {
      applied = true;
      return r;
    });
    // 寫入排隊：第二個寫入在第一個還在做的時候送出，要排在後面
    const second = p.c.apply({ kind: 'push', keys: [poly], dir: [0, -1, 0], n: 1 });
    while (!applied) {
      const t = performance.now();
      qs.push(
        Promise.all([p.c.pick(ray), p.c.slice(sq)]).then(([h, s]) => {
          if (applied) return;
          lat.push(performance.now() - t);
          if (JSON.stringify(h) !== pick0 || !eqBytes(s.mats, slice0.mats)) wrong++;
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
    }
    await Promise.all(qs);
    const r1 = await ap;
    const r2 = await second;
    const max = Math.max(0, ...lat);
    ok(lat.length >= 3, `進行中的查詢太少（${lat.length} 組）`);
    const fast = timing(max < 50, `進行中的查詢最慢 ${max.toFixed(0)} ms（要 50 ms 以內）`);
    ok(!wrong, `進行中的查詢有 ${wrong} 組不是上一個版本的答案`);
    ok(r1.version === v0 + 1 && r2.version === v0 + 2, `寫入順序：第一個 ${r1.version}、第二個 ${r2.version}（應為 ${v0 + 1}、${v0 + 2}）`);
    if (lat.length >= 3 && fast && !wrong) pass(`fin 平移 1 進行中 ${lat.length} 組 pick＋slice，最慢 ${max.toFixed(0)} ms，內容都是上一個版本的；之後送的寫入排在後面`);
    await p.c.undo();
    await p.c.undo();
    await p.c.idle();
  }
  const before = await dump(p);
  // 2. 非預覽：規則做到一半取消 → 狀態和沒做過相同
  {
    let n = 0;
    const req = p.c.call('apply', { kind: 'translate', keys: [fin], dir: [1, 0, 0], n: 1 }, { onProgress: (g) => (g.phase === 'rules' && n++ === 0 ? p.c.cancelCall(req.id) : undefined) });
    const err = await req.then(
      () => '',
      (e: Error) => e.message,
    );
    const after = await dump(p);
    if (ok(n > 0 && err === 'cancelled' && after.version === before.version && sameDump(before, after), `非預覽取消：進度 ${n}、回覆 ${err || '完成'}、資料${sameDump(before, after) ? '相同' : '不同'}`)) pass(`非預覽：一格的規則做到一半取消（進度回報 ${n} 次），資料、結構、版本號和沒做過相同`);
  }
  // 3. 預覽：拖到 1；再拖到 6 做到一半被取消 → 回到第 1 格；提交＝直接做 1 格
  {
    await p.c.apply({ kind: 'translate', keys: [fin], dir: [1, 0, 0], n: 1 });
    await p.c.idle();
    const want = await dump(p);
    await p.c.undo();
    await p.c.idle();
    await p.c.preview.start({ keys: [fin], kind: 'translate', dir: [1, 0, 0] });
    await p.c.preview.to(1);
    // previewTo 不回報進度：100 ms 後取消（一格要好幾百 ms，取消時一定停在一格的規則中間）
    const t = performance.now();
    const req = p.c.call('previewTo', { n: 6, seq: 999 });
    setTimeout(() => p.c.cancelCall(req.id), 100);
    const err = await req.then(
      () => '',
      (e: Error) => e.message,
    );
    const n = performance.now() - t;
    const back = await p.c.preview.to(1);
    await p.c.apply({ fromPreview: true });
    await p.c.idle();
    const got = await dump(p);
    const same = JSON.stringify(got.box) === JSON.stringify(want.box) && eqBytes(got.data, want.data) && JSON.stringify(got.comps) === JSON.stringify(want.comps);
    const cancelFast = timing(n < 400, `預覽取消 ${n.toFixed(0)} ms 後才回覆（要 400 ms 以內）`);
    if (ok(err === 'cancelled' && back.done === 1 && same, `預覽取消：${n.toFixed(0)} ms 後回覆 ${err || '完成'}、拖回 ${back.done}、提交後${same ? '相同' : '不同'}`) && cancelFast) pass(`預覽：拖到 6 做到一半取消（${n.toFixed(0)} ms 回覆）後回到第 1 格，提交的結果＝直接做 1 格`);
  }
  // 4. plan v26 W1：拖到 8 算到一半用 abortTo 取消 → 工作階段仍有效；接著 to(3) 往前算、提交＝直接做 3 格
  {
    await p.c.undo();
    await p.c.idle();
    await p.c.apply({ kind: 'translate', keys: [fin], dir: [1, 0, 0], n: 3 });
    await p.c.idle();
    const want = await dump(p);
    await p.c.undo();
    await p.c.idle();
    await p.c.preview.start({ keys: [fin], kind: 'translate', dir: [1, 0, 0] });
    await p.c.preview.to(1);
    const req = p.c.preview.to(8);
    setTimeout(() => p.c.preview.abortTo(), 150);
    const err = await req.then(
      (r) => `完成 ${r.done}`,
      (e: Error) => e.message,
    );
    const fwd = await p.c.preview.to(3);
    await p.c.apply({ fromPreview: true });
    await p.c.idle();
    const got = await dump(p);
    const same = JSON.stringify(got.box) === JSON.stringify(want.box) && eqBytes(got.data, want.data) && JSON.stringify(got.comps) === JSON.stringify(want.comps);
    if (ok(err === 'cancelled' && fwd.done === 3 && same, `abortTo：回覆 ${err}、接著到 3 格 done ${fwd.done}、提交後${same ? '相同' : '不同'}`)) pass('預覽：拖到 8 算到一半 abortTo 取消，工作階段仍有效；接著往前到 3 格，提交的結果＝直接做 3 格');
  }
  p.c.dispose();
}

/** plan v25 工作包 5.4 第 6 條：交易已提交、名牌更新中途丟例外 → abort 放掉新磚表的槽位，資料池用量回到提交前。 */
function abortCheck() {
  section('threads：提交中途出錯（plan v25 工作包 5.4 第 6 條）');
  const doc = loadDoc({ demo: 1, scale: 3 });
  const fin = doc.st.list().find((c) => c.mat === 3)!.key;
  const used0 = doc.pool.used();
  const v0 = doc.version;
  const { ov, tags, ids } = doc.overlay([fin]);
  const op = { kind: 'translate' as const, keys: [fin], dir: [1, 0, 0] as Vec3, n: 1 };
  const rep = runSync(runOp(ov, op, tags, tags.map(() => true)));
  const pc = doc.beginCommit(ov, op, rep.done, rep.stop, ids);
  if (!isPending(pc)) return void ok(false, '這一步應該有改到格子');
  const usedMid = doc.pool.used();
  const g = pc.structs();
  const mid = !g.next().done;
  let threw = false;
  try {
    g.throw(new Error('故意的'));
  } catch {
    threw = true;
    pc.abort();
  }
  let inv = '';
  try {
    checkInvariants(doc.pool, doc.scen);
  } catch (e) {
    inv = (e as Error).message;
  }
  ok(mid, '名牌更新應該至少讓出一次（才算中途）');
  if (ok(threw && doc.pool.used() === used0 && doc.version === v0 && !inv, `中途出錯：用量 ${used0} → ${usedMid} → ${doc.pool.used()}、版本 ${doc.version}、不變量 ${inv || '成立'}`)) pass(`名牌更新中途丟例外：資料池用量 ${usedMid} → ${doc.pool.used()}（提交前 ${used0}），版本號不變，不變量成立`);
  // 之後照常可以做
  const r = doc.apply(op);
  ok(r.changed && doc.version === v0 + 1, '出錯之後照常可以做下一步');
}
