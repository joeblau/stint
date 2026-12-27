import { expect, test } from 'bun:test';
import { buildCatalog } from '../../../tools/web-export/catalog';
import type { Track } from '@stint/replay-core/types';
import type { MapDisplay } from '../map/atlas';
import { applyMapFlight, clearMapFlight, clearMapPose, currentMapPose, geoCamera, localView, mapFlight,
  flightOpacity, overview, publishMapPose, startMapFlight, subscribeMapFlight, TRANSITION_MS, wrap } from './flight';
import { Orbit, localFrame, toCamera } from '../globe/view';
import { trackFlyover, resample } from './flyover';

test('MapFlight wraps heading and longitude and spans six orders of magnitude at log speed', () => {
  const a = { ...overview, lon: 179, heading: 170 };
  const b = { ...overview, lon: -179, heading: -170, distance: 10, pitch: 55 };
  const midpoint = mapFlight(a, b, .5);
  expect(midpoint.lon).toBe(-180);
  expect(midpoint.heading).toBe(-180);
  expect(midpoint.pitch).toBe(27.5);
  expect(midpoint.distance).toBeCloseTo(Math.sqrt(a.distance * b.distance), 6);
  expect(mapFlight(a, b, 0)).toEqual(a);
  expect(mapFlight(a, b, 1)).toEqual(b);
  expect(flightOpacity(.125, true)).toEqual({ calendar: .5, race: 0 });
  expect(flightOpacity(.9, false).race).toBeCloseTo(.5, 5);
});

test('closed and open inputs describe exactly the same smooth curve', () => {
  const points = [{x:0,z:0},{x:10,z:0},{x:10,z:10},{x:0,z:10}];
  expect(resample(points).samples).toEqual(resample([...points, points[0]]).samples);
});

test('globe and map share one camera during HUD handoff and release it when cancelled', () => {
  const world = {} as Element;
  const mount = (root: Element) => ({ closest: () => root }) as unknown as Element;
  const globe = mount(world), race = mount(world), other = mount({} as Element);
  const track = { id: 'spa', origin: { lat: 49, lon: 6, lonMetersPerDeg: 73000, latMetersPerDeg: 111000 } } as Track;
  const view = Object.freeze({ x: -71, z: 313, pitch: 48, bearing: 152, ppm: 1.18 });
  const display: MapDisplay = { width: 1120, height: 800, view, daylight: 0, satellite: true, wetness: .7, pixelRatio: 1 };
  const signal = new AbortController();
  const active: boolean[] = [];
  subscribeMapFlight(race, value => active.push(value), signal.signal);
  publishMapPose(race, track, display);
  const pose = currentMapPose(globe, track)!;
  expect(pose.satellite).toBeTrue();
  expect(pose.wetness).toBe(.7);
  expect(pose.camera).toEqual(geoCamera(track, display.height, view));
  expect(currentMapPose(other, track)).toBeUndefined();
  const from = { ...overview, lat: 49, lon: 6 };
  startMapFlight(globe, track, from, 17);
  expect(applyMapFlight(other, track, display, 17 + .85 * TRANSITION_MS)).toBeFalse();
  expect(display.view).toBe(view);
  const orbit = new Orbit();
  for (const t of [.8, .88, .99999]) {
    const goal = mapFlight(from, pose.camera, t);
    orbit.setCamera(goal);
    const frame = orbit.frame(display.width, display.height, 0);
    const local = localFrame(frame, track, goal);
    expect(local.blend).toBe(1);
    expect(frame.cx).toBe(display.width / 2);
    expect(frame.cy).toBe(display.height / 2);
    expect(applyMapFlight(race, track, display, 17 + t * TRANSITION_MS)).toBeTrue();
    expect(display.view).toEqual(local.view);
    expect(toCamera(orbit.view).pitch).toBeCloseTo(goal.pitch, 8);
    expect(toCamera(orbit.view).heading).toBeCloseTo(goal.heading, 8);
  }
  expect(display.view.pitch).toBeCloseTo(view.pitch, 8);
  expect(display.view.ppm).toBeCloseTo(view.ppm, 8);
  expect(localView(track, display.height, pose.camera).x).toBeCloseTo(view.x, 6);
  display.view = view;
  expect(applyMapFlight(race, track, display, 17 + TRANSITION_MS)).toBeFalse();
  expect(display.view).toBe(view);
  clearMapFlight(globe);
  clearMapPose(race);
  expect(currentMapPose(globe, track)).toBeUndefined();
  signal.abort();
  startMapFlight(globe, track, from, 80);
  clearMapFlight(globe);
  expect(active).toEqual([false, true, false]);
});

test('forty surveyed tours maintain 4 m spacing, lap speed and a continuous loop seam', () => {
  const { tracks } = buildCatalog();
  expect(tracks).toHaveLength(40);
  for (const track of tracks) {
    const tour = trackFlyover(track);
    const { route, final } = tour;
    const spacing = route.samples.map((p, i) => {
      const next = route.samples[(i + 1) % route.samples.length];
      return Math.hypot(p.x - next.x, p.z - next.z);
    });
    expect(Math.max(...spacing)).toBeLessThanOrEqual(4 + 1e-6);
    expect(tour.at(2.5, overview)).toEqual(tour.overview);
    expect(tour.overview.pitch).toBe(45);
    expect(tour.at(5.5, overview).pitch).toBe(55);
    expect(tour.at(5.5, overview).distance).toBe(10);
    expect(tour.at(5.5, overview, true).distance).toBe(100);
    expect(tour.duration).toBeCloseTo(7.5 + route.length / 20, 6);
    expect(final.pitch).toBe(35);
    expect(final.distance).toBeCloseTo(.9 * tour.overview.distance, 6);
    expect(wrap(final.heading - route.heading(route.length))).toBeCloseTo(90, 6);
    expect(tour.at(tour.duration, overview)).toEqual(tour.at(0, final));
    const before = tour.at(tour.duration - .001, overview);
    const after = tour.at(.001, final);
    expect(Math.abs(wrap(before.heading - after.heading))).toBeLessThan(.001);
    expect(Math.abs(before.distance - after.distance)).toBeLessThan(.01);
  }
});
