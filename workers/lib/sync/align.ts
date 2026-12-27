import { toGeo } from "@stint/replay-core/road";
import type { Track } from "@stint/replay-core/types";
import type { Row } from "./schema";

export type Point = { x: number; y: number };
export type Geo = { latitude: number; longitude: number };
export function outline(track: Track & { geographicOutline?: [number, number][] }): Geo[] {
  return (track.geographicOutline ?? track.points.map((p) => toGeo(track, p.x, p.z))).map(
    ([longitude, latitude]) => ({ latitude, longitude }),
  );
}
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const sub = (a: Point, b: Point) => ({ x: a.x - b.x, y: a.y - b.y });
const rotate = (r: Point, p: Point, c: Point = { x: 0, y: 0 }) => ({
  x: c.x + r.x * p.x - r.y * p.y,
  y: c.y + r.y * p.x + r.x * p.y,
});
function center(points: Point[]) {
  let x = 0,
    y = 0;
  for (const p of points) {
    x += p.x;
    y += p.y;
  }
  return { x: x / points.length, y: y / points.length };
}
function resample(points: Point[], count: number) {
  const arc = new Float64Array(points.length + 1);
  for (let i = 0; i < points.length; i++) arc[i + 1] = arc[i] + distance(points[i], points[(i + 1) % points.length]);
  const length = arc[points.length];
  if (!(length > 1 && Number.isFinite(length))) throw Error("Empty OpenF1 circuit trace.");
  let i = 0;
  return Array.from({ length: count }, (_, k) => {
    const d = (k / count) * length;
    while (i + 1 < points.length && arc[i + 1] < d) i++;
    const t = (d - arc[i]) / Math.max(1e-6, arc[i + 1] - arc[i]),
      a = points[i],
      b = points[(i + 1) % points.length];
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  });
}
function closest(p: Point, poly: Point[]) {
  let d2 = Infinity,
    x = 0,
    y = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i],
      b = poly[(i + 1) % poly.length],
      dx = b.x - a.x,
      dy = b.y - a.y,
      len = dx * dx + dy * dy;
    const t = len < 1e-9 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len));
    const qx = a.x + t * dx,
      qy = a.y + t * dy,
      dist = (p.x - qx) ** 2 + (p.y - qy) ** 2;
    if (dist < d2) {
      d2 = dist;
      x = qx;
      y = qy;
    }
  }
  return { x, y, distance: Math.sqrt(d2) };
}
export function metersPerDegree(latitude: number) {
  const a = 6378137,
    e2 = 0.0066943799901413165,
    rad = Math.PI / 180,
    d = 1 - e2 * Math.sin(latitude * rad) ** 2;
  return { x: (a / Math.sqrt(d)) * Math.cos(latitude * rad) * rad, y: ((a * (1 - e2)) / d ** 1.5) * rad };
}
/** Fit a rotation plus uniform scale. Reversing the sample order is permitted,
 * mirroring the geography is not. Refine against segments, not survey vertices. */
export function fit(lap: Point[], circuit: Geo[]) {
  if (lap.length < 20 || circuit.length < 3 || lap.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y)))
    throw Error("Insufficient OpenF1 locations.");
  const origin = center(circuit.map((p) => ({ x: p.longitude, y: p.latitude }))),
    scale = metersPerDegree(origin.y);
  const target = circuit.map((p) => ({
    x: (p.longitude - origin.x) * scale.x,
    y: (p.latitude - origin.y) * scale.y,
  }));
  const n = 256,
    source = resample(lap, n),
    dest = resample(target, n),
    from = center(source);
  let to = center(dest);
  const a = source.map((p) => sub(p, from)),
    b = dest.map((p) => sub(p, to));
  const den = a.reduce((sum, p) => sum + p.x * p.x + p.y * p.y, 0);
  if (!(den > 1)) throw Error("Empty OpenF1 circuit trace.");
  let rms = Infinity,
    r = { x: 0, y: 0 };
  for (const direction of [1, -1])
    for (let offset = 0; offset < n; offset++) {
      let dot = 0,
        cross = 0,
        error = 0;
      for (let i = 0; i < n; i++) {
        const p = a[i],
          q = b[(offset + direction * i + n) % n];
        dot += p.x * q.x + p.y * q.y;
        cross += p.x * q.y - p.y * q.x;
      }
      const rot = { x: dot / den, y: cross / den };
      for (let i = 0; i < n; i++) {
        const p = rotate(rot, a[i]),
          q = b[(offset + direction * i + n) % n];
        error += (p.x - q.x) ** 2 + (p.y - q.y) ** 2;
      }
      if (Math.sqrt(error / n) < rms) {
        rms = Math.sqrt(error / n);
        r = rot;
      }
    }
  const poly = resample(target, 512);
  let rotation = r,
    translation = to;
  const mapped = (p: Point) => rotate(rotation, sub(p, from), translation);
  for (let iter = 0; iter < 15; iter++) {
    const points = lap.map(mapped),
      nearest = points.map((p) => closest(p, poly));
    const threshold =
      iter < 2
        ? Infinity
        : Math.max(8, nearest.map((p) => p.distance).sort((a, b) => a - b)[Math.floor(lap.length * 0.95)]);
    const valid = points.filter((_, i) => nearest[i].distance <= threshold);
    if (valid.length < 20) break;
    const src = center(valid),
      dst = center(nearest.filter((p) => p.distance <= threshold));
    let dot = 0,
      cross = 0,
      norm = 0;
    for (let i = 0; i < points.length; i++)
      if (nearest[i].distance <= threshold) {
        const p = sub(points[i], src),
          q = sub(nearest[i], dst);
        dot += p.x * q.x + p.y * q.y;
        cross += p.x * q.y - p.y * q.x;
        norm += p.x * p.x + p.y * p.y;
      }
    const step = { x: dot / norm, y: cross / norm },
      mag = Math.hypot(step.x, step.y);
    if (!(norm > 1e-6 && mag > 0.5 && mag < 2)) break;
    rotation = rotate(step, rotation);
    translation = rotate(step, sub(translation, src), dst);
    if (points.every((p) => distance(p, rotate(step, sub(p, src), dst)) < 0.005)) break;
  }
  const finalRMS = Math.sqrt(lap.reduce((sum, p) => sum + closest(mapped(p), poly).distance ** 2, 0) / lap.length);
  if (finalRMS < rms) {
    rms = finalRMS;
    r = rotation;
    to = translation;
  }
  if (!(rms < 50 && Math.hypot(r.x, r.y) > 0.001))
    throw Error("OpenF1’s circuit trace doesn’t match this map closely enough to replay.");
  return {
    rms,
    point(p: Point) {
      const q = rotate(r, sub(p, from), to);
      return { longitude: origin.x + q.x / scale.x, latitude: origin.y + q.y / scale.y };
    },
  };
}
export const minCalibrationLapSeconds = 20;
export const maxCalibrationLapSeconds = 300;

type RouteProjection = {
  origin: Point;
  scale: Point;
  poly: Point[];
};
const routeCache = new WeakMap<Geo[], RouteProjection>();
function projectCircuit(circuit: Geo[]): RouteProjection {
  const cached = routeCache.get(circuit);
  if (cached) return cached;
  if (circuit.length < 3) throw Error("Insufficient OpenF1 locations.");
  const origin = center(circuit.map((p) => ({ x: p.longitude, y: p.latitude }))),
    scale = metersPerDegree(origin.y);
  const target = circuit.map((p) => ({
    x: (p.longitude - origin.x) * scale.x,
    y: (p.latitude - origin.y) * scale.y,
  }));
  const projection = { origin, scale, poly: resample(target, 512) };
  routeCache.set(circuit, projection);
  return projection;
}
function sortedByDate(locations: Row[]): Row[] {
  for (let i = 1; i < locations.length; i++) {
    if (locations[i].date < locations[i - 1].date) return locations.slice().sort((a, b) => a.date - b.date);
  }
  return locations;
}
function lowerBound(locations: Row[], date: number): number {
  let lo = 0,
    hi = locations.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (locations[mid].date < date) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
function lapBounds(laps: Row[]) {
  let start = Infinity,
    end = -Infinity;
  for (const l of laps) {
    if (l.dateStart != null && l.dateStart < start) start = l.dateStart;
    if (l.dateStart && l.lapDuration! > 0) {
      const lapEnd = l.dateStart + l.lapDuration!;
      if (lapEnd > end) end = lapEnd;
    }
  }
  return { start, end };
}
export function isCalibrationLap(lap: Row): boolean {
  return (
    lap.lapNumber >= 2 &&
    !lap.isPitOutLap &&
    Number.isFinite(lap.dateStart) &&
    lap.dateStart > 0 &&
    Number.isFinite(lap.lapDuration) &&
    lap.lapDuration! > minCalibrationLapSeconds &&
    lap.lapDuration! < maxCalibrationLapSeconds
  );
}
export function calibrationCandidates(laps: Row[]): Row[] {
  return laps
    .filter(isCalibrationLap)
    .sort(
      (a, b) =>
        a.lapDuration! - b.lapDuration! ||
        a.lapNumber - b.lapNumber ||
        (a.driverNumber ?? 0) - (b.driverNumber ?? 0),
    );
}
function extractCleanLapPoints(sorted: Row[], lap: Row): Row[] | undefined {
  const end = lap.dateStart + lap.lapDuration!;
  const points: Row[] = [];
  for (let i = lowerBound(sorted, lap.dateStart); i < sorted.length && sorted[i].date <= end; i++) {
    points.push(sorted[i]);
  }
  if (
    points.length < 40 ||
    points[0].date - lap.dateStart >= 2 ||
    end - points[points.length - 1].date >= 2 ||
    points.some((p, i) => i && p.date - points[i - 1].date >= 5)
  )
    return;
  const steps = points
    .slice(1)
    .map((p, i) => distance(p, points[i]))
    .sort((a, b) => a - b);
  let totalStep = 0;
  for (const s of steps) totalStep += s;
  if (steps[steps.length - 1] > Math.max(steps[Math.floor(steps.length * 0.9)] * 6, totalStep * 0.08)) return;
  return points;
}
export function routeResidual(
  points: Point[],
  transform: ReturnType<typeof fit>,
  circuit: Geo[],
  trimFraction = 1,
): number {
  if (!points.length) return Infinity;
  const { origin, scale, poly } = projectCircuit(circuit);
  const distances: number[] = [];
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return Infinity;
    const geo = transform.point(p);
    if (
      !Number.isFinite(geo.latitude) ||
      !Number.isFinite(geo.longitude) ||
      Math.abs(geo.latitude) > 85 ||
      Math.abs(geo.longitude) > 180
    )
      return Infinity;
    const local = {
      x: (geo.longitude - origin.x) * scale.x,
      y: (geo.latitude - origin.y) * scale.y,
    };
    distances.push(closest(local, poly).distance);
  }
  if (trimFraction < 1 && distances.length >= 10) {
    distances.sort((a, b) => a - b);
    const keep = Math.max(1, Math.floor(distances.length * trimFraction));
    let sumSq = 0;
    for (let i = 0; i < keep; i++) sumSq += distances[i] ** 2;
    return Math.sqrt(sumSq / keep);
  }
  let sumSq = 0;
  for (const d of distances) sumSq += d ** 2;
  return Math.sqrt(sumSq / distances.length);
}
export function validateDriverAlignment(
  locations: Row[],
  laps: Row[],
  transform: ReturnType<typeof fit>,
  circuit: Geo[],
  maxRms?: number,
): boolean {
  if (maxRms == null && !(transform.rms >= 0 && transform.rms < 50)) return false;
  const limit = maxRms ?? Math.min(50, Math.max(25, transform.rms * 5));
  if (!(limit > 0 && Number.isFinite(limit)) || !locations.length || circuit.length < 3) return false;
  const sorted = sortedByDate(locations);
  const completeLaps: Row[][] = [];
  for (const lap of laps) {
    if (!isCalibrationLap(lap)) continue;
    const points = extractCleanLapPoints(sorted, lap);
    if (points) completeLaps.push(points);
  }
  if (completeLaps.length > 0) {
    const selected =
      completeLaps.length <= 12
        ? completeLaps
        : Array.from({ length: 12 }, (_, i) => completeLaps[Math.floor((i * (completeLaps.length - 1)) / 11)]);
    for (const points of selected) {
      const rms = routeResidual(points, transform, circuit);
      if (!Number.isFinite(rms) || rms > limit) return false;
    }
    return true;
  }
  const { start, end } = lapBounds(laps);
  let windowPoints: Row[];
  if (Number.isFinite(start + end) && end > start) {
    windowPoints = [];
    for (let i = lowerBound(sorted, start); i < sorted.length && sorted[i].date <= end; i++) {
      windowPoints.push(sorted[i]);
    }
  } else {
    windowPoints = sorted;
  }
  if (windowPoints.length < 2) return false;
  const sampled =
    windowPoints.length <= 512
      ? windowPoints
      : Array.from({ length: 512 }, (_, i) => windowPoints[Math.floor((i * (windowPoints.length - 1)) / 511)]);
  const rms = routeResidual(sampled, transform, circuit, 0.9);
  return Number.isFinite(rms) && rms <= limit;
}
export function coverage(locations: Row[], laps: Row[]) {
  const { start, end } = lapBounds(laps);
  if (
    !Number.isFinite(start + end) ||
    !locations.length ||
    locations[0].date > start + 30 ||
    locations[locations.length - 1].date < end - 30
  )
    return false;
  let prev: number | undefined;
  for (const p of locations) {
    if (p.date < start || p.date > end) continue;
    if (prev != null && p.date - prev > 60) return false;
    prev = p.date;
  }
  return true;
}
export function calibrate(locations: Row[], laps: Row[], circuit: Geo[]) {
  const sorted = sortedByDate(locations);
  let best: ReturnType<typeof fit> | undefined,
    count = 0;
  for (const lap of calibrationCandidates(laps)) {
    const points = extractCleanLapPoints(sorted, lap);
    if (!points) continue;
    try {
      const candidate = fit(points, circuit);
      if (!best || best.rms > candidate.rms) best = candidate;
      if (++count === 5 || best.rms < 1.8) break;
    } catch {
      /* Next complete lap may have better coverage. */
    }
  }
  return best;
}
