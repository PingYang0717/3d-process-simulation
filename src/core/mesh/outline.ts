// 選取描邊（plan v27 §5.5）：由顯示碼直接算外框線，不受網格塊邊界影響。
// 規則只看格子：圍著一條單位格線的 4 格裡，被選到且看得到（顯示碼非 0）的格數為 1、3，或 2 而且對角，就畫；0、4、相鄰 2 格不畫。
// 每條線只歸「圍著它的 4 格中，固定順序第一個非 0 的格子」所在的網格塊，所以不重複、不漏；同軸連續的單位線合成一條。
import type { Vec3 } from '../types';

/**
 * codes＝網格塊外擴 1 格的顯示碼（(n+2)³，格式同 greedyChunk）。回傳 Int16Array，每條線 6 個數
 * ［x0, y0, z0, x1, y1, z1］，相對於網格塊原點（0..n）；線的兩端只差一個軸。
 */
export function outlineChunk(codes: Uint16Array, n: number): Int16Array {
  const P = n + 2;
  const stride = [1, P, P * P];
  let out = new Int16Array(192);
  let len = 0;
  const push = (a: number, pa0: number, pa1: number, pu: number, pv: number, u: number, v: number) => {
    if (len + 6 > out.length) {
      const o = new Int16Array(out.length * 2);
      o.set(out);
      out = o;
    }
    // 位置＝格子索引 − 1（區域索引 1 是網格塊的第 0 格）
    out[len + a] = pa0 - 1;
    out[len + 3 + a] = pa1 - 1;
    out[len + u] = pu - 1;
    out[len + 3 + u] = pu - 1;
    out[len + v] = pv - 1;
    out[len + 3 + v] = pv - 1;
    len += 6;
  };
  // 先壓成 0／1，內圈只做 4 次讀取與加總
  const occ = new Uint8Array(codes.length);
  for (let i = 0; i < codes.length; i++) occ[i] = codes[i] ? 1 : 0;
  for (let a = 0; a < 3; a++) {
    const u = (a + 1) % 3;
    const v = (a + 2) % 3;
    const sa = stride[a];
    const su = stride[u];
    const sv = stride[v];
    // 格線在 u、v 兩軸的格線位置 pu、pv（1..n+1）；圍著它的 4 格是 (pu-1|pu, pv-1|pv)，順序 00、10、01、11
    for (let pv = 1; pv <= n + 1; pv++)
      for (let pu = 1; pu <= n + 1; pu++) {
        let i = (pu - 1) * su + (pv - 1) * sv + sa;
        let run = 0; // 目前連續線的起點（0＝沒有）
        for (let ca = 1; ca <= n; ca++, i += sa) {
          const c0 = occ[i];
          const c3 = occ[i + su + sv];
          const cnt = c0 + occ[i + su] + occ[i + sv] + c3;
          let draw = false;
          if (cnt === 1 || cnt === 3 || (cnt === 2 && c0 === c3)) {
            // 第一個非 0 的格子：u、v 兩軸的索引 pu-1 或 pu；a 軸一定在 1..n
            const du = c0 ? pu - 1 : occ[i + su] ? pu : occ[i + sv] ? pu - 1 : pu;
            const dv = c0 || occ[i + su] ? pv - 1 : pv;
            draw = du >= 1 && du <= n && dv >= 1 && dv <= n;
          }
          if (draw) {
            if (!run) run = ca;
          } else if (run) {
            push(a, run, ca, pu, pv, u, v);
            run = 0;
          }
        }
        if (run) push(a, run, n + 1, pu, pv, u, v);
      }
  }
  return out.slice(0, len);
}

/** 對照用：把 lines 拆回單位線，鍵＝「軸:起點」（世界座標）。 */
export function unitLines(lines: Int16Array, origin: Vec3, into: Set<string>, dup?: { n: number }) {
  for (let i = 0; i < lines.length; i += 6) {
    const a = lines[i] !== lines[i + 3] ? 0 : lines[i + 1] !== lines[i + 4] ? 1 : 2;
    for (let t = lines[i + a]; t < lines[i + 3 + a]; t++) {
      const p = [lines[i] + origin[0], lines[i + 1] + origin[1], lines[i + 2] + origin[2]];
      p[a] = t + origin[a];
      const k = `${a}:${p.join(',')}`;
      if (into.has(k) && dup) dup.n++;
      into.add(k);
    }
  }
}
