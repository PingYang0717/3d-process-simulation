// 拖拉中的示意（plan v26 W1）：平移＝選取網格移 n 格；外推＝1..n 格各一份；內縮＝裁切平面把選取圖層切掉 |n| 格。
import { Box3, Group, Mesh, type MeshLambertMaterial, Plane, Vector3 } from 'three';
import type { BBox } from '../model';
import type { ChunkLayers } from './chunkLayers';
import { chunkMaterial } from './chunkMaterial';
import { INFLATE, type Kick, axisOf } from './common';
import type { Ghost } from './types';

/** 示意網格的總數上限（外推每一格一份）。 */
const GHOST_MAX = 256;

export class GhostView {
  readonly group: Group;
  readonly material: MeshLambertMaterial;
  readonly clip = new Plane();

  constructor(
    core: Group,
    voxel: Group,
    private readonly chunks: ChunkLayers,
    private readonly io: { kick: Kick; getBBox: () => BBox | null },
  ) {
    this.voxel = voxel;
    // 示意：選取圖層的著色方式、半透明、不寫深度
    const ghostGroup = new Group();
    ghostGroup.renderOrder = 3;
    ghostGroup.visible = false;
    core.add(ghostGroup);
    this.group = ghostGroup;
    const ghostMat = chunkMaterial(chunks.shared, { solid: { value: 1 }, tint: chunks.tint, inflate: INFLATE });
    ghostMat.transparent = true;
    ghostMat.opacity = 0.45;
    ghostMat.depthWrite = false;
    this.material = ghostMat;
  }
  private readonly voxel: Group;

  update(g: Ghost | null) {
    const { chunks, voxel } = this;
    const G = { group: this.group, material: this.material, clip: this.clip };
    for (const m of [...G.group.children]) G.group.remove(m);
    const sm = chunks.layers.selection.material;
    const em = chunks.edges.material;
    const setClip = (on: boolean) => {
      const want = on ? [G.clip] : [];
      if ((sm.clippingPlanes?.length ?? 0) === want.length && (em.clippingPlanes?.length ?? 0) === want.length) return;
      sm.clippingPlanes = want;
      em.clippingPlanes = want;
      sm.needsUpdate = true;
      em.needsUpdate = true;
    };
    const show = !!g && !g.exact && g.n !== 0;
    chunks.hidePreview = show;
    G.group.visible = show;
    if (!show || !g) {
      setClip(false);
    } else if (g.kind === 'push' && g.n < 0) {
      // 內縮：切口那一面往內 |n| 格以外的部分不畫（外框是前端座標，掛在 voxel 下；裁切平面要世界座標）
      const b = this.io.getBBox();
      const a = axisOf(g.dir);
      const sgn = g.dir[a] > 0 ? 1 : -1;
      const k = -g.n;
      if (b) {
        const lo = [b.x0, b.y0, b.z0][a];
        const hi = [b.x1, b.y1, b.z1][a] + 1;
        const nrm = new Vector3();
        nrm.setComponent(a, -sgn);
        G.clip.set(nrm, sgn > 0 ? hi - k : -(lo + k));
        voxel.updateMatrixWorld();
        G.clip.applyMatrix4(voxel.matrixWorld);
        setClip(true);
      }
    } else {
      setClip(false);
      const parts = [...chunks.layers.selection.parts.values()];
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
    chunks.applyShadow();
    this.io.kick();
    if (import.meta.env.DEV) {
      // 對照用：示意與選取圖層的外框（世界座標）；平移 n 格的示意要和提交後的選取重合
      const box = (o: Group) => {
        const b = new Box3().setFromObject(o);
        return b.isEmpty() ? null : { min: b.min.toArray(), max: b.max.toArray() };
      };
      (window as unknown as { __ghost?: unknown }).__ghost = () => ({ ghost: G.group.visible ? box(G.group) : null, n: G.group.children.length, sel: box(chunks.layers.selection.group), clip: sm.clippingPlanes?.length ?? 0, previewHidden: !chunks.layers.preview.group.visible });
    }
  }

  dispose() {
    this.material.dispose();
  }
}
