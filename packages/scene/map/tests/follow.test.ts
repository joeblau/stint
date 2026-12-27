import { bindControls } from '../controls';
import { followView, Projection } from '../camera';
import { tracePath } from '../canvas';
import type { CarState } from '@stint/replay-core/types';
import { test, expect } from 'bun:test';
import { FollowCamera } from '../follow';
import { cartographicDisplacements } from '../formation';
import { Transition } from '../transition';
import { hitTest, type Marker } from '../markers';

test('follow uses a bounded zoom, a 12 m tilted lead, and centered north-up flat framing', () => {
  const car = { mapX: 30, mapZ: -8 } as CarState;
  const small = { width: 300, height: 500 };
  const large = { width: 1920, height: 1440 };
  const flat = followView(car, 0, false, small);
  expect(flat).toEqual({ x: 30, z: -8, bearing: 0, pitch: 0, ppm: 4.5 });
  const east = followView(car, 90, true, large);
  expect(east.x).toBe(42);
  expect(east.z).toBeCloseTo(-8);
  expect(east.pitch).toBe(56);
  expect(east.ppm).toBe(15);
  const driver = new Projection(east, large).project(car.mapX, car.mapZ);
  expect(driver.x).toBeCloseTo(large.width / 2);
  expect(driver.y).toBeLessThan(large.height);
});

test('Canvas2D clips a tilted survey at the eye plane and keeps open edges separate', () => {
  const view = new Projection({ x: 0, z: 0, bearing: 0, pitch: 65, ppm: 15 }, { width: 600, height: 400 });
  const log: string[] = [];
  const path = {
    moveTo(x: number, y: number) { expect(Number.isFinite(x + y)).toBe(true); log.push('M'); },
    lineTo(x: number, y: number) { expect(Number.isFinite(x + y)).toBe(true); log.push('L'); },
    closePath() { log.push('Z'); },
  };
  tracePath(path, [[-2, 0], [-2, 100], [2, 100], [2, 0]], view);
  expect(log.join('')).toBe('MLML');
  log.length = 0;
  tracePath(path, [[-2, 0], [-2, 100], [2, 100], [2, 0], [-2, 0]], view, true);
  expect(log.join('')).toBe('MLLLLZ');
});

test('follow smoothing is frame-rate independent and takes the shortest arc', () => {
  const angles = [30, 60, 120, 144].map((fps) => {
    const follow = new FollowCamera();
    follow.update(359, 0);
    for (let i = 0; i < fps / 2; i++) follow.update(1, 1 / fps);
    return follow.heading!;
  });
  for (const angle of angles) expect(angle).toBeCloseTo(1 - 2 * Math.exp(-0.5 / 0.18), 9);
});

test('driver switch, seeking, pause and reduced motion each reset follow yaw', () => {
  const follow = new FollowCamera();
  const sample = (id: string, yaw: number, time: number, playing = true, reduced = false) =>
    follow.track(id, yaw, time, 0.016, playing, reduced);
  expect(sample('a', 30, 0)).toBe(30);
  expect(sample('a', 90, 0.1)).toBeLessThan(90);
  expect(sample('a', 100, 0.09)).toBe(100);
  expect(sample('b', 140, 0.1)).toBe(140);
  expect(sample('b', 150, 2)).toBe(150);
  expect(sample('b', 10, 2.1, false)).toBe(10);
  expect(sample('b', 90, 2.2, true, true)).toBe(90);
  follow.reset();
  expect(follow.heading).toBeUndefined();
});

test('cartographic offsets separate packs without moving solo, hairpin, explicit or true-scale cars', () => {
  const car = (i: number) => ({
    id: String(i),
    x: i,
    y: 0,
    rightX: 1,
    rightY: 0,
    forwardX: 0,
    forwardY: -1,
    metersToPixels: 1,
    factor: 5.5,
  });
  expect(cartographicDisplacements([car(0)]).size).toBe(0);
  for (const patch of [{ forwardY: 1 }, { factor: 1.05 }, { hasExplicitLateral: true }, { y: 34 }])
    expect(cartographicDisplacements([car(0), { ...car(1), ...patch }]).size).toBe(0);
  for (const n of [2, 3, 4]) {
    const pack = Array.from({ length: n }, (_, i) => car(i));
    const offsets = cartographicDisplacements(pack);
    const positions = pack.map((m) => m.x + (offsets.get(m.id)?.dx ?? 0));
    for (const { dx, dy } of offsets.values()) {
      expect(Math.abs(dx)).toBeLessThanOrEqual(4.2 * 5.5);
      expect(dy).toBeCloseTo(0);
    }
    for (let i = 1; i < n; i++) expect(positions[i] - positions[i - 1]).toBeGreaterThan(1.95 * 5.5);
  }
});

test('hit testing uses strict 32 px post-displacement distance and label padding', () => {
  const marker = {
    x: 10,
    y: 20,
    car: { driver: { id: 'A' } },
    label: { left: 80, right: 120, top: 10, bottom: 30 },
  } as Marker;
  expect(hitTest([marker], { x: 41, y: 20 })).toBe('A');
  expect(hitTest([marker], { x: 42, y: 20 })).toBeNull();
  expect(hitTest([marker], { x: 78, y: 20 })).toBe('A');
});

test('lighting interpolation reverses without flashing and honors reduced motion', () => {
  const transition = new Transition(800);
  expect(transition.sample(1, 0)).toBe(1);
  transition.sample(0, 20);
  expect(transition.sample(0, 420)).toBe(0.5);
  expect(transition.sample(1, 420)).toBe(0.5);
  expect(transition.sample(1, 1220)).toBe(1);
  expect(transition.sample(0, 1221, true)).toBe(0);
  expect(transition.running).toBe(false);
});

test('a short two-finger pinch breaks follow before the first move, without disturbing the camera', () => {
  const scope = new AbortController();
  const fakeCanvas = Object.assign(new EventTarget(), {
    style: {},
    getBoundingClientRect() {
      return { left: 0, top: 0 };
    },
    setPointerCapture() {},
    hasPointerCapture() {
      return false;
    },
  });
  const view = { x: 1, z: 2, ppm: 11, bearing: 134, pitch: 56 };
  const moves: (typeof view)[] = [];
  bindControls(
    fakeCanvas as unknown as HTMLCanvasElement,
    {
      getView: () => view,
      getSize: () => ({ width: 640, height: 400 }),
      move: (v) => moves.push(v),
      hit: () => null,
      select: () => {},
    },
    scope.signal,
  );
  const down = (pointerId: number) =>
    fakeCanvas.dispatchEvent(
      Object.assign(new Event('pointerdown'), {
        pointerId,
        clientX: pointerId * 100,
        clientY: 100,
        button: 0,
        pointerType: 'touch',
      }),
    );
  down(1);
  expect(moves).toHaveLength(0);
  down(2);
  expect(moves).toEqual([view]);
  scope.abort();
});
