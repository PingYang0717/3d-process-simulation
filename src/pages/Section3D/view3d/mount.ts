// 把場景、圖層、示意、箭頭、拾取、外框、標籤組起來（原本是 View3D 掛載時的那一大段）。
import { Vector3 } from 'three';
import type { MutableRefObject, RefObject } from 'react';
import type { VoxelClient } from '../../../core/client';
import type { BBox, Dims } from '../model';
import { Arrows } from './arrows';
import { ChunkLayers } from './chunkLayers';
import { GhostView } from './ghost';
import { Overlay } from './overlay';
import { Picker } from './picking';
import type { PointerController } from './pointer';
import { Stage } from './scene';
import { SelectionBox } from './selectionBox';
import type { View3DHandle } from './types';

/** 場景建好之後才有的各塊。 */
export interface Parts {
  stage: Stage;
  chunks: ChunkLayers;
  ghost: GhostView;
  selection: SelectionBox;
  arrows: Arrows;
  picker: Picker;
}

export interface MountArgs {
  host: HTMLDivElement;
  client: VoxelClient;
  volRef: { readonly current: Dims };
  bboxRef: { readonly current: BBox | null };
  toolRef: { readonly current: 'handles' | null };
  dirty: { current: number };
  kick: () => void;
  setMeshing: (on: boolean) => void;
  floatRef: RefObject<HTMLDivElement>;
  gizmoRef: RefObject<SVGSVGElement>;
  pointer: PointerController;
  handle: MutableRefObject<View3DHandle | null>;
}

export function mountScene(a: MountArgs): { parts: Parts; dispose: () => void } {
  const { host, client, volRef, bboxRef, toolRef, dirty, kick, pointer } = a;
  const getBBox = () => bboxRef.current;
  const stage = new Stage({ host, getVol: () => volRef.current, getBBox, dirty, kick });
  const chunks = new ChunkLayers(stage.core, client, { kick, setMeshing: a.setMeshing });
  const selection = new SelectionBox(stage.voxel, kick);
  const ghost = new GhostView(stage.core, stage.voxel, chunks, { kick, getBBox });
  const arrows = new Arrows(stage.scene, stage.camera, { host, kick, getDragging: pointer.dragging, getTool: () => toolRef.current });
  const picker = new Picker(stage, chunks, host, getBBox);
  const overlay = new Overlay(stage.camera, { host, floatRef: a.floatRef, gizmoRef: a.gizmoRef, getBBox, getVol: () => volRef.current, kick });
  stage.frame = { before: arrows.tick, after: overlay.update };
  pointer.parts = { stage, picker, arrows, selection };
  host.addEventListener('pointerdown', pointer.onDown, { capture: true });
  a.handle.current = {
    setView: (p) => stage.setView(p),
    flash: selection.flash,
    lookAt: (p) => stage.lookAtPoint(new Vector3(p[0] + 0.5, volRef.current.Y - p[1] - 0.5, p[2] + 0.5)),
    focusBox: (b) => stage.setView('fit', b),
    stepBox: selection.stepBox,
  };
  stage.start();
  return {
    parts: { stage, chunks, ghost, selection, arrows, picker },
    dispose: () => {
      overlay.dispose();
      selection.dispose();
      host.removeEventListener('pointerdown', pointer.onDown, { capture: true });
      picker.dispose();
      stage.dispose();
      pointer.parts = null;
      arrows.dispose();
      ghost.dispose();
      chunks.dispose();
      stage.disposeRenderer();
    },
  };
}
