import type { Track } from '@stint/replay-core/types';
import { toGeo, wrapDistance } from '@stint/replay-core/road';
import { mapFlight, wrap, type GeoCamera } from './flight';

type Point = { x: number; z: number };
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.z - b.z);
const knot = (a: Point, b: Point) => Math.max(.001, Math.sqrt(distance(a, b)));
function lerp(a: Point, b: Point, t: number) {
  return { x: a.x + t * (b.x - a.x), z: a.z + t * (b.z - a.z) };
}

/** Closed centripetal Catmull-Rom in the WGS-84 survey's tangent plane. */
export function resample(input: Point[], step = 4) {
  const points = input.filter((p, i) => !i || distance(input[i - 1], p) > .001);
  if (points.length && distance(points[0], points.at(-1)!) < .001) points.pop();
  if (points.length < 3 || !(step > 0)) throw new Error('Invalid circuit route');
  const n = points.length;
  const dense = [points[0]];
  const stations = [0];
  for (let i = 0; i < n; i++) {
    const a = points[(i + n - 1) % n], b = points[i], c = points[(i + 1) % n], d = points[(i + 2) % n];
    const ab = knot(a, b), bc = knot(b, c), cd = knot(c, d);
    const count = Math.max(2, Math.ceil(distance(b, c) * 2 / step));
    for (let j = 1; j <= count; j++) {
      const u = j / count, t = bc * u;
      const e = lerp(a, b, (ab + t) / ab), f = lerp(b, c, u), g = lerp(c, d, (t - bc) / cd);
      const p = lerp(lerp(e, f, (ab + t) / (ab + bc)), lerp(f, g, t / (bc + cd)), u);
      stations.push(stations.at(-1)! + distance(dense.at(-1)!, p));
      dense.push(p);
    }
  }
  const length = stations.at(-1)!;
  const count = Math.ceil(length / step);
  let j = 1;
  const samples = Array.from({ length: count }, (_, i) => {
    const s = i * length / count;
    while (stations[j] < s) j++;
    return lerp(dense[j - 1], dense[j], (s - stations[j - 1]) / (stations[j] - stations[j - 1]));
  });
  function point(s: number) {
    const u = wrapDistance(s, length) * count / length;
    const i = Math.floor(u);
    return lerp(samples[i % count], samples[(i + 1) % count], u - i);
  }
  function heading(s: number) {
    let previous = 0, sum = 0;
    for (let offset = -200; offset <= 200; offset += 20) {
      const a = point(s + offset - 2), b = point(s + offset + 2);
      const bearing = Math.atan2(b.x - a.x, a.z - b.z) * 180 / Math.PI;
      previous += wrap(bearing - previous);
      sum += previous;
    }
    return wrap(sum / 21);
  }
  return { length, point, heading, samples };
}

export class TrackFlyover {
  readonly route: ReturnType<typeof resample>;
  readonly overview: GeoCamera;
  readonly final: GeoCamera;
  readonly duration: number;
  readonly lapDuration: number;

  constructor(readonly track: Track) {
    this.route = resample(track.points);
    this.lapDuration = this.route.length / 20;
    this.duration = 2.5 + this.lapDuration + 5;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const { x, z } of track.points) {
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      z0 = Math.min(z0, z);
      z1 = Math.max(z1, z);
    }
    const [lon, lat] = toGeo(track, (x0 + x1) / 2, (z0 + z1) / 2);
    const ns = (z1 - z0) / track.origin.latMetersPerDeg * 111_320;
    const ew = (x1 - x0) / track.origin.lonMetersPerDeg * 111_320 * Math.cos(lat * Math.PI / 180);
    const distance = Math.max(3000, Math.max(ns, ew) * 1.9 + 800);
    const heading = this.route.heading(0);
    this.overview = { lat, lon, distance, pitch: 45, heading };
    this.final = { lat, lon, distance: .9 * distance, pitch: 35, heading: (heading + 450) % 360 };
  }

  at(seconds: number, start: GeoCamera, clearanceLimited = false) {
    if (seconds < 2.5) return mapFlight(start, this.overview, seconds / 2.5);
    const lap = seconds - 2.5;
    const s = Math.min(this.route.length, lap * 20);
    const { x, z } = this.route.point(s + 35);
    const [lon, lat] = toGeo(this.track, x, z);
    const chase = { lat, lon, pitch: 55, heading: this.route.heading(s), distance: clearanceLimited ? 100 : 10 };
    if (lap < 3) return mapFlight(this.overview, chase, lap / 3);
    if (lap < this.lapDuration) return chase;
    return mapFlight(chase, this.final, (lap - this.lapDuration) / 5);
  }
}

const cache = new WeakMap<Track, TrackFlyover>();
export function trackFlyover(track: Track) {
  let tour = cache.get(track);
  if (!tour) cache.set(track, tour = new TrackFlyover(track));
  return tour;
}
