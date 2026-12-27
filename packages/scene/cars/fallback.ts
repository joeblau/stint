import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  CylinderGeometry,
  DataTexture,
  SphereGeometry,
  SRGBColorSpace,
  TorusGeometry,
  Quaternion,
  Vector3,
} from 'three/webgpu';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { grid } from '@stint/replay-core/catalog';
import { atlasColumns, atlasRows } from './assets';
import { wheels, wheelRadius } from './pose';

/** Every island has the same swatch coordinates as the authored body texture. */
function swatch(geometry: BufferGeometry, index: number) {
  const g = geometry.index ? geometry.toNonIndexed() : geometry;
  const uv = g.getAttribute('uv');
  for (let i = 0; i < uv.count; ++i) uv.setXY(i, (16 + 32 * index) / 512, 480 / 512);
  g.setAttribute('color', new BufferAttribute(new Uint8Array(uv.count * 4).fill(255), 4, true));
  return g;
}

/** The same five instance draws and hard points as the scanned model, with no external dependencies. */
export function buildProceduralCar() {
  const sections: BufferGeometry[] = [];
  function box(x: number, y: number, z: number, w: number, h: number, d: number, paint = 0, angle = 0) {
    const part = new RoundedBoxGeometry(w, h, d, 1, 0.05).rotateX(angle).translate(x, y, z);
    sections.push(swatch(part, paint));
  }
  function brace(a: Vector3, b: Vector3, width = 0.017) {
    const rod = new CylinderGeometry(width, width, a.distanceTo(b), 6);
    const axis = b.clone().sub(a).normalize();
    const normal = new Vector3(0, 1, 0);
    rod.applyQuaternion(new Quaternion().setFromUnitVectors(normal, axis));
    const middle = a.clone().lerp(b, 0.5);
    sections.push(swatch(rod.translate(middle.x, middle.y, middle.z), 3));
  }
  box(0, 0.078, 0.25, 1.51, 0.074, 3.64, 3);
  box(0, 0.34, 0.1, 0.68, 0.52, 3.22);
  box(0, 0.33, -1.86, 0.32, 0.23, 1.67, 0, -0.14);
  box(0, 0.13, -2.54, 1.9, 0.07, 0.54, 3, 0.07);
  box(0, 0.21, -2.4, 1.89, 0.055, 0.29, 2, -0.18);
  box(0, 0.71, 2.14, 1.04, 0.11, 0.41, 1, -0.15);
  box(0, 0.8, 0.87, 0.36, 0.63, 0.94, 0, 0.24);
  box(0, 1.12, 0.54, 0.35, 0.067, 0.12, 10);
  box(0, 0.62, -0.08, 0.58, 0.19, 0.83, 4);
  sections.push(swatch(new SphereGeometry(0.188, 12, 10).translate(0, 0.8, 0.01), 8));
  sections.push(swatch(new TorusGeometry(0.34, 0.022, 6, 20).rotateX(Math.PI / 2).translate(0, 0.95, -0.17), 3));
  brace(new Vector3(0, 0.95, -0.51), new Vector3(0, 0.57, -0.61), 0.025);
  for (const side of [-1, 1]) {
    box(side * 0.566, 0.35, 0.36, 0.43, 0.38, 1.92);
    box(side * 0.77, 0.34, 0.23, 0.035, 0.142, 1.53, 2);
    box(side * 0.923, 0.197, -2.49, 0.055, 0.234, 0.53, 0);
    box(side * 0.522, 0.768, 2.08, 0.04, 0.335, 0.47, 0);
    box(side * 0.184, 0.48, 2.12, 0.048, 0.58, 0.089, 3);
  }
  for (const [x, y, z] of wheels) {
    const end = new Vector3(x * 0.91, y, z);
    for (const offset of [-0.29, 0.29]) brace(new Vector3(x * 0.25, 0.31, z + offset), end);
    brace(new Vector3(x * 0.28, 0.53, z), end);
  }
  const body = mergeGeometries(sections)!;
  const tyre = (width: number) => new CylinderGeometry(wheelRadius, wheelRadius, width, 24).rotateZ(-Math.PI / 2);
  return {
    body,
    front: tyre(0.302),
    rear: tyre(0.402),
    flap: swatch(new BoxGeometry(1.02, 0.103, 0.235).translate(0, -0.048, -0.117), 0),
    led: new BoxGeometry(0.086, 0.123, 0.018).translate(0, 0.35, 2.406),
  };
}

/** A tiny offline atlas preserves team and teammate identity when even the WebP failed. */
export function fallbackPaint() {
  const width = atlasColumns * 16,
    height = atlasRows * 16;
  const bytes = new Uint8Array(width * height * 4);
  grid.forEach(({ color, team }, slot) => {
    const second = grid[slot - 1]?.team === team;
    const base = parseInt(color.slice(1), 16);
    const swatches = [
      base,
      0x1e2432,
      0xf6f7fa,
      0x242631,
      0x10121a,
      0x898d98,
      0xfffdf6,
      0xff2016,
      second ? 0x21c9ff : 0xfff225,
      0x09264d,
      second ? 0xdcff00 : 0x10121a,
    ];
    for (let y = 0; y < 16; ++y)
      for (let x = 0; x < 16; ++x) {
        const tint = y >= 14 ? (swatches[x] ?? base) : base;
        const i = ((Math.floor(slot / atlasColumns) * 16 + y) * width + (slot % atlasColumns) * 16 + x) * 4;
        bytes.set([tint >> 16, (tint >> 8) & 255, tint & 255, 255], i);
      }
  });
  const paint = new DataTexture(bytes, width, height);
  paint.needsUpdate = true;
  paint.colorSpace = SRGBColorSpace;
  return paint;
}

export function fallbackWheel() {
  const map = new DataTexture(new Uint8Array([6, 6, 7, 255]), 1, 1);
  map.needsUpdate = true;
  return map;
}
