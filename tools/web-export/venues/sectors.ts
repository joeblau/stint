import type { Part } from './glb';
import type { Bounds } from '../../../packages/scene/terrain/schema';

/** Triangle centroids assign each primitive to one and only one quadrant.
 * Bounds include complete triangles at seams, even when they span sectors. */
export function sectors(parts: Part[]) {
  const bounds: Bounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const part of parts) {
    const v = part.positions;
    for (let i = 0; i < v.length; i += 3) {
      bounds[0] = Math.min(bounds[0], v[i]);
      bounds[1] = Math.min(bounds[1], v[i + 2]);
      bounds[2] = Math.max(bounds[2], v[i]);
      bounds[3] = Math.max(bounds[3], v[i + 2]);
    }
  }
  return bounds;
}

export function splitLayer(parts: Part[]) {
  if (parts.some(p => p.prototype) || parts.reduce((sum, p) => sum + p.indices.length, 0) < 160000) return [parts];
  const [x0, z0, x1, z1] = sectors(parts);
  const chunks: Part[][] = [[], [], [], []];
  for (const part of parts) {
    const v = part.positions, triangles: number[][] = [[], [], [], []];
    for (let i = 0; i < part.indices.length; i += 3) {
      const a = part.indices[i], b = part.indices[i+1], c = part.indices[i+2];
      const east = v[a*3] + v[b*3] + v[c*3] > (x0 + x1) * 1.5;
      const south = v[a*3+2] + v[b*3+2] + v[c*3+2] > (z0 + z1) * 1.5;
      triangles[Number(east) + 2 * Number(south)].push(a,b,c);
    }
    triangles.forEach((vertices, idx) => {
      if (!vertices.length) return;
      const remap = new Map<number, number>();
      const indices = Uint32Array.from(vertices, i => {
        if (!remap.has(i)) remap.set(i, remap.size);
        return remap.get(i)!;
      });
      function copy(stream: Float32Array, width: number) {
        const subset = new Float32Array(width * remap.size);
        for (const [old, next] of remap) {
          for (let k = 0; k < width; k++) subset[next * width + k] = stream[old * width + k];
        }
        return subset;
      }
      chunks[idx].push({ ...part, positions: copy(v, 3), normals: copy(part.normals, 3),
        uv: copy(part.uv, 2), colors: part.colors && copy(part.colors, 4), indices });
    });
  }
  return chunks.filter(chunk => chunk.length);
}
