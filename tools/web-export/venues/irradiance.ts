import { Mesh, MeshStandardMaterial } from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'meshoptimizer/decoder';
import type { Part } from './glb';

type Surface = Pick<Part, 'name' | 'prototype' | 'material'> & {
  positions: ArrayLike<number>;
  indices: ArrayLike<number>;
};
const asphalt = /Asphalt|PitLane/;

/** Rasterize the static venue into a metric height field. For each ground texel
 * integrate the cosine-weighted solid angle of the surrounding diffuse reflectors.
 * Store one bounce per unit incident illuminance so weather and exposure can change. */
export function bakeIrradiance(parts: Surface[]) {
  let xmin = Infinity,
    zmin = Infinity,
    xmax = -Infinity,
    zmax = -Infinity;
  for (const { name, positions } of parts) {
    if (!asphalt.test(name)) continue;
    for (let i = 0; i < positions.length; i += 3) {
      xmin = Math.min(xmin, positions[i]);
      xmax = Math.max(xmax, positions[i]);
      zmin = Math.min(zmin, positions[i + 2]);
      zmax = Math.max(zmax, positions[i + 2]);
    }
  }
  if (!Number.isFinite(xmin)) throw Error('Venue light bake requires a road');
  xmin -= 60;
  zmin -= 60;
  xmax += 60;
  zmax += 60;
  const cell = Math.max(3, (xmax - xmin) / 384, (zmax - zmin) / 384);
  const width = Math.ceil((xmax - xmin) / cell),
    height = Math.ceil((zmax - zmin) / cell);
  const area = width * height;
  const floor = new Float32Array(area).fill(Infinity),
    top = new Float32Array(area).fill(-Infinity);
  const floorRGB = new Uint8Array(3 * area),
    topRGB = new Uint8Array(3 * area);
  // Linear reflectance of ground beyond the survey.
  for (let i = 0; i < area; i++) floorRGB.set([27, 39, 17], 3 * i);

  for (const { positions, indices, material, prototype } of parts) {
    if (prototype || material.alphaTest || /Fence|Paint|WhiteLine|Grid|LED/.test(material.name)) continue;
    const factor = material.maps?.map ? (asphalt.test(material.name) ? 0.1 : 0.38) : 1;
    const rgb = material.color.map((c) => Math.round(255 * Math.min(0.9, Math.max(0, c * factor))));
    function deposit(x: number, z: number, y: number) {
      if (x < 0 || x >= width || z < 0 || z >= height) return;
      const i = z * width + x;
      if (y <= floor[i]) {
        floor[i] = y;
        floorRGB.set(rgb, 3 * i);
      }
      if (y >= top[i]) {
        top[i] = y;
        topRGB.set(rgb, 3 * i);
      }
    }
    for (let i = 0; i < indices.length; i += 3) {
      const a = 3 * indices[i],
        b = 3 * indices[i + 1],
        c = 3 * indices[i + 2];
      const ax = (positions[a] - xmin) / cell,
        az = (positions[a + 2] - zmin) / cell;
      const bx = (positions[b] - xmin) / cell,
        bz = (positions[b + 2] - zmin) / cell;
      const cx = (positions[c] - xmin) / cell,
        cz = (positions[c + 2] - zmin) / cell;
      const dx = bx - ax,
        dz = bz - az,
        ex = cx - ax,
        ez = cz - az;
      const det = dx * ez - dz * ex;
      // Keep thin walls and barriers that pass between adjacent sample centers.
      if (Math.abs(det) < 1) {
        for (const [x, z, y, u, v, h] of [
          [ax, az, positions[a + 1], bx, bz, positions[b + 1]],
          [bx, bz, positions[b + 1], cx, cz, positions[c + 1]],
          [cx, cz, positions[c + 1], ax, az, positions[a + 1]],
        ]) {
          const steps = Math.max(1, Math.ceil(Math.max(Math.abs(u - x), Math.abs(v - z))));
          for (let k = 0; k <= steps; k++)
            deposit(
              Math.floor(x + ((u - x) * k) / steps),
              Math.floor(z + ((v - z) * k) / steps),
              y + ((h - y) * k) / steps,
            );
        }
      }
      if (Math.abs(det) < 1e-7) continue;
      const right = Math.min(width - 1, Math.floor(Math.max(ax, bx, cx)));
      const bottom = Math.min(height - 1, Math.floor(Math.max(az, bz, cz)));
      for (let z = Math.max(0, Math.floor(Math.min(az, bz, cz))); z <= bottom; z++) {
        for (let x = Math.max(0, Math.floor(Math.min(ax, bx, cx))); x <= right; x++) {
          const px = x + 0.5 - ax,
            pz = z + 0.5 - az;
          const u = (px * ez - pz * ex) / det,
            v = (pz * dx - px * dz) / det;
          if (u >= 0 && v >= 0 && u + v <= 1)
            deposit(x, z, positions[a + 1] * (1 - u - v) + positions[b + 1] * u + positions[c + 1] * v);
        }
      }
    }
  }

  const blob = Buffer.alloc(24 + 7 * area);
  blob.write('SGI1');
  blob.writeUInt16LE(width, 4);
  blob.writeUInt16LE(height, 6);
  for (const [i, value] of [xmin, zmin, cell * width, cell * height].entries())
    blob.writeFloatLE(value, 8 + i * 4);
  const rays = Array.from({ length: 12 }, (_, i) => {
    const angle = ((i + 0.5) * Math.PI) / 6;
    return [1, 2, 4, 8, 16].map((r) => [Math.round(Math.cos(angle) * r), Math.round(Math.sin(angle) * r)]);
  });
  for (let z = 0; z < height; z++)
    for (let x = 0; x < width; x++) {
      const i = z * width + x,
        base = floor[i] + 0.45;
      let occluded = 0,
        red = 0,
        green = 0,
        blue = 0;
      for (const ray of rays) {
        let horizon = 0;
        for (const [dx, dz] of ray) {
          if (x + dx < 0 || z + dz < 0 || x + dx >= width || z + dz >= height) break;
          const j = i + dz * width + dx;
          const rise = top[j] - base;
          if (rise <= 0) continue;
          // Integral of cos(theta) over the horizon slice is sin(elevation)^2.
          const blocked = (rise * rise) / (rise * rise + cell * cell * (dx * dx + dz * dz));
          const visible = Math.max(0, blocked - horizon) / rays.length;
          horizon = Math.max(horizon, blocked);
          occluded += visible;
          red += visible * topRGB[j * 3];
          green += visible * topRGB[j * 3 + 1];
          blue += visible * topRGB[j * 3 + 2];
        }
      }
      const texel = 24 + 4 * i;
      blob[texel] = Math.round(red);
      blob[texel + 1] = Math.round(green);
      blob[texel + 2] = Math.round(blue);
      blob[texel + 3] = Math.round(255 * (1 - occluded));
      for (let c = 0; c < 3; c++)
        blob[24 + 4 * area + 3 * i + c] = Math.round(floorRGB[3 * i + c] * (1 - occluded));
    }
  return blob;
}

/** Older portable archives contain the same final metric geometry as the local
 * exporter. Bake from their verified meshopt streams without requiring Blender. */
export async function bakePackedVenue(paths: string[]) {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const parts: Surface[] = [];
  for (const path of paths) {
    const { scene } = await loader.parseAsync(await Bun.file(path).arrayBuffer(), '');
    for (const node of scene.children) {
      if (
        !(node instanceof Mesh) ||
        !(node.material instanceof MeshStandardMaterial) ||
        node.userData.prototypeKey
      )
        continue;
      const geometry = node.geometry,
        m = node.material;
      parts.push({
        name: node.userData.layer ?? node.name,
        positions: geometry.attributes.position.array,
        indices: geometry.index!.array,
        material: {
          name: m.name,
          color: m.color.toArray(),
          metalness: m.metalness,
          roughness: m.roughness,
          alphaTest: m.alphaTest,
          maps: m.userData.maps,
        },
      });
    }
  }
  return bakeIrradiance(parts);
}
