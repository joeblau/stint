import type { Driver } from "../types";

export interface GeoPoint {
  latitude: number;
  longitude: number;
}
export interface PositionSample extends GeoPoint {
  time: number;
  heading: number;
  speedKPH?: number | null;
  throttle?: number | null;
  brake?: number | null;
  gear?: number | null;
  rpm?: number | null;
  drs?: boolean | null;
  racePosition?: number | null;
  gapToLeader?: number | null;
}
export interface Recording {
  driver: Driver;
  samples: PositionSample[];
  gridPosition?: number;
  stints?: { startLap: number; compound: string }[];
  pitStops?: { lap: number; entryTime: number; exitTime: number; stationary?: number }[];
}
export interface RaceData {
  version: number;
  title: string;
  circuit: GeoPoint[];
  recordings: Recording[];
  totalLaps?: number;
  startDate?: number | string;
  trajectoryVersion?: number;
}

export const rad = Math.PI / 180;
export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
export const wrap = (a: number) => a - 360 * Math.floor(a / 360);
export const angle = (a: number) => wrap(a + 180) - 180;
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const ease = (t: number) => t * t * (3 - 2 * t);
export const same = (a: GeoPoint, b: GeoPoint) => a.latitude === b.latitude && a.longitude === b.longitude;
export function meters(a: GeoPoint, b: GeoPoint) {
  const mid = 0.5 * (a.latitude + b.latitude) * rad;
  const d = 1 - 0.0066943799901413165 * Math.sin(mid) ** 2;
  const dx = (angle(a.longitude - b.longitude) * rad * 6378137 * Math.cos(mid)) / Math.sqrt(d);
  const dy = ((a.latitude - b.latitude) * rad * 6335439.32729282) / d ** 1.5;
  return Math.hypot(dx, dy);
}

/** Native imports insert a synthetic zero-time fix to satisfy the wire format. */
export function movingStartDelay(samples: PositionSample[]) {
  const [a, b] = samples;
  return b &&
    a.time === 0 &&
    a.speedKPH == null &&
    a.racePosition == null &&
    same(a, b) &&
    b.time > 1 &&
    (b.speedKPH ?? 0) > 5
    ? b.time
    : 0;
}
