// 匯出（plan v24 W9）：逐層從磚讀出來接在檔頭後面，不建立整個稠密陣列。回傳一串片段（檔頭、每 16 層一片、檔尾），
// 前端直接拿去做 Blob。範圍＝原始模型的外框和目前內容外框的聯集（沒長出去就和原檔一樣大）。
import type { Pool } from '../store/pool';
import { type BrickTable, readBox } from '../store/table';
import type { Box } from '../types';

export interface ExportRequest {
  format: 'vti' | 'npy';
  /** .vti：每格的大小與原點（原檔的值；匯出的原點跟著範圍的起點移動）。 */
  spacing?: number[];
  origin?: number[];
  arrayName?: string;
}

export interface ExportResult {
  parts: Uint8Array[];
  dims: [number, number, number];
  /** 範圍的起點（核心座標；原始模型的 (0,0,0)＝0）。 */
  start: [number, number, number];
  bytes: number;
}

const SLAB = 16;

function vtiHead(X: number, Y: number, Z: number, spacing: number[], origin: number[], name: string) {
  const ext = `0 ${X} 0 ${Y} 0 ${Z}`;
  return new TextEncoder().encode(`<?xml version="1.0"?>
<VTKFile type="ImageData" version="1.0" byte_order="LittleEndian" header_type="UInt64">
  <ImageData WholeExtent="${ext}" Origin="${origin.join(' ')}" Spacing="${spacing.join(' ')}">
    <Piece Extent="${ext}">
      <PointData/>
      <CellData Scalars="${name}">
        <DataArray type="UInt8" Name="${name}" NumberOfComponents="1" format="appended" offset="0"/>
      </CellData>
    </Piece>
  </ImageData>
  <AppendedData encoding="raw">
_`);
}

function npyHead(X: number, Y: number, Z: number) {
  let header = `{'descr': '|u1', 'fortran_order': False, 'shape': (${Z}, ${Y}, ${X}), }`;
  header += ' '.repeat(64 - ((10 + header.length + 1) % 64)) + '\n';
  const h = new TextEncoder().encode(header);
  const out = new Uint8Array(10 + h.length);
  out.set([0x93, 78, 85, 77, 80, 89, 1, 0, h.length & 255, h.length >> 8]);
  out.set(h, 10);
  return out;
}

/** 匯出 table 在 box 範圍的材質（x 最快、z 最慢）。和 encodeVti／encodeNpy 對同一份稠密陣列的輸出逐位元組相同。 */
export function exportTable(pool: Pool, table: BrickTable, box: Box, req: ExportRequest): ExportResult {
  const X = box.x1 - box.x0 + 1;
  const Y = box.y1 - box.y0 + 1;
  const Z = box.z1 - box.z0 + 1;
  const N = X * Y * Z;
  const parts: Uint8Array[] = [];
  if (req.format === 'npy') parts.push(npyHead(X, Y, Z));
  else {
    const sp = req.spacing ?? [1, 1, 1];
    const o = req.origin ?? [0, 0, 0];
    // 範圍的起點不是原檔的 (0,0,0)（長出去了）：原點跟著移
    const origin = [o[0] + box.x0 * sp[0], o[1] + box.y0 * sp[1], o[2] + box.z0 * sp[2]];
    const head = vtiHead(X, Y, Z, sp, origin, req.arrayName || 'material');
    const h = new Uint8Array(head.length + 8);
    h.set(head);
    new DataView(h.buffer).setBigUint64(head.length, BigInt(N), true);
    parts.push(h);
  }
  for (let z = box.z0; z <= box.z1; z += SLAB) {
    const z1 = Math.min(box.z1, z + SLAB - 1);
    parts.push(readBox(pool, table, { ...box, z0: z, z1 }));
  }
  if (req.format === 'vti') parts.push(new TextEncoder().encode('\n  </AppendedData>\n</VTKFile>\n'));
  return { parts, dims: [X, Y, Z], start: [box.x0, box.y0, box.z0], bytes: parts.reduce((n, p) => n + p.length, 0) };
}
