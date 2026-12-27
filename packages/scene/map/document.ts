import { circuits } from '@stint/replay-core/catalog';
import { toGeo, toLocal } from '@stint/replay-core/road';
import type { Track } from '@stint/replay-core/types';
import type { Coordinate } from './surface';

export class SurfaceError extends Error {
  constructor(readonly kind: 'document' | 'feature' | 'coordinate' | 'styling') {
    super('Invalid circuit surface ' + kind);
  }
}
export interface Edge {
  kind: 'sector_edge' | 'road_edge' | 'kerb';
  points: Coordinate[];
  weak: boolean;
  strokePixels: number;
  sector: number;
}
export interface CircuitEdgeDocument {
  polygons: Coordinate[][][];
  lines: Edge[];
}
const record = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === 'object' && !Array.isArray(x);
const real = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
function line(value: unknown, closed = false): Coordinate[] {
  if (
    !Array.isArray(value) ||
    value.length < (closed ? 4 : 2) ||
    value.some(
      (p) =>
        !Array.isArray(p) ||
        p.length !== 2 ||
        !real(p[0]) ||
        !real(p[1]) ||
        Math.abs(p[0]) > 180 ||
        Math.abs(p[1]) > 90,
    )
  )
    throw new SurfaceError('coordinate');
  if (closed && (value[0][0] !== value.at(-1)[0] || value[0][1] !== value.at(-1)[1]))
    throw new SurfaceError('coordinate');
  return value;
}

export const sectorColors = ['#00FFFF', '#FF00FF', '#FFFF00'];
export function decodeSurface(value: unknown): CircuitEdgeDocument {
  if (
    !record(value) ||
    value.type !== 'FeatureCollection' ||
    !Array.isArray(value.features) ||
    !value.features.length
  )
    throw new SurfaceError('document');
  const polygons: Coordinate[][][] = [],
    lines: Edge[] = [];
  const review = record(value.metadata) && value.metadata.kerbReview;
  const curbs = record(review) ? review.curbs : undefined;
  const expected = new Set<string>(),
    seen = new Set<string>();
  if (curbs !== undefined) {
    if (!Array.isArray(curbs)) throw new SurfaceError('document');
    for (const curb of curbs) {
      if (!record(curb) || typeof curb.id !== 'string' || !curb.id) throw new SurfaceError('document');
      expected.add(curb.id);
    }
  }
  for (const f of value.features) {
    if (!record(f) || f.type !== 'Feature' || !record(f.geometry) || !record(f.properties))
      throw new SurfaceError('feature');
    const { properties: p, geometry: g } = f;
    const { kind, strokeUnits, strokePixels, confidence, weak, edgeSide, sector } = p;
    if (kind !== 'sector_edge' && ('sector' in p || 'color' in p)) throw new SurfaceError('styling');
    if (kind === 'road_surface') {
      if (g.type !== 'Polygon' || !Array.isArray(g.coordinates) || !g.coordinates.length)
        throw new SurfaceError('feature');
      polygons.push(g.coordinates.map((ring) => line(ring, true)));
      continue;
    }
    if (g.type !== 'LineString' || (kind !== 'road_edge' && kind !== 'sector_edge' && kind !== 'kerb'))
      throw new SurfaceError('feature');
    if (
      strokeUnits !== 'screen-pixels' ||
      !real(strokePixels) ||
      strokePixels <= 0 ||
      strokePixels > 8 ||
      !real(confidence) ||
      confidence < 0 ||
      confidence > 1 ||
      typeof weak !== 'boolean' ||
      (edgeSide !== 'inner' && edgeSide !== 'outer')
    )
      throw new SurfaceError('styling');
    if (
      kind === 'sector_edge' &&
      (!real(sector) ||
        ![1, 2, 3].includes(sector) ||
        p.color !== sectorColors[sector - 1] ||
        typeof p.timingSource !== 'string' ||
        !p.timingSource.startsWith('https://') ||
        !Number.isInteger(p.timingYear))
    )
      throw new SurfaceError('styling');
    if (kind === 'kerb') {
      if (!weak || confidence > 0.3) throw new SurfaceError('styling');
      if (curbs !== undefined) {
        if (typeof p.reviewID !== 'string' || !expected.has(p.reviewID)) throw new SurfaceError('styling');
        seen.add(p.reviewID);
      }
    }
    lines.push({
      kind,
      strokePixels,
      points: line(g.coordinates),
      weak: weak || confidence < 0.4,
      sector: Number(sector) || 0,
    });
  }
  if (seen.size !== expected.size) throw new SurfaceError('styling');
  return { polygons, lines };
}

/** Both renderers consume the same validated geometry in replay meters. */
export function localSurface(track: Track, value: unknown): CircuitEdgeDocument {
  const doc = decodeSurface(value);
  const local = (points: Coordinate[]) => points.map(([lon, lat]) => toLocal(track, lon, lat));
  return {
    polygons: doc.polygons.map((poly) => poly.map(local)),
    lines: doc.lines.map((edge) => ({ ...edge, points: local(edge.points) })),
  };
}

/** Average on the unit sphere so a path straddling 180° stays near the dateline. */
export function resolveCircuitID(preferred: string | null | undefined, points: readonly Coordinate[]) {
  if (preferred && circuits.some((c) => c.id === preferred)) return preferred;
  const radians = Math.PI / 180,
    count = Math.min(points.length, 64);
  let x = 0,
    y = 0,
    z = 0;
  for (let i = 0; i < count; i++) {
    const [lon, lat] = points[Math.floor((i * points.length) / count)];
    x += Math.cos(lat * radians) * Math.cos(lon * radians);
    y += Math.cos(lat * radians) * Math.sin(lon * radians);
    z += Math.sin(lat * radians);
  }
  const length = Math.hypot(x, y, z);
  if (!(length > 1e-9)) return null;
  let closest: string | null = null,
    best = 5000;
  for (const c of circuits) {
    const dot =
      z * Math.sin(c.lat * radians) +
      Math.cos(c.lat * radians) * (x * Math.cos(c.lon * radians) + y * Math.sin(c.lon * radians));
    const distance = 6_371_000 * Math.acos(Math.min(1, Math.max(-1, dot / length)));
    if (distance < best) {
      closest = c.id;
      best = distance;
    }
  }
  return closest;
}

/** A replay can have its own name and local origin. Use a catalog ID for
 * assets only, keeping all geometry in the replay's coordinate system. */
export function mapSource(track: Track) {
  let id = resolveCircuitID(track.id, []);
  if (!id) {
    const count = Math.min(64, track.points.length);
    const path = track.geographicOutline?.length ? track.geographicOutline :
      Array.from({ length: count }, (_, i) => {
        const p = track.points[Math.floor((i * track.points.length) / count)];
        return toGeo(track, p.x, p.z);
      });
    id = resolveCircuitID(null, path);
  }
  return id ? { id, origin: track.origin, rebase: id !== track.id } : null;
}
