// 把手：六支箭頭（每個方向一支）建一次重用，之後只改位置與方向（不再每次換新材質，three 不必重算 program 參數）。
// 建立、定位、每幀縮放、命中判斷（原本在 View3D 的「把手」段落）。
import { ArrowHelper, CanvasTexture, Group, type LineBasicMaterial, type MeshBasicMaterial, type PerspectiveCamera, type Scene, Sprite, SpriteMaterial, Vector3 } from 'three';
import type { BBox, Vec3 } from '../model';
import { faceName } from '../stepWords';
import { type FaceHandle, type Handle3D, HANDLE_PX, facesCamera, faceHandles, pickHandle } from '../handles3d';
import type { Kick } from './common';
import type { ViewMode } from './types';

const HANDLE_HOT = 0xfaad14;
/** plan v17 §5.2：箭頭一律橘色，旁邊標「上下左右前後」。 */
const HANDLE_ORANGE = 0xfa8c16;
/** 箭頭旁的字（CanvasTexture 的 Sprite，固定螢幕大小）。 */
function labelSprite(text: string) {
  const cv = document.createElement('canvas');
  cv.width = cv.height = 64;
  const g = cv.getContext('2d');
  if (g) {
    g.fillStyle = 'rgba(255,255,255,0.92)';
    g.beginPath();
    g.arc(32, 32, 26, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#d46b08';
    g.font = 'bold 36px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, 32, 34);
  }
  const tex = new CanvasTexture(cv);
  const sp = new Sprite(new SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  sp.renderOrder = 9;
  return sp;
}

export interface ArrowsIO {
  host: HTMLElement;
  kick: Kick;
  /** 正在拖的那一支（沒有拖就 null）。 */
  getDragging: () => Handle3D | null;
  getTool: () => 'handles' | null;
}

export class Arrows {
  private readonly group = new Group();
  private readonly pool = new Map<string, ArrowHelper>();
  private items: { h: Handle3D; obj: ArrowHelper }[] = [];
  /** 滑鼠停在哪一支上。 */
  hover: Handle3D | null = null;

  constructor(
    scene: Scene,
    private readonly camera: PerspectiveCamera,
    private readonly io: ArrowsIO,
  ) {
    scene.add(this.group);
    if (import.meta.env.DEV)
      (window as unknown as { __handles?: () => unknown[] }).__handles = () => {
        const { host } = this.io;
        const r = host.getBoundingClientRect();
        return this.items.map(({ h, obj }) => {
          const v = obj.position.clone().addScaledVector(new Vector3(h.dir[0], -h.dir[1], h.dir[2]), obj.cone.position.y * 0.75);
          v.project(this.camera);
          return { ...h, visible: obj.visible, x: ((v.x + 1) / 2) * r.width + r.left, y: ((1 - v.y) / 2) * r.height + r.top };
        });
      };
  }

  /** 箭頭的位置、方向、顯示與否（只在換了結構、換了工具或換了模式時重算）。 */
  update(tool: 'handles' | null, selBBox: BBox | null, handleBox: BBox | null | undefined, handles: FaceHandle[] | null | undefined, mode: ViewMode, Y: number) {
    const g = this.group;
    const pool = this.pool;
    for (const a of pool.values()) {
      a.visible = false;
      (a.userData.label as Sprite).visible = false;
    }
    this.items = [];
    this.hover = null;
    this.io.kick();
    const hb = handleBox ?? selBBox;
    if (tool !== 'handles' || !hb || mode === 'orig') return;
    for (const f of handles ?? faceHandles(hb)) {
      const name = faceName(f.dir);
      let a = pool.get(name);
      if (!a) {
        a = new ArrowHelper(new Vector3(f.dir[0], -f.dir[1], f.dir[2]), new Vector3(), 1, HANDLE_ORANGE);
        for (const m of [a.line.material, a.cone.material] as (LineBasicMaterial | MeshBasicMaterial)[]) {
          m.depthTest = false;
          m.transparent = true;
        }
        a.renderOrder = a.line.renderOrder = a.cone.renderOrder = 8;
        const label = labelSprite(name);
        a.userData.label = label;
        g.add(label);
        g.add(a);
        pool.set(name, a);
      }
      a.setDirection(new Vector3(f.dir[0], -f.dir[1], f.dir[2]));
      a.position.set(f.pos[0], Y - f.pos[1], f.pos[2]);
      a.visible = true;
      (a.userData.label as Sprite).visible = true;
      this.items.push({ h: f, obj: a });
    }
  }

  /** 每一幀：箭頭固定螢幕大小、被擋在背面的變淡、拖著或滑過的放大變色。 */
  tick = () => {
    const cam = this.camera;
    const host = this.io.host;
    if (!this.items.length) return;
    const k = (2 * Math.tan((cam.fov * Math.PI) / 360)) / Math.max(1, host.clientHeight);
    const active = this.io.getDragging() ?? this.hover;
    for (const { h, obj } of this.items) {
      const wpp = cam.position.distanceTo(obj.position) * k;
      const on = h === active;
      const toEye: Vec3 = [cam.position.x - obj.position.x, -(cam.position.y - obj.position.y), cam.position.z - obj.position.z];
      const front = facesCamera(h.dir, toEye) || on;
      obj.visible = true;
      const len = HANDLE_PX * 2 * wpp * (on ? 1.25 : 1);
      obj.setLength(len, len * 0.5, len * 0.4);
      obj.setColor(on ? HANDLE_HOT : HANDLE_ORANGE);
      for (const m of [obj.line.material, obj.cone.material] as (LineBasicMaterial | MeshBasicMaterial)[]) m.opacity = front ? 1 : 0.35;
      const label = obj.userData.label as Sprite | undefined;
      if (label) {
        label.position.copy(obj.position).addScaledVector(new Vector3(h.dir[0], -h.dir[1], h.dir[2]), len * 1.35);
        label.scale.setScalar(HANDLE_PX * 0.9 * wpp);
        label.material.opacity = front ? 1 : 0.35;
      }
    }
  };

  /** 螢幕上這一點在哪一支箭頭上（沒有箭頭或不是箭頭工具＝null）。 */
  handleAt = (clientX: number, clientY: number) => {
    const host = this.io.host;
    if (this.io.getTool() !== 'handles' || !this.items.length) return null;
    const r = host.getBoundingClientRect();
    const v = new Vector3();
    return pickHandle(
      this.items.map(({ h, obj }) => {
        if (!obj.visible) return { h, screen: null };
        v.copy(obj.position).addScaledVector(new Vector3(h.dir[0], -h.dir[1], h.dir[2]), obj.cone.position.y * 0.75);
        v.project(this.camera);
        return { h, screen: v.z > 1 ? null : ([((v.x + 1) / 2) * r.width + r.left, ((1 - v.y) / 2) * r.height + r.top] as [number, number]) };
      }),
      clientX,
      clientY,
    );
  };

  dispose() {
    for (const a of this.pool.values()) {
      const label = a.userData.label as Sprite;
      label.material.map?.dispose();
      label.material.dispose();
      a.dispose();
    }
    this.pool.clear();
  }
}
