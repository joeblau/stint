/** Latitude and longitude in geographic degrees. Earth is a unit sphere, Y north and Z at Greenwich. */
export interface Location { lat: number; lon: number }
export interface Point3 { x: number; y: number; z: number }

const RADIUS_KM = 6371;
const CRUISE_KPH = 900;
const RAD = Math.PI / 180;

export function unit({ lat, lon }: Location): Point3 {
  const r = Math.cos(lat * RAD);
  return { x: r * Math.sin(lon * RAD), y: Math.sin(lat * RAD), z: r * Math.cos(lon * RAD) };
}

export function location({ x, y, z }: Point3): Location {
  return { lat: Math.atan2(y, Math.hypot(x, z)) / RAD, lon: Math.atan2(x, z) / RAD };
}

const dot = (a: Point3, b: Point3) => a.x * b.x + a.y * b.y + a.z * b.z;
const angle = (a: Point3, b: Point3) => Math.atan2(Math.hypot(
  a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x,
), dot(a, b));

export function distanceKm(a: Location, b: Location): number {
  return angle(unit(a), unit(b)) * RADIUS_KM;
}

export function durationLabel(km: number): string {
  const minutes = Math.round(km / CRUISE_KPH * 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
}

/** Great-circle interpolation. A single parameter drives the plane, camera and trail. */
export function greatCircle(from: Location, to: Location) {
  const a = unit(from);
  const b = unit(to);
  const arc = angle(a, b);
  const km = arc * RADIUS_KM;
  // Near antipodes choose a stable auxiliary pole instead of dividing by sin(pi).
  const end = Math.PI - arc < 1e-7
    ? Math.abs(a.y) < .95 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 }
    : b;
  const d = dot(a, end);
  const dx = end.x - a.x * d;
  const dy = end.y - a.y * d;
  const dz = end.z - a.z * d;
  const len = Math.hypot(dx, dy, dz) || 1;
  function at(t: number): Point3 {
    if (t <= 0) return a;
    if (t >= 1) return b;
    if (arc < 1e-12) return a;
    const ca = Math.cos(arc * t);
    const sa = Math.sin(arc * t) / len;
    return { x: a.x * ca + dx * sa, y: a.y * ca + dy * sa, z: a.z * ca + dz * sa };
  }
  return { at, arc, km, seconds: km < .001 ? 0 : Math.max(3, km / CRUISE_KPH) };
}

export type Leg = ReturnType<typeof greatCircle>;

/** View-space basis shared by the shader, the pointer controller and route projection. */
export function basis({ lat, lon }: Location) {
  const sinLat = Math.sin(lat * RAD);
  const cosLat = Math.cos(lat * RAD);
  const sinLon = Math.sin(lon * RAD);
  const cosLon = Math.cos(lon * RAD);
  const east = { x: cosLon, y: 0, z: -sinLon };
  const north = { x: -sinLon * sinLat, y: cosLat, z: -cosLon * sinLat };
  const up = { x: sinLon * cosLat, y: sinLat, z: cosLon * cosLat };
  return {
    east, north, up,
    rotate: (p: Point3) => ({ x: dot(east, p), y: dot(north, p), z: dot(up, p) }),
  };
}

export interface AirbornePosition {
  coordinate: Location;
  altitude: number;
  progress: number;
  legProgress: number;
  heading: number;
  pitch: number;
  opacity: number;
  leg: Leg;
}

/** Geographic bearings clockwise from true north, in radians. */
export class GlobeItinerary {
  readonly duration: number;
  constructor(readonly legs: Leg[]) {
    if (!legs.length) throw new Error('An itinerary requires a departure and destination');
    this.duration = legs.reduce((n, leg) => n + leg.seconds, 0);
  }

  static direct(from: Location, to: Location) {
    return new GlobeItinerary([greatCircle(from, to)]);
  }

  static alongCalendar<T extends Location & { id: string }>(from: T, to: T, races: readonly T[]) {
    const a = races.findIndex(c => c.id === from.id), b = races.findIndex(c => c.id === to.id);
    if (a < 0 || b < 0 || a === b) return this.direct(from, to);
    const step = Math.sign(b - a);
    const legs = [];
    for (let i = a; i !== b; i += step) legs.push(greatCircle(races[i], races[i + step]));
    return new GlobeItinerary(legs);
  }

  position(seconds: number): AirbornePosition {
    const elapsed = Math.max(0, Math.min(this.duration, seconds));
    let t = elapsed, i = 0;
    while (i < this.legs.length - 1 && t >= this.legs[i].seconds) t -= this.legs[i++].seconds;
    const leg = this.legs[i], f = leg.seconds ? Math.min(1, t / leg.seconds) : 1;
    const ahead = basis(location(leg.at(f - .001))).rotate(leg.at(f + .001));
    const progress = this.duration ? elapsed / this.duration : 1;
    return {
      leg, legProgress: f, coordinate: location(leg.at(f)), altitude: Math.sin(f * Math.PI),
      heading: Math.atan2(ahead.x, ahead.y), progress, pitch: Math.cos(f * Math.PI) * .18,
      opacity: opacityAt(progress),
    };
  }
}

export const opacityAt = (t: number) => Math.max(0, Math.min(1, t / .05, (1 - t) / .08));
