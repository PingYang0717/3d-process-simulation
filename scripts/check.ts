// 對照腳本（plan v24 §4）：npm run check -- store|struct|edit|mesh|threads|all
import { failed } from './checks/util';

const sub = process.argv[2] ?? 'all';
const runners: Record<string, () => Promise<{ run: (args: string[]) => Promise<void> | void }>> = {
  store: () => import('./checks/store'),
  struct: () => import('./checks/struct'),
  edit: () => import('./checks/edit'),
  mesh: () => import('./checks/mesh'),
  threads: () => import('./checks/threads'),
};
const subs = Object.keys(runners);
const list = sub === 'all' ? subs : [sub];
const t0 = performance.now();
for (const s of list) {
  if (!subs.includes(s)) {
    console.error(`沒有子命令 ${s}（${subs.join('、')}、all）`);
    process.exit(2);
  }
  const m = await runners[s]();
  await m.run(process.argv.slice(3));
}
const n = failed();
console.log(`\n${n ? `✗ ${n} 項不符` : '✓ 全部通過'}（${((performance.now() - t0) / 1000).toFixed(1)} s）`);
process.exit(n ? 1 : 0);
