import type { Track } from '@stint/replay-core/types';
import { toGeo, toLocal } from '@stint/replay-core/road';
import type { View } from '../map/camera';
import type { MapDisplay } from '../map/atlas';

export interface GeoCamera {
  lat: number;
  lon: number;
  distance: number;
  heading: number;
  pitch: number;
}

export const overview: GeoCamera = { lat: 20, lon: 15, distance: 40_000_000, heading: 0, pitch: 0 };
export const ORBIT_LIMIT = 2_000_000;
export const MAP_LIMIT = 150_000;
export const TRANSITION_MS = 2400;
export const wrap = (v: number) => v - 360 * Math.floor((v + 180) / 360);
const mix = (a: number, b: number, f: number) => a + (b - a) * f;

export function mapFlight(start: GeoCamera, end: GeoCamera, t: number): GeoCamera {
  if (t <= 0) return start;
  if (t >= 1) return end;
  const f = t ** 3 * (t * (t * 6 - 15) + 10);
  return {
    lat: mix(start.lat, end.lat, f),
    lon: wrap(start.lon + wrap(end.lon - start.lon) * f),
    distance: Math.exp(mix(Math.log(Math.max(1, start.distance)), Math.log(Math.max(1, end.distance)), f)),
    heading: wrap(start.heading + wrap(end.heading - start.heading) * f),
    pitch: mix(start.pitch, end.pitch, f),
  };
}

export function flightOpacity(progress: number, enteringRace: boolean) {
  const t = Math.min(1, Math.max(0, progress));
  const calendar = Math.min(1, t / .25);
  const race = Math.max(0, (t - .8) / .2);
  return { calendar: enteringRace ? 1 - calendar : calendar, race: enteringRace ? race : 1 - race };
}

/** Match the local map projection's 1.5 * height focal length. */
export function localView(track: Track, height: number, camera: GeoCamera): View {
  const [x, z] = toLocal(track, camera.lon, camera.lat);
  return { x, z, bearing: camera.heading, pitch: camera.pitch, ppm: height * 1.5 / camera.distance };
}

export function geoCamera(track: Track, height: number, view: View): GeoCamera {
  const [lon, lat] = toGeo(track, view.x, view.z);
  return { lon, lat, distance: height * 1.5 / view.ppm, heading: view.bearing, pitch: view.pitch };
}

type MapPose = Pick<MapDisplay, 'satellite' | 'daylight' | 'wetness'> & {
  region: Element; id: string; camera: GeoCamera;
};
type Handoff = { region: Element; id: string; from: GeoCamera; began: number };
type Listener = (active: boolean) => void;
// Resolve once, so cleanup after React detaches a region still reaches its stage.
const owners = new WeakMap<Element, Element>();
function stage(region: Element) {
  let root = owners.get(region);
  if (!root) {
    root = region.closest('[data-stint-world]') ?? region;
    owners.set(region, root);
  }
  return root;
}
const poses = new WeakMap<Element, MapPose>();
const flights = new WeakMap<Element, Handoff>();
const listeners = new WeakMap<Element, Set<Listener>>();

/** Publish the intended map pose, never the interpolated pose of the last frame. */
export function publishMapPose(region: Element, track: Track, display: MapDisplay) {
  const { view, height, satellite, daylight, wetness } = display;
  poses.set(stage(region), { region, id: track.id, satellite, daylight, wetness, camera: geoCamera(track, height, view) });
}

export function currentMapPose(region: Element, track: Track) {
  const pose = poses.get(stage(region));
  return pose?.id === track.id ? pose : undefined;
}

export function clearMapPose(region: Element) {
  const root = stage(region);
  if (poses.get(root)?.region === region) poses.delete(root);
}

export function subscribeMapFlight(region: Element, callback: Listener, signal: AbortSignal) {
  if (signal.aborted) return;
  const root = stage(region);
  const callbacks = listeners.get(root) ?? new Set<Listener>();
  listeners.set(root, callbacks);
  callbacks.add(callback);
  signal.addEventListener('abort', () => callbacks.delete(callback), { once: true });
  callback(flights.has(root));
}

export function startMapFlight(region: Element, track: Track, from: GeoCamera, began: number) {
  const root = stage(region);
  flights.set(root, { region, id: track.id, from, began });
  listeners.get(root)?.forEach(callback => callback(true));
}

export function clearMapFlight(region: Element) {
  const root = stage(region);
  if (flights.get(root)?.region !== region) return;
  flights.delete(root);
  listeners.get(root)?.forEach(callback => callback(false));
}

/** Continue the same trajectory after the world canvas changes hands at 80%. */
export function applyMapFlight(region: Element, track: Track, display: MapDisplay, now: number): boolean {
  const flight = flights.get(stage(region));
  if (!flight || flight.id !== track.id) return false;
  const progress = (now - flight.began) / TRANSITION_MS;
  if (progress >= 1) return false;
  if (progress >= .8) {
    const goal = currentMapPose(region, track)?.camera ?? geoCamera(track, display.height, display.view);
    display.view = localView(track, display.height, mapFlight(flight.from, goal, progress));
  }
  return true;
}
