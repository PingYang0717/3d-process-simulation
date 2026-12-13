// 三個圖層與邊線：收 meshes 事件、建立與移除網格、預覽蓋住主圖層的規則（原本在 View3D 的「場景」段落與「調色盤」「選取」段落）。
import { BufferAttribute, BufferGeometry, Group, LineBasicMaterial, LineSegments, Mesh, MeshLambertMaterial, Sphere, Vector3 } from 'three';
import type { MeshesEvent, VoxelClient } from '../../../core/client';
import type { ChunkMesh } from '../../../core/mesh/greedy';
import type { Material, Vec3 } from '../model';
import { INFLATE, type Kick, SEL_RGB } from './common';
import { type Shared, chunkMaterial, paletteTexture } from './chunkMaterial';
import type { ViewMode } from './types';

/** 描邊的 quad 數上限：超過就不描。 */
const EDGE_QUADS_MAX = 60000;

const toGeometry = (m: ChunkMesh, n: number) => {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(m.positions, 3));
  g.setAttribute('attrs', new BufferAttribute(m.attrs, 4));
  g.setIndex(new BufferAttribute(m.indices, 1));
  // 包圍球直接用網格塊的大小（不必掃頂點）
  g.boundingSphere = new Sphere(new Vector3(n / 2, n / 2, n / 2), (n * Math.sqrt(3)) / 2 + 1);
  return g;
};

export type LayerId = MeshesEvent['layer'];
export interface Layer {
  group: Group;
  parts: Map<number, Mesh<BufferGeometry, MeshLambertMaterial>>;
  material: MeshLambertMaterial;
  final: boolean;
}

export interface ChunkLayersIO {
  kick: Kick;
  /** 主圖層還沒送齊（顯示「更新 3D 中」）。 */
  setMeshing: (on: boolean) => void;
}

export class ChunkLayers {
  readonly shared: Shared = { palette: { value: paletteTexture([]) } };
  readonly mainSolid = { value: 1 };
  readonly selSolid = { value: 0 };
  /** 選取層共用的藍色。 */
  readonly tint = SEL_RGB.map((v) => v / 255) as Vec3;
  readonly layers: Record<LayerId, Layer>;
  readonly edges: { group: Group; parts: Map<number, LineSegments>; material: LineBasicMaterial };
  /** 示意顯示中：預覽圖層當作沒有（plan v26 W1）。 */
  hidePreview = false;

  private selQuads = 0;
  private readonly offMeshes: () => void;

  constructor(
    core: Group,
    private readonly client: VoxelClient,
    private readonly io: ChunkLayersIO,
  ) {
    const { shared, mainSolid, selSolid, tint } = this;
    const mkLayer = (material: MeshLambertMaterial, order: number): Layer => {
      const group = new Group();
      group.renderOrder = order;
      core.add(group);
      return { group, parts: new Map(), material, final: true };
    };
    this.layers = {
      main: mkLayer(chunkMaterial(shared, { solid: mainSolid }), 0),
      selection: mkLayer(chunkMaterial(shared, { solid: selSolid, tint, inflate: INFLATE }), 2),
      preview: mkLayer(chunkMaterial(shared, { solid: mainSolid }), 1),
    };
    const sm = this.layers.selection.material;
    sm.transparent = true;
    sm.opacity = 0.22;
    sm.depthWrite = false;
    this.edges = { group: new Group(), parts: new Map(), material: new LineBasicMaterial({ color: 0x1677ff, transparent: true, opacity: 0.85 }) };
    core.add(this.edges.group);
    this.offMeshes = client.on('meshes', this.onMeshes);
  }

  private noParts = new Map<number, unknown>();
  /** 預覽層有的網格塊：主層、選取層同一塊藏起來（示意顯示中＝當作沒有預覽）。 */
  applyShadow = () => {
    const { layers, edges } = this;
    const pv = this.hidePreview ? this.noParts : layers.preview.parts;
    layers.preview.group.visible = !this.hidePreview;
    for (const l of [layers.main, layers.selection]) for (const [k, m] of l.parts) m.visible = !pv.has(k);
    for (const [k, e] of edges.parts) e.visible = !pv.has(k);
  };

  private dropEdge = (k: number) => {
    const { edges } = this;
    const e = edges.parts.get(k);
    if (!e) return;
    edges.group.remove(e);
    e.geometry.dispose();
    edges.parts.delete(k);
  };

  private onMeshes = (e: MeshesEvent) => {
    const { layers, edges, dropEdge } = this;
    const n = () => this.client.state?.chunkSize ?? 32;
    const L = layers[e.layer];
    const drop = (k: number) => {
      const m = L.parts.get(k);
      if (!m) return;
      L.group.remove(m);
      m.geometry.dispose();
      L.parts.delete(k);
      if (e.layer === 'selection') {
        this.selQuads -= (m.userData.quads as number) ?? 0;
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
        this.selQuads += ch.quads;
        if (this.selQuads <= EDGE_QUADS_MAX && ch.lines?.length) {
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
    if (e.layer === 'selection' && this.selQuads > EDGE_QUADS_MAX) for (const k of [...edges.parts.keys()]) dropEdge(k);
    L.final = e.final;
    if (e.layer === 'main') this.io.setMeshing(!e.final);
    if (import.meta.env.DEV && e.layer === 'main' && e.final) (window as unknown as { __meshAt?: { t: number } }).__meshAt = { t: performance.now() };
    this.applyShadow();
    this.io.kick();
  };

  /** 調色盤變了。 */
  setPalette(materials: Material[]) {
    paletteTexture(materials, this.shared.palette.value);
    this.io.kick();
  }

  /** 有選取：其他結構淡到 0.15、選取層畫材質原色；沒有：選取層半透明藍。 */
  setDim(dimOthers: boolean, mode: ViewMode) {
    const { layers, edges } = this;
    const dim = dimOthers && mode !== 'orig';
    const mm = layers.main.material;
    mm.transparent = dim;
    mm.opacity = dim ? 0.15 : 1;
    mm.depthWrite = !dim;
    mm.needsUpdate = true;
    const sm = layers.selection.material;
    this.selSolid.value = dim ? 1 : 0;
    sm.transparent = !dim;
    sm.opacity = dim ? 1 : 0.22;
    sm.depthWrite = dim;
    sm.needsUpdate = true;
    layers.selection.group.visible = mode !== 'orig';
    edges.group.visible = mode !== 'orig';
    this.io.kick();
  }

  dispose() {
    this.offMeshes();
    for (const l of Object.values(this.layers)) l.material.dispose();
    this.edges.material.dispose();
    this.shared.palette.value.dispose();
  }
}
