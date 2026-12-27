import type { Track } from '@stint/replay-core/types';
import { Batch } from './mesh';
import { localSurface, sectorColors } from './document';
import type { Coordinate } from './surface';

export const tolerances = { full: 0, fine: 0.03, medium: 0.15, coarse: 0.75 };
export type Tier = keyof typeof tolerances;
export function tierFor(ppm: number, dpr: number): Tier {
  const mpp = 1 / Math.max(ppm * dpr, 1e-9);
  return mpp <= 0.08 ? 'full' : mpp <= 0.35 ? 'fine' : mpp <= 1.8 ? 'medium' : 'coarse';
}

export function simplify(path: Coordinate[], tolerance: number) {
  const last = path.length - 1;
  if (!tolerance || last < 2) return path;
  const [x0, z0] = path[0];
  const closed = x0 === path[last][0] && z0 === path[last][1];
  const keep = new Uint8Array(path.length);
  keep[0] = keep[last] = 1;
  const pending: number[] = [];
  if (closed) {
    let far = 1,
      distance = 0;
    for (let i = 1; i < last; i++) {
      const d = (x0 - path[i][0]) ** 2 + (z0 - path[i][1]) ** 2;
      if (d > distance) {
        distance = d;
        far = i;
      }
    }
    keep[far] = 1;
    pending.push(0, far, far, last);
  } else pending.push(0, last);
  while (pending.length) {
    const end = pending.pop()!,
      start = pending.pop()!;
    const [x, z] = path[start],
      dx = path[end][0] - x,
      dz = path[end][1] - z,
      length2 = dx * dx + dz * dz || 1;
    let best = tolerance * tolerance,
      pivot = -1;
    for (let i = start + 1; i < end; i++) {
      const rx = path[i][0] - x,
        rz = path[i][1] - z;
      const t = Math.min(1, Math.max(0, (rx * dx + rz * dz) / length2));
      const d = (rx - t * dx) ** 2 + (rz - t * dz) ** 2;
      if (d > best) {
        best = d;
        pivot = i;
      }
    }
    if (pivot > 0) {
      keep[pivot] = 1;
      pending.push(start, pivot, pivot, end);
    }
  }
  const result = path.filter((_, i) => keep[i]);
  return closed && result.length < 4 ? path : result;
}

export function compileSurface(track: Track, json: unknown) {
  const { polygons, lines } = localSurface(track, json);
  const compile = (tol: number) => {
    const asphalt = new Batch(),
      kerbs = new Batch(),
      edges = new Batch();
    for (const rings of polygons)
      asphalt.polygon(
        rings.map((r) => simplify(r, tol)),
        '#303030',
      );
    for (const line of lines) {
      const path = simplify(line.points, tol);
      if (line.kind === 'kerb') kerbs.stroke(path, '#E62121', line.strokePixels, 0, 0, 2, true);
      else
        edges.stroke(
          path,
          (sectorColors[line.sector - 1] ?? '#F2F2F2') as `#${string}`,
          line.strokePixels,
          0,
          0,
          0,
          true,
        );
    }
    return { asphalt: asphalt.finish(), kerbs: kerbs.finish(), edges: edges.finish() };
  };
  return {
    full: compile(0),
    fine: compile(tolerances.fine),
    medium: compile(tolerances.medium),
    coarse: compile(tolerances.coarse),
  };
}
export type Survey = ReturnType<typeof compileSurface>;
