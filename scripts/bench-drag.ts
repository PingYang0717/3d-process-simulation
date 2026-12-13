// bench drag（plan v26 W0 第 2.1 節）：用真的擁有者與幫手（worker_threads）模擬一次拖曳（bench/dragSim.ts）。
// --legacy＝改前的前端（每格都送）；預設＝W1 的前端（手停才送）。--copy＝複製模式；--helpers n（預設 2）。
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { VoxelClient } from '../src/core/client';
import { MATERIALS } from '../src/core/demo';
import { nodePort } from '../src/core/worker/transport';
import type { Vec3 } from '../src/core/types';
import { DRAG_OPS, type DragRow, dragText, simulateDrag } from '../bench/dragSim';

const COMMIT_OPS: { name: string; demo: 1 | 2; mat: number; kind: 'push' | 'translate'; dir: Vec3; n: number }[] = [
  { name: 'fin 平移 1', demo: 1, mat: 3, kind: 'translate', dir: [1, 0, 0], n: 1 },
  { name: 'fin 平移 8', demo: 1, mat: 3, kind: 'translate', dir: [1, 0, 0], n: 8 },
  { name: 'fin 側面外推 8', demo: 1, mat: 3, kind: 'push', dir: [1, 0, 0], n: 8 },
  { name: '複雜 最大結構 外推 8', demo: 2, mat: 0, kind: 'push', dir: [0, -1, 0], n: 8 },
];

/**
 * bench commit（plan v26 W2）：真的擁有者與幫手，直接 apply 一步，量「回覆」「主圖層網格送齊」與名牌時間。
 * 每個操作做 3 次取中位數。環境變數 VOXEL_EARLY_MAIN=0 關掉 W2（對照）。
 */
export async function commit(o: { scale: number; tag: string }) {
  const dir = process.env.RUN_DIR!;
  const shared = !process.argv.includes('--copy');
  const hi = process.argv.indexOf('--helpers');
  const helpers = hi >= 0 ? Number(process.argv[hi + 1]) : 2;
  const early = process.env.VOXEL_EARLY_MAIN !== '0';
  const rows: Record<string, unknown>[] = [];
  for (const demo of [1, 2] as const) {
    const ops = COMMIT_OPS.filter((x) => x.demo === demo);
    const w = new Worker(join(dir, 'node-owner.js'), { workerData: { shared, helpers, dir } });
    const c = new VoxelClient(nodePort(w));
    await c.ready;
    await c.load({ demo, scale: o.scale }, MATERIALS);
    await c.idle();
    const comps = c.structs();
    for (const op of ops) {
      const key = op.mat === 0 ? comps.reduce((a, b) => (b.count > a.count ? b : a)).key : comps.find((x) => x.mat === op.mat)!.key;
      const reply: number[] = [];
      const mesh: number[] = [];
      const structs: number[] = [];
      for (let k = 0; k < 3; k++) {
        let finalAt = 0;
        let live = false;
        const off = c.on('meshes', (e) => {
          if (live && e.layer === 'main' && e.final && !finalAt) finalAt = performance.now();
        });
        live = true;
        const t0 = performance.now();
        await c.apply({ kind: op.kind, keys: [key], dir: op.dir, n: op.n });
        const tr = performance.now();
        while (!finalAt) await new Promise((r) => setTimeout(r, 2));
        off();
        const m = (await c.metrics()) as { step: { structMs: number } };
        reply.push(tr - t0);
        mesh.push(finalAt - t0);
        structs.push(m.step.structMs);
        await c.idle();
        await c.undo();
        await c.idle();
      }
      const med = (a: number[]) => Math.round([...a].sort((x, y) => x - y)[1] * 10) / 10;
      const row = { name: op.name, replyMs: med(reply), mainMeshMs: med(mesh), structMs: med(structs) };
      console.log(`${op.name}：回覆 ${row.replyMs} ms、主圖層送齊 ${row.mainMeshMs} ms（${row.mainMeshMs < row.replyMs ? '早於回覆' : '晚於回覆'}）、名牌 ${row.structMs} ms`);
      rows.push(row);
    }
    await w.terminate();
  }
  mkdirSync('bench/results', { recursive: true });
  const file = `bench/results/v26-${o.tag}-commit${early ? '' : '-noearly'}-x${o.scale}.json`;
  writeFileSync(file, JSON.stringify({ sub: 'commit', scale: o.scale, early, shared, helpers, depth: process.env.VOXEL_HELPER_DEPTH ?? 'default', at: new Date().toISOString(), node: process.version, result: rows }, null, 1) + '\n');
  console.log(`→ ${file}`);
}

export async function drag(o: { scale: number; demo: 1 | 2; legacy: boolean; tag: string }) {
  const dir = process.env.RUN_DIR!;
  const shared = !process.argv.includes('--copy');
  const hi = process.argv.indexOf('--helpers');
  const helpers = hi >= 0 ? Number(process.argv[hi + 1]) : 2;
  const w = new Worker(join(dir, 'node-owner.js'), { workerData: { shared, helpers, dir } });
  const c = new VoxelClient(nodePort(w));
  await c.ready;
  const t0 = performance.now();
  await c.load({ demo: o.demo, scale: o.scale }, MATERIALS);
  await c.idle();
  console.log(`載入 ×${o.scale}（${shared ? '共用' : '複製'}模式、幫手 ${helpers}）：${((performance.now() - t0) / 1000).toFixed(1)} s`);
  const out: DragRow[] = [];
  for (const op of DRAG_OPS) {
    const r = await simulateDrag(c, c.structs(), op, o.legacy);
    console.log(dragText(r));
    out.push(r);
  }
  await w.terminate();
  mkdirSync('bench/results', { recursive: true });
  const file = `bench/results/v26-${o.tag}-drag${o.legacy ? '-legacy' : ''}${o.demo === 2 ? '-d2' : ''}-x${o.scale}.json`;
  writeFileSync(file, JSON.stringify({ sub: 'drag', scale: o.scale, demo: o.demo, legacy: o.legacy, shared, helpers, at: new Date().toISOString(), node: process.version, result: out }, null, 1) + '\n');
  console.log(`→ ${file}`);
}
