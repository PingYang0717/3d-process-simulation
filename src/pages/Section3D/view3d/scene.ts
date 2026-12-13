// 場景、繪圖器、鏡頭、控制器、燈光、自動降畫質、繪製迴圈（原本在 View3D 的「場景」段落）。
// 網格的頂點是核心座標：整組掛在「負的視窗起點」下面，所以前端座標＝世界座標（y 翻轉）。
import {
  Color,
  ColorManagement,
  DirectionalLight,
  Group,
  HemisphereLight,
  LineSegments,
  LinearSRGBColorSpace,
  MOUSE,
  Mesh,
  PerspectiveCamera,
  Scene,
  Vector3,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { BBox, Dims } from '../model';
import { type Kick, reducedMotion } from './common';
import type { ViewPreset } from './types';

/**
 * 光照（plan v12 §5.1）：畫面上的顏色＝調色盤 × 光照係數 k；k 最高 0.62＋0.30 ≤ 1.0。
 * three 的 Lambert BRDF 除以 π，所以強度乘 π。
 */
ColorManagement.enabled = false;
export const LIGHT = { sky: 0.62, ground: 0.5, key: 0.3 } as const;

/**
 * 畫質（plan v24 W8）：靜止時 pixelRatio 1.5（裝置 dpr 較小就用 dpr）、互動中 1.0。
 * 自動降級：連續 5 幀超過 33 ms → 1.5 → 1.25 → 1 → 關抗鋸齒（換 renderer 太重，改成關掉後處理：這裡只把 pixelRatio 降到 0.75）；
 * 停下來 1 秒後回到上一個設定的上限。
 */
export const PIXEL_RATIO = { standard: 1.5, interact: 1 } as const;
const DEGRADE = [1.5, 1.25, 1, 0.75];
const SLOW_FRAME_MS = 33;
const SLOW_FRAMES = 5;
const RESTORE_MS = 1000;
export const idlePixelRatio = (dpr = window.devicePixelRatio || 1) => Math.min(PIXEL_RATIO.standard, dpr);

interface CamAnim {
  p0: Vector3;
  p1: Vector3;
  t0: Vector3;
  t1: Vector3;
  start: number;
  ms: number;
}

/** 場景需要從外面讀的東西。 */
export interface StageIO {
  host: HTMLElement;
  getVol: () => Dims;
  getBBox: () => BBox | null;
  /** 重畫計數：tick 在大於 0 時畫一幀並減 1。 */
  dirty: { current: number };
  kick: Kick;
}

export class Stage {
  readonly renderer: WebGLRenderer;
  readonly scene = new Scene();
  readonly camera = new PerspectiveCamera(40, 1, 0.5, 1000);
  readonly controls: OrbitControls;
  /** 前端座標的根（y 翻轉）；core 在它底下、位置＝負的視窗起點。 */
  readonly voxel = new Group();
  readonly core = new Group();
  /** 每一幀的外掛：before＝畫之前（箭頭縮放）、after＝畫之後（標籤位置、方位標）。 */
  frame = { before: () => {}, after: () => {} };
  /** 鏡頭到目標之間有沒有被主圖層擋住（拾取那一塊接上來）。 */
  occluded: (pos: Vector3, target: Vector3, radius: number) => boolean = () => false;

  private readonly io: StageIO;
  private level = 0;
  private prTop = idlePixelRatio();
  private prMax: number;
  private low = false;
  private slow = 0;
  private lastFrame = 0;
  private restoreTimer: ReturnType<typeof setTimeout> | null = null;
  private anim: CamAnim | null = null;
  private recenterTimer: ReturnType<typeof setTimeout> | null = null;
  private raf = 0;
  private orbiting = false;
  private readonly ro: ResizeObserver;
  private readonly ISO = new Vector3(0.55, 0.38, 0.74).normalize();
  private readonly kickEvents = ['pointermove', 'pointerdown', 'pointerup', 'wheel', 'keydown', 'dblclick'] as const;

  constructor(io: StageIO) {
    this.io = io;
    const { host } = io;
    const renderer = new WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer = renderer;
    if (import.meta.env.DEV) (window as unknown as { __renderer?: WebGLRenderer }).__renderer = renderer;
    // 畫質：靜止上限 prMax（自動降級會往下調）、互動中 1.0
    this.prMax = Math.min(this.prTop, DEGRADE[0]);
    renderer.setPixelRatio(this.prMax);
    renderer.localClippingEnabled = true;
    renderer.outputColorSpace = LinearSRGBColorSpace;
    host.appendChild(renderer.domElement);
    const scene = this.scene;
    scene.background = new Color('#f5f6f8');
    const camera = this.camera;
    camera.up.set(0, 1, 0);
    const controls = new OrbitControls(camera, renderer.domElement);
    this.controls = controls;
    controls.enableDamping = true;
    controls.dampingFactor = 0.12;
    controls.screenSpacePanning = true;
    controls.mouseButtons = { LEFT: MOUSE.ROTATE, MIDDLE: MOUSE.ROTATE, RIGHT: MOUSE.PAN };
    // 滾輪自己接（plan v10 §4.1）
    controls.enableZoom = false;
    controls.minPolarAngle = 0.02;
    controls.maxPolarAngle = Math.PI - 0.02;
    this.fitClip();
    if (import.meta.env.DEV) (window as unknown as { __controls?: OrbitControls }).__controls = controls;
    controls.addEventListener('end', this.scheduleRecenter);
    scene.add(new HemisphereLight(new Color(LIGHT.sky, LIGHT.sky, LIGHT.sky), new Color(LIGHT.ground, LIGHT.ground, LIGHT.ground), Math.PI));
    const key = new DirectionalLight(0xffffff, LIGHT.key * Math.PI);
    key.position.set(1, 2, 1.5);
    scene.add(key);

    // ---- 前端座標的根：y 翻轉；core＝負的視窗起點 ----
    this.voxel.scale.set(1, -1, 1);
    scene.add(this.voxel);
    this.voxel.add(this.core);

    this.kickEvents.forEach((ev) => host.addEventListener(ev, this.onEvent, { capture: true, passive: true }));
    this.ro = new ResizeObserver(() => {
      const w = host.clientWidth;
      const h = host.clientHeight;
      if (!w || !h) return;
      io.kick();
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    });
    this.ro.observe(host);
    controls.addEventListener('start', this.onOrbitStart);
    controls.addEventListener('change', this.onOrbitChange);
    controls.addEventListener('end', this.onOrbitEnd);
  }

  /** 開始繪製迴圈（等其他塊都掛好再呼叫）。 */
  start() {
    this.tick();
  }

  // ---- 畫質 ----
  private applyPr = () => {
    const pr = this.low ? Math.min(PIXEL_RATIO.interact, this.prMax) : this.prMax;
    if (this.renderer.getPixelRatio() === pr) return;
    this.renderer.setPixelRatio(pr);
    this.io.kick();
  };
  lowRes = (on: boolean) => {
    this.low = on;
    this.applyPr();
  };
  // 自動降級（plan v24 W8）：連續 5 幀 > 33 ms 降一級；停下來 1 秒回到最高
  private frameTime = (now: number) => {
    const dt = this.lastFrame ? now - this.lastFrame : 0;
    this.lastFrame = now;
    if (dt > SLOW_FRAME_MS && dt < 500) this.slow++;
    else this.slow = 0;
    if (this.slow >= SLOW_FRAMES && this.level < DEGRADE.length - 1) {
      this.level++;
      this.slow = 0;
      this.prMax = Math.min(this.prTop, DEGRADE[this.level]);
      this.applyPr();
      if (import.meta.env.DEV) (window as unknown as { __quality?: number }).__quality = this.prMax;
    }
    if (this.restoreTimer) clearTimeout(this.restoreTimer);
    this.restoreTimer = setTimeout(() => {
      this.lastFrame = 0;
      if (!this.level) return;
      this.level = 0;
      this.prMax = Math.min(this.prTop, DEGRADE[0]);
      this.applyPr();
    }, RESTORE_MS);
  };

  // ---- 鏡頭 ----
  sizeOf = () => {
    const v = this.io.getVol();
    return Math.max(v.X, v.Y, v.Z);
  };
  /** 視窗大小變了：近遠平面、距離上下限跟著。 */
  fitClip = () => {
    const { camera, controls } = this;
    const s = this.sizeOf();
    camera.near = Math.max(0.5, s * 0.002);
    camera.far = s * 40;
    camera.updateProjectionMatrix();
    controls.minDistance = s * 0.08;
    controls.maxDistance = s * 8;
  };
  centerOf = () => {
    const v = this.io.getVol();
    return new Vector3(v.X / 2, v.Y / 2, v.Z / 2);
  };
  private placeFor = (dir: Vector3, target: Vector3, radius: number) => {
    const vf = (this.camera.fov * Math.PI) / 180;
    const hf = 2 * Math.atan(Math.tan(vf / 2) * this.camera.aspect);
    const d = (radius / Math.sin(Math.min(vf, hf) / 2)) * 1.08;
    return target.clone().addScaledVector(dir, d);
  };
  /** 停掉鏡頭動畫（滾輪、改旋轉中心時）。 */
  stopAnim = () => {
    this.anim = null;
  };
  moveTo = (pos: Vector3, target: Vector3, instant = false) => {
    const { camera, controls } = this;
    if (instant || reducedMotion()) {
      this.anim = null;
      camera.position.copy(pos);
      controls.target.copy(target);
      controls.update();
      return;
    }
    this.anim = { p0: camera.position.clone(), p1: pos, t0: controls.target.clone(), t1: target, start: performance.now(), ms: 300 };
  };
  // 全貌只看模型本身（視窗外圍的 24 格空氣不算）
  fullRadius = () => {
    const PAD = 24;
    const v = this.io.getVol();
    return 0.5 * Math.hypot(Math.max(8, v.X - 2 * PAD), Math.max(8, v.Y - 2 * PAD), Math.max(8, v.Z - 2 * PAD));
  };
  setView = (preset: ViewPreset, box?: BBox, instant = false) => {
    const { camera, controls } = this;
    const b = box ?? this.io.getBBox();
    const v = this.io.getVol();
    const target = this.centerOf();
    let radius = this.fullRadius();
    if (preset === 'fit' && b) {
      target.set((b.x0 + b.x1 + 1) / 2, v.Y - (b.y0 + b.y1 + 1) / 2, (b.z0 + b.z1 + 1) / 2);
      radius = Math.max(4, 0.5 * Math.hypot(b.x1 - b.x0 + 1, b.y1 - b.y0 + 1, b.z1 - b.z0 + 1));
    }
    const cur = camera.position.clone().sub(controls.target).normalize();
    let dir = preset === 'front' ? new Vector3(0, 0, 1) : preset === 'top' ? new Vector3(0, 1, 0.035).normalize() : preset === 'side' ? new Vector3(-1, 0, 0) : preset === 'fit' ? cur : this.ISO;
    let pos = this.placeFor(dir, target, radius);
    if (preset === 'fit' && this.occluded(pos, target, radius)) {
      dir = this.ISO;
      pos = this.placeFor(dir, target, radius);
    }
    this.moveTo(pos, target, instant);
  };
  lookAtPoint = (p: Vector3) => {
    const { camera, controls } = this;
    const dist = camera.position.distanceTo(controls.target);
    const v = camera.getWorldDirection(new Vector3());
    this.moveTo(p.clone().addScaledVector(v, -dist), p.clone());
  };
  home = (instant: boolean) => {
    this.fitClip();
    this.setView('home', undefined, instant);
  };
  private recenter = () => {
    const { camera, controls } = this;
    this.recenterTimer = null;
    if (this.anim) return;
    const v = this.io.getVol();
    const t = controls.target;
    const m = 0.25;
    const out = (x: number, n: number) => x < -n * m || x > n * (1 + m);
    const far = camera.position.distanceTo(this.centerOf()) > this.fullRadius() * 3;
    let anyIn = false;
    const p = new Vector3();
    for (const x of [0, v.X]) for (const y of [0, v.Y]) for (const z of [0, v.Z]) {
      p.set(x, y, z).project(camera);
      if (p.z < 1 && Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1) anyIn = true;
    }
    if (out(t.x, v.X) || out(t.y, v.Y) || out(t.z, v.Z) || far || !anyIn) this.moveTo(camera.position.clone(), this.centerOf());
  };
  scheduleRecenter = () => {
    if (this.recenterTimer) clearTimeout(this.recenterTimer);
    this.recenterTimer = setTimeout(this.recenter, 250);
  };

  // ---- 事件與繪製迴圈 ----
  private onEvent = () => this.io.kick();
  private onOrbitStart = () => {
    this.orbiting = true;
  };
  private onOrbitChange = () => {
    if (this.orbiting) this.lowRes(true);
    this.io.kick();
  };
  private onOrbitEnd = () => {
    this.orbiting = false;
    this.lowRes(false);
  };
  private tick = () => {
    const { camera, controls, io } = this;
    const anim = this.anim;
    if (anim) {
      const k = Math.min(1, (performance.now() - anim.start) / anim.ms);
      const e = 1 - (1 - k) * (1 - k) * (1 - k);
      camera.position.lerpVectors(anim.p0, anim.p1, e);
      controls.target.lerpVectors(anim.t0, anim.t1, e);
      if (k >= 1) this.anim = null;
      io.kick();
    }
    if (controls.update()) io.kick();
    if (io.dirty.current <= 0) {
      this.raf = requestAnimationFrame(this.tick);
      return;
    }
    io.dirty.current--;
    this.frameTime(performance.now());
    this.frame.before();
    this.renderer.render(this.scene, camera);
    this.frame.after();
    this.raf = requestAnimationFrame(this.tick);
  };

  dispose() {
    const { controls, io } = this;
    cancelAnimationFrame(this.raf);
    controls.removeEventListener('start', this.onOrbitStart);
    controls.removeEventListener('change', this.onOrbitChange);
    controls.removeEventListener('end', this.onOrbitEnd);
    this.kickEvents.forEach((ev) => io.host.removeEventListener(ev, this.onEvent, { capture: true }));
    if (this.restoreTimer) clearTimeout(this.restoreTimer);
    this.ro.disconnect();
    controls.removeEventListener('end', this.scheduleRecenter);
    if (this.recenterTimer) clearTimeout(this.recenterTimer);
    controls.dispose();
  }
  /** 場景裡的幾何一併釋放，再關掉繪圖器（其他塊的材質要先自己釋放）。 */
  disposeRenderer() {
    this.scene.traverse((o) => {
      if (o instanceof Mesh || o instanceof LineSegments) o.geometry.dispose();
    });
    this.renderer.dispose();
    this.io.host.removeChild(this.renderer.domElement);
  }
}
