import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BufferGeometry, Float32BufferAttribute, Group, Matrix4, Mesh, Vector3 } from 'three/webgpu';
import { buildCatalog } from '../../../../tools/web-export/catalog';
import { sampleRoad, steeringAngles, toGeo } from '@stint/replay-core/road';
import { grid } from '@stint/replay-core/catalog';
import type { CarState, Film, Track } from '@stint/replay-core/types';
import { getCarMatrix } from '../../cars/pose';
import { isSheltered, RaceCamera } from '../camera';
import { RoadContact } from '../contact';
import { filmCuts, filmStart, shotAt, shotCodes } from '../edits';
import { createDemo } from '@stint/replay-core/demo';
import type { Replay } from '@stint/replay-core/types';
import { MiamiMotion, ProximityGuard, clearance, approachArc } from '../motion';
import { MiamiRoad } from '../road';
import { cameraRoll, mountWeight } from '../camera';
import { planCircuitFilm, filmTitle } from '../film';

const { tracks } = buildCatalog();
const venues = tracks.filter((t) => t.roadSHA256);
const monza = tracks.find((t) => t.id === 'monza')!;

function at(track: Track, s: number): CarState {
  const p = sampleRoad(track, s, 'line');
  const [lon, lat] = toGeo(track, p.x, p.z);
  return {
    ...p,
    ...steeringAngles(p.curvature),
    roll: p.bank,
    speedKPH: 246,
    driver: grid[0],
    distance: s,
    throttle: 0.8,
    brake: 0,
    inPit: false,
    visible: true,
    yawRate: (p.curvature * 246) / 3.6,
    lat,
    lon,
    mapX: p.x,
    mapZ: p.z,
    mapHeading: p.heading,
    opacity: 1,
    position: 1,
    lap: 1,
    gear: 6,
    rpm: 11000,
    drs: false,
    provenance: {},
    gap: 0,
    interval: null,
    lastLap: null,
    bestLap: null,
    sectors: [],
    tyre: null,
    tyreAge: null,
    pitStops: null,
    gridPosition: 1,
  };
}

function mesh(coords: number[], layer: number) {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(coords, 3));
  const mesh = new Mesh(geometry);
  mesh.userData.surface = layer;
  return mesh;
}

// Exercise the actual 3D contact triangles without any untracked models or
// platform dependencies. Rebuild BufferGeometry as the terrain loader does.
function contactSurface(id: string) {
  const directory = id === 'spafrancorchamps' ? 'SpaSurvey' : 'FilmRoads';
  const file = resolve(
    import.meta.dir,
    '../../../../unreal/StintUE5/Content',
    directory,
    id[0].toUpperCase() + id.slice(1) + 'Contact.bin',
  );
  const bytes = readFileSync(file);
  const layers: number[][] = [[], [], [], []];
  expect(bytes.toString('ascii', 0, 4)).toBe('STRD');
  for (let i = 16; i + 40 <= bytes.length; i += 40) {
    const target = layers[bytes.readUInt32LE(i + 36)];
    for (let j = 0; j < 36; j += 4) target.push(bytes.readFloatLE(i + j));
  }
  const root = new Group();
  layers.forEach((layer, i) => {
    if (layer.length) root.add(mesh(layer, i));
  });
  return new RoadContact(root);
}

test('the camera sees all mounted shots at the same pose on a seek across all 23 surveys', () => {
  expect(venues).toHaveLength(23);
  for (const track of venues) {
    const rig = new RaceCamera(track);
    for (let n = 0; n < 16; n++) {
      const car = at(track, (track.length * n) / 16);
      for (const view of ['chase', 'rearQuarter', 'aerial', 'trackside', 'onboard'] as const) {
        rig.camera.aspect = n % 2 ? 16 / 9 : 9 / 16;
        rig.update(car, view, 10, true, false);
        expect(rig.clearance).toBe('clear');
        const before = rig.camera.matrixWorld.clone();
        expect(rig.camera.projectionMatrix.elements.every(Number.isFinite)).toBeTrue();
        expect(before.elements.every(Number.isFinite)).toBeTrue();
        expect(rig.camera.position.distanceTo(rig.target)).toBeGreaterThan(1);
        expect(rig.target.clone().project(rig.camera).length()).toBeLessThan(1.00001);
        rig.update(at(track, 20), 'aerial', 55, true, false);
        rig.update(car, view, 10, true, false);
        expect(rig.camera.matrixWorld.equals(before)).toBeTrue();
        if (view === 'onboard') {
          const inverse = getCarMatrix(car, new Matrix4()).invert();
          const local = rig.camera.position.clone().applyMatrix4(inverse);
          expect(local.z).toBeCloseTo(-0.27, 5);
          expect(local.x).toBeCloseTo(0, 5);
          expect(local.y).toBeCloseTo(1.13, 1);
        }
      }
    }
  }
});

test('native film starts, exact cuts, static positions, reduced motion and driver changes', () => {
  const t = tracks.find((t) => t.id === 'spafrancorchamps')!;
  const camera = new RaceCamera(t);
  const car = at(t, 770);
  const film: Film = {
    title: 'Eau Rouge',
    start: filmStart(t.id),
    hero: 'NOR',
    omitted: ['LEC'],
    firstEye: [-116.656, 41.649, -1021.823],
    secondEye: [581.83, 94.86, 312.97],
    longLens: 9.6,
    broadcast: false,
    ceiling: 0,
    orbit: 0,
  };
  expect(film.start).toBe(14);
  for (let i = 0; i < 8; i++) {
    const time = film.start + filmCuts[i];
    expect(shotAt(time, film.start)?.index).toBe(i);
    camera.update(car, 'film', time, true, false, film);
    expect(camera.shot).toBe(i);
    if (i === 1 || i === 5) {
      expect(camera.camera.position.toArray()).toEqual(i === 1 ? film.firstEye : film.secondEye);
    }
    camera.update(car, 'film', time, false, true, film);
    expect(camera.shot).toBeNull();
    expect(camera.lens).toBe('chase');
  }
  camera.update({ ...car, driver: grid[1] }, 'film', 19, true, false, film);
  expect(camera.shot).toBeNull();
  expect(shotAt(13.99, film.start)).toBeNull();
  expect(shotAt(44, film.start)).toBeNull();
});

test('tunnel weather follows the correct road branch and retired drivers have a stable overhead shot', () => {
  const monaco = tracks.find((t) => t.id === 'monaco')!;
  const tunnel = at(monaco, 1640);
  expect(isSheltered(monaco, tunnel)).toBeTrue();
  expect(isSheltered(monaco, { ...tunnel, inPit: true })).toBeFalse();
  expect(isSheltered(monaco, at(monaco, 2100))).toBeFalse();
  const yas = tracks.find((t) => t.id === 'yasmarina')!;
  const upper = at(yas, 352);
  expect(isSheltered(yas, upper)).toBeFalse();
  expect(isSheltered(yas, { ...upper, y: -4, inPit: true })).toBeTrue();
  const camera = new RaceCamera(monaco);
  const retired = { ...tunnel, onCircuit: false };
  camera.update(retired, 'onboard', 13, true, false);
  expect(camera.lens).toBe('aerial');
  const eye = camera.camera.position.clone();
  camera.update(retired, 'chase', 54, true, false);
  expect(camera.camera.position.equals(eye)).toBeTrue();
  expect(camera.target.equals(camera.pivot)).toBeTrue();
});

test('contact preserves a bank, respects bridge decks and ignores unrelated layers', () => {
  const group = new Group();
  for (const [elevation, surface] of [
    [0, 0],
    [0.02, 1],
    [7, 2],
    [100, 4],
  ]) {
    const triangle = mesh([-12, elevation - 1.2, -11, 0, elevation, 12, 12, elevation + 1.2, -11], surface);
    triangle.geometry.setIndex([0, 1, 2]);
    group.add(triangle);
  }
  const contact = new RoadContact(group);
  const original = { ...at(monza, 0), x: 0, y: -0.25, z: 0, heading: 0, roll: 0, pitch: 0, steering: 0 };
  const lower = contact.fit(original);
  expect(lower.y).toBeCloseTo(0.02, 5);
  expect(lower.roll).toBeCloseTo(Math.atan(0.1), 5);
  expect(lower.wheelTravel?.every((v) => Math.abs(v) < 0.001)).toBeTrue();
  expect(contact.fit({ ...original, y: 6.8 }).y).toBeCloseTo(7, 5);
  expect(contact.fit({ ...original, y: 3.6 }).y).toBe(3.6);
  expect(original.y).toBe(-0.25);
});

test('wheel placement on actual asphalt, wet resurfacing and crossover geometry', () => {
  for (const t of venues) {
    const road = contactSurface(t.id);
    const survey = new MiamiRoad(t);
    const seen = new Vector3();
    for (let i = 0; i < 40; i++) {
      const car = at(t, (i * t.length) / 40);
      const pose = survey.locateFast(car);
      const corrected = road.fit(pose);
      const { gaps, floor } = road.inspect(corrected);
      expect(floor!).toBeGreaterThanOrEqual(0);
      for (const gap of gaps) expect(Math.abs(gap!)).toBeLessThanOrEqual(0.002);
      const reduced = road.fit(pose, true);
      expect(reduced.chassisLoad).toEqual([0, 0]);
      expect(reduced.roll).toBe(reduced.bank);
      expect(road.inspect(reduced).gaps.every((g) => Math.abs(g!) <= 0.002)).toBeTrue();
      expect(corrected.wheelTravel?.length).toBe(4);
      expect(corrected.wheelTravel?.every((v) => Number.isFinite(v) && Math.abs(v) <= 0.09)).toBeTrue();
      expect(Math.abs(car.y - corrected.y)).toBeLessThan(0.35);
      expect(Math.abs(corrected.pitch)).toBeLessThanOrEqual(0.55);
      expect(Math.abs(corrected.roll)).toBeLessThanOrEqual(0.65);
      expect(seen.set(corrected.x, corrected.y, corrected.z).length()).toBeFinite();
    }
  }
}, 30000);

function track(id: string) {
  return venues.find((t) => t.id === id)!;
}

test('camera guard checks pit underpasses, deck slabs, tunnels, edges, overlapping structures and far field', () => {
  const suzuka = track('suzuka'),
    deck = suzuka.decks![0],
    crossing = sampleRoad(suzuka, (deck.from + deck.to) / 2);
  const deckRoad = new MiamiRoad(suzuka);
  const corrected = deckRoad.clearCamera({ ...crossing, y: crossing.y - 1 });
  expect(corrected.issue).toBe('deck');
  expect(corrected.inside).toBeFalse();
  expect(corrected.eye.y).toBeCloseTo(crossing.y - 1.7, 2);
  const monaco = track('monaco'),
    tunnel = sampleRoad(monaco, 1640);
  const tunnelRoad = new MiamiRoad(monaco);
  const fix = tunnelRoad.cameraIssue({ ...tunnel, y: tunnel.y + 11 });
  expect(fix?.issue).toBe('tunnel');
  expect(fix?.eye.y).toBeCloseTo(tunnel.y + 5, 2);
  const road = new MiamiRoad(monza),
    p = sampleRoad(monza, 200);
  expect(road.clearCamera({ ...p, x: NaN }).issue).toBe('farField');
  expect(road.clearCamera({ ...p, y: p.y - 0.5 }).issue).toBe('underground');
  expect(road.clearCamera({ ...p, y: p.y + 7 }).issue).toBe('overhead');
  const side = sampleRoad(monza, 200, p.halfWidth + 1);
  expect(road.clearCamera({ ...side, y: side.y + 1 }).issue).toBe('besideTrack');
  const box = { x: p.x, z: p.z, dx: 1, dz: 0, halfL: 2, halfW: 2 };
  road.boxes.push({ ...box, bottom: p.y + 12, top: p.y + 14 }, { ...box, bottom: p.y + 14.05, top: p.y + 18 });
  const stack = road.clearCamera({ ...p, y: p.y + 14.2 });
  expect(stack.eye.y).toBeCloseTo(p.y + 11.95, 5);
  expect(stack.inside).toBeFalse();
  const yas = new MiamiRoad(track('yasmarina')),
    lane = yas.pitPoint(701),
    dir = yas.pitDirection(701);
  const exit = yas.locateFast({
    ...at(yas.track, 400),
    mapX: lane.x,
    mapZ: lane.z,
    mapHeading: (Math.atan2(dir.x, -dir.z) * 180) / Math.PI,
    speedKPH: 80,
  });
  expect(exit.inPit).toBeTrue();
  expect(exit.y).toBeCloseTo(lane.y + 0.012, 3);
  expect(yas.cameraIssue({ ...lane, y: lane.y + 1.13 })).toBeUndefined();
});

test('absolute 6 Hz controls survive classification reorder, seeks and 60/120 Hz display cadence', () => {
  const t = track('zandvoort'),
    replay = createDemo(t);
  const motion = new MiamiMotion(t, replay),
    sample = (time: number) => motion.evaluate(replay.sample(time)!);
  const expected = sample(15.5);
  expect(expected[0].cameraMotion).toBeDefined();
  expect(expected[0].fittedAcceleration).toBeFinite();
  for (const rate of [60, 120]) {
    for (let n = 0; n < rate / 2; n++) sample(15 + n / rate);
    expect(sample(15.5)).toEqual(expected);
  }
  const frame = replay.sample(15.5)!;
  const original = structuredClone(frame);
  sample(50);
  expect(motion.evaluate({ ...frame, cars: frame.cars.slice().reverse() }).reverse()).toEqual(expected);
  expect(frame).toEqual(original);
  expect(sample(15.5)).toEqual(expected);
  expect(motion.evaluate(frame, true).every((c) => c.chassisLoad[0] === 0 && c.chassisLoad[1] === 0)).toBeTrue();
  const banked = t.points.reduce((a, b) => (Math.abs(a.bank) > Math.abs(b.bank) ? a : b));
  const car = motion.road.locateFast(at(t, banked.s));
  expect(Math.abs(car.bankLift)).toBeGreaterThan(0.01);
  expect(cameraRoll(car.bank)).toBeCloseTo((-car.bank * 180) / Math.PI, 6);
  expect(mountWeight(0.03)).toBe(0);
  expect(mountWeight(0.071)).toBe(1);
});

test('proximity guard restores separated cars and leaves a different deck alone', () => {
  for (const id of ['monaco', 'baku']) {
    const t = track(id),
      road = new MiamiRoad(t);
    const cars = [0, 1, 2].map((i) => ({
      ...road.locateFast(at(t, 100)),
      driver: grid[i],
      heading: 0,
      x: i * 0.8,
      y: i === 2 ? 7 : 0,
      z: 0,
    }));
    new ProximityGuard().apply(cars, new Float64Array([0, 0, 0, 2.5, 0, 0, 4, 7, 0]));
    expect(clearance(cars[0], cars[1])).toBeGreaterThan(0);
    expect(cars[2].x).toBe(1.6);
  }
});

test('long queues cannot propagate a new overlap past the last relaxation pass', () => {
  const road = new MiamiRoad(track('monaco'));
  const raw = new Float64Array(30);
  const poses = grid.slice(0, 10).map((driver, i) => {
    raw[i * 3 + 2] = i * 8;
    raw[i * 3 + 1] = i === 9 ? 7 : 0;
    return {
      ...road.locateFast(at(road.track, 750)),
      driver,
      heading: 0,
      x: 0,
      y: raw[i * 3 + 1],
      z: i * 8 + (i === 8 ? 0 : 3),
    };
  });
  new ProximityGuard().apply(poses, raw);
  for (let i = 1; i < 9; i++) expect(clearance(poses[i - 1], poses[i])).toBeGreaterThan(0);
  expect(poses[9].z).toBe(75);
});

test('delayed starters retain their solver slot and reappear at the exact release time', () => {
  for (const nativeMotion of [false, true]) {
    const replay = createDemo(monza);
    replay.nativeMotion = nativeMotion;
    const before = replay.sample(14)!;
    const id = before.cars[0].driver.id;
    replay.delayedStarters = { [id]: 15 };
    const motion = new MiamiMotion(monza, replay);
    const result = motion.evaluate(before);
    expect(result.map((p) => p.driver.id)).toEqual(before.cars.map((p) => p.driver.id));
    expect(result[0].visible).toBeFalse();
    expect(before.cars[0].visible).toBeTrue();
    expect(motion.evaluate(replay.sample(15)!).find((p) => p.driver.id === id)?.visible).toBeTrue();
    expect(motion.evaluate(before)).toEqual(result);
  }
});

function mockReplay(t: Track, sample: (time: number) => CarState): Replay {
  return {
    duration: 60,
    source: 'historical',
    drivers: [grid[0]],
    firstPlaybackTime: 0,
    totalLaps: 1,
    sample: (time) => ({ time, lap: 1, cars: [sample(time)] }),
    ensure: async () => {},
    dispose() {},
  };
}

test('short false pit excursions have two main-track brackets and a passing car widens lane allowance', () => {
  for (const [id, arc] of [
    ['zandvoort', 742],
    ['budapest', 880],
  ] as const) {
    const t = track(id),
      road = new MiamiRoad(t),
      p = road.pitPoint(arc);
    const fix = { ...at(t, 0), mapX: p.x, mapZ: p.z, speedKPH: 72 };
    const main = road.locateFast(fix, true);
    expect(road.locateFast(fix).inPit).toBeTrue();
    const replay = mockReplay(t, (time) =>
      time === 5 ? fix : { ...at(t, main.s + (time - 5) * 20), speedKPH: 72 },
    );
    const motion = new MiamiMotion(t, replay, road);
    expect(motion.evaluate(replay.sample(5)!)[0].inPit).toBeFalse();
  }
  const road = new MiamiRoad(monza);
  const pair = [570, 580].map((arc) => {
    const p = road.pitPoint(arc);
    return road.locateFast({ ...at(monza, 0), mapX: p.x, mapZ: p.z, speedKPH: 70 });
  });
  expect(pair.every((p) => p.inPit)).toBeTrue();
  pair[1].line = 2.5;
  road.applyPitAllowances(pair);
  expect(pair[1].pitLateralAllowance).toBe(2.8);
  expect(pair[1].lateral).toBe(2.5);
});

test('Spa recovery interpolates an unrecorded approach using the fork and a confirmed pit fix', () => {
  const t = track('spafrancorchamps'),
    road = new MiamiRoad(t),
    fork = t.pit[0],
    d = road.pitDirection(0);
  const ramp = { start: 10, end: 16, length: 120, initial: 48, final: 5 };
  const arcs = Array.from({ length: 61 }, (_, i) => approachArc(ramp, 10 + i / 10));
  expect(arcs[0]).toBe(0);
  expect(arcs.at(-1)).toBe(120);
  expect(arcs.every((x, i) => !i || x >= arcs[i - 1])).toBeTrue();
  const replay = mockReplay(t, (time) => {
    const p =
      time >= 16
        ? road.pitPoint(120 + (time - 16) * 20)
        : { x: fork[0] + d.x * (time - 10) * 20, z: fork[2] + d.z * (time - 10) * 20 };
    if (time > 10 && time < 16) return { ...at(t, t.pitEntryS! + (time - 10) * 14), speedKPH: 72 };
    return { ...at(t, t.pitEntryS!), speedKPH: 72, mapX: p.x, mapZ: p.z };
  });
  expect(road.locateFast(replay.sample(13)!.cars[0]).inPit).toBeFalse();
  const pose = new MiamiMotion(t, replay, road).evaluate(replay.sample(13)!)[0];
  expect(pose.inPit).toBeTrue();
  expect(road.nearestPit(pose)?.arc).toBeCloseTo(60, 0);
});

test('orbit clamps distance, elevation, free pan, floor and reset', () => {
  const camera = new RaceCamera(monza);
  const orbit = camera.orbit,
    car = at(monza, 200);
  orbit.zoom(-1e5);
  orbit.rotate(0, -1e5);
  expect(orbit.radius).toBe(3.5);
  expect(orbit.elevation).toBeCloseTo(Math.PI / 90);
  camera.update(car, 'orbit', 5, false, true);
  const eye = camera.camera.position;
  expect(eye.y).toBeGreaterThanOrEqual(camera.road.orbitFloor(eye, car.y) + 0.45);
  orbit.pan(30, 20, 800);
  const target = orbit.target.clone();
  camera.update(at(monza, 400), 'orbit', 5, false, true);
  expect(camera.target.x).toBe(target.x);
  expect(camera.target.z).toBe(target.z);
  orbit.zoom(1e5);
  orbit.rotate(0, 1e5);
  expect(orbit.radius).toBe(180);
  expect(orbit.elevation).toBeCloseTo((Math.PI * 85) / 180);
  orbit.recenter();
  expect(orbit.detached).toBeFalse();
  expect(orbit.coast(16, true)).toBeFalse();
});

test('preflight abandons obsolete replay chunks after an asynchronous load', async () => {
  const replay = createDemo(monza);
  replay.revision = 'before';
  let reads = 0;
  replay.sample = () => {
    reads++;
    return null;
  };
  replay.ensure = async () => {
    replay.revision = 'after';
  };
  expect(await planCircuitFilm(monza, replay)).toBeUndefined();
  expect(reads).toBe(1);
});

test('all 23 preflight windows, exact cuts, stable heroes and cancellation', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(planCircuitFilm(monza, createDemo(monza), controller.signal)).rejects.toThrow();
  for (const t of venues) {
    const replay = createDemo(t);
    const film = (await planCircuitFilm(t, replay))!;
    expect(film.title).toBe(filmTitle(t.id));
    expect(film.start).toBe(filmStart(t.id));
    expect(film.omitted).not.toContain(film.hero);
    if (t.id === 'spafrancorchamps') {
      expect(film.omitted).toHaveLength(7);
      expect(film.hero).toBe('NOR');
      expect(film.broadcast).toBeFalse();
    }
    const camera = new RaceCamera(t);
    const [x, y, z] = film.secondEye!;
    for (const sec of [19, 20, 21]) {
      const hero = replay.sample(film.start + sec)!.cars.find((p) => p.driver.id === film.hero)!;
      expect(
        camera.road.sightLineClear({ x, y, z }, { ...hero, y: hero.y + 0.58 }, camera.road.street ? 2.2 : 9),
      ).toBeTrue();
    }
    const shot = (i: number) => {
      const time = film.start + filmCuts[i];
      const hero = replay.sample(time)!.cars.find((car) => car.driver.id === film.hero)!;
      camera.update(hero, 'film', time, true, false, film);
      expect(camera.shotCode).toBe(shotCodes[i]);
      expect(camera.clearance).toBe(film.broadcast ? 'clear' : 'exempt');
      return camera.camera.matrixWorld.toArray();
    };
    const forward = shotCodes.map((_, i) => shot(i));
    for (let i = 7; i >= 0; i--) expect(shot(i)).toEqual(forward[i]);
  }
}, 30000);

test('onboard picking ignores the surrounding host and chooses the closest intersected car', () => {
  const camera = new RaceCamera(monza);
  const car = at(monza, 100);
  camera.update(car, 'onboard', 0, false, false);
  const next = (meters: number, id: number) => {
    const p = camera.pivot.clone().addScaledVector(camera.forward, meters);
    return { ...car, x: p.x, y: p.y, z: p.z, driver: grid[id] };
  };
  const field = [car, next(15, 2), next(8, 1)];
  expect(camera.pick([car], 0, 0)).toBeUndefined();
  expect(camera.pick(field, 0, 0)).toBe(grid[1].id);
  expect(camera.pick(field, 1, 1)).toBeUndefined();
});

test('preflight resolves overlapping traffic, avoids aliased liveries and yields to cancellation', async () => {
  const replay = createDemo(monza);
  const sample = replay.sample;
  const drivers = [grid[0], grid[1], { ...grid[2], id: 'AAA' }];
  replay.drivers = drivers;
  replay.sample = (time) => {
    const frame = sample(time)!;
    return { ...frame, cars: drivers.map((driver) => ({ ...frame.cars[0], driver })) };
  };
  const film = (await planCircuitFilm(monza, replay))!;
  expect(film.hero).toBe(grid[0].id);
  expect(film.omitted).toEqual([grid[1].id, 'AAA']);
  const controller = new AbortController();
  const plan = planCircuitFilm(monza, replay, controller.signal);
  controller.abort();
  await expect(plan).rejects.toThrow();
});
