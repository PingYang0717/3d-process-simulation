// 3D（plan v24 W6、W7；v26 起沒有切面）：網格、拾取都在擁有者 Worker 裡；這裡只把收到的網格塊掛上場景、把滑鼠換成請求。
// 網格的頂點是核心座標：整組掛在「負的視窗起點」下面，所以前端座標＝世界座標（y 翻轉）。
import { useEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import {
  Box3,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  ColorManagement,
  DataTexture,
  DirectionalLight,
  DoubleSide,
  EdgesGeometry,
  Group,
  HemisphereLight,
  LineBasicMaterial,
  LineDashedMaterial,
  LineSegments,
  LinearSRGBColorSpace,
  MOUSE,
  Mesh,
  Plane,
  MeshBasicMaterial,
  MeshLambertMaterial,
  NearestFilter,
  PerspectiveCamera,
  RGBAFormat,
  Raycaster,
  Scene,
  Sphere,
  Sprite,
  SpriteMaterial,
  Vector2,
  Vector3,
  WebGLRenderer,
  ArrowHelper,
} from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { ClientState, MeshesEvent, VoxelClient } from '../../core/client';
import type { ChunkMesh } from '../../core/mesh/greedy';
import { type Axis, type BBox, type Comp, type Dims, type Material, type Vec3, hexToRgb } from './model';
import { type SelectMode, selectModeOf } from './editor';
import type { Op } from './editor';
import { faceName } from './stepWords';
import { type FaceHandle, type Handle3D, HANDLE_PX, faceDragWords, faceHandles, faceSteps, facesCamera, pickHandle } from './handles3d';
import { progressWords, useProgress } from '../../ui/useProgress';
import { type LiveValue, useLive } from '../../ui/liveValue';

/** 選取層沿法線外推的量：固定值，相機再遠也不會和主網格共面閃爍。 */
/** 選取的藍色（原本放在切面的 drawSlice.ts）。 */
const SEL_RGB: Vec3 = [22, 119, 255];
const INFLATE = 0.03;
/** 改到的外框、拖拉預覽共用的顏色。 */
const BRUSH_COLOR = 0xfa541c;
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
/** 按下後要先拖過這麼多像素才算拖拉，否則一律當點選。 */
const DRAG_DEAD_ZONE = 8;
/** 同一個位置再點一次（時間、距離內）＝沿射線選下一個結構。 */
const RECLICK_MS = 1500;
const RECLICK_PX = 6;
/**
 * 光照（plan v12 §5.1）：畫面上的顏色＝調色盤 × 光照係數 k；k 最高 0.62＋0.30 ≤ 1.0。
 * three 的 Lambert BRDF 除以 π，所以強度乘 π。
 */
ColorManagement.enabled = false;
export const LIGHT = { sky: 0.62, ground: 0.5, key: 0.3 } as const;
const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export type ViewPreset = 'front' | 'top' | 'side' | 'iso' | 'home' | 'fit';
export type ViewMode = 'now' | 'orig';

export interface View3DHandle {
  setView: (preset: ViewPreset) => void;
  /** 選取框閃兩下：剛套用了一步。 */
  flash: () => void;
  /** 對準這一格（有動畫，距離不變）。 */
  lookAt: (p: Vec3) => void;
  focusBox: (b: BBox) => void;
  /** 套用一步：在改到的外框畫橘色虛線，1.5 秒淡出。 */
  stepBox: (b: BBox) => void;
}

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

/** 法線編號 0..5 的方向（和 core/mesh/greedy 的 NORMALS 一致）。 */
const NORMAL_GLSL = 'const vec3 NRM[6] = vec3[6](vec3(1.,0.,0.), vec3(-1.,0.,0.), vec3(0.,1.,0.), vec3(0.,-1.,0.), vec3(0.,0.,1.), vec3(0.,0.,-1.));';

interface Shared {
  palette: { value: DataTexture };
}
/**
 * 網格塊的材質：頂點只有位置（Int16）與 [材質, 法線編號, 旗標, 0]（Uint8）；法線查表、顏色查 256×1 的調色盤貼圖。
 * solid＝1 用材質色；0 用 tint（選取層的半透明藍）。inflate＝沿法線外推（選取層）。
 */
function chunkMaterial(shared: Shared, o: { inflate?: number; solid: { value: number }; tint?: Vec3 }) {
  const m = new MeshLambertMaterial({ side: DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  const tint = o.tint ?? [1, 1, 1];
  m.onBeforeCompile = (shader) => {
    shader.uniforms.palTex = shared.palette;
    shader.uniforms.solid = o.solid;
    shader.uniforms.tint = { value: new Vector3(...tint) };
    shader.uniforms.inflate = { value: o.inflate ?? 0 };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nattribute vec4 attrs;\nvarying float vMat;\nuniform float inflate;\n${NORMAL_GLSL}`)
      .replace('#include <beginnormal_vertex>', 'vec3 objectNormal = NRM[int(attrs.y + 0.5)];')
      .replace('#include <begin_vertex>', 'vec3 transformed = vec3(position) + objectNormal * inflate;\nvMat = attrs.x;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vMat;\nuniform sampler2D palTex;\nuniform float solid;\nuniform vec3 tint;')
      .replace('#include <color_fragment>', '#include <color_fragment>\nvec3 pc = texture2D(palTex, vec2((floor(vMat + 0.5) + 0.5) / 256.0, 0.5)).rgb;\ndiffuseColor.rgb = mix(tint, pc, solid);');
  };
  m.customProgramCacheKey = () => `chunk${o.inflate ? 'i' : ''}`;
  return m;
}

/** 調色盤貼圖（256×1，RGBA）。 */
function paletteTexture(materials: Material[], tex?: DataTexture) {
  const data = tex ? (tex.image.data as unknown as Uint8Array) : new Uint8Array(256 * 4);
  data.fill(0);
  for (let i = 0; i < 256; i++) {
    data[i * 4] = 255;
    data[i * 4 + 2] = 255;
    data[i * 4 + 3] = 255;
  }
  for (const m of materials) {
    const [r, g, b] = hexToRgb(m.color);
    data.set([r, g, b, 255], m.id * 4);
  }
  const t = tex ?? new DataTexture(data, 256, 1, RGBAFormat);
  t.magFilter = t.minFilter = NearestFilter;
  t.needsUpdate = true;
  return t;
}

const toGeometry = (m: ChunkMesh, n: number) => {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(m.positions, 3));
  g.setAttribute('attrs', new BufferAttribute(m.attrs, 4));
  g.setIndex(new BufferAttribute(m.indices, 1));
  // 包圍球直接用網格塊的大小（不必掃頂點）
  g.boundingSphere = new Sphere(new Vector3(n / 2, n / 2, n / 2), (n * Math.sqrt(3)) / 2 + 1);
  return g;
};
const boxEdges = (b: BBox) => new EdgesGeometry(new BoxGeometry(b.x1 - b.x0 + 1, b.y1 - b.y0 + 1, b.z1 - b.z0 + 1));
const axisOf = (d: Vec3) => (d[0] ? 0 : d[1] ? 1 : 2);
const AXIS_RGB: Record<Axis, string> = { x: '#e5484d', y: '#30a46c', z: '#3e63dd' };
/** 描邊的 quad 數上限：超過就不描。 */
const EDGE_QUADS_MAX = 60000;

/**
 * 拖拉中的示意（plan v26 W1）：主執行緒自己畫，不送任何請求。kind／dir／n 同 Op（推拉的 n 有正負、平移的 n 為正）；
 * exact＝擁有者這一格的精確結果已經在預覽圖層上（示意收起來，改顯示預覽圖層）。
 */
export interface Ghost {
  kind: 'push' | 'translate';
  dir: Vec3;
  n: number;
  exact: boolean;
  /** 精確結果已經算好，但範圍太大沒有送網格（示意留著）。 */
  big?: boolean;
}
/** 示意網格的總數上限（外推每一格一份）。 */
const GHOST_MAX = 256;

type LayerId = MeshesEvent['layer'];
interface Layer {
  group: Group;
  parts: Map<number, Mesh<BufferGeometry, MeshLambertMaterial>>;
  material: MeshLambertMaterial;
  final: boolean;
}

interface Ctx {
  renderer: WebGLRenderer;
  scene: Scene;
  camera: PerspectiveCamera;
  controls: OrbitControls;
  /** 前端座標的根（y 翻轉）；core 在它底下、位置＝負的視窗起點。 */
  voxel: Group;
  core: Group;
  layers: Record<LayerId, Layer>;
  edges: { group: Group; parts: Map<number, LineSegments>; material: LineBasicMaterial };
  selBox: LineSegments<BufferGeometry, LineBasicMaterial>;
  hoverBox: LineSegments<BufferGeometry, LineBasicMaterial>;
  mainSolid: { value: number };
  selSolid: { value: number };
  shared: Shared;
  /** 示意（plan v26 W1）：共用選取圖層的幾何，移除時不 dispose。 */
  ghost: { group: Group; material: MeshLambertMaterial; clip: Plane; hidePreview: boolean };
  applyShadow: () => void;
}

interface CamAnim {
  p0: Vector3;
  p1: Vector3;
  t0: Vector3;
  t1: Vector3;
  start: number;
  ms: number;
}

/**
 * 3D：擁有者送來的網格塊（main、selection、preview 三層）；選取畫材質原色＋藍色輪廓線、其他結構半透明（plan v17 §5.2）。
 * 有選取時，最後選的結構六面各一支橘色箭頭：順著拖＝外推（或往那邊平移）、反方向＝內縮；其他地方拖＝轉視角。
 */
export function View3D({
  client,
  state,
  model,
  materials,
  comps,
  sel,
  selBBox,
  mode,
  tool = null,
  dimOthers = false,
  handleBox,
  handles,
  words,
  faceOp,
  onContext,
  onCommit,
  onPreview,
  ghost,
  onPick,
  onHover,
  floatRef,
  handle,
  busy,
}: {
  client: VoxelClient;
  state: ClientState;
  /** 換了模型（新的載入）：鏡頭回全貌。 */
  model: unknown;
  materials: Material[];
  comps: Map<string, Comp>;
  sel: Set<string>;
  selBBox: BBox | null;
  mode: ViewMode;
  /** handles＝有箭頭（按在箭頭上拖＝改）；null＝3D 上怎麼拖都只轉視角。 */
  tool?: 'handles' | null;
  /** 其他結構半透明、選取實色。 */
  dimOthers?: boolean;
  handleBox?: BBox | null;
  /** 六個箭頭的位置（擁有者算的，貼在結構表面上）。沒給＝外框每一面中央。 */
  handles?: FaceHandle[] | null;
  words: { drag: (dir: Vec3, v: number) => string; hover: (dir: Vec3, grow: string, shrink: string) => string };
  faceOp?: (dir: Vec3, n: number) => Op | null;
  /** 放開箭頭：這一步（預覽留著等正式結果）。 */
  onCommit?: (op: Op) => void;
  /** 拖拉中每改一格要一次預覽；null＝收掉。 */
  onPreview: (op: Op | null) => void;
  /** 拖拉中的示意（plan v26 W1）。 */
  ghost: LiveValue<Ghost | null>;
  onPick: (key: string | null, cell: Vec3 | null, mode: SelectMode) => void;
  onContext?: (key: string, x: number, y: number) => void;
  onHover: (text: string | null) => void;
  floatRef: RefObject<HTMLDivElement>;
  handle: MutableRefObject<View3DHandle | null>;
  busy: boolean;
}) {
  const vol: Dims = state.size;
  const volRef = useRef(vol);
  volRef.current = vol;
  const hostRef = useRef<HTMLDivElement>(null);
  const gizmoRef = useRef<SVGSVGElement>(null);
  const ctxRef = useRef<Ctx | null>(null);
  const downHandler = useRef<((e: PointerEvent) => void) | null>(null);
  const bboxRef = useRef(selBBox);
  bboxRef.current = selBBox;
  const toolRef = useRef(tool);
  toolRef.current = tool;
  const handlesRef = useRef<{ h: Handle3D; obj: ArrowHelper }[]>([]);
  const handleGroupRef = useRef<Group | null>(null);
  const hoverHandle = useRef<Handle3D | null>(null);
  const hdRef = useRef<{ h: Handle3D; sx: number; sy: number; vx: number; vy: number; ppv: number; max: number; v: number; armed: boolean } | null>(null);
  const hdRaf = useRef(0);
  const hdSent = useRef<number | null>(null);
  const lowResRef = useRef<(on: boolean) => void>(() => {});
  const cancelHdRaf = () => {
    if (hdRaf.current) cancelAnimationFrame(hdRaf.current);
    hdRaf.current = 0;
  };
  useEffect(() => () => cancelAnimationFrame(hdRaf.current), []);
  const handleTick = useRef<() => void>(() => {});
  const camRef = useRef<{ pivotAt: (x: number, y: number) => void; lookAtPoint: (p: Vector3) => void; home: (instant: boolean) => void } | null>(null);
  const downRef = useRef<{ x: number; y: number; button: number } | null>(null);
  const bgTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastClick = useRef<{ x: number; y: number; at: number; along: string[]; i: number } | null>(null);
  const [dragTip, setDragTip] = useState<{ text: string; x: number; y: number } | null>(null);
  const [hoverTag, setHoverTag] = useState<{ text: string; x: number; y: number } | null>(null);
  const [meshing, setMeshing] = useState(false);
  const dirty = useRef(3);
  const kick = () => {
    dirty.current = Math.max(dirty.current, 2);
  };
  useEffect(kick, [state, materials, sel, selBBox, mode, busy, meshing, comps]);
  const meshingRef = useRef(false);
  meshingRef.current = meshing;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  // ---- 場景：掛載時建一次（換模型、視窗變大都不重建） ----
  useEffect(() => {
    const host = hostRef.current!;
    const renderer = new WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    if (import.meta.env.DEV) (window as unknown as { __renderer?: WebGLRenderer }).__renderer = renderer;
    // 畫質：靜止上限 prMax（自動降級會往下調）、互動中 1.0
    const prTop = idlePixelRatio();
    let level = 0;
    let prMax = Math.min(prTop, DEGRADE[0]);
    let low = false;
    const applyPr = () => {
      const pr = low ? Math.min(PIXEL_RATIO.interact, prMax) : prMax;
      if (renderer.getPixelRatio() === pr) return;
      renderer.setPixelRatio(pr);
      kick();
    };
    renderer.setPixelRatio(prMax);
    const lowRes = (on: boolean) => {
      low = on;
      applyPr();
    };
    lowResRef.current = lowRes;
    // 自動降級（plan v24 W8）：連續 5 幀 > 33 ms 降一級；停下來 1 秒回到最高
    let slow = 0;
    let lastFrame = 0;
    let restoreTimer: ReturnType<typeof setTimeout> | null = null;
    const frameTime = (now: number) => {
      const dt = lastFrame ? now - lastFrame : 0;
      lastFrame = now;
      if (dt > SLOW_FRAME_MS && dt < 500) slow++;
      else slow = 0;
      if (slow >= SLOW_FRAMES && level < DEGRADE.length - 1) {
        level++;
        slow = 0;
        prMax = Math.min(prTop, DEGRADE[level]);
        applyPr();
        if (import.meta.env.DEV) (window as unknown as { __quality?: number }).__quality = prMax;
      }
      if (restoreTimer) clearTimeout(restoreTimer);
      restoreTimer = setTimeout(() => {
        lastFrame = 0;
        if (!level) return;
        level = 0;
        prMax = Math.min(prTop, DEGRADE[0]);
        applyPr();
      }, RESTORE_MS);
    };
    renderer.localClippingEnabled = true;
    renderer.outputColorSpace = LinearSRGBColorSpace;
    host.appendChild(renderer.domElement);
    const scene = new Scene();
    scene.background = new Color('#f5f6f8');
    const sizeOf = () => Math.max(volRef.current.X, volRef.current.Y, volRef.current.Z);
    const camera = new PerspectiveCamera(40, 1, 0.5, 1000);
    camera.up.set(0, 1, 0);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.12;
    controls.screenSpacePanning = true;
    controls.mouseButtons = { LEFT: MOUSE.ROTATE, MIDDLE: MOUSE.ROTATE, RIGHT: MOUSE.PAN };
    // 滾輪自己接（plan v10 §4.1）
    controls.enableZoom = false;
    controls.minPolarAngle = 0.02;
    controls.maxPolarAngle = Math.PI - 0.02;
    /** 視窗大小變了：近遠平面、距離上下限跟著。 */
    const fitClip = () => {
      const s = sizeOf();
      camera.near = Math.max(0.5, s * 0.002);
      camera.far = s * 40;
      camera.updateProjectionMatrix();
      controls.minDistance = s * 0.08;
      controls.maxDistance = s * 8;
    };
    fitClip();
    if (import.meta.env.DEV) (window as unknown as { __controls?: OrbitControls }).__controls = controls;
    const centerOf = () => new Vector3(volRef.current.X / 2, volRef.current.Y / 2, volRef.current.Z / 2);
    const ISO = new Vector3(0.55, 0.38, 0.74).normalize();
    let anim: CamAnim | null = null;
    const placeFor = (dir: Vector3, target: Vector3, radius: number) => {
      const vf = (camera.fov * Math.PI) / 180;
      const hf = 2 * Math.atan(Math.tan(vf / 2) * camera.aspect);
      const d = (radius / Math.sin(Math.min(vf, hf) / 2)) * 1.08;
      return target.clone().addScaledVector(dir, d);
    };
    const moveTo = (pos: Vector3, target: Vector3, instant = false) => {
      if (instant || reducedMotion()) {
        anim = null;
        camera.position.copy(pos);
        controls.target.copy(target);
        controls.update();
        return;
      }
      anim = { p0: camera.position.clone(), p1: pos, t0: controls.target.clone(), t1: target, start: performance.now(), ms: 300 };
    };
    // 全貌只看模型本身（視窗外圍的 24 格空氣不算）
    const PAD = 24;
    const fullRadius = () => {
      const v = volRef.current;
      return 0.5 * Math.hypot(Math.max(8, v.X - 2 * PAD), Math.max(8, v.Y - 2 * PAD), Math.max(8, v.Z - 2 * PAD));
    };
    const probe = new Raycaster();
    const occluded = (pos: Vector3, target: Vector3, radius: number) => {
      const dir = target.clone().sub(pos);
      const dist = dir.length();
      probe.set(pos, dir.normalize());
      const h = rayMain(probe)[0];
      return !!h && h.distance < dist - radius;
    };
    const setView = (preset: ViewPreset, box?: BBox, instant = false) => {
      const b = box ?? bboxRef.current;
      const v = volRef.current;
      const target = centerOf();
      let radius = fullRadius();
      if (preset === 'fit' && b) {
        target.set((b.x0 + b.x1 + 1) / 2, v.Y - (b.y0 + b.y1 + 1) / 2, (b.z0 + b.z1 + 1) / 2);
        radius = Math.max(4, 0.5 * Math.hypot(b.x1 - b.x0 + 1, b.y1 - b.y0 + 1, b.z1 - b.z0 + 1));
      }
      const cur = camera.position.clone().sub(controls.target).normalize();
      let dir = preset === 'front' ? new Vector3(0, 0, 1) : preset === 'top' ? new Vector3(0, 1, 0.035).normalize() : preset === 'side' ? new Vector3(-1, 0, 0) : preset === 'fit' ? cur : ISO;
      let pos = placeFor(dir, target, radius);
      if (preset === 'fit' && occluded(pos, target, radius)) {
        dir = ISO;
        pos = placeFor(dir, target, radius);
      }
      moveTo(pos, target, instant);
    };
    const depthPoint = (pos: Vector3, h: Vector3) => {
      const v = camera.getWorldDirection(new Vector3());
      return pos.clone().addScaledVector(v, Math.max(1e-3, h.clone().sub(pos).dot(v)));
    };
    const minDist = () => {
      const b = bboxRef.current;
      return b ? Math.max(1, 0.3 * Math.hypot(b.x1 - b.x0 + 1, b.y1 - b.y0 + 1, b.z1 - b.z0 + 1)) : sizeOf() * 0.08;
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      anim = null;
      const s = Math.exp(-e.deltaY * 0.0015);
      const pos = camera.position;
      const maxD = controls.maxDistance;
      const minD = Math.min(minDist(), maxD);
      const h = hitWorld(e.clientX, e.clientY);
      if (h) {
        const v = camera.getWorldDirection(new Vector3());
        const d0 = h.clone().sub(pos).dot(v);
        if (d0 > 1e-3) {
          let f = 1 - 1 / s;
          f = Math.min(f, 1 - minD / d0);
          f = Math.max(f, 1 - maxD / d0);
          if (f > 0 || s < 1) {
            pos.addScaledVector(h.clone().sub(pos), f);
            controls.target.copy(depthPoint(pos, h));
          }
          controls.update();
          scheduleRecenter();
          return;
        }
      }
      const off = pos.clone().sub(controls.target);
      const d = Math.max(minD, Math.min(maxD, off.length() / s));
      pos.copy(controls.target).addScaledVector(off.normalize(), d);
      controls.update();
      scheduleRecenter();
    };
    const pivotAt = (clientX: number, clientY: number) => {
      const h = hitWorld(clientX, clientY);
      if (!h) return;
      anim = null;
      controls.target.copy(depthPoint(camera.position, h));
      controls.update();
    };
    const lookAtPoint = (p: Vector3) => {
      const dist = camera.position.distanceTo(controls.target);
      const v = camera.getWorldDirection(new Vector3());
      moveTo(p.clone().addScaledVector(v, -dist), p.clone());
    };
    let recenterTimer: ReturnType<typeof setTimeout> | null = null;
    const recenter = () => {
      recenterTimer = null;
      if (anim) return;
      const v = volRef.current;
      const t = controls.target;
      const m = 0.25;
      const out = (x: number, n: number) => x < -n * m || x > n * (1 + m);
      const far = camera.position.distanceTo(centerOf()) > fullRadius() * 3;
      let anyIn = false;
      const p = new Vector3();
      for (const x of [0, v.X]) for (const y of [0, v.Y]) for (const z of [0, v.Z]) {
        p.set(x, y, z).project(camera);
        if (p.z < 1 && Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1) anyIn = true;
      }
      if (out(t.x, v.X) || out(t.y, v.Y) || out(t.z, v.Z) || far || !anyIn) moveTo(camera.position.clone(), centerOf());
    };
    const scheduleRecenter = () => {
      if (recenterTimer) clearTimeout(recenterTimer);
      recenterTimer = setTimeout(recenter, 250);
    };
    controls.addEventListener('end', scheduleRecenter);
    scene.add(new HemisphereLight(new Color(LIGHT.sky, LIGHT.sky, LIGHT.sky), new Color(LIGHT.ground, LIGHT.ground, LIGHT.ground), Math.PI));
    const key = new DirectionalLight(0xffffff, LIGHT.key * Math.PI);
    key.position.set(1, 2, 1.5);
    scene.add(key);

    // ---- 前端座標的根：y 翻轉；core＝負的視窗起點 ----
    const voxel = new Group();
    voxel.scale.set(1, -1, 1);
    scene.add(voxel);
    const core = new Group();
    voxel.add(core);
    const shared: Shared = { palette: { value: paletteTexture([]) } };
    const mainSolid = { value: 1 };
    const selSolid = { value: 0 };
    const tint = SEL_RGB.map((v) => v / 255) as Vec3;
    const mkLayer = (material: MeshLambertMaterial, order: number): Layer => {
      const group = new Group();
      group.renderOrder = order;
      core.add(group);
      return { group, parts: new Map(), material, final: true };
    };
    const layers: Ctx['layers'] = {
      main: mkLayer(chunkMaterial(shared, { solid: mainSolid }), 0),
      selection: mkLayer(chunkMaterial(shared, { solid: selSolid, tint, inflate: INFLATE }), 2),
      preview: mkLayer(chunkMaterial(shared, { solid: mainSolid }), 1),
    };
    const sm = layers.selection.material;
    sm.transparent = true;
    sm.opacity = 0.22;
    sm.depthWrite = false;
    const edges: Ctx['edges'] = { group: new Group(), parts: new Map(), material: new LineBasicMaterial({ color: 0x1677ff, transparent: true, opacity: 0.85 }) };
    core.add(edges.group);
    // 外框、十字：前端座標（掛在 voxel 下面，不必再翻 y）
    const selBox = new LineSegments(new BufferGeometry(), new LineBasicMaterial({ color: 0x1677ff }));
    selBox.visible = false;
    voxel.add(selBox);
    const hoverBox = new LineSegments(new BufferGeometry(), new LineBasicMaterial({ color: 0x595959, transparent: true, opacity: 0.8 }));
    hoverBox.visible = false;
    voxel.add(hoverBox);
    const stepLine = new LineSegments(new BufferGeometry(), new LineDashedMaterial({ color: BRUSH_COLOR, dashSize: 2, gapSize: 1.5, transparent: true, opacity: 1, depthTest: false }));
    stepLine.visible = false;
    stepLine.renderOrder = 6;
    voxel.add(stepLine);
    let stepTimer: ReturnType<typeof setInterval> | null = null;
    const stepBox = (b: BBox) => {
      if (stepTimer) clearInterval(stepTimer);
      stepLine.geometry.dispose();
      stepLine.geometry = boxEdges(b);
      stepLine.computeLineDistances();
      stepLine.position.set((b.x0 + b.x1 + 1) / 2, (b.y0 + b.y1 + 1) / 2, (b.z0 + b.z1 + 1) / 2);
      stepLine.visible = true;
      const m = stepLine.material;
      m.opacity = 1;
      const t0 = performance.now();
      const fade = reducedMotion() ? 0 : 500;
      stepTimer = setInterval(() => {
        const t = performance.now() - t0;
        m.opacity = t < 1500 - fade ? 1 : Math.max(0, (1500 - t) / Math.max(1, fade));
        if (t >= 1500) {
          stepLine.visible = false;
          if (stepTimer) clearInterval(stepTimer);
          stepTimer = null;
        }
        kick();
      }, 50);
      kick();
    };
    const handleGroup = new Group();
    scene.add(handleGroup);
    handleGroupRef.current = handleGroup;
    // 示意：選取圖層的著色方式、半透明、不寫深度
    const ghostGroup = new Group();
    ghostGroup.renderOrder = 3;
    ghostGroup.visible = false;
    core.add(ghostGroup);
    const ghostMat = chunkMaterial(shared, { solid: { value: 1 }, tint, inflate: INFLATE });
    ghostMat.transparent = true;
    ghostMat.opacity = 0.45;
    ghostMat.depthWrite = false;
    const ghost: Ctx['ghost'] = { group: ghostGroup, material: ghostMat, clip: new Plane(), hidePreview: false };
    const noParts = new Map<number, unknown>();
    /** 預覽層有的網格塊：主層、選取層同一塊藏起來（示意顯示中＝當作沒有預覽）。 */
    const applyShadow = () => {
      const pv = ghost.hidePreview ? noParts : layers.preview.parts;
      layers.preview.group.visible = !ghost.hidePreview;
      for (const l of [layers.main, layers.selection]) for (const [k, m] of l.parts) m.visible = !pv.has(k);
      for (const [k, e] of edges.parts) e.visible = !pv.has(k);
    };
    const c: Ctx = { renderer, scene, camera, controls, voxel, core, layers, edges, selBox, hoverBox, mainSolid, selSolid, shared, ghost, applyShadow };
    ctxRef.current = c;
    const n = () => client.state?.chunkSize ?? 32;
    const dropEdge = (k: number) => {
      const e = edges.parts.get(k);
      if (!e) return;
      edges.group.remove(e);
      e.geometry.dispose();
      edges.parts.delete(k);
    };
    let selQuads = 0;
    const onMeshes = (e: MeshesEvent) => {
      const L = layers[e.layer];
      const drop = (k: number) => {
        const m = L.parts.get(k);
        if (!m) return;
        L.group.remove(m);
        m.geometry.dispose();
        L.parts.delete(k);
        if (e.layer === 'selection') {
          selQuads -= (m.userData.quads as number) ?? 0;
          dropEdge(k);
        }
      };
      for (const k of e.removed) drop(k);
      for (const ch of e.chunks) {
        drop(ch.key);
        if (!ch.quads) continue;
        const m = new Mesh(toGeometry(ch, n()), L.material);
        m.position.set(ch.origin[0], ch.origin[1], ch.origin[2]);
        m.renderOrder = L.group.renderOrder;
        m.userData.quads = ch.quads;
        m.userData.key = ch.key;
        m.matrixAutoUpdate = false;
        m.updateMatrix();
        L.group.add(m);
        L.parts.set(ch.key, m);
        if (e.layer === 'selection') {
          selQuads += ch.quads;
          if (selQuads <= EDGE_QUADS_MAX && ch.lines?.length) {
            // 外框線由幫手依格子算好（mesh/outline.ts），一條線 2 個頂點
            const lg = new BufferGeometry();
            lg.setAttribute('position', new BufferAttribute(ch.lines, 3));
            lg.boundingSphere = m.geometry.boundingSphere;
            const ln = new LineSegments(lg, edges.material);
            ln.position.copy(m.position);
            ln.renderOrder = 5;
            edges.group.add(ln);
            edges.parts.set(ch.key, ln);
          }
        }
      }
      if (e.layer === 'selection' && selQuads > EDGE_QUADS_MAX) for (const k of [...edges.parts.keys()]) dropEdge(k);
      L.final = e.final;
      if (e.layer === 'main') setMeshing(!e.final);
      if (import.meta.env.DEV && e.layer === 'main' && e.final) (window as unknown as { __meshAt?: { t: number } }).__meshAt = { t: performance.now() };
      applyShadow();
      kick();
    };
    const offMeshes = client.on('meshes', onMeshes);

    // ---- 拾取（同步，只給滾輪、旋轉中心、雙擊、遮擋判斷用；選結構走擁有者） ----
    const ray = new Raycaster();
    const rayMain = (r: Raycaster) => {
      const objs = [...layers.main.parts.values(), ...layers.preview.parts.values()].filter((m) => m.visible);
      return r.intersectObjects(objs, false);
    };
    const rayAtClient = (x: number, y: number) => {
      const rc = host.getBoundingClientRect();
      ray.setFromCamera(new Vector2(((x - rc.left) / rc.width) * 2 - 1, -((y - rc.top) / rc.height) * 2 + 1), camera);
      return ray;
    };
    const hitWorld = (x: number, y: number) => rayMain(rayAtClient(x, y))[0]?.point ?? null;
    hitRef.current = hitWorld;

    const onEvent = () => kick();
    const kickEvents = ['pointermove', 'pointerdown', 'pointerup', 'wheel', 'keydown', 'dblclick'] as const;
    kickEvents.forEach((ev) => host.addEventListener(ev, onEvent, { capture: true, passive: true }));
    const onDown = (e: PointerEvent) => downHandler.current?.(e);
    host.addEventListener('pointerdown', onDown, { capture: true });
    let flashTimer: ReturnType<typeof setTimeout>[] = [];
    const flash = () => {
      flashTimer.forEach(clearTimeout);
      flashTimer = [];
      const m = selBox.material;
      const on = () => (m.color.setHex(BRUSH_COLOR), kick());
      const off = () => (m.color.setHex(0x1677ff), kick());
      if (reducedMotion()) return;
      [0, 300, 600].forEach((t) => {
        flashTimer.push(setTimeout(on, t));
        flashTimer.push(setTimeout(off, t + 150));
      });
    };
    handle.current = {
      setView: (p) => setView(p),
      flash,
      lookAt: (p) => lookAtPoint(new Vector3(p[0] + 0.5, volRef.current.Y - p[1] - 0.5, p[2] + 0.5)),
      focusBox: (b) => setView('fit', b),
      stepBox,
    };
    camRef.current = {
      pivotAt,
      lookAtPoint,
      home: (instant) => {
        fitClip();
        setView('home', undefined, instant);
      },
    };
    host.addEventListener('wheel', onWheel, { passive: false });
    const ro = new ResizeObserver(() => {
      const w = host.clientWidth;
      const h = host.clientHeight;
      if (!w || !h) return;
      kick();
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    });
    ro.observe(host);
    const tagW = { current: 0 };
    const tagEl = floatRef.current;
    const tagRo = tagEl
      ? new ResizeObserver((entries) => {
          for (const e of entries) {
            const w = e.borderBoxSize?.[0]?.inlineSize ?? (e.target as HTMLElement).offsetWidth;
            if (w) tagW.current = w;
          }
          kick();
        })
      : null;
    if (tagEl) tagRo!.observe(tagEl);

    const p = new Vector3();
    const q = camera.quaternion.clone();
    const axes: [Axis, Vector3][] = [
      ['x', new Vector3(1, 0, 0)],
      ['y', new Vector3(0, -1, 0)],
      ['z', new Vector3(0, 0, 1)],
    ];
    let raf = 0;
    let orbiting = false;
    const onOrbitStart = () => {
      orbiting = true;
    };
    const onOrbitChange = () => {
      if (orbiting) lowRes(true);
      kick();
    };
    const onOrbitEnd = () => {
      orbiting = false;
      lowRes(false);
    };
    controls.addEventListener('start', onOrbitStart);
    controls.addEventListener('change', onOrbitChange);
    controls.addEventListener('end', onOrbitEnd);
    const tick = () => {
      if (anim) {
        const k = Math.min(1, (performance.now() - anim.start) / anim.ms);
        const e = 1 - (1 - k) * (1 - k) * (1 - k);
        camera.position.lerpVectors(anim.p0, anim.p1, e);
        controls.target.lerpVectors(anim.t0, anim.t1, e);
        if (k >= 1) anim = null;
        kick();
      }
      if (controls.update()) kick();
      if (dirty.current <= 0) {
        raf = requestAnimationFrame(tick);
        return;
      }
      dirty.current--;
      frameTime(performance.now());
      handleTick.current();
      renderer.render(scene, camera);
      const tag = floatRef.current;
      const b = bboxRef.current;
      if (tag) {
        if (!b) tag.style.display = 'none';
        else {
          const w = host.clientWidth;
          const h = host.clientHeight;
          const Y = volRef.current.Y;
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
          const tw = tagW.current || 300;
          tag.style.display = '';
          tag.style.left = `${Math.max(8, Math.min(w - tw - 8, cx - tw / 2))}px`;
          tag.style.top = `${Math.max(8, Math.min(h - 48, top - 44))}px`;
        }
      }
      const gz = gizmoRef.current;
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
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => {
      cancelAnimationFrame(raf);
      offMeshes();
      controls.removeEventListener('start', onOrbitStart);
      controls.removeEventListener('change', onOrbitChange);
      controls.removeEventListener('end', onOrbitEnd);
      kickEvents.forEach((ev) => host.removeEventListener(ev, onEvent, { capture: true }));
      flashTimer.forEach(clearTimeout);
      if (stepTimer) clearInterval(stepTimer);
      if (restoreTimer) clearTimeout(restoreTimer);
      ro.disconnect();
      tagRo?.disconnect();
      host.removeEventListener('pointerdown', onDown, { capture: true });
      host.removeEventListener('wheel', onWheel);
      controls.removeEventListener('end', scheduleRecenter);
      if (recenterTimer) clearTimeout(recenterTimer);
      camRef.current = null;
      controls.dispose();
      scene.traverse((o) => {
        if (o instanceof Mesh || o instanceof LineSegments) o.geometry.dispose();
      });
      for (const l of Object.values(layers)) l.material.dispose();
      edges.material.dispose();
      ghostMat.dispose();
      shared.palette.value.dispose();
      renderer.dispose();
      host.removeChild(renderer.domElement);
      ctxRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 場景只在換 client 時建立與銷毀，其餘由 ref 與各自的 effect 更新
  }, [client]);
  const hitRef = useRef<(x: number, y: number) => Vector3 | null>(() => null);

  // ---- 視窗：y 翻轉的位置、負的起點；起點移動時鏡頭跟著平移（畫面不跳） ----
  const prevView = useRef<{ Y: number } | null>(null);
  useEffect(() => {
    const c = ctxRef.current;
    if (!c) return;
    const Y = state.size.Y;
    c.voxel.position.y = Y;
    c.core.position.set(-state.origin[0], -state.origin[1], -state.origin[2]);
    const prev = prevView.current;
    const [sx, sy, sz] = state.shift;
    if (prev && (sx || sy || sz || prev.Y !== Y)) {
      const d = new Vector3(sx, Y - prev.Y - sy, sz);
      c.camera.position.add(d);
      c.controls.target.add(d);
      c.controls.update();
    }
    prevView.current = { Y };
    kick();
  }, [state]);
  // 換模型：鏡頭回全貌
  useEffect(() => {
    camRef.current?.home(true);
  }, [model]);

  // ---- 調色盤 ----
  useEffect(() => {
    const c = ctxRef.current;
    if (!c) return;
    paletteTexture(materials, c.shared.palette.value);
    kick();
  }, [materials]);

  // ---- 有選取：其他結構淡到 0.15、選取層畫材質原色；沒有：選取層半透明藍 ----
  useEffect(() => {
    const c = ctxRef.current;
    if (!c) return;
    const dim = dimOthers && mode !== 'orig';
    const mm = c.layers.main.material;
    mm.transparent = dim;
    mm.opacity = dim ? 0.15 : 1;
    mm.depthWrite = !dim;
    mm.needsUpdate = true;
    const sm = c.layers.selection.material;
    c.selSolid.value = dim ? 1 : 0;
    sm.transparent = !dim;
    sm.opacity = dim ? 1 : 0.22;
    sm.depthWrite = dim;
    sm.needsUpdate = true;
    c.layers.selection.group.visible = mode !== 'orig';
    c.edges.group.visible = mode !== 'orig';
    kick();
  }, [dimOthers, mode]);

  // ---- 拖拉中的示意（plan v26 W1）：平移＝選取網格移 n 格；外推＝1..n 格各一份；內縮＝裁切平面把選取圖層切掉 |n| 格 ----
  const g = useLive(ghost);
  useEffect(() => {
    const c = ctxRef.current;
    if (!c) return;
    const G = c.ghost;
    for (const m of [...G.group.children]) G.group.remove(m);
    const sm = c.layers.selection.material;
    const em = c.edges.material;
    const setClip = (on: boolean) => {
      const want = on ? [G.clip] : [];
      if ((sm.clippingPlanes?.length ?? 0) === want.length && (em.clippingPlanes?.length ?? 0) === want.length) return;
      sm.clippingPlanes = want;
      em.clippingPlanes = want;
      sm.needsUpdate = true;
      em.needsUpdate = true;
    };
    const show = !!g && !g.exact && g.n !== 0;
    G.hidePreview = show;
    G.group.visible = show;
    if (!show || !g) {
      setClip(false);
    } else if (g.kind === 'push' && g.n < 0) {
      // 內縮：切口那一面往內 |n| 格以外的部分不畫（外框是前端座標，掛在 voxel 下；裁切平面要世界座標）
      const b = bboxRef.current;
      const a = axisOf(g.dir);
      const sgn = g.dir[a] > 0 ? 1 : -1;
      const k = -g.n;
      if (b) {
        const lo = [b.x0, b.y0, b.z0][a];
        const hi = [b.x1, b.y1, b.z1][a] + 1;
        const nrm = new Vector3();
        nrm.setComponent(a, -sgn);
        G.clip.set(nrm, sgn > 0 ? hi - k : -(lo + k));
        c.voxel.updateMatrixWorld();
        G.clip.applyMatrix4(c.voxel.matrixWorld);
        setClip(true);
      }
    } else {
      setClip(false);
      const parts = [...c.layers.selection.parts.values()];
      let ks: number[];
      if (g.kind === 'translate') ks = [g.n];
      else {
        const per = Math.max(1, Math.floor(GHOST_MAX / Math.max(1, parts.length)));
        if (g.n <= per) ks = Array.from({ length: g.n }, (_, i) => i + 1);
        else ks = [...new Set(Array.from({ length: per }, (_, i) => Math.round(((i + 1) * g.n) / per)))];
      }
      for (const k of ks)
        for (const p of parts) {
          const m = new Mesh(p.geometry, G.material);
          m.position.set(p.position.x + g.dir[0] * k, p.position.y + g.dir[1] * k, p.position.z + g.dir[2] * k);
          m.renderOrder = 3;
          m.matrixAutoUpdate = false;
          m.updateMatrix();
          G.group.add(m);
        }
    }
    c.applyShadow();
    kick();
    if (import.meta.env.DEV) {
      // 對照用：示意與選取圖層的外框（世界座標）；平移 n 格的示意要和提交後的選取重合
      const box = (o: Group) => {
        const b = new Box3().setFromObject(o);
        return b.isEmpty() ? null : { min: b.min.toArray(), max: b.max.toArray() };
      };
      (window as unknown as { __ghost?: unknown }).__ghost = () => ({ ghost: G.group.visible ? box(G.group) : null, n: G.group.children.length, sel: box(c.layers.selection.group), clip: sm.clippingPlanes?.length ?? 0, previewHidden: !c.layers.preview.group.visible });
    }
  }, [g]);

  // ---- 選取外框 ----
  useEffect(() => {
    const c = ctxRef.current;
    if (!c) return;
    if (!selBBox || mode === 'orig') {
      c.selBox.visible = false;
      return;
    }
    const b = selBBox;
    c.selBox.geometry.dispose();
    c.selBox.geometry = boxEdges(b);
    c.selBox.position.set((b.x0 + b.x1 + 1) / 2, (b.y0 + b.y1 + 1) / 2, (b.z0 + b.z1 + 1) / 2);
    c.selBox.visible = true;
  }, [selBBox, mode]);

  // ---- 把手：六支箭頭（每個方向一支）建一次重用，之後只改位置與方向（不再每次換新材質，three 不必重算 program 參數） ----
  const arrowPool = useRef(new Map<string, ArrowHelper>());
  useEffect(() => {
    const g = handleGroupRef.current;
    if (!g) return;
    const pool = arrowPool.current;
    for (const a of pool.values()) {
      a.visible = false;
      (a.userData.label as Sprite).visible = false;
    }
    handlesRef.current = [];
    hoverHandle.current = null;
    kick();
    const hb = handleBox ?? selBBox;
    if (tool !== 'handles' || !hb || mode === 'orig') return;
    const Y = vol.Y;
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
      handlesRef.current.push({ h: f, obj: a });
    }
  }, [tool, selBBox, handleBox, handles, mode, vol.Y]);
  useEffect(
    () => () => {
      for (const a of arrowPool.current.values()) {
        const label = a.userData.label as Sprite;
        label.material.map?.dispose();
        label.material.dispose();
        a.dispose();
      }
      arrowPool.current.clear();
    },
    [],
  );
  handleTick.current = () => {
    const c = ctxRef.current;
    const host = hostRef.current;
    if (!c || !host || !handlesRef.current.length) return;
    const cam = c.camera;
    const k = (2 * Math.tan((cam.fov * Math.PI) / 360)) / Math.max(1, host.clientHeight);
    const active = hdRef.current?.h ?? hoverHandle.current;
    for (const { h, obj } of handlesRef.current) {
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
  const handleAt = (clientX: number, clientY: number) => {
    const c = ctxRef.current;
    const host = hostRef.current;
    if (!c || !host || toolRef.current !== 'handles' || !handlesRef.current.length) return null;
    const r = host.getBoundingClientRect();
    const v = new Vector3();
    return pickHandle(
      handlesRef.current.map(({ h, obj }) => {
        if (!obj.visible) return { h, screen: null };
        v.copy(obj.position).addScaledVector(new Vector3(h.dir[0], -h.dir[1], h.dir[2]), obj.cone.position.y * 0.75);
        v.project(c.camera);
        return { h, screen: v.z > 1 ? null : ([((v.x + 1) / 2) * r.width + r.left, ((1 - v.y) / 2) * r.height + r.top] as [number, number]) };
      }),
      clientX,
      clientY,
    );
  };
  if (import.meta.env.DEV)
    (window as unknown as { __handles?: () => unknown[] }).__handles = () => {
      const c = ctxRef.current;
      const host = hostRef.current;
      if (!c || !host) return [];
      const r = host.getBoundingClientRect();
      return handlesRef.current.map(({ h, obj }) => {
        const v = obj.position.clone().addScaledVector(new Vector3(h.dir[0], -h.dir[1], h.dir[2]), obj.cone.position.y * 0.75);
        v.project(c.camera);
        return { ...h, visible: obj.visible, x: ((v.x + 1) / 2) * r.width + r.left, y: ((1 - v.y) / 2) * r.height + r.top };
      });
    };
  const faceTag = (h: Handle3D) => {
    const { vx, vy, pxPerVoxel } = screenVectors(h.pos, h.dir);
    const w = faceDragWords(vx, vy, pxPerVoxel);
    return words.hover(h.dir, w.grow, w.shrink);
  };
  const handleTip = (h: Handle3D, v: number) => (v ? `${words.drag(h.dir, v)} · 放開完成，Esc 取消` : faceTag(h));
  const handleOpOf = (d: NonNullable<typeof hdRef.current>) => (!d.v ? null : (faceOp?.(d.h.dir, d.v) ?? null));

  /** 螢幕上一點的射線（前端座標：y 向下）。 */
  const frontRay = (clientX: number, clientY: number): { origin: Vec3; dir: Vec3 } | null => {
    const c = ctxRef.current;
    const host = hostRef.current;
    if (!c || !host) return null;
    const r = host.getBoundingClientRect();
    const rc = new Raycaster();
    rc.setFromCamera(new Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1), c.camera);
    const o = rc.ray.origin;
    const d = rc.ray.direction;
    return { origin: [o.x, volRef.current.Y - o.y, o.z], dir: [d.x, -d.y, d.z] };
  };
  /** 沿射線由近到遠經過的結構（擁有者算；被擋住的也能選）。 */
  const pickAt = async (clientX: number, clientY: number, max = 8) => {
    const r = frontRay(clientX, clientY);
    if (!r) return [];
    try {
      return await client.pick(r, max);
    } catch {
      return [];
    }
  };

  const showHoverBox = (b: BBox | null) => {
    const c = ctxRef.current;
    if (!c) return;
    if (!b) {
      c.hoverBox.visible = false;
      return;
    }
    c.hoverBox.geometry.dispose();
    c.hoverBox.geometry = boxEdges(b);
    c.hoverBox.position.set((b.x0 + b.x1 + 1) / 2, (b.y0 + b.y1 + 1) / 2, (b.z0 + b.z1 + 1) / 2);
    c.hoverBox.visible = true;
  };
  const tipPos = (clientX: number, clientY: number) => {
    const r = hostRef.current!.getBoundingClientRect();
    return { x: Math.min(clientX - r.left + 16, r.width - 160), y: Math.min(clientY - r.top + 18, r.height - 28) };
  };
  const endDrag = () => {
    const c = ctxRef.current;
    if (!c) return;
    c.controls.enabled = true;
    lowResRef.current(false);
    setDragTip(null);
    onPreview(null);
  };

  // 拖拉中按 Esc：丟掉這一次，不清選取
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !hdRef.current) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      cancelHdRaf();
      hdRef.current = null;
      downRef.current = null;
      endDrag();
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 鍵盤處理只在掛載時綁一次，狀態由 ref 讀取
  }, []);

  useEffect(() => {
    if (hostRef.current && busy) hostRef.current.style.cursor = 'progress';
    else if (hostRef.current && hostRef.current.style.cursor === 'progress') hostRef.current.style.cursor = 'default';
  }, [busy]);

  const hoverAt = useRef(0);
  const hoverSeq = useRef(0);
  const rightRef = useRef<{ x: number; y: number } | null>(null);
  const compsRef = useRef(comps);
  compsRef.current = comps;
  const selRef = useRef(sel);
  selRef.current = sel;

  /** 點選：同一處短時間內再點＝沿射線選下一個；點背景延後清選取（雙擊回全貌不該順便清掉）。 */
  const pick = async (e: { clientX: number; clientY: number; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) => {
    const m = selectModeOf(e);
    const along = await pickAt(e.clientX, e.clientY);
    const keys = along.map((a) => a.key);
    const now = performance.now();
    const prev = lastClick.current;
    let i = 0;
    if (along.length > 1 && prev && now - prev.at < RECLICK_MS && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < RECLICK_PX && prev.along.join('|') === keys.join('|')) i = (prev.i + 1) % along.length;
    lastClick.current = { x: e.clientX, y: e.clientY, at: now, along: keys, i };
    if (along.length) {
      onPick(along[i].key, along[i].cell, m);
      return;
    }
    if (m !== 'set') return;
    if (bgTimer.current) clearTimeout(bgTimer.current);
    bgTimer.current = setTimeout(() => {
      bgTimer.current = null;
      onPick(null, null, 'set');
    }, 250);
  };

  /** 1 格法線、1 格切線投影到螢幕的像素位移（前端座標的點）。 */
  const screenVectors = (point: Vec3, n: Vec3) => {
    const c = ctxRef.current!;
    const r = hostRef.current!.getBoundingClientRect();
    const Y = volRef.current.Y;
    const screen = (v: Vec3) => {
      const q = new Vector3(v[0], Y - v[1], v[2]).project(c.camera);
      return [((q.x + 1) / 2) * r.width, ((1 - q.y) / 2) * r.height];
    };
    const a = screen(point);
    const b = screen([point[0] + n[0], point[1] + n[1], point[2] + n[2]]);
    const ax = axisOf(n);
    const tu: Vec3 = ax === 0 ? [0, 1, 0] : [1, 0, 0];
    const t = screen([point[0] + tu[0], point[1] + tu[1], point[2] + tu[2]]);
    return { vx: b[0] - a[0], vy: b[1] - a[1], pxPerVoxel: Math.max(1, Math.hypot(t[0] - a[0], t[1] - a[1])) };
  };
  const clearHover = () => {
    hoverSeq.current++;
    showHoverBox(null);
    setHoverTag(null);
    onHover(null);
  };

  downHandler.current = (e: PointerEvent) => {
    const c = ctxRef.current;
    const host = hostRef.current;
    if (!c || !host) return;
    if ((e.target as Element | null)?.closest?.('.gizmo')) return;
    if (e.button === 2) {
      downRef.current = { x: e.clientX, y: e.clientY, button: 2 };
      return;
    }
    if (e.button !== 0) return;
    downRef.current = { x: e.clientX, y: e.clientY, button: 0 };
    const rotate = () => camRef.current?.pivotAt(e.clientX, e.clientY);
    const t = toolRef.current;
    if (!t || e.altKey || busyRef.current || modeRef.current === 'orig') return rotate();
    const hh = handleAt(e.clientX, e.clientY);
    if (!hh) return rotate();
    const bb = bboxRef.current;
    const ext = bb ? [bb.x1 - bb.x0 + 1, bb.y1 - bb.y0 + 1, bb.z1 - bb.z0 + 1] : [32, 32, 32];
    const sv = screenVectors(hh.pos, hh.dir);
    const ax = axisOf(hh.dir);
    const v = volRef.current;
    const max = Math.min([v.X, v.Y, v.Z][ax], Math.max(32, ext[ax]));
    hdRef.current = { h: hh, sx: e.clientX, sy: e.clientY, vx: sv.vx, vy: sv.vy, ppv: sv.pxPerVoxel, max, v: 0, armed: false };
    hdSent.current = 0;
    c.controls.enabled = false;
    setHoverTag(null);
    setDragTip({ text: handleTip(hh, 0), ...tipPos(e.clientX, e.clientY) });
    host.setPointerCapture(e.pointerId);
    kick();
  };

  return (
    <div
      ref={hostRef}
      className="view3d"
      onPointerMove={(e) => {
        const hd = hdRef.current;
        if (hd) {
          if (!hd.armed) {
            if (Math.hypot(e.clientX - hd.sx, e.clientY - hd.sy) < DRAG_DEAD_ZONE / 2) return;
            hd.armed = true;
            lowResRef.current(true);
          }
          const v = faceSteps(e.clientX - hd.sx, e.clientY - hd.sy, hd.vx, hd.vy, hd.ppv, hd.max);
          if (v !== hd.v) {
            hd.v = v;
            if (!hdRaf.current)
              hdRaf.current = requestAnimationFrame(() => {
                hdRaf.current = 0;
                const cur = hdRef.current;
                if (!cur || cur.v === hdSent.current) return;
                hdSent.current = cur.v;
                onPreview(handleOpOf(cur));
              });
          }
          setDragTip({ text: handleTip(hd.h, hd.v), ...tipPos(e.clientX, e.clientY) });
          return;
        }
        if (downRef.current) return;
        const now = performance.now();
        if (now - hoverAt.current < 80) return;
        hoverAt.current = now;
        const host = hostRef.current!;
        if (modeRef.current === 'orig' || busyRef.current) {
          clearHover();
          return;
        }
        const pos = tipPos(e.clientX, e.clientY);
        if (toolRef.current === 'handles') {
          const hh = handleAt(e.clientX, e.clientY);
          if (hh !== hoverHandle.current) {
            hoverHandle.current = hh;
            kick();
          }
          if (hh) {
            hoverSeq.current++;
            showHoverBox(null);
            host.style.cursor = 'grab';
            setHoverTag({ text: faceTag(hh), ...pos });
            onHover(`${faceName(hh.dir)}面的箭頭：${faceTag(hh)}；拖的時候就看得到結果，放開完成，Esc 取消`);
            return;
          }
        }
        // 滑過的結構：問擁有者（非同步；過期的回答丟掉）
        const seq = ++hoverSeq.current;
        void pickAt(e.clientX, e.clientY, 1).then((hits) => {
          if (seq !== hoverSeq.current || hdRef.current) return;
          const comp = hits[0] ? compsRef.current.get(hits[0].key) : undefined;
          const selected = !!comp && selRef.current.has(comp.key);
          showHoverBox(comp ? comp.bbox : null);
          host.style.cursor = comp && !selected ? 'pointer' : 'default';
          setHoverTag(comp && !selected ? { text: comp.label, ...pos } : null);
          onHover(comp ? (selected ? (toolRef.current ? `${comp.label}：拖箭頭＝改；其他地方拖＝轉視角` : `${comp.label}：拖拉轉視角`) : `點一下選取 ${comp.label}；同一處再點一次＝選它後面的結構；Shift 多選同材質`) : null);
          kick();
        });
      }}
      onPointerUp={(e) => {
        const c = ctxRef.current;
        const down = downRef.current;
        const hd = hdRef.current;
        lowResRef.current(false);
        downRef.current = null;
        hdRef.current = null;
        if (hd && c) {
          cancelHdRaf();
          hdSent.current = null;
          c.controls.enabled = true;
          setDragTip(null);
          kick();
          const op = hd.armed ? handleOpOf(hd) : null;
          if (op) {
            onCommit?.(op);
            return;
          }
          onPreview(null);
          return;
        }
        if (!c || !down) return;
        if (down.button === 2 || e.button !== 0) return;
        if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return;
        void pick(e);
      }}
      onDoubleClick={(e) => {
        if (bgTimer.current) {
          clearTimeout(bgTimer.current);
          bgTimer.current = null;
        }
        const h = hitRef.current(e.clientX, e.clientY);
        if (h) camRef.current?.lookAtPoint(h);
        else handle.current?.setView('home');
      }}
      onPointerLeave={() => {
        if (!hdRef.current) clearHover();
      }}
      onContextMenu={(e) => e.preventDefault()}
      onPointerDownCapture={(e) => {
        rightRef.current = e.button === 2 ? { x: e.clientX, y: e.clientY } : null;
      }}
      onPointerUpCapture={(e) => {
        const r = rightRef.current;
        rightRef.current = null;
        if (!r || e.button !== 2 || !onContext || Math.hypot(e.clientX - r.x, e.clientY - r.y) > 4) return;
        const { clientX: x, clientY: y } = e;
        void pickAt(x, y, 1).then((hits) => {
          if (hits[0]) onContext(hits[0].key, x, y);
        });
      }}
    >
      <svg ref={gizmoRef} className="gizmo" width="72" height="72" viewBox="0 0 72 72" aria-hidden="true" onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
        {(['x', 'y', 'z'] as Axis[]).map((a) => (
          <g key={a} onClick={() => handle.current?.setView(a === 'z' ? 'front' : a === 'y' ? 'top' : 'side')} style={{ cursor: 'pointer' }}>
            <line data-axis-line={a} x1={36} y1={36} x2={36} y2={36} stroke={AXIS_RGB[a]} strokeWidth={2} strokeLinecap="round" />
            <text data-axis-text={a} x={36} y={36} fill={AXIS_RGB[a]} fontSize={10} fontWeight={600} textAnchor="middle">
              {a}
            </text>
          </g>
        ))}
      </svg>
      {dragTip ? (
        <div className="drag-tip" style={{ left: dragTip.x, top: dragTip.y }}>
          {dragTip.text}
          {g && !g.exact && !g.big && g.n !== 0 ? ' · 示意，停一下顯示精確結果' : ''}
        </div>
      ) : hoverTag ? (
        <div className="hover-tag" style={{ left: hoverTag.x, top: hoverTag.y }}>
          {hoverTag.text}
        </div>
      ) : null}
      {(meshing || busy) && <MeshBusy busy={busy} />}
    </div>
  );
}

/** 3D 角落的膠囊：計算中／更新 3D 中。 */
function MeshBusy({ busy }: { busy?: boolean }) {
  const p = progressWords(useProgress());
  const text = busy ? (p?.text ?? '計算中…') : '更新 3D 中…';
  return (
    <div className="mesh-busy" role="status">
      {text}
    </div>
  );
}
