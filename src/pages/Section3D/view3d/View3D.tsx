// 3D（plan v24 W6、W7；v26 起沒有切面）：網格、拾取都在擁有者 Worker 裡；這裡只把收到的網格塊掛上場景、把滑鼠換成請求。
// 這個檔案只負責組合：場景、圖層、示意、箭頭、拾取、指標事件各在自己的檔案，用少數幾個 useEffect 呼叫它們。
import { useEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import { Vector3 } from 'three';
import type { ClientState, VoxelClient } from '../../../core/client';
import { type Axis, type BBox, type Comp, type Dims, type Material, type Vec3 } from '../model';
import type { SelectMode } from '../editor';
import type { Op } from '../editor';
import type { FaceHandle } from '../handles3d';
import { progressWords, useProgress } from '../../../ui/useProgress';
import { type LiveValue, useLive } from '../../../ui/liveValue';
import { type Parts, mountScene } from './mount';
import { PointerController, type TipState } from './pointer';
import type { Ghost, View3DHandle, ViewMode } from './types';

const AXIS_RGB: Record<Axis, string> = { x: '#e5484d', y: '#30a46c', z: '#3e63dd' };

export interface View3DProps {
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
}: View3DProps) {
  const vol: Dims = state.size;
  const volRef = useRef(vol);
  volRef.current = vol;
  const hostRef = useRef<HTMLDivElement>(null);
  const gizmoRef = useRef<SVGSVGElement>(null);
  const ctxRef = useRef<Parts | null>(null);
  const bboxRef = useRef(selBBox);
  bboxRef.current = selBBox;
  const toolRef = useRef(tool);
  toolRef.current = tool;
  const [dragTip, setDragTip] = useState<TipState | null>(null);
  const [hoverTag, setHoverTag] = useState<TipState | null>(null);
  const [meshing, setMeshing] = useState(false);
  const dirty = useRef(3);
  const kick = () => {
    dirty.current = Math.max(dirty.current, 2);
  };
  useEffect(kick, [state, materials, sel, selBBox, mode, busy, meshing, comps]);

  // ---- 指標事件（pointer.ts）：每次 render 把最新的 props 交給它 ----
  const pointerRef = useRef<PointerController | null>(null);
  if (!pointerRef.current) pointerRef.current = new PointerController({ host: () => hostRef.current, vol: () => volRef.current, bbox: () => bboxRef.current, kick, setDragTip, setHoverTag });
  const pointer = pointerRef.current;
  pointer.props = { client, comps, sel, mode, tool, busy, words, faceOp, onCommit, onPreview, onPick, onContext, onHover, setView: (p) => ctxRef.current?.stage.setView(p) };
  useEffect(() => pointer.attachKeys(), [pointer]);
  useEffect(() => () => pointer.dispose(), [pointer]);

  // ---- 場景：掛載時建一次（換模型、視窗變大都不重建） ----
  useEffect(() => {
    const mounted = mountScene({ host: hostRef.current!, client, volRef, bboxRef, toolRef, dirty, kick, setMeshing, floatRef, gizmoRef, pointer, handle });
    ctxRef.current = mounted.parts;
    return () => {
      mounted.dispose();
      ctxRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 場景只在換 client 時建立與銷毀，其餘由 ref 與各自的 effect 更新
  }, [client]);

  // ---- 視窗：y 翻轉的位置、負的起點；起點移動時鏡頭跟著平移（畫面不跳） ----
  const prevView = useRef<{ Y: number } | null>(null);
  useEffect(() => {
    const c = ctxRef.current;
    if (!c) return;
    const { voxel, core, camera, controls } = c.stage;
    const Y = state.size.Y;
    voxel.position.y = Y;
    core.position.set(-state.origin[0], -state.origin[1], -state.origin[2]);
    const prev = prevView.current;
    const [sx, sy, sz] = state.shift;
    if (prev && (sx || sy || sz || prev.Y !== Y)) {
      const d = new Vector3(sx, Y - prev.Y - sy, sz);
      camera.position.add(d);
      controls.target.add(d);
      controls.update();
    }
    prevView.current = { Y };
    kick();
  }, [state]);
  // 換模型：鏡頭回全貌
  useEffect(() => {
    ctxRef.current?.stage.home(true);
  }, [model]);
  // 調色盤
  useEffect(() => {
    ctxRef.current?.chunks.setPalette(materials);
  }, [materials]);
  // 有選取：其他結構淡到 0.15、選取層畫材質原色；沒有：選取層半透明藍
  useEffect(() => {
    ctxRef.current?.chunks.setDim(dimOthers, mode);
  }, [dimOthers, mode]);
  // 拖拉中的示意（plan v26 W1）
  const g = useLive(ghost);
  useEffect(() => {
    ctxRef.current?.ghost.update(g);
  }, [g]);
  // 選取外框
  useEffect(() => {
    ctxRef.current?.selection.update(selBBox, mode);
  }, [selBBox, mode]);
  // 把手：六支箭頭
  useEffect(() => {
    ctxRef.current?.arrows.update(tool, selBBox, handleBox, handles, mode, vol.Y);
  }, [tool, selBBox, handleBox, handles, mode, vol.Y]);

  useEffect(() => {
    if (hostRef.current && busy) hostRef.current.style.cursor = 'progress';
    else if (hostRef.current && hostRef.current.style.cursor === 'progress') hostRef.current.style.cursor = 'default';
  }, [busy]);

  return (
    <div
      ref={hostRef}
      className="view3d"
      onPointerMove={pointer.onPointerMove}
      onPointerUp={pointer.onPointerUp}
      onDoubleClick={pointer.onDoubleClick}
      onPointerLeave={pointer.onPointerLeave}
      onContextMenu={(e) => e.preventDefault()}
      onPointerDownCapture={pointer.onPointerDownCapture}
      onPointerUpCapture={pointer.onPointerUpCapture}
    >
      <Gizmo gizmoRef={gizmoRef} handle={handle} />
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

/** 左下角的方位標：點軸＝切到那個方向的視角（位置由 overlay.ts 每幀更新）。 */
function Gizmo({ gizmoRef, handle }: { gizmoRef: RefObject<SVGSVGElement>; handle: MutableRefObject<View3DHandle | null> }) {
  return (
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
