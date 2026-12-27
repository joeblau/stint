import { BufferAttribute, BufferGeometry, Group, Mesh } from 'three/webgpu';
import {
  attribute,
  color,
  float,
  fract,
  fwidth,
  mix,
  positionLocal,
  screenCoordinate,
  smoothstep,
  step,
  uniform,
  varying,
  vec2,
  vec3,
} from 'three/tsl';
import type { Track } from '@stint/replay-core/types';
import type { MapDisplay } from './atlas';
import { surface } from './surface';
import {
  cullStroke,
  flat,
  mapUniforms,
  meshOf,
  releaseLayers,
  strokeMaterial,
  type MapUniforms,
} from './layers';
import { tierFor, type Survey, type Tier } from './surface-compiler';
import { preloadSurface } from './preload';

function asphalt(u: MapUniforms) {
  const grain = fract(screenCoordinate.floor().dot(vec2(22.07, 11.32)).sin().mul(27944.2)).sub(0.5);
  return color('#303030')
    .mul(u.daylight.mul(0.16).add(0.84))
    .mul(float(1).sub(u.wet.mul(0.2)))
    .add(grain.mul(0.004));
}

/** Decoration geometry carries distance along the course, so checks, grooves and
 * pit dashes are stable at every zoom and never depend on wall time. */
function ribbon(track: Track, pit: boolean, u: MapUniforms, measured: MapUniforms['daylight']) {
  const rows = pit ? surface(track).pit : surface(track).course;
  const position: number[] = [],
    axis: number[] = [],
    strip: number[] = [],
    indices: number[] = [];
  for (const [i, p] of rows.entries()) {
    for (const sign of [-1, 1]) {
      position.push(p.x, 0, p.z);
      axis.push(p.rx, p.rz);
      strip.push(p.s, sign, p.halfWidth, p.line);
    }
    const n = i * 2;
    if (i) indices.push(n - 2, n - 1, n, n - 1, n + 1, n);
  }
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(new Float32Array(position), 3));
  geo.setAttribute('rightAxis', new BufferAttribute(new Float32Array(axis), 2));
  geo.setAttribute('strip', new BufferAttribute(new Float32Array(strip), 4));
  geo.setIndex(indices);
  const m = flat();
  const right = attribute('rightAxis', 'vec2'),
    a = attribute('strip', 'vec4');
  const half = pit ? a.z.max(float(1.5).div(u.ppm)) : mix(float(6), a.z, measured);
  const d = a.y.mul(half.add(float(1.2).div(u.ppm)));
  m.positionNode = positionLocal.add(vec3(right.x, 0, right.y).mul(d));
  const lateral = varying(d),
    edge = varying(half).sub(lateral.abs());
  const aa = fwidth(lateral).max(0.0001).mul(0.6);
  const outer = smoothstep(aa.negate(), aa, edge);
  const detail = smoothstep(0.95, 3.5, u.ppm);
  const border = float(1).sub(smoothstep(float(0.2).sub(aa), float(0.2).add(aa), edge));
  const paint = color('#F2F2F2');
  if (pit) {
    const dash = step(0.5, fract(a.x.div(7)))
      .mul(detail)
      .mul(0.8)
      .mul(float(1).sub(smoothstep(float(0.08).sub(aa), float(0.08).add(aa), lateral.abs())));
    m.colorNode = mix(asphalt(u).mul(0.85), paint, border.max(dash));
    m.opacityNode = outer;
  } else {
    const lap = (s: number) =>
      a.x
        .sub(s)
        .add(track.length * 1.5)
        .mod(track.length)
        .sub(track.length * 0.5);
    const start = lap(track.timingS),
      grid = lap(track.gridS);
    const groove = float(1)
      .sub(smoothstep(0.05, 0.75, lateral.sub(a.w).abs().sub(0.81).abs()))
      .mul(detail)
      .mul(0.21);
    const phase = fract(lateral.div(0.63).floor().add(start.div(0.63).floor()).mul(0.5));
    const checker = mix(paint, color('#111111'), phase.mul(2));
    const blur = fwidth(a.x).mul(0.45).max(0.06);
    const checks = float(1)
      .sub(smoothstep(float(0.63).sub(blur), float(0.63).add(blur), start.abs()))
      .mul(detail);
    const stripe = float(1.1).div(u.ppm).max(0.3);
    const bar = float(1).sub(smoothstep(stripe.sub(blur), stripe.add(blur), grid.abs()));
    const road = mix(asphalt(u), color('#DEDEDE'), border.mul(float(1).sub(measured)));
    const paintMask = bar.max(checks);
    m.colorNode = mix(mix(road.mul(float(1).sub(groove)), paint, bar), checker, checks);
    m.opacityNode = outer.mul(float(1).sub(measured).max(groove.mul(5).min(1)).max(paintMask));
  }
  const obj = new Mesh(geo, m);
  obj.frustumCulled = false;
  obj.renderOrder = pit ? 12 : 13;
  return obj;
}
function grid(track: Track) {
  const vertices: number[] = [];
  for (const quad of surface(track).boxes)
    for (const i of [0, 1, 2, 0, 2, 3]) vertices.push(quad[i][0], 0, quad[i][1]);
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(vertices), 3));
  const material = flat();
  material.color.set('#F2F2F2');
  const mesh = new Mesh(geometry, material);
  mesh.renderOrder = 14;
  return mesh;
}

export function createCircuitSurface(track: Track, options: { invalidate(): void }) {
  const scene = new Group(),
    slots = grid(track),
    u = mapUniforms(),
    measured = uniform(0);
  scene.add(ribbon(track, false, u, measured), slots);
  if (track.pit.length > 1) scene.add(ribbon(track, true, u, measured));
  let active = true,
    settled = false,
    data: Survey | null = null;
  void preloadSurface(track).then((result) => {
    if (!active) return;
    settled = true;
    data = result;
    options.invalidate();
  });
  const levels = new Map<Tier, { group: Group; update: ((d: MapDisplay) => void)[] }>();
  return {
    scene,
    get ready() {
      return settled;
    },
    update(d: MapDisplay) {
      u.update(d);
      slots.visible = d.view.ppm > 1.8;
      slots.material.opacity = Math.min(0.93, Math.max(0, (d.view.ppm - 1.8) / 1.6));
      if (!data) return;
      const tier = tierFor(d.view.ppm, d.pixelRatio);
      if (!levels.has(tier)) {
        const group = new Group(),
          update: ((d: MapDisplay) => void)[] = [];
        const { asphalt: ground, kerbs, edges } = data[tier];
        measured.value = Number(!!ground.index.length);
        if (measured.value) {
          const mat = flat();
          mat.colorNode = asphalt(u);
          group.add(meshOf(ground, mat, 11));
        }
        for (const layer of [kerbs, edges]) {
          if (!layer.index.length) continue;
          const mesh = meshOf(layer, strokeMaterial(u, true), layer === kerbs ? 15 : 16);
          group.add(mesh);
          update.push(cullStroke(mesh, layer));
        }
        levels.set(tier, { group, update });
        scene.add(group);
      }
      for (const [key, level] of levels) {
        level.group.visible = key === tier;
        if (level.group.visible) for (const update of level.update) update(d);
      }
    },
    dispose() {
      active = false;
      releaseLayers(scene);
      levels.clear();
    },
  };
}
