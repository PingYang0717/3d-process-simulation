// 同步拾取（只給滾輪、旋轉中心、雙擊、遮擋判斷用；選結構走擁有者）（原本在 View3D 的「拾取」段落與場景段落的滾輪）。
import { Raycaster, Vector2, Vector3 } from 'three';
import type { BBox } from '../model';
import type { ChunkLayers } from './chunkLayers';
import type { Stage } from './scene';

export class Picker {
  private readonly ray = new Raycaster();
  private readonly probe = new Raycaster();

  constructor(
    private readonly stage: Stage,
    private readonly chunks: ChunkLayers,
    private readonly host: HTMLElement,
    private readonly getBBox: () => BBox | null,
  ) {
    stage.occluded = this.occluded;
    host.addEventListener('wheel', this.onWheel, { passive: false });
  }

  rayMain = (r: Raycaster) => {
    const { layers } = this.chunks;
    const objs = [...layers.main.parts.values(), ...layers.preview.parts.values()].filter((m) => m.visible);
    return r.intersectObjects(objs, false);
  };
  private rayAtClient = (x: number, y: number) => {
    const rc = this.host.getBoundingClientRect();
    this.ray.setFromCamera(new Vector2(((x - rc.left) / rc.width) * 2 - 1, -((y - rc.top) / rc.height) * 2 + 1), this.stage.camera);
    return this.ray;
  };
  hitWorld = (x: number, y: number) => this.rayMain(this.rayAtClient(x, y))[0]?.point ?? null;

  private occluded = (pos: Vector3, target: Vector3, radius: number) => {
    const dir = target.clone().sub(pos);
    const dist = dir.length();
    this.probe.set(pos, dir.normalize());
    const h = this.rayMain(this.probe)[0];
    return !!h && h.distance < dist - radius;
  };
  private depthPoint = (pos: Vector3, h: Vector3) => {
    const v = this.stage.camera.getWorldDirection(new Vector3());
    return pos.clone().addScaledVector(v, Math.max(1e-3, h.clone().sub(pos).dot(v)));
  };
  private minDist = () => {
    const b = this.getBBox();
    return b ? Math.max(1, 0.3 * Math.hypot(b.x1 - b.x0 + 1, b.y1 - b.y0 + 1, b.z1 - b.z0 + 1)) : this.stage.sizeOf() * 0.08;
  };
  private onWheel = (e: WheelEvent) => {
    const { camera, controls } = this.stage;
    e.preventDefault();
    this.stage.stopAnim();
    const s = Math.exp(-e.deltaY * 0.0015);
    const pos = camera.position;
    const maxD = controls.maxDistance;
    const minD = Math.min(this.minDist(), maxD);
    const h = this.hitWorld(e.clientX, e.clientY);
    if (h) {
      const v = camera.getWorldDirection(new Vector3());
      const d0 = h.clone().sub(pos).dot(v);
      if (d0 > 1e-3) {
        let f = 1 - 1 / s;
        f = Math.min(f, 1 - minD / d0);
        f = Math.max(f, 1 - maxD / d0);
        if (f > 0 || s < 1) {
          pos.addScaledVector(h.clone().sub(pos), f);
          controls.target.copy(this.depthPoint(pos, h));
        }
        controls.update();
        this.stage.scheduleRecenter();
        return;
      }
    }
    const off = pos.clone().sub(controls.target);
    const d = Math.max(minD, Math.min(maxD, off.length() / s));
    pos.copy(controls.target).addScaledVector(off.normalize(), d);
    controls.update();
    this.stage.scheduleRecenter();
  };
  /** 按下的位置當旋轉中心。 */
  pivotAt = (clientX: number, clientY: number) => {
    const h = this.hitWorld(clientX, clientY);
    if (!h) return;
    this.stage.stopAnim();
    this.stage.controls.target.copy(this.depthPoint(this.stage.camera.position, h));
    this.stage.controls.update();
  };

  dispose() {
    this.host.removeEventListener('wheel', this.onWheel);
  }
}
