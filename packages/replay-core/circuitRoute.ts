export type GeoPoint = { lat: number; lon: number };
const rad = Math.PI / 180;
export const deltaLon = (delta: number) => ((delta + 540) % 360) - 180;

export function validatePoint(p: GeoPoint) {
  if (!p || !(Math.abs(p.lat) <= 85 && Math.abs(p.lon) <= 180) ||
      !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) throw new RangeError("Invalid circuit coordinate");
}

export function scales(latitude: number) {
  const e2 = 0.0066943799901413165;
  const phi = latitude * rad;
  const f = 1 - e2 * Math.sin(phi) ** 2;
  const n = 6378137 * rad / Math.sqrt(f);
  return { east: n * Math.cos(phi), north: n * (1 - e2) / f };
}

export function meters(a: GeoPoint, b: GeoPoint) {
  const { east, north } = scales((a.lat + b.lat) / 2);
  return Math.hypot(deltaLon(b.lon - a.lon) * east, (b.lat - a.lat) * north);
}

export function loop(input: readonly GeoPoint[]) {
  const points: GeoPoint[] = [];
  for (const p of input) {
    validatePoint(p);
    if (!points.length || meters(points.at(-1)!, p) > 1e-6) points.push(p);
  }
  if (points.length && meters(points[0], points.at(-1)!) < 1e-6) points.pop();
  if (points.length < 3) throw new RangeError("Circuit needs at least three distinct points");
  return points;
}

export class CircuitRoute {
  readonly points: GeoPoint[];
  readonly distances: Float64Array;
  readonly length: number;
  constructor(input: readonly GeoPoint[]) {
    this.points = loop(input);
    this.points.push(this.points[0]);
    this.distances = new Float64Array(this.points.length);
    for (let i = 1; i < this.points.length; i++) {
      this.distances[i] = this.distances[i-1] + meters(this.points[i-1], this.points[i]);
    }
    this.length = this.distances.at(-1)!;
  }

  point(distance: number): GeoPoint {
    const d = (distance % this.length + this.length) % this.length;
    let lo = 0, hi = this.points.length - 1;
    while (lo + 1 < hi) {
      const m = (lo + hi) >> 1;
      if (this.distances[m] <= d) lo = m;
      else hi = m;
    }
    const t = (d - this.distances[lo]) / Math.max(0.0001, this.distances[hi] - this.distances[lo]);
    const a = this.points[lo], b = this.points[hi];
    return { lat: a.lat + t * (b.lat-a.lat), lon: deltaLon(a.lon + t * deltaLon(b.lon - a.lon)) };
  }

  sectors(count = 3) {
    if (!Number.isSafeInteger(count) || count <= 0) throw new RangeError("Invalid sector count");
    let i = 1;
    return Array.from({ length: count }, (_, k) => {
      const start = k * this.length / count, end = (k+1) * this.length / count;
      const segment = [this.point(start)];
      for (; this.distances[i] < end; i++) if (this.distances[i] > start) segment.push(this.points[i]);
      segment.push(this.point(k+1 === count ? 0 : end));
      return segment;
    });
  }

  project(p: GeoPoint, hint?: number) {
    validatePoint(p);
    const { east, north } = scales(p.lat);
    const n = this.points.length - 1;
    let best = Infinity, index = 0, distance = 0, lateral = 0;
    const consider = (i: number) => {
      const a = this.points[i], b = this.points[i+1];
      const x = deltaLon(p.lon - a.lon) * east, y = (p.lat - a.lat) * north;
      const dx = deltaLon(b.lon - a.lon) * east, dy = (b.lat - a.lat) * north;
      const len2 = dx*dx + dy*dy;
      const t = Math.min(1, Math.max(0, (x*dx + y*dy) / len2));
      const sq = (x-t*dx)**2 + (y-t*dy)**2;
      if (sq < best) {
        best = sq;
        index = i;
        distance = this.distances[i] + t * (this.distances[i+1] - this.distances[i]);
        lateral = (x*dy - y*dx) / Math.sqrt(len2);
      }
    };
    if (hint != null && Number.isInteger(hint) && hint >= 0 && hint < n && n > 81) {
      for (let i = hint-40; i <= hint+40; i++) consider((i+n)%n);
    }
    if (best >= 3600) for (let i = 0; i < n; i++) consider(i);
    return { index, distance, lateral };
  }
}
