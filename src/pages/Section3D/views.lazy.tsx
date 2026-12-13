import { Suspense, lazy } from 'react';

/** 3D 畫布拖著 three.js：不進首包；頁面掛上時 preloadViews() 先抓（和範例的結構分析同時進行）。index 從這裡拿。 */
type View3DProps = Parameters<typeof import('./view3d/View3D').View3D>[0];

/** 提早抓 3D 引擎的分塊（plan v18 §3.1）。 */
export const preloadViews = () => void import('./view3d/View3D');

const LazyView3D = lazy(() => import('./view3d/View3D').then((m) => ({ default: m.View3D })));

export function View3D(props: View3DProps) {
  return (
    <Suspense fallback={<div className="view-loading" role="status">載入 3D 引擎…</div>}>
      <LazyView3D {...props} />
    </Suspense>
  );
}
