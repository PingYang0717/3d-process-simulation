// 用 esbuild 把 TypeScript 腳本（與 Node 版的 Worker 入口）打包後在 Node 裡執行。
// 用法：node scripts/run.mjs <腳本.ts> [參數 ...]；package.json 的 npm run check（-- store|threads|edit|struct|mesh|golden|ui|practice|docs）與
// npm run bench（-- step|yield|mesh|segments|drag|commit|stable [scale] [--demo 1|2] [--tag 名稱] [--prefix 版本]）都走這裡。
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdirSync, existsSync } from 'node:fs';
import { resolve, basename } from 'node:path';

const [entry, ...args] = process.argv.slice(2);
if (!entry) {
  console.error('用法：node scripts/run.mjs <腳本.ts> [參數...]');
  process.exit(2);
}
const out = resolve('node_modules/.cache/run');
mkdirSync(out, { recursive: true });
const common = { bundle: true, platform: 'node', format: 'esm', target: 'node20', sourcemap: 'inline', logLevel: 'error', define: { 'import.meta.env.DEV': 'false' } };
const workers = ['src/core/worker/node-owner.ts', 'src/core/worker/node-helper.ts'].filter((f) => existsSync(f));
await build({ ...common, entryPoints: [entry, ...workers], outdir: out, entryNames: '[name]' });
const r = spawnSync(process.execPath, ['--enable-source-maps', '--max-old-space-size=8000', resolve(out, basename(entry).replace(/\.ts$/, '.js')), ...args], { stdio: 'inherit', env: { ...process.env, RUN_DIR: out } });
process.exit(r.status ?? 1);
