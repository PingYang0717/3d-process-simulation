// bench drag（plan v26 W0 第 2.1 節）：用真的擁有者與幫手（worker_threads）模擬一次拖曳（bench/dragSim.ts）。
// --legacy＝改前的前端（每格都送）；預設＝W1 的前端（手停才送）。--copy＝複製模式；--helpers n（預設 2）。
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { VoxelClient } from '../src/core/client';
import { MATERIALS } from '../src/core/demo';
import { nodePort } from '../src/core/worker/transport';
import { DRAG_OPS, type DragRow, dragText, simulateDrag } from '../bench/dragSim';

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
