// 箭頭的位置：貼在結構表面上、離外框中心最近的那一格（原本在 useEditor 的「箭頭的位置」段落）。
import { useEffect, useState } from 'react';
import type { FaceHandle, VoxelClient } from '../../core/client';
import type { Comp, Vec3 } from './model';

export function useHandleAnchors(client: VoxelClient, handleComp: Comp | null, version: number, structsReady: boolean) {
  const [handles, setHandles] = useState<FaceHandle[] | null>(null);
  const hKey = handleComp?.key ?? null;
  const hBox = handleComp?.bbox;
  useEffect(() => {
    if (!hKey || !hBox || !structsReady) {
      setHandles(null);
      return;
    }
    let alive = true;
    const anchor: Vec3 = [(hBox.x0 + hBox.x1) / 2, (hBox.y0 + hBox.y1) / 2, (hBox.z0 + hBox.z1) / 2];
    client.handles(hKey, anchor).then(
      (h) => alive && setHandles(h.length ? h : null),
      () => {},
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 以 hKey、version 與 hBox 各邊界判斷是否重算，不放整個物件
  }, [client, hKey, version, structsReady, hBox?.x0, hBox?.x1, hBox?.y0, hBox?.y1, hBox?.z0, hBox?.z1]);
  return handles;
}
