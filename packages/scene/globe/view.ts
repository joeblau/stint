import { basis, GlobeItinerary, location, unit, type AirbornePosition, type Leg, type Location, type Point3 } from './geodesy';
import { toLocal } from '@stint/replay-core/road';
import type { Track } from '@stint/replay-core/types';
import { Projection } from '../map/camera';
import { localView, mapFlight, MAP_LIMIT, ORBIT_LIMIT, overview, wrap, type GeoCamera } from '../camera/flight';

export interface View extends Location { zoom: number; pitch?: number; heading?: number }
export interface Frame extends View {
  width: number;
  height: number;
  cx: number;
  cy: number;
  radius: number;
  focal: number;
  cameraRadius: number;
  distance: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  jet?: AirbornePosition;
  mapPoint?: (location: Location, globe: { x: number; y: number }) => { x: number; y: number } | null;
}

const clamp = (n: number, a: number, b: number) => Math.min(b, Math.max(a, n));
const RAD = Math.PI / 180;
const duration = 800;
export const R = 6_371_000;
// Clusters must split by the last cluster zoom stop. Manual zoom continues to circuit altitude.
export const MAX_ZOOM = overview.distance / 300_000;
const maxManualZoom = overview.distance / 6_000;
export const toCamera = (view: View): GeoCamera =>
  ({ lat: view.lat, lon: view.lon, distance: overview.distance / view.zoom, heading: view.heading ?? 0, pitch: view.pitch ?? 0 });
export const toView = ({ lat, lon, distance, heading, pitch }: GeoCamera): View =>
  ({ lat, lon, zoom: overview.distance / Math.max(1, distance), heading, pitch });

/** The principal point is offset between the two glass panels. */
export function framing(width: number, height: number, view: View): Frame {
  const landscape = height <= 560 && width > 540;
  const tiny = width <= 540 && height <= 420;
  const stacked = width < 800 && !landscape;
  const left = landscape || stacked ? 0 : width >= 1100 ? 310 : 230;
  const landscapePanel = width <= 630 ? 244 : 270;
  const right = width - (landscape ? landscapePanel : stacked ? 0 : width >= 1100 ? 265 : 210);
  const top = tiny ? 58 : landscape ? 66 : 78;
  const card = width > 600 ? 184 : height <= 560 ? 185 : 232;
  const bottom = height - (tiny ? 132 : landscape ? 67 : stacked ? card + 60 : 76);
  const cx = (left + right) * .5;
  const cy = (top + bottom) * .5;
  const distance = Math.max(1, overview.distance / view.zoom);
  const cameraRadius = 1 + distance / R;
  const focal = height / (2 * Math.tan(Math.PI / 12));
  const radius = focal / Math.sqrt(cameraRadius ** 2 - 1);
  return { width, height, left, right, top, bottom, cx, cy, radius, cameraRadius, focal, distance, ...view };
}

/** Reconcile the off-center globe lens with the local map lens before the HUD appears. */
export function localFrame(frame: Frame, track: Track, camera: GeoCamera) {
  const t = clamp(Math.log(ORBIT_LIMIT / frame.distance) / Math.log(ORBIT_LIMIT / MAP_LIMIT), 0, 1);
  const blend = t * t * (3 - 2 * t);
  frame.cx += (frame.width / 2 - frame.cx) * blend;
  frame.cy += (frame.height / 2 - frame.cy) * blend;
  frame.focal += (1.5 * frame.height - frame.focal) * blend;
  frame.radius = frame.focal / Math.sqrt(frame.cameraRadius ** 2 - 1);
  const view = localView(track, frame.height, camera);
  view.ppm = frame.focal / camera.distance;
  view.pitch *= blend;
  view.bearing *= blend;
  const projection = new Projection(view, frame);
  frame.mapPoint = (point, globe) => {
    const p = projection.project(...toLocal(track, point.lon, point.lat));
    if (p.ppm <= 0) return null;
    return { x: globe.x + (p.x - globe.x) * blend, y: globe.y + (p.y - globe.y) * blend };
  };
  return { view, blend };
}

export function projectGlobePoint(frame: Frame, point: Point3, rotate = basis(frame).rotate) {
  const n = rotate(point);
  if (n.z < 1 / frame.cameraRadius) return null;
  const k = frame.focal / (frame.cameraRadius - n.z);
  return { x: frame.cx + k * n.x, y: frame.cy - k * n.y };
}

/** Nearest positive ray/sphere intersection, clamped at the tangent for off-globe input. */
function ray(frame: Frame, px: number, py: number) {
  const u = (px - frame.cx) / frame.focal, v = (frame.cy - py) / frame.focal;
  const l = Math.max(1, Math.hypot(px - frame.cx, py - frame.cy) / frame.radius);
  const x = u / l, y = v / l;
  const s = x * x + y * y, r = frame.cameraRadius;
  const t = (r - Math.sqrt(Math.max(0, 1 - (r * r - 1) * s))) / (1 + s);
  return { x: x * t, y: y * t, z: r - t };
}

export function locationAt(frame: Frame, px: number, py: number): Location {
  const { east, north, up } = basis(frame);
  const { x, y, z } = ray(frame, px, py);
  return location({
    x: x * east.x + y * north.x + z * up.x,
    y: x * east.y + y * north.y + z * up.y,
    z: x * east.z + y * north.z + z * up.z,
  });
}
export { framing as getGlobeFrame, locationAt as unprojectGlobePoint };

interface Flight { itinerary: GlobeItinerary; began: number; last?: AirbornePosition; redirect?: AirbornePosition }
interface Move { from: View; to: View; began: number }

export class Orbit {
  private move?: Move;
  private flight?: Flight;
  private current: View = toView(overview);
  trail?: Leg;

  constructor(private initial?: Location | null) {}

  get view() { return this.current; }
  get flying() { return !!this.flight; }
  get moving() { return !!this.move || !!this.flight; }
  get progress() { return this.flight ? this.flight.last?.progress ?? 0 : 1; }

  interrupt() {
    this.initial = this.flight = this.trail = this.move = undefined;
  }

  setCamera(camera: GeoCamera) {
    this.interrupt();
    this.current = toView(camera);
  }

  focus(point: Location, zoom: number, now: number, reduced: boolean) {
    this.interrupt();
    const to = { lat: point.lat, lon: point.lon, zoom: clamp(zoom, .72, maxManualZoom) };
    if (reduced) this.current = to;
    else this.move = { from: this.current, to, began: now };
  }

  reset(now: number, reduced: boolean) {
    this.focus(overview, 1, now, reduced);
  }

  zoomBy(factor: number, now: number, reduced: boolean) {
    const target = this.move?.to ?? this.current;
    this.focus(target, target.zoom * factor, now, reduced);
  }

  fly(origin: Location, target: Location, now: number) {
    const redirect = this.flight?.last;
    const from = redirect ? this.current : origin;
    const itinerary = GlobeItinerary.direct(from, target);
    const leg = itinerary.legs[0];
    if (!leg.seconds) return this.interrupt();
    if (redirect) this.interrupt();
    else this.focus(from, overview.distance / clamp(leg.km * 2000, 600_000, 5_000_000), now, false);
    this.flight = { itinerary, began: now + (redirect ? 0 : duration), redirect };
    this.trail = leg;
  }

  rotate(dx: number, dy: number, pixelsPerRad: number) {
    this.interrupt();
    const lon = this.current.lon - dx / (pixelsPerRad * Math.max(.24, Math.cos(this.current.lat * RAD)) * RAD);
    this.current = { ...this.current, lon: wrap(lon), lat: clamp(this.current.lat + dy / (pixelsPerRad * RAD), -89, 89) };
  }

  zoom(frame: Frame, x: number, y: number, factor: number) {
    this.interrupt();
    const zoom = clamp(this.current.zoom * factor, .72, maxManualZoom);
    const point = locationAt(frame, x, y);
    const next = framing(frame.width, frame.height, { ...this.current, zoom });
    const n = ray(next, x, y);
    const sy = Math.cos(point.lat * RAD);
    if (Math.hypot(x - frame.cx, y - frame.cy) < Math.min(frame.radius, next.radius) && Math.abs(n.x) < sy) {
      const dl = Math.asin(n.x / sy);
      const lon = point.lon - dl / RAD;
      const lat = (Math.atan2(Math.sin(point.lat * RAD), sy * Math.cos(dl)) - Math.atan2(n.y, n.z)) / RAD;
      if (Math.abs(lat - this.current.lat) < 30) {
        this.current = { ...this.current, lat: clamp(lat, -89, 89), lon: wrap(lon), zoom };
        return;
      }
    }
    this.current = { ...this.current, zoom };
  }

  frame(width: number, height: number, now: number): Frame {
    if (this.initial && width && height) {
      const f = framing(width, height, this.current);
      const p = projectGlobePoint(f, unit(this.initial));
      if (!p || p.x < f.left + 38 || p.y < f.top + 38 || p.x > f.right - 38 || p.y > f.bottom - 38)
        this.current = { lat: this.initial.lat, lon: this.initial.lon, zoom: 1 };
      this.initial = undefined;
    }
    if (this.move) {
      const { from, to, began } = this.move;
      const t = clamp((now - began) / duration, 0, 1);
      this.current = toView(mapFlight(toCamera(from), toCamera(to), t));
      if (t === 1) this.move = undefined;
    }
    let jet: Frame['jet'];
    if (this.flight && now >= this.flight.began) {
      const { redirect, itinerary, began } = this.flight;
      const elapsed = (now - began) / 1000;
      const position = itinerary.position(elapsed);
      // A redirect changes the route immediately but banks the jet into its new bearing.
      if (redirect) {
        const t = Math.min(1, elapsed / .45);
        const turn = t * t * (3 - 2 * t);
        const angle = position.heading - redirect.heading;
        position.heading = redirect.heading + Math.atan2(Math.sin(angle), Math.cos(angle)) * turn;
        position.pitch = redirect.pitch + (position.pitch - redirect.pitch) * turn;
        position.opacity = redirect.opacity + (1 - redirect.opacity) * turn;
        position.opacity = Math.min(position.opacity, (1 - position.progress) / .08);
        position.altitude += (1 - position.altitude) * redirect.altitude * Math.max(0, 1 - 2 * position.progress);
      }
      this.flight.last = position;
      this.current = { ...position.coordinate, zoom: this.current.zoom };
      if (position.progress === 1) this.flight = undefined;
      else jet = position;
    }
    return { ...framing(width, height, this.current), jet };
  }
}
