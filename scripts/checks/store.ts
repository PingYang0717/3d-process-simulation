// check store（plan v24 W1）：建磚、讀回、隨機寫入與交易、不變量、復原重做、兩種資料池。
import { demoVolume } from '../../src/legacy/volume/volume';
import { Pool } from '../../src/core/store/pool';
import { buildTable } from '../../src/core/store/build';
import { contentBox, readBox } from '../../src/core/store/table';
import { Txn } from '../../src/core/store/txn';
import { type Scenario, checkInvariants, newScenario, pushStep, redo, resetChanges, stepBytes, undo, disposeScenario } from '../../src/core/history/history';
import type { Box, Vec3 } from '../../src/core/types';
import { eqBytes, ok, pass, rng, section, time } from './util';

function oneMode(shared: boolean, scale: number) {
  const vol = demoVolume(scale);
  const dims: Vec3 = [vol.X, vol.Y, vol.Z];
  const pool = new Pool(shared);
  const [t, ms] = time(() => buildTable(pool, vol.data, dims, 1));
  const box: Box = { x0: 0, y0: 0, z0: 0, x1: vol.X - 1, y1: vol.Y - 1, z1: vol.Z - 1 };
  ok(eqBytes(readBox(pool, t, box), vol.data), `×${scale} 建磚後讀回和原陣列相同`);
  const pool2 = new Pool(shared);
  const t2 = buildTable(pool2, vol.data, dims, 1000);
  ok(eqBytes(readBox(pool2, t2, box), vol.data), `×${scale} 一次建立和分批建立讀回相同`);
  let dense = 0;
  for (const c of t.cells) if (c >= 0) dense++;
  pass(`×${scale}（${(vol.data.length / 1e6).toFixed(1)} M 格）建磚 ${ms.toFixed(0)} ms；${t.cells.length} 塊磚，一般磚 ${dense} 塊（${((dense * 4096) / 2 ** 20).toFixed(1)} MB），模式 ${pool.shared ? '共用' : '一般'}`);
  return { vol, dims, pool, t };
}

function randomWrites(shared: boolean) {
  const vol = demoVolume(1);
  const dims: Vec3 = [vol.X, vol.Y, vol.Z];
  const pool = new Pool(shared);
  const s: Scenario = newScenario(pool, buildTable(pool, vol.data, dims));
  const baseUsed = pool.used();
  // 稠密的對照：比模型多 40 格（含負座標、表外）
  const M = 40;
  const mb: Box = { x0: -M, y0: -M, z0: -M, x1: vol.X + M - 1, y1: vol.Y + M - 1, z1: vol.Z + M - 1 };
  const W = mb.x1 - mb.x0 + 1;
  const H = mb.y1 - mb.y0 + 1;
  const mirror = readBox(pool, s.cur, mb);
  const orig = mirror.slice();
  const r = rng(12345);
  let txn = new Txn(pool, s.cur);
  let bad = 0;
  const snapshots: Uint8Array[] = [];
  for (let i = 1; i <= 2000; i++) {
    // 一半寫一格、一半寫一小塊（跨磚）
    const x = r.int(mb.x0, mb.x1);
    const y = r.int(mb.y0, mb.y1);
    const z = r.int(mb.z0, mb.z1);
    const m = r.pick([0, 0, 1, 2, 3, 6, 254]);
    const n = r.next() < 0.5 ? 1 : r.int(2, 20);
    for (let dz = 0; dz < n && z + dz <= mb.z1; dz++)
      for (let dy = 0; dy < n && y + dy <= mb.y1; dy++)
        for (let dx = 0; dx < n && x + dx <= mb.x1; dx++) {
          txn.set(x + dx, y + dy, z + dz, m);
          mirror[((z + dz - mb.z0) * H + y + dy - mb.y0) * W + x + dx - mb.x0] = m;
        }
    if (i % 100 === 0) {
      const { table, changes } = txn.commit();
      if (changes.length) pushStep(s, pool, table, { changes, structPatch: null, bytes: stepBytes(changes), note: i });
      try {
        checkInvariants(pool, s);
      } catch (e) {
        bad++;
        console.log(`  ✗ 第 ${i} 次寫入後：${(e as Error).message}`);
      }
      if (!eqBytes(readBox(pool, s.cur, mb), mirror)) bad++;
      snapshots.push(mirror.slice());
      txn = new Txn(pool, s.cur);
    }
  }
  txn.abort();
  ok(!bad, `隨機寫 2,000 次（每 100 次提交）：不變量與稠密對照都相同（${pool.shared ? '共用' : '一般'}）`);
  const last = readBox(pool, s.cur, mb);
  const nUndo = s.undo.length;
  while (undo(s, pool));
  checkInvariants(pool, s);
  ok(eqBytes(readBox(pool, s.cur, mb), orig), `復原 ${nUndo} 步到底＝原始`);
  while (redo(s, pool));
  checkInvariants(pool, s);
  ok(eqBytes(readBox(pool, s.cur, mb), last), '全部重做＝復原前');
  const rs = resetChanges(s, pool);
  pushStep(s, pool, rs.table, { changes: rs.changes, structPatch: null, bytes: stepBytes(rs.changes), note: 'reset' });
  checkInvariants(pool, s);
  ok(eqBytes(readBox(pool, s.cur, mb), orig), '全部還原＝原始');
  undo(s, pool);
  ok(eqBytes(readBox(pool, s.cur, mb), last), '全部還原可以復原');
  // 丟掉所有步驟：資料池只剩原始
  while (undo(s, pool));
  for (const st of s.redo) for (const c of st.changes) (pool.release(c.before), pool.release(c.after));
  s.redo = [];
  checkInvariants(pool, s);
  ok(pool.used() === baseUsed, `丟掉所有步驟後資料池的用量回到原始（${pool.used()} / ${baseUsed} 個槽位）`);
  const cb = contentBox(s.cur);
  ok(!!cb, '內容外框');
  disposeScenario(pool, s);
  ok(pool.used() === 0, '丟掉整個情境後資料池全空');
  void snapshots;
}

export function run() {
  section('store：建磚與讀回');
  for (const shared of [false, true]) {
    oneMode(shared, 1);
    if (!shared) oneMode(shared, 3);
  }
  section('store：交易、不變量、復原重做');
  randomWrites(false);
  randomWrites(true);
}
