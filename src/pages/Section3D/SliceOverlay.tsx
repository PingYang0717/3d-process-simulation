// 切面上疊的十字線（小切面與放大的切面共用，plan v18 §3.2）。
import { type Axis, type Vec3, planeAxes } from './model';

export function SliceOverlay({ axis, W, H, cursor }: { axis: Axis; W: number; H: number; cursor: Vec3 }) {
  const [ua, va] = planeAxes(axis);
  const cu = cursor[ua];
  const cv = cursor[va];
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}>
      <line x1={cu + 0.5} y1={0} x2={cu + 0.5} y2={H} stroke="#d46b08" strokeWidth={1} vectorEffect="non-scaling-stroke" />
      <line x1={0} y1={cv + 0.5} x2={W} y2={cv + 0.5} stroke="#d46b08" strokeWidth={1} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
