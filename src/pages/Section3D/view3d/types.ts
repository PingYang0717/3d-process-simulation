// 3D 畫面對外的型別（原本在 views.tsx）。
import type { BBox, Vec3 } from '../model';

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
