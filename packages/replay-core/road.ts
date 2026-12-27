import type { RoadPoint, Track } from "./types";

const RAD = Math.PI / 180;
const TAU = 2 * Math.PI;

/** All road distances are meters. A positive offset is to the driver's right.
 * Heading is clockwise from north in degrees. Pitch and bank are radians,
 * positive uphill and right-edge-high. Curvature is positive in a right turn. */
export interface RoadSample extends RoadPoint {
  heading: number;
  pitch: number;
  curvature: number;
  roadHeading: number;
  lateral: number;
  index: number;
  fraction: number;
}

export function wrapDistance(distance: number, length: number) {
  const remainder = distance % length;
  return remainder < 0 ? remainder + length : remainder === 0 ? 0 : remainder;
}

export function toLocal(track: Track, lon: number, lat: number): [x: number, z: number] {
  const origin = track.origin;
  let delta = lon - origin.lon;
  if (delta > 180) delta -= 360;
  if (delta < -180) delta += 360;
  return [delta * origin.lonMetersPerDeg, (origin.lat - lat) * origin.latMetersPerDeg];
}

export function toGeo(track: Track, x: number, z: number): [lon: number, lat: number] {
  const origin = track.origin;
  let lon = origin.lon + x / origin.lonMetersPerDeg;
  if (lon > 180) lon -= 360;
  if (lon < -180) lon += 360;
  return [lon, origin.lat - z / origin.latMetersPerDeg];
}

/** Native Ackermann geometry, with the extra central angle used by venue rigs. */
export function steeringAngles(curvature: number) {
  const limit = 35 * RAD;
  const wheelbase = 2.85;
  const halfTrack = 1.86 / 2;
  const maxBend = Math.tan(limit) / wheelbase;
  const bend = Math.min(maxBend, Math.max(-maxBend, curvature));
  if (!bend) return { frontLeft: 0, frontRight: 0, steering: 0 };
  return {
    frontLeft: -Math.min(limit, Math.max(-limit, Math.atan(wheelbase * bend / (1 + halfTrack * bend)))),
    frontRight: -Math.min(limit, Math.max(-limit, Math.atan(wheelbase * bend / (1 - halfTrack * bend)))),
    steering: -Math.min(limit, Math.max(-limit, Math.atan(3.405 * bend))),
  };
}

type Point = Pick<RoadPoint, "x" | "y" | "z">;
interface Direction { yaw: number; pitch: number; curvature: number }

/** Mirror MiamiRoad's spaced tangent and three-point curvature fit to suppress
 * survey noise. Derive orientation once per station, including at the seam. */
function directions(points: Point[]): Direction[] {
  const count = points.length;
  const radius = Math.min(3, Math.floor(count / 3));
  const reach = Math.min(7, Math.floor(count / 3));
  return points.map((p, i) => {
    const a = points[(i + count - radius) % count];
    const b = points[(i + radius) % count];
    const before = points[(i + count - reach) % count];
    const after = points[(i + reach) % count];
    const dx = b.x - a.x, dz = b.z - a.z;
    const ax = p.x - before.x, ay = p.y - before.y, az = p.z - before.z;
    const bx = after.x - p.x, by = after.y - p.y, bz = after.z - p.z;
    const lengths = Math.hypot(ax, ay, az) * Math.hypot(bx, by, bz) * Math.hypot(ax + bx, ay + by, az + bz);
    return {
      yaw: Math.atan2(dx, -dz),
      pitch: Math.atan2(b.y - a.y, Math.hypot(dx, dz)),
      curvature: 2 * (ax * bz - az * bx) / Math.max(0.001, lengths),
    };
  });
}

function heightAt(p: RoadPoint, offset: number) {
  const edge = offset < 0 ? p.leftY : p.rightY;
  if (edge == null) return p.y + offset * Math.tan(p.bank);
  return p.y + (edge - p.y) * Math.abs(offset) / Math.max(0.5, p.halfWidth);
}

interface Geometry {
  center: Direction[];
  line: Direction[];
  racingPoints: (Point & { lateral: number })[];
}

const cachedGeometry = new WeakMap<Track, Geometry>();

function geometry(track: Track): Geometry {
  const cached = cachedGeometry.get(track);
  if (cached) return cached;
  if (track.points.length < 3 || !(track.length > 0)) throw new Error("Invalid track geometry");
  const center = directions(track.points);
  const racingPoints = track.points.map((point, index) => {
    const limit = Math.max(0, point.halfWidth - 1.30);
    const lateral = Math.min(limit, Math.max(-limit, point.line));
    const yaw = center[index].yaw;
    return {
      x: point.x + Math.cos(yaw) * lateral,
      y: heightAt(point, lateral),
      z: point.z + Math.sin(yaw) * lateral,
      lateral,
    };
  });
  const result = { center, line: directions(racingPoints), racingPoints };
  cachedGeometry.set(track, result);
  return result;
}

function interpolate(a: number, b: number, fraction: number) {
  return a + (b - a) * fraction;
}

function interpolateYaw(a: number, b: number, fraction: number) {
  let delta = b - a;
  if (delta > Math.PI) delta -= TAU;
  if (delta < -Math.PI) delta += TAU;
  return a + delta * fraction;
}

/**
 * Find the preceding station for a wrapped distance. Station spacing varies,
 * so the index must never be derived by multiplying a lap fraction.
 */
export function roadStation(points: readonly RoadPoint[], s: number) {
  let low = 0, high = points.length;
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    if (points[mid].s <= s) low = mid;
    else high = mid;
  }
  return low;
}

/** The last station connects to the first at track.length. */
export function sampleRoad(track: Track, distance: number, offset: number | "line" = 0): RoadSample {
  const { points, length } = track;
  const shape = geometry(track);
  const s = wrapDistance(distance, length);
  const low = roadStation(points, s);
  const next = low + 1 === points.length ? 0 : low + 1;
  const a = points[low], b = points[next];
  const fraction = (s - a.s) / Math.max(1e-6, (next === 0 ? length : b.s) - a.s);
  const roadYaw = interpolateYaw(shape.center[low].yaw, shape.center[next].yaw, fraction);
  const directions = offset === "line" ? shape.line : shape.center;
  const from = directions[low], to = directions[next];
  const yaw = offset === "line" ? interpolateYaw(from.yaw, to.yaw, fraction) : roadYaw;
  const left = shape.racingPoints[low], right = shape.racingPoints[next];
  const line = interpolate(left.lateral, right.lateral, fraction);
  let x: number, y: number, z: number;
  if (offset === "line") {
    x = interpolate(left.x, right.x, fraction);
    y = interpolate(left.y, right.y, fraction);
    z = interpolate(left.z, right.z, fraction);
  } else {
    x = interpolate(a.x, b.x, fraction) + Math.cos(roadYaw) * offset;
    y = interpolate(heightAt(a, offset), heightAt(b, offset), fraction);
    z = interpolate(a.z, b.z, fraction) + Math.sin(roadYaw) * offset;
  }
  return {
    x, y, z, s, line, index: low, fraction, lateral: offset === "line" ? line : offset,
    heading: wrapDistance(yaw / RAD, 360),
    roadHeading: wrapDistance(roadYaw / RAD, 360),
    pitch: interpolate(from.pitch, to.pitch, fraction),
    curvature: interpolate(from.curvature, to.curvature, fraction),
    halfWidth: interpolate(a.halfWidth, b.halfWidth, fraction),
    bank: interpolate(a.bank, b.bank, fraction),
    speed: interpolate(a.speed, b.speed, fraction),
  };
}
