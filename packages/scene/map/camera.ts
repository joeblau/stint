import { trackFlyover } from '../camera/flyover';
import { localView, geoCamera } from '../camera/flight';
import type { CarState, Track } from '@stint/replay-core/types';

export type Point = { x: number; y: number };
export type Shape = { width: number; height: number };
export type View = { x: number; z: number; ppm: number; bearing: number; pitch: number };
export type Bounds = { left: number; right: number; top: number; bottom: number };

export const radians = Math.PI / 180;
export const limit = (x: number, low: number, high: number) => Math.min(high, Math.max(low, x));
export const wrapAngle = (angle: number) => angle - 360 * Math.floor((angle + 180) / 360);
const mix = (a: number, b: number, fraction: number) => a + fraction * (b - a);

/** Pixel coordinates after subtracting the HUD. Keep the same fit while it auto-hides. */
export function safeArea({ width, height }: Shape): Bounds {
  const compact = width <= 740;
  const horizontalRail = compact && height <= 670;
  if (height <= 500) {
    return {
      left: Math.min(196, width * 0.235),
      right: width - Math.min(156, width * 0.215),
      top: 54,
      bottom: height - (width < 600 ? 130 : 70),
    };
  }
  if (compact) {
    return {
      left: 12,
      right: width - (horizontalRail ? 12 : 64),
      top: 178,
      bottom: height - (horizontalRail ? 136 : 86),
    };
  }
  return {
    left: width > 1000 ? 266 : 210,
    right: width - (height <= 660 ? 160 : width > 1000 ? 242 : 196),
    top: 86,
    bottom: height - 98,
  };
}

/** Local tangent plane, viewed through the same vertical FOV as the Mercator map.
 * The inverse lets a wheel, drag or pinch keep the point under the finger fixed. */
export class Projection {
  private readonly cos: number;
  private readonly sin: number;
  private readonly cosPitch: number;
  private readonly slope: number;
  readonly cx: number;
  readonly cy: number;
  constructor(
    readonly view: View,
    size: Shape,
  ) {
    this.cx = size.width / 2;
    this.cy = size.height / 2;
    this.cos = Math.cos(radians * view.bearing);
    this.sin = Math.sin(radians * view.bearing);
    this.cosPitch = Math.cos(radians * view.pitch);
    this.slope = Math.sin(radians * view.pitch) / (size.height * 1.5);
  }
  project(x: number, z: number) {
    const dx = x - this.view.x,
      dz = z - this.view.z;
    const depth = dz * this.cos - dx * this.sin;
    const ppm = 1 / (1 / this.view.ppm - depth * this.slope);
    return {
      x: this.cx + ppm * (dx * this.cos + dz * this.sin),
      y: this.cy + ppm * depth * this.cosPitch,
      ppm,
    };
  }
  /** Exact derivative of the perspective projection at a car's GPS fix. */
  tangent(p: Point & {ppm:number}, east: number, south: number) {
    const depth = south * this.cos - east * this.sin;
    return {
      x: p.ppm * (east * this.cos + south * this.sin + (p.x - this.cx) * depth * this.slope),
      y: p.ppm * depth * (this.cosPitch + (p.y - this.cy) * this.slope),
    };
  }
  unproject(x: number, y: number) {
    const dz = (y - this.cy) / Math.max(0.06, this.cosPitch + (y - this.cy) * this.slope);
    const dx = (x - this.cx) * (1 - dz * this.slope);
    return {
      x: this.view.x + (dx * this.cos - dz * this.sin) / this.view.ppm,
      z: this.view.z + (dx * this.sin + dz * this.cos) / this.view.ppm,
    };
  }
}

export function anchor(view: View, size: Shape, from: Point, to: Point, zoom = 1, turn = 0, tilt = 0): View {
  const original = new Projection(view, size).unproject(from.x, from.y);
  const next = {
    ...view,
    ppm: limit(view.ppm * zoom, size.height * 1.5 / 2_000_000, 35),
    bearing: wrapAngle(view.bearing + turn),
    pitch: limit(view.pitch + tilt, 0, 65),
  };
  const changed = new Projection(next, size).unproject(to.x, to.y);
  return { ...next, x: next.x + original.x - changed.x, z: next.z + original.z - changed.z };
}

type GroundPoint = Pick<View, 'x' | 'z'>;
const fits = new WeakMap<Track, { width: number; height: number; angles: Map<number, View> }>();
const outlines = new WeakMap<Track, GroundPoint[]>();

// The maximum of each frustum plane's linear equation lies on the convex
// hull. Keep this small boundary for repeated resize and tilt calculations.
function boundary(track: Track) {
  const known = outlines.get(track);
  if (known) return known;
  const ordered = [...track.points].sort((a, b) => a.x - b.x || a.z - b.z);
  const half = (points: GroundPoint[]) => {
    const path: GroundPoint[] = [];
    for (const c of points) {
      while (path.length >= 2) {
        const a = path[path.length - 2],
          b = path[path.length - 1];
        if ((b.x - a.x) * (c.z - a.z) > (b.z - a.z) * (c.x - a.x)) break;
        path.pop();
      }
      path.push(c);
    }
    path.pop();
    return path;
  };
  const outline = [...half(ordered), ...half(ordered.reverse())];
  outlines.set(track, outline);
  return outline;
}

/**
 * Find an overview that fits the whole projected track, even with pitch and unequal
 * side panels. Solving the four frustum planes directly keeps tight street courses
 * fully visible. A gentle preference for north-up avoids arbitrary 180° flips.
 */
export function fitTrack(track: Track, size: Shape, pitch: number, fixedBearing?: number): View {
  const { width, height } = size;
  let cache = fits.get(track);
  if (!cache || cache.width !== width || cache.height !== height) {
    cache = {width, height, angles: new Map()};
    fits.set(track, cache);
  }
  const known = cache.angles.get(pitch);
  if (fixedBearing === undefined && known) return known;
  const outline = boundary(track);
  const box = safeArea(size);
  const margin = Math.min(44, (box.right - box.left) * 0.1, (box.bottom - box.top) * 0.115);
  const left = box.left + margin - width / 2;
  const right = box.right - margin - width / 2;
  const top = box.top + margin - height / 2;
  const bottom = box.bottom - margin - height / 2;
  const slope = Math.sin(pitch * radians) / (height * 1.5);
  const vertical = Math.cos(pitch * radians);
  const near = bottom / (vertical + slope * bottom);
  const far = top / (vertical + slope * top);
  let result: View = { x: 0, z: 0, ppm: 0.1, pitch, bearing: 0 };
  let best = 0;
  for (let angle = -90; angle <= 90; angle += 5) {
    const bearing = fixedBearing ?? angle;
    const cos = Math.cos(bearing * radians),
      sin = Math.sin(bearing * radians);
    let xlo = Infinity,
      xhi = -Infinity,
      zlo = Infinity,
      zhi = -Infinity;
    for (const point of outline) {
      const x = point.x * cos + point.z * sin;
      const z = point.z * cos - point.x * sin;
      xlo = Math.min(xlo, x + z * slope * left);
      xhi = Math.max(xhi, x + z * slope * right);
      zlo = Math.min(zlo, z);
      zhi = Math.max(zhi, z);
    }
    const horizontal =
      (1 - ((near + far) * slope) / 2) / ((xhi - xlo) / (right - left) - ((zhi + zlo) * slope) / 2);
    const ppm = Math.min(horizontal, (near - far) / (zhi - zlo));
    const score = ppm * (1 - (0.135 * Math.abs(bearing)) / 90);
    if (score > best) {
      best = score;
      const z = (zhi + zlo - (near + far) / ppm) / 2;
      const x = (xhi + xlo - (right + left) * (1 / ppm + z * slope)) / 2;
      result = { x: x * cos - z * sin, z: z * cos + x * sin, ppm, pitch, bearing };
    }
    if (fixedBearing !== undefined) break;
  }
  if (fixedBearing === undefined) cache.angles.set(pitch, result);
  return result;
}

export function interpolateView(start: View, end: View, progress: number): View {
  const p = limit(progress, 0, 1);
  if (!p) return start;
  if (p === 1) return end;
  const t = p * p * p * (p * (p * 6 - 15) + 10);
  // Move the camera center in proportion to the ground span. A linear pan
  // would let the selected driver leave the screen halfway through a zoom.
  const ratio = start.ppm / end.ppm;
  const span = Math.pow(ratio, t);
  const pan = Math.abs(1 - ratio) < 0.001 ? t : (1 - span) / (1 - ratio);
  return {
    x: mix(start.x, end.x, pan),
    z: mix(start.z, end.z, pan),
    ppm: start.ppm / span,
    pitch: mix(start.pitch, end.pitch, t),
    bearing: wrapAngle(start.bearing + wrapAngle(end.bearing - start.bearing) * t),
  };
}

export function followView(car: CarState, bearing: number, tilt: boolean, size: Shape): View {
  const ppm = limit(Math.min(size.width, size.height) / 79, 4.5, 15);
  const lead = tilt ? 12 : 0;
  return {
    x: car.mapX + lead * Math.sin(bearing * radians),
    z: car.mapZ - lead * Math.cos(bearing * radians),
    ppm,
    bearing,
    pitch: tilt ? 56 : 0,
  };
}

export function flyoverDuration(track: Track) {
  return trackFlyover(track).duration;
}

export function flyoverView(track: Track, size: Shape, start: View, _high: View, elapsed: number) {
  if (elapsed <= 0) return start;
  const clearanceLimited = size.height * 1.5 / 10 > 35;
  return localView(track, size.height, trackFlyover(track).at(elapsed, geoCamera(track, size.height, start), clearanceLimited));
}
