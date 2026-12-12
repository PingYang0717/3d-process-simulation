// check golden（plan v25 工作包 1.2）：在未修改的 7fd1b81 核心上產生指紋（scripts/golden/*.json），之後每次比對。
// npm run check -- golden          比對
// npm run check -- golden --write  只寫還不存在的檔案；已經存在的檔案不覆寫（報錯）
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Doc } from '../../src/core/doc';
import { PreviewSession } from '../../src/core/edit/session';
import { runSync } from '../../src/core/edit/engine';
import { pick } from '../../src/core/mesh/pick';
import { slice } from '../../src/core/mesh/slice';
import { surfaceHandles } from '../../src/core/mesh/handles';
import { exportTable } from '../../src/core/io/export';
import { type Box, type Vec3, unionInto } from '../../src/core/types';
import { type Action, BENCH_OPS, DIRS, FIXED, type Model, act, firstOfMat, loadDoc, randomAction, volumeOf } from './cases';
import { type Prints, diffPrints, fpBytes, fpJson, prints } from './fingerprint';
import { ok, pass, rng, section } from './util';

const DIR = 'scripts/golden';

interface GStep {
  a: Action;
  p: Prints;
}
interface SeqFile {
  case: string;
  model: Model;
  seed?: number;
  keys: boolean;
  steps: GStep[];
}
interface QueryFile {
  case: 'queries';
  model: Model;
  items: Record<string, string>;
}

/** 依序做 actions（產生時是產生器，比對時是存下來的那一串），每一步記指紋。 */
function record(model: Model, keys: boolean, gen: (doc: Doc) => Iterable<Action>, onStep?: (k: number, s: GStep) => boolean): GStep[] {
  const doc = loadDoc(model);
  const out: GStep[] = [];
  for (const a of gen(doc)) {
    const r = act(doc, a);
    const s = { a, p: prints(doc, r, keys) };
    out.push(s);
    if (onStep && !onStep(out.length - 1, s)) break;
  }
  return out;
}

// ---------------------------------------------------------------- 產生（只在 --write 時用）

function* fixedGen(doc: Doc): Iterable<Action> {
  for (const c of FIXED) {
    yield { t: 'apply', op: { ...c.op, keys: [firstOfMat(doc, c.mat)] } };
    yield { t: 'undo' };
  }
}

const randGen = (seed: number, steps: number) =>
  function* (doc: Doc): Iterable<Action> {
    const R = rng(seed);
    for (let s = 1; s <= steps; s++) yield randomAction(doc, R, s);
    const n = doc.scen.undo.length;
    for (let i = 0; i < n; i++) yield { t: 'undo' };
    for (let i = 0; i < n; i++) yield { t: 'redo' };
    yield { t: 'reset' };
  };

function* benchGen(doc: Doc): Iterable<Action> {
  for (const b of BENCH_OPS) {
    yield { t: 'apply', op: { ...b.op, keys: [firstOfMat(doc, b.mat)] } };
    yield { t: 'undo' };
  }
}

export const branchFound: { self: number; min: number; pair: number }[] = [];

/** 補原腳本沒走到的分支：被自己擋（self）2 例、縮到消失（min）2 例、兩個貼著的結構多選平移 1 例。 */
function* branchGen(doc: Doc): Iterable<Action> {
  const found = { self: 0, min: 0, pair: 0 };
  const tryOne = function* (a: Action, want: 'self' | 'min' | 'pair'): Generator<Action, boolean> {
    // 先在旁邊試做（一定會復原），確定走到該分支才放進指紋
    const r = act(doc, a);
    if (r.changed) act(doc, { t: 'undo' });
    const hit = want === 'pair' ? r.changed && r.done === 1 && !r.stop : r.stop?.why === want;
    if (!hit) return false;
    yield a;
    if (r.changed) yield { t: 'undo' };
    return true;
  };
  const comps = () => doc.st.list();
  // self：大結構往凹口推（數量大的先試）
  for (const c of [...comps()].sort((p, q) => q.count - p.count)) {
    if (found.self >= 2) break;
    for (const dir of DIRS) {
      if (found.self >= 2) break;
      if (yield* tryOne({ t: 'apply', op: { kind: 'push', keys: [c.key], dir, n: 3 } }, 'self')) found.self++;
    }
  }
  // min：小結構內縮到消失
  for (const c of [...comps()].sort((p, q) => p.count - q.count)) {
    if (found.min >= 2) break;
    const th = Math.max(c.bbox.x1 - c.bbox.x0, c.bbox.y1 - c.bbox.y0, c.bbox.z1 - c.bbox.z0) + 4;
    if (yield* tryOne({ t: 'apply', op: { kind: 'push', keys: [c.key], dir: DIRS[found.min * 2], n: -th } }, 'min')) found.min++;
  }
  // 兩個貼著的不同材質結構，多選後同時平移 1
  const list = comps().filter((c) => c.count < 60000);
  outer: for (let i = 0; i < list.length; i++)
    for (let j = i + 1; j < list.length; j++) {
      const p = list[i];
      const q = list[j];
      if (p.mat === q.mat) continue;
      const b = p.bbox;
      const e = q.bbox;
      if (b.x0 > e.x1 + 1 || e.x0 > b.x1 + 1 || b.y0 > e.y1 + 1 || e.y0 > b.y1 + 1 || b.z0 > e.z1 + 1 || e.z0 > b.z1 + 1) continue;
      for (const dir of DIRS)
        if (yield* tryOne({ t: 'apply', op: { kind: 'translate', keys: [p.key, q.key], dir, n: 1 } }, 'pair')) {
          found.pair++;
          break outer;
        }
    }
  // self：照現在的規則走不到（見 docs/plan-v25 回報）：切口是這一排最外側的那一格、旁邊跟著動的排沒有標記，
  // 往外走不會再碰到自己；內容外框外一格一定是空氣。所以這裡不要求 self，只記實際找到幾例。
  if (found.min < 2 || found.pair < 1) throw new Error(`分支案例不足：${JSON.stringify(found)}`);
  branchFound.push(found);
}

const SEQS: { name: string; model: Model; seed?: number; keys: boolean; gen: (doc: Doc) => Iterable<Action> }[] = [
  { name: 'fixed', model: { demo: 1, scale: 1 }, keys: true, gen: fixedGen },
  { name: 'rand-simple', model: { demo: 1, scale: 1 }, seed: 12345, keys: true, gen: randGen(12345, 60) },
  { name: 'rand-complex', model: { demo: 2, scale: 1 }, seed: 23456, keys: true, gen: randGen(23456, 60) },
  { name: 'branches-simple', model: { demo: 1, scale: 1 }, keys: true, gen: branchGen },
  { name: 'branches-complex', model: { demo: 2, scale: 1 }, keys: true, gen: branchGen },
  { name: 'bench-x3', model: { demo: 1, scale: 3 }, keys: false, gen: benchGen },
];

// ---------------------------------------------------------------- 查詢

/** 射線、箭頭位置、切面（含預覽）、匯出的指紋。 */
function queries(): Record<string, string> {
  const model: Model = { demo: 1, scale: 1 };
  const vol = volumeOf(model);
  const doc = loadDoc(model);
  const items: Record<string, string> = {};
  const comps = doc.st.list();
  const fin = firstOfMat(doc, 3);
  // 箭頭位置：每個結構 4 組十字位置
  {
    const R = rng(5);
    const out: unknown[] = [];
    for (const c of comps) {
      const b = c.bbox;
      for (let j = 0; j < 4; j++) {
        const anchor: Vec3 = [R.int(b.x0, b.x1) + 0.3, R.int(b.y0, b.y1) + 0.3, R.int(b.z0, b.z1) + 0.3];
        out.push(surfaceHandles(doc.st, doc.cur, doc.st.idOfKey(c.key), anchor).map((h) => h.pos));
      }
    }
    items[`handles(${out.length})`] = fpJson(out);
  }
  // 切面：三軸、選取 fin；預覽外推 3 格
  {
    const cb = doc.content()!;
    const pad: Box = { x0: cb.x0 - 4, y0: cb.y0 - 4, z0: cb.z0 - 4, x1: cb.x1 + 4, y1: cb.y1 + 4, z1: cb.z1 + 4 };
    const sel = new Set([doc.st.idOfKey(fin)]);
    const ps = new PreviewSession(doc, { keys: [fin], kind: 'push', dir: [0, -1, 0] });
    runSync(ps.to(3));
    for (const axis of [0, 1, 2] as const) {
      const at = [Math.floor((cb.x0 + cb.x1) / 2), Math.floor((cb.y0 + cb.y1) / 2), Math.floor((cb.z0 + cb.z1) / 2)][axis];
      const src = { pool: doc.pool, table: doc.cur, base: doc.base, st: doc.st };
      const s = slice(src, axis, at, pad, sel);
      items[`slice-${axis}`] = fpBytes([s.mats, s.sel, s.diff, new TextEncoder().encode(JSON.stringify(s.box))]);
      const sp = slice({ ...src, ov: ps.overlay }, axis, at, pad, sel);
      items[`slice-preview-${axis}`] = fpBytes([sp.mats, sp.sel, sp.diff]);
    }
  }
  // 匯出（平移 1 之後：範圍會長出去）
  doc.apply({ ...FIXED[6].op, keys: [fin] });
  {
    const box: Box = { x0: 0, y0: 0, z0: 0, x1: vol.X - 1, y1: vol.Y - 1, z1: vol.Z - 1 };
    const c = doc.content();
    if (c) unionInto(box, c);
    items.vti = fpBytes(exportTable(doc.pool, doc.cur, box, { format: 'vti', spacing: [0.5, 0.5, 0.5], origin: [1, 2, 3], arrayName: 'material' }).parts);
    items.npy = fpBytes(exportTable(doc.pool, doc.cur, box, { format: 'npy' }).parts);
  }
  // 射線：外推 5 格之後，隱藏一種材質
  doc.apply({ ...FIXED[3].op, keys: [fin] });
  {
    const R = rng(11);
    const cb = doc.content()!;
    const hid = new Uint8Array(256);
    hid[comps.map((c) => c.mat).find((m, i, a) => a.indexOf(m) === i && m !== a[0])!] = 1;
    const out: unknown[] = [];
    for (let k = 0; k < 1000; k++) {
      const c: Vec3 = [(cb.x0 + cb.x1) / 2, (cb.y0 + cb.y1) / 2, (cb.z0 + cb.z1) / 2];
      const th = R.next() * Math.PI * 2;
      const ph = Math.acos(2 * R.next() - 1);
      const dir: Vec3 = [Math.sin(ph) * Math.cos(th), Math.sin(ph) * Math.sin(th), Math.cos(ph)];
      const origin: Vec3 = [c[0] - dir[0] * 600 + (R.next() - 0.5) * 80, c[1] - dir[1] * 600 + (R.next() - 0.5) * 80, c[2] - dir[2] * 600 + (R.next() - 0.5) * 80];
      out.push(pick(doc.pool, doc.cur, doc.st, hid, { origin, dir }, 8).map((h) => [h.key, h.cell, h.normal]));
    }
    items['rays(1000)'] = fpJson(out);
  }
  return items;
}

// ---------------------------------------------------------------- 比對

const fileOf = (name: string) => join(DIR, `${name}.json`);

function compareSeq(name: string, f: SeqFile): boolean {
  let bad = '';
  const t = performance.now();
  record(f.model, f.keys, () => f.steps.map((s) => s.a), (k, s) => {
    const d = diffPrints(f.steps[k].p, s.p);
    if (d) bad = `第 ${k + 1} 步 ${JSON.stringify(f.steps[k].a)}：${d} 不同`;
    return !d;
  });
  if (ok(!bad, `${name}：${bad}`)) pass(`${name}：${f.steps.length} 步指紋相同（${((performance.now() - t) / 1000).toFixed(1)} s）`);
  return !bad;
}

/** 只比對指定的檔案（edit 也用 fixed）。 */
export function compareFile(name: string): boolean {
  const p = fileOf(name);
  if (!ok(existsSync(p), `${p} 不存在（先跑 npm run check -- golden --write）`)) return false;
  const f = JSON.parse(readFileSync(p, 'utf8'));
  if (f.case === 'queries') {
    const got = queries();
    const bad = Object.keys(f.items).filter((k) => f.items[k] !== got[k]);
    if (ok(!bad.length, `queries：${bad.join('、')} 不同`)) pass(`queries：${Object.keys(f.items).join('、')} 指紋相同`);
    return !bad.length;
  }
  return compareSeq(name, f as SeqFile);
}

function write() {
  let refused = 0;
  const put = (name: string, make: () => unknown) => {
    const p = fileOf(name);
    if (existsSync(p)) {
      refused++;
      ok(false, `${p} 已經存在：指紋只能新增，不能覆寫`);
      return;
    }
    const t = performance.now();
    writeFileSync(p, JSON.stringify(make(), null, 1) + '\n');
    pass(`寫入 ${p}（${((performance.now() - t) / 1000).toFixed(1)} s）`);
  };
  for (const s of SEQS) put(s.name, (): SeqFile => ({ case: s.name, model: s.model, seed: s.seed, keys: s.keys, steps: record(s.model, s.keys, s.gen) }));
  put('queries', (): QueryFile => ({ case: 'queries', model: { demo: 1, scale: 1 }, items: queries() }));
  if (branchFound.length) console.log(`  分支案例：${branchFound.map((f) => `self ${f.self}、min ${f.min}、多選平移 ${f.pair}`).join('；')}`);
  return refused;
}

export function run(args: string[]) {
  if (args.includes('--write')) {
    section('golden：產生指紋');
    write();
    return;
  }
  section('golden：比對指紋');
  const only = args.filter((a) => !a.startsWith('--'));
  for (const name of only.length ? only : [...SEQS.map((s) => s.name), 'queries']) compareFile(name);
}
