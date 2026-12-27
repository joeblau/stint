import { describe, expect, test } from 'bun:test';
import { BoxGeometry, ClampToEdgeWrapping, LinearFilter, Matrix4, Texture, Vector3 } from 'three';
import { grid } from '@stint/replay-core/catalog';
import { Batch, CarBatches } from '../batches';
import { CarFleet, liverySlots, mapDetail } from '../index';
import { disposeModel } from '../loader';
import {
  Articulation,
  estimateSteering,
  flapHinge,
  flapMatrix,
  frontAngle,
  getCarMatrix,
  wheelMatrix,
  wheelRadius,
  wheels,
} from '../pose';

import { parseCar1MeshBin } from '../car1';
import { buildProceduralCar } from '../fallback';
import { createBodyPaintMaterial, createTyreMaterial } from '../materials';

const origin = { x: 12, y: 4, z: -21, pitch: 0, roll: 0, heading: 0 };
const chassis = new Matrix4();

describe('body and camera frame', () => {
  test('heading is clockwise from north, bank raises the right tyre, scale preserves the axle midpoint', () => {
    const pose = getCarMatrix({ ...origin, heading: 90, pitch: 0.1, roll: 0.18 }, new Matrix4(), 3);
    const nose = new Vector3(0, 0, -1).transformDirection(pose);
    expect(nose.x).toBeCloseTo(Math.cos(0.1));
    expect(nose.y).toBeCloseTo(Math.sin(0.1));
    expect(nose.z).toBeCloseTo(0);
    expect(new Vector3(1, 0, 0).transformDirection(pose).y).toBeGreaterThan(0);
    expect(new Vector3().applyMatrix4(pose).toArray()).toEqual([12, 4, -21]);
    expect(pose.determinant()).toBeCloseTo(27);
  });

  test('a right turn steers the inside wheel further and honours independent replay angles', () => {
    const right = { steering: -0.25 };
    expect(frontAngle(right, 1)).toBeLessThan(frontAngle(right, -1));
    expect(frontAngle(right, -1)).toBeLessThan(0);
    expect(frontAngle({ ...right, frontLeft: -0.2 }, -1)).toBe(-0.2);
    expect(frontAngle({ ...right, frontRight: -1 }, 1)).toBeCloseTo((-35 * Math.PI) / 180);
  });

  test('wheel spin is seekable, the outboard faces mirror and suspension travel is local', () => {
    const motion = { steering: 0, distance: 301_580, wheelTravel: [0.01, -0.02, 0, 0.03] as const };
    for (const [index, [x, y, z]] of wheels.entries()) {
      const pose = wheelMatrix(motion, chassis, index, new Matrix4());
      const center = new Vector3().setFromMatrixPosition(pose);
      expect(center.toArray()).toEqual([x, y + motion.wheelTravel[index], z]);
      expect(new Vector3(1, 0, 0).transformDirection(pose).x).toBeCloseTo(Math.sign(x));
      const lap = { ...motion, distance: motion.distance - Math.PI * 2 * wheelRadius };
      const again = wheelMatrix(lap, chassis, index, new Matrix4());
      pose.elements.forEach((n, i) => expect(n).toBeCloseTo(again.elements[i], 8));
    }
  });

  test('opening the DRS flap raises the leading edge while the hinge stays fixed', () => {
    const shut = flapMatrix(false, chassis, new Matrix4());
    const open = flapMatrix(true, chassis, new Matrix4());
    for (const m of [shut, open]) expect(new Vector3().applyMatrix4(m).toArray()).toEqual([...flapHinge]);
    const edge = new Vector3(0, -0.122, -0.22);
    expect(edge.clone().applyMatrix4(open).y).toBeGreaterThan(edge.applyMatrix4(shut).y + 0.11);
  });
});

test('reserve the correct team paint even if the official entry list is shuffled or has substitutes', () => {
  const entrants = [...grid].reverse();
  const slots = liverySlots(entrants);
  for (const [i, driver] of grid.entries()) expect(slots.get(driver.id)).toBe(i);
  const sub = { ...grid[0], id: 'ZZZ', team: grid[0].team + ' F1 Team' };
  const former = { ...grid[2], id: 'AAA', team: 'Former' };
  const mixed = liverySlots([former, sub, ...grid.filter((_, i) => i !== 0 && i !== 2)]);
  expect(mixed.get('ZZZ')).toBe(0);
  expect(mixed.get('AAA')).toBe(2);
  expect(new Set(mixed.values()).size).toBe(grid.length);
});

test('all entrants share five detailed batches, paused tyres sharpen and shared resources dispose once', () => {
  const paint = new Texture();
  let releases = 0;
  paint.addEventListener('dispose', () => ++releases);
  const cars = new CarBatches(
    {
      body: new BoxGeometry(),
      front: new BoxGeometry(),
      rear: new BoxGeometry(),
      flap: new BoxGeometry(),
      led: new BoxGeometry(),
      paint,
      paintORM: new Texture(),
      wheel: new Texture(),
    },
    grid.length,
    true,
    true,
  );
  const motion = { steering: 0, distance: 12, opacity: 1, drs: true, tyre: 'SOFT', speedKPH: 212 };
  cars.begin(0, 0, true);
  grid.forEach((_, i) => cars.place(motion, chassis, i, true));
  cars.commit();
  const batches = cars.group.children as Batch[];
  expect(batches.map((b) => b.count)).toEqual([22, 22, 44, 44, 22]);
  const tyres = batches[2].geometry.getAttribute('aStint');
  expect(tyres.getY(0)).toBe(1);
  expect(tyres.getZ(0)).toBeCloseTo(2);
  expect(tyres.getW(0)).toBe(1);
  cars.begin(1, 0.5, true);
  cars.place({ ...motion, tyre: 'W' }, chassis, 3, false, undefined, .06);
  cars.commit();
  expect(tyres.getY(0)).toBe(4);
  expect(tyres.getZ(0)).toBe(0);
  for (const batch of batches) expect(batch.geometry.getAttribute('aStint').getW(0)).toBeCloseTo(.06);
  expect(batches.map((b) => b.count)).toEqual([1, 1, 2, 2, 1]);
  disposeModel(cars.group);
  expect(releases).toBe(1);
  expect(cars.group.children).toHaveLength(0);
});

test('a cancelled fleet never starts loading or issues callbacks', async () => {
  const signal = AbortSignal.abort();
  let events = 0;
  const fleet = new CarFleet({
    mode: 'venue',
    drivers: grid,
    signal,
    onChange: () => ++events,
    onError: () => ++events,
  });
  await fleet.ready;
  fleet.update([], { onboard: true });
  fleet.dispose();
  expect(events).toBe(0);
  expect(fleet.group.children).toHaveLength(0);
});

test('CAR1 browser decoder preserves native parts, rejects malformed counts and falls back to articulated meter geometry', async () => {
  const bytes = await Bun.file(
    new URL('../../../../apple/Stint/Resources/Car/car-overview.meshbin', import.meta.url),
  ).bytes();
  const shape = parseCar1MeshBin(bytes);
  expect(shape.body.attributes.color.itemSize).toBe(4);
  expect(shape.body.attributes.position.count).toBeGreaterThan(100);
  expect(() => parseCar1MeshBin(bytes.subarray(0, bytes.length - 1))).toThrow();
  expect(() => parseCar1MeshBin(new Uint8Array(32))).toThrow();
  const broken = bytes.slice();
  broken.fill(255, 4, 8);
  expect(() => parseCar1MeshBin(broken)).toThrow();
  for (const model of [shape, buildProceduralCar()]) {
    model.front.computeBoundingBox();
    expect(model.front.boundingBox?.max.y).toBeCloseTo(wheelRadius, 2);
    expect(model.body.attributes.uv.count).toBe(model.body.attributes.color.count);
    for (const part of Object.values(model)) part.dispose();
  }
});

test('TSL paint and tyre nodes include instanced coverage, wet clearcoat, and compound tinting', () => {
  const atlas = new Texture(),
    orm = new Texture();
  const paint = createBodyPaintMaterial(atlas, orm);
  const tyre = createTyreMaterial(atlas, orm);
  expect(paint.isNodeMaterial).toBe(true);
  expect('clearcoatNode' in paint && paint.clearcoatNode).toBeTruthy();
  expect(paint.opacityNode).toBeTruthy();
  expect(tyre.colorNode).toBeTruthy();
  expect(tyre.roughnessNode).toBeTruthy();
  paint.dispose();
  tyre.dispose();
  atlas.dispose();
  orm.dispose();
});

test('20 Hz steering, DRS interpolation, reverse seeks, and 17/14 zoom hysteresis', () => {
  const pose = new Articulation();
  const car = { steering: 0, drs: false };
  const turn = { steering: -0.15, frontLeft: -0.1, frontRight: -0.15, drs: true };
  pose.update(car, 0, true);
  pose.update(turn, 0.04, true);
  expect(pose.left).toBe(0);
  pose.update(turn, 0.05, true);
  pose.update(turn, 0.09, true);
  expect(pose.left).toBeCloseTo(-0.09, 3);
  pose.update(turn, 0.15, true);
  expect(pose.left).toBeCloseTo(-0.18, 3);
  expect(pose.flap).toBeCloseTo(0.5);
  pose.update(turn, 0.27, true);
  expect(pose.flap).toBe(1);
  pose.update(car, 0.02, true);
  expect([pose.flap, pose.right]).toEqual([0, 0]);
  pose.update(turn, 0.021, false);
  expect(pose.flap).toBe(1);
  expect(pose.right).toBeCloseTo(-0.27);
  const angles = estimateSteering((t) => ({ x: t * 10, z: 0, heading: t < 0 ? 359 : 1 }), 0);
  expect(angles.frontRight).toBeLessThan(angles.frontLeft);
  for (const initial of [true, false]) {
    let detail = initial;
    for (let i = 0; i < 50; i++) detail = mapDetail(i % 2 ? 14.5 : 16.5, detail);
    expect(detail).toBe(initial);
  }
  expect(mapDetail(17, false)).toBe(true);
  expect(mapDetail(13.99, true)).toBe(false);
});

test('venue waits for presentation, map zoom loads eagerly and both share detail and fallback textures', async () => {
  const fetchOriginal = globalThis.fetch;
  const bitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  const fetched: string[] = [];
  const mesh = await Bun.file(
    new URL('../../../../apple/Stint/Resources/Car/car-overview.meshbin', import.meta.url),
  ).bytes();
  let fleet: CarFleet | undefined;
  try {
    globalThis.fetch = (async (url: string) => {
      const name = url.split('/').at(-1)!;
      fetched.push(name);
      if (name.endsWith('.glb') || name.endsWith('.ktx2')) return new Response(null, { status: 404 });
      return new Response(name.endsWith('.meshbin') ? mesh : new Uint8Array([1]));
    }) as unknown as typeof fetch;
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: async () => ({ width: 4, height: 4 }),
    });
    const renderer = { info: { currentCall: null as object | null } };
    fleet = new CarFleet({
      mode: 'map',
      drivers: grid,
      renderer: renderer as unknown as import('three/webgpu').WebGPURenderer,
    });
    await fleet.ready;
    expect(fetched.some((name) => name.endsWith('.ktx2'))).toBe(false);
    expect(fetched).toContain('overview.webp');
    expect(fetched).toContain('wheel.webp');
    fleet.setMode('venue');
    expect(fetched).not.toContain('detail.glb');
    expect(fetched).not.toContain('tyre.ktx2');
    await fleet.loadVenueDetail();
    expect(fleet.group.getObjectByName('Detailed cars')).toBeDefined();
    expect(fetched).toContain('detail.glb');
    expect(fetched).toContain('tyre-normal.webp');
    const count = fetched.length;
    fleet.setMode('map');
    fleet.setMode('venue');
    await fleet.loadVenueDetail();
    expect(fetched).toHaveLength(count);
    fleet.dispose();
    fetched.length = 0;
    fleet = new CarFleet({
      mode: 'venue',
      drivers: grid,
      renderer: renderer as unknown as import('three/webgpu').WebGPURenderer,
    });
    await fleet.ready;
    expect(fetched).not.toContain('detail.glb');
    fleet.setMode('map');
    await fleet.loadVenueDetail();
    expect(fetched).not.toContain('detail.glb');
    fleet.update([], { pixelsPerMeter: 17, reducedMotion: true });
    for (let i = 0; i < 20 && !fleet.group.getObjectByName('Detailed cars'); i++) await Bun.sleep(1);
    const detail = fleet.group.getObjectByName('Detailed cars')!;
    expect(fetched).toContain('liveries.ktx2');
    expect(fetched).toContain('liveries.webp');
    expect(fetched).toContain('paint-orm.png');
    expect(fetched).toContain('tyre.webp');
    const rubber = (detail.getObjectByName('Front wheels') as Batch)
      .material as import('three/webgpu').MeshStandardNodeMaterial;
    expect(rubber.map?.name).toBe('tyre.webp');
    for (const map of [rubber.normalMap, rubber.roughnessMap]) {
      expect(map?.minFilter).toBe(LinearFilter);
      expect(map?.magFilter).toBe(LinearFilter);
      expect(map?.wrapS).toBe(ClampToEdgeWrapping);
      expect(map?.wrapT).toBe(ClampToEdgeWrapping);
    }
    const body = detail.getObjectByName('Chassis') as Batch;
    const trigger = () => Reflect.apply(body.onAfterRender, body, []);
    trigger();
    expect(fetched).not.toContain('tyre-normal.ktx2');
    renderer.info.currentCall = {};
    trigger();
    trigger();
    for (let i = 0; i < 20 && !rubber.normalMap?.name; i++) await Bun.sleep(1);
    expect(fetched.filter((name) => name === 'tyre-normal.ktx2')).toHaveLength(1);
    expect(rubber.normalMap?.name).toBe('tyre-normal.webp');
    expect(rubber.roughnessMap?.name).toBe('tyre-orm.webp');
    expect(rubber.metalnessMap).toBe(rubber.roughnessMap);
    const mapRequests = fetched.length;
    fleet.setMode('venue');
    await fleet.loadVenueDetail();
    expect(fetched).toHaveLength(mapRequests);
  } finally {
    fleet?.dispose();
    globalThis.fetch = fetchOriginal;
    if (bitmap) Object.defineProperty(globalThis, 'createImageBitmap', bitmap);
    else Reflect.deleteProperty(globalThis, 'createImageBitmap');
  }
});
