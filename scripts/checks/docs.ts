// check docs（plan v27 R8 第 10.3 節）：docs/ARCHITECTURE.md 與 README.md 提到的檔案路徑都要存在。
// 掃的地方：單反引號裡的字、三個反引號的程式碼區塊裡的字、markdown 連結。
// 算「路徑」的：以 src/、scripts/、docs/、bench/ 開頭；或結尾是 .ts .tsx .md .mjs .json .html .css。
// - 以 src/、scripts/、docs/、bench/ 開頭的：從專案根目錄找。
// - 其他有斜線的（例如 struct/verify.ts）：在 src/core、src、scripts、bench 底下找得到就算。
// - 只有檔名的（例如 owner.ts）：只在 src、scripts、bench 找；同名超過一個就報錯，要求寫完整路徑。
// - markdown 連結：相對於文件所在的資料夾解析。
// 不檢查：帶 * < > { } 空白 ? = 的字、node_modules 與 dist（生成的）、沒有副檔名而且不是以上面四個資料夾開頭的相對寫法。
// 注意：提到已經刪除的檔案時不要用反引號（會被當成路徑而報錯）。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { ok, pass, section } from './util';

const DOCS = ['docs/ARCHITECTURE.md', 'README.md'];
const ROOTS = ['src', 'scripts', 'docs', 'bench'];
const SEARCH = ['src/core', 'src', 'scripts', 'bench'];
const EXT = /\.(ts|tsx|md|mjs|json|html|css)$/;

/** 資料夾底下所有檔案的相對路徑（不含生成的資料夾與 bench/results）。 */
function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    if (f === 'node_modules' || f === 'dist' || f === 'results') continue;
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

export interface Ref {
  text: string;
  /** markdown 連結（相對於文件所在資料夾）。 */
  link: boolean;
}

/** 文件裡看起來像路徑的字。 */
export function refsIn(text: string): Ref[] {
  const found = new Map<string, Ref>();
  const add = (raw: string, link: boolean) => {
    const t = raw.split('#')[0].replace(/[，。、；：,;:.]+$/, '');
    if (!t || /[*<>{}\s?=]/.test(t) || !/^[\w./-]+$/.test(t)) return;
    if (/^(node_modules|dist)(\/|$)/.test(t)) return;
    if (ROOTS.some((r) => t.startsWith(`${r}/`)) || EXT.test(t)) found.set(`${link}|${t}`, { text: t, link });
  };
  // 三個反引號的區塊：只看以四個資料夾開頭的字（圖裡的其他字不算）
  for (const m of text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) for (const w of m[1].match(/(?:src|scripts|bench|docs)\/[\w./-]+/g) ?? []) add(w, false);
  const noBlocks = text.replace(/```[\s\S]*?```/g, '');
  for (const m of noBlocks.matchAll(/`([^`\n]+)`/g)) add(m[1], false);
  for (const m of noBlocks.matchAll(/\]\(([^)\s]+)\)/g)) if (!/^[a-z]+:/.test(m[1])) add(m[1], true);
  return [...found.values()];
}

export function run() {
  section('docs：文件裡的檔案路徑都存在');
  const all = SEARCH.filter((d, i) => SEARCH.indexOf(d) === i && d !== 'src/core').flatMap((d) => walk(d)).filter((p, i, a) => a.indexOf(p) === i);
  let total = 0;
  for (const doc of DOCS) {
    if (!ok(existsSync(doc), `${doc} 不存在`)) continue;
    const refs = refsIn(readFileSync(doc, 'utf8'));
    total += refs.length;
    for (const { text: p, link } of refs) {
      if (link) {
        ok(existsSync(normalize(join(dirname(doc), p))), `${doc} 的連結 ${p} 找不到（相對於 ${dirname(doc)}）`);
      } else if (ROOTS.some((r) => p.startsWith(`${r}/`))) {
        ok(existsSync(p), `${doc} 提到的 ${p} 找不到`);
      } else if (p.includes('/')) {
        ok(SEARCH.some((r) => existsSync(join(r, p))), `${doc} 提到的 ${p} 找不到`);
      } else {
        const hits = all.filter((f) => f.endsWith(`/${p}`));
        if (hits.length === 0 && !existsSync(p)) ok(false, `${doc} 提到的 ${p} 找不到`);
        else if (hits.length > 1) ok(false, `${doc} 提到的 ${p} 有 ${hits.length} 個同名檔案，請寫完整路徑：${hits.join('、')}`);
      }
    }
  }
  pass(`檢查了 ${total} 個路徑`);
}
