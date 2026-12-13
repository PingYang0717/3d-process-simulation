// 單位線展開（只給對照腳本用）：outlineChunk 的 lines 拆回單位線。
import type { Vec3 } from '../../src/core/types';

/** 把 lines 拆回單位線，鍵＝「軸:起點」（世界座標）。 */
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
