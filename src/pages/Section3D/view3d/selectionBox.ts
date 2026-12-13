// 選取外框、滑過外框、套用一步後的橘色虛線（原本在 View3D 的「場景」「選取外框」段落）。
// 外框、十字：前端座標（掛在 voxel 下面，不必再翻 y）。
import { BufferGeometry, type Group, LineBasicMaterial, LineDashedMaterial, LineSegments } from 'three';
import type { BBox } from '../model';
import { BRUSH_COLOR, type Kick, boxEdges, reducedMotion } from './common';
import type { ViewMode } from './types';

const centerOfBox = (b: BBox): [number, number, number] => [(b.x0 + b.x1 + 1) / 2, (b.y0 + b.y1 + 1) / 2, (b.z0 + b.z1 + 1) / 2];

export class SelectionBox {
  private readonly selBox: LineSegments<BufferGeometry, LineBasicMaterial>;
  private readonly hoverBox: LineSegments<BufferGeometry, LineBasicMaterial>;
  private readonly stepLine: LineSegments<BufferGeometry, LineDashedMaterial>;
  private stepTimer: ReturnType<typeof setInterval> | null = null;
  private flashTimer: ReturnType<typeof setTimeout>[] = [];

  constructor(
    voxel: Group,
    private readonly kick: Kick,
  ) {
    this.selBox = new LineSegments(new BufferGeometry(), new LineBasicMaterial({ color: 0x1677ff }));
    this.selBox.visible = false;
    voxel.add(this.selBox);
    this.hoverBox = new LineSegments(new BufferGeometry(), new LineBasicMaterial({ color: 0x595959, transparent: true, opacity: 0.8 }));
    this.hoverBox.visible = false;
    voxel.add(this.hoverBox);
    this.stepLine = new LineSegments(new BufferGeometry(), new LineDashedMaterial({ color: BRUSH_COLOR, dashSize: 2, gapSize: 1.5, transparent: true, opacity: 1, depthTest: false }));
    this.stepLine.visible = false;
    this.stepLine.renderOrder = 6;
    voxel.add(this.stepLine);
  }

  /** 選取外框：沒有選取或看原始就藏起來。 */
  update(selBBox: BBox | null, mode: ViewMode) {
    const { selBox } = this;
    if (!selBBox || mode === 'orig') {
      selBox.visible = false;
      return;
    }
    const b = selBBox;
    selBox.geometry.dispose();
    selBox.geometry = boxEdges(b);
    selBox.position.set(...centerOfBox(b));
    selBox.visible = true;
  }

  /** 滑過的結構外框；null＝收掉。 */
  showHover(b: BBox | null) {
    const { hoverBox } = this;
    if (!b) {
      hoverBox.visible = false;
      return;
    }
    hoverBox.geometry.dispose();
    hoverBox.geometry = boxEdges(b);
    hoverBox.position.set(...centerOfBox(b));
    hoverBox.visible = true;
  }

  /** 套用一步：在改到的外框畫橘色虛線，1.5 秒淡出。 */
  stepBox = (b: BBox) => {
    const { stepLine, kick } = this;
    if (this.stepTimer) clearInterval(this.stepTimer);
    stepLine.geometry.dispose();
    stepLine.geometry = boxEdges(b);
    stepLine.computeLineDistances();
    stepLine.position.set(...centerOfBox(b));
    stepLine.visible = true;
    const m = stepLine.material;
    m.opacity = 1;
    const t0 = performance.now();
    const fade = reducedMotion() ? 0 : 500;
    this.stepTimer = setInterval(() => {
      const t = performance.now() - t0;
      m.opacity = t < 1500 - fade ? 1 : Math.max(0, (1500 - t) / Math.max(1, fade));
      if (t >= 1500) {
        stepLine.visible = false;
        if (this.stepTimer) clearInterval(this.stepTimer);
        this.stepTimer = null;
      }
      kick();
    }, 50);
    kick();
  };

  /** 選取框閃兩下：剛套用了一步。 */
  flash = () => {
    const { kick } = this;
    this.flashTimer.forEach(clearTimeout);
    this.flashTimer = [];
    const m = this.selBox.material;
    const on = () => (m.color.setHex(BRUSH_COLOR), kick());
    const off = () => (m.color.setHex(0x1677ff), kick());
    if (reducedMotion()) return;
    [0, 300, 600].forEach((t) => {
      this.flashTimer.push(setTimeout(on, t));
      this.flashTimer.push(setTimeout(off, t + 150));
    });
  };

  dispose() {
    this.flashTimer.forEach(clearTimeout);
    if (this.stepTimer) clearInterval(this.stepTimer);
  }
}
