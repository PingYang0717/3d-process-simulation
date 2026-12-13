// 網格塊的材質與調色盤貼圖（原本在 views.tsx）。
import { DataTexture, DoubleSide, MeshLambertMaterial, NearestFilter, RGBAFormat, Vector3 } from 'three';
import { type Material, type Vec3, hexToRgb } from '../model';

/** 法線編號 0..5 的方向（和 core/mesh/greedy 的 NORMALS 一致）。 */
const NORMAL_GLSL = 'const vec3 NRM[6] = vec3[6](vec3(1.,0.,0.), vec3(-1.,0.,0.), vec3(0.,1.,0.), vec3(0.,-1.,0.), vec3(0.,0.,1.), vec3(0.,0.,-1.));';

export interface Shared {
  palette: { value: DataTexture };
}
/**
 * 網格塊的材質：頂點只有位置（Int16）與 [材質, 法線編號, 旗標, 0]（Uint8）；法線查表、顏色查 256×1 的調色盤貼圖。
 * solid＝1 用材質色；0 用 tint（選取層的半透明藍）。inflate＝沿法線外推（選取層）。
 */
export function chunkMaterial(shared: Shared, o: { inflate?: number; solid: { value: number }; tint?: Vec3 }) {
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
export function paletteTexture(materials: Material[], tex?: DataTexture) {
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
