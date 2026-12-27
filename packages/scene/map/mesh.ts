import { Earcut } from 'three/src/extras/Earcut.js';
import { day, night, widths, landKeys, lineKeys, type Atlas } from './atlas';
import type { Coordinate } from './surface';

export type PaletteKey = keyof typeof day;
type Paint = PaletteKey | `#${string}`;
const colors = new Map<string, number[]>();
function linear(hex: string) {
  let rgb = colors.get(hex);
  if (!rgb) {
    rgb = [1, 3, 5].map((offset) => {
      const c = parseInt(hex.slice(offset, offset + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    colors.set(hex, rgb);
  }
  return rgb;
}
export interface Chunk {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  first: number;
  count: number;
}
export interface MeshData {
  position: Float32Array;
  dayColor: Float32Array;
  nightColor: Float32Array;
  index: Uint32Array;
  normal?: Float32Array;
  // Normalized signed miter, signed edge, cumulative arc length.
  axis?: Float32Array;
  // Min pixels, physical width (m), extra casing pixels, dash mode.
  style?: Float32Array;
  chunks: Chunk[];
}

export class Batch {
  private position: number[] = [];
  private dayColor: number[] = [];
  private nightColor: number[] = [];
  private index: number[] = [];
  private normal: number[] = [];
  private axis: number[] = [];
  private style: number[] = [];
  private chunks: Chunk[] = [];
  private vertex(x: number, y: number, z: number, key: Paint) {
    this.position.push(x, y, z);
    this.dayColor.push(...linear(key.startsWith('#') ? key : day[key as PaletteKey]));
    this.nightColor.push(...linear(key.startsWith('#') ? key : night[key as PaletteKey]));
  }
  polygon(rings: Coordinate[][], color: Paint, height = 0) {
    if (!rings.length) return;
    const first = this.position.length / 3;
    const xy: number[] = [],
      holes: number[] = [];
    for (let i = 0; i < rings.length; i++) {
      const ring = rings[i];
      if (i) holes.push(xy.length / 2);
      const closed = ring[0][0] === ring.at(-1)![0] && ring[0][1] === ring.at(-1)![1];
      for (let j = 0; j < ring.length - Number(closed); j++) {
        const [x, z] = ring[j];
        xy.push(x, z);
        this.vertex(x, height, z, color);
        if (height > 0) this.normal.push(0, 1, 0);
      }
    }
    // ENU z is south, reverse earcut's positive winding to face up.
    const triangles = Earcut.triangulate(xy, holes);
    for (let i = 0; i < triangles.length; i += 3)
      this.index.push(first + triangles[i], first + triangles[i + 2], first + triangles[i + 1]);
    if (!height) return;
    for (const [ringIndex, ring] of rings.entries()) {
      // GeoJSON authors need not agree on winding. Courtyard walls face in.
      const area = ring.reduce((sum, [x, z], i) => {
        const [u, v] = ring[(i + 1) % ring.length];
        return sum + x * v - z * u;
      }, 0);
      const outward = (area >= 0 ? 1 : -1) * (ringIndex === 0 ? 1 : -1);
      for (let i = 0; i < ring.length; i++) {
        const [x, z] = ring[i],
          [u, v] = ring[(i + 1) % ring.length];
        if (x === u && z === v) continue;
        const j = this.position.length / 3;
        this.vertex(x, 0, z, 'buildings');
        this.vertex(u, 0, v, 'buildings');
        this.vertex(x, height, z, 'buildings');
        this.vertex(u, height, v, 'buildings');
        const len = Math.hypot(u - x, v - z);
        const nx = ((v - z) * outward) / len,
          nz = ((x - u) * outward) / len;
        for (let vertex = 0; vertex < 4; vertex++) this.normal.push(nx, 0, nz);
        if (outward < 0) this.index.push(j, j + 1, j + 2, j + 2, j + 1, j + 3);
        else this.index.push(j, j + 2, j + 1, j + 2, j + 3, j + 1);
      }
    }
  }
  stroke(path: Coordinate[], key: Paint, px: number, meters = 0, extra = 0, dash = 0, cull = false) {
    const points = path.filter(([x, z], i) => !i || x !== path[i - 1][0] || z !== path[i - 1][1]);
    if (points.length < 2) return;
    const closed = points[0][0] === points.at(-1)![0] && points[0][1] === points.at(-1)![1];
    const tangent = (a: Coordinate, b: Coordinate) => {
      const x = b[0] - a[0],
        z = b[1] - a[1],
        l = Math.hypot(x, z) || 1;
      return [-z / l, x / l];
    };
    let arc = 0,
      chunk: Chunk | undefined;
    for (let i = 0; i < points.length; i++) {
      const [x, z] = points[i];
      const prev = points[i - 1] ?? (closed ? points.at(-2)! : undefined);
      const next = points[i + 1] ?? (closed ? points[1] : undefined);
      if (i) arc += Math.hypot(x - prev![0], z - prev![1]);
      const [ax, az] = prev ? tangent(prev, points[i]) : tangent(points[i], next!);
      const [bx, bz] = next ? tangent(points[i], next) : [ax, az];
      const divisor = Math.max(0.4, 1 + ax * bx + az * bz);
      const j = this.position.length / 3;
      for (const side of [-1, 1]) {
        this.vertex(x, 0, z, key);
        this.axis.push(((ax + bx) / divisor) * side, ((az + bz) / divisor) * side, side, arc);
        this.style.push(px, meters, extra, dash);
      }
      if (i) {
        if (cull) {
          if (!chunk || (dash !== 2 && chunk.count === 48 * 6)) {
            chunk = {
              x0: prev![0],
              x1: prev![0],
              z0: prev![1],
              z1: prev![1],
              first: this.index.length,
              count: 0,
            };
            this.chunks.push(chunk);
          }
          chunk.count += 6;
          chunk.x0 = Math.min(chunk.x0, x);
          chunk.x1 = Math.max(chunk.x1, x);
          chunk.z0 = Math.min(chunk.z0, z);
          chunk.z1 = Math.max(chunk.z1, z);
        }
        this.index.push(j - 2, j - 1, j, j, j - 1, j + 1);
      }
    }
  }
  finish(): MeshData {
    return {
      position: new Float32Array(this.position),
      dayColor: new Float32Array(this.dayColor),
      nightColor: new Float32Array(this.nightColor),
      index: new Uint32Array(this.index),
      normal: this.normal.length ? new Float32Array(this.normal) : undefined,
      axis: this.axis.length ? new Float32Array(this.axis) : undefined,
      style: this.style.length ? new Float32Array(this.style) : undefined,
      chunks: this.chunks,
    };
  }
}

export function compileAtlas(atlas: Atlas) {
  const land = new Batch(),
    strokes = new Batch(),
    buildings = new Batch();
  for (const key of landKeys)
    for (const rings of atlas[key]) {
      land.polygon(rings, key);
      if (key === 'water') for (const ring of rings) strokes.stroke(ring, 'shore', 1);
    }
  for (const key of lineKeys) {
    const [min, width] = widths[key];
    if (key === 'streets' || key === 'avenues')
      for (const path of atlas[key]) strokes.stroke(path, 'border', min, width, 1.6);
    for (const path of atlas[key]) strokes.stroke(path, key, min, width, 0, key === 'rail' ? 1 : 0);
  }
  for (const b of atlas.buildings)
    buildings.polygon(b.rings, 'roofs', Math.min(110, Math.max(0.01, b.height)));
  return {
    land: land.finish(),
    strokes: strokes.finish(),
    buildings: buildings.finish(),
    sources: atlas.sources,
    ortho: atlas.ortho,
  };
}
export type AtlasMesh = ReturnType<typeof compileAtlas>;
export function buffers(meshes: MeshData[]) {
  return meshes.flatMap((mesh) =>
    Object.values(mesh)
      .filter((v) => ArrayBuffer.isView(v))
      .map((v) => v.buffer as ArrayBuffer),
  );
}
