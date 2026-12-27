import { expect, test } from 'bun:test';
import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildCatalog } from '../../../../tools/web-export/catalog';
import { createDemo } from '@stint/replay-core/demo';
import { decodeAtlas } from '../atlas';
import { FlyoverClock } from '../flight';
import {
  anchor,
  fitTrack,
  flyoverDuration,
  flyoverView,
  interpolateView,
  Projection,
  safeArea,
  wrapAngle,
} from '../camera';
import { hitTest, MarkerLayout } from '../markers';
import { surface } from '../surface';

const { tracks } = buildCatalog();
const monza = tracks.find((t) => t.id === 'monza')!;
const desktop = { width: 1360, height: 860 };

const screens = [
  desktop,
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 390, height: 844 },
  { width: 667, height: 375 },
];
for (const screen of screens) {
  test(`every full circuit fits the HUD at ${screen.width}×${screen.height} across three pitches`, () => {
    expect(tracks.length).toBe(40);
    const box = safeArea(screen);
    for (const track of tracks)
      for (const pitch of [0, 48, 45]) {
        const camera = new Projection(fitTrack(track, screen, pitch), screen);
        const clipped = track.points.some((p) => {
          const { x, y, ppm } = camera.project(p.x, p.z);
          return !(ppm > 0 && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom);
        });
        expect(clipped).toBe(false);
      }
  });
}

test('zoom, pitch and rotation keep the survey fix under the drag midpoint', () => {
  const start = { x: 934, y: 156 },
    end = { x: 370, y: 521 };
  const view = { x: 5, z: -291, bearing: 176, pitch: 49, ppm: 1.6 };
  const ground = new Projection(view, desktop).unproject(start.x, start.y);
  const next = anchor(view, desktop, start, end, 2.4, 17, 8);
  const result = new Projection(next, desktop).project(ground.x, ground.z);
  expect(result.x).toBeCloseTo(end.x, 7);
  expect(result.y).toBeCloseTo(end.y, 7);
  expect(next.bearing).toBe(-167);
  const halfway = interpolateView(view, next, 0.5);
  expect(wrapAngle(halfway.bearing - view.bearing)).toBeCloseTo(8.5, 6);
});

test('a native-speed flyover completes one lap before pulling back', () => {
  const start = fitTrack(monza, desktop, 0);
  const high = fitTrack(monza, desktop, 45);
  const at = (s: number) => flyoverView(monza, desktop, start, high, s);
  expect(at(0)).toEqual(start);
  expect(at(2.5).pitch).toBe(45);
  expect(at(8).pitch).toBe(55);
  expect(Math.abs(flyoverDuration(monza) - (7.5 + monza.length / 20))).toBeLessThan(2);
  expect(at(flyoverDuration(monza) + 0.01).pitch).toBe(35);
});

test('surveyed strips and markings preserve the closed seam and open pit lane', () => {
  const survey = surface(monza);
  expect(survey.course.at(-1)).toEqual({ ...survey.course[0], s: monza.length });
  expect(survey.pit).toHaveLength(monza.pit.length);
  expect(survey.pit.at(-1)!.s).toBeGreaterThan(100);
  expect(survey.course.some((row) => row.leftKerb)).toBe(true);
  expect(survey.course.some((row) => row.rightKerb)).toBe(true);
  expect(survey.boxes).toHaveLength(22 * 3);
  const [a, b] = survey.boxes[0];
  expect(Math.hypot(b[0] - a[0], b[1] - a[1])).toBeCloseTo(2.3, 6);
});

test('driver labels remain separate and selectable without altering replay poses', () => {
  const replay = createDemo(monza);
  const frame = replay.sample(98)!;
  const selected = frame.cars[0].driver.id;
  const before = frame.cars.map(({ x, z }) => [x, z]);
  const display = {
    ...desktop,
    view: fitTrack(monza, desktop, 0),
    daylight: 1,
    wetness: 0,
    pixelRatio: 1,
    satellite: false,
  };
  const markers = new MarkerLayout().place(frame, display, {
    selected,
    scale: 1,
    labels: true,
    visible: true,
  });
  expect(markers.find((m) => m.selected)?.label).toBeDefined();
  const labels = markers.filter((m) => m.label);
  expect(labels.length).toBeGreaterThan(10);
  for (const marker of labels) {
    const { left, right, top, bottom } = marker.label!;
    expect(hitTest(markers, { x: (left + right) / 2, y: (top + bottom) / 2 })).toBe(marker.car.driver.id);
    for (const other of labels)
      if (marker !== other) {
        const b = other.label!;
        expect(left >= b.right || right <= b.left || bottom <= b.top || top >= b.bottom).toBe(true);
      }
  }
  expect(frame.cars.map(({ x, z }) => [x, z])).toEqual(before);
  replay.dispose();
});

test('all shipped vector extracts align with their survey and preserve attribution', () => {
  const venues = tracks.filter((t) => t.roadSHA256);
  expect(venues).toHaveLength(23);
  for (const track of venues) {
    const bytes = readFileSync(resolve(import.meta.dir, '../atlas', track.id + '.json.gz'));
    const extract = JSON.parse(gunzipSync(new Uint8Array(bytes)).toString('utf8'));
    const atlas = decodeAtlas(track, extract);
    expect(atlas.sources.length).toBeGreaterThan(0);
    expect(atlas.streets.length + atlas.avenues.length).toBeGreaterThan(0);
    expect(() => decodeAtlas(track, { ...extract, id: 'another' })).toThrow();
  }
});

test('the flyover pauses for dialogs without disturbing scrubbing or user pause', () => {
  let now = 1000;
  const clock = new FlyoverClock(monza, now, () => now);
  let signals = 0;
  const detach = clock.subscribe(() => signals++);
  now += 3500;
  clock.setPlaying(false);
  clock.setSuspended(true);
  now += 20_000;
  expect(clock.time()).toBe(3.5);
  clock.seek(52);
  clock.setSuspended(false);
  expect(clock.playing).toBe(false);
  now += 2000;
  expect(clock.time()).toBe(52);
  clock.setPlaying(true);
  now += 1000;
  expect(clock.time()).toBe(53);
  detach();
  clock.setPlaying(false);
  expect(signals).toBe(5);
});

test('looping wraps the full pass, disabling loop preserves the current time', () => {
  let now = 0;
  const clock = new FlyoverClock(monza, now, () => now);
  clock.setLoop(true);
  now = clock.duration * 2000 + 1500;
  expect(clock.time()).toBeCloseTo(1.5, 6);
  clock.setLoop(false);
  expect(clock.time()).toBeCloseTo(1.5, 6);
  clock.seek(clock.duration - 0.2);
  now += 500;
  expect(clock.time()).toBe(clock.duration);
});
