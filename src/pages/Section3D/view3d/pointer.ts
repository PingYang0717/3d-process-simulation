// 指標事件：按在箭頭上拖＝改、其他地方拖＝轉視角、點選、滑過提示、右鍵、Esc 取消（原本在 View3D 的事件處理）。
// 是一般的類別，不是 hook：每次 render 把最新的 props 放進 props 欄位；React 狀態用建構時傳入的 setter 更新。
import { Raycaster, Vector2, Vector3 } from 'three';
import type { VoxelClient } from '../../../core/client';
import type { BBox, Comp, Dims, Vec3 } from '../model';
import { type SelectMode, selectModeOf } from '../editor';
import type { Op } from '../editor';
import { faceName } from '../stepWords';
import { type Handle3D, faceDragWords, faceSteps } from '../handles3d';
import type { Arrows } from './arrows';
import { type Kick, axisOf } from './common';
import type { Picker } from './picking';
import type { Stage } from './scene';
import type { SelectionBox } from './selectionBox';
import type { ViewMode } from './types';

/** 按下後要先拖過這麼多像素才算拖拉，否則一律當點選。 */
const DRAG_DEAD_ZONE = 8;
/** 同一個位置再點一次（時間、距離內）＝沿射線選下一個結構。 */
const RECLICK_MS = 1500;
const RECLICK_PX = 6;

export interface TipState {
  text: string;
  x: number;
  y: number;
}

/** 每次 render 更新的 props（事件發生時讀最新的）。 */
export interface PointerProps {
  client: VoxelClient;
  comps: Map<string, Comp>;
  sel: Set<string>;
  mode: ViewMode;
  tool: 'handles' | null;
  busy: boolean;
  words: { drag: (dir: Vec3, v: number) => string; hover: (dir: Vec3, grow: string, shrink: string) => string };
  faceOp?: (dir: Vec3, n: number) => Op | null;
  onCommit?: (op: Op) => void;
  onPreview: (op: Op | null) => void;
  onPick: (key: string | null, cell: Vec3 | null, mode: SelectMode) => void;
  onContext?: (key: string, x: number, y: number) => void;
  onHover: (text: string | null) => void;
  setView: (p: 'home') => void;
}

/** 場景建好之後才有的東西。 */
export interface PointerParts {
  stage: Stage;
  picker: Picker;
  arrows: Arrows;
  selection: SelectionBox;
}

export interface PointerIO {
  host: () => HTMLDivElement | null;
  vol: () => Dims;
  bbox: () => BBox | null;
  kick: Kick;
  setDragTip: (t: TipState | null) => void;
  setHoverTag: (t: TipState | null) => void;
}

interface HandleDrag {
  h: Handle3D;
  sx: number;
  sy: number;
  vx: number;
  vy: number;
  ppv: number;
  max: number;
  v: number;
  armed: boolean;
}

export class PointerController {
  props!: PointerProps;
  parts: PointerParts | null = null;

  private hd: HandleDrag | null = null;
  private hdRaf = 0;
  private hdSent: number | null = null;
  private down: { x: number; y: number; button: number } | null = null;
  private bgTimer: ReturnType<typeof setTimeout> | null = null;
  private lastClick: { x: number; y: number; at: number; along: string[]; i: number } | null = null;
  private hoverAt = 0;
  private hoverSeq = 0;
  private right: { x: number; y: number } | null = null;

  constructor(private readonly io: PointerIO) {}

  /** 正在拖的那一支箭頭。 */
  dragging = (): Handle3D | null => this.hd?.h ?? null;

  private cancelHdRaf = () => {
    if (this.hdRaf) cancelAnimationFrame(this.hdRaf);
    this.hdRaf = 0;
  };

  // ---- 射線與座標 ----
  /** 螢幕上一點的射線（前端座標：y 向下）。 */
  private frontRay = (clientX: number, clientY: number): { origin: Vec3; dir: Vec3 } | null => {
    const host = this.io.host();
    if (!this.parts || !host) return null;
    const r = host.getBoundingClientRect();
    const rc = new Raycaster();
    rc.setFromCamera(new Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1), this.parts.stage.camera);
    const o = rc.ray.origin;
    const d = rc.ray.direction;
    return { origin: [o.x, this.io.vol().Y - o.y, o.z], dir: [d.x, -d.y, d.z] };
  };
  /** 沿射線由近到遠經過的結構（擁有者算；被擋住的也能選）。 */
  private pickAt = async (clientX: number, clientY: number, max = 8) => {
    const r = this.frontRay(clientX, clientY);
    if (!r) return [];
    try {
      return await this.props.client.pick(r, max);
    } catch {
      return [];
    }
  };
  /** 1 格法線、1 格切線投影到螢幕的像素位移（前端座標的點）。 */
  private screenVectors = (point: Vec3, n: Vec3) => {
    const c = this.parts!.stage;
    const r = this.io.host()!.getBoundingClientRect();
    const Y = this.io.vol().Y;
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
  private tipPos = (clientX: number, clientY: number) => {
    const r = this.io.host()!.getBoundingClientRect();
    return { x: Math.min(clientX - r.left + 16, r.width - 160), y: Math.min(clientY - r.top + 18, r.height - 28) };
  };

  // ---- 提示文字 ----
  private faceTag = (h: Handle3D) => {
    const { vx, vy, pxPerVoxel } = this.screenVectors(h.pos, h.dir);
    const w = faceDragWords(vx, vy, pxPerVoxel);
    return this.props.words.hover(h.dir, w.grow, w.shrink);
  };
  private handleTip = (h: Handle3D, v: number) => (v ? `${this.props.words.drag(h.dir, v)} · 放開完成，Esc 取消` : this.faceTag(h));
  private handleOpOf = (d: HandleDrag) => (!d.v ? null : (this.props.faceOp?.(d.h.dir, d.v) ?? null));
  private clearHover = () => {
    this.hoverSeq++;
    this.parts?.selection.showHover(null);
    this.io.setHoverTag(null);
    this.props.onHover(null);
  };
  private endDrag = () => {
    if (!this.parts) return;
    this.parts.stage.controls.enabled = true;
    this.parts.stage.lowRes(false);
    this.io.setDragTip(null);
    this.props.onPreview(null);
  };

  /** 拖拉中按 Esc：丟掉這一次，不清選取。回傳解除綁定的函式。 */
  attachKeys() {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !this.hd) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      this.cancelHdRaf();
      this.hd = null;
      this.down = null;
      this.endDrag();
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }

  // ---- 點選 ----
  /** 點選：同一處短時間內再點＝沿射線選下一個；點背景延後清選取（雙擊回全貌不該順便清掉）。 */
  private pick = async (e: { clientX: number; clientY: number; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) => {
    const m = selectModeOf(e);
    const along = await this.pickAt(e.clientX, e.clientY);
    const keys = along.map((a) => a.key);
    const now = performance.now();
    const prev = this.lastClick;
    let i = 0;
    if (along.length > 1 && prev && now - prev.at < RECLICK_MS && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < RECLICK_PX && prev.along.join('|') === keys.join('|')) i = (prev.i + 1) % along.length;
    this.lastClick = { x: e.clientX, y: e.clientY, at: now, along: keys, i };
    if (along.length) {
      this.props.onPick(along[i].key, along[i].cell, m);
      return;
    }
    if (m !== 'set') return;
    if (this.bgTimer) clearTimeout(this.bgTimer);
    this.bgTimer = setTimeout(() => {
      this.bgTimer = null;
      this.props.onPick(null, null, 'set');
    }, 250);
  };

  // ---- 事件處理 ----
  /** 掛在 host 的 pointerdown（capture）：開始拖箭頭，或把按下的位置當旋轉中心。 */
  onDown = (e: PointerEvent) => {
    const c = this.parts;
    const host = this.io.host();
    if (!c || !host) return;
    if ((e.target as Element | null)?.closest?.('.gizmo')) return;
    if (e.button === 2) {
      this.down = { x: e.clientX, y: e.clientY, button: 2 };
      return;
    }
    if (e.button !== 0) return;
    this.down = { x: e.clientX, y: e.clientY, button: 0 };
    const rotate = () => c.picker.pivotAt(e.clientX, e.clientY);
    const p = this.props;
    if (!p.tool || e.altKey || p.busy || p.mode === 'orig') return rotate();
    const hh = c.arrows.handleAt(e.clientX, e.clientY);
    if (!hh) return rotate();
    const bb = this.io.bbox();
    const ext = bb ? [bb.x1 - bb.x0 + 1, bb.y1 - bb.y0 + 1, bb.z1 - bb.z0 + 1] : [32, 32, 32];
    const sv = this.screenVectors(hh.pos, hh.dir);
    const ax = axisOf(hh.dir);
    const v = this.io.vol();
    const max = Math.min([v.X, v.Y, v.Z][ax], Math.max(32, ext[ax]));
    this.hd = { h: hh, sx: e.clientX, sy: e.clientY, vx: sv.vx, vy: sv.vy, ppv: sv.pxPerVoxel, max, v: 0, armed: false };
    this.hdSent = 0;
    c.stage.controls.enabled = false;
    this.io.setHoverTag(null);
    this.io.setDragTip({ text: this.handleTip(hh, 0), ...this.tipPos(e.clientX, e.clientY) });
    host.setPointerCapture(e.pointerId);
    this.io.kick();
  };

  private moveDrag(hd: HandleDrag, e: { clientX: number; clientY: number }) {
    if (!hd.armed) {
      if (Math.hypot(e.clientX - hd.sx, e.clientY - hd.sy) < DRAG_DEAD_ZONE / 2) return;
      hd.armed = true;
      this.parts?.stage.lowRes(true);
    }
    const v = faceSteps(e.clientX - hd.sx, e.clientY - hd.sy, hd.vx, hd.vy, hd.ppv, hd.max);
    if (v !== hd.v) {
      hd.v = v;
      if (!this.hdRaf)
        this.hdRaf = requestAnimationFrame(() => {
          this.hdRaf = 0;
          const cur = this.hd;
          if (!cur || cur.v === this.hdSent) return;
          this.hdSent = cur.v;
          this.props.onPreview(this.handleOpOf(cur));
        });
    }
    this.io.setDragTip({ text: this.handleTip(hd.h, hd.v), ...this.tipPos(e.clientX, e.clientY) });
  }

  private moveHover(e: { clientX: number; clientY: number }) {
    const p = this.props;
    const host = this.io.host()!;
    const arrows = this.parts?.arrows;
    const pos = this.tipPos(e.clientX, e.clientY);
    if (p.tool === 'handles' && arrows) {
      const hh = arrows.handleAt(e.clientX, e.clientY);
      if (hh !== arrows.hover) {
        arrows.hover = hh;
        this.io.kick();
      }
      if (hh) {
        this.hoverSeq++;
        this.parts?.selection.showHover(null);
        host.style.cursor = 'grab';
        this.io.setHoverTag({ text: this.faceTag(hh), ...pos });
        p.onHover(`${faceName(hh.dir)}面的箭頭：${this.faceTag(hh)}；拖的時候就看得到結果，放開完成，Esc 取消`);
        return;
      }
    }
    // 滑過的結構：問擁有者（非同步；過期的回答丟掉）
    const seq = ++this.hoverSeq;
    void this.pickAt(e.clientX, e.clientY, 1).then((hits) => {
      if (seq !== this.hoverSeq || this.hd) return;
      const { comps, sel, tool, onHover } = this.props;
      const comp = hits[0] ? comps.get(hits[0].key) : undefined;
      const selected = !!comp && sel.has(comp.key);
      this.parts?.selection.showHover(comp ? comp.bbox : null);
      host.style.cursor = comp && !selected ? 'pointer' : 'default';
      this.io.setHoverTag(comp && !selected ? { text: comp.label, ...pos } : null);
      onHover(comp ? (selected ? (tool ? `${comp.label}：拖箭頭＝改；其他地方拖＝轉視角` : `${comp.label}：拖拉轉視角`) : `點一下選取 ${comp.label}；同一處再點一次＝選它後面的結構；Shift 多選同材質`) : null);
      this.io.kick();
    });
  }

  onPointerMove = (e: { clientX: number; clientY: number }) => {
    const hd = this.hd;
    if (hd) return this.moveDrag(hd, e);
    if (this.down) return;
    const now = performance.now();
    if (now - this.hoverAt < 80) return;
    this.hoverAt = now;
    if (this.props.mode === 'orig' || this.props.busy) {
      this.clearHover();
      return;
    }
    this.moveHover(e);
  };

  onPointerUp = (e: { clientX: number; clientY: number; button: number; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) => {
    const c = this.parts;
    const down = this.down;
    const hd = this.hd;
    this.parts?.stage.lowRes(false);
    this.down = null;
    this.hd = null;
    if (hd && c) {
      this.cancelHdRaf();
      this.hdSent = null;
      c.stage.controls.enabled = true;
      this.io.setDragTip(null);
      this.io.kick();
      const op = hd.armed ? this.handleOpOf(hd) : null;
      if (op) {
        this.props.onCommit?.(op);
        return;
      }
      this.props.onPreview(null);
      return;
    }
    if (!c || !down) return;
    if (down.button === 2 || e.button !== 0) return;
    if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return;
    void this.pick(e);
  };

  onDoubleClick = (e: { clientX: number; clientY: number }) => {
    if (this.bgTimer) {
      clearTimeout(this.bgTimer);
      this.bgTimer = null;
    }
    const h = this.parts?.picker.hitWorld(e.clientX, e.clientY);
    if (h) this.parts?.stage.lookAtPoint(h);
    else this.props.setView('home');
  };

  onPointerLeave = () => {
    if (!this.hd) this.clearHover();
  };

  onPointerDownCapture = (e: { button: number; clientX: number; clientY: number }) => {
    this.right = e.button === 2 ? { x: e.clientX, y: e.clientY } : null;
  };

  onPointerUpCapture = (e: { button: number; clientX: number; clientY: number }) => {
    const r = this.right;
    this.right = null;
    const onContext = this.props.onContext;
    if (!r || e.button !== 2 || !onContext || Math.hypot(e.clientX - r.x, e.clientY - r.y) > 4) return;
    const { clientX: x, clientY: y } = e;
    void this.pickAt(x, y, 1).then((hits) => {
      if (hits[0]) onContext(hits[0].key, x, y);
    });
  };

  dispose() {
    this.cancelHdRaf();
  }
}
