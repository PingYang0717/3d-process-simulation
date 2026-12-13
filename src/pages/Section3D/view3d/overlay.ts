// 每幀貼在 3D 上的兩個 DOM：選取標籤（跟著選取外框頂端）與方位標（原本在繪製迴圈裡）。
import { type PerspectiveCamera, Vector3 } from 'three';
import type { Axis, BBox, Dims } from '../model';
import type { Kick } from './common';

export class Overlay {
  private readonly tagW = { current: 0 };
  private readonly tagRo: ResizeObserver | null;
  private readonly p = new Vector3();
  private readonly q;
  private readonly axes: [Axis, Vector3][] = [
    ['x', new Vector3(1, 0, 0)],
    ['y', new Vector3(0, -1, 0)],
    ['z', new Vector3(0, 0, 1)],
  ];

  constructor(
    private readonly camera: PerspectiveCamera,
    private readonly io: {
      host: HTMLElement;
      floatRef: { readonly current: HTMLDivElement | null };
      gizmoRef: { readonly current: SVGSVGElement | null };
      getBBox: () => BBox | null;
      getVol: () => Dims;
      kick: Kick;
    },
  ) {
    this.q = camera.quaternion.clone();
    const tagEl = io.floatRef.current;
    this.tagRo = tagEl
      ? new ResizeObserver((entries) => {
          for (const e of entries) {
            const w = e.borderBoxSize?.[0]?.inlineSize ?? (e.target as HTMLElement).offsetWidth;
            if (w) this.tagW.current = w;
          }
          io.kick();
        })
      : null;
    if (tagEl) this.tagRo!.observe(tagEl);
  }

  /** 畫完一幀之後呼叫。 */
  update = () => {
    const { camera, p, q, axes, io } = this;
    const tag = io.floatRef.current;
    const b = io.getBBox();
    if (tag) {
      if (!b) tag.style.display = 'none';
      else {
        const w = io.host.clientWidth;
        const h = io.host.clientHeight;
        const Y = io.getVol().Y;
        let top = Infinity;
        let sx = 0;
        for (const x of [b.x0, b.x1 + 1])
          for (const y of [b.y0, b.y1 + 1])
            for (const z of [b.z0, b.z1 + 1]) {
              p.set(x, Y - y, z).project(camera);
              sx += ((p.x + 1) / 2) * w;
              const py = ((1 - p.y) / 2) * h;
              if (py < top) top = py;
            }
        const cx = sx / 8;
        const tw = this.tagW.current || 300;
        tag.style.display = '';
        tag.style.left = `${Math.max(8, Math.min(w - tw - 8, cx - tw / 2))}px`;
        tag.style.top = `${Math.max(8, Math.min(h - 48, top - 44))}px`;
      }
    }
    const gz = io.gizmoRef.current;
    if (gz) {
      q.copy(camera.quaternion).invert();
      const items = axes.map(([a, v]) => ({ a, v: v.clone().applyQuaternion(q) })).sort((m, n) => m.v.z - n.v.z);
      items.forEach(({ a, v }, k) => {
        const line = gz.querySelector<SVGLineElement>(`[data-axis-line="${a}"]`)!;
        const text = gz.querySelector<SVGTextElement>(`[data-axis-text="${a}"]`)!;
        line.setAttribute('x2', (36 + v.x * 24).toFixed(1));
        line.setAttribute('y2', (36 - v.y * 24).toFixed(1));
        line.style.opacity = String(0.55 + 0.45 * ((v.z + 1) / 2));
        text.setAttribute('x', (36 + v.x * 31).toFixed(1));
        text.setAttribute('y', (36 - v.y * 31 + 3.5).toFixed(1));
        line.setAttribute('data-order', String(k));
      });
    }
  };

  dispose() {
    this.tagRo?.disconnect();
  }
}
