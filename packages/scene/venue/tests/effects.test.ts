import { expect, test } from 'bun:test';
import {
  InstancedBufferGeometry, InstancedMesh, Mesh, PerspectiveCamera, PointLight, Scene,
  Texture, Vector2, Vector3, type WebGPURenderer,
} from 'three/webgpu';
import { driver32, SkidContact, skidContact, skidScrape, sustainedStraight } from '@stint/replay-core/skid';
import { roadStation, sampleRoad, wrapDistance } from '@stint/replay-core/road';
import type { CarState, Circuit, Track } from '@stint/replay-core/types';
import type { WeatherSample } from '@stint/replay-core/events';
import { Atmosphere, cloudCover } from '../atmosphere';
import type { RaceCamera } from '../camera';
import { cameraCut, exposureSeconds, Shutter } from '../lens';
import { TrackLights } from '../lights';
import { RaceEffects } from '../particles';

const hero = {
  x: 0, y: 0, z: 0, pitch: 0, roll: 0, heading: 0, brake: 0, inPit: false, visible: true,
  opacity: 1, distance: 31, s: 31, speedKPH: 290, driver: { id: 'NOR' }, straight: true,
} as CarState & { straight: boolean };

function setup(gpu = false) {
  const dispatches: number[] = [];
  const renderer = {
    backend: gpu ? { device: { limits: { maxComputeWorkgroupsPerDimension: 65535 } } } : {},
    lighting: {}, getMaxAnisotropy: () => 1,
    compute(node: { count: number }) { dispatches.push(node.count); },
  } as unknown as WebGPURenderer;
  const track = { points: [{ x: 0, y: 0, z: 0 }] } as Track;
  const camera = new PerspectiveCamera();
  camera.position.set(0, 1, 5);
  const view = {
    camera, lens: 'chase', forward: new Vector3(0, 0, -1), target: new Vector3(), pivot: new Vector3(),
  } as RaceCamera;
  const effects = new RaceEffects(new Texture(), renderer, track);
  const [rain, sparks, spray] = (effects.group.children as Mesh<InstancedBufferGeometry>[]).map(m => m.geometry);
  const update = (cars: CarState[], wet = 0, time = 0, reduced = false, sheltered = false) => {
    effects.update(cars, cars[0], view, time, wet, new Vector2(3, 1), 0, 800, reduced, sheltered);
  };
  return { renderer, track, view, effects, rain, sparks, spray, update, dispatches };
}

test('audio and fallback skid samples can reuse state without coupling successive bursts', () => {
  expect(driver32('prefix-NOR')).toBe(0x2d4e4f52);
  expect(driver32('ŠŌNOR')).toBe(0x8c4e4f52);
  const scratch = new SkidContact();
  const first = skidContact(hero, 0, undefined, scratch)!;
  const initial = first.rng.draw();
  expect(skidContact({ ...hero, distance: 0 }, 0, undefined, scratch)).toBeUndefined();
  expect(skidContact(hero, 0, undefined, scratch)).toBe(first);
  expect(first.rng.draw()).toBe(initial);
  expect(skidContact(hero)).not.toBe(scratch);
  const track = { length: 1600, points: Array.from({ length: 40 }, (_, x) =>
    ({ x, y: 0, z: 0, s: x ** 2, bank: 0, halfWidth: 6, line: 0, speed: 80 })) } as Track;
  for (const s of [-1, 0, 1, 5, 196, 200, 1521, 1600, 1796]) {
    const station = sampleRoad(track, s).index;
    expect(roadStation(track.points, wrapDistance(s, track.length))).toBe(station);
    expect(skidScrape({ ...hero, straight: undefined, s }, 0, track))
      .toBe(sustainedStraight(track, station) ? skidScrape(hero) : 0);
  }
});

test('SkidContact and the seven-draw sequence reproduce Swift endpoints, heat and bounce', () => {
  // Generated from SkidSparks.swift, identity pose, NOR at 290 km/h.
  const { sparks, update, effects } = setup();
  const check = (name: string, index: number, reference: number[]) => {
    const data = sparks.getAttribute(name).array;
    for (let i = 0; i < 4; i++) expect(Math.abs(data[index * 4 + i] - reference[i])).toBeLessThan(1e-4);
  };
  expect(driver32('ŠŌ')).toBe(0xc5a0c58c);
  expect(skidScrape(hero)).toBeCloseTo(.23452015, 5);
  update([hero]);
  expect(sparks.instanceCount).toBe(63);
  check('start', 0, [.048630174, .039611578, 1.9211845, .009327228]);
  check('end', 0, [.054499093, .05034953, 2.0353963, .954215]);
  update([{ ...hero, distance: 154 }]);
  check('start', 5, [.12644754, .02407251, 8.0295515, .002977167]);
  check('end', 5, [.13099281, .025077106, 8.326329, .11770743]);
  update([hero]);
  check('end', 0, [.054499093, .05034953, 2.0353963, .954215]);
  effects.dispose();
});

test('dry high-speed straight gating, native hero priority, forward rival culling and hard cap', () => {
  const { sparks, view, effects, update, track } = setup();
  track.points = Array.from({ length: 40 }, (_, x) => ({ ...track.points[0], x }));
  expect(sustainedStraight(track, 14)).toBeTrue();
  track.points[26].z = 1;
  expect(sustainedStraight(track, 14)).toBeFalse();
  for (const changes of [{ speedKPH: 67 * 3.6 }, { brake: .1 }, { straight: false }, { inPit: true },
    { onCircuit: false }, { distance: -1 }, { distance: NaN }]) {
    expect(skidContact({ ...hero, ...changes })).toBeUndefined();
  }
  expect(skidContact(hero, .051)).toBeUndefined();
  expect(skidContact(hero, .05)).toBeDefined();
  const rivals = Array.from({ length: 21 }, (_, i) => ({
    ...hero, driver: { ...hero.driver, id: 'R' + i }, z: -10, distance: 38,
  }));
  update([hero, ...rivals]);
  expect(sparks.instanceCount).toBe(96);
  view.lens = 'onboard';
  update([hero]);
  expect(sparks.instanceCount).toBe(0);
  update([hero, ...rivals]);
  expect(sparks.instanceCount).toBeGreaterThan(0);
  update([hero, ...rivals.map((car, i) => ({ ...car, z: i % 2 ? -115 : 6 }))]);
  expect(sparks.instanceCount).toBe(0);
  effects.dispose();
});

test('wet weather respects shelter, seek, low speed, capacity and Reduce Motion', () => {
  const { rain, sparks, spray, update, effects } = setup();
  const pack = Array.from({ length: 25 }, () => hero);
  update(pack, 1, 20);
  expect([rain.instanceCount, sparks.instanceCount, spray.instanceCount]).toEqual([4608, 0, 1344]);
  const snapshot = spray.getAttribute('plume').array.slice();
  update(pack, 1, 41);
  update(pack, 1, 20);
  expect(spray.getAttribute('plume').array).toEqual(snapshot);
  update(pack, 1, 20, false, true);
  expect([rain.instanceCount, spray.instanceCount]).toEqual([0, 0]);
  update([{ ...hero, speedKPH: 20 }], .25);
  expect([rain.instanceCount, spray.instanceCount]).toEqual([1152, 0]);
  update(pack, 1, 20, true);
  expect(effects.group.visible).toBeFalse();
  expect([rain.instanceCount, sparks.instanceCount, spray.instanceCount]).toEqual([0, 0, 0]);
  effects.dispose();
});

test('compute receives active cars only and skips sheltered or reduced-motion frames', () => {
  const { track, effects, dispatches, update } = setup(true);
  track.tunnels = [{ from: 30, to: 60 }, { from: 900, to: 10 }];
  const pack = [hero, { ...hero, s: 60 }, { ...hero, s: 950 }, { ...hero, s: 5 }];
  update(pack, 1);
  update(pack, 1, 0, false, true);
  update([hero], 0, 0, true);
  update([hero], 1, 0, true);
  update([hero], 0);
  expect(dispatches).toEqual([56, 1]);
  effects.dispose();
});

test('five weather modes, dry film fade, wind clamp, exposure and atmospheric cleanup', () => {
  expect((['auto', 'clear', 'overcast', 'lightRain', 'heavyRain'] as const)
    .map(mode => cloudCover(mode, .5))).toEqual([.8, 0, .82, .88, 1]);
  expect(cloudCover('auto', 0, 1)).toBe(.22);
  expect(cloudCover('auto', 0, .5)).toBe(.11);
  const { renderer, view, track, effects } = setup();
  const scene = new Scene();
  const sky = new Atmosphere(scene, renderer, {} as Circuit, track, false);
  sky.update(view, 45, 'night', 0, { windSpeed: 80, windDirection: 90 } as WeatherSample, 'auto', true);
  expect(sky.wind.x).toBeCloseTo(-40);
  expect(sky.wind.y).toBeCloseTo(0);
  expect(scene.fogNode).toBeDefined();
  expect(sky.key.intensity / sky.workingScale).toBeCloseTo(.25);
  sky.dispose();
  expect(scene.children).toHaveLength(0);
  expect(scene.fogNode).toBeNull();
  effects.dispose();
});

test('fallback lighting uses instanced quads, eight fixed slots and a 90 metre cutoff', () => {
  const { renderer, track, effects } = setup();
  const lamps = new TrackLights(track, renderer, false);
  const sources = Array.from({ length: 16 }, (_, x) => ({ x, y: 21, z: 0 }));
  lamps.update(sources, 1, new Vector3(), 720);
  const active = () => lamps.group.children.filter(obj => obj instanceof PointLight && obj.intensity > 0);
  expect(active()).toHaveLength(8);
  expect(lamps.group.children[0].children[0]).toBeInstanceOf(InstancedMesh);
  lamps.update(sources, 1, new Vector3(0, 0, 90), 720);
  expect(active()).toHaveLength(0);
  lamps.update(sources, 0, new Vector3(), 720);
  expect(lamps.group.children[0].visible).toBeFalse();
  const ceiling = [new Vector3(0, 4, 0), new Vector3(0, 4, 10)];
  lamps.update(sources, 0, new Vector3(), 720, 1, ceiling);
  expect(active()).toHaveLength(2);
  expect((active()[0] as PointLight).intensity).toBeCloseTo(480 * 4 ** 2);
  lamps.update(sources, 0, new Vector3(0, 6, 0), 720, 1, ceiling);
  expect(active()).toHaveLength(0);
  lamps.dispose();
  effects.dispose();
});

test('clustered light slots stay fixed across day and night and release the renderer on disposal', () => {
  const { renderer, track, effects } = setup(true);
  const previous = renderer.lighting;
  const lamps = new TrackLights(track, renderer, true);
  expect(renderer.lighting).not.toBe(previous);
  const lights = lamps.group.children.filter((obj): obj is PointLight => obj instanceof PointLight);
  const sources = [{ x: 0, y: 21, z: 0 }, { x: 28, y: 21, z: 0 }];
  lamps.update(sources, 1, new Vector3(), 900);
  expect(lights.filter(light => light.intensity > 0)).toHaveLength(2);
  expect(lights.reduce((sum, light) => sum + light.intensity, 0)).toBeCloseTo(2 * 1500 * 21 ** 2 * (3.2 / 1200));
  lamps.update(sources, 0, new Vector3(), 900);
  expect(lights.every(light => light.intensity === 0)).toBeTrue();
  lamps.update(sources, 1, new Vector3(0, 0, 100), 900);
  expect(lights.every(light => light.intensity === 0)).toBeTrue();
  lamps.dispose();
  expect(renderer.lighting).toBe(previous);
  effects.dispose();
});

test('shutter closes on cuts, seeks, aerial, stopped playback, reduced motion and slow corners', () => {
  expect(cameraCut(10, 10.25, 'chase', 'chase')).toBeFalse();
  expect(cameraCut(10, 9.74, 'chase', 'chase')).toBeTrue();
  expect(cameraCut(10, 10, 'shot1', 'shot2')).toBeTrue();
  expect(exposureSeconds(90, true, false, false, false)).toBe(1 / 112);
  expect(exposureSeconds(90, true, false, true, false)).toBe(1 / 120);
  expect(exposureSeconds(30, true, false, false, false)).toBe(.5 / 112);
  expect(exposureSeconds(9, true, false, false, false)).toBe(0);
  expect(exposureSeconds(90, false, false, false, false)).toBe(0);
  expect(exposureSeconds(90, true, true, false, false)).toBe(0);
  expect(exposureSeconds(90, true, false, false, true)).toBe(0);
});

test('shutter mask keeps partially visible parallel cars and excludes offscreen rivals', () => {
  const { view, effects } = setup();
  const camera = view.camera;
  camera.position.set(0, 0, 0);
  camera.fov = 90;
  camera.aspect = 1;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  const shutter = new Shutter();
  const rival = { ...hero, z: -10, driver: { ...hero.driver, id: 'VER' } };
  const pack = [hero, rival, { ...rival, x: 11 }, { ...rival, x: 19 }, { ...rival, z: 12 },
    { ...rival, speedKPH: 240 }, { ...rival, visible: false }];
  shutter.update(view, hero, pack, 1 / 112, 10);
  expect(shutter.count.value).toBe(3);
  expect(shutter.streak.value.length()).toBeCloseTo(290 / 3.6 / 112);
  shutter.update(view, hero, pack, 0, 10);
  expect(shutter.count.value).toBe(0);
  expect(shutter.streak.value.length()).toBe(0);
  effects.dispose();
});
