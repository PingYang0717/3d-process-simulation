// check docs（plan v27 R8 第 10.3 節）：docs/ARCHITECTURE.md 與 README.md 提到的檔案路徑都要存在。
// 只看反引號裡的字和 markdown 連結。算「路徑」的：以 src/、scripts/、docs/、bench/ 開頭；或檔名結尾是 .ts .tsx .md .mjs .json .html .css。
// 帶 * 或 < 的（萬用字元、範例）、生成的資料夾（node_modules、dist）不檢查。
// 不是從專案根目錄寫起的路徑（例如 struct/verify.ts、owner.ts），要在 src/core、src/、scripts/、bench/ 底下找得到。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ok, pass, section } from './util';

const DOCS = ['docs/ARCHITECTURE.md', 'README.md'];
const ROOTS = ['src', 'scripts', 'docs', 'bench'];
const EXT = /\.(ts|tsx|md|mjs|json|html|css)$/;

/** 專案裡所有檔名（不含生成的資料夾與 bench/results），給只寫檔名的路徑找。 */
function allNames(dir: string, out = new Set<string>()): Set<string> {
  for (const f of readdirSync(dir)) {
    if (f === 'node_modules' || f === 'dist' || f === '.git' || f === 'results') continue;
    const p = join(dir, f);
    if (statSync(p).isDirectory()) allNames(p, out);
    else out.add(f);
  }
  return out;
}

/** 文件裡看起來像路徑的字：回傳（去掉結尾標點與 #錨點 之後的）清單。 */
export function pathsIn(text: string): string[] {
  const found = new Set<string>();
  const cands = [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
  for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) if (!/^[a-z]+:/.test(m[1])) cands.push(m[1]);
  for (let t of cands) {
    t = t.split('#')[0].replace(/[，。、；：,;:.]+$/, '');
    if (!t || /[*<>{}\s?=]/.test(t) || !/^[\w./-]+$/.test(t)) continue;
    if (/^(node_modules|dist)(\/|$)/.test(t)) continue;
    const rooted = ROOTS.some((r) => t.startsWith(`${r}/`));
    if (rooted || EXT.test(t)) found.add(t);
  }
  return [...found];
}

export function run() {
  section('docs：文件裡的檔案路徑都存在');
  const names = allNames('.');
  let total = 0;
  for (const doc of DOCS) {
    if (!ok(existsSync(doc), `${doc} 不存在`)) continue;
    const paths = pathsIn(readFileSync(doc, 'utf8'));
    total += paths.length;
    for (const p of paths) {
      const here = existsSync(p) || ['src/core', 'src', 'scripts', 'bench'].some((r) => existsSync(join(r, p)));
      // 只寫檔名（沒有 /）時，專案裡任何地方有這個檔名就算
      const byName = !p.includes('/') && names.has(basename(p));
      ok(here || byName, `${doc} 提到的 ${p} 找不到`);
    }
  }
  pass(`檢查了 ${total} 個路徑`);
}
