// 網格塊的合併（plan v24 §3.7；搬自 chunks.ts 的 greedyMeshChunk）。輸入是網格塊外擴 1 格的顯示碼（(n+2)³，0＝不畫），
// 只在「這一格不是 0、鄰居是 0」時產生面，面歸非 0 的那一格所在的網格塊（所以每個面只出現一次，網格塊之間沒有內牆）。
// 輸出精簡的頂點格式：每個矩形 4 個頂點（位置 Int16 ×3、屬性 Uint8 ×4＝[材質, 法線編號, 旗標, 0]）、6 個索引。純函式、決定性。
import type { Vec3 } from '../types';

export interface ChunkMesh {
  /** 網格塊座標的編碼（chunkKey）。 */
  key: number;
  /** 世界座標的原點＝網格塊座標 × 邊長。 */
  origin: Vec3;
  quads: number;
  /** 每頂點 3 個，相對於原點，0..邊長。 */
  positions: Int16Array;
  /** 每頂點 4 個：[材質編號, 法線編號 0..5, 旗標, 0]。 */
  attrs: Uint8Array;
  indices: Uint16Array | Uint32Array;
}

/** 法線編號：0 +x、1 -x、2 +y、3 -y、4 +z、5 -z。 */
export const NORMALS: Vec3[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

const CK = 1024;
const COFF = 512;
export const chunkKey = (cx: number, cy: number, cz: number) => ((cz + COFF) * CK + (cy + COFF)) * CK + (cx + COFF);
export const chunkVec = (k: number): Vec3 => [(k % CK) - COFF, (Math.floor(k / CK) % CK) - COFF, Math.floor(k / (CK * CK)) - COFF];

class QuadWriter {
  pos: Int16Array;
  att: Uint8Array;
  n = 0;
  constructor(q = 256) {
    this.pos = new Int16Array(q * 12);
    this.att = new Uint8Array(q * 16);
  }
  /** 一個面：軸 d 的平面 p，起點 (u0, v0)、沿 u 寬 w、沿 v 高 h；normal＝法線編號；code＝顯示碼。 */
  quad(d: number, u: number, v: number, p: number, u0: number, v0: number, w: number, h: number, normal: number, code: number) {
    if ((this.n + 1) * 12 > this.pos.length) {
      const P = new Int16Array(this.pos.length * 2);
      P.set(this.pos);
      this.pos = P;
      const A = new Uint8Array(this.att.length * 2);
      A.set(this.att);
      this.att = A;
    }
    const P = this.pos;
    const A = this.att;
    let o = this.n * 12;
    let oa = this.n * 16;
    // 四個角：p0 = (u0, v0)、p1 = (u0+w, v0)、p2 = (u0+w, v0+h)、p3 = (u0, v0+h)
    for (let c = 0; c < 4; c++, o += 3, oa += 4) {
      const cu = c === 1 || c === 2 ? u0 + w : u0;
      const cv = c === 2 || c === 3 ? v0 + h : v0;
      P[o + d] = p;
      P[o + u] = cu;
      P[o + v] = cv;
      A[oa] = code & 255;
      A[oa + 1] = normal;
      A[oa + 2] = code >> 8;
      A[oa + 3] = 0;
    }
    this.n++;
  }
}

let mask = new Int32Array(0);

/**
 * codes＝(n+2)³ 的顯示碼（x 最快；索引 (z·(n+2) + y)·(n+2) + x，區域座標 1..n 是這個網格塊）。
 * 回傳的位置相對於網格塊原點。
 */
/**
 * tiles：每個平面切成 16×16 的方塊，3×(n+1)×(n/16)² 個旗標，0＝這一塊一定沒有面（呼叫端從磚的整塊資訊算出來）；省略＝全部都看。
 */
export function greedyChunk(codes: Uint16Array, n: number, key: number, origin: Vec3, tiles?: Uint8Array): ChunkMesh {
  const P = n + 2;
  const stride = [1, P, P * P];
  if (mask.length < n * n) mask = new Int32Array(n * n);
  const qw = new QuadWriter();
  for (let a = 0; a < 3; a++) {
    const u = (a + 1) % 3;
    const v = (a + 2) % 3;
    const sa = stride[a];
    const su = stride[u];
    const sv = stride[v];
    // 平面 t（0..n）在區域座標 t 與 t+1 兩格之間；A＝t 那一格、B＝t+1 那一格
    for (let t = 0; t <= n; t++) {
      const nb = n >> 4;
      const tb = (a * (n + 1) + t) * nb * nb;
      if (tiles) {
        let any = 0;
        for (let q = 0; q < nb * nb; q++) any |= tiles[tb + q];
        if (!any) continue;
      }
      let k = 0;
      let found = false;
      for (let j = 0; j < n; j++) {
        let ia = t * sa + su + (j + 1) * sv;
        for (let i = 0; i < n; ) {
          if (tiles && !tiles[tb + (j >> 4) * nb + (i >> 4)]) {
            // 這一塊一定沒有面
            mask.fill(0, k, k + 16);
            k += 16;
            i += 16;
            ia += 16 * su;
            continue;
          }
          for (const e = i + 16; i < e; i++, ia += su) {
            const A = codes[ia];
            const B = codes[ia + sa];
            // 面歸非 0 的那一格：A 在網格塊裡（t ≥ 1）才畫朝 + 的面；B 在網格塊裡（t ≤ n-1）才畫朝 − 的面
            const m = A && !B && t >= 1 ? A : !A && B && t < n ? -B : 0;
            mask[k++] = m;
            if (m) found = true;
          }
        }
      }
      if (!found) continue;
      k = 0;
      for (let j = 0; j < n; j++)
        for (let i = 0; i < n; ) {
          const c = mask[k];
          if (!c) {
            i++;
            k++;
            continue;
          }
          let w = 1;
          while (i + w < n && mask[k + w] === c) w++;
          let h = 1;
          grow: for (; j + h < n; h++) for (let q = 0; q < w; q++) if (mask[k + q + h * n] !== c) break grow;
          qw.quad(a, u, v, t, i, j, w, h, a * 2 + (c > 0 ? 0 : 1), c > 0 ? c : -c);
          for (let l = 0; l < h; l++) mask.fill(0, k + l * n, k + l * n + w);
          i += w;
          k += w;
        }
    }
  }
  const quads = qw.n;
  const verts = quads * 4;
  const indices = verts > 65535 ? new Uint32Array(quads * 6) : new Uint16Array(quads * 6);
  for (let q = 0; q < quads; q++) {
    const b = q * 4;
    // 朝 + 的面逆時針：0 1 2 0 2 3；朝 − 的面反過來
    const neg = qw.att[q * 16 + 1] & 1;
    const o = q * 6;
    if (!neg) {
      indices[o] = b;
      indices[o + 1] = b + 1;
      indices[o + 2] = b + 2;
      indices[o + 3] = b;
      indices[o + 4] = b + 2;
      indices[o + 5] = b + 3;
    } else {
      indices[o] = b;
      indices[o + 1] = b + 2;
      indices[o + 2] = b + 1;
      indices[o + 3] = b;
      indices[o + 4] = b + 3;
      indices[o + 5] = b + 2;
    }
  }
  return { key, origin, quads, positions: qw.pos.slice(0, quads * 12), attrs: qw.att.slice(0, quads * 16), indices };
}

/** 一個網格塊的網格佔多少位元組。 */
export const meshBytes = (m: ChunkMesh) => m.positions.byteLength + m.attrs.byteLength + m.indices.byteLength;
