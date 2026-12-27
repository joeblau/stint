import {
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Group,
  Mesh,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  SRGBColorSpace,
  Texture,
  PlaneGeometry,
  Vector2,
  type Material,
  type Object3D,
} from 'three/webgpu';
import {
  attribute,
  color,
  float,
  fract,
  fwidth,
  mix,
  positionLocal,
  smoothstep,
  step,
  texture,
  uniform,
  varying,
  vec2,
  vec3,
} from 'three/tsl';
import { day, night, type MapDisplay } from './atlas';
import { Projection, radians } from './camera';
import type { AtlasMesh, MeshData } from './mesh';

export function mapUniforms() {
  const daylight = uniform(1),
    ppm = uniform(1),
    dpr = uniform(1),
    wet = uniform(0);
  const center = uniform(new Vector2()),
    slope = uniform(new Vector2()),
    distance = uniform(1);
  return {
    daylight,
    ppm,
    dpr,
    wet,
    center,
    slope,
    distance,
    update({ view, daylight: light, wetness, pixelRatio, height }: MapDisplay) {
      daylight.value = light;
      ppm.value = view.ppm;
      dpr.value = pixelRatio;
      wet.value = wetness;
      center.value.set(view.x, view.z);
      const pitch = Math.sin(view.pitch * radians);
      slope.value.set(-Math.sin(view.bearing * radians) * pitch, Math.cos(view.bearing * radians) * pitch);
      distance.value = (height * 1.5) / view.ppm;
    },
  };
}
export type MapUniforms = ReturnType<typeof mapUniforms>;

export function flat() {
  const m = new MeshBasicNodeMaterial({
    depthWrite: false,
    depthTest: false,
    side: DoubleSide,
    transparent: true,
  });
  m.forceSinglePass = true;
  m.toneMapped = false;
  return m;
}

export function meshOf(data: MeshData, m: Material, order: number) {
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(data.position, 3));
  geo.setAttribute('dayColor', new BufferAttribute(data.dayColor, 3));
  geo.setAttribute('nightColor', new BufferAttribute(data.nightColor, 3));
  geo.setIndex(new BufferAttribute(data.index, 1));
  if (data.normal) geo.setAttribute('normal', new BufferAttribute(data.normal, 3));
  if (data.axis && data.style) {
    geo.setAttribute('axis', new BufferAttribute(data.axis, 4));
    geo.setAttribute('strokeStyle', new BufferAttribute(data.style, 4));
  }
  const mesh = new Mesh(geo, m);
  mesh.frustumCulled = false;
  mesh.renderOrder = order;
  return mesh;
}

/** Compress visible index ranges into a single draw without cutting kerb dash phases. */
export function cullStroke(mesh: Mesh, data: MeshData) {
  const active = new BufferAttribute(new Uint32Array(data.index.length), 1);
  mesh.geometry.setIndex(active);
  let previous: MapDisplay | undefined;
  return (d: MapDisplay) => {
    if (previous?.view === d.view && previous.width === d.width && previous.height === d.height) return;
    previous = d;
    const projection = new Projection(d.view, d);
    const corners = [
      [0, 0],
      [d.width, 0],
      [d.width, d.height],
      [0, d.height],
    ].map(([x, y]) => projection.unproject(x, y));
    const xs = corners.map((c) => c.x),
      zs = corners.map((c) => c.z),
      margin = 25 / d.view.ppm;
    const x0 = Math.min(...xs) - margin,
      x1 = Math.max(...xs) + margin;
    const z0 = Math.min(...zs) - margin,
      z1 = Math.max(...zs) + margin;
    let count = 0;
    for (const c of data.chunks) {
      if (c.x0 > x1 || c.x1 < x0 || c.z0 > z1 || c.z1 < z0) continue;
      active.array.set(data.index.subarray(c.first, c.first + c.count), count);
      count += c.count;
    }
    mesh.geometry.setDrawRange(0, count);
    active.needsUpdate = true;
  };
}

const palette = (u: MapUniforms) =>
  mix(attribute('nightColor', 'vec3'), attribute('dayColor', 'vec3'), u.daylight);
export function strokeMaterial(u: MapUniforms, detail = false) {
  const mat = flat();
  const a = attribute('axis', 'vec4'),
    style = attribute('strokeStyle', 'vec4');
  const depth = positionLocal.xz.sub(u.center).dot(u.slope);
  const foreshorten = float(1).sub(a.xy.normalize().dot(u.slope).pow2()).max(0.04).sqrt();
  const pixels = u.ppm.mul(foreshorten).div(float(1).sub(depth.div(u.distance)).max(0.01));
  const scale = detail ? pixels.mul(u.dpr) : pixels;
  const width = style.y.max(style.x.div(scale)).add(style.z.div(scale));
  const radius = width.mul(0.5);
  const ext = radius.add(float(1).div(scale));
  mat.positionNode = positionLocal.add(vec3(a.x, 0, a.y).mul(ext));
  const offset = varying(a.z.mul(ext)),
    half = varying(radius);
  const aa = fwidth(offset).mul(0.6).max(0.00001);
  const phase = step(0.5, fract(a.w.div(half.mul(8))));
  const ink = mix(palette(u), vec3(1), step(1.5, style.w).mul(phase));
  const rail = step(0.5, style.w).mul(float(1).sub(step(1.5, style.w)));
  mat.colorNode = ink;
  mat.opacityNode = float(1)
    .sub(smoothstep(half.sub(aa), half.add(aa), offset.abs()))
    .mul(float(1).sub(rail.mul(phase)));
  return mat;
}

export function atlasLayer(data: AtlasMesh, u: MapUniforms, order = 0) {
  const group = new Group();
  const land = flat();
  land.colorNode = palette(u);
  land.opacity = 0.87;
  if (data.land.index.length) group.add(meshOf(data.land, land, order));
  if (data.strokes.index.length) group.add(meshOf(data.strokes, strokeMaterial(u), order + 2));
  const walls = new MeshStandardNodeMaterial({
    side: DoubleSide,
    transparent: true,
    opacity: 0.96,
    roughness: 1,
  });
  walls.forceSinglePass = true;
  walls.colorNode = palette(u);
  const buildings = meshOf(data.buildings, walls, order + 3);
  if (data.buildings.index.length) {
    group.add(buildings);
  }
  return { group, buildings };
}

export function graticule(u: MapUniforms) {
  const mat = flat();
  const coord = positionLocal.xz.div(250);
  const line = fract(coord.add(0.5)).sub(0.5).abs().div(fwidth(coord).max(0.000001));
  const strength = uniform(0.42);
  mat.colorNode = mix(color(night.grid), color(day.grid), u.daylight);
  mat.opacityNode = float(1)
    .sub(smoothstep(0, 1, line.x.min(line.y)))
    .mul(strength);
  const geo = new PlaneGeometry(10000, 10000).rotateX(-Math.PI / 2);
  const mesh = new Mesh(geo, mat);
  mesh.renderOrder = 1;
  return { mesh, strength };
}

export interface Rect {
  x0: number;
  x1: number;
  z0: number;
  z1: number;
}
export function aerial(bounds: Rect, image: ImageBitmap, order: number) {
  const map = new Texture(image);
  map.colorSpace = SRGBColorSpace;
  map.needsUpdate = true;
  const { x0, x1, z0, z1 } = bounds;
  const mat = flat();
  const rgb = texture(map).rgb;
  const luminance = rgb.dot(vec3(0.2126, 0.7152, 0.0722));
  mat.colorNode = mix(vec3(luminance), rgb, 0.82).min(0.82);
  mat.opacity = 0.95;
  const geo = new PlaneGeometry(x1 - x0, z1 - z0).rotateX(-Math.PI / 2);
  const mesh = new Mesh(geo, mat);
  mesh.position.set((x1 + x0) / 2, 0, (z1 + z0) / 2);
  mesh.renderOrder = order;
  mesh.addEventListener('removed', () => {
    map.dispose();
    image.close();
  });
  return mesh;
}

export function releaseLayers(root: Object3D) {
  root.traverse((object) => {
    if (object instanceof Mesh) {
      object.geometry.dispose();
      object.material.dispose();
    }
  });
  root.removeFromParent();
  root.clear();
}
