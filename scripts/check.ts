// 對照腳本（plan v24 §4、v25 工作包 1）：npm run check -- store|threads|edit|struct|mesh|golden|ui|practice|docs|all
import { failed } from './checks/util';

const sub = process.argv[2] ?? 'all';
const runners: Record<string, () => Promise<{ run: (args: string[]) => Promise<void> | void }>> = {
  store: () => import('./checks/store'),
  threads: () => import('./checks/threads'),
  edit: () => import('./checks/edit'),
  struct: () => import('./checks/struct'),
  mesh: () => import('./checks/mesh'),
  golden: () => import('./checks/golden'),
  ui: () => import('./checks/ui'),
  practice: () => import('./checks/practice'),
  docs: () => import('./checks/docs'),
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
